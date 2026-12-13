import {escapeJira as esc} from './jira-connections.js';
import {findingContentHTML, findingEditorHTML, findingHistoryHTML, findingSpeakers, editedFindingStatement,
  evidenceHTML, needsReview} from './meeting-findings.js?v=meeting-outcomes-1';
import {enhanceSelects} from './select.js';
import {initials,meetingTime} from './meeting-transcript.js?v=meeting-layout-1';
import {dateLabel,ticketFacts,ticketLink} from './jira-meeting.js';

const sections=[
  ['action_item','Action items'],['decision','Decisions'],['unresolved_question','Questions'],
  ['risk','Risks'],['contradiction','Conflicting information'],
];
const categoryPaths={
  action_item:'M5 5h14v14H5z M8 12l3 3 5-6',
  decision:'M5 4v16 M5 5h12l-2 3 2 3H5',
  unresolved_question:'M20 13a3 3 0 0 1-3 3H9l-5 4V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z',
  risk:'M12 3 2.5 20h19L12 3z M12 9v4 M12 16v.5',
  contradiction:'M4 8h15l-4-4 M20 16H5l4 4',
};
function categoryIcon(kind){
  return `<svg class="category-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${categoryPaths[kind]}"/></svg>`;
}
const btn=(cmd,text,style='summary-text')=>`<button type="button" class="${style}" data-cmd="${cmd}">${text}</button>`;
const isPending=(f,j)=>needsReview(f)||(!f.superseded&&['ready','uncertain','sending'].includes(j?.status));
function held(f,m){
  if(f.review_paused!==undefined)return f.review_paused;
  const phase=m.finding_progress||{};
  return ['processing','queued','retrying'].includes(phase.phase) ||
    (f.evidence||[]).some(e=>phase.updating_recordings?.includes(e.recording_id));
}

