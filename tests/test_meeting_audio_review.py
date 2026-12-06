import asyncio
import io
import wave

import pytest

from echooo import database as db, meeting_audio_review as audio
from echooo.meeting_language import SpeakerContext, anchor_spans, render
from echooo.meeting_transcription import reconcile_passages
from test_meeting_live import final, setup_writer
from test_product import app, client


class Recognizer:
    def __init__(self, words):
        self.words = words
        self.clips = []
        self.release = asyncio.Event()
        self.started = asyncio.Event()
        self.deleted = []

    async def submit(self, clip, *, review):
        assert review
        self.clips.append(clip)
        self.started.set()
        return 'clip-job'

    async def result(self, job):
        await self.release.wait()
        return dict(status='completed', words=self.words)

    async def delete(self, job):
        self.deleted.append(job)


class Judge:
    def __init__(self, decision):
        self.decision = decision

    async def json_call(self, prompt, payload, *, fast):
        assert payload['audio_context_transcript'] and fast
        return self.decision


def word(text, start, end):
    return dict(text=text, start=start, end=end)


def test_language_context_is_local_and_real_switches_survive():
    ctx = SpeakerContext()
    prose = 'We should discuss the new interface this afternoon.'
    assert not ctx.inspect('A', prose, 1000, final=True)[0]
    assert ctx.inspect('A', '额。', 2000)[0]
    assert ctx.inspect('B', '额。', 2100)[2] is None
    assert ctx.inspect('A', '额。', 60000)[2] is None
    assert not ctx.inspect('A', '我们现在用中文讨论接口的设计。', 3000, final=True)[0]
    assert not ctx.inspect('A', '嗯。', 4000)[0]
    assert ctx.inspect('A', 'We need to ask 李明 about the design.', 5000)[0]
    assert not ctx.inspect('A', prose, 6000)[0]


@pytest.mark.asyncio
async def test_unaligned_turn_requires_matching_spoken_context():
    text = 'Can we ask 江宁 about that?'
    spans = anchor_spans(text, [(11, 13)], [word('someone', 1, 100)], 0, 2000)
    assert spans[0]['use_context']
    keep = Judge(dict(decision='agree'))
    assert not await audio.verdict(keep, text, spans[0], [word('江宁', 100, 300)], [])
    words = [word(t, 100*i, 100*i+85) for i, t in enumerate('Can we ask 江宁 about that?'.split())]
    assert (await audio.verdict(keep, text, spans[0], words, []))['verified'] == '江宁'
    assert render(text, spans) == 'Can we ask [unclear] about that?'


@pytest.mark.asyncio
async def test_audio_verdict_protects_names_timing_and_meaning():
    span = dict(left=0, right=2, start=100, end=600)
    keep = Judge({'decision': 'agree'})
    uncertain = Judge({'decision': 'unclear'})
    assert (await audio.verdict(keep, '杨帆。', span, [word('杨帆', 90, 610)], []))['verified'] == '杨帆'
    assert 'verified' not in await audio.verdict(keep, '杨帆。', span, [word('Evan', 100, 600)], [])
    assert 'verified' not in await audio.verdict(uncertain, '杨帆。', span, [word('嗯', 100, 600)], [])
    assert not await audio.verdict(keep, '杨帆。', span, [word('杨帆', 200, 1700)], [])
    assert not await audio.verdict(keep, '杨帆。', span, [], [])


