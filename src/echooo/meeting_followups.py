"""Host-reviewed follow-ups are a separate use of the existing, durable findings."""
import time
from collections import defaultdict
from typing import Literal

from fastapi import Query, Request
from pydantic import Field
from sqlalchemy import case, func, select, tuple_, update
from sqlalchemy.exc import IntegrityError

from echooo import assistant_voice, database as db, opening_recap as briefs
from echooo.contracts import Input
from echooo.jira_progress import confirmed_links, jira_sources, opening_scope
from echooo.meeting_findings import digest, evidence_current
from echooo.meeting_knowledge import lock_meeting, participation_started
from echooo.meeting_retrieval import terms
from echooo.service import Problem, need


class ItemRef(Input):
    id: str
    token: str


class ItemReview(Input):
    action: Literal['edit', 'remove', 'share', 'close', 'reopen']
    items: list[ItemRef] = Field(min_length=1)
    statement: str | None = Field(default=None, min_length=1, max_length=1000)
    owner: str | None = Field(default=None, max_length=200)
    deadline: str | None = Field(default=None, max_length=200)


class JiraReading(Input):
    token: str = Field(min_length=64, max_length=64)
    offset: int = Field(ge=-720, le=840)


class CardAction(Input):
    action: Literal['include', 'skip', 'speak', 'played', 'cancel']
    token: str
    ids: list[str] = Field(default_factory=list, max_length=3)
    delivery: Literal['browser', 'meeting'] = 'browser'
    sections: list[briefs.Section] | None = Field(default=None, max_length=3)
    jira: JiraReading | None = None


class ContinueMeeting(Input):
    previous_id: str
    project_id: str
    knowledge_revision: int = Field(ge=0)
    recap_revision: int = Field(ge=0)


class RecapSources(briefs.RecapChoice):
    source_meeting_ids: list[str]
    knowledge_revision: int = Field(ge=0)
    recap_revision: int = Field(ge=0)


def changed():
    return Problem('These follow-ups changed. Refresh and review them again.', 409)


def settings_for(r, mid):
    rows = r.list(db.meeting_recaps, db.meeting_recaps.c.meeting_id == mid)
    return rows[0] if rows else dict(meeting_id=mid, series_id=mid, previous_id=None,
        selection=None, source_meeting_ids=None, jira_source_meeting_ids=None, brief=None, skipped=False, revision=0)


def save_version(r, table, row, **values):
    if row.get('id'):
        result = r.c.execute(update(table).where(table.c.owner_id == r.owner,
            table.c.id == row['id'], table.c.revision == row['revision']).values(
                **values, revision=row['revision'] + 1))
        if result.rowcount != 1:
            raise changed()
        return {**row, **values, 'revision': row['revision'] + 1}
    return r.add(table, **{**row, **values, 'revision': 1})


def finding_version(finding):
    # Approving a finding without changing its content preserves the sharing decision.
    return digest([finding[k] for k in ('kind', 'statement', 'details', 'evidence')])


def candidates(r, meetings, project_id, *, shared=False, findings=None, sources=None):
    """Only read cited passages. A replacement needs its own sharing decision."""
    if not meetings:
        return []
    records = r.list(db.meeting_followups, db.meeting_followups.c.meeting_id.in_(meetings))
    saved = {row['finding_id']: row for row in records}
    if findings is None:
        findings = r.list(db.meeting_findings, db.meeting_findings.c.meeting_id.in_(meetings))
    replaced = {f['details'].get('supersedes') for f in findings if f['status'] != 'rejected'}
    eligible = [f for f in findings if f['kind'] in {'action_item', 'unresolved_question'}
        and f['status'] != 'rejected' and not f['details'].get('resolved') and f['id'] not in replaced]
    if shared:
        eligible = [f for f in eligible if (row := saved.get(f['id'])) and row['status'] == 'open'
            and row['project_id'] == project_id]
    if sources is None:
        ids = {e['utterance_id'] for f in eligible for e in f['evidence']}
        sources = {u['id']: u for u in r.list(db.utterances, db.utterances.c.id.in_(ids))} if ids else {}
    items = []
    for f in eligible:
        if not f['evidence'] or not evidence_current(f, sources):
            continue
        row = saved.get(f['id'], {})
        if row.get('status') == 'removed':
            continue
        version = finding_version(f)
        current = row.get('edits', {}).get('source_version') == version
        if shared and not current:
            continue
        status = row['status'] if current or row.get('status') == 'closed' else 'draft'
        if status == 'open' and (not project_id or row.get('project_id') != project_id):
            status = 'draft'
        source = meetings[f['meeting_id']]
        item = dict(id=f['id'], meeting_id=source['id'], meeting_title=source['title'],
            source_time=source['created_at'], kind=f['kind'], statement=f['statement'],
            owner=f['details'].get('owner'), deadline=f['details'].get('deadline_text') or f['details'].get('deadline'),
            status=status, token=digest([f['id'], version, row.get('revision', 0), project_id]))
        if current:
            item.update({k: row['edits'][k] for k in ('statement', 'owner', 'deadline') if k in row['edits']})
        # Legacy human edits can contain metadata beyond the cited conversation.
        passages = [sources[e['utterance_id']] for e in f['evidence']]
        for key in ('owner', 'deadline'):
            value = item[key]
            if value and not any(value.casefold() in u['content'].casefold()
                    or key == 'owner' and value == u['speaker'] for u in passages):
                item[key] = None
        if not shared:
            item['evidence'] = [{'quote': e['quote'], 'speaker': e['speaker']} for e in f['evidence']]
        items.append(item)
    return items


