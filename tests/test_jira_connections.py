"""Connection tests exercise the OAuth boundary without issuing Jira writes."""
import httpx
import pytest

from echooo import database as db
from test_jira import app, client, connect, domain, jira, other, start


def state(client):
    response = client.get('/api/jira')
    response.raise_for_status()
    return response.json()


def bind(client):
    connect(client)
    project = domain(client, 'Atlas')
    url = '/api/jira/projects/' + project
    payload = dict(site_id='site', project_id='100', type_id='1', expected_binding_id=None,
                   account_id=state(client)['account_id'])
    response = client.put(url, json=payload)
    response.raise_for_status()
    return url, payload, response.json()


def test_verification_contacts_atlassian_refreshes_and_persists_for_one_owner(client, app, jira, other):
    connect(client)
    original = state(client)
    assert original['check'] is None
    owner = client.get('/api/auth').json()['user']['id']
    with app.state.store.scope(owner) as r:
        r.change(db.jira_accounts, original['account_id'], expires=0)
    calls = []
    def provider(req):
        calls.append(req.url.path)
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(provider)
    result = client.post('/api/jira/test', json={'account_id':original['account_id']})
    result.raise_for_status()
    check = result.json()
    assert check['status'] == 'ok' and check['checked_at'] > 0
    assert state(client)['check'] == check
    assert calls == ['/oauth/token', '/oauth/token/accessible-resources']
    assert not jira.writes and 'private-' not in str(state(client))
    assert other.post('/api/jira/test', json={'account_id':original['account_id']}).status_code == 404
    assert state(other)['check'] is None
    assert len(calls) == 2


@pytest.mark.parametrize(('code','status'), [(401,'reconnect'), (403,'reconnect'), (429,'error'), (503,'error')])
def test_failed_verification_is_recoverable_and_does_not_drop_bindings(client, app, jira, code, status):
    _, _, binding = bind(client)
    app.state.jira.transport = httpx.MockTransport(lambda req: httpx.Response(code, json={'message':'private-response'}))
    check = client.post('/api/jira/test').json()
    assert check['status'] == status and 'private-response' not in str(check)
    assert state(client)['check'] == check
    assert state(client)['bindings'] == [binding]
    app.state.jira.transport = httpx.MockTransport(jira)
    assert client.post('/api/jira/test').json()['status'] == 'ok'


def test_reconnect_preserves_binding_identity_but_rejects_stale_grant_forms(client, app, jira):
    path, payload, binding = bind(client)
    client.post('/api/jira/test').raise_for_status()
    connect(client)
    current = state(client)
    new_id = current['account_id']
    assert new_id != binding['account_id'] and current['check'] is None
    assert current['bindings'] == [{**binding, 'account_id':new_id}]
    assert client.put(path, json={**payload, 'expected_binding_id':binding['id']}).status_code == 409
    for endpoint in ('/api/jira/test', '/api/jira/connect'):
        assert client.post(endpoint, json={'account_id':binding['account_id']}).status_code == 409
    for endpoint in (path, '/api/jira'):
        assert client.request('DELETE', endpoint, json={'account_id':binding['account_id']}).status_code == 409
    assert state(client) == current
    assert client.post('/api/jira/test').json()['status'] == 'ok'


@pytest.mark.parametrize(('key','value'), [('id','another-site'),('url','https://other.atlassian.net'),
                                         ('scopes',['read:jira-work'])])
def test_wrong_or_partial_site_grant_leaves_existing_connection_intact(client, app, jira, key, value):
    bind(client)
    old = state(client)
    def changed_grant(req):
        response = jira(req)
        if not req.url.path.endswith('accessible-resources'):
            return response
        site, = response.json()
        return httpx.Response(200, json=[{**site, key:value}])
    app.state.jira.transport = httpx.MockTransport(changed_grant)
    response = client.post('/api/jira/complete', json=start(client))
    assert response.status_code in (403,409)
    assert state(client) == old
    assert client.post('/api/jira/test').json()['status'] == 'reconnect'
    assert not jira.writes


