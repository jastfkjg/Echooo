"""Private, read-only Jira progress for the meetings chosen by the host."""
from datetime import date, datetime, timedelta, timezone
from urllib.parse import quote

from sqlalchemy import func, select

from echooo import database as db
from echooo.meeting_findings import digest


def linked_rows(r, meeting, settings, binding, *, include_current=False):
    """Prefer the most recent source meeting, then its latest confirmed link."""
    mid = meeting['id']
    sources = settings['source_meeting_ids']
    if sources is None:
        series = settings['series_id']
        recaps = db.meeting_recaps.c
        sources = [series, *r.c.scalars(select(recaps.meeting_id).where(
            recaps.owner_id == r.owner, recaps.series_id == series))]
    c, m, k = db.jira_changes.c, db.meetings.c, db.meeting_knowledge.c
    prior = m.id.in_([] if settings['skipped'] else sources) & (m.created_at < meeting['created_at'])
    scope = prior
    if include_current:
        scope = scope | (m.id == mid)
    query = (select(c.id, c.revision, c.result, m.id.label('mid'), m.title, m.created_at)
        .select_from(db.jira_changes).join(db.meetings, c.meeting_id == m.id)
        .join(db.meeting_knowledge, k.meeting_id == m.id)
        .where(c.owner_id == r.owner, m.owner_id == r.owner, k.owner_id == r.owner,
               scope, k.project_id == binding['domain_id'], c.status == 'applied',
               c.site_id == binding['site_id'], c.draft['project']['id'].as_string() == binding['project']['id'])
        .order_by(m.created_at.desc(), func.coalesce(c.result['confirmed_at'].as_float(), c.created_at).desc(), c.id.desc()))
    # A host-approved progress comment also connects the discussion to the next meeting.
    # Never promote a private match, a draft or an unverified delivery into a link.
    f = db.jira_followups.c
    comments = (select(f.id, f.revision, f.delivery['snapshot'].label('result'),
            m.id.label('mid'), m.title, m.created_at)
        .select_from(db.jira_followups).join(db.meetings, f.meeting_id == m.id)
        .join(db.meeting_knowledge, k.meeting_id == m.id)
        .where(f.owner_id == r.owner, m.owner_id == r.owner, k.owner_id == r.owner, prior,
               k.project_id == binding['domain_id'], f.state == 'posted', f.site_id == binding['site_id'],
               f.delivery['snapshot']['project'].as_string() == binding['project']['id']))
    results = list(r.c.execute(query).mappings())
    if sources and not settings['skipped']:
        results.extend(r.c.execute(comments).mappings())
        results.sort(key=lambda row: (row['created_at'], row['result'].get('confirmed_at', 0)), reverse=True)
    rows = {}
    for row in results:
        rows.setdefault(row['result']['id'], row)
    return list(rows.values())


def opening_scope(r, meeting, settings, project):
    """Only the opaque scope identifier enters normal meeting refreshes. No Jira I/O here."""
    if (meeting['status'] != 'active' or not project or settings['skipped']
            or settings['source_meeting_ids'] == []
            or (settings['source_meeting_ids'] is None and not settings['previous_id'])):
        return None
    bindings = r.list(db.jira_projects, db.jira_projects.c.domain_id == project)
    if not bindings:
        return None
    binding = bindings[0]
    rows = linked_rows(r, meeting, settings, binding)
    if not rows:
        return None
    key = digest([meeting['id'], binding['id'], [(row['id'], row['revision'], row['title']) for row in rows]])
    return key, binding, rows


def local_day(offset_minutes):
    return (datetime.now(timezone.utc) + timedelta(minutes=offset_minutes)).date()


def due_state(due, category, today):
    if category not in ('new', 'indeterminate') or not due:
        return None
    try:
        deadline = date.fromisoformat(due)
    except (ValueError, TypeError):
        return None
    return 'overdue' if deadline < today else 'today' if deadline == today else None


def progress_text(counts):
    n = counts['total']
    parts = [f"{counts[key]} {label}" for key, label in (
        ('done', 'completed'), ('in_progress', 'in progress'), ('todo', 'to do'),
        ('unknown', 'with an unknown status'), ('unavailable', 'unavailable')) if counts[key]]
    text = f"Jira update for {n} linked ticket{'s' if n != 1 else ''}. " + ', '.join(parts) + '.'
    if counts['overdue']:
        text += f" {counts['overdue']} overdue. Can we discuss the overdue work first?"
    elif counts['today']:
        text += f" {counts['today']} due today. Are we on track?"
    return text


def opening_report(scope, current, today):
    key, binding, rows = scope
    counts = dict(total=len(rows), done=0, in_progress=0, todo=0, unknown=0, unavailable=0, overdue=0, today=0)
    tickets = []
    for row, issue in zip(rows, current, strict=True):
        baseline = row['result']
        source = dict(id=row['mid'], title=row['title'], created_at=row['created_at'])
        if 'error' in issue:
            counts['unavailable'] += 1
            tickets.append(dict(key=baseline['key'], source=source, error=issue['error'],
                url=binding['url'] + '/browse/' + quote(baseline['key'], safe='')))
            continue
        category = issue.get('category')
        state = {'done': 'done', 'indeterminate': 'in_progress', 'new': 'todo'}.get(category, 'unknown')
        due = due_state(issue.get('due'), category, today)
        counts[state] += 1
        if due:
            counts[due] += 1
        # Older update receipts may hold pre-edit values. Never infer a change from them.
        changes = {}
        if baseline.get('snapshot'):
            for field in ('status', 'due', 'person'):
                compare = 'assignee' if field == 'person' else field
                if baseline.get(compare) != issue.get(compare):
                    changes[field] = baseline.get(field)
        tickets.append(dict(key=issue['key'], url=issue['url'], summary=issue['summary'], source=source,
            status=issue['status'], state=state, person=issue['person'], due=issue['due'], due_state=due,
            previous=changes))
    def priority(t):
        if t.get('error'):
            return 4, '', t['key']
        rank = {'overdue': 0, 'today': 1}.get(t['due_state'], 5 if t['state'] == 'done' else 2 if t['previous'] else 3)
        return rank, t['due'] or '9999-12-31', t['key']
    return dict(scope=key, counts=counts, tickets=sorted(tickets, key=priority), day=today.isoformat(),
                speech=progress_text(counts), token=digest([key, today.isoformat(), counts]))
