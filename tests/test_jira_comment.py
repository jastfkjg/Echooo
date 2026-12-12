"""Jira comment transport tests using the real JiraCloud serialization and error handling."""
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from echooo.jira_cloud import JiraCloud, JiraNotSent
from echooo.jira_comment import PAGE_LIMIT, add_comment, find_comment
from echooo.service import Problem

BINDING = {'account_id': 'a', 'site_id': 'site'}
MARKER = {'id': 'followup', 'revision': 3}
PATH = '/ex/jira/site/rest/api/3/issue/42/comment'


def cloud(provider):
    jira = JiraCloud(None, SimpleNamespace(public_origin='', jira_token_key=None))
    jira.token = AsyncMock(return_value='fake-token')
    jira.transport = httpx.MockTransport(provider)
    return jira


def receipt(cid, marker=MARKER):
    return {'id': cid, 'properties': [{'key': 'echooo.followup', 'value': marker}]}


def page(comments, start=0, total=None):
    return {'comments': comments, 'startAt': start, 'total': len(comments) if total is None else total}


async def test_only_the_approved_text_and_marker_are_sent():
    def provider(req):
        assert req.method == 'POST' and req.url.path == PATH
        assert json.loads(req.content) == {
            'body': {'type': 'doc', 'version': 1, 'content': [{'type': 'paragraph', 'content': [
                {'type':'text', 'text':'已完成 @name <b>test</b>'},
                {'type':'hardBreak'}, {'type':'hardBreak'}, {'type':'text', 'text':'Follow up.'}]}]},
            'properties': receipt('72')['properties']}
        return httpx.Response(201, json={'id':'72'})
    jira = cloud(provider)
    assert await add_comment(jira, 'host', BINDING, '42', '已完成 @name <b>test</b>\r\n\nFollow up.', MARKER) == '72'
    jira.token.assert_awaited_once_with('host', 'a')


@pytest.mark.parametrize('status, payload', [(403, {}), (413, {}), (201, {}), (201, {'id':True}), (201, [])])
async def test_rejection_or_missing_receipt_never_replays(status, payload):
    jira = cloud(lambda req: httpx.Response(status, json=payload))
    with pytest.raises(Problem) as error:
        await add_comment(jira, 'host', BINDING, '42', 'message', MARKER)
    assert error.value.status == (502 if status == 201 else status)
    assert jira.token.await_count == 1


async def test_lost_response_recovers_via_read_only_property_lookup():
    calls = []
    def provider(req):
        calls.append((req.method, req.url.path))
        if req.url.path == PATH and req.method == 'POST':
            raise httpx.ReadTimeout('lost response')
        if req.url.path == PATH:
            assert req.url.params['orderBy'] == '-created'
            return httpx.Response(200, json=page([{'id':'83'}, {'id':'82'}]))
        assert req.url.path.endswith('/comment/list') and req.url.params['expand']=='properties'
        assert json.loads(req.content) == {'ids':[82,83]}
        return httpx.Response(200, json={'values':[receipt('82'), {'id':'83','properties':[]}]})
    jira = cloud(provider)
    with pytest.raises(Problem) as error:
        await add_comment(jira, 'host', BINDING, '42', 'message', MARKER)
    assert error.value.status == 502 and not isinstance(error.value, JiraNotSent)
    assert await find_comment(jira, 'host', BINDING, '42', MARKER) == '82'
    assert calls.count(('POST',PATH)) == 1


async def test_multiple_pages_match_only_the_exact_receipt():
    first = page([receipt('80', {**MARKER,'revision':2}), receipt('79',{**MARKER,'id':'other'})], total=3)
    def provider(req):
        assert req.method == 'GET' and req.url.path == PATH
        pages = {0:first, 2:page([receipt('78')], start=2, total=3)}
        return httpx.Response(200, json=pages[int(req.url.params['startAt'])])
    jira = cloud(provider)
    assert await find_comment(jira, 'host', BINDING, '42', MARKER) == '78'
    assert await find_comment(jira, 'host', BINDING, '42', {**MARKER,'revision':4}) is None
    assert await find_comment(cloud(lambda req: httpx.Response(200, json=page([]))), 'host', BINDING, '42', MARKER) is None


async def test_already_verified_receipt_needs_no_extra_reads():
    def provider(req):
        assert req.method == 'GET'
        return httpx.Response(200, json=page([{'id':'79'}, receipt('78')]))
    assert await find_comment(cloud(provider), 'host', BINDING, '42', MARKER) == '78'


@pytest.mark.parametrize('payload', [
    {}, {'comments':[]}, page([], total=1), page([], start=1), page([{'id':'7','properties':None}]),
    page([receipt('7', {**MARKER, 'revision':True})]), page([receipt('1'),receipt('1')]),
    page([{'id':'7'}]), page([{'id':'7','properties':[]}],total=2),
    page([{'id':'7','properties':receipt('7')['properties'] * 2}]), page([receipt('12345678901234567890')]),
])
async def test_incomplete_or_inconsistent_lookups_never_report_a_miss(payload):
    def provider(req):
        if req.url.path.endswith('/comment/list'):
            return httpx.Response(200, json={'values':[receipt('8')]})
        return httpx.Response(200, json=payload)
    with pytest.raises(Problem) as error:
        await find_comment(cloud(provider), 'host', BINDING, '42', MARKER)
    assert error.value.status == 502


async def test_page_limit_fails_closed():
    def provider(req):
        start = int(req.url.params['startAt'])
        row = {'id':str(start+1), 'properties':[]}
        return httpx.Response(200, json=page([row], start=start, total=PAGE_LIMIT+1))
    jira = cloud(provider)
    with pytest.raises(Problem) as error:
        await find_comment(jira, 'host', BINDING, '42', MARKER)
    assert error.value.status == 502 and jira.token.await_count == PAGE_LIMIT
