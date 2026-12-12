import {mountActionReview} from './action-review.js?v=jira-ux-2';
import {newProjectMeeting} from './meeting-project.js?v=jira-review-2';
import {escapeJira as esc} from './jira-connections.js';

const dayLabel = new Intl.DateTimeFormat('en-US', {weekday:'long',month:'short',day:'numeric'});
const timeLabel = new Intl.DateTimeFormat('en-US', {hour:'numeric',minute:'2-digit'});
const projectDot = project => `<i class="domain-dot ${esc(project?.color)}" aria-hidden="true"></i>`;

export function meetingGroups(meetings,inbox,{project='',query='',review=false}={}) {
  const term=query.trim().toLocaleLowerCase(), groups=new Map();
  const year=new Date().getFullYear();
  for(const m of meetings){
    if(project && m.project_id!==project)continue;
    if(review && !inbox[m.id]?.pending)continue;
    const date=new Date(m.created_at*1000);
    const day=dayLabel.format(date)+(year===date.getFullYear()?'':', '+date.getFullYear());
    if(term && ![m.title,m.project_name,day].join(' ').toLocaleLowerCase().includes(term))continue;
    if(!groups.has(day))groups.set(day,[]);
    groups.get(day).push(m);
  }
  return groups;
}

function row(m,project,inbox){
  const date=new Date(m.created_at*1000), id=esc(m.id), title=esc(m.title);
  const status=m.recording?'<span class="meeting-live-badge">Live</span>':m.status==='active'?'<small>Active</small>':'';
  return `<article class="meeting-library-row">
    <a class="meeting-library-link" href="#meetings/${id}">
      <time datetime="${date.toISOString()}" title="${esc(date.toLocaleString('en-US'))}">${timeLabel.format(date)}</time>
      <h3><span title="${title}">${title}</span>${status}${inbox?.attendee?'<span class="sr-only">Attendee</span>':''}</h3>
      <span class="library-project">${m.project_name?projectDot(project)+esc(m.project_name):''}</span>
    </a>
    ${inbox?.pending?`<button type="button" class="ar-library" data-review-actions="${id}" aria-label="Review ${inbox.pending} Jira items for ${title}">${inbox.pending} to review <span aria-hidden="true">→</span></button>`:''}
    <details class="meeting-menu"><summary aria-label="Manage ${title}">…</summary><div class="meeting-menu-items">
      ${m.status==='ended'&&m.project_name?`<button data-continue-meeting="${id}">Continue meeting</button>`:''}
      <button data-rename-meeting="${id}">Rename</button>
      <a href="/api/meetings/${id}/export" download>Export meeting</a>
      <button class="danger" data-delete-meeting="${id}">Delete meeting…</button>
    </div></details>
  </article>`;
}