def card_token(mid, revision, cfg, items, sections=None):
    version = [mid, revision, cfg['revision'], [i['token'] for i in items]]
    if sections is not None:
        version.append(sections)
    return digest(version)


def project_history(r, project=None, before=None, *, include_unassigned=False, ended_only=True):
    m, k, s, d = db.meetings, db.meeting_knowledge, db.meeting_recaps, db.domains
    query = (select(m.c.id, m.c.title, m.c.created_at, m.c.revision, k.c.project_id, d.c.name.label('project_name'),
            func.coalesce(s.c.series_id, m.c.id).label('series_id'))
        .select_from(m).outerjoin(k, (k.c.meeting_id == m.c.id) & (k.c.owner_id == r.owner))
        .outerjoin(d, (d.c.id == k.c.project_id) & (d.c.owner_id == r.owner))
        .outerjoin(s, (s.c.meeting_id == m.c.id) & (s.c.owner_id == r.owner))
        .where(m.c.owner_id == r.owner))
    if ended_only:
        query = query.where(m.c.status == 'ended')
    if not include_unassigned:
        query = query.where(d.c.id.is_not(None))
    if project:
        query = query.where(k.c.project_id == project)
    if before is not None:
        query = query.where(m.c.created_at < before)
    return query.subquery()


def shared_history_items(r, history, *conditions):
    f = db.meeting_followups.c
    query = select(history).where(*conditions, select(f.id).where(f.owner_id == r.owner,
        f.meeting_id == history.c.id, f.project_id == history.c.project_id, f.status == 'open').exists())
    projects = defaultdict(dict)
    for row in r.c.execute(query).mappings():
        projects[row['project_id']][row['id']] = row
    items = []
    for project, meetings in projects.items():
        for item in candidates(r, meetings, project, shared=True):
            key = (project, meetings[item['meeting_id']]['series_id'])
            items.append((key, item))
    # Original deadlines affect ordering only. Never infer completion from a date.
    items.sort(key=lambda pair: (not pair[1]['deadline'], -pair[1]['source_time'], pair[1]['meeting_id']))
    return items


def list_series(r, project, before, search, offset):
    history = project_history(r, project, before)
    h = history.c
    group = (h.project_id, h.series_id)
    newest_first = (h.created_at.desc(), h.id.desc())
    latest = func.row_number().over(partition_by=group, order_by=newest_first)
    ranked = select(history, latest.label('position'))
    if search:
        # Match any title, even when a later meeting renamed the series.
        matches = h.title.icontains(search, autoescape=True)
        matched_title = func.first_value(case((matches, h.title))).over(
            partition_by=group, order_by=(matches.desc(), *newest_first))
        ranked = ranked.add_columns(matched_title.label('matched_title'))
    rows = ranked.subquery().c
    query = select(rows.id, rows.title, rows.created_at, rows.project_id, rows.project_name,
        rows.series_id).where(rows.position == 1)
    if search:
        query = query.add_columns(rows.matched_title).where(rows.matched_title.is_not(None))
    limit = 12 if search or offset else 3
    page = r.c.execute(query.order_by(rows.created_at.desc(), rows.id.desc()).offset(offset).limit(limit + 1)).mappings().all()
    series = {(row['project_id'], row['series_id']): dict(row, count=0, preview=[]) for row in page[:limit]}
    if series:
        items = shared_history_items(r, history, tuple_(*group).in_(list(series)))
        # Each preview contains the same first three items as its opening recap.
        for key, item in items:
            result = series[key]
            result['count'] += 1
            if len(result['preview']) < 3:
                result['preview'].append(item['statement'])
    return {'series': list(series.values()), 'has_more': len(page) > limit}


