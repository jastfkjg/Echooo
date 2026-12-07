import {escapeJira as esc, jiraOptions} from './jira-connections.js';

function jiraReceipt(row) {
  return row.draft.target==='create' ? 'Jira ticket created' :
    Object.keys(row.draft.fields || {}).length ? 'Jira ticket updated' : 'Jira ticket linked';
}

function openTicket(ticket) {
  return `<a class="btn jira-open" href="${esc(ticket.url)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(ticket.key)} in Jira">Open in Jira <span aria-hidden="true">↗</span></a>`;
}

function checkMark() {
  return '<span class="jira-check" aria-hidden="true">✓</span>';
}

const ticketDateFormat = new Intl.DateTimeFormat('en-US', {month:'short', day:'numeric', year:'numeric', timeZone:'UTC'});

function ticketDueDate(value) {
  if (!value) return '<span class="ticket-empty">—</span>';
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return esc(value);
  return `<time datetime="${esc(value)}">${ticketDateFormat.format(date)}</time>`;
}

function summaryTicket(ticket) {
  return `<tr class="jira-ticket-row">
    <th scope="row" class="ticket-name">
      <div class="ticket-identity"><span class="jira-key">${esc(ticket.key)}</span>
        ${ticket.outcome ? `<span class="ticket-receipt">${checkMark()}${esc(ticket.outcome)}</span>` : ''}</div>
      ${ticket.summary ? `<span class="ticket-title">${esc(ticket.summary)}</span>` : ''}
      ${ticket.error ? `<p class="meeting-warning">${esc(ticket.error)}</p>` : ''}
    </th>
    <td class="ticket-state"><span class="ticket-mobile-label">Jira status</span>
      ${ticket.status ? `<span class="ticket-status-value">${esc(ticket.status)}</span>` : '<span class="ticket-empty">—</span>'}</td>
    <td class="ticket-date"><span class="ticket-mobile-label">Due date</span>${ticketDueDate(ticket.due)}</td>
    <td class="ticket-link">${ticket.url ? openTicket(ticket) : ''}</td>
  </tr>`;
}

