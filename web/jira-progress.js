import {escapeJira as esc} from './jira-connections.js';
import {dateLabel, ticketLink} from './jira-meeting.js';

const categories = [
  ['done','done'], ['in_progress','in progress'], ['todo','to do'],
  ['unknown','status unknown'], ['unavailable','unavailable']
];
const checkedTime=new Intl.DateTimeFormat('en',{hour:'numeric',minute:'2-digit'});
const sourceDate=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',year:'numeric'});
const checkInterval=5*60*1000;
const changeFields=[['status','Status'],['assignee','Assignee'],['due','Due date']];

function changeBreakdown(counts) {
  return changeFields.filter(([key])=>counts[key]).map(([key,label])=>label+' '+counts[key]);
}

function changeSummary(report,filtered) {
  const c=report.change_counts;
  if(!c || report.counts.total===report.counts.unavailable)return '';
  const text=c.total?`${c.total} ${c.total===1?'ticket':'tickets'} changed`:
    c.compared?'No changes detected':'No comparison available';
  const details=changeBreakdown(c);
  if(c.compared && c.compared<report.counts.total)details.push(`${c.compared} of ${report.counts.total} compared`);
  if(report.tickets.some(t=>t.partial))details.push('Partial comparison');
  return `<div class="jp-changes">
    <div role="status"><strong title="Since the last confirmation in each source meeting">${text}</strong>${details.map(item=>`<span>${item}</span>`).join('')}</div>
    ${c.total?`<button type="button" data-jira-filter aria-pressed="${filtered}" aria-controls="jira-progress-list">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="${filtered?'M4 12l5 5L20 6':'M3 6h18M6 12h12M10 18h4'}"/></svg>Changes only</button>`:''}
    </div>`;
}

function ticketRow(t) {
  const origin='<a class="jp-origin" data-jira-source-for="'+esc(t.key)+'" target="_blank" rel="noopener noreferrer" href="#meetings/'+
    encodeURIComponent(t.source.id)+'" title="Open source meeting in a new tab">'+esc(t.source.title)+' · '+
    sourceDate.format(t.source.created_at*1000)+' ↗</a>';
  const key=ticketLink(t,true);
  if(t.error)return `<li><div class="jp-title">${key}<span class="jp-error">${esc(t.error)}</span></div>${origin}</li>`;
  const before=t.previous||{};
  const change=(field,label,current,format=v=>v)=>{
    if(!(field in before))return esc(format(current));
    const same=before[field]===current;
    const qualifier=same?(field==='person'?' (different account)':' (different status)'):'';
    return `<span class="jp-diff"><small>${label}</small> <del>${esc(format(before[field]))}</del> → ${esc(format(current))}${qualifier}</span>`;
  };
  const deadline=t.due_state==='overdue'?'Overdue · ':t.due_state==='today'?'Due today · ':'';
  const assignee=t.unknown_fields?.includes('assignee')&&!t.person?'Assignee unknown':
    change('person','Assignee',t.person,v=>v||'Unassigned');
  const due=t.unknown_fields?.includes('due')?'Due date unknown':change('due','Due date',t.due,v=>v?dateLabel(v):'No due date');
  return `<li><div class="jp-title">${key}<span>${esc(t.summary)}</span>
      <span class="jp-state" data-state="${esc(t.state)}">${change('status','Status',t.status)}</span></div>
    <div class="jp-meta"><span>${assignee}</span>
      <span data-due="${esc(t.due_state)}">${deadline}${due}</span>
      ${t.compared===false?'<span>No comparison</span>':''}
      ${origin}</div></li>`;
}

