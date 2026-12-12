"""Host-only questions and evidence-backed Jira progress comments."""
import asyncio
import logging
import time
from typing import Literal

from fastapi import Request
from pydantic import Field
from sqlalchemy import update

from echooo import database as db
from echooo.contracts import Input
from echooo.jira_changes import current_binding, receipt
from echooo.jira_cloud import JiraNotSent, one
from echooo.jira_comment import add_comment, find_comment
from echooo.jira_followup_match import MAX_RECORDS, MAX_TEXT, MAX_TICKETS, match_followups
from echooo.jira_progress import linked_rows
from echooo.meeting_findings import digest, evidence_current, source_hash
from echooo.meeting_followups import settings_for
from echooo.meeting_knowledge import lock_meeting
from echooo.service import Problem, need

logger = logging.getLogger(__name__)
FOLLOWUPS = db.jira_followups
CHECKS = db.jira_followup_checks
PROTECTED = {'sending', 'uncertain', 'posted'}
REVIEWABLE = {'suggested', 'failed'}


class FollowupReview(Input):
    revision: int = Field(ge=1)
    action: Literal['dismiss', 'post', 'check']
    text: str | None = Field(default=None, min_length=1, max_length=2000)


def conflict():
    return Problem('This suggestion changed. Review the latest meeting details.', 409)


def advance(r, row, **values):
    result = r.c.execute(update(FOLLOWUPS).where(FOLLOWUPS.c.owner_id == r.owner,
        FOLLOWUPS.c.id == row['id'], FOLLOWUPS.c.revision == row['revision']).values(
            **values, revision=row['revision'] + 1))
    if result.rowcount != 1:
        raise conflict()
    return {**row, **values, 'revision': row['revision'] + 1}


def public_item(row):
    p, d = row['proposal'], row['delivery']
    ticket = p['ticket']
    item = dict(id=row['id'], revision=row['revision'], state=row['state'], question=p['question'],
        update=d.get('text', p['update']), evidence=p['evidence'], message=d.get('message', ''),
        **{k: ticket[k] for k in ('key', 'summary', 'status', 'url')})
    if d.get('comment_id'):
        item['comment_url'] = ticket['url'] + '?focusedCommentId=' + d['comment_id']
    return item


def contexts(records, ended):
    if not ended:
        yield records[-MAX_RECORDS:]
        return
    # Keep whole turns. A later correction can withdraw a suggestion from a prior window.
    batch, size = [], 0
    for turn in records:
        if batch and (len(batch) >= MAX_RECORDS or size + len(turn['content']) > MAX_TEXT):
            yield batch
            batch, size = [], 0
        batch.append(turn)
        size += len(turn['content'])
    if batch:
        yield batch


def context(r, meeting, records=None):
    mid = meeting['id']
    binding = current_binding(r, mid)
    if not binding:
        return None
    links = linked_rows(r, meeting, settings_for(r, mid), binding, include_current=True)
    if not links:
        return None
    if records is None:
        records = r.list(db.utterances, db.utterances.c.meeting_id == mid)
    if not records:
        return None
    order = {x['id']: x['created_at'] for x in r.list(db.recordings, db.recordings.c.meeting_id == mid)}
    records = sorted(records, key=lambda u: (order.get(u['recording_id'], u['created_at']),
                                             u['start_ms'], u['created_at'], u['id']))
    ended = meeting['status'] == 'ended'
    scope = digest([binding['id'], ended, [(link['id'], link['revision']) for link in links]])
    stamp = digest([scope, [source_hash(u) for u in records]])
    return dict(binding=binding, records=records, links=[link['result'] for link in links],
                scope=scope, stamp=stamp, ended=ended, kind='comment' if ended else 'question')


def check_record(r, mid):
    return one(r, CHECKS, CHECKS.c.meeting_id == mid)


def save_check(r, mid, stamp, error):
    check = check_record(r, mid)
    if check:
        r.change(CHECKS, check['id'], stamp=stamp, error=error)
    else:
        r.add(CHECKS, meeting_id=mid, stamp=stamp, error=error)


def scoped_rows(r, mid, ctx):
    return r.list(FOLLOWUPS, FOLLOWUPS.c.meeting_id == mid, FOLLOWUPS.c.kind == ctx['kind'],
                  FOLLOWUPS.c.site_id == ctx['binding']['site_id'])


def current_proposal(row, ctx, sources):
    p = row['proposal']
    return (row['binding'] == ctx['binding']['id'] and p['scope'] == ctx['scope']
            and (not ctx['ended'] or ctx['stamp'] == p['stamp']) and evidence_current(p, sources))


