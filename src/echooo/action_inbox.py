"""Host-reviewed meeting actions and their Jira delivery receipts."""
from typing import Literal

from fastapi import Request
from pydantic import Field
from sqlalchemy import select

from echooo import database as db, jira_followups
from echooo.contracts import Input
from echooo.jira_changes import (FINAL, UNCONFIRMED, Prepare, advance, change_for,
                                current_binding, draft_matches, operation, public_change, receipt, source)
from echooo.meeting_findings import FindingReview
from echooo.service import Problem, need


class Confirm(Input):
    revision: int = Field(ge=1)
    decision: Literal['create', 'link', 'update', 'keep']


class Keep(Input):
    revision: int = Field(ge=0)
    source_revision: int = Field(ge=1)
    binding: str


def action_preview(draft):
    """Describe an existing proposal without initiating a Jira search or preparing a new draft."""
    preview = dict(operation=operation(draft), summary=draft['summary'], person=draft.get('person'),
                   due=draft.get('due'), incomplete=bool(draft.get('missing') or draft.get('unsupported')))
    if ticket := draft.get('before'):
        preview['ticket'] = {k: ticket.get(k) for k in ('key', 'status', 'category')}
        preview['ticket']['url'] = receipt({'url': draft['site']}, ticket)['url']
    return preview


