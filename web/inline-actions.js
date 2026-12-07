import {escapeJira as esc} from './jira-connections.js';

const dueFormat = new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
function dueLabel(value) {
  const date=/^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value+'T00:00:00Z');
  return date && Number.isFinite(date.getTime()) ? dueFormat.format(date) : value;
}

function rowHTML(item) {
  let outcome='',action='';
  if(item.status==='applied'){
    const label=item.target==='create'?'Jira ticket created':item.edited?'Jira ticket updated':'Jira ticket linked';
    outcome=`<span class="inline-action-receipt"><span aria-hidden="true">✓</span> ${label} · <b>${esc(item.ticket.key)}</b></span>`;
    action=`<a class="btn" data-ticket href="${esc(item.ticket.url)}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(item.ticket.key)} in Jira">Open in Jira ↗</a>`;
  } else if(item.status==='ready'){
    action='<button class="btn" type="button" data-review-inline>Review Jira draft →</button>';
  } else {
    const label=item.status==='skipped'?'Kept in Echooo':item.status==='sending'?'Sending to Jira…':'Jira delivery unconfirmed';
    outcome=`<span class="inline-action-outcome">${label}</span>`;
  }
  return `<article class="inline-action" data-item="${esc(item.id)}" tabindex="-1"><div><h3>${esc(item.title)}</h3>
    <div class="inline-action-facts">${item.owner?`<span>Owner <b>${esc(item.owner)}</b></span>`:''}
      ${item.due?`<span>Due <b>${esc(dueLabel(item.due))}</b></span>`:''}</div>${outcome}</div>${action}</article>`;
}

export function mountInlineActions(root,{api,base,getPanel,openDraft,onRows=()=>{}}){
  let items=[],expanded=false,signature=null,version=0,lastQuery=0,markup='';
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
    render();

    const next=JSON.stringify([meeting.knowledge?.project_id,meeting.finding_progress?.phase,meeting.finding_progress?.updating_recordings,
      (meeting.findings||[]).map(f=>[f.id,f.revision,f.evidence_current,f.superseded,f.replacement_pending])]);
    if(next===signature && Date.now()-lastQuery<8000)return;
    signature=next;lastQuery=Date.now();
    const request=++version;
    try{
      const entries=await api(base+'/action-inbox/surface');
      if(request===version && root.isConnected){items=entries;onRows(items);render();}
    }catch{if(request===version)signature=null;}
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
    if(el.hasAttribute('data-review-inline'))openDraft(el.closest('[data-item]').dataset.item,el);
  };
  return {update,apply,focusTarget,invalidate(){signature=null;++version;}};
}
