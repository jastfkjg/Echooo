"""Check generated meeting prose against the human speech cited for that item."""
import re
from collections import defaultdict, deque

import pycld2


LANGUAGE_POLICY = """Write each task description, suggested question and explanation in the
language of the substantive human speech about that issue. For a language change, use
the most recent substantive exchange about the issue. Isolated hesitation sounds,
names, quoted terms, earlier generated findings and drafts do not choose the language.
An [unclear] span is missing audio evidence. If a task owner depends on it, leave
ownership unresolved until other speech identifies the owner. Keep names and verbatim evidence in their original form. On a manual check, an
existing pending item marked reword needs its wording corrected. If still relevant,
return the same issue with the same evidence and task identity in the appropriate
language. A wording correction may refresh that pending item without a material change."""


def detect(text):
    # CLD2 accepts UTF-8 plain text but rejects some control characters.
    clean = ''.join(c if c.isprintable() else ' ' for c in text)
    reliable, _, languages, spans = pycld2.detect(clean, isPlainText=True, returnVectors=True)
    return reliable, languages, spans, clean


def check_wording(evidence, units, *fields):
    """Return a repair instruction only for an identifiable language disagreement."""
    cited = {e['utterance_id'] for e in evidence}
    passages = [s['content'] for s in units if any(u['id'] in cited for u in s['sources'])]
    source = ' '.join(passages).casefold()
    for passage in reversed(passages):
        reliable, languages, _, _ = detect(passage)
        # A short name or hesitation can have a distinct script without indicating
        # that the participants have switched the language of their discussion.
        if reliable and languages[0][2] >= 75 and sum(c.isalpha() for c in passage) >= 5:
            expected = languages[0][1].split('-')[0]
            break
    else:
        return

    for field in fields:
        reliable, languages, spans, clean = detect(field)
        if not reliable or clean.casefold() in source:
            continue
        encoded = clean.encode()
        # Exempt actual names and quotations embedded in otherwise localized prose.
        foreign = [re.sub(r'^\W+|\W+$', '', encoded[i:i+n].decode().casefold())
                   for i, n, _, code in spans if code != 'un' and code.split('-')[0] != expected]
        if foreign:
            mismatch = any(fragment and fragment not in source for fragment in foreign)
        else:
            mismatch = languages[0][1].split('-')[0] != expected and languages[0][2] >= 75
        if mismatch:
            return f'Write the generated wording in the language of the cited speech ({expected}). Preserve exact evidence.'


HAN = re.compile(r'[\u3400-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f]+')
UNCLEAR = '[unclear]'
CONTEXT_MS = 45000


def letters(text):
    return ''.join(c.casefold() for c in text if c.isalnum())


def substantive_language(text):
    if len(letters(text)) < 8:
        return None
    reliable, langs, _, _ = detect(text)
    return langs[0][1].split('-')[0] if reliable and langs[0][2] >= 75 else None


class SpeakerContext:
    def __init__(self):
        self.history = defaultdict(lambda: deque(maxlen=3))
        self.short_turns = defaultdict(lambda: deque(maxlen=3))

    def inspect(self, speaker, text, start, *, final=False):
        recent = self.history.get(speaker, ())
        nearby = [t for when, t in recent if 0 <= start - when <= CONTEXT_MS]
        matches = list(HAN.finditer(text))
        # Ignore isolated names and hesitations when identifying the language.
        han_length = sum(len(m[0]) for m in matches)
        substantial_han = han_length >= 8
        language = substantive_language(text if substantial_han else HAN.sub(' ', text))
        # Several short sentences can also signal a genuine language change.
        local = [t for when, t in self.short_turns.get(speaker, ())
                 if 0 <= start - when <= CONTEXT_MS]
        combined = ' '.join([*local, text])
        if not language and local:
            combined_han = sum(len(m[0]) for m in HAN.finditer(combined))
            if not matches or combined_han >= 8:
                language = substantive_language(combined)
        expected = language or substantive_language(' '.join(nearby))
        if final:
            if language:
                self.short_turns.pop(speaker, None)
                history = self.history[speaker]
                if nearby and substantive_language(' '.join(nearby)) != language:
                    history.clear()
                history.append((start, combined))
            else:
                self.short_turns[speaker].append((start, text))
        ranges = [] if substantial_han else [(m.start(), m.end()) for m in matches]
        return ranges if expected in ('en', None) else [], nearby, expected


def anchor_spans(text, ranges, words, start, end):
    """Match formatted text to timed words without guessing at a nearby name."""
    spans = []
    offset = 0
    intervals = []
    for w in words:
        next_offset = offset + len(letters(w['text']))
        intervals.append((offset, next_offset, w))
        offset = next_offset
    aligned = ''.join(letters(w['text']) for w in words) == letters(text)
    for left, right in ranges:
        a = len(letters(text[:left]))
        b = a + len(letters(text[left:right]))
        part = [w for i, j, w in intervals if i < b and j > a] if aligned else []
        use_context = False
        if part and ''.join(letters(w['text']) for w in part) == letters(text[left:right]):
            first, last = max(start, part[0]['start']), min(end, part[-1]['end'])
        elif len(ranges) == 1 and letters(text) == letters(text[left:right]):
            first, last = start, end
        else:
            # Batch timestamps can still isolate the span inside a short turn if
            # the independent reading contains both surrounding pieces verbatim.
            first, last = start, end
            use_context = True
        spans.append(dict(left=left, right=right, start=first, end=last, use_context=use_context))
    return spans


def render(original, spans):
    text = original
    for item in reversed(spans):
        left, right = item['left'], item['right']
        replacement = item.get('verified', UNCLEAR)
        if replacement != original[left:right]:
            punctuation = {'。': '.', '，': ',', '？': '?', '！': '!'}
            if text[right:right+1] in punctuation:
                replacement += punctuation[text[right]]
                right += 1
        text = text[:left] + replacement + text[right:]
    return text
