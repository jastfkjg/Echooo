"""Model boundary tests with scripted semantic judgments and real evidence checks."""
from types import SimpleNamespace

import pytest

from echooo.jira_followup_match import match_followups
from echooo.meeting_findings import evidence_current


class Model:
    def __init__(self, *answers):
        self.answers = iter(answers)
        self.calls = []

    async def json_call(self, prompt, data, *, fast):
        self.calls.append(data)
        assert fast
        answer = next(self.answers)
        if isinstance(answer, Exception):
            raise answer
        return answer


def speech(uid, content):
    return dict(id=uid, speaker='Maya', content=content, recording_id='audio', start_ms=20, end_ms=340,
                owner_id='private-host-id')


TICKET = dict(id='1', key='DEL-1', summary='Mobile checkout verification', status='Testing',
              category='indeterminate', person='Alex', due=None, assignee='private-account-id')
BLOCKER = speech('one', '手机结账的验收还缺少测试账号，影响明天的发布。')
ANSWER = speech('two', '账号已经开好了，刚刚完成了第一轮测试。')
QUESTION = '手机结账验收需要的测试账号什么时候能准备好？'
UPDATE = '手机结账验收仍在等待测试账号，明天的发布可能受到影响。'


def proposal(row=BLOCKER, **edits):
    return dict(key='DEL-1', question=QUESTION, update=UPDATE,
                evidence=[{'utterance_id': row['id'], 'quote': row['content']}]) | edits


def review(**edits):
    return dict(checks=[dict(key='DEL-1', match=True, question=True, update=True) | edits])


async def test_minimal_input_and_verifiable_original_speech():
    model = Model({'matches':[proposal()]}, review())
    tickets = [TICKET, TICKET, dict(TICKET, key='DEL-2', category='done'),
               dict(TICKET, key='DEL-3', category=None), {'key':'DEL-4', 'error':'unavailable'}]
    item, = await match_followups(model, tickets, [BLOCKER])
    assert item['question'] == QUESTION and item['update'] == UPDATE
    assert [x['key'] for x in model.calls[0]['tickets']] == ['DEL-1']
    assert 'private-' not in str(model.calls) and 'source_hash' not in str(model.calls)
    assert model.calls[1]['candidates'] == [proposal()]
    assert evidence_current(item, {'one':BLOCKER})
    assert not evidence_current(item, {'one':dict(BLOCKER, content='A corrected transcript')})
    assert item['evidence'][0]['quote'] == BLOCKER['content']


async def test_later_answer_can_invalidate_question_independently_of_comment():
    candidate = proposal(ANSWER, update='测试账号已经开通并已完成第一轮测试。')
    candidate['evidence'].insert(0, proposal()['evidence'][0])
    model = Model({'matches':[candidate]}, review(question=False))
    item, = await match_followups(model, [TICKET], [BLOCKER, ANSWER])
    assert item['question'] is None and item['update'] == candidate['update']
    assert [p['id'] for p in model.calls[-1]['records']] == ['one', 'two']
    assert [e['utterance_id'] for e in item['evidence']] == ['one', 'two']


async def test_ambiguous_reference_and_unsupported_claim_are_suppressed():
    tickets = [TICKET, dict(TICKET, key='DEL-2', summary='Desktop checkout verification')]
    vague = speech('one', 'The checkout work needs another review.')
    model = Model({'matches':[proposal(vague)]}, review(match=False))
    assert await match_followups(model, tickets, [vague]) == []
    model = Model({'matches':[proposal()]}, review(update=False))
    item, = await match_followups(model, tickets, [BLOCKER])
    assert item['question'] == QUESTION and item['update'] is None


async def test_closed_empty_or_mock_inference_does_not_generate_suggestions():
    model = Model()
    assert await match_followups(model, [dict(TICKET, category='done')], [BLOCKER]) == []
    assert await match_followups(model, [TICKET], []) == []
    model.settings = SimpleNamespace(llm_provider='mock')
    assert await match_followups(model, [TICKET], [BLOCKER]) == []
    assert not model.calls
    assert await match_followups(Model({'matches':[]}), [TICKET], [BLOCKER]) == []


