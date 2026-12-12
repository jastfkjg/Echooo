"""A private Jira check must not alter the public opening or any linked ticket."""
from datetime import date

import httpx
import pytest

from echooo import assistant_voice, database as db
from echooo.jira_cloud import issue_snapshot
from echooo.jira_progress import due_state, opening_report
from test_jira import app, client, connect, jira, start
from test_meeting_followups import act, add_item, create, domain, ended, path, view
from test_multi_owner import other
from test_opening_recap import preview


@pytest.fixture
def project(client, jira):
    connect(client)
    return bind(client, 'Delivery')


def bind(client, name):
    project = domain(client, name)
    client.put('/api/jira/projects/' + project, json={
        'site_id':'site', 'project_id':'100', 'type_id':'1'}).raise_for_status()
    return project


def link(client, app, jira, meeting, number, title='Internal Jira title'):
    issue = str(number)
    jira.items.setdefault(issue, dict(id=issue, key='DEL-'+issue, fields=dict(
        project=jira.project, summary=title, status=status('Backlog', 'new'), updated='v1',
        assignee=jira.maya, duedate='2026-12-10')))
    add_item(client, app, meeting, 'Check the deliverable.', kind='action_item')
    inbox = path(meeting) + '/action-inbox'
    item, = client.get(inbox).json()
    url = inbox + '/' + item['id']
    draft = client.post(url + '/stage', json={'target':issue}).json()
    client.post(url + '/confirm', json={'revision':draft['revision'], 'decision':'link'}).raise_for_status()
    return jira.items[issue]['fields']


def status(name, category):
    return dict(name=name, statusCategory={'key':category})


def room(client, project, *meetings):
    ids = [m['id'] for m in meetings]
    p = preview(client, ids, project_id=project)
    return create(client, 'Sprint planning', project, source_meeting_ids=ids, preview_id=p['preview_id'])


def test_live_categories_dates_and_field_changes_from_confirmation(client, app, project, jira, monkeypatch):
    monkeypatch.setattr('echooo.jira_changes.local_day', lambda offset: date(2026,12,13))
    prior = create(client, 'Previous meeting', project)
    one = link(client, app, jira, prior, 1)
    two = link(client, app, jira, prior, 2)
    three = link(client, app, jira, prior, 3)
    four = link(client, app, jira, prior, 4)
    ended(client, prior)
    target = room(client, project, prior)
    link(client, app, jira, target, 5)
    one.update(status=status('Shipped','done'))
    two.update(status=status('In review','indeterminate'), assignee=None, duedate='2026-12-11')
    three.update(duedate='2026-12-13')
    four.update(status={'name':'Custom workflow'})
    followups = view(client, target)
    url = path(target)+'/jira/opening'
    report = client.get(url, params={'offset':480}).json()
    assert report['scope'] == followups['jira_scope'] and report['day'] == '2026-12-13'
    assert report['counts'] == dict(total=4, done=1, in_progress=1, todo=1, today=1, overdue=1,
                                    unknown=1, unavailable=0)
    assert report['change_counts'] == dict(total=4, compared=4, status=3, assignee=1, due=2)
    late, today, unknown, done = report['tickets']
    assert late['key'] == 'DEL-2' and late['due_state'] == 'overdue'
    assert late['previous'] == dict(person='Maya Rahman', due='2026-12-10', status='Backlog')
    assert late['url'] == 'https://atlas.atlassian.net/browse/DEL-2'
    assert late['source']['id'] == prior['id'] and today['due_state'] == 'today'
    assert unknown['due_state'] is None and done['due_state'] is None
    assert 'Can we discuss' in report['speech'] and 'Internal Jira' not in str(followups)
    assert 'DEL-' not in followups['opening']['text']
    two.update(status=status('Done','done'))
    updated = client.get(url).json()
    assert updated['counts']['overdue'] == 0 and updated['counts']['done'] == 2
    assert updated['token'] != report['token'] and not jira.writes
    assert client.get(url, params={'offset':900}).status_code == 422


