import {escapeJira as esc} from './jira-connections.js';
import {dateLabel,ticketFacts,ticketLink} from './jira-meeting.js';

const mark='<svg class="jira-mark" viewBox="0 0 24 24" aria-hidden="true"><path fill="#1558ce" d="M2 13h10v10a4.8 4.8 0 0 1-4.8-4.8v-.4h-.4A4.8 4.8 0 0 1 2 13Z"/><path fill="#1969ea" d="M6 7.5h11v11a5 5 0 0 1-5-5v-1h-1a5 5 0 0 1-5-5Z"/><path fill="#2684ff" d="M10 2h12v12a5 5 0 0 1-5-5V7h-2a5 5 0 0 1-5-5Z"/></svg>';
const needsReview=item=>!['applied','skipped'].includes(item.status);
const outcome=item=>item.target==='create'?'Created in Jira':item.edited?'Updated in Jira':'Linked to Jira';
const summary=item=>item.ticket.snapshot&&item.ticket.summary||item.title;

function ticketHeader(ticket){
  const status=ticket.snapshot&&!ticket.unknown_fields?.includes('status')&&ticket.status;
  return `<div class="inline-ticket-header"><span>${mark} Jira · ${ticketLink(ticket,true)}</span>
    ${status?`<span class="inline-ticket-state" data-category="${esc(ticket.category)}">${esc(status)}</span>`:''}</div>`;
}

const personIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>';
const dateIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18"/></svg>';

function ticketRow(item,recent){
  const notice=recent?`<div class="inline-action-receipt"><strong><span aria-hidden="true">✓</span> ${outcome(item)}</strong>Just now</div>`:'';
  const fields=recent?`<div class="inline-ticket-facts">${ticketFacts(item.ticket).map(([k,v],i)=>`<span>${item.ticket.snapshot?(i?dateIcon:personIcon):''}<span class="sr-only">${k} </span>${esc(v)}</span>`).join('')}</div>`:'';
  return `<div class="inline-ticket${recent?' recent':''}">${notice}
    ${ticketHeader(item.ticket)}
    <h3><button type="button" data-ticket-details aria-haspopup="dialog" title="View ticket details">${esc(summary(item))}</button></h3>
    ${fields}</div>`;
}

