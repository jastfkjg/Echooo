"""Exercise the host-only path from a transcript event through a Jira receipt."""
import asyncio
import json

import httpx
import pytest

from echooo import database as db
from echooo.jira_followups import pending_counts
from test_jira import app, client, connect, jira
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
            if self.failure == 'incomplete':
                return httpx.Response(200, json={'startAt':0, 'total':1, 'comments':[]})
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


async def test_shutdown_releases_jira_check_before_its_first_event_loop_turn(flow):
    meeting, manager, _, provider = flow
    key = meeting['owner_id'], meeting['id']
    manager.notify(*key, immediate=True)
    job = manager.tasks[key]
    await manager.close()
    assert job.done() and not manager.tasks and not manager.wake
    assert not provider.posts


def test_same_site_reconnect_requires_fresh_evidence_before_commenting(client, flow):
    meeting, manager, fields, provider = flow
    draft = final(client, flow)
    connect(client)
    stale = decide(client, meeting, draft, 'post', text=NOTE)
    assert stale.status_code == 409 and not provider.posts
    fields['summary'] = 'Rechecked after reconnect'
    assert client.get(path(meeting)).json()['jira_followups']['items'] == []
    fresh, = result(client, meeting, manager)['items']
    assert fresh['summary'] == fields['summary'] and fresh['revision'] > draft['revision']
    assert decide(client, meeting, fresh, 'post', text=NOTE).json()['state'] == 'posted'
    assert len(provider.posts) == 1


def test_reconnect_preserves_pending_delivery_but_never_resends(client, flow):
    meeting, manager, _, provider = flow
    draft = final(client, flow)
    provider.failure = 'lost'
    sent = decide(client, meeting, draft, 'post', text=NOTE).json()
    assert sent['state'] == 'uncertain'
    connect(client)
    pending, = result(client, meeting, manager)['items']
    assert pending['state'] == 'uncertain' and not pending['can_retry']
    assert decide(client, meeting, pending, 'check').json()['state'] == 'posted'
    assert len(provider.posts) == 1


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


@pytest.mark.parametrize('retry', [False, True])
def test_overlapping_comment_confirmations_send_only_once(client, flow, monkeypatch, retry):
    from echooo.jira_followups import FollowupReview
    from echooo.service import Problem
    m, manager, _, comments = flow
    if retry:
        item, _ = delayed(client,flow)
        checked = decide(client,m,item,'check').json()
        item = decide(client,m,checked,'retry',confirmed=True).json()
    else:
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


@pytest.mark.parametrize('action', ['asked', 'wrong_ticket'])
def test_live_feedback_is_host_only_and_only_wrong_matches_exclude_final_comments(client, flow, other, action):
    m, manager, _, comments = flow
    say(client,m)
    question, = result(client,m,manager)['items']
    assert decide(other,m,question,action).status_code == 404
    assert decide(client,m,{**question, 'revision':90},action).status_code == 409
    assert decide(client,m,question,action).json()['state'] == action
    assert decide(client,m,question,action).status_code == 409
    calls = len(manager.ai.calls)
    say(client,m,'Please check again tomorrow.')
    assert not result(client,m,manager)['items'] and len(manager.ai.calls) == calls
    ended(client,m)
    items = result(client,m,manager)['items']
    if action == 'asked':
        assert items[0]['update'] == NOTE
        assert decide(client,m,items[0],action).status_code == 409
    else:
        assert not items and len(manager.ai.calls) == calls
    with manager.store.scope(m['owner_id']) as r:
        log, = r.list(db.audit, db.audit.c.kind == 'jira.followup_'+action)
        assert log['detail']['issue_id'] == '7' and log['detail']['meeting_id'] == m['id']
    assert not comments.posts


@pytest.mark.parametrize('failed', [True, False])
def test_ticket_read_outage_blocks_post_without_losing_review_or_edit(client, app, flow, failed):
    m, manager, _, comments = flow
    draft = final(client,flow)
    if failed:
        comments.failure = 'offline'
        draft = decide(client,m,draft,'post',text='Edited by the host.').json()
        assert draft['state']=='failed'
        comments.failure = None
    app.state.jira.transport = httpx.MockTransport(lambda req: httpx.Response(503))
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    report = result(client,m,manager)
    item, = report['items']
    assert report['phase']=='error' and item['blocked'] and item['update']==draft['update']
    app.state.jira.transport = httpx.MockTransport(comments)
    assert decide(client,m,draft,'post',text='Old window').status_code==409
    assert not comments.posts
    manager.ai.error = True
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    assert result(client,m,manager)['items']==[draft]
    assert decide(client,m,draft,'post',text=draft['update']).json()['state']=='posted'
    assert len(comments.posts)==1


def test_token_outage_blocks_live_question_and_an_identical_stale_question_can_return(client, flow, monkeypatch):
    from echooo.service import Problem
    m, manager, _, comments = flow
    say(client,m)
    item, = result(client,m,manager)['items']
    async def unavailable(*args):
        raise Problem('Token refresh failed.', 401)
    with monkeypatch.context() as patch:
        patch.setattr(manager.changes.cloud,'token',unavailable)
        client.post(path(m)+'/jira/followups/check').raise_for_status()
        blocked, = result(client,m,manager)['items']
        assert blocked['blocked'] and blocked['revision']==item['revision']
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    assert result(client,m,manager)['items']==[item]
    # A ticket can reopen, or an earlier release may have marked a read failure as stale.
    manager.retire_closed(m['owner_id'],m['id'],dict(tickets=[dict(key='DEL-7',state='done')]))
    assert not result(client,m,manager)['items']
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    fresh, = result(client,m,manager)['items']
    assert fresh['question']==item['question'] and fresh['revision']>item['revision'] and not comments.posts


