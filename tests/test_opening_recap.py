"""The host, meeting page and bot use the same approved opening, across reconnects."""
import asyncio
from dataclasses import replace

import pytest

from echooo import assistant_voice, database as db
from echooo.models import AudioChunk
from test_meeting_agent import Socket, app, client
from test_meeting_followups import act, add_item, create, domain, ended, path, review, view
from test_meeting_knowledge import connect_agent
from test_multi_owner import other


def preview(client, ids, **scope):
    response = client.post('/api/meeting-recap-preview', json=dict(source_meeting_ids=ids, **scope))
    assert response.is_success, response.text
    return response.json()


def source(client, app):
    project = domain(client, 'Delivery')
    m = create(client, 'Rollout review', project)
    add_item(client, app, m, 'Alice will review the staging report.', 'action_item')
    add_item(client, app, m, 'Who will monitor the rollout?')
    drafts = ended(client, m)
    assert review(client, m, 'share', drafts).is_success
    return m


def test_picker_uses_saved_content_and_current_capture_for_list_preview_and_save(client, app):
    from test_meeting_bots import invite
    older = create(client, 'Stopped without ending')
    audio = create(client, 'Audio without transcript')
    empty = create(client, 'Empty')
    ended(client, empty)
    live = create(client, 'Recording without speech')
    with app.state.store.scope(audio['owner_id']) as r:
        r.add(db.recordings, meeting_id=audio['id'], samples=16000, sample_rate=16000)
    assert client.post(path(older) + '/utterances', json={'content':'The pilot is ready.'}).is_success
    ids = [older['id']]
    options = dict(source_meeting_ids=ids, preview_id=preview(client, ids)['preview_id'])
    target = create(client, 'Next meeting')
    detail = client.get(path(target)).json()
    revisions = dict(recap_revision=detail['followups']['recap_revision'], knowledge_revision=detail['knowledge']['revision'])
    manager = app.state.meeting_bots
    manager.captures.update([older['id'], live['id']])
    try:
        rows = client.get('/api/meeting-recap-sources').json()
        assert [m['id'] for m in rows] == [older['id'], audio['id'], live['id']]
        assert [(m['recording'], m['has_transcript']) for m in rows] == [(True, True), (False, False), (True, False)]
        assert client.post('/api/meeting-recap-preview', json={'source_meeting_ids':ids}).status_code == 409
        assert client.post('/api/meetings', json=dict(title='Stale choice', **options)).status_code == 409
        assert client.put(path(target) + '/recap-sources', json=options | revisions).status_code == 409
        assert all(m['title'] != 'Stale choice' for m in client.get('/api/meetings').json())
    finally:
        manager.captures.difference_update([older['id'], live['id']])
    assert invite(client, path(older)).is_success
    bot = manager.row(older['owner_id'], older['id'])
    manager.update(bot, state='joined_recording')
    assert client.post('/api/meeting-recap-preview', json={'source_meeting_ids':ids}).status_code == 409
    assert client.get('/api/meeting-recap-sources').json()[0]['recording']
    manager.update(bot, state='ended', desired_state='left')
    rows = client.get('/api/meeting-recap-sources').json()
    assert [m['id'] for m in rows] == [older['id'], audio['id']]
    assert not any(m['recording'] for m in rows)
    assert client.put(path(target) + '/recap-sources', json=options | revisions).is_success
    assert view(client, target)['opening']['text'] == 'Meeting summary\nThe pilot is ready.'
    assert preview(client, [audio['id']])['sections'] == []
    create(client, 'With audio only', source_meeting_ids=[audio['id']])


def test_confirmed_recap_survives_new_speech_but_rechecks_original_evidence(client, app):
    m = create(client, 'Pilot review')
    records = path(m) + '/utterances'
    first = client.post(records, json={'content':'We approved the pilot.'}).json()
    ids = [m['id']]
    draft = preview(client, ids)
    options = dict(source_meeting_ids=ids, preview_id=draft['preview_id'])
    target = create(client, 'Planning', **options)
    second = client.post(records, json={'content':'The pilot has now launched.'}).json()
    assert preview(client, ids)['text'] != draft['text']
    assert client.post('/api/meetings', json=dict(title='Old preview', **options)).status_code == 409
    assert client.patch(records + '/' + second['id'], json={'content':'The pilot launched today.'}).is_success
    app.state.meeting_bots.captures.add(m['id'])
    try:
        assert view(client, target)['opening']['text'] == draft['text']
    finally:
        app.state.meeting_bots.captures.discard(m['id'])
    assert client.patch(records + '/' + first['id'], json={'content':'Approval is still pending.'}).is_success
    assert view(client, target)['opening'] is None


