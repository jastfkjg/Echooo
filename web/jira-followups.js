import {escapeJira as esc} from './jira-connections.js';
import {evidence, ticketLink} from './jira-meeting.js';

const verifying=item=>['sending','uncertain'].includes(item.state);
const retryable=item=>['suggested','failed'].includes(item.state);
const sourceScope=e=>e.recording_id||'notes';
const inScope=(item,scope)=>!scope || item.evidence.some(e=>sourceScope(e)===scope)
  || (!item.evidence.length && (verifying(item)||item.state==='posted'));
const button=(action,label,style='meeting-text-button')=>
  `<button type="button" class="${style}" data-jf="${action}">${label}</button>`;
const working={post:'Posting…',dismiss:'Dismissing…',check:'Checking…',retry:'Checking…'};
const heading=(label,count)=>`<h2>${label}${count>1?` <small>${count}</small>`:''}</h2>`;

function jiraLink(item,comment=false){
  try{
    const site=new URL(item.url);
    if(site.protocol!=='https:')return comment?'':esc(item.key);
    if(comment && item.comment_url && new URL(item.comment_url).origin===site.origin){
      return `<a href="${esc(item.comment_url)}" target="_blank" rel="noopener noreferrer" class="jf-comment-link">View comment ↗</a>`;
    }
  }catch{return comment?'':esc(item.key);}
  return comment?'':ticketLink(item,true);
}

function row(item,ended){
  const posted=item.state==='posted';
  const source=item.evidence.length?button('source','View evidence'):'';
  const meta=`<div class="jf-meta">${jiraLink(item)}<span>${esc(item.status)}</span></div>`;
  const title=`<p class="jf-title">${esc(item.summary)}</p>`;
  const id=esc(item.id);
  if(!ended)return `<article data-jf-id="${id}">${meta}${title}
    <p class="jf-question">${esc(item.question)}</p>
    <div class="jf-actions">${button('copy','Copy question')}${source}${button('dismiss','Dismiss')}</div></article>`;
  const action=posted?jiraLink(item,true):verifying(item)?button('check','Check delivery','btn'):button('review','Review update','btn');
  const message=posted?'Comment posted':item.message||(verifying(item)?'Delivery unconfirmed.':item.state==='failed'?'Comment not posted.':'');
  return `<article data-jf-id="${id}"><div class="jf-content">
    ${meta}${title}${!posted&&item.update?`<p class="jf-preview">${esc(item.update)}</p>`:''}
    <div class="jf-actions">${message?`<span class="${posted?'jf-posted':'jf-warning'}">${esc(message)}</span>`:''}${source}</div>
    </div>${action}</article>`;
}

export function followupContent(data,ended,scope){
  if(!data || data.phase==='disabled')return {live:'',summary:''};
  const items=(data.items||[]).filter(item=>ended?verifying(item)||item.state==='posted'||(retryable(item)&&item.update):
    item.state==='suggested'&&item.question);
  const error=data.phase==='error'?`<div class="jf-error" role="status">${esc(data.error||'Jira follow-ups are unavailable.')} ${button('retry','Try again')}</div>`:'';
  if(!ended){
    const more=items.length>1?`<details><summary>More follow-ups · ${items.length-1}</summary>${items.slice(1).map(i=>row(i,false)).join('')}</details>`:'';
    const content=items.length?row(items[0],false)+more:'';
    return {live:content||error?heading('Jira follow-up',items.length)+content+error:'',summary:''};
  }
  const pending=items.filter(i=>i.state!=='posted');
  const target=pending.find(i=>inScope(i,scope))||pending[0];
  const selected=items.filter(i=>inScope(i,scope));
  const summary=selected.length||error?heading('Jira updates',selected.length)+selected.map(i=>row(i,true)).join('')+error:'';
  return {summary,live:target?button('summary',`Review Jira updates · ${pending.length}`,'btn'):'',
    recording:target && (scope&&inScope(target,scope)?scope:sourceScope(target.evidence[0]||{}))};
}