export function progressContent(report, expanded, changesOnly=false) {
  const {tickets,counts:c}=report;
  const filtered=Boolean(expanded && changesOnly && report.change_counts?.total);
  const changed=t=>!t.error && t.previous && Object.keys(t.previous).length;
  const rows=filtered?tickets.filter(changed):tickets;
  const states=categories.filter(([key])=>c[key]);
  let start=0;
  const meter=states.map(([key])=>{
    const x=start;
    start+=c[key];
    return `<rect data-state="${key}" x="${x}" y="0" width="${c[key]}" height="1"/>`;
  }).join('');
  const labels=states.map(([key,label])=>`<span data-state="${key}">${c[key]} ${label}</span>`).join('');
  const urgency=expanded?['overdue','today'].filter(key=>c[key]).map(key=>
    `<span data-due="${key}">${c[key]} ${key==='today'?'due today':'overdue'}</span>`).join(''):'';
  const first=tickets[0];
  const late=c.overdue||c.today;
  const lead=late?`<div class="jp-lead"><strong data-due="${first.due_state}">${late} ${c.overdue?'overdue':'due today'}</strong>
    <span>Start with</span>${ticketLink(first,true)}<span class="jp-subject">${esc(first.summary)}</span></div>`:'';
  const allFailed=c.unavailable===c.total;
  const summary=allFailed?`<p class="jp-error" role="status">${esc(first.error)}</p>`:
    `<div class="jp-counts" role="status"><svg class="jp-meter" aria-hidden="true" viewBox="0 0 ${c.total} 1" preserveAspectRatio="none">${meter}</svg>${labels}${urgency}</div>`;
  return `<div class="jp-summary">${summary}
    <button type="button" class="meeting-text-button" data-jira-list aria-expanded="${expanded}" aria-controls="jira-progress-list">
    ${expanded?'Hide tickets':c.total===1?'View ticket':'View all '+c.total+' tickets'}<span aria-hidden="true"></span></button></div>
    ${changeSummary(report,filtered)}${expanded?'':lead}
    <div id="jira-progress-list"${expanded?'':' hidden'}>${expanded?
      `<ul aria-label="${filtered?'Changed':'All'} Jira tickets">${rows.map(ticketRow).join('')}</ul>${rows.some(changed)?
        '<p class="jp-note">Previous values are from each ticket’s last confirmation in the linked meeting.</p>':''}`:''}</div>`;
}

export function readingChoice(report) {
  if(!report || report.counts.unavailable===report.counts.total)return '';
  return `<label class="recap-choice jp-read"><input type="checkbox" name="jira" value="counts">
    <span>Jira progress · counts only<small>${esc(report.speech)}</small></span></label>`;
}

function compactStatus(report,error,loading) {
  if(error)return `<span class="jp-error" title="${esc(error)}">Unavailable</span>`;
  if(!report)return loading?'Checking…':'';
  const c=report.counts;
  const warnings=[];
  if(c.overdue)warnings.push(`<span data-due="overdue">${c.overdue} overdue</span>`);
  else if(c.today)warnings.push(`<span data-due="today">${c.today} due today</span>`);
  if(c.unavailable)warnings.push(`<span class="jp-error">${c.unavailable} unavailable</span>`);
  else if(c.unknown)warnings.push(`<span class="jp-error">${c.unknown} unknown</span>`);
  const total=c.unavailable===c.total?'':`<span class="jp-total">${c.done||0}/${c.total} done</span>`;
  const unchanged=report.change_counts?.compared===c.total && !report.change_counts?.total && !report.tickets.some(t=>t.partial);
  return total+warnings.join('')+(unchanged?'<span class="jp-unchanged">0 changed</span>':'');
}

