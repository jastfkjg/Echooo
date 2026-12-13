import {escapeJira as esc} from './jira-connections.js';

import {dateLabel,ticketFacts,ticketLink} from './jira-meeting.js';

function rowHTML(item) {
  let outcome='',action='';
  if(item.status==='local'){
    action='<button class="btn" type="button" data-review-inline>Review action →</button>';
  } else if(item.status==='applied'){
    const label=item.target==='create'?'Jira ticket created':item.edited?'Jira ticket updated':'Jira ticket linked';
    outcome=`<span class="inline-action-receipt"><span aria-hidden="true">✓</span> ${label}</span>`;
    action=ticketLink(item.ticket);
  } else if(item.status==='ready'){
    action='<button class="btn" type="button" data-review-inline>Review Jira draft →</button>';
  } else {
    const label=item.status==='skipped'?'Kept in Echooo':item.status==='sending'?'Sending to Jira…':'Jira delivery unconfirmed';
    if(item.status!=='skipped')action='<button class="btn" type="button" data-review-inline>Check delivery</button>';
    outcome=`<span class="inline-action-outcome">${label}</span>`;
  }
  const facts=item.ticket && item.status==='applied'?ticketFacts(item.ticket):
    [['Owner',item.owner],['Due',dateLabel(item.due)]].filter(([,value])=>value);
  return `<article class="inline-action" data-item="${esc(item.id)}" tabindex="-1"><div><h3>${esc(item.title)}</h3>
    <div class="inline-action-facts">${facts.map(([key,value])=>`<span>${key} <b>${esc(value)}</b></span>`).join('')}</div>
    ${outcome}</div>${action}</article>`;
}

export function mountInlineActions(root,{api,base,getPanel,openDraft,openFinding,onRows=()=>{},onError=()=>{}}){
  let items=[],expanded=false,signature=null,version=0,lastQuery=0,markup='',scope;
  const body=root.querySelector('[data-items]'), title=root.querySelector('h2');
  function render(){
    root.hidden=getPanel()!=='transcript'||!items.length;
    title.textContent=items.length>1?'Action items':'Action item';
    const rows=expanded?items:items.slice(0,1);
    const html=rows.map(rowHTML).join('')+(items.length>1?`<button class="meeting-text-button inline-action-more" type="button" data-expand aria-expanded="${expanded}">${expanded?'Show fewer action items':'View all '+items.length+' action items'}</button>`:'');
    if(markup===html)return;
    const focus=body.contains(document.activeElement)?document.activeElement:null;
    const focusedId=focus?.closest('[data-item]')?.dataset.item;
    const wasToggle=focus?.hasAttribute('data-expand');
    body.innerHTML=html;
    markup=html;
    if(wasToggle)body.querySelector('[data-expand]')?.focus({preventScroll:true});
    else if(focusedId)focusTarget(focusedId)?.focus({preventScroll:true});
  }
  function focusTarget(id){
    if(!id)return null;
    const row=body.querySelector('[data-item="'+CSS.escape(id)+'"]');
    return row?.querySelector('button,a')||row;
  }
  async function update(meeting){
    const destination=JSON.stringify([meeting.knowledge?.project_id,meeting.followups?.jira_review_scope]);
    if(scope!==destination){
      // Drop the old project's previews immediately, even if the replacement request fails.
      if(scope!==undefined){items=[];expanded=false;onRows(items,false);}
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
    Object.assign(item,{status:change.status,ticket:change.result,target:change.draft.target,edited:Boolean(Object.keys(change.draft.fields||{}).length)});
    onRows(items);render();
    root.querySelector('[data-action-status]').textContent=change.status==='applied'?'Saved in Jira as '+change.result.key+'.':'Action kept in Echooo.';
  }
  root.onclick=e=>{
    const el=e.target.closest('button');
    if(!el)return;
    if(el.hasAttribute('data-expand')){expanded=!expanded;render();return;}
    if(el.hasAttribute('data-review-inline')){
      const id=el.closest('[data-item]').dataset.item;
      if(items.find(item=>item.id===id)?.status==='local')openFinding(id);
      else openDraft(id,el);
    }
  };
  return {update,apply,focusTarget,invalidate(){signature=null;++version;}};
}