export async function showLibrary({api,shell,openDialog,field,navigate,isCurrent,continueMeeting,bindMenus}){
  const [meetings,projects,inbox]=await Promise.all([api('/meetings'),api('/domains'),api('/jira/action-inbox')]);
  if(!isCurrent())return;
  const filters={project:'',query:'',review:false};
  const byProject=new Map(projects.map(p=>[p.id,p]));
  const $=s=>document.querySelector(s);
  shell(`<div class="library-title" data-nav-slot><h1>Meetings</h1>
      <button class="icon-btn" id="clear-project" aria-label="Clear project filter" hidden>×</button>
      <button class="btn primary" id="new-meeting"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>New meeting</button></div>
    <div class="library-toolbar" ${meetings.length?'':'hidden'}>
      <div role="group" aria-label="Show meetings">
        <button data-review-only="false" aria-pressed="true">All meetings</button>
        <button data-review-only="true" aria-pressed="false">Needs review <span id="library-count"></span></button>
      </div>
      <label class="library-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="7"/><path d="m16 16 5 5"/></svg>
        <input type="search" aria-label="Search meetings" placeholder="Search meetings" aria-keyshortcuts="/"><kbd>/</kbd></label>
    </div><div id="meeting-list"></div>`,'Meetings');
  const list=$('#meeting-list'),search=$('.library-search input'),sidebar=$('#meeting-projects');
  if(projects.length)sidebar.innerHTML=`<h2>Projects</h2>${projects.map(p=>`<button class="navlink" data-filter-project="${esc(p.id)}">${projectDot(p)}<span class="name">${esc(p.name)}</span></button>`).join('')}`;
  const entry=id=>list.querySelector('[data-review-actions="'+CSS.escape(id)+'"]');
  function render(){
    const groups=meetingGroups(meetings,inbox,filters);
    const selected=byProject.get(filters.project);
    $('.library-title h1').textContent=selected?.name||'Meetings';
    $('#clear-project').hidden=!selected;
    $('#library-count').textContent=meetings.filter(m=>(!selected||m.project_id===selected.id)&&inbox[m.id]?.pending).length;
    for(const b of sidebar.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.filterProject===filters.project));
    for(const b of document.querySelectorAll('[data-review-only]'))b.setAttribute('aria-pressed',String(b.dataset.reviewOnly===String(filters.review)));
    list.innerHTML=[...groups].map(([day,rows])=>`<section class="library-day"><h2>${esc(day)}</h2>
      ${rows.map(m=>row(m,byProject.get(m.project_id),inbox[m.id])).join('')}</section>`).join('')||
      `<div class="empty" role="status">${!meetings.length?'Create a meeting to start recording.':filters.review&&!filters.query?'No meetings need review.':'No matching meetings.'}</div>`;
    bindMenus(list);
  }
  const sheet=mountActionReview({api,focusFallback:id=>entry(id)||list.querySelector('a[href="#meetings/'+CSS.escape(id)+'"]')||search,
    onChange(id,n){inbox[id]={...inbox[id],pending:n};render();}});
  const onCreate=m=>navigate(`meetings/${m.id}`);
  $('#new-meeting').onclick=()=>newProjectMeeting({api,openDialog,field,projects,projectId:filters.project,onCreate});
  function filterProject(id){
    filters.project=id===filters.project?'':id;
    if($('.menu-open'))$('[data-action=menu]').click();
    render();
  }
  $('#clear-project').onclick=()=>filterProject('');
  sidebar.onclick=e=>{const b=e.target.closest('button');if(b)filterProject(b.dataset.filterProject);};
  search.oninput=()=>{filters.query=search.value;render();};
  for(const b of document.querySelectorAll('[data-review-only]'))b.onclick=()=>{filters.review=b.dataset.reviewOnly==='true';render();};
  function shortcut(e){
    if(e.key!=='/'||e.ctrlKey||e.altKey||e.metaKey||!meetings.length||$('dialog[open]')||e.target.closest('input,textarea,select,[contenteditable]'))return;
    e.preventDefault();search.focus();
  }
  document.addEventListener('keydown',shortcut);
  list.addEventListener('click',event=>{
    const b=event.target.closest('button');
    if(!b)return;
    const {reviewActions,continueMeeting:previous,renameMeeting,deleteMeeting}=b.dataset;
    const m=meetings.find(m=>m.id===(reviewActions||previous||renameMeeting||deleteMeeting));
    if(!m)return;
    if(reviewActions){
      if(m.status==='ended')navigate('meetings/'+m.id+'/review');
      else sheet.open(m.id,m.title,b);
      return;
    }
    b.closest('details').open=false;
    if(previous)continueMeeting(m);
    if(renameMeeting)openDialog('Rename meeting',field('title','Meeting title',m.title,'text','required maxlength="120"'),async fd=>{
      await api(`/meetings/${m.id}`,'PATCH',{title:fd.get('title')});
      m.title=fd.get('title');render();
    });
    if(deleteMeeting)openDialog('Delete meeting',`<p>Delete <strong>${esc(m.title)}</strong> and all its recordings, transcripts and notes? This cannot be undone.</p>`,async()=>{
      await api(`/meetings/${m.id}`,'DELETE');meetings.splice(meetings.indexOf(m),1);render();
      $('.library-toolbar').hidden=!meetings.length;
    },'Delete meeting');
  });
  render();
  return {dispose(){sheet.dispose();document.removeEventListener('keydown',shortcut);}};
}
