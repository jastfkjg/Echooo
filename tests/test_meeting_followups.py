import time
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from echooo import assistant_voice, database as db
from echooo.meeting_findings import clean_decisions
from echooo.models import AudioChunk
from echooo.service import Problem
from test_meeting_knowledge import configure, connect_agent, domain
from test_meeting_agent import Socket, app, client
from test_multi_owner import other


def create(client, title, project=None, **extra):
    response = client.post('/api/meetings', json={'title': title, 'project_id': project, **extra})
    assert response.status_code == 201, response.text
    return response.json()


def path(m):
    return '/api/meetings/' + m['id']


def view(client, m):
    return client.get(path(m)).json()['followups']


def add_item(client, app, m, text, kind='unresolved_question', **details):
    u = client.post(path(m) + '/utterances', json={'speaker': 'Alice', 'content': text}).json()
    candidate = dict(kind=kind, statement=text, evidence=[{'utterance_id': u['id'], 'quote': text}], **details)
    item, = clean_decisions({'findings': [candidate]}, [u], {u['id']})
    with app.state.store.scope(m['owner_id']) as r:
        r.add(db.meeting_findings, meeting_id=m['id'], **item, original=item,
            status='provisional', revision=1, fingerprint=db.uid())
    return u


def review(client, m, action, items, **extra):
    return client.post(path(m) + '/followups', json={'action': action,
        'items': [{k: i[k] for k in ('id', 'token')} for i in items], **extra})


def act(client, m, action, card, **extra):
    return client.post(path(m) + '/opening', json={'action': action, 'token': card['token'], **extra})


def ended(client, m):
    response = client.post(path(m) + '/end')
    assert response.status_code == 200, response.text
    return response.json()['followups']['items']


def test_extracted_drafts_require_separate_sharing_and_atomic_review(client, app):
    team = domain(client, 'Support')
    m = create(client, 'Customer support', team)
    sentence = 'Alice will send the report by Friday.'
    class Model:
        async def json_call(self, prompt, data, fast=False):
            u, = data['new_records']
            return {'findings': [dict(kind='action_item', statement='Send the report.', owner='Alice',
                deadline_text='Friday', evidence=[{'utterance_id': u['id'], 'quote': sentence}])]}
    manager = app.state.meeting_findings
    manager.ai, manager.enabled, manager.delay = Model(), True, 0
    client.post(path(m) + '/utterances', json={'content': sentence, 'speaker': 'Alice'})
    ended(client, m)
    for _ in range(100):
        drafts = view(client, m)['items']
        if drafts:
            break
        time.sleep(.01)
    draft, = drafts
    assert draft['evidence'] == [{'speaker': 'Alice', 'quote': sentence}]
    next_m = create(client, 'Next support', previous_id=m['id'])
    assert view(client, next_m)['opening'] is None
    assert review(client, m, 'edit', [draft], statement='Send the support report.', owner='Bob').status_code == 400
    assert review(client, m, 'edit', [draft], statement='Send the support report.', owner='Alice', deadline='Friday').is_success
    revised, = view(client, m)['items']
    assert review(client, m, 'share', [revised, draft]).status_code == 409
    assert view(client, next_m)['opening'] is None
    assert review(client, m, 'share', [revised]).is_success
    assert review(client, m, 'share', [draft]).status_code == 409
    item, = view(client, next_m)['opening']['items']
    assert (item['statement'], item['owner'], item['deadline']) == ('Send the support report.', 'Alice', 'Friday')
    assert item['meeting_id'] == m['id'] and 'evidence' not in item
    # A normal findings approval changes its review status without revoking sharing.
    assert client.post(path(m) + f'/findings/{item["id"]}/review', json={'action': 'approve', 'revision': 1}).is_success
    assert view(client, next_m)['opening']['items'][0]['id'] == item['id']