def install_action_inbox(app, store, owner, changes):
    def inbox(who, mid, reopen=None):
        with store.scope(who) as r:
            binding = current_binding(r, mid)
            if not binding:
                return []
            rows = {c['finding_id']: c for c in r.list(db.jira_changes, db.jira_changes.c.meeting_id == mid)}
        view = app.state.meeting_findings.view(who, mid)
        items = []
        for item in view['findings']:
            row = rows.get(item['id'], {})
            status = row.get('status')
            if status in UNCONFIRMED:
                # Delivery is independent of subsequent transcript processing.
                if (row['site_id'] == binding['site_id']
                        and row['draft']['project']['id'] == binding['project']['id']):
                    items.append({**item, 'delivery': public_change(row)})
            elif (status != 'applied' and (status != 'skipped' or item['id'] == reopen)
                    and not item['review_paused']
                    and item['kind'] == 'action_item' and item['status'] in {'provisional', 'approved', 'edited'}
                    and item['evidence_current'] and not item['superseded'] and not item['replacement_pending']
                    and item['evidence']):
                items.append({**item, 'binding': binding['id'], 'account_id': binding['account_id'],
                              'change_revision': row.get('revision', 0),
                              'change_status': status, 'failure': row.get('result', {}).get('message')})
        return items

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
            # A delivery still needs attention after its finding has been revised or retired.
            c, f = db.jira_changes.c, db.jira_followups.c
            if bound:
                candidates.update(r.c.scalars(select(c.meeting_id).distinct().where(
                    c.owner_id == who, c.meeting_id.in_(bound), c.status.in_(UNCONFIRMED))))
            comments = set(r.c.scalars(select(f.meeting_id).distinct().where(
                f.owner_id == who, f.meeting_id.in_(bound), f.kind == 'comment',
                f.state.in_(jira_followups.REVIEWABLE | UNCONFIRMED)))) if bound else set()
            counts = {mid: jira_followups.pending_counts(r, mid, enabled=app.state.jira_followups.enabled) for mid in comments}
        result = {}
        for mid in attended | candidates | comments:
            actions = inbox(who, mid) if mid in candidates else []
            drafts, checking = counts.get(mid, (0, 0))
            result[mid] = dict(pending=len(actions) + drafts + checking, attendee=mid in attended,
                               comments=drafts + checking,
                               checking=checking + sum('delivery' in action for action in actions))
        return result

    base = '/api/meetings/{mid}/action-inbox'

    @app.get(base)
    def queue(request: Request, mid: str, reopen: str | None = None):
        return inbox(owner(request), mid, reopen)

    @app.get(base + '/surface')
    def surface(request: Request, mid: str):
        who = owner(request)
        pending = {item['id']: item for item in inbox(who, mid)}
        with store.scope(who) as r:
            binding = current_binding(r, mid)
            proposals = {c['finding_id']: c for c in r.list(db.jira_changes, db.jira_changes.c.meeting_id == mid)}
            findings = r.list(db.meeting_findings, db.meeting_findings.c.meeting_id == mid)
            current = {f['id'] for f in findings if f['id'] in pending
                       and (row := proposals.get(f['id'])) and row['status'] in {'draft', 'failed'}
                       and row['revision'] == pending[f['id']].get('change_revision')
                       and draft_matches(r, row, binding, f['revision'])}
        items = []
        for f in reversed(findings):
            change = proposals.get(f['id']) or {}
            status = change.get('status')
            if status not in {'applied', 'skipped'} and f['id'] not in pending:
                continue
            details = f['details']
            item = dict(id=f['id'], title=f['statement'], owner=details.get('owner'),
                        due=details.get('deadline') or details.get('deadline_text'),
                        status=status if status in {'applied', 'skipped', 'sending', 'uncertain'} else 'ready')
            if status == 'applied':
                saved = public_change(change)
                draft = saved['draft']
                item.update(ticket=saved['result'], target=draft['target'], edited=bool(draft.get('fields')))
                if draft['target'] == 'create':
                    item.update(project_name=draft.get('project', {}).get('name'), issue_type=draft.get('issue_type'))
            elif status in UNCONFIRMED:
                if pending[f['id']].get('delivery', {}).get('revision') != change['revision']:
                    continue
                item['preview'] = action_preview(change['draft'])
            elif status == 'draft' and f['id'] in current:
                item['preview'] = action_preview(change['draft'])
            elif status == 'failed' and f['id'] in current:
                item['failed'] = True
            items.append(item)
        return items

    @app.post(base + '/{fid}/stage')
    async def stage(request: Request, mid: str, fid: str, data: Prepare, reopen: bool = False):
        who = owner(request)
        finding = need(next((f for f in inbox(who, mid, fid if reopen else None)
                             if f['id'] == fid and not f.get('delivery')), None), 'Pending action')
        with store.scope(who) as r:
            old = change_for(r, fid)
            binding = need(current_binding(r, mid), 'Project binding')
            data.validate_context(binding, finding['revision'])
            if (not data.refresh and not data.target and old and old['status'] == 'draft'
                    and draft_matches(r, old, binding, finding['revision'])):
                return public_change(old)
            revision = data.revision if data.target or data.refresh else finding['change_revision']
        checked = data.model_copy(update=dict(revision=revision, source_revision=finding['revision'],
                                              binding=binding['id'], account_id=binding['account_id']))
        return await changes.prepare(who, mid, fid, checked, include_provisional=True)

    async def approve_action(who, mid, fid, f):
        if f['status'] != 'provisional':
            return f
        await app.state.meeting_findings.review(who, mid, fid, FindingReview(action='approve', revision=f['revision']))
        with store.scope(who) as r:
            approved = source(r, mid, fid)
            if approved['revision'] != f['revision'] + 1 or approved['status'] != 'approved':
                raise Problem('The action changed during approval. Review it again.', 409)
            return approved

    @app.post(base + '/{fid}/keep')
    async def keep(request: Request, mid: str, fid: str, data: Keep):
        """Confirm locally even if Jira cannot be reached or no draft was staged."""
        who = owner(request)
        def validate(r, revision):
            f = source(r, mid, fid, include_provisional=True)
            b = need(current_binding(r, mid), 'Project binding')
            row = change_for(r, fid)
            if (f['revision'] != revision or b['id'] != data.binding
                    or (row and row['status'] in FINAL) or (row['revision'] if row else 0) != data.revision):
                raise Problem('The action changed. Reload it before saving.', 409)
            return f, b, row
        with store.scope(who) as r:
            f, _, _ = validate(r, data.source_revision)
        approved = await approve_action(who, mid, fid, f)
        with store.scope(who) as r:
            _, b, row = validate(r, approved['revision'])
            values = dict(status='skipped', binding=b['id'], site_id=b['site_id'], result={},
                          draft={'source_revision': approved['revision'], 'summary': approved['statement']})
            row = advance(r, row, **values) if row else r.add(db.jira_changes, meeting_id=mid,
                finding_id=fid, revision=1, **values)
            r.log('jira.change_skipped', finding_id=fid)
            return public_change(row)

    @app.post(base + '/{fid}/confirm')
    async def confirm(request: Request, mid: str, fid: str, data: Confirm):
        who = owner(request)
        with store.scope(who) as r:
            f = source(r, mid, fid, include_provisional=True)
            row = need(change_for(r, fid), 'Proposal')
            bound = need(current_binding(r, mid), 'Project binding')
            draft = row['draft']
            if (row['meeting_id'] != mid or row['status'] != 'draft' or row['revision'] != data.revision
                    or not draft_matches(r, row, bound, f['revision'])):
                raise Problem('This action changed. Reopen it to review the current details.', 409)
            if data.decision != 'keep' and (operation(draft) != data.decision or draft['missing'] or draft['unsupported']):
                raise Problem('Review the Jira destination and required fields first.', 409)
        if f['status'] == 'provisional':
            approved = await approve_action(who, mid, fid, f)
            with store.scope(who) as r:
                row = advance(r, row, draft={**draft, 'source_revision': approved['revision']})
        return await changes.decide(who, mid, fid, row['revision'], data.decision != 'keep')
