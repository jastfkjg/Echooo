"""Per-owner Jira Cloud OAuth and REST access. Tokens never reach the browser or model."""
import json
import logging
import re
import secrets
import time
from urllib.parse import quote, urlencode, urlsplit

import httpx
from cryptography.fernet import Fernet, InvalidToken
from sqlalchemy import delete, insert, select, text, update

from echooo import database as db
from echooo.service import Problem, need

AUTH = 'https://auth.atlassian.com'
API = 'https://api.atlassian.com'
SCOPES = 'read:jira-work write:jira-work read:jira-user offline_access'
ISSUE_FIELDS = 'project,summary,status,assignee,duedate,updated'
logger = logging.getLogger(__name__)


class JiraNotSent(Problem):
    """The connection failed before Jira could receive the issue write."""


# Some Jira templates store localized system names even for English API requests.
_TYPE_NAMES = {
    '任务': 'Task', '任務': 'Task', '长篇故事': 'Epic', '長篇故事': 'Epic',
    '史诗': 'Epic', '史詩': 'Epic', '故事': 'Story', '缺陷': 'Bug',
    '子任务': 'Subtask', '子任務': 'Subtask', '功能': 'Feature',
}


def english_label(name, fallback):
    return name if name and all(not c.isalpha() or c.isascii() for c in name) else fallback


def issue_type_name(row):
    names = [row.get(key, '') or '' for key in ('name', 'untranslatedName')]
    for name in names:
        if english_label(name, None):
            return name
    for name in names:
        if name in _TYPE_NAMES:
            return _TYPE_NAMES[name]
    return f"Issue type {row['id']}" if row.get('id') else 'Issue type'


def display_binding(binding):
    if binding is None:
        return None
    issue_type = binding['issue_type']
    return {**binding, 'issue_type': {**issue_type, 'name': issue_type_name(issue_type)}}


def one(r, table, *conditions):
    return next(iter(r.list(table, *conditions)), None)


def locked_account(r, expected=None):
    account = r.c.scalar(select(db.jira_accounts.c.id).where(
        db.jira_accounts.c.owner_id == r.owner).with_for_update())
    if expected is not None and account != expected:
        raise Problem('The Jira connection changed. Refresh and try again.', 409)
    return account


def segment(value):
    return quote(str(value), safe='')


def issue_snapshot(data):
    fields = data['fields']
    person = fields.get('assignee') or {}
    status = fields.get('status') or {}
    category = (status.get('statusCategory') or {}).get('key')
    category_name = {'new': 'To Do', 'indeterminate': 'In Progress', 'done': 'Done'}.get(category, 'Status unavailable')
    item = dict(id=data['id'], key=data['key'], project=fields['project']['id'],
                summary=fields['summary'], assignee=person.get('accountId'),
                person=person.get('displayName'), due=fields.get('duedate'),
                status=english_label(status.get('name'), category_name), category=category, updated=fields.get('updated'))
    # Jira may omit fields the reader cannot see. Only an explicit null means cleared.
    unknown = []
    if 'assignee' not in fields or (fields['assignee'] is not None and not item['assignee']):
        unknown.append('assignee')
    if 'duedate' not in fields:
        unknown.append('due')
    if not status.get('name'):
        unknown.append('status')
    if unknown:
        item['unknown_fields'] = unknown
    if status.get('id'):
        item['status_id'] = str(status['id'])
    return item