def test_existing_confirmed_summary_without_evidence_ids_still_opens(client, app):
    from echooo.opening_recap import digest
    m = create(client, 'Earlier meeting', without_project=True)
    content = 'The launch was approved.'
    assert client.post(path(m) + '/utterances', json={'content':content}).is_success
    ended(client, m)
    draft = preview(client, [m['id']])
    target = create(client, 'Planning', without_project=True, source_meeting_ids=[m['id']], preview_id=draft['preview_id'])
    with app.state.store.scope(m['owner_id']) as r:
        row, = r.list(db.meeting_recaps, db.meeting_recaps.c.meeting_id == target['id'])
        revision = r.get(db.meetings, m['id'])['revision']
        brief = dict(row['brief'])
        del brief['anchors']
        brief['stamps'] = {m['id']: digest([m['id'], m['title'], None, revision, content])}
        r.change(db.meeting_recaps, row['id'], brief=brief)
    assert view(client, target)['opening']['text'] == draft['text']


def test_summary_without_items_and_stale_or_foreign_preview(client, app, other):
    ids = []
    for title in ('Original proposal', 'Early trial', 'Testing', 'Latest review'):
        m = create(client, title)
        client.post(path(m) + '/utterances', json={'content': title + ' discussed.'})
        ended(client, m)
        ids.append(m['id'])
    with app.state.store.scope(m['owner_id']) as r:
        r.add(db.meeting_agent_events, meeting_id=m['id'], connection_id='private-room', source_key='message',
            audience='private', sender='Alice', request='Private question', response='Private answer', status='submitted', error='')
    draft = preview(client, ids)
    assert [x['key'] for x in draft['sections']] == ['summary']
    assert 'Private' not in draft['text'] and 'Original proposal' not in draft['text']
    assert draft['text'].index('Latest review') < draft['text'].index('Early trial')
    assert preview(client, ids[::-1])['text'] == draft['text']
    assert other.post('/api/meeting-recap-preview', json={'source_meeting_ids':ids}).status_code == 409
    assert other.post('/api/meetings', json=dict(title='Foreign', source_meeting_ids=[], preview_id=draft['preview_id'])).status_code == 409
    opts = dict(source_meeting_ids=ids, preview_id=draft['preview_id'])
    meeting = create(client, 'Planning', **opts)
    card = view(client, meeting)['opening']
    assert card['text'] == draft['text'] and card['voice_sections'] == [] and card['items'] == []
    assert client.delete(path(m)).is_success
    assert view(client, meeting)['opening'] is None
    assert client.post('/api/meetings', json=dict(title='Stale', **opts)).status_code == 409


@pytest.mark.asyncio
async def test_chat_once_and_independent_scoped_speech(client, app, monkeypatch):
    m = source(client, app)
    ids = [m['id']]
    draft = preview(client, ids)
    assert [s['key'] for s in draft['sections']] == ['summary','actions','questions']
    opts = dict(source_meeting_ids=ids, preview_id=draft['preview_id'])
    # Without a bot the page has the whole opening, local speech can read just one part.
    offline = create(client, 'Local', without_project=True, **opts)
    said = []
    async def synthesize(provider, text):
        said.append(text)
        return 'test-audio'
    monkeypatch.setattr(assistant_voice, 'factory', lambda *_: object())
    monkeypatch.setattr(assistant_voice, 'synthesize', synthesize)
    card = view(client, offline)['opening']
    assert card['summary_sources'] == [{k: m[k] for k in ('id', 'title', 'created_at')}]
    assert not card['room_audio_ready']
    assert act(client, offline, 'speak', card, sections=['questions']).status_code == 409
    assert said == [] and card['text'] == draft['text']
    app.state.meeting_bots.captures.add(offline['id'])
    result = act(client, offline, 'speak', card, sections=['questions']).json()
    assert result['audio'] == 'test-audio'
    assert said == ['Open questions\n• Who will monitor the rollout?']
    assert act(client, offline, 'played', result).is_success
    assert view(client, offline)['opening']['text'] == draft['text']

    online = create(client, 'Online', without_project=True, **opts, voice_sections=['actions'])
    with app.state.store.scope(online['owner_id']) as r:
        row, = r.list(db.meeting_recaps, db.meeting_recaps.c.meeting_id == online['id'])
        assert 'voice_sections' not in row['brief']
        # Older meetings may still have a speech preference saved in the brief.
        r.change(db.meeting_recaps, row['id'], brief={**row['brief'], 'voice_sections': ['actions']})
    agent = connect_agent(client, app, online['id'])
    agent.settings = replace(agent.settings, assistant_tts_providers='cosyvoice')
    agent.manager.sockets[agent.cid] = object()
    deliver = agent.manager.followups.post_opening
    await asyncio.gather(deliver(agent.row), deliver(agent.row))
    assert agent.manager.client.chats == [(draft['text'], None)]
    assert agent.queue.empty()
    card = view(client, online)['opening']
    assert card['room_audio_ready']
    agent.prefs['voice_enabled'] = False
    assert not view(client, online)['opening']['room_audio_ready']
    assert act(client, online, 'speak', card, delivery='meeting').status_code == 409
    agent.prefs['voice_enabled'] = True
    assert card['voice_sections'] == []
    assert act(client, online, 'speak', card, sections=['actions'], delivery='meeting').is_success
    event = agent.queue.get_nowait()
    assert event['request'] == 'Action items\n• Alice will review the staging report.'
    agent.manager.followups.guard_speech(agent, event)
    class TTS:
        async def stream_audio(self, text, cancel):
            assert text == event['request']
            yield AudioChunk(b'\x01\x00' * 2000, 16000)
    agent.tts_factory = TTS
    socket = agent.manager.sockets[agent.cid] = Socket(agent)
    await agent.answer(event)
    assert event['status'] == 'spoken' and socket.samples == 2000
    assert view(client, online)['opening']['text'] == draft['text']
    agent.manager.sockets.pop(agent.cid)
    agent.manager.update(agent.row, state='ended', desired_state='left')
    reconnected = connect_agent(client, app, online['id'])
    assert reconnected.cid != agent.cid
    await deliver(reconnected.row)
    assert len(agent.manager.client.chats) == 1 and reconnected.queue.empty()


