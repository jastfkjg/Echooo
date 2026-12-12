import asyncio

import pytest

from echooo import database as db
from echooo.meeting_live import label_name, remember
from echooo.meeting_transcription import LiveTranscription
from echooo.models import STTEvent, STTEventType
from test_meeting_recovery import seed_recording
from test_product import app, client


@pytest.mark.parametrize('query,single', [('', False), ('?single_speaker=1', True), ('?single_speaker=true', False)])
def test_browser_speaker_mode_survives_reconnection(client, app, monkeypatch, query, single):
    connections = []

    class Provider:
        speaker_labels = None

        def __init__(self):
            self.queue = asyncio.Queue()

        async def connect(self):
            connections.append(self.speaker_labels)

        async def send_audio(self, pcm):
            # Deliberately return a conflicting label even if diarization was disabled.
            raw = {'turn_order': 0, 'speaker_label': 'C',
                   'words': [{'text': 'Hello', 'speaker': 'C', 'start': 0, 'end': 80}]}
            for kind in (STTEventType.PARTIAL, STTEventType.FINAL):
                await self.queue.put(STTEvent(type=kind, transcript='Hello', raw=raw))
            if len(connections) == 1:
                await self.queue.put(STTEvent(type=STTEventType.ERROR))

        async def events(self):
            while True:
                yield await self.queue.get()

        async def finish(self):
            await self.queue.put(STTEvent(type=STTEventType.TERMINATED))

        async def close(self):
            pass

    monkeypatch.setattr('echooo.meeting_transcription.create_stt', lambda settings: Provider())
    monkeypatch.setattr('echooo.meeting_transcription.RECONNECT_SECONDS', .001)
    manager = app.state.meeting_transcriptions
    manager.settings.stt_provider = 'assemblyai'
    manager.settings.assemblyai_api_key = ''  # No external repair after the simulated interruption.
    mid = client.post('/api/meetings', json={'title': 'Speaker mode'}).json()['id']
    with client.websocket_connect('/ws/meetings/' + mid + query) as ws:
        recording = ws.receive_json()['recording']
        assert recording['transcription']['single_speaker'] is single
        for session in (1, 2):
            ws.send_bytes(bytes(3200))
            assert ws.receive_json()['type'] == 'saved'
            assert ws.receive_json()['state']['phase'] == 'live'
            speaker = label_name('A', recording['id']) if single else label_name('C', recording['id'], session)
            assert ws.receive_json()['speaker'] == speaker
            assert ws.receive_json()['utterance']['speaker'] == speaker
            if session == 1:
                assert ws.receive_json()['state']['phase'] == 'reconnecting'
        ws.send_text('stop')
        assert ws.receive_json()['type'] == 'stopped'
    assert connections == [not single, not single]
    saved = client.get('/api/meetings/' + mid).json()
    assert saved['recordings'][0]['transcription']['single_speaker'] is single
    assert len({u['speaker'] for u in saved['utterances']}) == (1 if single else 2)


@pytest.mark.asyncio
async def test_single_speaker_repair_and_full_pass_keep_one_label_and_edits(client, app):
    meeting, rec, first = seed_recording(client, app, seconds=20)
    who, mid, rid = meeting['owner_id'], meeting['id'], rec['id']
    manager = app.state.meeting_transcriptions
    manager.settings.stt_provider = 'assemblyai'
    manager.settings.assemblyai_api_key = 'test'
    manager.state(who, mid, rid, single_speaker=True)
    speaker = label_name('A', rid)
    with app.state.store.scope(who) as r:
        row = r.add(db.utterances, meeting_id=mid, recording_id=rid, speaker=speaker,
                    content='Early draft', start_ms=1200, end_ms=2000)
        remember(r, row, words=[])
    path = f'/api/meetings/{mid}'
    assert client.patch(path + '/utterances/' + first['id'],
                        json={'speaker': 'Pat', 'content': 'Corrected opening.'}).status_code == 200

    class Provider:
        async def submit(self, audio, **kwargs):
            assert kwargs['single_speaker'] is True
            return manager.state(who, mid, rid)['mode']

        async def result(self, job):
            if job == 'repair':
                return {'status': 'completed', 'words': [
                    {'text': 'Recovered', 'speaker': 'B', 'start': 5000, 'end': 5700}]}
            return {'status': 'completed', 'utterances': [
                {'speaker': 'B', 'words': [{'text': 'Original', 'start': 0, 'end': 900}]},
                {'speaker': 'C', 'words': [
                    {'text': 'First', 'speaker': 'C', 'start': 1200, 'end': 1600},
                    {'text': 'draft', 'speaker': 'D', 'start': 1600, 'end': 2000}]},
                {'speaker': 'E', 'words': [{'text': 'Recovered', 'start': 10000, 'end': 10700}]}]}

        async def delete(self, job):
            pass

    manager.provider = Provider()
    live = LiveTranscription(None, 16000, None, None)
    live.samples, live.gap_start, live.gap_end = rec['samples'], 160000, 176000
    await manager.finish_recording(who, mid, rid, live)
    await manager.tasks[rid]
    repaired = client.get(path).json()['utterances']
    assert [(u['speaker'], u['start_ms']) for u in repaired] == [('Pat', 0), (speaker, 1200), (speaker, 10000)]

    manager.start(who, mid, rid, full=True)
    await manager.tasks[rid]
    result = client.get(path).json()
    state = result['recordings'][0]['transcription']
    assert state['single_speaker'] and state['phase'] == 'complete'
    assert [u['id'] for u in result['utterances']] == [u['id'] for u in repaired]
    assert [u['content'] for u in result['utterances']] == ['Corrected opening.', 'First draft', 'Recovered']
    assert {u['speaker'] for u in result['utterances']} == {'Pat'}