export function reviewContent(item,text){
  const verify=verifying(item);
  return `<header class="ar-head"><div><p>Jira · ${esc(item.key)}</p>
    <h2 id="jf-review-title" tabindex="-1">${verify?'Check delivery':'Review Jira update'}</h2></div>
    <button type="button" aria-label="Close review" data-jf="close">×</button></header>
    <div class="ar-body"><div class="ar-line">${jiraLink(item)}<span>${esc(item.status)}</span></div>
    <h3>${esc(item.summary)}</h3>
    <div class="form-field"><label for="jf-comment">Comment</label>
    <textarea id="jf-comment" rows="6" maxlength="2000" aria-describedby="jf-visibility" ${verify?'readonly':'required'}>${esc(text)}</textarea>
    <small id="jf-visibility">Visible to everyone who can view ${esc(item.key)} in Jira.</small></div>
    ${item.evidence.length?evidence(item):''}</div>
    <footer class="ar-footer" aria-live="polite"><p class="meeting-warning" role="alert">${esc(item.message||(verify?'Delivery unconfirmed. Check before continuing.':''))}</p>
    <div>${verify?button('close','Close','btn subtle')+button('check','Check delivery','btn primary'):
      button('dismiss','Dismiss','btn subtle')+button('post','Post comment','btn primary')}</div></footer>`;
}

