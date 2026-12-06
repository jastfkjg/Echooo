import pytest

from echooo.meeting_language import check_wording


@pytest.mark.parametrize('passages, question, mismatch', [
    (['星河数据平台 is the product name. The release notes for 星河数据平台 are due by Friday.'],
     'Who will prepare the release notes for 星河数据平台?', False),
    (['We need someone to deliver the new training sessions.', '李伟。'],
     '团队需要确认培训负责人。', True),
    (['Le dossier de conformité doit être prêt avant la fin du trimestre.'],
     'Who will submit the report before the deadline?', True),
    (['Le dossier de conformité doit être prêt avant la fin du trimestre.'],
     'Qui sera responsable de la préparation du dossier de conformité ?', False),
    (['The customer needs a technical briefing.', '我们周四之前要写完这份报告。'],
     '这份报告应该由谁负责撰写？', False),
])
def test_generated_language_follows_the_substantive_cited_speech(passages, question, mismatch):
    units = [{'sources': [{'id': i}], 'content': text} for i, text in enumerate(passages)]
    evidence = [{'utterance_id': i} for i in range(len(passages))]
    assert bool(check_wording(evidence, units, question)) == mismatch