export function mountJiraProgress(root,{api,base,onChange}) {
  let scope=null, report=null, version=0, loading=false, lastCheck=0, live=false, disposed=false;
  let preference=null, discussion=false, error='', meetingId, changesOnly=false;
  const narrow=globalThis.matchMedia?.('(max-width: 700px)');
  const autoView=()=>discussion||narrow?.matches?'compact':'summary';
  const view=()=>preference||autoView();
  root.innerHTML=`<div class="jp-header"><h2>
    <button type="button" class="jp-toggle" aria-controls="jira-progress-body" aria-expanded="false">
      <span class="jp-name">Jira<span> progress</span></span>
      <span class="jp-private" title="Host only"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg><span>Host only</span></span>
      <span class="jp-compact" aria-live="polite"></span>
    </button></h2>
    <button type="button" data-jira-changed aria-controls="jira-progress-body" hidden></button>
    <span data-checked role="status"></span><button type="button" class="meeting-icon-button" aria-label="Refresh Jira progress" title="Refresh Jira progress" data-jira-refresh>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4v6h-6M20 10a8 8 0 1 0-.7 6"/></svg></button></div>
    <div id="jira-progress-body" data-jira-body hidden></div>`;
  const body=root.querySelector('[data-jira-body]'), checked=root.querySelector('[data-checked]');
  const button=root.querySelector('[data-jira-refresh]');
  const changed=root.querySelector('[data-jira-changed]');
  const toggle=root.querySelector('.jp-toggle'), summary=root.querySelector('.jp-compact');
  function paint(refresh=false){
    const compact=view()==='compact';
    const counts=report?.change_counts;
    const focusedShortcut=document.activeElement===changed;
    const scroll=refresh && body.querySelector?.('ul')?.scrollTop;
    root.hidden=!scope;
    toggle.setAttribute('aria-expanded',String(!compact));
    toggle.title=compact?'View Jira tickets':'Collapse Jira progress';
    summary.innerHTML=compact?compactStatus(report,error,loading):'';
    changed.hidden=!compact||!counts?.total;
    changed.textContent=changed.hidden?'':counts.total+' changed';
    changed.title=changed.hidden?'':'Show changes since the last confirmation · '+changeBreakdown(counts).join(' · ');
    changed.setAttribute('aria-label',changed.hidden?'':changed.textContent+'. '+changed.title);
    button.setAttribute('aria-disabled',String(loading));
    checked.textContent=loading?(compact&&!report?'':'Checking…'):report?checkedTime.format(lastCheck):'';
    checked.title=report?'Last checked '+checkedTime.format(lastCheck):'';
    const focus=body.contains(document.activeElement)?document.activeElement:null;
    const href=focus?.getAttribute('href');
    body.hidden=compact;
    body.innerHTML=compact?'':error?`<p class="jp-error" role="status">${esc(error)} <button type="button" class="meeting-text-button" data-retry>Try again</button></p>`:
      report?progressContent(report,view()==='list',changesOnly):'';
    const list=scroll && body.querySelector('ul');
    if(list)list.scrollTop=scroll;
    if(focus || (focusedShortcut&&changed.hidden)) {
      const filter=focusedShortcut || focus?.hasAttribute('data-jira-filter');
      // Several tickets can originate from the same meeting and share an href.
      const link=href && [...body.querySelectorAll('a')].find(a=>a.getAttribute('href')===href &&
        a.getAttribute('data-jira-source-for')===focus.getAttribute('data-jira-source-for'));
      (link||(filter&&body.querySelector('[data-jira-filter]'))||body.querySelector('[data-jira-list]')||toggle).focus({preventScroll:true});
    }
  }
  async function check(){
    if(loading||!scope||disposed)return;
    const id=++version;
    const offset=-new Date().getTimezoneOffset();
    loading=true;
    error='';
    paint(true);
    let failure='';
    try{
      const data=await api(base+'/jira/opening?offset='+offset);
      if(id!==version)return;
      if(!data||data.scope!==scope){
        report=null;
        failure='Previous meetings changed. Refresh the meeting.';
      }else{
        report={...data,offset};
        if(!data.change_counts?.total)changesOnly=false;
      }
    }catch(e){
      if(id!==version)return;
      report=null;
      failure=e.message||'Jira is unavailable.';
    }finally{
      if(id===version){
        loading=false;
        error=failure;
        lastCheck=Date.now();
        paint(true);
        onChange();
      }
    }
  }
  function checkIfDue(){
    if(!document.hidden && Date.now()-lastCheck>=checkInterval)check();
  }
  const timer=setInterval(checkIfDue,30000);
  document.addEventListener('visibilitychange',checkIfDue);
  function resize(){
    if(!preference&&scope)paint();
  }
  narrow?.addEventListener('change',resize);
  root.onclick=e=>{
    if(e.target.closest('[data-jira-refresh],[data-retry]'))check();
    else if(e.target.closest('[data-jira-changed]')||e.target.closest('[data-jira-filter]')){
      changesOnly=!changesOnly;
      preference='list';
      paint();
    }else if(e.target.closest('.jp-toggle')){
      changesOnly=false;
      preference=view()==='compact'?'list':'compact';
      paint();
    }else if(e.target.closest('[data-jira-list]')){
      changesOnly=false;
      preference=view()==='list'?autoView():'list';
      paint();
    }
  };
  root.onkeydown=e=>{
    if(e.key==='Escape'&&view()!=='compact'){
      e.preventDefault();
      changesOnly=false;
      preference='compact';
      paint();
      toggle.focus({preventScroll:true});
    }
  };
  return {
    render(meeting){
      const previous=view();
      if(meeting.id!==meetingId){preference=null;changesOnly=false;meetingId=meeting.id;}
      discussion=Boolean(meeting.utterances?.length||meeting.jira_followups?.items?.some(i=>i.question));
      const next=meeting.status==='active'?meeting.followups?.jira_scope||null:null;
      const started=Boolean(meeting.recording||meeting.connector?.bot?.state?.startsWith('joined'));
      const opening=started&&!live;
      live=started;
      if(scope!==next) {
        version++;
        scope=next; report=null; error=''; changesOnly=false; loading=false; lastCheck=0;
        if(scope)check();else paint();
      }else{
        if(previous!==view())paint();
        if(opening && Date.now()-lastCheck>30000)check();
      }
    },
    reading:()=>report && report.counts.unavailable<report.counts.total?report:null,
    refresh:check,
    dispose(){
      disposed=true;version++;clearInterval(timer);
      document.removeEventListener('visibilitychange',checkIfDue);
      narrow?.removeEventListener('change',resize);
      root.onclick=root.onkeydown=null;
    }
  };
}
