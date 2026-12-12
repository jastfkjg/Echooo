"""Private Jira history and the public opening recap have independent selections."""

from echooo import database as db
from echooo.jira_followups import context
from test_jira_progress import app, bind, client, jira, link, other, project
from test_meeting_followups import act, create, ended, path, review, view
from test_opening_recap import preview


def options(client, **params):
    response = client.get('/api/meeting-recap-sources', params=dict(jira_only=True, **params))
    response.raise_for_status()
    return response.json()


def test_tracking_only_new_and_continued_meetings(client, app, project, jira):
    source = create(client, 'Delivery', project)
    link(client, app, jira, source, 42)
    review(client, source, 'share', ended(client, source)).raise_for_status()
    ids = [source['id']]
    available = options(client, project_id=project)
    assert not available['enabled']
    assert [row['ticket_keys'] for row in available['meetings']] == [['DEL-42']]
    assert 'Internal Jira title' not in str(available) and 'Check the deliverable' not in str(available)
    assert options(client, previous_id=source['id'])['enabled']
    for target in (create(client, 'Private', project, goal='deliverable', jira_source_meeting_ids=ids),
                   create(client, 'Series', previous_id=ids[0], source_meeting_ids=[], jira_source_meeting_ids=ids * 2)):
        detail = view(client, target)
        assert detail['source_meeting_ids'] == [] and detail['opening'] is None
        assert detail['jira_source_meeting_ids'] == ids and detail['jira_scope']
        assert client.get(path(target) + '/jira/opening').json()['tickets'][0]['key'] == 'DEL-42'
        client.post(path(target) + '/utterances', json={'content':'Delivery is underway.'}).raise_for_status()
        with app.state.store.scope(target['owner_id']) as r:
            assert context(r, target)['links'][0]['key'] == 'DEL-42'
            assert not r.list(db.recap_previews)
    assert not jira.writes


def test_skipping_or_editing_the_recap_does_not_change_explicit_tracking(client, app, project, jira):
    source = create(client, 'Delivery', project)
    link(client, app, jira, source, 23)
    review(client, source, 'share', ended(client, source)).raise_for_status()
    ids = [source['id']]
    chosen = dict(source_meeting_ids=ids, preview_id=preview(client, ids, project_id=project)['preview_id'])
    for private, tracked in (({}, False), ({'jira_source_meeting_ids':ids}, True), ({'jira_source_meeting_ids':[]}, False)):
        target = create(client, 'Recap', project, **chosen, **private)
        card = view(client, target)['opening']
        assert card and 'DEL-23' not in str(card)
        assert bool(view(client, target)['jira_scope']) == (private.get('jira_source_meeting_ids') != [])
        act(client, target, 'skip', card).raise_for_status()
        assert bool(view(client, target)['jira_scope']) == tracked
        detail = client.get(path(target)).json()
        client.put(path(target) + '/recap-sources', json=dict(source_meeting_ids=[],
            knowledge_revision=detail['knowledge']['revision'], recap_revision=detail['followups']['recap_revision'])).raise_for_status()
        assert bool(view(client, target)['jira_scope']) == tracked
        ended(client, target)
        assert options(client, previous_id=target['id'])['enabled'] == tracked


def test_picker_and_save_enforce_owner_binding_project_series_and_recording(client, app, project, jira, other):
    first = create(client, 'Weekly', project, source_meeting_ids=[])
    second = create(client, 'Separate', project)
    outside = create(client, 'Other project', bind(client, 'Other'))
    for number, meeting in enumerate((first, second, outside), start=1):
        link(client, app, jira, meeting, number)
        ended(client, meeting)
    assert options(other, project_id=project) is None
    assert options(client) is None
    scope = dict(previous_id=first['id'], include_other_projects=True)
    result = options(client, **scope)
    assert not result['enabled'] and [row['id'] for row in result['meetings']] == [first['id']]
    def reject(row):
        response = client.post('/api/meetings', json=dict(title='Invalid', **scope, jira_source_meeting_ids=[row['id']]))
        assert response.status_code == 409
    reject(second)
    reject(outside)
    captures = app.state.meeting_bots.captures
    captures.add(first['id'])
    try:
        assert options(client, **scope)['meetings'][0]['recording']
        reject(first)
    finally:
        captures.remove(first['id'])
    client.delete('/api/jira/projects/' + project).raise_for_status()
    assert options(client, **scope) is None
    reject(first)
    assert not any(row['title'] == 'Invalid' for row in client.get('/api/meetings').json())


def test_continuing_a_series_does_not_reselect_excluded_meetings(client, app, project, jira):
    first = create(client, 'First', project)
    link(client, app, jira, first, 1)
    ended(client, first)
    second = create(client, 'Second', previous_id=first['id'])
    link(client, app, jira, second, 2)
    ended(client, second)
    third = create(client, 'Third', previous_id=second['id'], jira_source_meeting_ids=[first['id']])
    link(client, app, jira, third, 3)
    ended(client, third)
    result = options(client, previous_id=third['id'])
    assert result['enabled']
    assert len(result['meetings']) == 3
    assert result['selected_ids'] == [third['id'], first['id']]
