import {escapeJira as esc, jiraOptions} from './jira-connections.js';

const dateFormat = new Intl.DateTimeFormat('en-US', {month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
export function dateLabel(value) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value+'T00:00:00Z');
  return date && Number.isFinite(date.getTime()) ? dateFormat.format(date) : value;
}

export function ticketLink(ticket, compact=false) {
  return `<a data-ticket class="${compact?'ar-key':'btn jira-open'}" href="${esc(ticket.url)}"
    target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(ticket.key)} in Jira (new tab)">${esc(ticket.key)} <span aria-hidden="true">↗</span></a>`;
}

export function ticketFacts(ticket) {
  if (!ticket.snapshot) return [['Jira','Open ticket for details']];
  const unavailable=field=>ticket.unknown_fields?.includes(field);
  return [['Jira assignee',unavailable('assignee')?'Unavailable':ticket.person || (ticket.assignee?'Assigned':'Unassigned')],
    ['Jira due date',unavailable('due')?'Unavailable':dateLabel(ticket.due) || 'No due date']];
}

export function operation(d) {
  if (!d.before) return d.target;
  return Object.keys(d.fields).length ? 'update' : 'link';
}

export function button(name,label,style='',attrs='') {
  return `<button type="button" data-ar="${name}" class="btn ${style}" ${attrs}>${esc(label)}</button>`;
}

export function evidence(item) {
  return `<details class="ar-source"><summary>Meeting excerpt</summary>${item.evidence.map(e=>
    `<figure><blockquote>${esc(e.quote)}</blockquote><figcaption>${esc(e.speaker)}</figcaption></figure>`).join('')}</details>`;
}

function issueLink(d,t) {
  return ticketLink({...t,url:d.site+'/browse/'+encodeURIComponent(t.key)},true);
}

function candidates(d) {
  const rows=d.matches.filter(t=>t.id!==d.before?.id);
  const entries=rows.map(t=>`<li><div class="ar-line">
      ${issueLink(d,t)}<span>${esc(t.status)}</span></div>
      <p>${esc(t.summary)}</p><div class="ar-line"><small>${esc(t.person||'Unassigned')} · ${esc(dateLabel(t.due)||'No due date')}</small>
      ${button('select','Select ticket','','data-id="'+esc(t.id)+'"')}</div></li>`);
  const list=entries.length?`<ul class="ar-matches">${entries.join('')}</ul>`:'';
  const direct=`<form class="ar-inline" data-key>
    <input name="key" required maxlength="100" aria-label="Jira ticket key" placeholder="Ticket key, e.g. ${esc(d.project.key)}-123">
    <button class="btn">Find ticket</button></form>`;
  if(d.target==='choose')return `<h4>Possible matches</h4>${list}${direct}`;
  const label=d.before?'Choose another ticket':rows.length?`Review possible matches (${rows.length})`:'Link an existing ticket';
  return `<details class="ar-source"><summary>${label}</summary>${list}${direct}</details>`;
}

function diff(label,value,previous) {
  const from=previous && value!==previous?`<del>${esc(previous)}</del> <wbr>→ `:'';
  return `<div><dt>${label}</dt><dd>${from}${esc(value)}</dd></div>`;
}

export function draftContent(item,d) {
  const t=d.before, op=operation(d);
  const name=d.person||(t?'Unassigned':'Project default'), due=dateLabel(d.due)||'No due date';
  const hints=[];
  const edits=d.edited_fields||[];
  if(d.owner_hint && d.owner_hint.toLowerCase()!==(d.person||'').toLowerCase() &&
      (!d.assignee || !edits.includes('assignee')))
    hints.push(`Check the Jira assignee for “${d.owner_hint}”.`);
  const deadline=item.details.deadline || d.deadline_hint;
  if(deadline && deadline!==d.due && (!d.due || !edits.includes('due')))
    hints.push(`Confirm a date for “${deadline}”.`);
  const warnings=[...d.missing,...d.unsupported];
  const destination=`<div class="ar-destination">${esc(d.project.name)} (${esc(d.project.key)}) · ${esc(new URL(d.site).hostname)}</div>`;
  let summary='';
  if(op==='create')summary=`<h3 class="ar-summary">${esc(d.summary)}</h3>`;
  else if(t && (t.summary!==d.summary || d.summary!==item.statement)){
    const before=t.summary!==d.summary?`<del>${esc(t.summary)}</del> → `:'';
    summary=`<p>${before}${esc(d.summary)}</p>`;
  }
  const preview=`<section class="ar-preview">
      <div class="ar-line"><h4>${t?issueLink(d,t)+' · '+esc(t.status):esc(d.issue_type)}</h4>
        ${button('edit','Edit fields','subtle')}</div>
      ${summary}
      <dl class="ar-facts">${diff('Jira assignee',name,t && (t.person||'Unassigned'))}${diff('Due date',due,t && (dateLabel(t.due)||'No due date'))}</dl>
      ${hints.length?`<p class="ar-hint">${esc(hints.join(' '))}</p>`:''}
      ${warnings.length?`<p role="alert" class="meeting-warning">Check Jira fields · ${esc(warnings.join(', '))}</p>`:''}
      ${op==='link'?'<p class="ar-message">Linking leaves Jira fields unchanged.</p>':''}
    </section>`;
  if(op==='create')return `<div class="ar-create">${destination}${preview}${candidates(d)}</div>`;
  return `<h3>${esc(item.statement)}</h3>${destination}
    ${op==='choose'?'':preview}
    ${candidates(d)}
    ${t?button('new','Create a separate ticket','subtle ar-new'):''}
    ${evidence(item)}`;
}

export function editContent(d) {
  const users=[...d.users];
  if(d.assignee&&!users.some(u=>u.id===d.assignee))users.push({id:d.assignee,name:d.person});
  const defaults={id:'',name:d.before?'Unassigned':'Project default'};
  return `<form id="ar-edit">
    <div class="form-field"><label for="ar-title">Ticket summary</label>
      <textarea id="ar-title" name="summary" rows="3" required maxlength="255">${esc(d.summary)}</textarea></div>
    <div class="form-field"><label for="ar-person">Jira assignee</label>
      <select id="ar-person" name="assignee">${jiraOptions([defaults,...users],d.assignee)}</select>
      <div class="ar-inline"><input name="lookup" type="search" maxlength="160" aria-label="Find assignee" placeholder="Search by name">
        ${button('search','Search')}</div><small role="status" data-search></small>
      ${d.owner_hint?`<small>Meeting owner · ${esc(d.owner_hint)}</small>`:''}</div>
    <div class="form-field"><label for="ar-due">Due date</label>
      <input id="ar-due" name="due" type="date" value="${esc(d.due)}">
      ${d.deadline_hint?`<small>Meeting deadline · ${esc(d.deadline_hint)}</small>`:''}</div>
  </form>`;
}
