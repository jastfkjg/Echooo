import json
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

from echooo import database as db
from echooo.app import create_app
from echooo.config import Settings
from test_meeting_followups import add_item, create, domain, ended
from test_multi_owner import other


class JiraService:
    """Atlassian boundary fixture. Count remote writes independently of local receipts."""
    def __init__(self):
        self.project = dict(id='100', key='DEL', name='Atlas Delivery')
        self.maya = dict(accountId='maya', displayName='Maya Rahman', active=True)
        self.items = {}
        self.writes = []
        self.timeout = False
        self.required = []
        self.refreshes = 0

    def __call__(self, req):
        path = req.url.path
        body = json.loads(req.content) if req.content else {}
        def ok(data, code=200):
            return httpx.Response(code, json=data)
        if path == '/oauth/token':
            self.refreshes += int(body['grant_type'] == 'refresh_token')
            return ok(dict(access_token='private-access', refresh_token='private-refresh', expires_in=3600))
        assert req.headers['Authorization'] == 'Bearer private-access'
        if path.endswith('accessible-resources'):
            return ok([dict(id='site', name='Atlas', url='https://atlas.atlassian.net',
                            scopes=['read:jira-work', 'write:jira-work'])])
        part = path.split('/rest/api/3/')[1]
        if part == 'project/search':
            return ok(dict(values=[self.project], isLast=True))
        if part == 'project/100':
            return ok(self.project)
        if part == 'issue/createmeta/100/issuetypes':
            return ok(dict(issueTypes=[dict(id='1', name='Task', subtask=False)], total=1))
        if part == 'issue/createmeta/100/issuetypes/1':
            fields = [dict(fieldId=k, name=k, required=False) for k in ['summary','assignee','duedate']]
            return ok(dict(fields=fields+self.required, total=len(fields+self.required)))
        if part == 'search/jql':
            assert body['jql'].startswith('project = 100')
            return ok({'issues':list(self.items.values())})
        if part == 'user/assignable/search':
            return ok([self.maya])
        if part == 'issue' and req.method == 'POST':
            self.writes.append(body)
            key = str(len(self.writes))
            fields = {**body['fields'], 'project':self.project, 'status':{'name':'To Do'}, 'updated':'first'}
            if fields.get('assignee'):
                fields['assignee'] = self.maya
            result = dict(id=key, key='DEL-'+key, fields=fields,
                          properties={'echooo.approval':body['properties'][0]['value']})
            self.items[key] = result
            if self.timeout:
                raise httpx.ReadTimeout('lost response')
            return ok({'id':key, 'key':result['key']},201)
        if part.startswith('issue/'):
            key=part.split('/')[-1].removeprefix('DEL-')
            if key not in self.items:
                return ok({},404)
            item=self.items[key]
            if req.method == 'PUT':
                self.writes.append(body)
                item['fields'].update(body['fields'])
                item.setdefault('properties', {})['echooo.approval']=body['properties'][0]['value']
                return httpx.Response(204)
            return ok(item)
        raise AssertionError((req.method,part))


@pytest.fixture
def app(tmp_path):
    return create_app(Settings(database_url='sqlite:///'+str(tmp_path/'store.db'), stt_provider='mock',
        llm_provider='mock',tts_provider='browser',public_origin='http://localhost:8000',
        jira_token_key=Fernet.generate_key().decode(),jira_client_id='example',jira_client_secret='test-secret'))


@pytest.fixture
def client(app):
    with TestClient(app) as c:
        c.post('/api/auth/setup',json={'name':'owner','password':'test-password-123'}).raise_for_status()
        yield c


@pytest.fixture
def jira(app):
    service=JiraService()
    app.state.jira.transport=httpx.MockTransport(service)
    return service


def start(client):
    auth=client.post('/api/jira/connect').json()['url']
    params=parse_qs(urlsplit(auth).query)
    assert params['redirect_uri']==['http://localhost:8000/api/jira/callback']
    return {'state':params['state'][0],'code':'test-code'}


def connect(client):
    client.post('/api/jira/complete',json=start(client)).raise_for_status()


