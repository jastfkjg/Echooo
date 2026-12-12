import time
from typing import Literal

from fastapi import Query, Request
from fastapi.responses import FileResponse
from pydantic import Field
from sqlalchemy import delete, select

from echooo import database as db
from echooo.config import ROOT
from echooo.action_inbox import install_action_inbox
from echooo.contracts import Input
from echooo.jira_changes import JiraChanges, Prepare, current_binding, draft_matches, public_change
from echooo.jira_cloud import JiraCloud, display_binding, issue_type_name, locked_account, one, segment
from echooo.jira_followups import install_followups
from echooo.service import Problem, need


class Completion(Input):
    code: str = Field(min_length=1, max_length=4096)
    state: str = Field(min_length=20, max_length=300)


class ConnectionGuard(Input):
    account_id: str | None = None


class DisconnectGuard(ConnectionGuard):
    expected_binding_ids: list[str] | None = None


class BindingGuard(ConnectionGuard):
    expected_binding_id: str | None = None

    def verify(self, binding):
        if ('expected_binding_id' in self.model_fields_set and
                self.expected_binding_id != (binding['id'] if binding else None)):
            raise Problem('The project binding changed. Refresh and review it again.', 409)


class Binding(BindingGuard):
    site_id: str = Field(min_length=1, max_length=120)
    project_id: str = Field(pattern=r'^\d{1,30}$')
    type_id: str = Field(pattern=r'^\d{1,30}$')


class Decision(Input):
    decision: Literal['approve', 'skip']
    revision: int = Field(ge=1)


class Verify(Input):
    key: str = Field(min_length=1, max_length=100)


class Recovery(Input):
    revision: int = Field(ge=1)
    action: Literal['check', 'retry', 'keep']


