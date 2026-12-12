"""Meeting-library badges count only actions the current host can review or verify."""
import httpx
import pytest

from echooo import database as db
from test_jira import app, client, connect, existing_ticket, jira, pending_action
from test_jira_followups import NOTE, decide, final, flow, result, say
from test_jira_progress import project
from test_meeting_followups import add_item, ended, path
from test_multi_owner import other

INBOX = '/api/jira/action-inbox'


def counts(client, meeting, *, pending, comments, checking=0, attendee=False):
    response = client.get(INBOX)
    response.raise_for_status()
    row = response.json().get(meeting['id'])
    if row is None:
        assert not (pending or comments or checking or attendee)
    else:
        assert row == dict(pending=pending, comments=comments, checking=checking, attendee=attendee)


def test_only_final_comment_needs_review_and_counts_are_private(client, flow, other):
    meeting, manager, _, provider = flow
    say(client, meeting)
    assert result(client, meeting, manager)['items'][0]['question']
    counts(client, meeting, pending=0, comments=0)
    ended(client, meeting)
    draft, = result(client, meeting, manager)['items']
    assert not client.get(path(meeting)+'/action-inbox').json()
    counts(client, meeting, pending=1, comments=1)
    assert meeting['id'] not in other.get(INBOX).json()
    assert decide(other, meeting, draft, 'dismiss').status_code == 404
    provider.failure = 'offline'
    failed = decide(client, meeting, draft, 'post', text=NOTE).json()
    assert failed['state'] == 'failed'
    counts(client, meeting, pending=1, comments=1)
    assert decide(client, meeting, failed, 'dismiss').json()['state'] == 'dismissed'
    counts(client, meeting, pending=0, comments=0)
    assert not provider.posts


def test_attended_meeting_combines_actions_and_comments_once(client, app, flow):
    meeting, _, _, provider = flow
    add_item(client, app, meeting, 'Maya will prepare the release notes.', kind='action_item')
    comment = final(client, flow)
    with app.state.store.scope(meeting['owner_id']) as r:
        r.add(db.meeting_bots, meeting_id=meeting['id'], meeting_url='https://example.org/meeting',
              platform='zoom', bot_name='Echooo', state='ended', desired_state='left',
              callback_hash='unused', error='', updated_at=0, deadline=0)
    counts(client, meeting, pending=2, comments=1, attendee=True)
    assert decide(client, meeting, comment, 'post', text=NOTE).json()['state'] == 'posted'
    counts(client, meeting, pending=1, comments=0, attendee=True)
    url = path(meeting)+'/action-inbox'
    todo, = client.get(url).json()
    client.post(url+'/'+todo['id']+'/keep', json=dict(
        binding=todo['binding'], revision=todo['change_revision'], source_revision=todo['revision'])).raise_for_status()
    counts(client, meeting, pending=0, comments=0, attendee=True)
    assert len(provider.posts) == 1


def test_unconfirmed_actions_and_comments_are_a_subset_of_pending(client, app, flow, jira):
    meeting, manager, _, provider = flow
    utterance = add_item(client, app, meeting, 'Maya will draft a separate launch plan.', kind='action_item')
    comment = final(client, flow)
    provider.failure = 'lost'
    lost = decide(client, meeting, comment, 'post', text=NOTE).json()
    assert lost['state'] == 'uncertain'
    counts(client, meeting, pending=2, comments=1, checking=1)
    url = path(meeting)+'/action-inbox'
    todo, = client.get(url).json()
    endpoint = url+'/'+todo['id']
    stage = client.post(endpoint+'/stage', json={'target':'create'}).json()
    jira.timeout = True
    assert client.post(endpoint+'/confirm', json={'revision':stage['revision'], 'decision':'create'}).status_code == 502
    counts(client, meeting, pending=2, comments=1, checking=2)
    # Reclassifying or rejecting stale evidence cannot undo an already-sent request.
    manager.enabled = False
    client.patch(path(meeting)+'/utterances/'+utterance['id'], json={
        'speaker':'Maya', 'content':'There is no separate launch plan.'}).raise_for_status()
    revision = client.get(url).json()[0]['revision']
    client.post(path(meeting)+'/findings/'+todo['id']+'/review',
                json={'action':'reject', 'revision':revision}).raise_for_status()
    counts(client, meeting, pending=2, comments=1, checking=2)
    assert decide(client, meeting, lost, 'check').json()['state'] == 'posted'
    counts(client, meeting, pending=1, comments=0, checking=1)
    revision = client.get(url).json()[0]['delivery']['revision']
    recovered = client.post(path(meeting)+'/jira/'+todo['id']+'/recover', json={'revision':revision, 'action':'check'})
    assert recovered.json()['status'] == 'applied'
    counts(client, meeting, pending=0, comments=0)
    assert len(jira.writes) == len(provider.posts) == 1