def recap_history(r, project, before, captures, series_id=None):
    history = project_history(r, project, before, include_unassigned=True, ended_only=False)
    h = history.c
    u, rec, bot = db.utterances.c, db.recordings.c, db.meeting_bots.c
    last_text = select(func.max(u.created_at)).where(u.owner_id == r.owner, u.meeting_id == h.id,
        func.trim(u.content) != '').scalar_subquery()
    last_audio = select(func.max(rec.created_at)).where(rec.owner_id == r.owner, rec.meeting_id == h.id,
        rec.samples > 0).scalar_subquery()
    recording = h.id.in_(tuple(captures)) | select(bot.id).where(bot.owner_id == r.owner,
        bot.meeting_id == h.id, bot.state == 'joined_recording').exists()
    query = select(history, last_text.label('last_text'), last_audio.label('last_audio'), recording.label('recording'))
    if series_id:
        query = query.where(h.series_id == series_id)
    rows = query.subquery()
    return select(rows).where(rows.c.recording | rows.c.last_text.is_not(None) | rows.c.last_audio.is_not(None)).subquery()


def recap_source_options(r, project, before, captures, series_id=None):
    history = recap_history(r, project, before, captures, series_id)
    h = history.c
    latest_text = func.coalesce(h.last_text, h.created_at)
    latest_audio = func.coalesce(h.last_audio, h.created_at)
    activity = case((latest_text > latest_audio, latest_text), else_=latest_audio)
    query = select(h.id, h.title, h.project_id, h.project_name, h.created_at, h.recording, activity.label('last_activity_at'),
        h.last_text.is_not(None).label('has_transcript')).order_by(activity.desc(), h.id.desc())
    rows = {m['id']: dict(m, count=0, preview=[]) for m in r.c.execute(query).mappings()}
    for rank, (_, item) in enumerate(shared_history_items(r, history)):
        row = rows.get(item['meeting_id'])
        if row is not None:
            row['count'] += 1
            if len(row['preview']) < 3:
                row['preview'].append(dict(statement=item['statement'], rank=rank))
    return list(rows.values())


def jira_source_options(r, project, before, captures, series_id=None, source_ids=None):
    """Private picker. Never load recap material or contact Jira for these choices."""
    bindings = r.list(db.jira_projects, db.jira_projects.c.domain_id == project) if project else []
    if not bindings:
        return None
    history = recap_history(r, project, before, captures, series_id)
    h = history.c
    query = select(h.id, h.title, h.created_at, h.recording).order_by(h.created_at.desc(), h.id.desc())
    if source_ids is not None:
        query = query.where(h.id.in_(source_ids))
    meetings = r.c.execute(query).mappings().all()
    if not meetings:
        return []
    links = confirmed_links(r, bindings[0], db.meetings.c.id.in_([row['id'] for row in meetings]))
    tickets = defaultdict(dict)
    for link in links:
        result = link['result']
        tickets[link['mid']].setdefault(result['id'], result['key'])
    return [dict(row, ticket_keys=list(tickets[row['id']].values())) for row in meetings if row['id'] in tickets]


def source_history(r, project, before, source_ids, captures, series_id=None):
    ids = list(dict.fromkeys(source_ids))
    history = recap_history(r, project, before, captures, series_id)
    if ids:
        rows = r.c.execute(select(history.c.id, history.c.recording).where(history.c.id.in_(ids))).all()
        if len(rows) != len(ids):
            raise Problem('The available meetings changed. Refresh the meeting list.', 409)
        if any(row.recording for row in rows):
            raise Problem('A selected meeting is recording. Select it after recording stops.', 409)
    return history, ids


def preview_content(r, history, ids, *, confirm=False):
    material = briefs.materials(r, history, ids, confirm=confirm)
    items = [i for _, i in shared_history_items(r, history, history.c.id.in_(ids))] if ids else []
    return material, items, briefs.signature(ids, material, items)


def save_sources(r, meeting, project, settings, source_ids, captures, choice=None):
    series = settings['series_id'] if settings.get('previous_id') else None
    allow_external = bool(choice and choice.preview_id and choice.include_other_projects and not series)
    history, ids = source_history(r, None if allow_external else project, meeting['created_at'], source_ids, captures, series)
    jira_ids = settings.get('jira_source_meeting_ids')
    if choice and choice.jira_source_meeting_ids is not None:
        jira_ids = list(dict.fromkeys(choice.jira_source_meeting_ids))
        if jira_ids:
            choices = jira_source_options(r, project, meeting['created_at'], captures, series, jira_ids)
            available = {row['id'] for row in choices or [] if not row['recording']}
            if not available.issuperset(jira_ids):
                raise Problem('Jira sources changed. Review your selected meetings.', 409)
    brief = None
    if choice and choice.preview_id:
        material, _, signature = preview_content(r, history, ids, confirm=True)
        saved = r.get(db.recap_previews, choice.preview_id)
        if (not saved or saved['signature'] != signature or
                saved['created_at'] < time.time() - briefs.PREVIEW_LIFETIME):
            raise Problem('The opening preview changed. Refresh it before saving.', 409)
        brief = {**saved['brief'], 'include_other_projects': allow_external, 'anchors': {m['id']: m['anchor'] for m in material}}
    save_version(r, db.meeting_recaps, settings, source_meeting_ids=ids, jira_source_meeting_ids=jira_ids, selection=None,
        brief=brief, skipped=False)