def test_series_deduplicates_and_respects_explicit_sources_and_projects(client, app, project, jira, other):
    first = create(client, 'First', project)
    fields = link(client, app, jira, first, 7)
    ended(client, first)
    fields.update(status=status('Testing','indeterminate'))
    second = create(client, 'Second', previous_id=first['id'])
    link(client, app, jira, second, 7)
    link(client, app, jira, second, 9)
    ended(client, second)
    foreign = create(client, 'Other', bind(client, 'Other project'))
    link(client, app, jira, foreign, 8)
    ended(client, foreign)
    fields.update(status=status('Done','done'))
    third = create(client, 'Third', previous_id=second['id'])
    reads = []
    def provider(req):
        reads.append(req.url.path.split('/')[-1])
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(provider)
    assert view(client, third)['jira_scope'] and not reads
    url = path(third)+'/jira/opening'
    assert other.get(url).status_code == 404
    report = client.get(url).json()
    assert report['change_counts'] == dict(total=1, compared=2, status=1, assignee=0, due=0)
    tickets = report['tickets']
    assert sorted(reads) == ['7', '9']
    ticket = next(t for t in tickets if t['key']=='DEL-7')
    assert ticket['previous']['status'] == 'Testing' and ticket['source']['id'] == second['id']
    choice = [first['id'],foreign['id']]
    p = preview(client, choice, project_id=project, include_other_projects=True)
    selected = create(client, 'Selected', project, source_meeting_ids=choice, preview_id=p['preview_id'],
                      include_other_projects=True)
    only, = client.get(path(selected)+'/jira/opening').json()['tickets']
    assert only['key'] == 'DEL-7' and only['previous']['status'] == 'Backlog'
    for m in (create(client, 'Fresh', project),
              create(client, 'Opt out', previous_id=second['id'],source_meeting_ids=[])):
        assert view(client, m)['jira_scope'] is None
        assert client.get(path(m)+'/jira/opening').json() is None
    ended(client, third)
    assert client.get(url).json() is None and not jira.writes


def test_partial_failure_is_not_reported_as_progress_and_recovers(client, app, project, jira):
    prior = create(client, 'Previous', project)
    link(client, app, jira, prior, 1)
    link(client, app, jira, prior, 2)
    ended(client, prior)
    target = create(client, 'Next', previous_id=prior['id'])
    url = path(target)+'/jira/opening'
    ticket = jira.items.pop('1')
    report = client.get(url).json()
    assert report['counts']['unavailable'] == 1 and report['counts']['todo'] == 1
    assert report['change_counts'] == dict(total=0, compared=1, status=0, assignee=0, due=0)
    unavailable, = [t for t in report['tickets'] if t.get('error')]
    assert unavailable['key']=='DEL-1' and 'summary' not in unavailable and 'previous' not in unavailable
    jira.items['1'] = ticket
    assert client.get(url).json()['counts']['unavailable'] == 0
    assert not jira.writes


def snapshot(**fields):
    return dict(issue_snapshot(dict(id='1', key='DEL-1', fields={
        'project': {'id': '100'}, 'summary': 'Report', **fields})), snapshot=True, url='https://jira.test/browse/DEL-1')


def comparison(baseline, current):
    scope = 'scope', {}, [dict(mid='prior', title='Planning', created_at=1, result=baseline)]
    return opening_report(scope, [current], date(2026, 12, 13))


