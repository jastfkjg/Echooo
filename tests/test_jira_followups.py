"""Exercise the host-only path from a transcript event through a Jira receipt."""
import asyncio
import json

import httpx
import pytest

from echooo import database as db
from test_jira import app, client, jira
from test_jira_progress import link, project, room, status
from test_meeting_followups import create, ended, path
from test_multi_owner import other

QUESTION = 'Who can provide the missing account for checkout testing?'
NOTE = 'Mobile checkout testing is waiting on a sandbox account.'


class Model:
    def __init__(self):
        self.calls = []
        self.error = False
        self.answered = False

    async def json_call(self, prompt, data, fast):
        self.calls.append(data)
        if self.error:
            raise ValueError('private provider error')
        if 'candidates' in data:
            return {'checks':[dict(key='DEL-7', match=True, question=not self.answered, update=True)]}
        record = data['records'][-1]
        return {'matches':[dict(key='DEL-7', question=QUESTION, update=NOTE,
            evidence=[dict(utterance_id=record['id'],quote=record['content'])])]}


class Comments:
    def __init__(self, service):
        self.service = service
        self.posts = []
        self.failure = None

    def __call__(self, req):
        if not req.url.path.endswith('/issue/7/comment'):
            return self.service(req)
        if req.method == 'GET':
            return httpx.Response(200, json={'startAt':0, 'total':len(self.posts), 'comments':self.posts})
        assert req.method == 'POST'
        if self.failure == 'offline':
            raise httpx.ConnectTimeout('not sent')
        self.posts.append(dict(id='130', **json.loads(req.content)))
        if self.failure == 'lost':
            raise httpx.ReadTimeout('reply lost')
        return httpx.Response(201, json=self.posts[-1])


@pytest.fixture
def flow(client, app, project, jira):
    previous = create(client,'Previous', project)
    fields = link(client,app,jira,previous,7,'Test mobile checkout')
    ended(client,previous)
    target = create(client,'Next',previous_id=previous['id'])
    manager = app.state.jira_followups
    manager.enabled,manager.delay,manager.interval = True,0.01,0.02
    manager.ai = Model()
    comments = Comments(jira)
    app.state.jira.transport = httpx.MockTransport(comments)
    return target, manager, fields, comments


def say(client, m, text=NOTE):
    response = client.post(path(m)+'/utterances',json={'speaker':'Maya','content':text})
    response.raise_for_status()
    return response.json()


def result(client, m, manager):
    async def wait():
        for _ in range(10):
            if not manager.tasks:
                return
            await asyncio.gather(*list(manager.tasks.values()))
        raise AssertionError('Repeated Jira checks')
    client.portal.call(wait)
    return client.get(path(m)).json()['jira_followups']


def decide(client, m, item, action, **values):
    return client.post(path(m)+'/jira/followups/'+item['id'],
        json=dict(revision=item['revision'],action=action,**values))


def final(client, flow):
    m, manager, _, _ = flow
    say(client,m)
    ended(client,m)
    item, = result(client,m,manager)['items']
    return item


def test_question_retires_after_answer_and_does_not_mutate_findings(client,flow):
    m, manager, _, comments = flow
    u = say(client,m)
    question, = result(client,m,manager)['items']
    assert question['question']==QUESTION and question['update'] is None
    assert question['key']=='DEL-7' and question['evidence'][0]['utterance_id']==u['id']
    assert decide(client,m,question,'post',text='Unexpected').status_code==409
    assert not comments.posts and not client.get(path(m)).json()['findings']
    calls = len(manager.ai.calls)
    assert result(client,m,manager)['items']==[question] and len(manager.ai.calls)==calls
    manager.ai.answered=True
    say(client,m,'Maya can provide it.')
    assert not result(client,m,manager)['items']
    assert decide(client,m,question,'dismiss').status_code==409


def test_dismissal_is_durable_and_independent_from_final_comment(client,flow,app):
    m, manager, _, comments = flow
    say(client,m)
    q, = result(client,m,manager)['items']
    assert decide(client,m,q,'dismiss').json()['state']=='dismissed'
    say(client,m,'We are still waiting for the account.')
    assert not result(client,m,manager)['items']
    ended(client,m)
    draft, = result(client,m,manager)['items']
    assert draft['update']==NOTE and draft['question'] is None and not comments.posts
    assert decide(client,m,draft,'dismiss').is_success
    assert client.post(path(m)+'/jira/followups/check').is_success
    assert not result(client,m,manager)['items']
    with app.state.store.scope(m['owner_id']) as r:
        assert len(r.list(db.audit,db.audit.c.kind=='jira.followup_dismissed'))==2