@pytest.mark.parametrize('answer', [
    {}, {'matches':'bad'}, {'matches':[proposal(key='DEL-2')]},
    {'matches':[proposal(), proposal()]}, {'matches':[proposal(update='x'*1201)]},
    {'matches':[proposal(evidence=[{'utterance_id':'one', 'quote':'invented'}])]},
    {'matches':[proposal(evidence=[{'utterance_id':'unknown', 'quote':BLOCKER['content']}])]},
    {'matches':[proposal(evidence=[])]},
])
async def test_invalid_suggestions_surface_as_retryable_errors(answer):
    with pytest.raises(ValueError):
        await match_followups(Model(answer), [TICKET], [BLOCKER])


@pytest.mark.parametrize('answer', [review(match='false'), review(key='DEL-2'), {'checks':[]}, {}])
async def test_invalid_review_does_not_pass_through_draft_text(answer):
    with pytest.raises(ValueError):
        await match_followups(Model({'matches':[proposal()]}, answer), [TICKET], [BLOCKER])


async def test_provider_failure_is_not_an_empty_result():
    with pytest.raises(TimeoutError):
        await match_followups(Model(TimeoutError()), [TICKET], [BLOCKER])


async def test_final_review_carries_forward_revises_and_retracts_only_scoped_updates():
    initial = Model({'matches':[proposal()]}, review())
    items = await match_followups(initial, [TICKET], [BLOCKER], ended=True)
    assert items[0]['question'] is None and initial.calls[1]['candidates'][0]['question'] is None
    assert await match_followups(Model(), [], [ANSWER], ended=True, prior=items) == []
    ignored = Model({'matches':[], 'withdrawn_keys':[]})
    assert await match_followups(ignored, [TICKET], [speech('other','Coffee break.')], ended=True, prior=items) == items
    assert ignored.calls[0]['prior'][0]['update'] == UPDATE

    revised = proposal(ANSWER, update='手机结账的测试账号已开通，第一轮测试已完成。')
    revised['evidence'].insert(0, dict(utterance_id='one', quote='手机结账的验收'))
    model = Model({'matches':[revised], 'withdrawn_keys':['DEL-1']}, review())
    revised_items = await match_followups(model, [TICKET], [ANSWER], ended=True, prior=items)
    current, = revised_items
    assert current['update'] == revised['update'] and current['question'] is None
    assert evidence_current(current, {'one':BLOCKER, 'two':ANSWER})
    retraction = speech('three', '刚才说的其实是另一个项目的测试，请撤回这条。')
    model = Model({'matches':[], 'withdrawn_keys':['DEL-1']})
    assert await match_followups(model, [TICKET], [retraction], ended=True, prior=revised_items) == []


async def test_final_reassessment_requires_explicit_verdict_and_current_evidence():
    items = await match_followups(Model({'matches':[proposal()]}, review()), [TICKET], [BLOCKER], ended=True)
    for answer in [{'matches':[]}, {'matches':[], 'withdrawn_keys':['DEL-2']},
                   {'matches':[proposal()], 'withdrawn_keys':[]}]:
        with pytest.raises(ValueError):
            await match_followups(Model(answer), [TICKET], [ANSWER], ended=True, prior=items)


async def test_contiguous_context_keeps_long_turn_and_latest_correction():
    model = Model({'matches':[]})
    long = speech('long', 'X'*10_000)
    records = [speech(str(n), 'X'*100) for n in range(98)] + [long, ANSWER]
    await match_followups(model, [TICKET], records, ended=True)
    assert [u['content'] for u in model.calls[0]['records']] == [u['content'] for u in records]
    model = Model({'matches':[]})
    await match_followups(model, [TICKET], [speech('old', 'X'*6000), *records])
    assert [u['id'] for u in model.calls[0]['records']] == [u['id'] for u in records]