def test_series_scope_goal_opt_in_source_changes_and_lifecycle(client, app):
    team, other = domain(client, 'Team'), domain(client, 'Other')
    source = create(client, 'Customer support', team)
    add_item(client, app, source, 'Send the ticket report by 2020-05-18.', 'action_item', deadline='2020-05-18')
    evidence = add_item(client, app, source, 'Who owns ticket triage?')
    add_item(client, app, source, 'Who handles new requests?')
    add_item(client, app, source, 'Which list tracks escalations?')
    add_item(client, app, source, 'Which draft should we discard?')
    drafts = ended(client, source)
    assert review(client, source, 'remove', [drafts[-1]]).is_success
    assert review(client, source, 'share', drafts[:-1]).is_success
    arch = create(client, 'Architecture', team)
    add_item(client, app, arch, 'Which database should we choose?')
    assert review(client, arch, 'share', ended(client, arch)).is_success
    next_m = create(client, 'Support again', previous_id=source['id'])
    card = view(client, next_m)['opening']
    assert card['mode'] == 'ready' and len(card['items']) == 3
    assert {i['meeting_id'] for i in card['items']} == {source['id']}
    assert card['items'][0]['status'] == 'open' and card['items'][0]['deadline'] == '2020-05-18'
    assert review(client, next_m, 'close', [card['items'][0]]).is_success
    assert act(client, next_m, 'skip', card).status_code == 409
    assert act(client, next_m, 'skip', view(client, next_m)['opening']).is_success
    assert view(client, next_m)['opening'] is None
    ended(client, next_m)
    later = create(client, 'Support series', previous_id=next_m['id'])
    assert {i['id'] for i in view(client, later)['opening']['items']} == {i['id'] for i in drafts[1:4]}
    adhoc = create(client, 'Ad hoc', team, goal='ticket triage')
    suggested = view(client, adhoc)['opening']
    assert suggested['mode'] == 'suggested' and [i['id'] for i in suggested['items']] == [drafts[1]['id']]
    assert act(client, adhoc, 'speak', suggested).status_code == 409
    assert act(client, adhoc, 'include', suggested, ids=[drafts[2]['id']]).status_code == 409
    assert act(client, adhoc, 'include', suggested, ids=[drafts[1]['id']]).is_success
    assert view(client, adhoc)['opening']['mode'] == 'ready'
    outside = create(client, 'Other scope', other, goal='ticket triage')
    configure(client, outside['id'], other, goal='ticket triage', reference_ids=[team])
    assert view(client, outside)['opening'] is None
    assert client.post('/api/meetings', json={'title': 'Mismatch', 'project_id': other, 'previous_id': source['id']}).status_code == 409
    assert TestClient(app).post(path(source) + '/followups', json={'action': 'share', 'items': [{'id':'x','token':'x'}]}).status_code == 401
    with app.state.store.scope(source['owner_id']) as r:
        r.change(db.utterances, evidence['id'], content='The source was corrected.')
    assert view(client, adhoc)['opening'] is None
    client.delete(path(source))
    assert view(client, later)['opening'] is None


async def test_speech_is_explicit_revalidated_and_dismissed_after_playback(client, app, monkeypatch):
    team = domain(client, 'Meeting team')
    source = create(client, 'Review', team)
    add_item(client, app, source, 'Who will own the launch?')
    assert review(client, source, 'share', ended(client, source)).is_success
    next_m = create(client, 'Next review', previous_id=source['id'])
    said = []
    async def synthesize(tts, text):
        said.append(text)
        return 'test-audio'
    monkeypatch.setattr(assistant_voice, 'factory', lambda *args: object())
    monkeypatch.setattr(assistant_voice, 'synthesize', synthesize)
    card = view(client, next_m)['opening']
    assert said == []
    assert act(client, next_m, 'speak', card).status_code == 409
    app.state.meeting_bots.captures.add(next_m['id'])
    result = act(client, next_m, 'speak', card).json()
    assert len(said) == 1 and 'Who will own the launch?' in said[0]
    assert result['audio'] == 'test-audio'
    assert act(client, next_m, 'speak', card).status_code == 409
    assert view(client, next_m)['opening']['mode'] == 'queued'
    assert act(client, next_m, 'cancel', result).is_success
    retry = act(client, next_m, 'speak', view(client, next_m)['opening']).json()
    assert act(client, next_m, 'played', retry).is_success
    assert view(client, next_m)['opening'] is None

    online = create(client, 'Online', previous_id=source['id'])
    agent = connect_agent(client, app, online['id'])
    agent.settings = replace(agent.settings, assistant_tts_providers='cosyvoice')
    card = view(client, online)['opening']
    assert agent.queue.empty()
    assert act(client, online, 'speak', card, delivery='meeting').status_code == 409
    agent.manager.sockets[agent.cid] = object()
    assert act(client, online, 'speak', card, delivery='meeting').json() == {'queued': True}
    event = agent.queue.get_nowait()
    assert event['request'] == said[0]
    agent.manager.followups.guard_speech(agent, event)
    assert review(client, source, 'close', view(client, source)['items']).is_success
    with pytest.raises(Problem):
        agent.manager.followups.guard_speech(agent, event)

    assert review(client, source, 'reopen', view(client, source)['items']).is_success
    fresh = view(client, online)['opening']
    assert act(client, online, 'speak', fresh, delivery='meeting').is_success
    event = agent.queue.get_nowait()
    class TTS:
        async def stream_audio(self, text, *, cancel):
            assert text == said[0]
            yield AudioChunk(b'\x01\x00' * 2000, 16000)
    agent.tts_factory = TTS
    socket = agent.manager.sockets[agent.cid] = Socket(agent)
    agent.last_speech = 0
    await agent.answer(event)
    assert event['status'] == 'spoken' and socket.samples == 2000
    assert view(client, online)['opening'] is None