@pytest.mark.parametrize('failure',[None,'offline','lost'])
def test_host_edits_approval_recovery_and_next_meeting_link(client,flow,project,other,failure):
    m, manager, _, comments = flow
    draft = final(client,flow)
    assert draft['state']=='suggested' and not comments.posts
    assert decide(other,m,draft,'post',text='No').status_code==404
    assert not decide(client,m,draft,'post',text='    ').is_success
    comments.failure=failure
    text = 'Waiting for the test account. Maya will follow up.'
    res = decide(client,m,draft,'post',text=text)
    res.raise_for_status()
    item = res.json()
    if failure=='lost':
        assert item['state']=='uncertain' and len(comments.posts)==1
        assert decide(client,m,item,'post',text=text).status_code==409
        item = decide(client,m,item,'check').json()
    elif failure=='offline':
        assert item['state']=='failed' and not comments.posts and item['update']==text
        comments.failure=None
        item=decide(client,m,item,'post',text=text).json()
    assert item['state']=='posted' and item['comment_url'].endswith('/browse/DEL-7?focusedCommentId=130')
    assert decide(client,m,draft,'post',text=text).status_code==409
    assert len(comments.posts)==1 and comments.posts[0]['body']['content'][0]['content'][0]['text']==text
    assert result(client,m,manager)['items'][0]['state']=='posted'
    third = room(client,project,m)
    ticket, = client.get(path(third)+'/jira/opening').json()['tickets']
    assert ticket['key']=='DEL-7' and ticket['source']['id']==m['id']


def test_transcript_changes_or_done_ticket_block_late_approval(client,flow):
    m, manager, fields, comments = flow
    draft = final(client,flow)
    uid = draft['evidence'][0]['utterance_id']
    client.patch(path(m)+'/utterances/'+uid,json={'speaker':'Maya','content':'Corrected account update.'}).raise_for_status()
    assert decide(client,m,draft,'post',text='Old version').status_code==409
    new, = result(client,m,manager)['items']
    assert new['revision']>draft['revision']
    fields['status']=status('Resolved','done')
    assert decide(client,m,new,'post',text='Edited').status_code==409
    assert not result(client,m,manager)['items'] and not comments.posts


def test_retry_model_failure_and_binding_boundary(client,flow,project):
    m, manager, _, comments = flow
    manager.ai.error=True
    say(client,m)
    failed=result(client,m,manager)
    assert failed['phase']=='error' and 'private' not in failed['error']
    manager.ai.error=False
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    assert result(client,m,manager)['items']
    ended(client,m)
    draft, = result(client,m,manager)['items']
    client.delete('/api/jira/projects/'+project).raise_for_status()
    assert not result(client,m,manager)['items']
    assert not decide(client,m,draft,'post',text='Test').is_success
    assert not comments.posts


def test_unrelated_meeting_does_not_call_model(client,project,flow):
    _, manager, _, _ = flow
    target = create(client,'Unrelated',project)
    say(client,target)
    ended(client,target)
    assert not result(client,target,manager)['items'] and not manager.ai.calls


def test_preflight_outage_keeps_edited_comment_retryable(client, app, flow):
    m, _, _, comments = flow
    item = final(client,flow)
    app.state.jira.transport = httpx.MockTransport(lambda req: httpx.Response(503))
    edited = 'Testing is still blocked on the sandbox account.'
    failed = decide(client,m,item,'post',text=edited).json()
    assert failed['state']=='failed' and failed['update']==edited and not comments.posts
    app.state.jira.transport = httpx.MockTransport(comments)
    assert decide(client,m,failed,'post',text=edited).json()['state']=='posted'
    assert len(comments.posts)==1


def test_overlapping_comment_confirmations_send_only_once(client, flow, monkeypatch):
    from echooo.jira_followups import FollowupReview
    from echooo.service import Problem
    m, manager, _, comments = flow
    item = final(client,flow)
    cloud = manager.changes.cloud
    original = cloud.issue
    gate = asyncio.Event()
    calls = 0
    async def race(*args):
        nonlocal calls
        calls += 1
        if calls == 2:
            gate.set()
        await asyncio.wait_for(gate.wait(),2)
        return await original(*args)
    monkeypatch.setattr(cloud,'issue',race)
    async def run():
        req = FollowupReview(revision=item['revision'],action='post',text=NOTE)
        return await asyncio.gather(*(manager.review(m['owner_id'],m['id'],item['id'],req)
            for _ in range(2)),return_exceptions=True)
    results=client.portal.call(run)
    assert len(comments.posts)==1
    assert sum(isinstance(x,Problem) and x.status==409 for x in results)==1
    assert any(isinstance(x,dict) and x['state']=='posted' for x in results)


def test_closed_ticket_no_prompt_and_failed_check_does_not_resend(client,flow):
    m, manager, fields, comments = flow
    fields['status']=status('Complete','done')
    say(client,m)
    assert not result(client,m,manager)['items'] and not manager.ai.calls
    fields['status']=status('Working','indeterminate')
    ended(client,m)
    item, = result(client,m,manager)['items']
    comments.failure='lost'
    item=decide(client,m,item,'post',text=NOTE).json()
    comments.posts[0]['properties'][0]['value']['revision']+=1
    unresolved=decide(client,m,item,'check').json()
    assert unresolved['state']=='uncertain'
    assert decide(client,m,unresolved,'post',text=NOTE).status_code==409
    assert len(comments.posts)==1


def test_opening_refresh_retires_question_without_waiting_for_more_speech(client,flow):
    m, manager, fields, comments = flow
    say(client,m)
    assert result(client,m,manager)['items']
    calls = len(manager.ai.calls)
    fields['status'] = status('Shipped','done')
    assert client.get(path(m)+'/jira/opening').json()['counts']['done']==1
    assert not result(client,m,manager)['items']
    assert len(manager.ai.calls)==calls and not comments.posts