def opening(r, meeting, cfg, settings):
    mid, project = meeting['id'], cfg.get('project_id')
    sources = settings['source_meeting_ids']
    if meeting['status'] != 'active' or settings['skipped'] or sources == [] or (sources is None and not project):
        return None
    linked = settings['series_id'] != mid
    selection = settings['selection']
    if sources is None and not linked and selection is None and not cfg['goal'].strip():
        return None
    prefix = f'recap:{settings["revision"]}:'
    delivery = None
    if settings['revision']:
        events = r.list(db.meeting_agent_events, db.meeting_agent_events.c.meeting_id == mid,
            db.meeting_agent_events.c.source_key.startswith(prefix))
        delivery = events[-1] if events else None
        if delivery and delivery['status'] == 'spoken' and not settings.get('brief'):
            return None
    brief = settings.get('brief')
    scope = None if brief and brief.get('include_other_projects') and sources is not None else project
    history = project_history(r, scope, meeting['created_at'], include_unassigned=sources is not None, ended_only=sources is None)
    filters = []
    if sources is not None:
        filters.append(history.c.id.in_(sources))
    elif linked:
        filters.append(history.c.series_id == settings['series_id'])
    items = [item for _, item in shared_history_items(r, history, *filters)]
    suggested = sources is None and not linked and selection is None
    if suggested:
        stopwords = {'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'of',
            'on', 'or', 'our', 'that', 'the', 'this', 'to', 'we', 'with'}
        goal = set(terms(cfg['goal'])) - stopwords
        scores = {i['id']: len(goal.intersection(terms(i['statement'] + ' ' + i['meeting_title']))) for i in items}
        items = sorted((i for i in items if scores[i['id']]), key=lambda i: scores[i['id']], reverse=True)
    elif selection is not None:
        items = [i for i in items if i['id'] in selection]
    sections = None
    if brief:
        approved = {i['id']: i['token'] for i in brief['items']}
        items = [i for i in items if approved.get(i['id']) == i['token']]
        current = []
        if brief['summary']:
            if 'anchors' in brief:
                current = briefs.confirmed_sources(r, history, brief['anchors'])
            else:
                current = briefs.materials(r, history, list(brief['stamps']))
                if brief['stamps'] != briefs.source_stamps(current):
                    current = []
            if not current:
                brief = {**brief, 'summary': ''}
        sections = briefs.available_sections(brief, items)
    else:
        items = items[:3]
    if not sections and not items:
        return None
    token = card_token(mid, settings['revision'], cfg, items, sections)
    card = dict(mode='suggested' if suggested else 'ready', items=items, token=token)
    if sections:
        claims = r.list(db.meeting_agent_events, db.meeting_agent_events.c.connection_id == 'opening:' + mid)
        summary_sources = current if brief['summary'] else []
        if brief.get('notice'):
            # During a model outage the opening uses at most two saved overviews.
            summary_sources = [m for m in summary_sources if m['overview']][:2]
        card.update(sections=sections, text=briefs.text_for(sections),
            summary_sources=[{k: m[k] for k in ('id', 'title', 'created_at')} for m in summary_sources],
            delivery={c['source_key']: c['status'] for c in claims},
            voice_sections=[])
    if (delivery and delivery['source_key'].split(':')[-1] == token and delivery['status'] in {'queued', 'thinking', 'speaking'}
            and time.time() - delivery['created_at'] < 180):
        card['mode'] = 'queued'
    return card


def spoken_text(items):
    lines = []
    for item in items:
        line = item['statement'].rstrip()
        lines.append(line if line.endswith(('.', '?', '!', '。', '？', '！')) else line + '.')
        if item['owner'] and item['owner'].casefold() not in line.casefold():
            lines.append(f"Owner: {item['owner']}.")
        if item['deadline'] and item['deadline'].casefold() not in line.casefold():
            lines.append(f"Original deadline: {item['deadline']}.")
    intro = {1: 'Can we get an update on this follow-up?', 2: 'Can we get an update on these two follow-ups?',
        3: 'Can we get an update on these three follow-ups?'}
    return intro[len(items)] + ' ' + ' '.join(lines)