def test_existing_findings_keep_evidence_and_project_boundaries(client, app, other):
    project = domain(client, 'Incident review')
    source = create(client, 'On-call', project)
    add_item(client, app, source, 'Please reproduce the timeout.', 'action_item')
    draft, = ended(client, source)
    # Existing finding reviews allow free-form metadata. Only supported fields travel.
    result = client.post(path(source) + f'/findings/{draft["id"]}/review', json={
        'action': 'edit', 'revision': 1, 'statement': draft['statement'], 'owner': 'Casey', 'deadline_text': 'Tuesday'})
    assert result.is_success
    revised, = view(client, source)['items']
    assert revised['owner'] is None and revised['deadline'] is None
    assert review(client, source, 'share', [revised]).is_success
    target = create(client, 'Handoff', previous_id=source['id'])
    card = view(client, target)['opening']
    assert other.get(path(target)).status_code == 404
    assert act(other, target, 'speak', card).status_code == 404
    assert other.post('/api/meetings', json={'title': 'Invalid', 'previous_id': source['id']}).status_code == 404
    assert configure(client, target['id'], domain(client, 'Unrelated')).is_success
    assert act(client, target, 'speak', card).status_code == 409
    assert not view(client, target)['previous_id']


def test_series_search_groups_history_and_previews_only_current_shared_items(client, app, other):
    team, ops = domain(client, 'Team'), domain(client, 'Ops')
    support = create(client, 'Support_100% 客服', team)
    for n in range(6):
        add_item(client, app, support, f'Who handles ticket {n}?')
    drafts = ended(client, support)
    assert review(client, support, 'share', drafts[:5]).is_success
    assert review(client, support, 'close', view(client, support)['items'][4:5]).is_success
    renamed = create(client, 'Customer care', previous_id=support['id'])
    ended(client, renamed)
    for title, project in [('Architecture', team), ('Staff', ops), ('Projectless', None), ('Operations', ops)]:
        ended(client, create(client, title, project, without_project=project is None))
    create(client, 'Still live', team)
    ended(other, create(other, 'Support_100% private', domain(other, 'Private')))

    def search(**params):
        response = client.get('/api/meeting-series', params=params)
        assert response.is_success, response.text
        return response.json()

    recent = search()
    assert recent['has_more'] and [s['title'] for s in recent['series']] == ['Operations', 'Staff', 'Architecture']
    older = search(offset=3)
    assert not older['has_more'] and [s['title'] for s in older['series']] == ['Customer care']
    assert [s['title'] for s in search(project_id=team)['series']] == ['Architecture', 'Customer care']
    for query in ['sUpPoRt', '客服', '100%', '_', 'Customer care']:
        row, = search(q=query)['series']
        assert (row['id'], row['series_id'], row['project_name']) == (renamed['id'], support['id'], 'Team')
        assert row['matched_title'] == ('Customer care' if query == 'Customer care' else 'Support_100% 客服')
        assert row['count'] == 4 and row['preview'] == [d['statement'] for d in drafts[:3]]
    assert search(q='support', project_id=ops)['series'] == []
    assert not search(q='Still live')['series']
    assert not search(q='Projectless')['series']
    with app.state.store.scope(support['owner_id']) as r:
        u = r.list(db.utterances, db.utterances.c.meeting_id == support['id'])[0]
        r.change(db.utterances, u['id'], content='Corrected source')
    row, = search(q='客服')['series']
    assert row['count'] == 3 and row['preview'] == [d['statement'] for d in drafts[1:4]]


