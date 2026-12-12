"""Meeting-scoped live delivery and durable provenance for STT corrections."""
from __future__ import annotations

import asyncio
import math
import re
import time
from collections import defaultdict, deque

from echooo import database as db
from echooo.meeting_debug import record
from echooo.meeting_language import CONTEXT_MS, SpeakerContext, anchor_spans, render
from echooo.models import STTEventType


class TranscriptFeed:
    """Slow viewers never block audio. Overflow/reconnect reloads durable state."""
    def __init__(self):
        self.listeners = defaultdict(set)
        self.drafts = {}
        self.on_utterance = None

    def subscribe(self, who, mid):
        queue = asyncio.Queue(maxsize=64)
        self.listeners[who, mid].add(queue)
        return queue

    def unsubscribe(self, who, mid, queue):
        listeners = self.listeners.get((who, mid), set())
        listeners.discard(queue)
        if not listeners:
            self.listeners.pop((who, mid), None)

    def publish(self, who, mid, event):
        if event['type'] == 'utterance' and self.on_utterance:
            self.on_utterance(who, mid, event['utterance'])
        if event['type'] in {'partial', 'utterance'}:
            item = event.get('utterance', event)
            record(who, mid, 'transcript', recording_id=item.get('recording_id'),
                kind=event['type'], text=item.get('content', item.get('text', ''))[:6000],
                source_id=item.get('id'), start_ms=item.get('start_ms'), end_ms=item.get('end_ms'))
        key = (who, mid)
        event = {**event, 'emitted_at': time.time()}
        if event['type'] == 'partial':
            if event.get('text'):
                self.drafts[key] = event
            else:
                self.drafts.pop(key, None)
        for queue in self.listeners.get(key, ()):
            if queue.full():
                while not queue.empty():
                    queue.get_nowait()
                queue.put_nowait({'type': 'resync'})
            queue.put_nowait(event)


def label_name(label, rid, session=1):
    if label is None or str(label).upper() in {'', 'PENDING', 'UNKNOWN'}:
        return 'Unknown speaker'
    suffix = f' (connection {session})' if session > 1 else ''
    return f'Speaker {str(label)[:20]}{suffix} · {rid[:4]}'


def join_words(words):
    """Respect CJK text and punctuation without concatenating Latin words."""
    text = ' '.join(w['text'].strip() for w in words if w.get('text', '').strip())
    text = re.sub(r'\s+([，。！？、；：,.!?;:])', r'\1', text)
    return re.sub(r'(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])', '', text)


def timed_words(raw, offset=0):
    words = []
    for w in raw or []:
        if not isinstance(w, dict) or not isinstance(w.get('text'), str):
            continue
        a, b = w.get('start'), w.get('end')
        if not all(isinstance(x, (int, float)) and math.isfinite(x) for x in (a, b)) or b <= a:
            continue
        words.append({**w, 'start': round(a) + offset, 'end': round(b) + offset})
    return words


def _isolated_switch(groups, dominant, known, *, batch_turn):
    """Only smooth a brief, unsupported change inside one continuous turn.

    Keep the provider's words intact for replay, later revisions and review.
    A pause, overlap or a returning participant can indicate a real interruption.
    """
    if len(groups) != 3:
        return False
    (first, left), (other, middle), (last, right) = groups
    if first is None or other is None or last != first or other in known:
        return False
    if not batch_turn and first != dominant:
        return False
    # Missing word labels may borrow the turn label for display. They cannot
    # independently corroborate either side of a speaker change.
    if left[-1].get('speaker') != first or right[0].get('speaker') != first:
        return False
    span = middle[-1]['end'] - middle[0]['start']
    if not 0 < span <= 600:
        return False
    for side in (left, right):
        if sum(w['end'] - w['start'] for w in side) < max(500, 2 * span):
            return False
    window = [left[-1], *middle, right[0]]
    if any(w.get('word_is_final') is False for w in window):
        return False
    gaps = [b['start'] - a['end'] for a, b in zip(window, window[1:])]
    if min(gaps) < 0 or max(gaps) > 120:
        return False
    scores = [word.get('speaker_confidence') for word in window]
    if not batch_turn and all(score is None for score in scores):
        # Older providers lack speaker scores. Require seamless timing on both
        # sides and stronger duration evidence. Never use text confidence.
        return span <= 350 and max(gaps) == 0
    if not all(type(s) in (int, float) and 0 < s <= 1 for s in scores):
        return False
    # Speaker scores are relative, not calibrated probabilities.
    return max(scores[1:-1]) <= .75 * min(scores[0], scores[-1])


