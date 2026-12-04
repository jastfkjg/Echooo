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