@pytest.mark.asyncio
async def test_ambiguous_send_never_reposted_and_voice_off_by_default(client, app):
    m = source(client, app)
    draft = preview(client, [m['id']])
    target = create(client, 'Online', without_project=True, source_meeting_ids=[m['id']], preview_id=draft['preview_id'])
    agent = connect_agent(client, app, target['id'])
    calls = []
    async def timeout_after_post(provider, text, *, exact):
        assert exact
        calls.append(text)
        raise TimeoutError()
    agent.manager.client.send_chat = timeout_after_post
    await agent.manager.followups.post_opening(agent.row)
    await agent.manager.followups.post_opening(agent.row)
    card = view(client, target)['opening']
    assert calls == [draft['text']] and agent.queue.empty()
    assert card['delivery'] == {'chat':'uncertain'}


def test_existing_series_preview_and_reviewed_selection(client, app):
    m = source(client, app)
    project = client.get(path(m)).json()['knowledge']['project_id']
    unrelated = create(client, 'Another series', project)
    assert client.post(path(unrelated) + '/utterances', json={'content':'We reviewed a different rollout.'}).is_success
    ended(client, unrelated)
    draft = preview(client, [m['id']])
    target = create(client, 'Next in series', previous_id=m['id'],
        source_meeting_ids=[m['id']], preview_id=draft['preview_id'])
    assert view(client, target)['opening']['text'] == draft['text']
    options = client.get('/api/meeting-recap-sources', params={'meeting_id':target['id']}).json()
    assert [row['id'] for row in options] == [m['id']]
    snapshot = client.get(path(target)).json()
    both = preview(client, [m['id'], unrelated['id']], project_id=project)
    rejected = client.put(path(target)+'/recap-sources', json=dict(recap_revision=snapshot['followups']['recap_revision'],
        knowledge_revision=snapshot['knowledge']['revision'], source_meeting_ids=[m['id'],unrelated['id']],
        preview_id=both['preview_id']))
    assert rejected.status_code == 409

    # A transcript correction revokes the public summary and affected shared item.
    detail = client.get(path(m)).json()
    u = next(u for u in detail['utterances'] if 'monitor' in u['content'])
    assert client.patch(path(m)+'/utterances/'+u['id'], json={'speaker':'Alice','content':'A different discussion.'}).is_success
    card = view(client, target)['opening']
    assert [s['key'] for s in card['sections']] == ['actions'] and card['summary_sources'] == []
    assert 'monitor' not in card['text']
    assert not client.post('/api/meetings', json=dict(title='Stale', source_meeting_ids=[m['id']],
        preview_id=draft['preview_id'])).is_success


@pytest.mark.asyncio
async def test_saved_notes_and_model_outage_recovery():
    from echooo.opening_recap import summarize
    class Offline:
        async def json_call(self, *args, **kwargs):
            raise TimeoutError()
    material = [{'title':'Release review', 'body':'The pilot now covers 10%.', 'created_at':2, 'overview':True}]
    assert await summarize(Offline(), False, material) == ('The pilot now covers 10%.', '')
    material.append({'title':'Earlier', 'body':'The pilot was discussed.', 'created_at':1, 'overview':False})
    text, notice = await summarize(Offline(), False, material)
    assert text == 'The pilot now covers 10%.' and notice
    text, notice = await summarize(Offline(), False, material[1:])
    assert text == '' and notice


