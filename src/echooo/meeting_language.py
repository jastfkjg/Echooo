"""Check generated meeting prose against the human speech cited for that item."""
import re

import pycld2


LANGUAGE_POLICY = """Write each task description, suggested question and explanation in the
language of the substantive human speech about that issue. For a language change, use
the most recent substantive exchange about the issue. Isolated hesitation sounds,
names, quoted terms, earlier generated findings and drafts do not choose the language.
Keep names and verbatim evidence in their original form. On a manual check, an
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