export function mountJiraFollowups(liveRoot,summaryRoot,{api,base,showSource,toast,getScope,openSummary,refresh}){
  const roots=[liveRoot,summaryRoot], path=base+'/jira/followups';
  const panel=document.createElement('dialog');
  panel.className='action-review-sheet jf-review';
  panel.setAttribute('aria-labelledby','jf-review-title');
  document.body.append(panel);
  const drafts=new Map(), latest=new Map();
  let data,ended=false,recording,review=null,disposed=false,busy=null;
  const find=id=>data?.items.find(i=>i.id===id);
  function paint(root,html){
    root.hidden=!html;
    if(root._jiraHTML===html)return;
    const focus=root.contains(document.activeElement)?document.activeElement:null;
    const id=focus?.closest('[data-jf-id]')?.dataset.jfId;
    const expanded=root.querySelector('details')?.open;
    root.innerHTML=html;
    root._jiraHTML=html;
    const extra=root.querySelector('details');
    if(extra&&expanded)extra.open=true;
    if(focus){
      const next=[...root.querySelectorAll('[data-jf-id]')].find(r=>r.dataset.jfId===id);
      const action=focus.dataset.jf;
      const target=action?next?.querySelector(`[data-jf="${action}"]`):next?.querySelector('a');
      (target||next?.querySelector('a')||root.querySelector('summary,button,a'))?.focus({preventScroll:true});
    }
  }
  function lock(){
    for(const root of [...roots,panel]){
      root.setAttribute('aria-busy',String(!!busy));
      for(const b of root.querySelectorAll('button[data-jf]')){
        b.disabled=!!busy;
        if(busy?.action===b.dataset.jf && (root===panel||busy.id===b.closest('[data-jf-id]')?.dataset.jfId)){
          b.dataset.original??=b.textContent;
          b.textContent=working[busy.action];
        }else if(b.dataset.original){
          b.textContent=b.dataset.original;
          delete b.dataset.original;
        }
      }
    }
    const field=panel.querySelector('textarea');
    if(field){
      field.disabled=!!busy;
      const submit=panel.querySelector('[data-jf="post"]');
      if(submit)submit.disabled=!!busy||!field.value.trim()||field.value.length>2000;
    }
  }
  function draw(){
    const content=followupContent(data,ended,getScope());
    recording=content.recording;
    paint(liveRoot,content.live);
    paint(summaryRoot,content.summary);
    lock();
  }
  function close(){
    const id=review?.id;
    review=null;
    panel.close();
    panel.innerHTML='';
    const row=[...summaryRoot.querySelectorAll('[data-jf-id]')].find(r=>r.dataset.jfId===id);
    (row?.querySelector('[data-jf="review"],[data-jf="check"]')||row?.querySelector('a'))?.focus({preventScroll:true});
  }
  function showReview(item){
    review=item;
    const draft=drafts.get(item.id);
    const text=draft?.revision===item.revision?draft.text:item.update;
    panel.innerHTML=reviewContent(item,text);
    if(!panel.open)panel.showModal();
    panel.querySelector('h2').focus({preventScroll:true});
    lock();
  }
  function validateReview(){
    if(review&&!busy){
      const item=find(review.id);
      if(!ended||!item||item.revision!==review.revision||item.state!==review.state||
          item.url!==review.url||data.phase==='disabled'||!inScope(item,getScope())){
        close();
        toast('Jira follow-ups changed. Review the latest details.');
      }
    }
  }
  function render(meeting){
    if(disposed)return;
    ended=meeting.status==='ended';
    const next=meeting.jira_followups;
    // A meeting refresh can begin before a comment or dismissal completes.
    data=next&&{...next,items:(next.items||[]).map(item=>{
      const saved=latest.get(item.id);
      if(saved&&(saved.revision>item.revision||saved.revision===item.revision&&saved.lostResponse))return saved;
      latest.set(item.id,item);
      return item;
    })};
    draw();
    validateReview();
  }
  function accept(result,text){
    const current=find(result.id);
    if(!current||current.revision>result.revision)return;
    latest.set(result.id,result);
    data.items=data.items.map(i=>i.id===result.id?result:i);
    if(result.state==='failed'||verifying(result)){
      const previous=drafts.get(result.id);
      const retained=text??(previous?.revision===current.revision?previous.text:null);
      if(retained)drafts.set(result.id,{revision:result.revision,text:retained});
      if(panel.open)showReview(result);
      else if(result.message)toast(result.message);
    }else{
      drafts.delete(result.id);
      draw();
      if(panel.open)close();
      toast(result.state==='posted'?`Comment posted to ${result.key}.`:'Suggestion dismissed.');
    }
  }
  async function reload(){
    try{await refresh();}
    catch{if(!disposed)toast('Could not refresh the meeting. Check the latest status before continuing.');}
  }
  function warn(message){
    if(panel.open)panel.querySelector('[role="alert"]').textContent=message;
    else toast(message);
  }
  async function perform(action,item){
    if(busy||disposed)return;
    if(action==='summary'){openSummary(recording);return;}
    if(action==='source'){
      showSource({text:ended?item.update||item.summary:item.question,evidence_ids:item.evidence.map(e=>e.utterance_id)});
      return;
    }
    if(action==='copy'){
      try{await navigator.clipboard.writeText(item.question);if(!disposed)toast('Question copied.');}
      catch{if(!disposed)toast('Select the question and copy it manually.');}
      return;
    }
    if(action==='review'){showReview(item);return;}
    if(action==='close'){close();return;}
    if(action==='post'&&(!review||!ended||!retryable(item)))return;
    if(action==='check'&&!verifying(item))return;
    if(action==='dismiss'&&!retryable(item))return;
    const text=action==='post'?panel.querySelector('textarea').value.trim():null;
    if(action==='post'&&(!text||text.length>2000))return;
    busy={action,id:item?.id};
    lock();
    try{
      if(action==='retry'){
        await api(path+'/check','POST');
        if(!disposed)toast('Checking Jira follow-ups…');
      }else{
        const result=await api(path+'/'+encodeURIComponent(item.id),'POST',
          {action,revision:item.revision,...(text?{text}:{})});
        if(!disposed)accept(result,text);
      }
    }catch(e){
      if(disposed)return;
      if(e.status===409){
        if(action==='check'&&item.lostResponse)latest.delete(item.id);
        if(panel.open)close();
        toast('Jira follow-ups changed. Review the latest details.');
      }else if(action==='post'&&(!e.status||e.status>=500)){
        accept({...item,state:'uncertain',update:text,lostResponse:true,
          message:'Delivery unconfirmed. Check whether Jira received this comment.'},text);
      }else warn(e.message||'Could not complete the request. Check Jira before trying again.');
    }finally{
      busy=null;
      if(!disposed){draw();validateReview();await reload();}
    }
  }
  function click(e){
    const button=e.target.closest('button[data-jf]');
    if(!button||button.disabled||disposed)return;
    const item=panel.contains(button)?review:find(button.closest('[data-jf-id]')?.dataset.jfId);
    if(!item&&!['retry','summary'].includes(button.dataset.jf))return;
    perform(button.dataset.jf,item);
  }
  for(const root of [...roots,panel])root.onclick=click;
  panel.oninput=e=>{
    if(review&&e.target.matches('textarea')){
      drafts.set(review.id,{revision:review.revision,text:e.target.value});
      lock();
    }
  };
  panel.oncancel=e=>{e.preventDefault();if(!busy)close();};
  return {render,dispose(){
    disposed=true;
    for(const root of [...roots,panel])root.onclick=null;
    panel.oncancel=panel.oninput=null;
    panel.close();panel.remove();
    latest.clear();drafts.clear();
  }};
}