@pytest.mark.asyncio
async def test_admission_posts_chat_before_audio_permission(client, app):
    m = source(client, app)
    draft = preview(client, [m['id']])
    target = create(client, 'Admission', without_project=True, source_meeting_ids=[m['id']], preview_id=draft['preview_id'])
    from test_meeting_bots import invite
    manager = app.state.meeting_bots
    invite(client, path(target), 'https://zoom.us/j/123456789')
    row = manager.row(target['owner_id'], target['id'])
    manager.client.result['state'] = 'waiting_room'
    await manager.reconcile(row)
    assert manager.client.chats == []
    manager.client.result['state'] = 'joined_not_recording'
    await manager.reconcile(row)
    await manager.reconcile(row)
    assert manager.client.chats == [(draft['text'], None)]
    assert not manager.agents
    manager.client.result['state'] = 'joined_recording'
    await manager.reconcile(row)
    agent = manager.agents[row['id']]
    try:
        await asyncio.wait_for(agent.jobs[-1], timeout=2)
        assert manager.client.chats == [(draft['text'], None)]
    finally:
        await agent.close()
        manager.agents.pop(row['id'])


def test_combined_summary_receives_recent_discussion_and_older_context(client, app):
    ids = []
    for title in ('Initial pilot', 'Design review', 'First trial', 'Second trial', 'Rollout', 'Unrelated'):
        m = create(client, title)
        client.post(path(m)+'/utterances', json={'content':title+' discussion.'})
        ended(client, m)
        if title != 'Unrelated':
            ids.append(m['id'])

    class Model:
        async def json_call(self, prompt, data, fast=False):
            meetings = data['meetings']
            assert [m['meeting'] for m in meetings] == ['Rollout','Second trial','First trial','Design review','Initial pilot']
            assert [m['context'] for m in meetings] == ['recent'] * 3 + ['earlier background'] * 2
            assert 'Unrelated' not in str(data)
            return {'summary':'The rollout followed the initial pilot and two trials.'}

    manager = app.state.meeting_bots.followups
    manager.knowledge.ai = Model()
    manager.bots.settings = replace(manager.bots.settings, llm_provider='test')
    draft = preview(client, ids)
    assert draft['notice'] == ''
    assert draft['text'] == 'Meeting summary\nThe rollout followed the initial pilot and two trials.'


def test_cross_project_sources_are_explicit_and_scoped_to_one_recap(client, app, other):
    external = source(client, app)
    project = domain(client, 'Product')
    local = create(client, 'Pilot design', project)
    client.post(path(local) + '/utterances', json={'content':'Pilot design is underway.'})
    ended(client, local)
    params = {'project_id': project, 'include_other_projects': True}
    rows = client.get('/api/meeting-recap-sources', params=params).json()
    assert {m['title'] for m in rows} == {'Rollout review', 'Pilot design'}
    assert {m['id'] for m in rows if m['project_id'] == project} == {local['id']}
    assert other.get('/api/meeting-recap-sources', params=params).json() == []

    ids = [local['id'], external['id']]
    draft = preview(client, ids, **params)
    picked = dict(source_meeting_ids=ids, preview_id=draft['preview_id'], include_other_projects=True)
    assert other.post('/api/meetings', json={'title':'Foreign', **picked}).status_code == 409
    target = create(client, 'Pilot kickoff', project, **picked)
    detail = client.get(path(target)).json()
    assert detail['knowledge']['project_id'] == project and detail['knowledge']['reference_ids'] == []
    assert detail['followups']['previous_id'] is None
    card = detail['followups']['opening']
    assert card['text'] == draft['text']
    assert {m['id'] for m in card['summary_sources']} == set(ids)
    assert {i['meeting_id'] for i in card['items']} == {external['id']}
    assert client.get('/api/meeting-recap-sources', params={'meeting_id':target['id'], 'include_other_projects':True}).json() == rows
    local_only = preview(client, [local['id']], meeting_id=target['id'])
    saved = client.put(path(target) + '/recap-sources', json=dict(source_meeting_ids=[local['id']],
        preview_id=local_only['preview_id'], recap_revision=detail['followups']['recap_revision'],
        knowledge_revision=detail['knowledge']['revision']))
    assert saved.is_success
    assert view(client,target)['opening']['text'] == local_only['text']
    assert 'Who will monitor' not in local_only['text']