function detailHTML(item,hasSource){
  const ticket=item.ticket;
  const fields=[['Project',item.project_name],['Issue type',item.issue_type],...ticketFacts(ticket)].filter(([,v])=>v);
  return `<div class="ticket-detail-top">${ticketHeader(ticket)}<button type="button" data-close aria-label="Close ticket details">×</button></div>
    <h2 id="ticket-detail-title">${esc(summary(item))}</h2>
    <strong>✓ ${outcome(item)}</strong>
    <dl>${fields.map(([k,v])=>`<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    <section><h3>Meeting action</h3>${esc(item.title)}
      ${item.due?`<p>Meeting deadline · ${esc(dateLabel(item.due))}</p>`:''}</section>
    <footer>${hasSource?'<button class="meeting-text-button" type="button" data-source>Go to transcript</button>':''}
      <a class="btn primary" href="${esc(ticket.url)}" target="_blank" rel="noopener noreferrer">Open in Jira ↗</a></footer>`;
}

function rowHTML(item,recent){
  const row=`<article class="inline-action" data-item="${esc(item.id)}" tabindex="-1">`;
  if(item.status==='applied')return row+ticketRow(item,recent)+'</article>';
  const label={local:'Review action →',ready:'Review Jira draft →',skipped:'Kept in Echooo'}[item.status];
  const action=item.status==='skipped'?`<span>${label}</span>`:
    `<button class="btn" type="button" data-review-inline>${label||'Check delivery'}</button>`;
  const meta=label?[item.owner,dateLabel(item.due)].filter(Boolean).join(' · '):
    item.status==='sending'?'Sending to Jira…':'Jira delivery unconfirmed';
  return row+`<h3>${esc(item.preview?.summary||item.title)}</h3>
    <div class="inline-action-facts"><span>${esc(meta)}</span>${action}</div></article>`;
}

export function mountInlineActions(root,{api,base,getPanel,openDraft,openFinding,openSource,onRows=()=>{},onError=()=>{}}){
  let items=[],expanded=false,signature=null,version=0,lastQuery=0,markup='',scope;
  let folded=false,pinned=null,recent=false,timer,dialog,findings=[];
  const body=root.querySelector('[data-items]'), toggle=root.querySelector('[data-toggle-actions]');
  function render(){
    root.hidden=getPanel()!=='transcript'||!items.length;
    body.hidden=folded;
    toggle.ariaExpanded=String(!folded);
    const pending=items.filter(needsReview);
    root.querySelector('[data-action-count]').textContent=items.length;
    root.querySelector('[data-review-count]').textContent=pending.length?pending.length+' to review':'';
    const ordered=[...pending,...items.filter(item=>!needsReview(item))];
    const index=ordered.findIndex(item=>item.id===pinned&&item.status==='applied');
    if(index>0)ordered.unshift(...ordered.splice(index,1));
    const rows=expanded?ordered:ordered.slice(0,2);
    const more=items.length-2;
    const html=rows.map(item=>rowHTML(item,recent&&item.id===pinned)).join('')+(more>0?
      `<button class="meeting-text-button inline-action-more" type="button" data-expand aria-expanded="${expanded}">${expanded?'Show fewer':'View '+more+' more action'+(more===1?'':'s')} <span aria-hidden="true">${expanded?'⌃':'›'}</span></button>`:'');
    if(markup===html)return;
    const focus=body.contains(document.activeElement)?document.activeElement:null;
    const focusedId=focus?.closest('[data-item]')?.dataset.item;
    const wasDetails=focus?.hasAttribute('data-ticket-details');
    const wasToggle=focus?.hasAttribute('data-expand');
    body.innerHTML=html;
    markup=html;
    if(wasToggle)body.querySelector('[data-expand]')?.focus({preventScroll:true});
    else if(focusedId)focusTarget(focusedId,wasDetails)?.focus({preventScroll:true});
  }
  function focusTarget(id,details=false){
    if(!id)return null;
    const row=body.querySelector('[data-item="'+CSS.escape(id)+'"]');
    return row?.querySelector(details?'[data-ticket-details]':'button,a')||row;
  }
  function inspect(item){
    const source=findings.find(f=>f.id===item.id&&f.evidence_current)?.evidence?.[0]?.utterance_id;
    dialog=document.createElement('dialog');
    dialog.className='ticket-detail';
    dialog.setAttribute('aria-labelledby','ticket-detail-title');
    dialog.innerHTML=detailHTML(item,source&&openSource);
    document.body.append(dialog);
    dialog.querySelector('[data-close]').onclick=()=>dialog.close();
    if(source&&openSource)dialog.querySelector('[data-source]').onclick=()=>{dialog.close();openSource(source);};
    dialog.onclose=e=>e.target.remove();
    dialog.showModal();
  }
  function clearReceipt(){
    clearTimeout(timer);
    pinned=null;recent=false;
    dialog?.close();
  }
  async function update(meeting){
    findings=meeting.findings||[];
    const destination=JSON.stringify([meeting.knowledge?.project_id,meeting.followups?.jira_review_scope]);
    if(scope!==destination){
      // Drop the old project's previews immediately, even if the replacement request fails.
      if(scope!==undefined){clearReceipt();items=[];folded=expanded=false;onRows(items,false);}
      scope=destination;
      signature=null;
    }
    render();

    const next=JSON.stringify([meeting.status,meeting.finding_progress?.phase,meeting.finding_progress?.updating_recordings,
      (meeting.findings||[]).map(f=>[f.id,f.revision,f.review_paused,f.evidence_current,f.superseded,f.replacement_pending])]);
    if(next===signature && Date.now()-lastQuery<8000)return;
    signature=next;lastQuery=Date.now();
    const request=++version;
    try{
      const entries=await api(base+'/action-inbox/surface');
      if(request===version && root.isConnected){
        // Unbound meetings still have reviewable actions, but no Jira queue.
        const local=meeting.followups?.jira_review_scope ? [] : (meeting.findings||[])
          .filter(f=>f.kind==='action_item' && f.status==='provisional' && !f.review_paused &&
            f.evidence_current && !f.superseded && !f.replacement_pending && !entries.some(e=>e.id===f.id))
          .reverse().map(f=>({id:f.id,title:f.statement,status:'local',owner:f.details?.owner,
            due:f.details?.deadline||f.details?.deadline_text}));
        if(pinned&&!recent){
          const previous=new Set(items.filter(needsReview).map(item=>item.id));
          if(entries.some(entry=>needsReview(entry)&&!previous.has(entry.id)))pinned=null;
        }
        items=[...local,...entries];
        onRows(entries,true);
        render();
      }
    }catch{
      if(request===version && root.isConnected){signature=null;onError();}
    }
  }
  function apply(change){
    if(!change)return;
    ++version;
    signature=null;
    const item=items.find(item=>item.id===change.finding_id);
    if(!item)return;
    const draft=change.draft;
    Object.assign(item,{status:change.status,ticket:change.result,target:draft.target,
      edited:Boolean(Object.keys(draft.fields||{}).length),preview:null,
      project_name:draft.target==='create'?draft.project?.name:null,issue_type:draft.target==='create'?draft.issue_type:null});
    if(change.status==='applied'&&getPanel()==='transcript'){
      clearReceipt();
      pinned=item.id;recent=true;folded=false;
      timer=setTimeout(()=>{recent=false;render();},6000);
    }
    onRows(items);render();
    // If review started deep in the expanded list, reveal the receipt inside the rail only.
    if(recent&&item.id===pinned){
      const rail=root.closest?.('.meeting-agent-work');
      const receipt=body.querySelector?.('.recent');
      if(rail&&receipt&&rail.scrollHeight>rail.clientHeight){
        const bounds=rail.getBoundingClientRect(),rect=receipt.getBoundingClientRect();
        if(rect.top<bounds.top||rect.bottom>bounds.bottom)rail.scrollTop+=rect.top-bounds.top-44;
      }
    }
    root.querySelector('[data-action-status]').textContent=change.status==='applied'?'Saved in Jira as '+change.result.key+'.':'Action kept in Echooo.';
  }
  root.onclick=e=>{
    const el=e.target.closest('button');
    if(!el)return;
    if(el.hasAttribute('data-toggle-actions')){folded=!folded;render();return;}
    if(el.hasAttribute('data-ticket-details')){
      inspect(items.find(item=>item.id===el.closest('[data-item]').dataset.item));
      return;
    }
    if(el.hasAttribute('data-expand')){expanded=!expanded;render();return;}
    if(el.hasAttribute('data-review-inline')){
      const id=el.closest('[data-item]').dataset.item;
      if(items.find(item=>item.id===id)?.status==='local')openFinding(id);
      else openDraft(id,el);
    }
  };
  return {update,apply,focusTarget,dispose(){++version;clearReceipt();dialog?.remove();},invalidate(){signature=null;++version;}};
}