class JiraFollowups:
    def __init__(self, changes, feed, enabled):
        self.changes, self.store, self.ai = changes, changes.store, changes.ai
        self.enabled, self.feed = enabled, feed
        self.tasks, self.wake, self.next_live = {}, {}, {}
        self.delay, self.interval = 6, 30
        self.closed = False
        original = feed.on_utterance

        def on_turn(who, mid, row):
            if original:
                original(who, mid, row)
            self.notify(who, mid)
        feed.on_utterance = on_turn

    def emit(self, who, mid):
        self.feed.publish(who, mid, {'type': 'jira_followups'})

    def retire_closed(self, who, mid, report):
        """A refresh can close an open question even if nobody has spoken again."""
        done = {t['key'] for t in report['tickets'] if t.get('state') == 'done'} if report else set()
        if not done or not self.enabled:
            return
        changed = False
        with self.store.scope(who) as r:
            binding = current_binding(r, mid)
            if not binding:
                return
            for row in r.list(FOLLOWUPS, FOLLOWUPS.c.meeting_id == mid, FOLLOWUPS.c.kind == 'question',
                              FOLLOWUPS.c.binding == binding['id'], FOLLOWUPS.c.state == 'suggested'):
                if row['proposal']['ticket']['key'] in done:
                    changed |= bool(r.c.execute(update(FOLLOWUPS).where(FOLLOWUPS.c.owner_id == who,
                        FOLLOWUPS.c.id == row['id'], FOLLOWUPS.c.revision == row['revision']
                    ).values(state='stale', revision=row['revision']+1)).rowcount)
        if changed:
            self.emit(who, mid)

    def notify(self, who, mid, *, immediate=False):
        if not self.enabled or self.closed:
            return
        key = who, mid
        if key not in self.tasks:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                return
            self.wake[key] = asyncio.Event()
            self.tasks[key] = loop.create_task(self.run(who, mid))
        if immediate:
            self.wake[key].set()

    def view(self, r, meeting, records):
        who, mid = r.owner, meeting['id']
        result = dict(phase='idle' if self.enabled else 'disabled', error='', items=[])
        if not records or (not self.enabled and not one(r, FOLLOWUPS, FOLLOWUPS.c.meeting_id == mid)):
            return result
        ctx = context(r, meeting, records)
        if not ctx:
            # Receipts survive removal of a source link. They never authorize another post.
            if meeting['status'] == 'ended' and (binding := current_binding(r, mid)):
                for row in r.list(FOLLOWUPS, FOLLOWUPS.c.meeting_id == mid, FOLLOWUPS.c.state.in_(PROTECTED),
                                  FOLLOWUPS.c.site_id == binding['site_id']):
                    if row['proposal']['ticket']['project'] == binding['project']['id']:
                        result['items'].append({**public_item(row), 'evidence':[]})
                if result['items']:
                    result['phase'] = 'idle'
            return result
        check = check_record(r, mid)
        fresh = check and check['stamp'] == ctx['stamp']
        verifying = ctx['ended'] and self.verifying(r, mid)
        if verifying:
            result['phase'] = 'checking'
        elif self.enabled and not fresh and (who, mid) not in self.tasks:
            # Catch up after restart, a new link or a change of selected source meetings.
            self.notify(who, mid, immediate=ctx['ended'])
        if (who, mid) in self.tasks:
            result['phase'] = 'checking'
        elif not verifying and fresh and check['error']:
            result.update(phase='error', error=check['error'])
        sources = {u['id']: u for u in records}
        for row in scoped_rows(r, mid, ctx):
            if row['state'] in PROTECTED:
                if row['proposal']['ticket']['project'] != ctx['binding']['project']['id']:
                    continue
                item = public_item(row)
                if not evidence_current(row['proposal'], sources):
                    item['evidence'] = []
            elif (self.enabled and not verifying and row['state'] in REVIEWABLE
                    and current_proposal(row, ctx, sources)):
                item = public_item(row)
            else:
                continue
            result['items'].append(item)
        if result['items'] and result['phase'] == 'disabled':
            result['phase'] = 'idle'
        result['items'].sort(key=lambda item: (item['state']=='posted',
            -max((sources[e['utterance_id']]['created_at'] for e in item['evidence']), default=0)))
        return result

    async def run(self, who, mid):
        key = who, mid
        wake = self.wake[key]
        delay = max(self.delay, self.next_live.get(key, 0) - time.monotonic())
        relevant = False
        try:
            while True:
                if delay and not wake.is_set():
                    try:
                        await asyncio.wait_for(wake.wait(), delay)
                    except TimeoutError:
                        pass
                wake.clear()
                with self.store.scope(who) as r:
                    meeting = r.get(db.meetings, mid)
                    ctx = context(r, meeting) if meeting else None
                    if not ctx:
                        return
                    if ctx['ended'] and self.verifying(r, mid):
                        return
                    check = check_record(r, mid)
                    if check and check['stamp'] == ctx['stamp']:
                        return
                relevant = True
                started = time.monotonic()
                if not ctx['ended']:
                    self.next_live[key] = started + self.interval
                else:
                    self.next_live.pop(key, None)
                try:
                    await self.analyze(who, mid, ctx)
                except Exception as exc:
                    logger.warning('Jira follow-up check failed meeting=%s type=%s', mid, type(exc).__name__)
                    with self.store.scope(who) as r:
                        if r.get(db.meetings, mid):
                            save_check(r, mid, ctx['stamp'], 'Could not check Jira follow-ups. Try again.')
                    return
                with self.store.scope(who) as r:
                    meeting = r.get(db.meetings, mid)
                    latest = context(r, meeting) if meeting else None
                if not latest or latest['stamp'] == ctx['stamp']:
                    return
                delay = 0 if latest['ended'] else max(self.delay, self.interval - (time.monotonic()-started))
        finally:
            self.tasks.pop(key, None)
            self.wake.pop(key, None)
            if relevant and not self.closed:
                self.emit(who, mid)

    @staticmethod
    def verifying(r, mid):
        return any(x['state'].get('phase')=='verifying' for x in r.list(
            db.recording_transcriptions, db.recording_transcriptions.c.meeting_id == mid))

    @staticmethod
    def purge(r, mid, ids):
        for row in r.list(FOLLOWUPS, FOLLOWUPS.c.meeting_id == mid):
            if any(e['utterance_id'] in ids for e in row['proposal']['evidence']):
                r.remove(FOLLOWUPS, row['id'])

    async def analyze(self, who, mid, ctx):
        with self.store.scope(who) as r:
            excluded = {row['issue_id'] for row in scoped_rows(r, mid, ctx)
                        if row['state'] in PROTECTED | {'dismissed'}}
        links = [link for link in ctx['links'] if link['id'] not in excluded]
        current = await self.changes.progress(who, ctx['binding'], links[:MAX_TICKETS])
        tickets = {t['key']: t for t in current if t.get('category') in {'new','indeterminate'}}
        error = ''
        if any(t.get('error') for t in current):
            error = 'Some linked tickets could not be checked.'
        matches = []
        if tickets:
            for batch in contexts(ctx['records'], ctx['ended']):
                async with asyncio.timeout(50):
                    matches = await match_followups(self.ai, list(tickets.values()), batch,
                                                    ended=ctx['ended'], prior=matches)
        proposals = {}
        field = 'update' if ctx['ended'] else 'question'
        for match in matches:
            ticket = tickets[match['key']]
            if match[field] and match['evidence']:
                proposals[ticket['id']] = dict(ticket=ticket, evidence=match['evidence'], scope=ctx['scope'],
                    stamp=ctx['stamp'], question=None if ctx['ended'] else match['question'],
                    update=match['update'] if ctx['ended'] else None)
        with self.store.scope(who) as r:
            latest = context(r, lock_meeting(r, mid))
            if not latest or latest['scope'] != ctx['scope']:
                return
            if ctx['stamp'] != latest['stamp']:
                # Let live speech continue during inference, but never trust a changed prefix.
                if ctx['ended'] or latest['records'][:len(ctx['records'])] != ctx['records']:
                    return
            binding = ctx['binding']
            for row in scoped_rows(r, mid, ctx):
                p = proposals.pop(row['issue_id'], None)
                if row['state'] in PROTECTED | {'dismissed'}:
                    continue
                if not p:
                    if row['state'] in REVIEWABLE:
                        advance(r, row, state='stale')
                elif (not ctx['ended'] and row['state']=='suggested'
                      and p == {**row['proposal'], 'stamp':ctx['stamp']}):
                    continue
                elif p != row['proposal']:
                    advance(r, row, binding=binding['id'], proposal=p, state='suggested', delivery={})
            for issue_id, p in proposals.items():
                r.add(FOLLOWUPS, meeting_id=mid, binding=binding['id'], site_id=binding['site_id'],
                    issue_id=issue_id, kind=ctx['kind'], proposal=p, state='suggested', revision=1, delivery={})
            save_check(r, mid, ctx['stamp'], error)

    async def close(self):
        self.closed = True
        jobs = list(self.tasks.values())
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)

    def retry(self, who, mid):
        if not self.enabled:
            raise Problem('Configure a live model to check Jira follow-ups.', 409)
        with self.store.scope(who) as r:
            meeting = lock_meeting(r, mid)
            if not context(r, meeting):
                raise conflict()
            check = check_record(r, mid)
            if check:
                r.remove(CHECKS, check['id'])
        self.notify(who, mid, immediate=True)

    def validate(self, r, mid, fid, data):
        meeting = lock_meeting(r, mid)
        row = need(r.get(FOLLOWUPS, fid), 'Jira follow-up')
        binding = need(current_binding(r, mid), 'Jira project binding')
        if (row['meeting_id'] != mid or row['revision'] != data.revision
                or row['site_id'] != binding['site_id']
                or row['proposal']['ticket']['project'] != binding['project']['id']):
            raise conflict()
        if data.action == 'check':
            if row['state'] not in {'sending','uncertain'}:
                raise conflict()
            if row['state']=='sending' and time.time()-row['delivery']['started_at'] < 120:
                raise Problem('Still posting. Check delivery again in a moment.', 425)
        else:
            ctx = context(r, meeting)
            if (row['state'] not in REVIEWABLE or not ctx or row['kind'] != ctx['kind']
                    or not current_proposal(row, ctx, {u['id']:u for u in ctx['records']})):
                raise conflict()
            if data.action == 'post':
                if not ctx['ended'] or not row['proposal']['update'] or self.verifying(r, mid):
                    raise conflict()
                if not data.text or not data.text.strip():
                    raise Problem('Enter a comment.')
        return row, binding

    async def review(self, who, mid, fid, data):
        with self.store.scope(who) as r:
            row, binding = self.validate(r, mid, fid, data)
            if data.action=='dismiss':
                row = advance(r, row, state='dismissed')
                r.log('jira.followup_dismissed', meeting_id=mid, followup_id=fid, revision=data.revision)
                return public_item(row)
        ticket = row['proposal']['ticket']
        try:
            current, _ = await self.changes.cloud.issue(who, binding, row['issue_id'])
        except Problem as exc:
            if data.action != 'post':
                raise
            # The read failed before a comment was sent. Keep the host's edit retryable.
            with self.store.scope(who) as r:
                row, _ = self.validate(r, mid, fid, data)
                return public_item(advance(r, row, state='failed', delivery={
                    'text':data.text, 'message':exc.message}))
        if current['id'] != row['issue_id']:
            raise conflict()
        if data.action=='check':
            comment = await find_comment(self.changes.cloud, who, binding, row['issue_id'], row['delivery']['marker'])
            if not comment:
                return self.delivery(who, row, 'uncertain',
                    message='No matching comment receipt yet. Check the ticket before checking again.')
            return self.posted(who, row, binding, current, comment)
        # A ticket may have closed, moved or changed while the host was editing.
        if current['category'] not in {'new','indeterminate'} or receipt(binding, current) != ticket:
            with self.store.scope(who) as r:
                row, _ = self.validate(r, mid, fid, data)
                advance(r, row, state='stale')
            self.retry(who, mid)
            raise Problem('The Jira ticket changed. Review the refreshed suggestions.', 409)
        with self.store.scope(who) as r:
            row, binding = self.validate(r, mid, fid, data)
            marker = {'id':fid, 'revision':row['revision']}
            row = advance(r, row, state='sending', delivery=dict(text=data.text, marker=marker, started_at=time.time()))
            r.log('jira.comment_approved', meeting_id=mid, followup_id=fid, issue_id=row['issue_id'],
                  revision=data.revision, edited=data.text!=row['proposal']['update'])
        try:
            comment = await add_comment(self.changes.cloud, who, binding, row['issue_id'], data.text, marker)
        except Problem as exc:
            if isinstance(exc, JiraNotSent) or exc.status in {400,401,403,404,409,413,422,429}:
                return self.delivery(who, row, 'failed', message=exc.message)
            return self.delivery(who, row, 'uncertain', message='Delivery unconfirmed. Check for a Jira receipt.')
        return self.posted(who, row, binding, current, comment)

    def posted(self, who, row, binding, issue, comment):
        snapshot = receipt(binding, {**issue, 'snapshot':True, 'confirmed_at':time.time()})
        return self.delivery(who, row, 'posted', message='', comment_id=comment, snapshot=snapshot)

    def delivery(self, who, row, state, **values):
        with self.store.scope(who) as r:
            row = advance(r, row, state=state, delivery={**row['delivery'], **values})
            r.log('jira.comment_delivery', meeting_id=row['meeting_id'], followup_id=row['id'],
                  state=state, revision=row['revision'], comment_id=values.get('comment_id'))
        return public_item(row)


def install_followups(app, changes, owner):
    feed = app.state.meeting_transcriptions.feed
    manager = app.state.jira_followups = JiraFollowups(changes, feed, changes.ai.settings.llm_provider != 'mock')
    base = '/api/meetings/{mid}/jira/followups'

    @app.post(base+'/check')
    async def check(request: Request, mid: str):
        manager.retry(owner(request), mid)
        return {'queued':True}

    @app.post(base+'/{fid}')
    async def review(request: Request, mid: str, fid: str, data: FollowupReview):
        who = owner(request)
        result = await manager.review(who, mid, fid, data)
        manager.emit(who, mid)
        return result