def test_stale_create_edit_unbind_and_foreign_owner_cannot_replace_current_binding(client, app, jira, other):
    path, payload, current = bind(client)
    assert client.put(path, json=payload).status_code == 409
    assert client.put(path, json={**payload,'expected_binding_id':'stale'}).status_code == 409
    guard = dict(account_id=current['account_id'], expected_binding_id=current['id'])
    assert client.request('DELETE',path,json={**guard,'expected_binding_id':'stale'}).status_code == 409
    assert other.request('DELETE',path,json=guard).status_code == 409
    assert state(client)['bindings'] == [current]
    client.request('DELETE',path,json=guard).raise_for_status()
    assert state(client)['bindings'] == []
    assert client.put(path,json={**payload,**guard}).status_code == 409
    new = client.put(path,json=payload).json()
    assert new['id'] != current['id']
    assert client.request('DELETE',path,json=guard).status_code == 409
    assert state(client)['bindings'] == [new]


def test_newer_oauth_attempt_and_disconnect_invalidate_late_responses(client, app, jira):
    bind(client)
    previous = start(client)
    active = start(client)
    assert client.post('/api/jira/complete',json=previous).status_code == 409
    client.post('/api/jira/complete',json=active).raise_for_status()
    owner = client.get('/api/auth').json()['user']['id']
    def disconnecting(req):
        with app.state.store.scope(owner) as r:
            app.state.jira.disconnect(r)
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(disconnecting)
    assert client.post('/api/jira/test').status_code == 409
    assert state(client)['bindings'] == [] and state(client)['check'] is None


def test_stale_disconnected_page_cannot_replace_an_existing_grant(client, jira):
    fresh = client.post('/api/jira/connect', json={'account_id':None})
    fresh.raise_for_status()
    connect(client)
    current = state(client)
    assert client.post('/api/jira/connect', json={'account_id':None}).status_code == 409
    assert state(client) == current


def test_disconnect_reviews_the_exact_bindings_that_will_be_removed(client, jira):
    path, payload, initial = bind(client)
    guard = dict(account_id=initial['account_id'], expected_binding_ids=[initial['id']])
    second = '/api/jira/projects/' + domain(client, 'Other project')
    additional = client.put(second, json=payload).json()
    assert client.request('DELETE', '/api/jira', json=guard).status_code == 409
    guard['expected_binding_ids'].append(additional['id'])
    client.delete(path).raise_for_status()
    replacement = client.put(path, json=payload).json()
    assert client.request('DELETE', '/api/jira', json=guard).status_code == 409
    assert {row['id'] for row in state(client)['bindings']} == {replacement['id'], additional['id']}
    guard['expected_binding_ids'] = [replacement['id'], additional['id']]
    client.request('DELETE', '/api/jira', json=guard).raise_for_status()
    assert state(client)['account_id'] is None and not state(client)['bindings']


def test_retry_project_and_issue_type_choices_after_access_changes(client, app, jira):
    connect(client)
    calls = []
    def provider(req):
        calls.append(req.url.path)
        if req.url.path.endswith('/issuetypes'):
            return httpx.Response(200, json={'total':0, 'issueTypes':[]})
        return httpx.Response(200, json={'isLast':True, 'values':[]})
    app.state.jira.transport = httpx.MockTransport(provider)
    projects = '/api/jira/sites/site/projects'
    types = projects + '/100/types'
    assert client.get(projects).json() == client.get(types).json() == []
    assert len(calls) == 2
    app.state.jira.transport = httpx.MockTransport(jira)
    assert client.get(projects+'?refresh=true').json() == [jira.project]
    assert client.get(types+'?refresh=true').json() == [{'id':'1','name':'Task'}]
    # Explicit retries also replace a non-empty but outdated catalog.
    jira.project = dict(jira.project, name='New name')
    assert client.get(projects+'?refresh=true').json() == [jira.project]
    assert client.get(projects).json() == [jira.project]