def setup_meeting(app, client):
    connect(client)
    team=domain(client,'Customer delivery')
    client.put('/api/jira/projects/'+team,json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    m=create(client,'Delivery weekly',team)
    words='Maya Rahman will run acceptance tests on 2026-12-11.'
    add_item(client,app,m,words,kind='action_item',owner='Maya Rahman',deadline='2026-12-11',deadline_text='2026-12-11')
    base='/api/meetings/'+m['id']
    fid=client.get(base).json()['findings'][0]['id']
    assert client.post(base+'/jira/'+fid+'/prepare',json={}).status_code==409
    client.post(base+'/findings/'+fid+'/review',json={'action':'approve','revision':1}).raise_for_status()
    return m,base+'/jira/'+fid


def test_session_bound_oauth_rotation_and_disconnect(app,client,jira,other):
    grant=start(client)
    stranger=other
    assert stranger.post('/api/jira/complete',json=grant).status_code==409
    client.post('/api/jira/complete',json=grant).raise_for_status()
    assert client.post('/api/jira/complete',json=grant).status_code==409
    assert not stranger.get('/api/jira').json()['sites']
    owner=client.get('/api/auth').json()['user']['id']
    with app.state.store.scope(owner) as r:
        account,=r.list(db.jira_accounts)
        assert 'private-' not in account['credentials']
        r.change(db.jira_accounts,account['id'],expires=0)
    assert client.get('/api/jira/sites/site/projects').json()==[jira.project]
    assert jira.refreshes==1
    assert 'jira_accounts' not in client.get('/api/export').text
    client.delete('/api/jira').raise_for_status()
    assert client.get('/api/jira/sites/site/projects').status_code==404


def test_binding_uses_english_options_without_repeating_provider_calls(app, client, jira):
    connect(client)
    team = domain(client, 'Testing')
    reads = []

    def provider(req):
        reads.append(req.url.path)
        assert req.headers['Accept-Language'] == 'en-US'
        assert req.headers['X-Force-Accept-Language'] == 'true'
        if len(reads) == 1:
            raise httpx.ConnectTimeout('intermittent network failure')
        if req.url.path.endswith('/issuetypes'):
            return httpx.Response(200, json={'total': 4, 'issueTypes': [
                {'id': '1', 'name': '任务'}, {'id': '2', 'name': '长篇故事', 'untranslatedName': 'Epic'},
                {'id': '3', 'name': 'Feature'}, {'id': '4', 'name': '自定义类型'}]})
        return jira(req)

    app.state.jira.transport = httpx.MockTransport(provider)
    base = '/api/jira/sites/site/projects'
    assert client.get(base).json() == [jira.project]
    assert [row['name'] for row in client.get(base+'/100/types').json()] == ['Task', 'Epic', 'Feature', 'Issue type 4']
    assert len(reads) == 3
    payload = {'site_id':'site', 'project_id':'100', 'type_id':'3'}
    path = '/api/jira/projects/'+team
    binding = client.put(path, json=payload).json()
    assert binding['issue_type'] == {'id':'3', 'name':'Feature'}
    assert client.put(path, json=payload).json()['id'] == binding['id']
    assert client.put(path, json={**payload, 'type_id':'99'}).status_code == 404
    assert len(reads) == 3 and not jira.writes

    owner = client.get('/api/auth').json()['user']['id']
    with app.state.store.scope(owner) as r:
        r.change(db.jira_projects, binding['id'], issue_type={'id':'3','name':'功能'})
    assert client.get('/api/jira').json()['bindings'][0]['issue_type']['name'] == 'Feature'
    assert client.put(path, json=payload).json()['id'] == binding['id']

    client.delete('/api/jira').raise_for_status()
    assert client.get(base).status_code == 404
    app.state.jira.transport = httpx.MockTransport(jira)
    connect(client)
    assert [row['name'] for row in client.get(base+'/100/types').json()] == ['Task']


def test_approved_create_readback_next_series_and_dedup(app,client,jira):
    m,path=setup_meeting(app,client)
    draft=client.post(path+'/prepare',json={}).json()
    assert draft['draft']['assignee']=='maya' and draft['draft']['due']=='2026-12-11'
    assert not jira.writes
    old={'revision':draft['revision'],'decision':'approve'}
    draft=client.post(path+'/prepare',json={'revision':draft['revision'],'target':'create','summary':'Run customer acceptance tests'}).json()
    assert client.post(path+'/decide',json=old).status_code==409
    decision={'decision':'approve','revision':draft['revision']}
    applied=client.post(path+'/decide',json=decision).json()
    assert applied['result']['url']=='https://atlas.atlassian.net/browse/DEL-1'
    assert client.post(path+'/decide',json=decision).status_code==409
    assert len(jira.writes)==1 and 'description' not in jira.writes[0]['fields']
    ended(client,m)
    next_m=create(client,'Next delivery',previous_id=m['id'])
    jira.items['1']['fields']['status']['name']='Done'
    assert client.get('/api/meetings/'+next_m['id']+'/jira/progress').json()[0]['status']=='Done'
    unrelated=create(client,'Another project meeting',client.get('/api/meetings/'+m['id']+'/knowledge').json()['project_id'])
    assert client.get('/api/meetings/'+unrelated['id']+'/jira/progress').json()==[]


def test_uncertain_create_is_reconciled_without_replaying(app,client,jira):
    _,path=setup_meeting(app,client)
    draft=client.post(path+'/prepare',json={}).json()
    jira.timeout=True
    assert client.post(path+'/decide',json={'revision':draft['revision'],'decision':'approve'}).status_code==502
    assert client.post(path+'/prepare',json={'revision':3}).status_code==409
    verified=client.post(path+'/verify',json={'key':'DEL-1'})
    assert verified.json()['status']=='applied' and len(jira.writes)==1


def test_update_revalidates_target_and_evidence(app,client,jira):
    m,path=setup_meeting(app,client)
    jira.items['7']={'id':'7','key':'DEL-7','fields':{'project':jira.project,'summary':'Acceptance tests',
        'assignee':None,'duedate':'2026-12-10','updated':'v1','status':{'name':'Open'}}}
    first=client.post(path+'/prepare',json={}).json()
    assert first['draft']['target']=='choose'
    assert client.post(path+'/decide',json={'revision':1,'decision':'approve'}).status_code==409
    second=client.post(path+'/prepare',json={'revision':1,'target':'DEL-7'}).json()
    assert second['draft']['fields']=={'assignee':{'accountId':'maya'},'duedate':'2026-12-11'}
    jira.items['7']['fields']['updated']='v2'
    assert client.post(path+'/decide',json={'revision':2,'decision':'approve'}).status_code==409
    third=client.post(path+'/prepare',json={'revision':2,'target':'DEL-7'}).json()
    with app.state.store.scope(m['owner_id']) as r:
        f=r.get(db.meeting_findings,third['finding_id'])
        u=f['evidence'][0]['utterance_id']
        r.change(db.utterances,u,content='Corrected transcript')
    assert client.post(path+'/decide',json={'revision':3,'decision':'approve'}).status_code==409
    assert not jira.writes


def test_required_fields_skip_and_confirm_update(app,client,jira):
    _,path=setup_meeting(app,client)
    jira.required=[dict(fieldId='customfield_8',name='Customer tier',required=True)]
    draft=client.post(path+'/prepare',json={}).json()
    assert draft['draft']['missing']==['Customer tier']
    assert client.post(path+'/decide',json={'revision':1,'decision':'approve'}).status_code==409
    assert client.post(path+'/decide',json={'revision':1,'decision':'skip'}).json()['status']=='skipped'
    jira.items['7']={'id':'7','key':'DEL-7','fields':{'project':jira.project,'summary':'Acceptance tests',
        'assignee':jira.maya,'duedate':'2026-12-10','updated':'v1','status':{'name':'Open'}}}
    client.post(path+'/prepare',json={'revision':2,'target':'DEL-7'}).raise_for_status()
    client.post(path+'/decide',json={'revision':3,'decision':'approve'}).raise_for_status()
    assert len(jira.writes)==1 and jira.writes[0]['fields']=={'duedate':'2026-12-11'}


def test_overlapping_host_approvals_send_one_create(app,client,jira):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    _,path=setup_meeting(app,client)
    draft=client.post(path+'/prepare',json={}).json()
    entered,release=threading.Event(),threading.Event()
    def delayed(req):
        if req.method=='POST' and req.url.path.endswith('/issue'):
            entered.set()
            assert release.wait(5)
        return jira(req)
    app.state.jira.transport=httpx.MockTransport(delayed)
    # A second application client on its own event loop models another worker.
    with TestClient(app) as second:
        second.cookies.update(client.cookies)
        decision={'decision':'approve','revision':draft['revision']}
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending=pool.submit(client.post,path+'/decide',json=decision)
            try:
                assert entered.wait(5)
                assert second.post(path+'/decide',json=decision).status_code==409
            finally:
                release.set()
            assert pending.result().status_code==200
    assert len(jira.writes)==1


def test_foreign_binding_issue_and_changed_binding_cannot_be_applied(app,client,jira,other):
    m,path=setup_meeting(app,client)
    assert other.get(path.rsplit('/',1)[0]).status_code==404
    assert other.post(path+'/prepare',json={}).status_code==404
    jira.items['8']={'id':'8','key':'OTHER-8','fields':{'project':{'id':'200'},'summary':'Different customer',
        'assignee':None,'duedate':None,'updated':'v1','status':{'name':'Open'}}}
    assert client.post(path+'/prepare',json={'target':'8'}).status_code==409
    draft=client.post(path+'/prepare',json={}).json()
    team=client.get('/api/meetings/'+m['id']+'/knowledge').json()['project_id']
    client.delete('/api/jira/projects/'+team).raise_for_status()
    client.put('/api/jira/projects/'+team,json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    assert client.post(path+'/decide',json={'revision':draft['revision'],'decision':'approve'}).status_code==409
    assert not jira.writes


def test_new_match_after_draft_requires_another_review(app,client,jira):
    _,path=setup_meeting(app,client)
    draft=client.post(path+'/prepare',json={}).json()
    jira.items['9']={'id':'9','key':'DEL-9','fields':{'project':jira.project,'summary':'Acceptance tests',
        'assignee':None,'duedate':None,'updated':'v1','status':{'name':'Open'}}}
    result=client.post(path+'/decide',json={'revision':draft['revision'],'decision':'approve'})
    assert result.status_code==409 and 'matches' in result.json()['detail']
    assert not jira.writes


@pytest.mark.parametrize('decision', ['create', 'keep'])
def test_review_action_from_transcript_or_summary(app, client, jira, other, decision):
    connect(client)
    project = domain(client, 'Delivery')
    client.put('/api/jira/projects/'+project, json={'site_id':'site', 'project_id':'100', 'type_id':'1'}).raise_for_status()
    meeting = create(client, 'Launch handoff', project)
    add_item(client, app, meeting, 'Maya will prepare the launch checklist.', kind='action_item', owner='Maya')
    base = '/api/meetings/' + meeting['id']
    inbox = base + '/action-inbox'
    item, = client.get(inbox).json()
    assert item['status'] == 'provisional'
    assert client.get('/api/jira/action-inbox').json()[meeting['id']]['pending'] == 1
    assert meeting['id'] not in other.get('/api/jira/action-inbox').json()
    assert other.get(inbox).status_code == 404
    first, = client.get(inbox+'/surface').json()
    assert first['status'] == 'ready'
    path = inbox+'/'+item['id']
    draft = client.post(path+'/stage', json={}).json()
    assert client.post(path+'/stage', json={}).json() == draft
    assert client.get(inbox).json()[0]['status'] == 'provisional'
    assert not jira.writes
    approval = {'revision':draft['revision'], 'decision':decision}
    assert client.post(path+'/confirm', json={**approval, 'revision':draft['revision']+1}).status_code == 409
    assert not jira.writes
    reply = client.post(path+'/confirm', json=approval)
    reply.raise_for_status()
    result, = client.get(inbox+'/surface').json()
    assert result['status'] == ('applied' if decision == 'create' else 'skipped')
    if decision == 'create':
        assert result['ticket']['key'] == reply.json()['result']['key']
        assert result['project_name'] == draft['draft']['project']['name']
        assert result['issue_type'] == draft['draft']['issue_type']
    assert not client.get(inbox).json()
    assert client.get(base+'/findings').json()['findings'][0]['status'] == 'approved'
    assert client.post(path+'/confirm', json=approval).status_code == 409
    assert len(jira.writes) == (1 if decision == 'create' else 0)


def pending_action(app, client):
    connect(client)
    project = domain(client, 'Delivery')
    client.put('/api/jira/projects/'+project, json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    m = create(client, 'Weekly review', project)
    add_item(client, app, m, 'Maya will send the report next Friday.', kind='action_item',
             owner='Maya', deadline_text='next Friday')
    base = '/api/meetings/'+m['id']
    item, = client.get(base+'/action-inbox').json()
    return base, base+'/action-inbox/'+item['id'], base+'/jira/'+item['id']


def existing_ticket(jira):
    jira.items['7'] = dict(id='7', key='DEL-7', fields=dict(project=jira.project, summary='Send the report',
        status={'name':'Open'}, updated='v1', assignee=jira.maya, duedate='2026-12-10'))


def test_refresh_after_conflict_can_link_without_writing(app, client, jira):
    base, path, _ = pending_action(app, client)
    draft = client.post(path+'/stage', json={}).json()
    existing_ticket(jira)
    assert client.post(path+'/confirm', json={'revision':draft['revision'],'decision':'create'}).status_code == 409
    item, = client.get(base+'/action-inbox').json()
    fresh = client.post(path+'/stage', json={'refresh':True, 'revision':item['change_revision']}).json()
    assert fresh['draft']['target'] == 'choose'
    match, = fresh['draft']['matches']
    assert match['url'] == 'https://atlas.atlassian.net/browse/DEL-7'
    selected = client.post(path+'/stage', json={'revision':fresh['revision'],'target':match['id']}).json()
    assert selected['draft']['fields'] == {}
    for wrong in ('create', 'update'):
        assert client.post(path+'/confirm', json={'revision':selected['revision'],'decision':wrong}).status_code == 409
    result = client.post(path+'/confirm', json={'revision':selected['revision'],'decision':'link'}).json()
    assert result['result']['key'] == 'DEL-7' and result['result']['person'] == 'Maya Rahman'
    assert not jira.writes and not client.get(base+'/action-inbox').json()


def test_inbox_update_requires_explicit_edit_and_returns_jira_values(app, client, jira):
    base, path, _ = pending_action(app, client)
    existing_ticket(jira)
    draft = client.post(path+'/stage', json={'target':'DEL-7'}).json()
    assert draft['draft']['fields'] == {}
    edit = client.post(path+'/stage', json={'revision':draft['revision'], 'target':'7',
        'summary':'Final report', 'due':'2026-12-18'}).json()
    assert client.post(path+'/confirm', json={'revision':edit['revision'],'decision':'link'}).status_code == 409
    result = client.post(path+'/confirm', json={'revision':edit['revision'],'decision':'update'}).json()
    assert jira.writes[0]['fields'] == {'summary':'Final report', 'duedate':'2026-12-18'}
    ticket = client.get(base+'/action-inbox/surface').json()[0]['ticket']
    assert ticket == result['result'] and ticket['snapshot']
    assert (ticket['summary'],ticket['due']) == ('Final report','2026-12-18')
    assert client.get(base+'/findings').json()['findings'][0]['status'] == 'approved'


def test_offline_keep_needs_no_jira_and_can_be_reopened(app, client, jira):
    base, path, _ = pending_action(app, client)
    app.state.jira.transport = httpx.MockTransport(lambda req: httpx.Response(503))
    assert client.post(path+'/stage', json={}).status_code == 502
    item, = client.get(base+'/action-inbox').json()
    body = dict(binding=item['binding'], revision=item['change_revision'], source_revision=item['revision'])
    assert client.post(path+'/keep', json={**body, 'source_revision':2}).status_code == 409
    assert client.post(path+'/keep', json=body).json()['status'] == 'skipped'
    assert not client.get(base+'/action-inbox').json()
    assert client.get(base+'/findings').json()['findings'][0]['status'] == 'approved'
    assert client.post(path+'/keep', json=body).status_code == 409
    app.state.jira.transport = httpx.MockTransport(jira)
    assert client.post(path+'/stage?reopen=true', json={}).json()['status'] == 'draft'
    assert not jira.writes


@pytest.mark.parametrize('edited', [False, True])
def test_connect_timeout_is_retryable_but_never_replayed(app, client, jira, edited):
    base, path, _ = pending_action(app, client)
    values = {'summary':'Edited report', 'assignee':'maya', 'due':'2026-12-18'} if edited else {}
    staged = client.post(path+'/stage', json=values).json()
    def offline(req):
        if req.url.path.endswith('/issue'):
            raise httpx.ConnectTimeout('not sent')
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(offline)
    assert client.post(path+'/confirm', json={'revision':staged['revision'],'decision':'create'}).status_code == 502
    item, = client.get(base+'/action-inbox').json()
    assert item['change_status'] == 'failed' and not jira.writes
    app.state.jira.transport = httpx.MockTransport(jira)
    fresh = client.post(path+'/stage',json={'refresh':True,'revision':item['change_revision']}).json()
    assert not jira.writes and fresh['draft']['fields'] == staged['draft']['fields']
    result = client.post(path+'/confirm', json={'revision':fresh['revision'],'decision':'create'}).json()
    assert result['result']['person'] == ('Maya Rahman' if edited else None)
    assert result['result']['due'] == values.get('due')
    assert len(jira.writes) == 1


def test_retry_edited_ticket_never_applies_edits_to_another_target(app, client, jira):
    base, path, _ = pending_action(app, client)
    existing_ticket(jira)
    staged = client.post(path+'/stage', json={'target':'DEL-7', 'summary':'Updated report', 'due':None}).json()
    def offline(req):
        if req.method == 'PUT':
            raise httpx.ConnectTimeout('not sent')
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(offline)
    assert client.post(path+'/confirm', json={'revision':staged['revision'],'decision':'update'}).status_code == 502
    item, = client.get(base+'/action-inbox').json()
    app.state.jira.transport = httpx.MockTransport(jira)
    fresh = client.post(path+'/stage', json={'refresh':True,'revision':item['change_revision']}).json()
    assert fresh['draft']['fields'] == {'summary':'Updated report', 'duedate':None}
    jira.items['8'] = dict(id='8', key='DEL-8', fields={**jira.items['7']['fields'], 'summary':'Other ticket'})
    other_ticket = client.post(path+'/stage', json={'target':'DEL-8','revision':fresh['revision']}).json()
    assert other_ticket['draft']['summary'] == 'Other ticket' and other_ticket['draft']['fields'] == {}
    assert not jira.writes


def test_refresh_keeps_title_but_requires_review_if_assignee_lost_access(app, client, jira):
    _, path, _ = pending_action(app, client)
    draft = client.post(path+'/stage', json={'summary':'Report for review', 'assignee':'maya'}).json()
    jira.maya['active'] = False
    fresh = client.post(path+'/stage', json={'refresh':True, 'revision':draft['revision']}).json()
    assert fresh['draft']['summary'] == 'Report for review' and fresh['draft']['assignee'] is None
    assert fresh['draft']['missing'] and not jira.writes
    assert client.post(path+'/confirm', json={'revision':fresh['revision'],'decision':'create'}).status_code == 409
    fixed = client.post(path+'/stage', json={'target':'create','assignee':None,'revision':fresh['revision']}).json()
    assert not fixed['draft']['missing'] and fixed['draft']['summary'] == 'Report for review'


def test_readback_failure_preserves_success_and_blocks_duplicate(app, client, jira):
    base, path, _ = pending_action(app, client)
    staged = client.post(path+'/stage', json={}).json()
    def no_readback(req):
        if req.url.path.endswith('/issue/1'):
            return httpx.Response(503)
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(no_readback)
    result = client.post(path+'/confirm',json={'revision':staged['revision'],'decision':'create'}).json()
    assert result['status']=='applied' and result['result']['key']=='DEL-1'
    assert 'snapshot' not in result['result']
    assert not client.get(base+'/action-inbox').json()
    assert client.post(path+'/stage',json={}).status_code == 404
    assert len(jira.writes) == 1


@pytest.mark.parametrize('resolution', ['found', 'late', 'retry', 'keep'])
def test_uncertain_delivery_stays_visible_and_rechecks_before_resolution(app, client, jira, resolution):
    base, path, issue_path = pending_action(app, client)
    draft = client.post(path+'/stage',json={}).json()
    jira.timeout = True
    assert client.post(path+'/confirm',json={'revision':draft['revision'],'decision':'create'}).status_code == 502
    pending, = client.get(base+'/action-inbox').json()
    revision = pending['delivery']['revision']
    assert client.get('/api/jira/action-inbox').json()[base.split('/')[-1]]['pending']==1
    assert client.post(path+'/stage',json={}).status_code == 404
    recover = issue_path+'/recover'
    assert client.post(recover,json={'revision':revision,'action':'retry'}).status_code == 409
    if resolution!='found':
        hidden = jira.items.pop('1')
        existing_ticket(jira)
    checked = client.post(recover,json={'revision':revision,'action':'check'}).json()
    if resolution=='found':
        assert checked['status']=='applied' and checked['result']['key']=='DEL-1'
    else:
        assert checked['status']=='uncertain' and checked['result']['checked']
        assert client.post(recover,json={'revision':revision,'action':'retry'}).status_code == 409
        if resolution=='late':
            jira.items['1']=hidden
        answer = client.post(recover,json={'revision':checked['revision'],
            'action':'keep' if resolution=='keep' else 'retry'}).json()
        assert answer['status']=={'late':'applied','retry':'failed','keep':'skipped'}[resolution]
        if resolution=='retry':
            assert client.post(path+'/stage',json={}).json()['status']=='draft'
    assert len(jira.writes)==1


@pytest.mark.parametrize('case', ['create', 'keep', 'corrected', 'verifying'])
def test_review_saved_action_before_recording_stops(app, client, jira, case):
    import asyncio
    from echooo.models import STTEvent, STTEventType
    from test_meeting_findings import await_findings

    connect(client)
    default = next(d['id'] for d in client.get('/api/domains').json() if d['name'] == 'default')
    client.put('/api/jira/projects/'+default, json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    meeting = client.post('/api/meetings', json={'title':'Live review'}).json()
    mid, who = meeting['id'], meeting['owner_id']
    base = '/api/meetings/'+mid
    assert client.get(base).json()['knowledge']['project_id'] == default
    manager = app.state.meeting_findings
    transcriptions = app.state.meeting_transcriptions
    gate = asyncio.Event()

    class Model:
        async def json_call(self, prompt, data, fast=False):
            if data['existing_findings']:
                await gate.wait()
                return {'findings':[]}
            row = data['new_records'][0]
            return {'findings':[dict(kind='action_item', statement=row['content'],
                evidence=[dict(utterance_id=row['id'], quote=row['content'])])]}

    manager.enabled, manager.delay, manager.ai = True, 0, Model()
    with client.websocket_connect('/ws/meetings/'+mid) as ws:
        assert ws.receive_json()['type'] == 'warning'
        rid = ws.receive_json()['recording']['id']
        ws.send_bytes(bytes(64000))
        assert ws.receive_json()['type'] == 'saved'
        transcriptions.state(who, mid, rid, phase='live')
        writer = transcriptions.writer(who, mid, rid)
        def say(turn, text):
            event = STTEvent(type=STTEventType.FINAL, transcript=text, raw={'turn_order':turn,
                'speaker_label':'B','words':[{'text':text,'start':(turn-1)*1000,'end':turn*1000}]})
            return client.portal.call(writer.consume, event, 0, 1, 2000)[0]
        first = say(1, 'I will send the budget estimates for review.')
        await_findings(client, base)
        say(2, 'Let us move on to the next topic.')
        try:
            await_findings(client, base, phase='processing')
            assert client.get(base).json()['recording']
            inbox = base+'/action-inbox'
            action, = client.get(inbox+'/surface').json()
            assert action['status'] == 'ready'
            path = inbox+'/'+action['id']
            draft = client.post(path+'/stage', json={}).json()
            assert not jira.writes
            if case == 'corrected':
                with app.state.store.scope(who) as r:
                    r.change(db.utterances, first['id'], content='There was no commitment.')
            if case == 'verifying':
                transcriptions.state(who, mid, rid, phase='verifying')
            blocked = case in ('corrected', 'verifying')
            approval = dict(revision=draft['revision'], decision='keep' if case=='keep' else 'create')
            reply = client.post(path+'/confirm', json=approval)
            assert reply.status_code == (409 if blocked else 200), reply.text
            if blocked:
                assert not client.get(inbox+'/surface').json()
            else:
                assert reply.json()['status'] == ('skipped' if case=='keep' else 'applied')
                assert client.post(path+'/confirm', json=approval).status_code == 409
            assert len(jira.writes) == int(case=='create')
        finally:
            client.portal.call(gate.set)
        ws.send_text('stop')
        assert ws.receive_json()['type'] == 'stopped'