def test_link_before_participation_inherits_project_preserves_goal_and_rechecks_scope(client, app, other):
    team, ops = domain(client, 'Team'), domain(client, 'Ops')
    source = create(client, 'Support weekly', team)
    add_item(client, app, source, 'Who owns the report?')
    assert review(client, source, 'share', ended(client, source)).is_success
    different = create(client, 'Ops weekly', ops)
    ended(client, different)
    new = create(client, 'Host title', without_project=True, goal='Host goal')
    scoped = create(client, 'Planning', ops)
    foreign = create(other, 'Private weekly', domain(other, 'Private'))
    ended(other, foreign)
    later = create(client, 'Future meeting', team)
    ended(client, later)
    rows = client.get('/api/meeting-series', params={'meeting_id': new['id']}).json()['series']
    assert {s['id'] for s in rows} == {source['id'], different['id']}
    rows = client.get('/api/meeting-series', params={'meeting_id': scoped['id']}).json()['series']
    assert [s['id'] for s in rows] == [different['id']]

    def link(m, previous, project, **extra):
        cfg = client.get(path(m)).json()['knowledge']
        return client.post(path(m) + '/continuation', json=dict(previous_id=previous['id'], project_id=project,
            knowledge_revision=cfg['revision'], recap_revision=0) | extra)

    assert link(new, later, team).status_code == 409
    assert link(new, foreign, team).status_code == 404
    assert link(scoped, source, team).status_code == 409
    assert link(new, source, ops).status_code == 409
    assert link(new, source, team, knowledge_revision=0).status_code == 409
    assert view(client, new)['can_continue']
    assert link(new, source, team).is_success
    saved = client.get(path(new)).json()
    assert saved['title'] == 'Host title'
    assert (saved['knowledge']['project_id'], saved['knowledge']['goal']) == (team, 'Host goal')
    assert not saved['followups']['can_continue'] and saved['followups']['previous_id'] == source['id']
    assert saved['followups']['opening']['items'][0]['statement'] == 'Who owns the report?'
    assert link(new, different, ops).status_code == 409
    assert not view(client, source)['can_continue']
    assert link(source, different, ops).status_code == 409
    fresh = create(client, 'No project yet', without_project=True)
    assert link(fresh, source, team).is_success
    assert client.get(path(fresh)).json()['knowledge']['project_id'] == team
    active = create(client, 'In progress', team)
    client.post(path(active) + '/utterances', json={'content':'The meeting has started.'})
    assert not view(client, active)['can_continue']
    assert link(active, source, team).status_code == 409
    assert view(client, active)['previous_id'] is None