@pytest.mark.parametrize('sent', [False, True])
def test_unbinding_hides_counts_and_rebinding_only_restores_receipts(client, app, flow, project, sent):
    meeting, _, _, provider = flow
    comment = final(client, flow)
    if sent:
        provider.failure = 'lost'
        assert decide(client, meeting, comment, 'post', text=NOTE).json()['state'] == 'uncertain'
    counts(client, meeting, pending=1, comments=1, checking=int(sent))
    url = '/api/jira/projects/'+project
    client.delete(url).raise_for_status()
    assert meeting['id'] not in client.get(INBOX).json()
    fresh = client.put(url, json={'site_id':'site','project_id':'100','type_id':'1'}).json()
    counts(client, meeting, pending=int(sent), comments=int(sent), checking=int(sent))
    # A matching site by itself is insufficient, as is a project ID on a different site.
    with app.state.store.scope(meeting['owner_id']) as r:
        r.change(db.jira_projects, fresh['id'], project=dict(fresh['project'], id='101'))
    counts(client, meeting, pending=0, comments=0)
    with app.state.store.scope(meeting['owner_id']) as r:
        r.change(db.jira_projects, fresh['id'], project=fresh['project'], site_id='other')
    counts(client, meeting, pending=0, comments=0)
    assert len(provider.posts) == int(sent)


def test_disabled_analysis_and_changed_evidence_suppress_unreviewable_comments(client, app, flow):
    meeting, manager, _, _ = flow
    draft = final(client, flow)
    counts(client, meeting, pending=1, comments=1)
    manager.enabled = False
    counts(client, meeting, pending=0, comments=0)
    manager.enabled = True
    with app.state.store.scope(meeting['owner_id']) as r:
        r.change(db.utterances, draft['evidence'][0]['utterance_id'], content='Revised transcript')
    counts(client, meeting, pending=0, comments=0)
    assert not manager.tasks


def test_action_delivery_is_visible_only_where_verification_is_possible(client, app, jira):
    base, endpoint, _ = pending_action(app, client)
    meeting = client.get(base).json()
    stage = client.post(endpoint+'/stage', json={}).json()
    jira.timeout = True
    assert client.post(endpoint+'/confirm', json={'revision':stage['revision'], 'decision':'create'}).status_code == 502
    delivery, = client.get(base+'/action-inbox/surface').json()
    assert delivery['status'] == 'uncertain'
    assert delivery['preview']['operation'] == 'create'
    url = '/api/jira/projects/'+meeting['knowledge']['project_id']
    client.delete(url).raise_for_status()
    binding = client.put(url, json={'site_id':'site','project_id':'100','type_id':'1'}).json()
    counts(client, meeting, pending=1, comments=0, checking=1)
    for replacement in [dict(project=dict(binding['project'], id='101')),
                        dict(project=binding['project'], site_id='other')]:
        with app.state.store.scope(meeting['owner_id']) as r:
            r.change(db.jira_projects, binding['id'], **replacement)
        counts(client, meeting, pending=0, comments=0)
        assert not client.get(base+'/action-inbox').json()
        assert not client.get(base+'/action-inbox/surface').json()