export function mountSummaryItems(root,{api,base,controls,getMeeting,getScope,openDraft,reviewGroup,openSource,refresh}){
  let meeting,actions=new Map(),filtered=false,editing=null,busy=false,signature='',disposed=false;
  const groups=root.querySelector('[data-groups]'), filter=controls.querySelector('[data-filter]');
  const status=root.querySelector('[role=status]'),error=root.querySelector('[role=alert]');
  const find=id=>meeting?.findings?.find(f=>f.id===id);
  const selectRow=id=>id && groups.querySelector('[data-fid="'+CSS.escape(id)+'"]');
  function stateLabel(f,j){
    if(f.superseded)return 'Superseded';
    if(f.status==='rejected')return 'Dismissed';
    if(!f.evidence_current)return 'Source changed';
    if(j?.status==='applied')return j.target==='create'?'Created in Jira':j.edited?'Updated in Jira':'Linked to Jira';
    if(j?.status==='skipped')return 'Kept in Echooo';
    if(j?.status==='uncertain'||j?.status==='sending')return 'Check Jira delivery';
    if(f.status==='provisional')return 'Needs confirmation';
    if(j?.status==='ready')return 'Ready for Jira';
    if(f.kind==='unresolved_question')return f.details.resolved?'Answered':'Confirmed · Open';
    return 'Confirmed';
  }
  function row(f){
    const id=esc(f.id),j=actions.get(f.id), d=f.details||{},pending=needsReview(f),ticket=j?.status==='applied' && j.ticket;
    const waiting=held(f,meeting);
    let main='';
    if(ticket)main=ticketLink(ticket);
    else if(j?.status==='uncertain'||j?.status==='sending')main=btn('draft','Check delivery','btn');
    else if(!waiting && !f.superseded && f.status!=='rejected'){
      if(pending && !f.evidence_current && f.can_refresh_evidence)main=btn('edit','Check changes','btn');
      else if(pending && f.evidence_current && j?.status!=='ready')main=btn(d.resolved && !d.answer?'edit':'confirm',d.resolved?'Confirm answer':f.kind==='unresolved_question'?'Confirm question':'Confirm','btn');
    }
    const detail=ticket?ticketFacts(ticket):f.kind==='action_item'?[
      d.owner&&['Owner',d.owner],
      (d.deadline||d.deadline_text)&&['Due',dateLabel(d.deadline||d.deadline_text)],
    ].filter(Boolean):[];
    const label=stateLabel(f,j);
    const sources=evidenceHTML(f.evidence,f.id,d.speaker_names);
    const history=findingHistoryHTML((meeting.finding_reviews||[]).filter(r=>r.finding_id===f.id),f.id);
    const currentEdit=editing?.id===f.id;
    const first=f.evidence.find(e=>(e.recording_id||'notes')===recording);
    const stamp=first.recording_id?meetingTime(first.start_ms):'Note';
    const jump=f.evidence_current?`<button class="result-jump" type="button" data-finding-source="${id}"
      data-source-utterance="${esc(first.utterance_id)}" aria-label="Open transcript at ${stamp}">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 8v4m4-8v12m4-15v18m4-14v10m4-7v4"/></svg>${stamp}</button>`:'';
    const commands=[
      j?.status==='ready'&&f.evidence_current&&!waiting?btn('draft','Review Jira draft'):'',
      pending&&!waiting&&(f.evidence_current||f.can_refresh_evidence)?btn('edit','Edit'):'',
      pending&&!waiting&&d.resolved?btn('keep_open','Keep open'):'',
      pending&&!waiting?btn('reject','Dismiss'):'',
      j?.status==='skipped'&&!waiting?btn('reopen','Review Jira draft'):'',
    ].join('');
    const compact=label==='Confirmed'||label==='Confirmed · Open'||label==='Ready for Jira'||
      ((allPending||j?.status==='ready')&&label==='Needs confirmation');
    return `<article data-fid="${id}" class="result-row" tabindex="-1">
      <div class="result-line"><div class="result-content">${findingContentHTML(f,'result-title')}
        ${d.resolved && d.answer?`<p class="result-answer"><b>${pending?'Suggested answer':'Answer'}</b> ${esc(d.answer)}</p>`:''}
        ${!compact||detail.length?`<div class="result-meta">
          ${compact?'':`<span class="result-state" data-tone="${isPending(f,j)?'pending':'saved'}">${esc(label)}</span>`}
          ${detail.map(([name,value])=>`<span class="result-field">${name==='Owner'?`<span class="speaker-avatar" aria-hidden="true">${esc(initials(value))}</span><span class="sr-only">Owner</span>`:esc(name)} <strong>${esc(value)}</strong></span>`).join('')}</div>`:''}</div>
      ${!currentEdit && main?`<div class="result-primary">${main}</div>`:''}</div>
      ${currentEdit?`<form data-edit-form class="result-editor">${findingEditorHTML(editing)}
        <p role="status" data-edit-note></p><div class="result-edit-buttons"><button class="btn primary" type="submit">Save &amp; confirm</button>${btn('cancel','Cancel','btn')}</div></form>`:
        `<div class="result-links">${jump}<details class="result-details" data-detail="details-${id}"><summary>Details</summary>
          <div class="result-detail-body"><div class="result-detail-head"><h4>${esc(label)}</h4>${commands?`<div class="result-options">${commands}</div>`:''}</div>
          ${sources||'<p>No excerpt available.</p>'}${history}</div></details></div>`}
    </article>`;
  }
  function lockForm(){
    const form=groups.querySelector('[data-edit-form]');
    if(!form)return;
    const f=find(editing?.id);
    const stale=!f||f.revision!==editing.revision||f.evidence_token!==editing.evidence_token;
    const locked=stale||held(f,meeting)||busy;
    form.querySelectorAll('select,input,textarea,button').forEach(el=>{if(el.dataset.cmd!=='cancel')el.disabled=locked;});
    form.querySelector('[data-edit-note]').textContent=stale?'This item changed. Cancel and reopen it to see the latest version.':held(f,meeting)?'The transcript is updating.':'';
  }
  let recording,allPending=false,draftIds=[];
  function render(m=getMeeting()){
    if(disposed)return;
    meeting=m;
    const scope=getScope();
    if(scope!==recording){editing=null;filtered=false;recording=scope;}
    const items=(m.findings||[]).filter(f=>f.evidence.some(e=>(e.recording_id||'notes')===scope));
    root.hidden=items.length===0;
    const pendingCount=items.filter(f=>isPending(f,actions.get(f.id))).length;
    allPending=pendingCount>0 && pendingCount===items.length;
    const total=controls.querySelector('[data-pending-total]');
    const inJira=m.status==='ended'&&items.every(f=>['ready','sending','uncertain'].includes(actions.get(f.id)?.status));
    total.hidden=!allPending||filtered||inJira;
    total.textContent=allPending?`${pendingCount} to confirm`:'';
    filter.hidden=!items.length||!filtered && (pendingCount===0||allPending);
    filter.setAttribute('aria-pressed',String(filtered));
    filter.disabled=busy||!!editing;
    if(editing && groups.querySelector('[data-edit-form]')){lockForm();return;}
    const visible=items.filter(f=>!filtered || isPending(f,actions.get(f.id)));
    const active=visible.filter(f=>!f.superseded&&f.status!=='rejected');
    draftIds=active.filter(f=>f.kind==='action_item'&&f.evidence_current&&!f.replacement_pending&&
      actions.get(f.id)?.status==='ready'&&!held(f,meeting)).map(f=>f.id);
    const groupButton=m.status!=='ended'&&draftIds.length?btn('batch',`Review ${draftIds.length} Jira draft${draftIds.length===1?'':'s'} →`,'btn primary review-drafts'):'';
    const sectionHTML=([kind,name])=>{
      const selected=active.filter(f=>f.kind===kind);
      return selected.length?`<section class="result-section" aria-label="${name}"><h3>${categoryIcon(kind)}<span>${name}</span>${selected.length>1?'<small>'+selected.length+'</small>':''}</h3><div class="result-entries">${selected.map(row).join('')}</div>${kind==='action_item'?groupButton:''}</section>`:'';
    };
    const tasks=sectionHTML(sections[0]);
    const outcomes=sections.slice(1).map(sectionHTML).join('');
    let html=outcomes?`<div class="result-main">${outcomes}</div>`:'';
    if(tasks)html+=`<div class="result-actions">${tasks}</div>`;
    const archive=visible.filter(f=>f.superseded||f.status==='rejected');
    if(archive.length)html+=`<details class="result-archive" data-detail="archived"><summary>Dismissed and superseded (${archive.length})</summary>${archive.map(row).join('')}</details>`;
    if(filtered&&!visible.length)html='<p class="muted">All items have been handled.</p>';
    if(html===signature)return;
    const opens=new Set([...groups.querySelectorAll('details[open]')].map(d=>d.dataset.detail||d.dataset.findingDetails));
    const focused=document.activeElement;
    const fid=focused?.closest('[data-fid]')?.dataset.fid,cmd=focused?.dataset.cmd;
    signature=html;groups.innerHTML=html;
    for(const el of groups.querySelectorAll('details'))el.open=opens.has(el.dataset.detail||el.dataset.findingDetails);
    if(editing){
      const form=groups.querySelector('[data-edit-form]');
      const fields=form.querySelector('.finding-speaker-fields'), types=form.querySelector('.finding-type-field');
      const extras=document.createElement('details');
      extras.className='result-edit-extras';
      extras.innerHTML='<summary>Type and speakers</summary>';
      form.insertBefore(extras,form.querySelector('[data-edit-note]'));extras.append(types,fields);
      enhanceSelects(form);
      const sync=()=>{form.querySelector('[data-action-fields]').hidden=form.elements.kind.value!=='action_item';
        const answer=form.querySelector('[data-answer-field]');
        if(answer){answer.hidden=form.elements.kind.value!=='unresolved_question';form.elements.answer.required=!answer.hidden;}};
      form.elements.kind.addEventListener('change',sync);sync();lockForm();
    }else if(fid){const target=selectRow(fid);(cmd&&target?.querySelector('[data-cmd="'+CSS.escape(cmd)+'"]')||target)?.focus({preventScroll:true});}
  }
  async function submit(f,body){
    if(busy||disposed)return;
    busy=true;error.textContent='';root.setAttribute('aria-busy','true');lockForm();
    try {
      const update=await api(base+'/findings/'+encodeURIComponent(f.id)+'/review','POST',body);
      if(disposed)return;
      editing=null;filtered=false;busy=false;
      render({...getMeeting(),findings:update.findings,finding_reviews:update.finding_reviews});
      const selected=selectRow(f.id);
      if(body.action!=='reject')selected?.focus({preventScroll:true});
      else if(!filter.hidden)filter.focus({preventScroll:true});
      else groups.querySelector('.result-archive > summary')?.focus({preventScroll:true});
      status.textContent=body.action==='reject'?'Item dismissed.':body.action==='edit'?'Changes saved and confirmed.':'Saved to the meeting record.';
      await refresh();
    }catch(e){if(!disposed)error.textContent=e.message;}
    finally{busy=false;if(!disposed){root.setAttribute('aria-busy','false');lockForm();filter.disabled=!!editing;}}
  }
  filter.onclick=()=>{
    if(busy||editing)return;
    filtered=!filtered;render();
  };
  root.onclick=e=>{
    const b=e.target.closest('button'),f=find(b?.closest('[data-fid]')?.dataset.fid);
    if(b?.dataset.cmd==='batch'&&!busy){reviewGroup(draftIds,b);return;}
    if(!f||!b||busy)return;
    const cmd=b.dataset.cmd;
    if(b.dataset.findingSource){openSource(f,b.dataset.sourceUtterance||f.evidence[0]?.utterance_id);return;}
    if(cmd==='draft'){openDraft(f.id,b);return;}
    if(cmd==='reopen'){openDraft(f.id,b,true);return;}
    if(cmd==='cancel'){
      editing=null;render();
      const row=selectRow(f.id),details=row?.querySelector('.result-details');
      if(details){details.open=true;row.querySelector('[data-cmd=edit]')?.focus({preventScroll:true});}
      return;
    }
    if(held(f,meeting))return;
    if(cmd==='edit'){
      editing=structuredClone(f);error.textContent='';render();
      groups.querySelector('[name=statement]')?.focus({preventScroll:true});return;
    }
    if(cmd==='keep_open'&&!f.evidence_current){editing=structuredClone(f);render();return;}
    if(['confirm','keep_open','reject'].includes(cmd))submit(f,{action:cmd==='confirm'?'approve':cmd,revision:f.revision,evidence_token:f.evidence_token});
  };
  root.onsubmit=e=>{
    e.preventDefault();
    const f=editing,form=e.target;
    if(!f||busy||form.querySelector('[type=submit]').disabled)return;
    const data=new FormData(form);
    const payload={action:'edit',revision:f.revision,evidence_token:f.evidence_token,kind:data.get('kind'),statement:editedFindingStatement(f,data.get('statement')),
      speaker_names:Object.fromEntries(findingSpeakers(f).flatMap((s,i)=>s.ids.map(id=>[id,data.get('speaker_'+i)?.trim()||''])))};
    if(f.details?.resolved&&payload.kind==='unresolved_question')payload.answer=data.get('answer')?.trim()||null;
    if(payload.kind==='action_item'){
      payload.owner=data.get('owner')?.trim()||null;payload.deadline_text=data.get('deadline_text')?.trim()||null;
      payload.deadline=payload.deadline_text===(f.details?.deadline_text||f.details?.deadline||null)?f.details?.deadline||null:null;
    }
    submit(f,payload);
  };
  return {render,setActions(rows){actions=new Map(rows.map(x=>[x.id,x]));render();},
    clearFilter(){filtered=false;render();},focusTarget(id){const r=selectRow(id);return r?.querySelector('[data-ticket]')||r;},
    reveal(id){filtered=false;render();const r=selectRow(id);if(r){const archive=r.closest('.result-archive');if(archive)archive.open=true;r.focus({preventScroll:true});r.scrollIntoView({block:'center'});}},
    dispose(){disposed=true;filter.onclick=null;root.onclick=null;root.onsubmit=null;}};
}