class JiraCloud:
    def __init__(self, store, settings):
        self.store, self.settings = store, settings
        self.transport = None
        self.origin = settings.public_origin.rstrip('/')
        self.cipher = None
        if settings.jira_token_key:
            try:
                self.cipher = Fernet(settings.jira_token_key)
            except ValueError as exc:
                raise ValueError('JIRA_TOKEN_KEY must be a Fernet key.') from exc

    @property
    def configured(self):
        url = urlsplit(self.origin)
        valid_origin = url.hostname and not (url.username or url.password or url.path or url.query or url.fragment)
        return bool(self.cipher and self.settings.jira_client_id and self.settings.jira_client_secret
                    and valid_origin and (url.scheme == 'https' or
                    url.scheme == 'http' and url.hostname in {'127.0.0.1', 'localhost', '::1'}))

    @property
    def callback(self):
        return self.origin + '/api/jira/callback'

    def start(self, who, session, expected=None, *, expect_disconnected=False):
        if not self.configured:
            raise Problem('Configure Jira credentials, a token encryption key and PUBLIC_ORIGIN on the server.', 503)
        state = secrets.token_urlsafe(32)
        t = db.jira_oauth_states
        with self.store.scope(who) as r:
            # A newer authorization supersedes earlier tabs, including pending callbacks.
            # Before first connection there is no account row for parallel starts to lock.
            if self.store.postgres:
                r.c.execute(text('SELECT pg_advisory_xact_lock(76823919, hashtext(:owner))'), {'owner':who})
            r.c.execute(delete(t).where(t.c.owner_id == who))
            account_id = locked_account(r, expected)
            if expect_disconnected and account_id is not None:
                raise Problem('The Jira connection changed. Refresh and try again.', 409)
            r.add(t, nonce=db.token_hash(session + ':' + state))
        return AUTH + '/authorize?' + urlencode(dict(audience='api.atlassian.com',
            client_id=self.settings.jira_client_id, scope=SCOPES, redirect_uri=self.callback,
            state=state, response_type='code', prompt='consent'))

    async def exchange(self, **values):
        if not self.configured:
            raise Problem('Jira is not configured.', 503)
        return await self.request('POST', AUTH + '/oauth/token', json={
            'client_id': self.settings.jira_client_id, 'client_secret': self.settings.jira_client_secret, **values})

    async def request(self, method, url, **kwargs):
        # GET can be repeated safely. Issue writes and rotating token exchanges cannot.
        attempts = 2 if method == 'GET' else 1
        async with httpx.AsyncClient(transport=self.transport, timeout=15) as client:
            for attempt in range(attempts):
                try:
                    response = await client.request(method, url, **kwargs)
                    break
                except httpx.RequestError as exc:
                    endpoint = urlsplit(url)
                    operation = endpoint.path.partition('/rest/api/3/')[2].split('/')[0] or 'oauth'
                    logger.warning('Jira transport failure: %s %s %s attempt %d (%s)',
                                   method, endpoint.hostname, operation, attempt + 1, type(exc).__name__)
                    if attempt + 1 == attempts:
                        detail = ('Jira timed out. Try again in a moment.' if isinstance(exc, httpx.TimeoutException)
                                  else 'Jira could not be reached. Try again in a moment.')
                        error = JiraNotSent if isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout,
                                                                httpx.PoolTimeout)) else Problem
                        raise error(detail, 502) from exc
        code = response.status_code
        if not response.is_success:
            messages = {401: 'Reconnect your Jira account.', 403: 'Jira denied access. Check project permissions.',
                        404: 'The Jira resource is unavailable.', 429: 'Jira rate limit reached. Try again later.'}
            if code == 400 and url.endswith('/oauth/token'):
                raise Problem('Jira authorization expired. Connect Jira again.', 401)
            if code == 400 and method in {'POST', 'PUT'}:
                try:
                    fields = response.json().get('errors', {})
                    names = ', '.join(str(k)[:50] for k in list(fields)[:6])
                except (ValueError, AttributeError, TypeError):
                    names = ''
                raise Problem('Jira rejected the request. Check project fields' + (': ' + names if names else '') + '.', 400)
            raise Problem(messages.get(code, 'Jira could not complete the request.'), code if 400 <= code < 500 else 502)
        if not response.content:
            return {}
        try:
            return response.json()
        except ValueError as exc:
            raise Problem('Jira returned an unreadable response.', 502) from exc

    def seal(self, data):
        if not data.get('access_token') or not data.get('refresh_token'):
            raise Problem('Jira did not return a renewable grant. Reconnect Jira.', 401)
        payload = {k: data[k] for k in ('access_token', 'refresh_token')}
        return dict(credentials=self.cipher.encrypt(json.dumps(payload).encode()).decode(),
                    expires=time.time() + int(data['expires_in']), lease=0)

    async def authorized_sites(self, token):
        rows = await self.request('GET', API + '/oauth/token/accessible-resources',
                                  headers={'Authorization': 'Bearer ' + token})
        if not isinstance(rows, list):
            raise Problem('Jira returned an unreadable response.', 502)
        sites = []
        for row in rows:
            if (not isinstance(row, dict) or not isinstance(row.get('scopes'), list)
                    or not all(isinstance(row.get(key), str) and row[key] for key in ('id', 'name', 'url'))):
                continue
            try:
                url = urlsplit(row['url'])
            except ValueError:
                continue
            scopes = row['scopes']
            if (url.scheme == 'https' and url.hostname and not url.username and not url.password
                    and 'write:jira-work' in scopes and 'read:jira-work' in scopes):
                sites.append(dict(id=row['id'], name=row['name'], url='https://' + url.netloc))
        if not sites:
            raise Problem('No Jira Cloud site granted issue read and write access.', 403)
        return sites

    async def complete(self, who, session, state, code):
        t = db.jira_oauth_states
        with self.store.scope(who) as r:
            # Reserve the single-use state, while letting a concurrent disconnect cancel it.
            claim = secrets.token_hex(32)
            reserved = r.c.execute(update(t).where(t.c.owner_id == who,
                t.c.nonce == db.token_hash(session + ':' + state), t.c.created_at >= time.time() - 600).values(nonce=claim))
            if reserved.rowcount != 1:
                raise Problem('Authorization expired or belongs to another session. Connect Jira again.', 409)
        token = await self.exchange(grant_type='authorization_code', code=code, redirect_uri=self.callback)
        sealed = self.seal(token)
        sites = await self.authorized_sites(token['access_token'])
        with self.store.scope(who) as r:
            if r.c.execute(delete(t).where(t.c.owner_id == who, t.c.nonce == claim,
                    t.c.created_at >= time.time() - 600)).rowcount != 1:
                raise Problem('The Jira connection was cancelled. Connect again.', 409)
            account_id = locked_account(r)
            bindings = r.list(db.jira_projects)
            granted = {(site['id'], site['url']) for site in sites}
            if any((b['site_id'], b['url']) not in granted for b in bindings):
                raise Problem('Authorize every linked Jira site to reconnect. Your existing bindings are unchanged.', 409)
            # Rotate the grant ID so stale requests and cached choices cannot use a
            # different grant. Recreate the same binding identities atomically.
            if account_id:
                r.remove(db.jira_accounts, account_id)
            fresh = r.add(db.jira_accounts, sites=sites, **sealed)
            if bindings:
                r.c.execute(insert(db.jira_projects), [{**row, 'account_id':fresh['id']} for row in bindings])
            r.log('jira.reconnected' if account_id else 'jira.connected')

    def disconnect(self, r):
        account = one(r, db.jira_accounts)
        if account:
            r.remove(db.jira_accounts, account['id'])
            r.log('jira.disconnected')

    async def token(self, who, account_id):
        if not self.configured:
            raise Problem('Jira is not configured.', 503)
        with self.store.scope(who) as r:
            row = need(r.get(db.jira_accounts, account_id), 'Jira account')
            try:
                data = json.loads(self.cipher.decrypt(row['credentials'].encode()))
            except InvalidToken as exc:
                raise Problem('Jira credentials cannot be decrypted. Reconnect Jira.', 409) from exc
            if row['expires'] > time.time() + 60:
                return data['access_token']
            t = db.jira_accounts
            condition = (t.c.owner_id == who, t.c.id == account_id, t.c.credentials == row['credentials'])
            lease = time.time() + 45
            if r.c.execute(update(t).where(*condition, t.c.lease < time.time()).values(lease=lease)).rowcount != 1:
                raise Problem('Jira authorization is refreshing. Try again shortly.', 409)
        try:
            token = await self.exchange(grant_type='refresh_token', refresh_token=data['refresh_token'])
            sealed = self.seal(token)
            with self.store.scope(who) as r:
                if r.c.execute(update(t).where(*condition, t.c.lease == lease).values(**sealed)).rowcount != 1:
                    raise Problem('The Jira connection changed. Refresh and retry.', 409)
            return token['access_token']
        finally:
            with self.store.scope(who) as r:
                r.c.execute(update(t).where(*condition, t.c.lease == lease).values(lease=0))

    async def api(self, who, binding, method, path, **kwargs):
        try:
            token = await self.token(who, binding['account_id'])
        except Problem as exc:
            # A failed grant refresh cannot have submitted the issue request.
            raise JiraNotSent(exc.message, exc.status) from exc
        url = API + '/ex/jira/' + segment(binding['site_id']) + '/rest/api/3/' + path
        headers = {'Authorization': 'Bearer ' + token, 'Accept-Language': 'en-US',
                   'X-Force-Accept-Language': 'true'}
        return await self.request(method, url, headers=headers, **kwargs)

    async def pages(self, who, binding, path, key):
        rows = []
        while True:
            page = await self.api(who, binding, 'GET', path, params={'startAt': len(rows), 'maxResults': 100})
            batch = page[key]
            rows.extend(batch)
            if not batch or page.get('isLast') or len(rows) >= page.get('total', float('inf')):
                return rows

    async def issue(self, who, binding, key):
        if not re.fullmatch(r'[\w-]{1,120}', str(key)):
            raise Problem('Enter a valid Jira issue key or ID.')
        packet = await self.api(who, binding, 'GET', 'issue/' + segment(key),
                                params={'fields': ISSUE_FIELDS, 'properties': 'echooo.approval'})
        item = issue_snapshot(packet)
        if item['project'] != binding['project']['id']:
            raise Problem('This issue belongs to another Jira project.', 409)
        return item, packet.get('properties', {}).get('echooo.approval')

    async def search(self, who, binding, query):
        # Only bounded, quoted words enter JQL. Site and project are server-selected.
        words = re.findall(r'[^\W_]+', query, re.UNICODE)[:12]
        jql = 'project = ' + str(int(binding['project']['id']))
        if words:
            jql += ' AND (' + ' OR '.join('summary ~ "' + word + '"' for word in words) + ')'
        result = await self.api(who, binding, 'POST', 'search/jql', json={
            'jql': jql + ' ORDER BY updated DESC', 'maxResults': 15, 'fields': ISSUE_FIELDS.split(',')})
        return [issue_snapshot(i) for i in result['issues'] if i['fields']['project']['id'] == binding['project']['id']]
