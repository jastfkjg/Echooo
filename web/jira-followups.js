import {escapeJira as esc} from './jira-connections.js';
import {commentDrafts} from './jira-comment-drafts.js';
import {button, followupContent, isPending, jiraLink, reviewContent, retryable, verifying} from './jira-followup-content.js?v=3';
export {followupContent, reviewContent};

const working={post:'Posting…',dismiss:'Dismissing…',check:'Checking…',refresh:'Checking…',
  retry:'Checking…',stop:'Checking…',asked:'Saving…',wrong_ticket:'Saving…'};

export function mountJiraFollowups(liveRoot,summaryRoot,{
  api,base,ownerId,showSource,toast,refresh,recordingLabel,onCount=()=>{},reviewGroup,mobile,trigger
}){
  const roots=[liveRoot,summaryRoot], path=base+'/jira/followups';
  const panel=document.createElement('dialog');
  panel.className='action-review-sheet jf-review';
  panel.setAttribute('aria-labelledby','jf-review-title');
  document.body.append(panel);
  const drafts=commentDrafts(ownerId,base), latest=new Map();
  let data,ended=false,actions=[],review=null,disposed=false,busy=null,origins=false,waiting=false;
  const find=id=>data?.items.find(i=>i.id===id);
  const confirmed=()=>panel.querySelector('[data-checked]')?.checked;
  const reviewed=()=>panel.querySelector('[data-reviewed]')?.checked!==false;
  function paint(root,html){
    root.hidden=!html;
    if(root._jiraHTML===html)return;
    const focus=root.contains(document.activeElement)?document.activeElement:null;
    const rowSelector='[data-jf-id],[data-jf-action-id]';
    const rowId=row=>row?.dataset.jfId||row?.dataset.jfActionId;
    const id=rowId(focus?.closest(rowSelector));
    const sections=[':scope > details:not([class])','.jf-receipts','.jf-overflow'];
    const expanded=sections.filter(selector=>root.querySelector(selector)?.open);
    root.innerHTML=html;
    root._jiraHTML=html;
    for(const selector of expanded){
      const extra=root.querySelector(selector);
      if(extra)extra.open=true;
    }
    if(focus){
      const next=[...root.querySelectorAll(rowSelector)].find(r=>rowId(r)===id);
      const action=focus.dataset.jf;
      const target=action?next?.querySelector(`[data-jf="${action}"]`):next?.querySelector('a');
      const option=focus.closest('.jf-options,.jf-exclude');
      const fallback=option?next?.querySelector('.jf-options summary'):target;
      (fallback||next?.querySelector('a')||root.querySelector('summary,button,a'))?.focus({preventScroll:true});
    }
  }
  function lock(){
    for(const root of [...roots,panel]){
      root.setAttribute('aria-busy',String(!!busy));
      for(const b of root.querySelectorAll('button[data-jf]')){
        b.disabled=!!busy||(['retry','stop'].includes(b.dataset.jf)&&!confirmed());
        if(busy?.action===b.dataset.jf && (root===panel||busy.id===b.closest('[data-jf-id]')?.dataset.jfId)){
          b.dataset.original??=b.innerHTML;
          b.textContent=working[busy.action];
        }else if(b.dataset.original){
          b.innerHTML=b.dataset.original;
          delete b.dataset.original;
        }
      }
    }
    const field=panel.querySelector('textarea');
    if(field){
      field.disabled=!!busy;
      const submit=panel.querySelector('[data-jf="post"]');
      if(submit)submit.disabled=!!busy||!reviewed()||!field.value.trim()||field.value.length>2000;
    }
  }
  function draw(){
    const content=followupContent(data,ended,actions,origins?recordingLabel:null,drafts.get);
    paint(liveRoot,content.live);
    paint(summaryRoot,content.summary);
    if(trigger){
      trigger.hidden=!content.live;
      trigger.textContent=content.questions?`${content.questions} follow-up${content.questions===1?'':'s'}`:'Check Jira';
      if(!content.live&&mobile.open)mobile.close();
    }
    onCount(content.pending);
    lock();
  }
  function close(){
    const id=review?.id;
    review=null;
    waiting=false;
    panel.close();
    panel.innerHTML='';
    if(id)draw();
    const row=[...summaryRoot.querySelectorAll('[data-jf-id]')].find(r=>r.dataset.jfId===id);
    (row?.querySelector('button[data-jf="review"],a')||summaryRoot.querySelector('button,summary'))?.focus({preventScroll:true});
  }
  function showReview(item){
    review=item;
    waiting=false;
    const draft=verifying(item)?null:drafts.get(item);
    const pending=actions.length+data.items.filter(isPending).length;
    panel.innerHTML=reviewContent(item,draft?.text??item.update,!!draft&&draft.revision!==item.revision,pending);
    if(!panel.open)panel.showModal();
    panel.querySelector('h2').focus({preventScroll:true});
    lock();
  }
  function keepDraft(){
    const draft=drafts.get(review);
    if(!draft){close();return;}
    // A ticket may have closed or lost its source. Do not leave stale write controls active.
    waiting=true;
    panel.innerHTML=`<header class="ar-head"><h2 id="jf-review-title" tabindex="-1">Suggestion changed</h2>
      <button type="button" aria-label="Close review" data-jf="close">×</button></header>
      <div class="ar-body"><p role="status">This version can no longer be posted. You can still copy your draft.</p>
      <textarea readonly aria-label="Your draft">${esc(draft.text)}</textarea></div>
      <footer class="ar-footer"><div>${button('close','Close','btn')}</div></footer>`;
    panel.querySelector('h2').focus({preventScroll:true});
  }
  function validateReview(){
    if(!review||busy)return;
    const item=find(review.id);
    if(!ended||!item||item.url!==review.url||data.phase==='disabled'){
      if(!waiting)keepDraft();
    }else if(item.state==='posted' && (verifying(review)||drafts.get(review)?.text.trim()===item.update)){
      // A meeting refresh can deliver the receipt after the POST response was lost.
      accept(item);
    }else if(item.revision!==review.revision||item.state!==review.state||item.blocked!==review.blocked||
             item.can_retry!==review.can_retry||item.checked!==review.checked){
      if(isPending(item))showReview(item);
      else if(!waiting)keepDraft();
    }
  }
  function render(meeting){
    if(disposed)return;
    ended=meeting.status==='ended';
    origins=meeting.recordings?.length>1||meeting.recordings?.length&&meeting.utterances?.some(u=>!u.recording_id);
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
  function nextReview(){
    const next=data?.items.find(verifying)||(!actions.some(a=>a.status!=='ready')&&data?.items.find(isPending));
    if(next){showReview(next);return;}
    close();
    summaryRoot.querySelector('[data-jf="verify_actions"],[data-jf="actions"]')?.click();
  }
  function accept(result,text){
    const current=find(result.id);
    if(!current||current.revision>result.revision)return;
    latest.set(result.id,result);
    data.items=data.items.map(i=>i.id===result.id?result:i);
    if(result.state==='failed'||verifying(result)){
      if(result.state==='failed')drafts.save(result,text??result.update);
      if(panel.open)showReview(result);
      else if(result.message)toast(result.message);
      return;
    }
    drafts.save(result,null);
    draw();
    const message=({posted:`Comment posted to ${result.key}.`,asked:'Marked as asked.',
      wrong_ticket:'Ticket excluded from this meeting’s follow-ups.',stopped:'Delivery tracking stopped.'})[result.state]||'Suggestion dismissed.';
    if(panel.open&&(data.items.some(isPending)||actions.length)){
      review=null;
      panel.innerHTML=`<header class="ar-head"><h2 id="jf-review-title" tabindex="-1">${esc(message)}</h2></header>
        <div class="ar-body">${result.state==='posted'?jiraLink(result,true):''}</div>
        <footer class="ar-footer"><div>${button('close','Done','btn subtle')}${button('next','Review next item','btn primary')}</div></footer>`;
      panel.querySelector('h2').focus({preventScroll:true});
    }else{
      if(panel.open)close();
      toast(message);
    }
  }
  async function reload(){
    try{await refresh();}
    catch{if(!disposed)toast('Could not refresh the meeting. Check the latest status before continuing.');}
  }
  function warn(message){
    const alert=panel.querySelector('[role="alert"]');
    if(panel.open&&alert)alert.textContent=message;
    else toast(message);
  }
  async function perform(action,item,el){
    if(busy||disposed)return;
    if(action==='close'){close();return;}
    if(action==='next'){nextReview();return;}
    if(action==='actions'||action==='verify_actions'){
      const selected=el.closest('[data-jf-action-id]').dataset.jfActionId;
      const ids=actions.filter(a=>(a.status==='ready')===(action==='actions')).map(a=>a.id);
      if(ids.includes(selected))reviewGroup(ids,el,selected,action==='verify_actions');
      return;
    }
    if(action==='source'){
      if(mobile?.open)mobile.close();
      showSource({text:ended?item.update||item.summary:item.question,evidence_ids:item.evidence.map(e=>e.utterance_id)});
      return;
    }
    if(action==='copy'&&!item.blocked){
      try{await navigator.clipboard.writeText(item.question);if(!disposed)toast('Question copied.');}
      catch{if(!disposed)toast('Select the question and copy it manually.');}
      return;
    }
    if(action==='review'){showReview(item);return;}
    if(action==='latest'){
      drafts.save(item,null);showReview(item);panel.querySelector('textarea').focus();return;
    }
    if(action==='post'&&(!review||waiting||!ended||!retryable(item)||item.blocked||!reviewed()))return;
    if(action==='check'&&!verifying(item))return;
    const recovery=action==='retry'||action==='stop';
    if(recovery&&(!item.checked||!confirmed()||(action==='retry'&&item.can_retry===false)))return;
    if(action==='dismiss'&&!retryable(item))return;
    if(action==='exclude'||action==='cancel'){
      const row=el.closest('[data-jf-id]'),confirm=row.querySelector('.jf-exclude');
      confirm.hidden=action==='cancel';
      row.querySelector(confirm.hidden?'.jf-options summary':'[data-jf="cancel"]').focus();
      return;
    }
    const text=action==='post'?panel.querySelector('textarea').value.trim():null;
    if(action==='post'&&(!text||text.length>2000))return;
    busy={action,id:item?.id};
    lock();
    try{
      if(action==='refresh'){
        await api(path+'/check','POST');
        if(!disposed)toast('Checking Jira follow-ups…');
      }else{
        const result=await api(path+'/'+encodeURIComponent(item.id),'POST',
          {action,revision:item.revision,...(text?{text}:{}),...(recovery?{confirmed:true}:{})});
        if(!disposed)accept(result,text);
      }
    }catch(e){
      if(disposed)return;
      if(e.status===409){
        if(action==='check'&&item.lostResponse)latest.delete(item.id);
        if(panel.open){
          if(action==='post')keepDraft();
          else close();
        }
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
    if(!button)return;
    const item=panel.contains(button)?review:find(button.closest('[data-jf-id]')?.dataset.jfId);
    if(!item&&!['refresh','actions','verify_actions','next','close'].includes(button.dataset.jf))return;
    const options=button.closest('.jf-options');
    if(options?.open){
      options.open=false;
      options.querySelector('summary').focus();
    }
    perform(button.dataset.jf,item,button);
  }
  function closeOptions(e){
    const options=liveRoot.querySelector('.jf-options[open]');
    if(!options||options.contains(e.target))return;
    options.open=false;
  }
  liveRoot.onkeydown=e=>{
    if(e.key!=='Escape'||busy)return;
    const options=liveRoot.querySelector('.jf-options[open]');
    const cancel=liveRoot.querySelector('.jf-exclude:not([hidden]) [data-jf="cancel"]');
    if(!options&&!cancel)return;
    e.preventDefault();
    e.stopPropagation();
    if(options){options.open=false;options.querySelector('summary').focus();}
    else cancel.click();
  };
  document.addEventListener('pointerdown',closeOptions);
  document.addEventListener('focusin',closeOptions);
  for(const root of [...roots,panel])root.onclick=click;
  panel.oninput=e=>{
    if(review&&e.target.matches('textarea')&&!waiting&&!verifying(review)){
      drafts.save(review,e.target.value,drafts.get(review)?.revision);
    }
    lock();
  };
  panel.oncancel=e=>{e.preventDefault();if(!busy)close();};
  if(mobile){
    const home=liveRoot.parentNode, sibling=liveRoot.nextSibling;
    trigger.onclick=()=>{
      mobile.append(liveRoot);
      mobile.showModal();
    };
    mobile.onclick=e=>{if(e.target.closest('[data-close-questions]'))mobile.close();};
    mobile.onclose=()=>{
      const options=liveRoot.querySelector('.jf-options[open]');
      if(options)options.open=false;
      home.insertBefore(liveRoot,sibling);
      if(!trigger.hidden)trigger.focus({preventScroll:true});
    };
  }
  return {render,setActions(rows){
    actions=rows.filter(row=>['ready','uncertain','sending'].includes(row.status));
    draw();
  },dispose(){
    disposed=true;
    document.removeEventListener('pointerdown',closeOptions);
    document.removeEventListener('focusin',closeOptions);
    liveRoot.onkeydown=null;
    if(mobile){
      trigger.onclick=mobile.onclose=mobile.onclick=null;
      mobile.close();
    }
    for(const root of [...roots,panel])root.onclick=null;
    panel.oncancel=panel.oninput=null;
    panel.close();panel.remove();
    latest.clear();
  }};
}
