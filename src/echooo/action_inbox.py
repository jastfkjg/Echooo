"""Host-reviewed meeting actions and their Jira delivery receipts."""
from typing import Literal

from fastapi import Request
from pydantic import Field
from sqlalchemy import select

from echooo import database as db
from echooo.contracts import Input
from echooo.jira_changes import Prepare, advance, change_for, current_binding, public_change, source
from echooo.meeting_findings import FindingReview
from echooo.service import Problem, need


class Confirm(Input):
    revision: int = Field(ge=1)
    decision: Literal['create', 'keep']


def install_action_inbox(app, store, owner, changes):
    def inbox(who, mid):
        with store.scope(who) as r:
            binding = current_binding(r, mid)
            if not binding:
                return []
            rows = {c['finding_id']: c for c in r.list(db.jira_changes, db.jira_changes.c.meeting_id == mid)}
        view = app.state.meeting_findings.view(who, mid)
        progress = view['finding_progress']
        if progress['phase'] in {'processing', 'queued', 'retrying'}:
            return []
        return [item for item in view['findings']
                if item['kind'] == 'action_item' and item['status'] in {'provisional', 'approved', 'edited'}
                and item['evidence_current'] and not item['superseded'] and not item['replacement_pending']
                and item['evidence'] and not any(e['recording_id'] in progress['updating_recordings'] for e in item['evidence'])
                and rows.get(item['id'], {}).get('status') not in {'applied', 'skipped', 'uncertain', 'sending'}]

    @app.get('/api/jira/action-inbox')
    def library(request: Request):
        who = owner(request)
        with store.scope(who) as r:
            attended = {b['meeting_id'] for b in r.list(db.meeting_bots)}
            projects = {b['domain_id'] for b in r.list(db.jira_projects)}
            bound = {m['meeting_id'] for m in r.list(db.meeting_knowledge,
                db.meeting_knowledge.c.project_id.in_(projects))} if projects else set()
            candidates = set(r.c.scalars(select(db.meeting_findings.c.meeting_id).distinct().where(
                db.meeting_findings.c.owner_id == who, db.meeting_findings.c.meeting_id.in_(bound),
                db.meeting_findings.c.kind == 'action_item',
                db.meeting_findings.c.status.in_(['provisional', 'approved', 'edited'])))) if bound else set()
        return {mid: {'pending': len(inbox(who, mid)) if mid in candidates else 0, 'attendee': mid in attended}
                for mid in attended | candidates}

    base = '/api/meetings/{mid}/action-inbox'

    @app.get(base)
    def queue(request: Request, mid: str):
        return inbox(owner(request), mid)

    @app.get(base + '/surface')
    def surface(request: Request, mid: str):
        who = owner(request)
        pending = {item['id'] for item in inbox(who, mid)}
        with store.scope(who) as r:
            proposals = {c['finding_id']: c for c in r.list(db.jira_changes, db.jira_changes.c.meeting_id == mid)}
            findings = r.list(db.meeting_findings, db.meeting_findings.c.meeting_id == mid)
        items = []
        for f in reversed(findings):
            change = proposals.get(f['id']) or {}
            status = change.get('status')
            if status not in {'applied', 'skipped', 'sending', 'uncertain'} and f['id'] not in pending:
                continue
            details = f['details']
            item = dict(id=f['id'], title=f['statement'], owner=details.get('owner'),
                        due=details.get('deadline') or details.get('deadline_text'),
                        status=status if status in {'applied', 'skipped', 'sending', 'uncertain'} else 'ready')
            if status == 'applied':
                item.update(ticket=change['result'], target=change['draft']['target'],
                            edited=bool(change['draft'].get('fields')))
            items.append(item)
        return items

    @app.post(base + '/{fid}/stage')
    async def stage(request: Request, mid: str, fid: str, data: Prepare):
        who = owner(request)
        finding = need(next((f for f in inbox(who, mid) if f['id'] == fid), None), 'Pending action')
        with store.scope(who) as r:
            old = change_for(r, fid)
            binding = need(current_binding(r, mid), 'Project binding')
            if (not data.target and old and old['status'] == 'draft' and old['binding'] == binding['id']
                    and old['draft']['source_revision'] == finding['revision']):
                return public_change(old)
            revision = data.revision if data.target else old['revision'] if old else 0
        return await changes.prepare(who, mid, fid, data.model_copy(update={'revision': revision}), include_provisional=True)

    @app.post(base + '/{fid}/confirm')
    async def confirm(request: Request, mid: str, fid: str, data: Confirm):
        who = owner(request)
        with store.scope(who) as r:
            f = source(r, mid, fid, include_provisional=True)
            row = need(change_for(r, fid), 'Proposal')
            bound = need(current_binding(r, mid), 'Project binding')
            draft = row['draft']
            if (row['meeting_id'] != mid or row['status'] != 'draft' or row['revision'] != data.revision
                    or row['binding'] != bound['id'] or draft['source_revision'] != f['revision']):
                raise Problem('This action changed. Reopen it to review the current details.', 409)
            if data.decision == 'create' and (draft['target'] != 'create' or draft['missing'] or draft['unsupported']):
                raise Problem('Review the Jira destination and required fields first.', 409)
        if f['status'] == 'provisional':
            await app.state.meeting_findings.review(who, mid, fid, FindingReview(action='approve', revision=f['revision']))
            with store.scope(who) as r:
                approved = source(r, mid, fid)
                if approved['revision'] != f['revision'] + 1 or approved['status'] != 'approved':
                    raise Problem('The action changed during approval. Review it again.', 409)
                row = advance(r, row, draft={**draft, 'source_revision': approved['revision']})
        return await changes.decide(who, mid, fid, row['revision'], data.decision == 'create')