def test_hidden_fields_are_not_assignee_or_due_date_removals_or_new_values():
    full = snapshot(status=status('Review', 'indeterminate'), duedate='2026-12-10',
                    assignee={'accountId':'jo', 'displayName':'Jo'})
    hidden = snapshot(status={}, assignee={})
    assert set(hidden['unknown_fields']) == {'assignee', 'due', 'status'}
    cleared = snapshot(status=status('Done', 'done'), duedate=None, assignee=None)
    assert 'unknown_fields' not in cleared
    for old, current in [(full, hidden), (hidden, full), ({**full, 'snapshot':False}, cleared),
                         ({'snapshot':True}, full)]:
        report = comparison(old, current)
        assert report['change_counts'] == dict(total=0, compared=0, status=0, assignee=0, due=0)
        ticket, = report['tickets']
        assert ticket['previous'] == {} and not ticket['compared']
    removed = comparison(full, cleared)
    assert removed['change_counts'] == dict(total=1, compared=1, status=1, assignee=1, due=1)
    assert removed['tickets'][0]['previous'] == dict(status='Review', person='Jo', due='2026-12-10')
    assert comparison(cleared, full)['tickets'][0]['previous'] == dict(status='Done', person=None, due=None)


def test_compare_by_identity_without_disclosing_account_ids_or_counting_renames():
    old = snapshot(status={'id':'42', 'name':'Review'}, assignee={'accountId':'old-user', 'displayName':'Jo'},
                   duedate='2026-12-10')
    renamed = snapshot(status={'id':'42', 'name':'In review'}, assignee={'accountId':'old-user', 'displayName':'Jo Taylor'},
                       duedate='2026-12-10')
    same_name = snapshot(status={'id':'43', 'name':'Review'}, assignee={'accountId':'new-user', 'displayName':'Jo'},
                         duedate='bad date')
    unchanged = comparison(old, renamed)
    assert unchanged['change_counts'] == dict(total=0, compared=1, status=0, assignee=0, due=0)
    changed = comparison(old, same_name)
    assert changed['change_counts'] == dict(total=1, compared=1, status=1, assignee=1, due=0)
    assert changed['tickets'][0]['unknown_fields'] == ['due']
    assert changed['tickets'][0]['partial'] and changed['tickets'][0]['due'] is None
    assert changed['token'] == unchanged['token'] and changed['speech'] == unchanged['speech']
    assert 'old-user' not in str(changed) and 'new-user' not in str(changed)


def test_partial_legacy_snapshot_compares_only_known_fields():
    legacy = {'snapshot':True, 'status':'Open', 'assignee':None, 'person':'Hidden account', 'due':'2026-02-29'}
    live = snapshot(status={'id':'1', 'name':'Open'}, assignee={'accountId':'new'}, duedate='2026-12-12')
    assert comparison(legacy, live)['tickets'][0]['previous'] == {}
    assert comparison({**legacy, 'status':'Closed'}, live)['tickets'][0]['previous'] == {'status':'Closed'}
    assert comparison({**legacy, 'status':'Status unavailable'}, live)['change_counts']['compared'] == 0


@pytest.mark.parametrize('endpoint', ['opening', 'progress', 'people?q=Maya'])
def test_unbinding_during_refresh_drops_result(client, app, project, jira, endpoint):
    prior = create(client, 'Previous', project)
    link(client, app, jira, prior, 1)
    ended(client, prior)
    target = create(client, 'Next', previous_id=prior['id'])
    def revoke(req):
        with app.state.store.scope(prior['owner_id']) as r:
            r.remove(db.jira_projects, r.list(db.jira_projects)[0]['id'])
        return jira(req)
    app.state.jira.transport = httpx.MockTransport(revoke)
    response = client.get(path(target)+'/jira/'+endpoint)
    assert response.status_code == 409 and 'Internal Jira title' not in response.text
    assert view(client, target)['jira_scope'] is None


def test_reconnect_invalidates_inflight_ticket_reads_without_losing_links(client, app, project, jira, monkeypatch):
    prior = create(client, 'Previous', project)
    link(client, app, jira, prior, 1)
    ended(client, prior)
    target = create(client, 'Next', previous_id=prior['id'])
    url = path(target)+'/jira/opening'
    original = client.get(url).json()
    grant = start(client)
    cloud = app.state.jira
    read = cloud.issue

    async def reconnect_after_read(who, binding, key):
        result = await read(who, binding, key)
        await cloud.complete(who, client.cookies['echooo_owner'], **grant)
        return result

    with monkeypatch.context() as patch:
        patch.setattr(cloud, 'issue', reconnect_after_read)
        response = client.get(url)
    assert response.status_code == 409 and 'Internal Jira title' not in response.text
    refreshed = client.get(url).json()
    assert refreshed['scope'] == view(client, target)['jira_scope'] != original['scope']
    assert refreshed['token'] != original['token']
    assert refreshed['tickets'] == original['tickets']