def install_jira(app, store, settings, owner, ai):
    cloud = app.state.jira = JiraCloud(store, settings)
    changes = JiraChanges(cloud, ai)
    install_followups(app, changes, owner)
    app.state.meeting_bots.followups.jira_progress = changes.opening_progress
    # Share provider-verified options between the picker and its save request.
    # A reconnect creates a new account ID and cannot reuse the previous grant's entries.
    catalogs = {}
    def site_context(who, site_id):
        with store.scope(who) as r:
            account = need(one(r, db.jira_accounts), 'Jira account')
            site = need(next((s for s in account['sites'] if s['id'] == site_id), None), 'Authorized site')
            return dict(account_id=account['id'], site_id=site_id, url=site['url'])

    async def choices(who, b, pid=None, *, refresh=False):
        key = (who, b['account_id'], b['site_id'], pid)
        if refresh:
            catalogs.pop(key, None)
        cached = catalogs.get(key)
        if cached and time.monotonic() < cached[0]:
            return cached[1]
        if pid is None:
            rows = await cloud.pages(who, b, 'project/search', 'values')
            options = [{k: row[k] for k in ('id', 'key', 'name')} for row in rows]
        else:
            rows = await cloud.pages(who, b, 'issue/createmeta/' + segment(pid) + '/issuetypes', 'issueTypes')
            options = [dict(id=row['id'], name=issue_type_name(row)) for row in rows if not row.get('subtask')]
        catalogs.pop(key, None)
        if len(catalogs) >= 128:
            del catalogs[next(iter(catalogs))]
        if options:
            catalogs[key] = (time.monotonic() + 600, options)
        return options

    def last_check(r, account_id):
        c = db.audit.c
        return r.c.scalar(select(c.detail['check']).where(c.owner_id == r.owner,
            c.kind == 'jira.connection_checked', c.detail['account'].as_string() == account_id)
            .order_by(c.created_at.desc()).limit(1))

    @app.get('/api/jira')
    def status(request: Request):
        with store.scope(owner(request)) as r:
            account = one(r, db.jira_accounts)
            return dict(configured=cloud.configured, sites=account['sites'] if account else [],
                        account_id=account['id'] if account else None,
                        check=last_check(r, account['id']) if account else None,
                        bindings=[display_binding(row) for row in r.list(db.jira_projects)])

    @app.post('/api/jira/test')
    async def test_connection(request: Request, data: ConnectionGuard | None = None):
        who = owner(request)
        with store.scope(who) as r:
            account = need(one(r, db.jira_accounts), 'Jira account')
            if data and data.account_id and data.account_id != account['id']:
                raise Problem('The Jira connection changed. Refresh and try again.', 409)
        started = time.time()
        try:
            token = await cloud.token(who, account['id'])
            sites = await cloud.authorized_sites(token)
            granted = {(site['id'], site['url']) for site in sites}
            if any((site['id'], site['url']) not in granted for site in account['sites']):
                raise Problem('Reconnect Jira to restore access to all linked sites.', 403)
            status, message = 'ok', 'Jira authorization verified.'
        except Problem as error:
            status = 'reconnect' if error.status in (401, 403) else 'error'
            message = error.message
        with store.scope(who) as r:
            locked_account(r, account['id'])
            # A slower response must never replace a newer test result from another tab.
            prior = last_check(r, account['id'])
            if prior and prior['checked_at'] > started:
                return prior
            check = dict(status=status, message=message, checked_at=started)
            r.log('jira.connection_checked', account=account['id'], check=check)
            return check

    @app.post('/api/jira/connect')
    def connect(request: Request, data: ConnectionGuard | None = None):
        # Older clients omit this field. An explicit null means the page showed no connection.
        disconnected = data is not None and 'account_id' in data.model_fields_set and data.account_id is None
        return {'url': cloud.start(owner(request), request.cookies['echooo_owner'],
                                   data.account_id if data else None, expect_disconnected=disconnected)}

    @app.get('/api/jira/callback', include_in_schema=False)
    def callback():
        # The main session cookie is SameSite=Strict. Complete via a same-origin POST.
        return FileResponse(ROOT / 'web' / 'jira-callback.html')

    @app.post('/api/jira/complete')
    async def complete(request: Request, data: Completion):
        await cloud.complete(owner(request), request.cookies['echooo_owner'], data.state, data.code)
        return {'ok': True}

    @app.delete('/api/jira')
    def disconnect(request: Request, data: DisconnectGuard | None = None):
        with store.scope(owner(request)) as r:
            r.c.execute(delete(db.jira_oauth_states).where(db.jira_oauth_states.c.owner_id == r.owner))
            locked_account(r, data.account_id if data else None)
            if data and data.expected_binding_ids is not None:
                current = {b['id'] for b in r.list(db.jira_projects)}
                if current != set(data.expected_binding_ids):
                    raise Problem('Project bindings changed. Refresh and review them before disconnecting.', 409)
            cloud.disconnect(r)
        return {'ok': True}

    @app.get('/api/jira/sites/{sid}/projects')
    async def projects(request: Request, sid: str, refresh: bool = False):
        who = owner(request)
        return await choices(who, site_context(who, sid), refresh=refresh)

    @app.get('/api/jira/sites/{sid}/projects/{pid}/types')
    async def issue_types(request: Request, sid: str, pid: str, refresh: bool = False):
        who = owner(request)
        return await choices(who, site_context(who, sid), pid, refresh=refresh)

    @app.put('/api/jira/projects/{domain}')
    async def bind(request: Request, domain: str, data: Binding):
        who = owner(request)
        b = site_context(who, data.site_id)
        if data.account_id and data.account_id != b['account_id']:
            raise Problem('The Jira connection changed. Refresh and try again.', 409)
        with store.scope(who) as r:
            need(r.get(db.domains, domain), 'Echooo project')
        projects = await choices(who, b)
        project = need(next((p for p in projects if p['id'] == data.project_id), None), 'Jira project')
        options = await choices(who, b, project['id'])
        issue_type = need(next((i for i in options if i['id'] == data.type_id), None), 'Issue type')
        with store.scope(who) as r:
            locked_account(r, b['account_id'])
            need(r.c.execute(select(db.domains.c.id).where(
                db.domains.c.owner_id == who, db.domains.c.id == domain).with_for_update()).scalar_one_or_none(),
                'Echooo project')
            existing = one(r, db.jira_projects, db.jira_projects.c.domain_id == domain)
            data.verify(existing)
            if existing:
                if (existing['account_id'] == b['account_id'] and existing['site_id'] == b['site_id']
                        and existing['project']['id'] == project['id'] and existing['issue_type']['id'] == issue_type['id']):
                    if existing['project'] != project or existing['issue_type'] != issue_type:
                        r.change(db.jira_projects, existing['id'], project=project, issue_type=issue_type)
                    return {**existing, 'project': project, 'issue_type': issue_type}
                r.remove(db.jira_projects, existing['id'])
            r.log('jira.project_bound', domain_id=domain, project=project['key'])
            return r.add(db.jira_projects, domain_id=domain, project=project, issue_type=issue_type, **b)

    @app.delete('/api/jira/projects/{domain}')
    def unbind(request: Request, domain: str, data: BindingGuard | None = None):
        with store.scope(owner(request)) as r:
            locked_account(r, data.account_id if data else None)
            binding = one(r, db.jira_projects, db.jira_projects.c.domain_id == domain)
            if data:
                data.verify(binding)
            if binding:
                r.remove(db.jira_projects, binding['id'])
                r.log('jira.project_unbound', domain_id=domain, project=binding['project']['key'])
        return {'ok': True}

    base = '/api/meetings/{mid}/jira'

    @app.get(base)
    def meeting_state(request: Request, mid: str):
        with store.scope(owner(request)) as r:
            b = current_binding(r, mid)
            rows = r.list(db.jira_changes, db.jira_changes.c.meeting_id == mid)
            revisions = dict(r.c.execute(select(db.meeting_findings.c.id, db.meeting_findings.c.revision).where(
                db.meeting_findings.c.meeting_id == mid, db.meeting_findings.c.owner_id == r.owner)).all())
            return dict(binding=b, changes=[public_change(row) for row in rows
                if row['status'] not in {'draft', 'failed'}
                or draft_matches(r, row, b, revisions.get(row['finding_id']))])

    def verify_destination(who, mid, original):
        with store.scope(who) as r:
            current = current_binding(r, mid)
            if not current or any(current[k] != original[k] for k in ('id', 'account_id')):
                raise Problem('The Jira connection or project changed. Refresh and try again.', 409)

    @app.get(base + '/people')
    async def people(request: Request, mid: str, q: str):
        who = owner(request)
        with store.scope(who) as r:
            b = need(current_binding(r, mid), 'Jira binding')
        people = await changes.people(who, b, q[:160])
        verify_destination(who, mid, b)
        return people

    @app.get(base + '/progress')
    async def progress(request: Request, mid: str):
        who = owner(request)
        with store.scope(who) as r:
            binding = current_binding(r, mid)
            if not binding:
                return []
            receipts = changes.linked_issues(r, mid, binding)
        tickets = await changes.progress(who, binding, receipts)
        verify_destination(who, mid, binding)
        return tickets

    @app.get(base + '/opening')
    async def opening(request: Request, mid: str, offset: int = Query(0, ge=-720, le=840)):
        who = owner(request)
        report = await changes.opening_progress(who, mid, offset)
        app.state.jira_followups.retire_closed(who, mid, report)
        return report

    @app.post(base + '/{fid}/prepare')
    async def prepare(request: Request, mid: str, fid: str, data: Prepare):
        return await changes.prepare(owner(request), mid, fid, data)

    @app.post(base + '/{fid}/decide')
    async def decide(request: Request, mid: str, fid: str, data: Decision):
        return await changes.decide(owner(request), mid, fid, data.revision, data.decision == 'approve')

    @app.post(base + '/{fid}/verify')
    async def verify(request: Request, mid: str, fid: str, data: Verify):
        return await changes.reconcile(owner(request), mid, fid, data.key)

    @app.post(base + '/{fid}/recover')
    async def recover(request: Request, mid: str, fid: str, data: Recovery):
        return await changes.reconcile(owner(request), mid, fid, revision=data.revision, action=data.action)

    install_action_inbox(app, store, owner, changes)