class MeetingFollowups:
    def __init__(self, store, knowledge, findings, bots):
        self.store, self.knowledge, self.findings, self.bots = store, knowledge, findings, bots
        self.jira_progress = None

    def view(self, r, meeting, cfg, findings=None, sources=None):
        mid = meeting['id']
        settings = settings_for(r, mid)
        card = opening(r, meeting, cfg, settings)
        scope = opening_scope(r, meeting, settings, cfg.get('project_id'))
        # Action drafts also exist without a previous meeting or an opening recap.
        projects = db.jira_projects.c
        grant = r.c.execute(select(projects.id, projects.account_id).where(
            projects.owner_id == r.owner, projects.domain_id == cfg['project_id'])).first() if cfg.get('project_id') else None
        if card:
            card['room_audio_ready'] = self.room_speaker(r.owner, mid) is not None
        return dict(previous_id=settings['previous_id'], recap_revision=settings['revision'],
            jira_scope=scope[0] if scope else None,
            jira_review_scope=digest(list(grant)) if grant else None,
            jira_source_meeting_ids=settings.get('jira_source_meeting_ids'),
            source_meeting_ids=settings['source_meeting_ids'],
            voice_sections=[],
            can_edit_opening=meeting['status'] == 'active' and not cfg.get('project_locked'),
            can_continue=meeting['status'] == 'active' and settings['series_id'] == mid and not cfg.get('project_locked'),
            items=candidates(r, {mid: meeting}, cfg.get('project_id'), findings=findings, sources=sources) if meeting['status'] == 'ended' else [],
            opening=card)

    def room_speaker(self, who, mid):
        row = self.bots.row(who, mid)
        if not row or row['id'] not in self.bots.sockets:
            return None
        agent = self.bots.agents.get(row['id'])
        if agent and agent.valid() and agent.prefs['voice_enabled'] and assistant_voice.providers(agent.settings):
            return agent
        return None

    def require_local_recording(self, who, mid):
        self.bots.require_detached(who, mid)
        if mid not in self.bots.captures:
            raise Problem('Start recording to play the recap on this device.', 409)

    async def preview(self, who, data):
        def inputs(r):
            project, before, series = data.project_id, None, None
            if data.meeting_id:
                meeting = need(r.get(db.meetings, data.meeting_id), 'Meeting')
                project = self.knowledge.config(r, meeting['id'])['project_id']
                before = meeting['created_at']
                settings = settings_for(r, meeting['id'])
                series = settings['series_id'] if settings['previous_id'] else None
            if data.include_other_projects and not series:
                project = None
            history, ids = source_history(r, project, before, data.source_meeting_ids, self.bots.captures, series)
            return preview_content(r, history, ids)

        with self.store.scope(who) as r:
            material, items, stamp = inputs(r)
            preview = briefs.cached_preview(r, stamp)
        if not preview or preview['brief'].get('notice'):
            summary, notice = await briefs.summarize(self.knowledge.ai, self.bots.settings.llm_provider == 'mock', material)
            with self.store.scope(who) as r:
                if inputs(r)[2] != stamp:
                    raise Problem('The selected meetings changed. Refresh the preview.', 409)
                preview = r.add(db.recap_previews, signature=stamp, brief=dict(summary=summary, notice=notice,
                    stamps=briefs.source_stamps(material), items=briefs.reviewed_items(items)))
        sections = briefs.available_sections(preview['brief'], items)
        visible_ids = {line.get('item_id') for section in sections for line in section['lines']}
        return dict(preview_id=preview['id'], sections=sections, text=briefs.text_for(sections),
            notice=preview['brief'].get('notice', ''), more_items=[i['statement'] for i in items if i['id'] not in visible_ids])

    def previous_project(self, r, previous_id, project, before=None):
        previous = need(r.get(db.meetings, previous_id), 'Previous meeting')
        inherited = self.knowledge.config(r, previous_id)['project_id']
        if previous['status'] != 'ended' or not inherited or (project and project != inherited):
            raise Problem('Continue an ended meeting in its original project.', 409)
        if before is not None and previous['created_at'] >= before:
            raise Problem('Choose a meeting that took place before this one.', 409)
        return inherited

    def link_series(self, r, settings, previous_id):
        series = settings_for(r, previous_id)['series_id']
        save_version(r, db.meeting_recaps, settings, series_id=series, previous_id=previous_id,
            skipped=False, selection=None, source_meeting_ids=None,
            jira_source_meeting_ids=[] if settings.get('jira_source_meeting_ids') is not None else None)

    def attach(self, who, mid, data):
        with self.store.scope(who) as r:
            meeting = lock_meeting(r, mid)
            cfg = self.knowledge.config(r, mid)
            settings = settings_for(r, mid)
            if settings['series_id'] != mid and not isinstance(data, RecapSources):
                raise Problem('This meeting already belongs to a series.', 409)
            if meeting['status'] != 'active' or participation_started(r, mid):
                raise Problem('Choose previous meetings before recording or participation begins.', 409)
            if cfg['revision'] != data.knowledge_revision or settings['revision'] != data.recap_revision:
                raise Problem('Meeting settings changed. Reopen the meeting list.', 409)
            if isinstance(data, RecapSources):
                save_sources(r, meeting, cfg['project_id'], settings, data.source_meeting_ids, self.bots.captures, data)
                r.log('meeting.recap_sources_changed', meeting_id=mid, count=len(set(data.source_meeting_ids)))
                return
            project = self.previous_project(r, data.previous_id, data.project_id, meeting['created_at'])
            if cfg['project_id'] and project != cfg['project_id']:
                raise Problem('Choose a meeting from the current project.', 409)
            # Advance the knowledge revision so a stale settings form cannot undo the link.
            save_version(r, db.meeting_knowledge, {**cfg, 'meeting_id': mid}, project_id=project)
            self.link_series(r, settings, data.previous_id)
            r.log('meeting.series_linked', meeting_id=mid, previous_id=data.previous_id, project_id=project)

    def review(self, who, mid, data):
        with self.store.scope(who) as r:
            meeting = need(r.get(db.meetings, mid), 'Meeting')
            cfg = self.knowledge.config(r, mid)
            extraction = None
            if data.action in {'share', 'reopen'}:
                extraction = self.findings.view(who, mid)
                progress = extraction['finding_progress']
                if progress['updating_recordings'] or (self.findings.enabled and progress['pending']):
                    raise Problem('Finish processing the transcript before sharing follow-ups. Check the Review tab.', 409)
            view = self.view(r, meeting, cfg, extraction['findings'] if extraction else None)
            if meeting['status'] == 'ended':
                items = view['items']
            elif data.action == 'close' and view['opening'] and view['opening']['mode'] == 'ready':
                items = view['opening']['items']
            else:
                raise changed()
            available = {i['id']: i for i in items}
            for ref in data.items:
                item = available.pop(ref.id, None)
                if not item or item['token'] != ref.token:
                    raise changed()
                allowed = {'share': {'draft'}, 'edit': {'draft', 'open'}, 'remove': {'draft', 'open', 'closed'},
                    'close': {'open'}, 'reopen': {'closed'}}
                if item['status'] not in allowed[data.action] or data.action in {'share', 'reopen'} and not cfg['project_id']:
                    raise changed()
                finding = need(r.get(db.meeting_findings, ref.id), 'Finding')
                records = r.list(db.meeting_followups, db.meeting_followups.c.finding_id == ref.id)
                row = records[0] if records else dict(meeting_id=item['meeting_id'], finding_id=ref.id)
                version = finding_version(finding)
                project = (cfg if item['meeting_id'] == mid else self.knowledge.config(r, item['meeting_id']))['project_id']
                if ref.token != digest([ref.id, version, row.get('revision', 0), project]):
                    raise changed()
                edits = row.get('edits', {})
                if edits.get('source_version') != version:
                    edits = {}
                if data.action == 'edit':
                    if not data.statement or not data.statement.strip() or len(data.items) != 1:
                        raise Problem('Enter the follow-up to save.')
                    edits = {'statement': data.statement.strip()}
                    for key in ('owner', 'deadline'):
                        if key not in data.model_fields_set:
                            edits[key] = item[key]
                            continue
                        value = (getattr(data, key) or '').strip() or None
                        if value and value != item[key]:
                            sources = [e['quote'] for e in item['evidence']]
                            if key == 'owner':
                                sources += [e['speaker'] for e in item['evidence']]
                            if item['kind'] != 'action_item' or not any(value.casefold() in s.casefold() for s in sources):
                                raise Problem('Use the owner or deadline stated in the source.')
                        edits[key] = value
                status = {'edit': 'draft', 'share': 'open', 'remove': 'removed', 'close': 'closed', 'reopen': 'open'}[data.action]
                save_version(r, db.meeting_followups, row, edits={**edits, 'source_version': version}, status=status,
                    finding_revision=finding['revision'], project_id=project)
                r.log('meeting.followup_reviewed', meeting_id=mid, finding_id=ref.id, action=data.action, status=status)

    def card(self, r, mid, token, modes):
        meeting = need(r.get(db.meetings, mid), 'Meeting')
        settings = settings_for(r, mid)
        cfg = self.knowledge.config(r, mid)
        card = opening(r, meeting, cfg, settings)
        if not card or card['token'] != token or card['mode'] not in modes:
            raise changed()
        return meeting, cfg, settings, card

    def guard_speech(self, agent, event):
        with self.store.scope(agent.who) as r:
            parts = event['source_key'].split(':')
            meeting, cfg, settings, _ = self.card(r, agent.mid, parts[-1], {'queued'})
            if len(parts) == 4:
                self.guard_jira(r, meeting, cfg, settings, parts[2])

    @staticmethod
    def guard_jira(r, meeting, cfg, settings, key):
        scope = opening_scope(r, meeting, settings, cfg.get('project_id'))
        if not scope or scope[0] != key:
            raise Problem('Refresh Jira progress before reading it aloud.', 409)

    def claim_opening(self, who, mid):
        """A claim belongs to the meeting, even if a new bot connection replaces the first."""
        with self.store.scope(who) as r:
            meeting = lock_meeting(r, mid)
            settings = settings_for(r, mid)
            if not settings.get('brief'):
                return None
            if r.list(db.meeting_agent_events, db.meeting_agent_events.c.connection_id == 'opening:' + mid,
                    db.meeting_agent_events.c.source_key == 'chat'):
                return None
            card = opening(r, meeting, self.knowledge.config(r, mid), settings)
            if not card or not card.get('sections'):
                return None
            try:
                with r.c.begin_nested():
                    event = r.add(db.meeting_agent_events, meeting_id=mid, connection_id='opening:' + mid,
                        source_key='chat', audience='public', sender=who,
                        request='Opening recap', response='', status='sending', error='')
            except IntegrityError:
                return None
            return event, card

    async def post_opening(self, row):
        who, mid = row['owner_id'], row['meeting_id']
        live = self.bots.row(who, mid)
        if (not live or row['id'] != live['id'] or live['desired_state'] != 'joined' or
                live['state'] not in {'joined_not_recording', 'joined_recording', 'joined_recording_paused',
                                      'joined_recording_permission_denied'} or time.time() >= live['deadline']):
            return
        claim = self.claim_opening(who, mid)
        if not claim:
            return
        event, card = claim
        with self.store.scope(who) as r:
            prefs = r.list(db.meeting_agent_settings, db.meeting_agent_settings.c.connection_id == row['id'])
        status, error = 'skipped', ''
        if not prefs or prefs[0]['chat_enabled']:
            try:
                await self.bots.client.send_chat(live['provider_id'], card['text'], exact=True)
                status = 'submitted'
            except Exception:
                # The provider may have accepted the POST before disconnecting.
                status, error = 'uncertain', 'Chat delivery could not be confirmed.'
        with self.store.scope(who) as r:
            r.change(db.meeting_agent_events, event['id'], status=status, error=error)

    async def act(self, who, mid, data):
        if data.action in {'played', 'cancel'}:
            with self.store.scope(who) as r:
                settings = settings_for(r, mid)
                events = r.list(db.meeting_agent_events, db.meeting_agent_events.c.meeting_id == mid,
                    db.meeting_agent_events.c.connection_id == 'browser-recap',
                    db.meeting_agent_events.c.source_key == f'recap:{settings["revision"]}:{data.token}')
                if not events or events[0]['status'] != 'speaking':
                    raise changed()
                result = r.c.execute(update(db.meeting_agent_events).where(db.meeting_agent_events.c.owner_id == who,
                    db.meeting_agent_events.c.id == events[0]['id'], db.meeting_agent_events.c.status == 'speaking'
                    ).values(status='spoken' if data.action == 'played' else 'interrupted'))
                if result.rowcount != 1:
                    raise changed()
            return {}
        with self.store.scope(who) as r:
            modes = {'include': {'suggested'}, 'speak': {'ready'}, 'skip': {'ready', 'suggested'}}[data.action]
            meeting, cfg, settings, card = self.card(r, mid, data.token, modes)
            if data.action == 'skip':
                save_version(r, db.meeting_recaps, settings, skipped=True)
                return {}
            if data.action == 'include':
                if not data.ids or not set(data.ids) <= {i['id'] for i in card['items']}:
                    raise changed()
                save_version(r, db.meeting_recaps, settings, selection=list(dict.fromkeys(data.ids)))
                return {}
        text = (briefs.text_for(card['sections'], data.sections) if 'sections' in card else spoken_text(card['items']))
        report = None
        if data.jira:
            # Only a separate host selection can add counts to speech. Never add Jira to public chat.
            if not self.jira_progress or 'sections' not in card or data.sections is None:
                raise Problem('Choose the opening sections to read aloud.')
            report = await self.jira_progress(who, mid, data.jira.offset)
            if not report or report['token'] != data.jira.token or report['counts']['unavailable'] == report['counts']['total']:
                raise Problem('Jira progress changed. Refresh it and review the new counts.', 409)
            text = '\n\n'.join(filter(None, [text, report['speech']]))
        if not text:
            raise Problem('Choose at least one available section to read aloud.')
        if data.delivery == 'meeting':
            agent = self.room_speaker(who, mid)
            if not agent:
                raise Problem('Connect the meeting bot and enable voice replies to read the recap aloud.', 409)
        else:
            self.require_local_recording(who, mid)
            provider = assistant_voice.factory(self.store, who, self.bots.settings)
            try:
                audio = await assistant_voice.synthesize(provider, text)
            except Exception as exc:
                raise Problem('Could not generate the recap audio. Check Assistant voice and try again.', 503) from exc
            self.require_local_recording(who, mid)
        # Claim the exact card after slow synthesis. Two tabs cannot both claim it.
        with self.store.scope(who) as r:
            meeting, cfg, settings, card = self.card(r, mid, data.token, {'ready'})
            if report:
                self.guard_jira(r, meeting, cfg, settings, report['scope'])
            settings = save_version(r, db.meeting_recaps, settings)
            token = card_token(mid, settings['revision'], cfg, card['items'], card.get('sections'))
            marker = report['scope'] + ':' if report and data.delivery == 'meeting' else ''
            key = f'recap:{settings["revision"]}:{marker}{token}'
            if data.delivery == 'browser':
                r.add(db.meeting_agent_events, meeting_id=mid, connection_id='browser-recap', source_key=key,
                    audience='voice', sender=who, request='Read opening recap', response=text, status='speaking', error='')
        if data.delivery == 'meeting':
            await agent.accept(key, text, 'voice', who)
            return {'queued': True}
        return {'audio': audio, 'token': token}