@pytest.mark.asyncio
@pytest.mark.parametrize('edited', [False, True])
async def test_live_review_groups_nearby_turns_and_preserves_edits(client, app, monkeypatch, edited):
    m, rec, writer = setup_writer(client, app)
    who, mid, rid = m['owner_id'], m['id'], rec['id']
    reviews = app.state.meeting_transcriptions.reviews
    # The merged clip begins at 1200 ms, five seconds before the first suspect.
    provider = Recognizer([word('Uh', 5020, 5350), word('uh.', 5800, 6190)])
    reviews.provider = provider
    reviews.ai = Judge(dict(decision='filler', spelling='uh'))
    monkeypatch.setattr(audio, 'SETTLE_SECONDS', 0)
    writer.reviews = reviews
    pcm = bytes(range(256)) * 1250
    with app.state.store.scope(who) as r:
        # Uneven frame lengths exercise byte offsets inside the first/last packets.
        for seq, (lo, hi) in enumerate([(0, 32020), (32020, 318240), (318240, 320000)]):
            r.add(db.audio_parts, meeting_id=mid, recording_id=rid, sequence=seq, pcm=pcm[lo:hi])
    start = 'We should finish this before the release.'
    writer.consume(final('A', words=[word(start, 0, 5000)], text=start), 0, 1, 10000)
    assert not reviews.tasks
    first, second = [writer.consume(final('A', index, [word(t, lo, hi)], t), 0, 1, 10000)[0]
        for index, (t, lo, hi) in enumerate([('呃。', 6200, 6550), ('嗯。', 7000, 7400)], 1)]
    assert first['content'] == second['content'] == '[unclear].'
    await asyncio.wait_for(provider.started.wait(), 2)
    if edited:
        result = client.patch(f'/api/meetings/{mid}/utterances/{first["id"]}',
            json={'speaker': 'Human', 'content': 'My correction'})
        assert result.status_code == 200
    updates = writer.feed.subscribe(who, mid)
    try:
        provider.release.set()
        await reviews.drain(rid)
        assert len(provider.clips) == 1 and provider.deleted == ['clip-job']
        with wave.open(io.BytesIO(provider.clips[0])) as wav:
            assert wav.getframerate() == 16000
            assert wav.readframes(wav.getnframes()) == pcm[38400:]
        with app.state.store.scope(who) as r:
            assert r.get(db.utterances, second['id'])['content'] == 'uh.'
            expected = 'My correction' if edited else 'uh.'
            row = r.get(db.utterances, first['id'])
            assert (row['content'], row['start_ms'], row['end_ms']) == (expected, 6200, 6550)
            state = r.list(db.utterance_sources, db.utterance_sources.c.utterance_id == second['id'])[0]['state']
            assert state['audio_review']['original'] == '嗯。'
            assert state['audio_review']['spans'][0]['second'] == 'uh.'
            # Later whole-recording reprocessing cannot restore a disputed name.
            reconcile_passages(r, {'utterances': [{'words': [word('错词', 7000, 7400)]}]},
                [r.get(db.utterances, second['id'])], rid)
            assert r.get(db.utterances, second['id'])['content'] == 'uh.'
        events = [updates.get_nowait() for _ in range(updates.qsize())]
        assert any(e['type'] == 'utterance' and e['utterance']['id'] == second['id'] for e in events)
        assert events[-1]['type'] == 'resync'
    finally:
        writer.feed.unsubscribe(who, mid, updates)
        provider.release.set()
        await reviews.drain(rid, cancel=True)


@pytest.mark.asyncio
async def test_same_name_needs_complete_phonetic_and_contextual_agreement():
    span = dict(left=0, right=2, start=200, end=900)
    confirm = Judge(dict(decision='same_name'))
    source = '林安。'
    timed = [word('Lin', 200, 430), word('An.', 430, 900)]
    assert (await audio.verdict(confirm, source, span, timed, []))['verified'] == 'Lin An'
    assert (await audio.verdict(confirm, source, span, timed, ['The recipient is 林安.']))['verified'] == '林安'
    assert 'verified' not in await audio.verdict(confirm, source, span, [word('Liam', 200, 900)], [])
    assert 'verified' not in await audio.verdict(Judge(dict(decision='unclear')), source, span, timed, [])


@pytest.mark.asyncio
async def test_initial_ambiguous_turn_uses_later_same_speaker_and_cancel_is_safe(client, app, monkeypatch):
    m, rec, writer = setup_writer(client, app)
    who, rid = m['owner_id'], rec['id']
    reviews = app.state.meeting_transcriptions.reviews
    monkeypatch.setattr(audio, 'SETTLE_SECONDS', 30)
    writer.reviews = reviews
    with app.state.store.scope(who) as r:
        r.add(db.audio_parts, meeting_id=m['id'], recording_id=rid, sequence=0, pcm=bytes(320000))
    first = writer.consume(final('A', 1, [word('额。', 100, 500)], '额。'), 0, 1, 700)[0]
    english = 'We are reviewing the delivery dates today.'
    writer.consume(final('B', 2, [word(english, 600, 2400)], english), 0, 1, 2500)
    assert not reviews.tasks
    writer.consume(final('A', 3, [word(english, 2700, 4200)], english), 0, 1, 4700)
    with app.state.store.scope(who) as r:
        assert r.get(db.utterances, first['id'])['content'] == '[unclear].'
    await reviews.drain(rid, cancel=True)
    assert not reviews.tasks and not reviews.waiting
    provider = Recognizer([word('er', 100, 500)])
    provider.release.set()
    reviews.provider, reviews.ai = provider, Judge(dict(decision='filler', spelling='er'))
    monkeypatch.setattr(audio, 'SETTLE_SECONDS', 0)
    reviews.resume()
    await reviews.drain(rid)
    with app.state.store.scope(who) as r:
        assert r.get(db.utterances, first['id'])['content'] == 'er.'
    reviews.resume()
    assert not reviews.tasks and len(provider.clips) == 1