def test_counts_only_reading_requires_current_preview(client, app, project, jira, monkeypatch):
    prior = create(client, 'Previous', project)
    ticket = link(client, app, jira, prior, 1)
    ended(client, prior)
    target = room(client, project, prior)
    url = path(target)+'/jira/opening'
    original = view(client, target)['opening']
    said = []
    async def synthesize(provider, text):
        said.append(text)
        return 'test-audio'
    monkeypatch.setattr(assistant_voice, 'factory', lambda *_: object())
    monkeypatch.setattr(assistant_voice, 'synthesize', synthesize)
    app.state.meeting_bots.captures.add(target['id'])
    try:
        old = client.get(url).json()
        ticket['status'] = status('Released', 'done')
        assert act(client, target, 'speak', original, sections=[], jira={'token':old['token'], 'offset':0}).status_code == 409
        assert not said
        fresh = client.get(url).json()
        answer = act(client, target, 'speak', original, sections=[], jira={'token':fresh['token'], 'offset':0}).json()
        assert said == ['Jira update for 1 linked ticket. 1 completed.'] and answer['audio']=='test-audio'
        assert act(client, target, 'played', answer).is_success
        card = view(client, target)['opening']
        assert card['text'] == original['text'] and 'Jira' not in card['text']
        assert act(client, target, 'speak', card, sections=['summary']).is_success
        assert said[-1] == original['text']
    finally:
        app.state.meeting_bots.captures.discard(target['id'])


def test_bad_due_dates_and_unknown_status_are_not_overdue():
    today = date(2026,12,13)
    assert due_state('2026-12-12','indeterminate',today) == 'overdue'
    assert due_state('2026-12-13','new',today) == 'today'
    for due, state in [('2026-12-12','done'),('2026-12-12',None),('', 'new'),('not a date','new')]:
        assert due_state(due,state,today) is None


async def test_bot_only_reads_confirmed_counts_and_checks_binding_before_speaking(client, app, project, jira, monkeypatch):
    from dataclasses import replace

    from echooo.service import Problem
    from test_meeting_bots import Connector
    from test_meeting_knowledge import connect_agent

    prior = create(client, 'Prior', project)
    link(client, app, jira, prior, 3)
    ended(client, prior)
    target = room(client, project, prior)
    manager = app.state.meeting_bots
    monkeypatch.setattr(manager, 'client', Connector())
    monkeypatch.setattr(manager, 'settings', replace(manager.settings, attendee_base_url='http://connector/api/v1',
        attendee_api_key='private-key', attendee_callback_url='wss://echooo-gateway:8443'))
    agent = connect_agent(client, app, target['id'])
    agent.settings = replace(agent.settings, assistant_tts_providers='cosyvoice')
    manager.sockets[agent.cid] = object()
    try:
        await manager.followups.post_opening(agent.row)
        card = view(client, target)['opening']
        assert manager.client.chats == [(card['text'], None)] and 'Jira' not in card['text']
        report = client.get(path(target)+'/jira/opening').json()
        res = act(client, target, 'speak', card, sections=[], delivery='meeting',
                  jira={'token':report['token'], 'offset':0})
        assert res.json() == {'queued':True}
        event = agent.queue.get_nowait()
        assert event['request'] == report['speech'] and 'DEL-' not in event['request']
        manager.followups.guard_speech(agent, event)
        client.delete('/api/jira/projects/'+project).raise_for_status()
        with pytest.raises(Problem):
            manager.followups.guard_speech(agent, event)
    finally:
        manager.sockets.pop(agent.cid, None)
        manager.update(agent.row, state='ended', desired_state='left')