def install_routes(app, manager, owner):
    @app.post('/api/meeting-recap-preview')
    async def preview(request: Request, data: briefs.PreviewRequest):
        return await manager.preview(owner(request), data)

    @app.get('/api/meeting-recap-sources')
    async def sources(request: Request, project_id: str | None = None, meeting_id: str | None = None,
                      previous_id: str | None = None, include_other_projects: bool = False,
                      jira_only: bool = False):
        with manager.store.scope(owner(request)) as r:
            before = None
            series_id = None
            if meeting_id:
                before = need(r.get(db.meetings, meeting_id), 'Meeting')['created_at']
                project_id = manager.knowledge.config(r, meeting_id)['project_id']
                current = settings_for(r, meeting_id)
                if current['previous_id']:
                    series_id = current['series_id']
            if previous_id:
                project_id = manager.previous_project(r, previous_id, project_id, before)
                previous = settings_for(r, previous_id)
                series_id = previous['series_id']
            if jira_only:
                if not request.app.state.jira.configured:
                    return None
                rows = jira_source_options(r, project_id, before, manager.bots.captures, series_id)
                if rows is None:
                    return None
                prior = jira_sources(previous) if previous_id else []
                # Continuing a subset must not silently add older meetings the host excluded.
                selection = set(prior) | {previous_id} if prior else None
                return dict(meetings=rows, enabled=prior != [], selected_ids=[
                    row['id'] for row in rows if not row['recording'] and (selection is None or row['id'] in selection)])
            if include_other_projects and not series_id:
                project_id = None
            return recap_source_options(r, project_id, before, manager.bots.captures, series_id)

    @app.put('/api/meetings/{mid}/recap-sources')
    async def set_sources(request: Request, mid: str, data: RecapSources):
        manager.attach(owner(request), mid, data)
        return {'saved': True}

    @app.get('/api/meeting-series')
    async def series(request: Request, q: str = Query(default='', max_length=120),
            project_id: str | None = None, meeting_id: str | None = None, offset: int = Query(default=0, ge=0)):
        with manager.store.scope(owner(request)) as r:
            before = None
            if meeting_id:
                before = need(r.get(db.meetings, meeting_id), 'Meeting')['created_at']
                current = manager.knowledge.config(r, meeting_id)['project_id']
                if current and project_id and current != project_id:
                    raise Problem('Choose a meeting from the current project.', 409)
                project_id = current or project_id
            return list_series(r, project_id, before, q.strip(), offset)

    @app.post('/api/meetings/{mid}/continuation')
    async def continue_series(request: Request, mid: str, data: ContinueMeeting):
        manager.attach(owner(request), mid, data)
        return {'saved': True}

    @app.post('/api/meetings/{mid}/followups')
    async def review(request: Request, mid: str, data: ItemReview):
        manager.review(owner(request), mid, data)
        return {'saved': True}

    @app.post('/api/meetings/{mid}/opening')
    async def opening_action(request: Request, mid: str, data: CardAction):
        return await manager.act(owner(request), mid, data)