def test_per_meeting_picker_and_opening_card_match_across_projects(client, app, other):
    support, platform = domain(client, 'Support'), domain(client, 'Platform')
    first = create(client, 'Handoff', support)
    for i in range(4):
        add_item(client, app, first, f'Who owns ticket {i}?')
    first_drafts = ended(client, first)
    assert review(client, first, 'share', first_drafts[:3]).is_success
    second = create(client, 'Next weekly', previous_id=first['id'])
    assert client.post(path(second) + '/utterances', json={'content':'The support review is complete.'}).is_success
    ended(client, second)
    external = create(client, 'Rollout', platform)
    add_item(client, app, external, 'Alice will send the rollout plan on Friday.', 'action_item', deadline_text='Friday')
    assert review(client, external, 'share', ended(client, external)).is_success
    blank = create(client, 'Projectless', without_project=True)
    assert client.post(path(blank) + '/utterances', json={'content':'Planning starts today.'}).is_success
    ended(client, blank)
    live = create(client, 'Ongoing', support)
    foreign = create(other, 'Private', domain(other, 'Other'))
    ended(other, foreign)

    rows = client.get('/api/meeting-recap-sources').json()
    assert [m['id'] for m in rows] == [blank['id'], external['id'], second['id'], first['id']]
    assert rows[0]['project_name'] is None and rows[0]['count'] == 0
    within = client.get('/api/meeting-recap-sources', params={'project_id':support}).json()
    assert [m['count'] for m in within] == [0, 3]
    assert len(within[1]['preview']) == 3
    assert 'ticket 3' not in str(rows)
    picked = [first['id'], external['id']]
    expected = sorted((i for m in rows if m['id'] in picked for i in m['preview']), key=lambda i:i['rank'])[:3]
    target = create(client, 'Mixed agenda', without_project=True, source_meeting_ids=picked)
    detail = client.get(path(target)).json()
    assert detail['knowledge']['project_id'] is None
    assert detail['followups']['source_meeting_ids'] == picked
    card = detail['followups']['opening']
    assert card['mode'] == 'ready'
    assert [i['statement'] for i in card['items']] == [i['statement'] for i in expected]
    assert card['items'][0]['meeting_id'] == external['id']
    assert review(client, target, 'close', [card['items'][0]]).is_success
    assert view(client, external)['items'][0]['status'] == 'closed'
    assert all(i['meeting_id'] == first['id'] for i in view(client, target)['opening']['items'])
    assert client.delete(path(first)).is_success
    assert view(client, target)['opening'] is None
    for invalid in (foreign['id'], live['id'], external['id']):
        response = client.post('/api/meetings', json={'title':'Invalid source','project_id':support,
            'source_meeting_ids':[second['id'], invalid]})
        assert response.status_code == 409
    assert all(m['title'] != 'Invalid source' for m in client.get('/api/meetings').json())


def test_source_edits_preserve_opt_out_and_reject_stale_or_late_changes(client, app):
    project = domain(client, 'Support')
    source = create(client, 'Weekly', project)
    add_item(client, app, source, 'Who is handling ticket triage?')
    assert review(client, source, 'share', ended(client, source)).is_success
    target = create(client, 'Planning', project, goal='ticket triage', source_meeting_ids=[])
    assert view(client, target)['opening'] is None
    late = create(client, 'Later', project)
    ended(client, late)
    assert [m['id'] for m in client.get('/api/meeting-recap-sources', params={'meeting_id':target['id']}).json()] == [source['id']]

    def save(ids, **overrides):
        detail = client.get(path(target)).json()
        payload = dict(source_meeting_ids=ids, recap_revision=detail['followups']['recap_revision'],
            knowledge_revision=detail['knowledge']['revision'])
        return client.put(path(target)+'/recap-sources', json=payload | overrides)

    assert save([late['id']]).status_code == 409
    assert save([source['id']], knowledge_revision=0).status_code == 409
    first_revision = view(client, target)['recap_revision']
    assert save([source['id'], source['id']]).is_success
    card = view(client, target)['opening']
    assert card['mode'] == 'ready' and len(card['items']) == 1
    assert view(client, target)['source_meeting_ids'] == [source['id']]
    assert save([], recap_revision=first_revision).status_code == 409
    assert save([]).is_success
    assert view(client, target)['opening'] is None
    assert act(client, target, 'speak', card).status_code == 409
    assert client.post(path(target)+'/utterances', json={'content':'The meeting has started.'}).is_success
    assert save([source['id']]).status_code == 409


def test_legacy_recap_source_migration_is_repeatable(tmp_path):
    from sqlalchemy import create_engine
    from echooo.migrations import add_recap_sources

    engine = create_engine(f'sqlite:///{tmp_path}/old.db')
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql('CREATE TABLE meeting_recaps(id TEXT PRIMARY KEY, selection JSON)')
            conn.exec_driver_sql("INSERT INTO meeting_recaps VALUES ('legacy', '[1]')")
        add_recap_sources(engine)
        add_recap_sources(engine)
        with engine.connect() as conn:
            assert conn.exec_driver_sql(
                'SELECT selection, source_meeting_ids, jira_source_meeting_ids FROM meeting_recaps'
            ).one() == ('[1]', None, None)
    finally:
        engine.dispose()