def test_review_preview_is_read_only_and_follows_edits_and_binding(client, app, jira):
    base, endpoint, _ = pending_action(app, client)
    surface = base+'/action-inbox/surface'
    meeting = client.get(base).json()
    assert 'preview' not in client.get(surface).json()[0]
    existing_ticket(jira)
    draft = client.post(endpoint+'/stage', json={'target':'DEL-7'}).json()
    link = client.get(surface).json()[0]['preview']
    assert link['operation'] == 'link'
    assert link['ticket']['url'] == 'https://atlas.atlassian.net/browse/DEL-7'
    assert link['summary'] == 'Send the report'
    assert 'matches' not in link and 'fields' not in link and 'assignee' not in link
    updated = client.post(endpoint+'/stage', json=dict(
        revision=draft['revision'], target='7', summary='Revised report', due='2026-12-18')).json()
    def no_requests(request):
        raise AssertionError('Review list should not contact Jira')
    app.state.jira.transport = httpx.MockTransport(no_requests)
    preview = client.get(surface).json()[0]['preview']
    assert preview['operation'] == 'update'
    assert preview['summary'] == 'Revised report' and preview['due'] == '2026-12-18'
    assert client.post(endpoint+'/stage', json={}).json()['revision'] == updated['revision']
    assert not jira.writes
    app.state.jira.transport = httpx.MockTransport(jira)
    url = '/api/jira/projects/'+meeting['knowledge']['project_id']
    client.delete(url).raise_for_status()
    client.put(url, json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    assert 'preview' not in client.get(surface).json()[0]


def test_changed_source_hides_stale_ticket_preview(client, app, jira):
    base, endpoint, _ = pending_action(app, client)
    draft = client.post(endpoint+'/stage', json={'target':'create'}).json()
    surface = base+'/action-inbox/surface'
    assert client.get(surface).json()[0]['preview']['operation'] == 'create'
    client.post(base+'/findings/'+draft['finding_id']+'/review', json={
        'action':'approve', 'revision':draft['draft']['source_revision']}).raise_for_status()
    assert 'preview' not in client.get(surface).json()[0]
    stale = dict(target='create', revision=draft['revision'], summary='Stale edit')
    assert client.post(endpoint+'/stage', json=stale).status_code == 409


@pytest.mark.parametrize('legacy', [False, True])
def test_reconnect_preserves_bindings_but_not_prior_grant_drafts(client, app, jira, legacy):
    base, endpoint, _ = pending_action(app, client)
    inbox = base+'/action-inbox'
    existing_ticket(jira)
    draft = client.post(endpoint+'/stage', json={'target':'DEL-7', 'summary':'Prior grant draft'}).json()
    todo, = client.get(inbox).json()
    if legacy:
        proposal = draft['draft'].copy()
        proposal.pop('account_id', None)
        with app.state.store.scope(client.get(base).json()['owner_id']) as r:
            r.change(db.jira_changes, draft['id'], draft=proposal)
    assert client.get(inbox+'/surface').json()[0]['preview']['summary'] == 'Prior grant draft'
    prior_scope = client.get(base).json()['followups']['jira_review_scope']
    assert prior_scope and client.get(base+'/jira').json()['changes'][0]['id'] == draft['id']
    assert client.post(endpoint+'/stage', json={}).json()['revision'] == draft['revision']
    connect(client)
    assert client.get(base).json()['followups']['jira_review_scope'] != prior_scope
    assert not client.get(base+'/jira').json()['changes']
    assert 'preview' not in client.get(inbox+'/surface').json()[0]
    fresh, = client.get(inbox).json()
    assert fresh['binding'] == todo['binding']
    assert fresh['account_id'] != todo['account_id']
    stale = dict(target='7', revision=draft['revision'], summary='Stale edit')
    assert client.post(endpoint+'/stage', json=stale).status_code == 409
    assert client.post(endpoint+'/stage', json={'account_id':todo['account_id']}).status_code == 409
    assert client.post(endpoint+'/confirm', json={'revision':draft['revision'],'decision':'update'}).status_code == 409
    assert not jira.writes
    assert client.get(inbox).json()[0]['status'] == 'provisional'
    renewed = client.post(endpoint+'/stage', json={'account_id':fresh['account_id']}).json()
    assert renewed['revision'] > draft['revision']
    assert renewed['draft']['summary'] != 'Prior grant draft'
    assert renewed['draft']['account_id'] == fresh['account_id']


def test_rebind_rejects_old_form_before_first_stage(client, app, jira):
    base, endpoint, _ = pending_action(app, client)
    todo, = client.get(base+'/action-inbox').json()
    url = '/api/jira/projects/'+client.get(base).json()['knowledge']['project_id']
    client.delete(url).raise_for_status()
    client.put(url, json={'site_id':'site','project_id':'100','type_id':'1'}).raise_for_status()
    assert client.post(endpoint+'/stage', json={'binding':todo['binding']}).status_code == 409
    assert client.post(endpoint+'/stage', json={'source_revision':todo['revision']+1}).status_code == 409
    assert client.get(base+'/action-inbox').json()[0]['change_revision'] == 0