def segments(words, fallback, known=(), *, batch_turn=False):
    groups = []
    for w in words:
        label = w.get('speaker', fallback)
        # PENDING is uncertainty, never a new person or an inferred neighbour.
        if label is None or str(label).upper() in {'PENDING', 'UNKNOWN', ''}:
            label = None
        if groups and groups[-1][0] == label:
            groups[-1][1].append(w)
        else:
            groups.append((label, [w]))
    if _isolated_switch(groups, fallback, known, batch_turn=batch_turn):
        return [(groups[0][0], words)]
    return groups


def invalidate(r, mid):
    meeting = r.get(db.meetings, mid)
    r.change(db.meetings, mid, revision=meeting['revision'] + 1)
    for section in r.list(db.meeting_sections, db.meeting_sections.c.meeting_id == mid):
        r.change(db.meeting_sections, section['id'], status='stale')


def remember(r, u, **state):
    return r.add(db.utterance_sources, meeting_id=u['meeting_id'], recording_id=u['recording_id'],
        utterance_id=u['id'], state={**state, 'content': u['content'], 'speaker': u['speaker']})


class TranscriptWriter:
    def __init__(self, store, who, mid, rid, feed, reviews=None, *, single_speaker=False):
        self.store, self.who, self.mid, self.rid, self.feed = store, who, mid, rid, feed
        self.reviews = reviews
        self.context = SpeakerContext()
        self.unclassified = defaultdict(lambda: deque(maxlen=4))
        self.last_end = 0
        self.seen = set()
        self.single_speaker = single_speaker
        self.first_seen = defaultdict(dict)

    def speaker(self, label, session):
        return label_name('A', self.rid) if self.single_speaker else label_name(label, self.rid, session)

    def groups(self, words, fallback, session, turn):
        if self.single_speaker:
            return [('A', words)]
        history = self.first_seen[session]
        known = {label for label, first in history.items() if turn is None or first != turn}
        # Remember raw appearances, including a weak one that was smoothed.
        # Replaying a correction to the same turn is not a second appearance.
        for word in words or [{}]:
            label = word.get('speaker', fallback)
            if isinstance(label, str):
                history.setdefault(label, turn)
        return segments(words, fallback, known) or [(fallback, [])]

    def clear(self):
        self.feed.publish(self.who, self.mid, {'type': 'partial', 'text': '', 'recording_id': self.rid})

    def consume(self, event, offset, session, duration):
        raw = event.raw
        if event.type == STTEventType.PARTIAL:
            speaker = self.speaker(raw.get('speaker_label'), session)
            draft = event.transcript
            if self.reviews:
                ranges, _, expected = self.context.inspect((session, speaker), draft, duration)
                if expected == 'en':
                    draft = render(draft, [dict(left=a, right=b) for a, b in ranges])
            self.feed.publish(self.who, self.mid, {'type': 'partial', 'text': draft,
                'speaker': speaker, 'recording_id': self.rid})
            return []
        if event.type == STTEventType.SPEAKER_REVISION:
            return self.revise(raw.get('revisions') or [], session)
        if event.type != STTEventType.FINAL or not event.transcript:
            return []
        turn = raw.get('turn_order')
        if turn is not None and (session, turn) in self.seen:
            return []
        words = timed_words(raw.get('words'), offset)
        anchors = words or timed_words([{**w, 'text': ''} for w in raw.get('words', []) if isinstance(w, dict)], offset)
        groups = self.groups(words, raw.get('speaker_label'), session, turn)
        rows = []
        pending = []
        updated = []
        with self.store.scope(self.who) as r:
            if not r.get(db.recordings, self.rid):
                return []
            for label, part in groups:
                bounds = part or anchors
                start = min(duration, max(0, bounds[0]['start'])) if bounds else min(duration, max(self.last_end, offset))
                end = min(duration, bounds[-1]['end']) if bounds else duration
                content = event.transcript if len(groups) == 1 else join_words(part)
                content = content[:6000]
                speaker = self.speaker(label, session)
                extra = {}
                deferred = None
                if self.reviews:
                    key = (session, speaker)
                    ranges, nearby, expected = self.context.inspect(key, content, start, final=True)
                    if expected:
                        for source_id, previous_ranges, before, when in self.unclassified.pop(key, ()):
                            if expected == 'en' and 0 <= start - when <= CONTEXT_MS:
                                previous = self.review_earlier(r, source_id, previous_ranges, before, speaker, content)
                                if previous:
                                    row, source = previous
                                    updated.append(row)
                                    pending.append(source)
                    if ranges and expected is None:
                        deferred = (key, ranges)
                    elif ranges:
                        spans = anchor_spans(content, ranges, part, start, end)
                        extra['audio_review'] = dict(original=content, spans=spans, nearby=nearby, phase='queued')
                        content = render(content, spans)
                u = r.add(db.utterances, meeting_id=self.mid, recording_id=self.rid,
                    speaker=speaker, content=content,
                    start_ms=start, end_ms=max(start, end))
                source = remember(r, u, session=session, turn=turn, offset=offset, words=part, **extra)
                if deferred:
                    key, ranges = deferred
                    self.unclassified[key].append((source['id'], ranges, content, start))
                if extra:
                    pending.append(source)
                rows.append(u)
            if updated:
                invalidate(r, self.mid)
        for source in pending:
            self.reviews.enqueue(self.who, self.mid, self.rid, source)
        self.last_end = max(u['end_ms'] for u in rows)
        if turn is not None:
            self.seen.add((session, turn))
        self.clear()
        self.deliver(updated + rows)
        return rows

    def review_earlier(self, r, source_id, ranges, before, speaker, context):
        source = r.get(db.utterance_sources, source_id)
        if not source:
            return
        state = source['state']
        u = r.get(db.utterances, source['utterance_id'])
        if (not u or state.get('content_edited') or state.get('speaker_edited')
                or u['content'] != state['content'] or u['speaker'] != state['speaker']
                or u['content'] != before or u['speaker'] != speaker):
            return
        spans = anchor_spans(u['content'], ranges, state['words'], u['start_ms'], u['end_ms'])
        review = dict(original=u['content'], spans=spans, nearby=[context], phase='queued')
        content = render(u['content'], spans)
        r.change(db.utterances, u['id'], content=content)
        state = {**state, 'content': content, 'audio_review': review}
        r.change(db.utterance_sources, source_id, state=state)
        return {**u, 'content': content}, {**source, 'state': state}

    def deliver(self, rows):
        for u in rows:
            self.feed.publish(self.who, self.mid, {'type': 'utterance', 'utterance': u})

    def revise(self, revisions, session):
        changed = []
        with self.store.scope(self.who) as r:
            sources = r.list(db.utterance_sources, db.utterance_sources.c.recording_id == self.rid)
            for revision in revisions:
                if not isinstance(revision, dict) or revision.get('turn_order') is None:
                    continue
                for source in sources:
                    state = source['state']
                    if state.get('session') != session or state.get('turn') != revision['turn_order']:
                        continue
                    u = r.get(db.utterances, source['utterance_id'])
                    if not u or state.get('speaker_edited') or u['speaker'] != state['speaker']:
                        continue
                    words = timed_words(revision.get('words'), state.get('offset', 0))
                    part = [w for w in words if u['start_ms'] <= (w['start'] + w['end']) / 2 < u['end_ms']]
                    groups = self.groups(part, revision.get('speaker_label'), session, state['turn'])
                    if len(groups) > 1 and (state.get('audio_review') or state.get('content_edited') or u['content'] != state['content']):
                        # Preserve human text and its anchors; mixed attribution stays uncertain.
                        groups = [(None, part)]
                    for index, (label, group) in enumerate(groups):
                        values = {'speaker': self.speaker(label, session)}
                        if len(groups) > 1:
                            values.update(content=join_words(group), start_ms=group[0]['start'], end_ms=group[-1]['end'])
                        if index == 0:
                            if any(u[k] != v for k, v in values.items()):
                                r.change(db.utterances, u['id'], **values)
                                u = {**u, **values}
                                changed.append(u)
                            r.change(db.utterance_sources, source['id'], state={**state,
                                'speaker': u['speaker'], 'content': state['content'] if state.get('content_edited') else u['content'],
                                'words': group or state.get('words', [])})
                        else:
                            extra = r.add(db.utterances, meeting_id=self.mid, recording_id=self.rid, **values)
                            remember(r, extra, session=session, turn=state['turn'], offset=state['offset'], words=group)
                            changed.append(extra)
            if changed:
                invalidate(r, self.mid)
        self.deliver(changed)
        if changed:
            self.feed.publish(self.who, self.mid, {'type': 'resync'})
        return changed
