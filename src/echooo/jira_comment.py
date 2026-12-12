"""Send one host-approved Jira comment and look up its independent receipt."""
import asyncio

from echooo.jira_cloud import segment
from echooo.service import Problem

PROPERTY = 'echooo.followup'
PAGE_SIZE = 100
PAGE_LIMIT = 5


def _incomplete():
    return Problem('Jira could not verify the comment. Check delivery again.', 502)


def _comment_id(comment):
    value = comment.get('id') if isinstance(comment, dict) else None
    # The batch lookup requires unique integer IDs. Reject aliases such as "012".
    cid = str(value)
    if (not isinstance(value, (int, str)) or not 1 <= len(cid) <= 19 or not cid.isascii()
            or not cid.isdigit() or cid.startswith('0') or int(cid) >= 2**63):
        raise _incomplete()
    return cid


async def add_comment(cloud, who, binding, issue_id, text, marker) -> str:
    if not text.strip():
        raise Problem('Enter a comment.')
    nodes = []
    for i, line in enumerate(text.replace('\r\n', '\n').replace('\r', '\n').split('\n')):
        if i:
            nodes.append({'type': 'hardBreak'})
        if line:
            nodes.append({'type': 'text', 'text': line})
    body = {'type': 'doc', 'version': 1, 'content': [{'type': 'paragraph', 'content': nodes}]}
    # The property travels in the same POST. Never replay a write on an uncertain response.
    response = await cloud.api(who, binding, 'POST', f'issue/{segment(issue_id)}/comment',
        json={'body': body, 'properties': [{'key': PROPERTY, 'value': marker}]})
    return _comment_id(response)


async def _with_properties(cloud, who, binding, missing):
    # Jira documents expand=properties on the read-only batch lookup, not the issue list.
    page = await cloud.api(who, binding, 'POST', 'comment/list', params={'expand': 'properties'},
                           json={'ids': sorted(map(int, missing))})
    if (not isinstance(page, dict) or not isinstance(page.get('values'), list)
            or page.get('isLast', True) is not True or page.get('total', len(missing)) != len(missing)):
        raise _incomplete()
    comments = {_comment_id(row): row for row in page['values']}
    if comments.keys() != missing or len(page['values']) != len(missing):
        raise _incomplete()
    return comments


def _marker(comment):
    props = comment.get('properties')
    if not isinstance(props, list):
        raise _incomplete()
    found = None
    for prop in props:
        if not isinstance(prop, dict) or not isinstance(prop.get('key'), str):
            raise _incomplete()
        if prop['key'] == PROPERTY:
            value = prop.get('value')
            if (found is not None or not isinstance(value, dict) or not isinstance(value.get('id'), str)
                    or type(value.get('revision')) is not int):
                raise _incomplete()
            found = value
    return found


async def find_comment(cloud, who, binding, issue_id, marker) -> str | None:
    found = await find_receipt(cloud, who, binding, issue_id, [marker])
    return found[0] if found else None


async def find_receipt(cloud, who, binding, issue_id, markers) -> tuple[str, dict] | None:
    """Check all prior attempts in one bounded scan. Only a complete scan can return None."""
    path = f'issue/{segment(issue_id)}/comment'
    seen = set()
    total = None
    try:
        async with asyncio.timeout(20):
            for _ in range(PAGE_LIMIT):
                page = await cloud.api(who, binding, 'GET', path,
                    params={'orderBy': '-created', 'startAt': len(seen), 'maxResults': PAGE_SIZE})
                if (not isinstance(page, dict) or type(page.get('startAt')) is not int
                        or page['startAt'] != len(seen) or type(page.get('total')) is not int
                        or (total is not None and page['total'] != total)
                        or not isinstance(page.get('comments'), list)):
                    raise _incomplete()
                total = page['total']
                rows = page['comments']
                comments = {_comment_id(row): row for row in rows}
                if (len(rows) > PAGE_SIZE or len(comments) != len(rows) or seen.intersection(comments)
                        or len(seen) + len(rows) > total or (not rows and total)):
                    raise _incomplete()
                missing = set()
                for cid, comment in comments.items():
                    if 'properties' not in comment:
                        missing.add(cid)
                    elif (marker := _marker(comment)) in markers:
                        return cid, marker
                if missing:
                    expanded = await _with_properties(cloud, who, binding, missing)
                    for cid, comment in expanded.items():
                        if (marker := _marker(comment)) in markers:
                            return cid, marker
                seen.update(comments)
                if len(seen) == total:
                    return None
    except TimeoutError as exc:
        raise _incomplete() from exc
    raise _incomplete()
