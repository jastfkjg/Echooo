import {escapeJira as esc} from './jira-connections.js';
import {dateLabel, ticketLink} from './jira-meeting.js';

const categories = [
  ['done','done'], ['in_progress','in progress'], ['todo','to do'],
  ['unknown','status unknown'], ['unavailable','unavailable']
];
const checkedTime=new Intl.DateTimeFormat('en',{hour:'numeric',minute:'2-digit'});
const sourceDate=new Intl.DateTimeFormat('en',{month:'short',day:'numeric',year:'numeric'});
const checkInterval=5*60*1000;

function ticketRow(t) {
  const origin='<a class="jp-origin" target="_blank" rel="noopener noreferrer" href="#meetings/'+
    encodeURIComponent(t.source.id)+'" title="Open source meeting in a new tab">'+esc(t.source.title)+' · '+
    sourceDate.format(t.source.created_at*1000)+' ↗</a>';
  const key=ticketLink(t,true);
  if(t.error)return `<li><div class="jp-title">${key}<span class="jp-error">${esc(t.error)}</span></div>${origin}</li>`;
  const before=t.previous;
  const change=(field,current,format=v=>v)=>field in before
    ? `<del>${esc(format(before[field]))}</del> → ${esc(format(current))}` : esc(format(current));
  const deadline=t.due_state==='overdue'?'Overdue · ':t.due_state==='today'?'Due today · ':'';
  return `<li><div class="jp-title">${key}<span>${esc(t.summary)}</span>
      <span class="jp-state" data-state="${esc(t.state)}">${change('status',t.status)}</span></div>
    <div class="jp-meta"><span>${change('person',t.person,v=>v||'Unassigned')}</span>
      <span data-due="${esc(t.due_state)}">${deadline}${change('due',t.due,v=>v?dateLabel(v):'No due date')}</span>
      ${origin}</div></li>`;
}

export function progressContent(report, expanded) {
  const {tickets,counts:c}=report;
  const states=categories.filter(([key])=>c[key]);
  let start=0;
  const meter=states.map(([key])=>{
    const x=start;
    start+=c[key];
    return `<rect data-state="${key}" x="${x}" y="0" width="${c[key]}" height="1"/>`;
  }).join('');
  const labels=states.map(([key,label])=>`<span data-state="${key}">${c[key]} ${label}</span>`).join('');
  const first=tickets[0];
  const late=c.overdue||c.today;
  const lead=late?`<div class="jp-lead"><strong data-due="${first.due_state}">${late} ${c.overdue?'overdue':'due today'}</strong>
    <span>Start with</span>${ticketLink(first,true)}<span class="jp-subject">${esc(first.summary)}</span></div>`:'';
  const allFailed=c.unavailable===c.total;
  const summary=allFailed?`<p class="jp-error" role="status">${esc(first.error)}</p>`:
    `<div class="jp-counts" role="status"><svg class="jp-meter" aria-hidden="true" viewBox="0 0 ${c.total} 1" preserveAspectRatio="none">${meter}</svg>${labels}</div>`;
  return `<div class="jp-summary">${summary}
    <button type="button" class="meeting-text-button" data-jira-list aria-expanded="${expanded}" aria-controls="jira-progress-list">
    ${expanded?'Hide tickets':c.total===1?'View ticket':'View all '+c.total+' tickets'}<span aria-hidden="true"></span></button></div>
    ${expanded?'':lead}
    <div id="jira-progress-list"${expanded?'':' hidden'}>${expanded?
      `<ul>${tickets.map(ticketRow).join('')}</ul>${tickets.some(t=>t.previous&&Object.keys(t.previous).length)?
        '<p class="jp-note">Crossed-out values are from the last meeting confirmation.</p>':''}`:''}</div>`;
}

export function readingChoice(report) {
  if(!report || report.counts.unavailable===report.counts.total)return '';
  return `<label class="recap-choice jp-read"><input type="checkbox" name="jira" value="counts">
    <span>Jira progress · counts only<small>${esc(report.speech)}</small></span></label>`;
}

export function mountJiraProgress(root,{api,base,onChange}) {
  let scope=null, report=null, version=0, loading=false, expanded=false, lastCheck=0, live=false, disposed=false;
  root.innerHTML=`<div class="jp-header"><h2>Jira progress</h2>
    <span class="jp-private"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>Host only</span>
    <span data-checked role="status"></span><button type="button" class="meeting-icon-button" aria-label="Refresh Jira progress" title="Refresh Jira progress" data-jira-refresh>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4v6h-6M20 10a8 8 0 1 0-.7 6"/></svg></button></div>
    <div data-jira-body></div>`;
  const body=root.querySelector('[data-jira-body]'), checked=root.querySelector('[data-checked]');
  const button=root.querySelector('[data-jira-refresh]');
  function paint(error=''){
    root.hidden=!scope;
    button.setAttribute('aria-disabled',String(loading));
    checked.textContent=loading?'Checking…':report?checkedTime.format(lastCheck):'';
    checked.title=report?'Last checked '+checkedTime.format(lastCheck):'';
    const focus=body.contains(document.activeElement)?document.activeElement:null;
    const href=focus?.getAttribute('href');
    body.innerHTML=error?`<p class="jp-error" role="status">${esc(error)} <button type="button" class="meeting-text-button" data-retry>Try again</button></p>`:
      report?progressContent(report,expanded):'';
    if(focus) {
      const link=href && [...body.querySelectorAll('a')].find(a=>a.getAttribute('href')===href);
      (link||body.querySelector('[data-jira-list]')||button).focus({preventScroll:true});
    }
  }
  async function check(){
    if(loading||!scope||disposed)return;
    const id=++version;
    const offset=-new Date().getTimezoneOffset();
    loading=true;
    paint();
    let error='';
    try{
      const data=await api(base+'/jira/opening?offset='+offset);
      if(id!==version)return;
      if(!data||data.scope!==scope){
        report=null;
        error='Previous meetings changed. Refresh the meeting.';
      }else report={...data,offset};
    }catch(e){
      if(id!==version)return;
      report=null;
      error=e.message||'Jira is unavailable.';
    }finally{
      if(id===version){
        loading=false;
        lastCheck=Date.now();
        paint(error);
        onChange();
      }
    }
  }
  function checkIfDue(){
    if(!document.hidden && Date.now()-lastCheck>=checkInterval)check();
  }
  const timer=setInterval(checkIfDue,30000);
  document.addEventListener('visibilitychange',checkIfDue);
  root.onclick=e=>{
    if(e.target.closest('[data-jira-refresh],[data-retry]'))check();
    if(e.target.closest('[data-jira-list]')){expanded=!expanded;paint();}
  };
  return {
    render(meeting){
      const next=meeting.status==='active'?meeting.followups?.jira_scope||null:null;
      const started=Boolean(meeting.recording||meeting.connector?.bot?.state?.startsWith('joined'));
      const opening=started&&!live;
      live=started;
      if(scope!==next) {
        version++;
        scope=next; report=null; expanded=loading=false; lastCheck=0;
        if(scope)check();else paint();
      }else if(opening && Date.now()-lastCheck>30000)check();
    },
    reading:()=>report && report.counts.unavailable<report.counts.total?report:null,
    refresh:check,
    dispose(){
      disposed=true;version++;clearInterval(timer);
      document.removeEventListener('visibilitychange',checkIfDue);
      root.onclick=null;
    }
  };
}