export function mountMeetingJira({root, progress, api, base, openDialog, field, getMeeting, showSource, getRecording, openReview, onBindingChange}) {
  const path=base+'/jira', attempted=new Set();
  let state=null, panel='transcript', busyId='', busyText='', error='';
  let tickets=[], statusError='', refreshing=false, generation=0, progressVersion=0;
  const eligible=f=>f.kind==='action_item' && ['approved','edited'].includes(f.status) && f.evidence_current && !f.superseded && !f.replacement_pending;
  const find=id=>getMeeting().findings?.find(f=>f.id===id);
  const rowFor=id=>state?.changes.find(row=>row.finding_id===id);
  const candidates=()=> (getMeeting().findings||[]).filter(f=>eligible(f)||rowFor(f.id));
  const endpoint=(id,action)=>`${path}/${encodeURIComponent(id)}/${action}`;
  const button=(action,label,style='btn')=>`<button type="button" class="${style}" data-jira="${action}" ${busyId?'disabled':''}>${esc(label)}</button>`;

  function save(row) {
    if(state) state.changes=state.changes.filter(c=>c.finding_id!==row.finding_id).concat(row);
  }
  async function prepare(id,options={}) {
    const version=generation;
    const row=await api(endpoint(id,'prepare'),'POST',{revision:rowFor(id)?.revision||0,...options});
    if(version===generation) save(row);
  }
  function entry(f,row) {
    const d=row?.draft;
    const attrs=`class="jira-item" data-fid="${esc(f.id)}" tabindex="-1"`;
    if(row?.status==='applied') {
      return `<article ${attrs}><div class="jira-receipt">
        <div class="jira-outcome">${checkMark()}<h3 role="status">${jiraReceipt(row)}</h3></div>
        <div class="jira-issue-line"><span class="jira-key">${esc(row.result.key)}</span><p>${esc(d.summary)}</p></div>
        <div class="jira-buttons">${openTicket(row.result)}${f.evidence?.length?button('source','View transcript','meeting-text-button'):''}</div>
      </div></article>`;
    }
    const evidence=f.evidence?.[0];
    const active=busyId===f.id;
    let heading='Approved action item', fields='', actions='', note='', options='';
    if(row?.status==='uncertain'||row?.status==='sending') {
      heading='Jira delivery unconfirmed';
      note='Check Jira for this ticket, then verify its key here.';
      actions=button('verify','Verify Jira ticket','btn primary');
    } else if(row?.status==='draft' && eligible(f) && state.binding) {
      const before=d.before, changes=Object.keys(d.fields).length>0;
      const valid=d.source_revision===f.revision && row.binding===state.binding.id;
      heading=d.target==='choose'?'Choose a Jira ticket':before?(changes?'Review Jira update':'Review ticket link'):'Review Jira draft';
      const val=(old,next)=>before&&old!==next?`${esc(old||'None')} → <strong>${esc(next||'None')}</strong>`:esc(next||'None');
      const project=d.project.name?`${d.project.name} (${d.project.key})`:d.project.key;
      fields=`<dl class="jira-fields"><div><dt>Destination</dt><dd>${esc(project)} · ${esc(before?before.key:d.issue_type)}<small class="jira-site">${esc(d.site)}</small></dd></div>
        <div><dt>Assignee</dt><dd>${val(before?.person,d.person||(before?'Unassigned':'Project default'))}</dd></div>
        <div><dt>Due date</dt><dd>${val(before?.due,d.due)}</dd></div></dl>`;
      if(before && before.summary!==d.summary) fields+=`<p class="jira-note">Previous title: ${esc(before.summary)}</p>`;
      if(d.owner_hint && d.owner_hint.toLowerCase()!==(d.person||'').toLowerCase()) fields+=`<p class="jira-note">Meeting owner: ${esc(d.owner_hint)}. Choose a Jira assignee in Edit fields.</p>`;
      if(d.deadline_hint && !d.due) fields+=`<p class="jira-note">Meeting deadline: ${esc(d.deadline_hint)}. Confirm the date in Edit fields.</p>`;
      if(!valid) note='The source or project changed. Refresh the draft.';
      else if(d.missing.length || d.unsupported.length) note=`Check Jira fields: ${[...d.missing,...d.unsupported].join(', ')}.`;
      if(!valid) actions=button('prepare','Refresh draft','btn primary');
      else if(d.target==='choose') actions=button('target','Choose target','btn primary');
      else if(!note) actions=button('approve',before?(changes?'Update ticket in Jira':'Link Jira ticket'):'Create ticket in Jira','btn primary');
      actions+=button('edit','Edit fields');
      options=`<details class="jira-more"><summary>More options</summary><div class="jira-buttons">
        ${d.target!=='choose'?button('target','Choose target'):''}${valid?button('prepare','Refresh draft'):''}${button('skip','Skip Jira change')}</div></details>`;
    } else {
      if(row?.status==='failed') heading='Jira write failed';
      if(row?.status==='skipped') heading='Jira change skipped';
      if(state.binding && eligible(f)) actions=button('prepare',row?'Prepare again':'Prepare Jira draft','btn primary');
    }
    const context=evidence?`<details class="jira-evidence"><summary>Meeting evidence</summary><blockquote>${esc(evidence.quote)}
      <small>${esc(evidence.speaker)}</small></blockquote>${button('source','View transcript','meeting-text-button')}
      ${d?.reason?`<p>${esc(d.reason)}</p>`:''}</details>`:'';
    return `<article ${attrs}><div class="jira-draft"><div class="jira-draft-head"><h3>${esc(heading)}</h3>
      ${row?.status==='draft'?'<span class="jira-pending">Awaiting approval</span>':''}</div>
      <p class="jira-title">${esc(d?.summary||f.statement)}</p>${fields}
      ${note||row?.result?.message?`<p role="alert" class="meeting-warning">${esc(note||row.result.message)}</p>`:''}
      ${context}${active?`<p role="status" class="jira-note">${esc(busyText)}</p>`:`<div class="jira-buttons">${actions}${options}</div>`}</div></article>`;
  }
  function drawSummary() {
    if(!progress.isConnected) return;
    const applied=(state?.changes||[]).filter(c=>c.status==='applied');
    const identity=t=>t.url||t.key;
    const rows=new Map();
    for(const change of applied) {
      rows.set(identity(change.result),{...change.result,summary:change.draft.summary,outcome:jiraReceipt(change)});
    }
    for(const t of tickets) {
      const stored=t.url?rows.get(identity(t)):[...rows.values()].find(r=>r.key===t.key);
      rows.set(stored?identity(stored):identity(t),{...stored,...t});
    }
    const pending=state?.binding?candidates().filter(f=>eligible(f)&&!['applied','skipped'].includes(rowFor(f.id)?.status)):[];
    const unreviewed=state?.binding?(getMeeting().findings||[]).filter(f=>f.kind==='action_item'&&f.status==='provisional'&&!f.superseded):[];
    const next=pending[0]||unreviewed[0];
    const nextLabel=pending.length?`Review Jira drafts (${pending.length})`:`Review action items (${unreviewed.length})`;
    progress.hidden=!rows.size&&!next&&!statusError;
    if(progress.hidden) return;
    progress.innerHTML=`<header class="jira-section-head"><h2>Jira tickets</h2>
      ${rows.size||statusError?`<button class="meeting-text-button" data-refresh ${refreshing?'disabled':''}>${refreshing?'Refreshing…':'Refresh status'}</button>`:''}</header>
      ${statusError?`<p role="alert" class="meeting-warning">${esc(statusError)}</p>`:''}
      ${rows.size ? `<div class="ticket-register"><table aria-label="Meeting Jira tickets"><thead><tr>
        <th scope="col">Ticket</th><th scope="col">Jira status</th><th scope="col">Due date</th><th scope="col"><span class="sr-only">Link</span></th>
      </tr></thead><tbody>${Array.from(rows.values(), summaryTicket).join('')}</tbody></table></div>` : ''}
      ${!rows.size && next ? '<p class="jira-pending-summary">No Jira tickets created yet.</p>' : ''}
      ${next?`<button class="meeting-text-button jira-review-link" data-review-jira="${esc(next.id)}">${nextLabel} →</button>`:''}`;
  }
  function draw() {
    if(!root.isConnected) return;
    const scope=getRecording();
    const findings=candidates().filter(f=>scope===undefined||f.evidence?.some(e=>(e.recording_id||'notes')===scope));
    const oldFocus=root.contains(document.activeElement)?document.activeElement.closest('[data-fid]')?.dataset.fid:null;
    root.hidden=!(findings.length&&(state?.binding||state?.changes.length))&&!error;
    if(!root.hidden) {
      root.innerHTML=`<h2 class="jira-group-title">Jira follow-up</h2>${error?`<p role="alert" class="meeting-warning">${esc(error)}</p>${!state?button('reload','Retry'):''}`:''}
        ${findings.map(f=>entry(f,rowFor(f.id))).join('')}`;
      if(oldFocus) root.querySelector(`[data-fid="${CSS.escape(oldFocus)}"]`)?.focus({preventScroll:true});
    }
    drawSummary();
  }
  async function readProgress() {
    if(!state?.binding) return;
    const version=++progressVersion;
    refreshing=true;statusError='';drawSummary();
    try {
      const next=await api(path+'/progress');
      if(version===progressVersion) tickets=next;
    } catch(e) {
      if(version===progressVersion) statusError=e.message;
    } finally {
      if(version===progressVersion) {refreshing=false;drawSummary();}
    }
  }
  progress.onclick=e=>{
    const review=e.target.closest('[data-review-jira]');
    if(review) openReview(review.dataset.reviewJira);
    else if(e.target.closest('[data-refresh]')) readProgress();
  };
  async function load() {
    const version=++generation;
    try {
      const next=await api(path);
      if(version!==generation || !root.isConnected) return;
      state=next;error='';draw();onBindingChange();
      if(panel==='summary') readProgress();
      if(panel==='item') autoPrepare();
    } catch(e) {
      if(version===generation) {error=e.message;draw();}
    }
  }
  async function autoPrepare() {
    if(busyId || !state?.binding || panel!=='item') return;
    const scope=getRecording();
    const f=candidates().find(item=>eligible(item)&&!rowFor(item.id)&&!attempted.has(item.id)
      && (scope===undefined||item.evidence.some(e=>(e.recording_id||'notes')===scope)));
    if(!f || !root.isConnected) return;
    attempted.add(f.id);busyId=f.id;busyText='Preparing Jira draft…';draw();
    try {await prepare(f.id);}
    catch(e) {error=e.message;}
    finally {busyId='';draw();}
    if(root.isConnected) autoPrepare();
  }
  function edit(f,row){
    const d=row.draft, users=[...d.users];
    if(d.assignee&&!users.some(u=>u.id===d.assignee))users.push({id:d.assignee,name:d.person});
    const modal=openDialog('Edit Jira fields',field('summary','Summary',d.summary,'text','required maxlength="255"')+
      field('due','Due date',d.due||'','date')+field('lookup','Find assignee','','search','maxlength="160"')+
      '<button class="btn" type="button" data-lookup>Search users</button><div class="form-field"><label for="jira-user">Assignee</label><select id="jira-user" name="assignee">'+
      jiraOptions([{id:'',name:d.before?'Unassigned':'Project default'},...users],d.assignee)+'</select></div><p role="status" data-note></p>',
      async fd=>{await prepare(f.id,{target:d.target,summary:fd.get('summary'),due:fd.get('due')||null,assignee:fd.get('assignee')||null});error='';draw();},'Save draft');
    const lookup=modal.querySelector('[data-lookup]'), note=modal.querySelector('[data-note]');
    lookup.onclick=async()=>{lookup.disabled=true;try{const people=await api(path+'/people?q='+encodeURIComponent(modal.querySelector('[name=lookup]').value));
      const select=modal.querySelector('[name=assignee]');select.innerHTML=jiraOptions([{id:'',name:d.before?'Unassigned':'Project default'},...people]);note.textContent=people.length?'Select an assignee.':'No matching users.';}
      catch(e){note.textContent=e.message;}finally{lookup.disabled=false;}};
  }
  function target(f,row){
    const d=row.draft;
    const choices=[{id:'create',name:'Create a new issue'},...d.matches.map(i=>({id:i.id,name:i.key+' · '+i.summary}))];
    if(d.before&&!choices.some(i=>i.id===d.target))choices.push({id:d.target,name:d.before.key+' · '+d.before.summary});
    openDialog('Choose Jira target','<div class="form-field"><label for="jira-target">Action</label><select name="target" id="jira-target"><option value="">Choose a target</option>'+
      jiraOptions(choices,d.target)+'</select></div>'+field('key','Or enter an existing issue key','','text','maxlength="100"'),
      async fd=>{const choice=fd.get('key')||fd.get('target');if(!choice)throw new Error('Choose an issue or enter a key.');await prepare(f.id,{target:choice});error='';draw();},'Preview change');
  }
  root.onclick=async e=>{
    const action=e.target.closest('[data-jira]')?.dataset.jira;
    if(!action||busyId)return;
    if(action==='reload'){await load();return;}
    const fid=e.target.closest('[data-fid]')?.dataset.fid, f=find(fid), row=rowFor(fid);
    if(!f)return;
    if(action==='source'){showSource({text:f.statement,evidence_ids:f.evidence.map(v=>v.utterance_id),speaker_names:f.details?.speaker_names});return;}
    if(action==='edit'){edit(f,row);return;}
    if(action==='target'){target(f,row);return;}
    if(action==='verify'){
      openDialog('Verify Jira delivery',field('key','Jira issue key',row.draft.before?.key||'','text','required maxlength="100"'),
        async fd=>{save(await api(endpoint(fid,'verify'),'POST',{key:fd.get('key')}));error='';draw();if(panel==='summary')readProgress();},'Verify issue');return;
    }
    busyId=fid;busyText=action==='prepare'?'Preparing Jira draft…':action==='skip'?'Skipping Jira change…':row?.draft?.target==='create'?'Creating ticket in Jira…':'Saving Jira change…';error='';draw();
    try{
      if(action==='prepare')await prepare(fid);
      else save(await api(endpoint(fid,'decide'),'POST',{revision:row.revision,decision:action}));
      if(action==='approve' && panel==='summary')readProgress();
    }catch(e){try{state=await api(path);}catch{}error=e.message;}
    finally{busyId='';draw();autoPrepare();}
  };
  load();
  let signature='', projectId=getMeeting().knowledge?.project_id;
  function focusDraft(fid) {
    if(panel!=='item' || !state?.binding || !eligible(find(fid)||{})) return false;
    const item=root.querySelector('[data-fid="'+CSS.escape(fid)+'"]');
    if(!item) return false;
    item.focus({preventScroll:true});
    item.scrollIntoView({block:'nearest'});
    return true;
  }
  return {focusDraft, reload:load, hasBinding:()=>Boolean(state?.binding), open(value){
    panel=value;
    if(panel==='item'){draw();autoPrepare();}
    if(panel==='summary'){drawSummary();readProgress();}
  }, update(){
    const project=getMeeting().knowledge?.project_id;
    if(project!==projectId){projectId=project;attempted.clear();state=null;tickets=[];statusError='';refreshing=false;progressVersion++;load();}
    const next=JSON.stringify([getRecording(),(getMeeting().findings||[]).map(f=>[f.id,f.revision,f.status,f.evidence_current,f.superseded,f.replacement_pending])]);
    if(next!==signature){signature=next;draw();autoPrepare();}
  }};
}