def delayed(client, flow):
    m, _, _, comments = flow
    draft = final(client,flow)
    comments.failure = 'lost'
    item = decide(client,m,draft,'post',text='Original host edit.').json()
    receipt = comments.posts.pop()
    comments.failure = None
    assert item['state'] == 'uncertain' and not item['checked']
    return item, receipt


@pytest.mark.parametrize('action', ['retry', 'stop'])
def test_resolution_needs_complete_lookup_explicit_confirmation_and_fresh_revision(client, flow, other, action):
    m, manager, _, comments = flow
    item, _ = delayed(client,flow)
    comments.failure = 'incomplete'
    assert decide(client,m,item,'check').status_code == 502
    assert decide(client,m,item,action,confirmed=True).status_code == 409
    comments.failure = None
    verified = decide(client,m,item,'check').json()
    assert verified['checked'] and verified['can_retry']
    assert decide(client,m,verified,action).status_code==409
    assert decide(client,m,verified,action,confirmed='true').status_code==422
    assert decide(other,m,verified,action,confirmed=True).status_code==404
    comments.failure = 'incomplete'
    assert decide(client,m,verified,action,confirmed=True).status_code == 502
    comments.failure = None
    prepared = decide(client,m,verified,action,confirmed=True).json()
    assert decide(client,m,verified,action,confirmed=True).status_code==409
    assert not comments.posts
    with manager.store.scope(m['owner_id']) as r:
        events = r.list(db.audit, db.audit.c.kind == 'jira.comment_delivery')
        assert any(e['detail'].get('action')==action for e in events)
        assert 'Original host edit.' not in str(events)
        assert pending_counts(r,m['id']) == (int(action=='retry'), 0)
    client.post(path(m)+'/jira/followups/check').raise_for_status()
    items = result(client,m,manager)['items']
    if action == 'stop':
        assert prepared['state']=='stopped' and not items
        assert decide(client,m,prepared,'post',text=NOTE).status_code==409
    else:
        assert items==[prepared] and prepared['state']=='failed' and prepared['update']=='Original host edit.'
        assert decide(client,m,prepared,'post',text='Revised comment.').json()['state']=='posted'
        assert len(comments.posts)==1


@pytest.mark.parametrize('stage', ['retry', 'stop', 'post', 'later_attempt'])
def test_late_receipt_always_wins_and_retains_the_text_that_was_actually_sent(client, flow, stage):
    m, _, _, comments = flow
    item, receipt = delayed(client,flow)
    item = decide(client,m,item,'check').json()
    if stage in {'post', 'later_attempt'}:
        item = decide(client,m,item,'retry',confirmed=True).json()
        comments.failure = 'incomplete'
        item = decide(client,m,item,'post',text='New edit.').json()
        assert item['state']=='failed' and not comments.posts
        comments.failure = None
        if stage=='later_attempt':
            comments.failure = 'lost'
            item = decide(client,m,item,'post',text='A later edit.').json()
            assert item['state']=='uncertain'
            comments.posts.clear()
    comments.posts.append(receipt)
    if stage == 'post':
        result_item = decide(client,m,item,'post',text='Second edit.').json()
    elif stage == 'later_attempt':
        result_item = decide(client,m,item,'check').json()
    else:
        result_item = decide(client,m,item,stage,confirmed=True).json()
    assert result_item['state'] == 'posted' and result_item['update'] == 'Original host edit.'
    assert result_item['comment_url'].endswith('focusedCommentId=130') and comments.posts == [receipt]


@pytest.mark.parametrize('change', ['transcript', 'disabled', 'closed', 'deleted', 'source'])
def test_recovery_survives_stale_sources_but_never_reauthorizes_them(client, flow, change):
    m, manager, fields, comments = flow
    item, _ = delayed(client,flow)
    uid = item['evidence'][0]['utterance_id']
    if change == 'transcript':
        client.patch(path(m)+'/utterances/'+uid,json={'speaker':'Maya','content':'Correction.'}).raise_for_status()
    elif change == 'disabled':
        manager.enabled = False
    elif change == 'deleted':
        with manager.store.scope(m['owner_id']) as r:
            manager.purge(r,m['id'],{uid})
            r.remove(db.utterances,uid)
    elif change == 'source':
        with manager.store.scope(m['owner_id']) as r:
            link_row, = r.list(db.jira_changes)
            r.remove(db.jira_changes,link_row['id'])
    else:
        fields['status']=status('Resolved','done')
    item, = result(client,m,manager)['items']
    if change == 'deleted':
        assert not item['evidence'] and not item['update']
    verified = decide(client,m,item,'check').json()
    assert verified['checked'] and not verified['can_retry']
    assert decide(client,m,verified,'retry',confirmed=True).status_code == 409
    with manager.store.scope(m['owner_id']) as r:
        assert pending_counts(r,m['id'],enabled=manager.enabled)==(0,1)
    assert decide(client,m,verified,'stop',confirmed=True).json()['state']=='stopped'
    assert not comments.posts
