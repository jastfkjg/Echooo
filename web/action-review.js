import {escapeJira as esc} from './jira-connections.js';
import {enhanceSelects} from './select.js';
import {button, draftContent, editContent, evidence, operation, ticketFacts, ticketLink} from './jira-meeting.js';

export const itemCount = n => n === 1 ? '1 action item' : n + ' action items';
const labels={create:'Create in Jira',link:'Link ticket',update:'Update in Jira'};
const headings={create:'Review new ticket',link:'Review link',update:'Review changes',choose:'Choose a ticket'};
const completed={create:'Jira ticket created',link:'Jira ticket linked',update:'Jira ticket updated'};
const keep=button('keep','Keep in Echooo','subtle');

export function reviewQueue(items,group){
  if(!group)return items;
  const byId=new Map(items.map(item=>[item.id,item]));
  return group.ids.map(id=>byId.get(id)).filter(item=>item&&
    (group.check===undefined||!!item.delivery===group.check));
}

export function mountActionReview({api, onChange, onDraft, focusFallback, returnToItem=false}) {
  const panel=document.createElement('dialog');
  panel.className='action-review-sheet';
  panel.setAttribute('aria-labelledby','action-review-heading');
  panel.innerHTML=`<header class="ar-head"><div><p data-meeting></p><h2 id="action-review-heading" tabindex="-1"></h2></div>
    <button type="button" data-ar="close" aria-label="Close action review">×</button></header>
    <div class="ar-body"></div><footer class="ar-footer" aria-live="polite"></footer>`;
  document.body.append(panel);
  const body=panel.querySelector('.ar-body'), footer=panel.querySelector('footer'), heading=panel.querySelector('h2');
  let mid, item, staged, trigger, retryLoad, version=0, busy=false, sending=false, queue=[], group=null;
  const base=()=>'/meetings/'+encodeURIComponent(mid);
  const path=()=>base()+'/action-inbox';
  const endpoint=action=>path()+'/'+encodeURIComponent(item.id)+'/'+action;
  const jira=action=>base()+'/jira/'+encodeURIComponent(item.id)+'/'+action;
  const current=run=>version===run && panel.open;

  function show(title,content,buttons='',note='') {
    heading.textContent=title;
    body.innerHTML=content;
    body.scrollTop=0;
    footer.innerHTML='<p class="meeting-warning" role="alert"></p>'+
      (note?'<p class="ar-footnote">'+esc(note)+'</p>':'')+'<div>'+buttons+'</div>';
    heading.focus({preventScroll:true});
  }
  function warn(message) {
    footer.querySelector('[role=alert]').textContent=message;
  }
  function draft() {
    const d=staged.draft, op=operation(d);
    const submit=op==='choose'?button('new','New ticket…'):
      labels[op]&&!d.missing.length&&!d.unsupported.length?button(op,labels[op],'primary'):'';
    show(headings[op],draftContent(item,d),keep+submit,
      item.status==='provisional'?'Saving also confirms this action in the meeting record.':'');
  }
  function failed(error) {
    show('Review action item',`<h3>${esc(item.statement)}</h3>${evidence(item)}`,
      keep+button('refresh','Refresh draft','primary'));
    warn(error.message);
  }
  function delivery() {
    const row=item.delivery, d=row.draft;
    const checked=row.result.checked;
    show('Check Jira delivery',`<h3>${esc(d.summary)}</h3>
      <p class="ar-message">${checked?'No matching receipt found. Jira search may take time to update.':
        'Delivery is unconfirmed. Check for a receipt before trying again.'}</p>
      <a class="inline-link" href="${esc(d.site)}/browse/${encodeURIComponent(d.before?.key||d.project.key)}"
        target="_blank" rel="noopener noreferrer">Open ${esc(d.before?.key||d.project.key)} in Jira ↗</a>
      <form class="ar-inline" data-verify><input name="key" required aria-label="Jira ticket key"
        placeholder="Ticket key" maxlength="100" value="${esc(d.before?.key)}"><button class="btn">Verify key</button></form>
      ${checked?`<section class="ar-retry"><label class="check"><input type="checkbox" data-checked>
        I checked Jira and confirmed the change is missing.</label>
        ${button('retry','Prepare again','','disabled')}${button('resolve','Keep in Echooo','subtle','disabled')}</section>`:''}
      ${evidence(item)}`,button('close','Close','subtle')+button('check','Check delivery','primary'));
  }
  function finish(result) {
    const saved=result.status==='applied', t=result.result;
    const remaining=queue.filter(f=>f.id!==item.id && f.change_status!=='skipped').length;
    onChange(mid,remaining,result);
    if(returnToItem && !group) {
      panel.close();
      return;
    }
    const title=saved?completed[operation(result.draft)]:'Kept in Echooo';
    show('Action confirmed',`<div class="ar-result"><span aria-hidden="true">✓</span><h3>${title}</h3></div>
      <p class="ar-result-title">${esc(saved?t.summary||result.draft.summary:item.statement)}</p>
      ${saved?`<dl class="ar-facts">${ticketFacts(t).map(([label,value])=>
          `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>${ticketLink(t)}`:
        '<p class="ar-message">Saved to the meeting record.</p>'}`,
      button('close','Done',remaining?'subtle':'primary')+(remaining?button('next','Review next item','primary'):''));
  }
  async function stage(data,run) {
    const reopen=item.change_status==='skipped'?'?reopen=true':'';
    const result=await api(endpoint('stage')+reopen,'POST',{
      binding:item.binding,account_id:item.account_id,source_revision:item.revision,
      revision:staged?.revision??item.change_revision,...data});
    if(!current(run))return;
    staged=result;
    draft();
    onDraft?.();
  }
  async function load(preferred,{refresh=false,error=null,reopen=false}={}) {
    const run=++version;
    busy=sending=false;
    panel.removeAttribute('aria-busy');
    panel.querySelector('.ar-head button').disabled=false;
    item=staged=retryLoad=null;
    show('Review action item','<p role="status" class="ar-message">Loading action item…</p>');
    try {
      const items=await api(path()+(reopen?'?reopen='+encodeURIComponent(preferred):''));
      if(!current(run))return;
      // A failed submit may already be in Jira. Keep the clicked ticket in verification.
      if(group?.check===false && preferred && items.some(f=>f.id===preferred && f.delivery)){
        group={ids:[preferred],check:true};
      }
      queue=reviewQueue(items,group);
      item=preferred?queue.find(f=>f.id===preferred):queue[0];
      if(!item){
        show('Review action item','<p class="ar-message">No pending review for this action.</p>',button('close','Done','primary'));
        onChange(mid,items.length);
        return;
      }
      if(item.delivery) {delivery();onChange(mid,items.length);return;}
      if(error&&!refresh) {failed(error);return;}
      show('Review action item',`<h3>${esc(item.statement)}</h3><p role="status" class="ar-message">Checking Jira…</p>`,keep);
      await stage({refresh},run);
      if(current(run) && error) warn('The draft changed. Review the refreshed details before continuing.');
    } catch(e) {
      if(!current(run))return;
      if(item)failed(e);
      else {
        // The request failed before item was assigned. Retrying must keep the original target.
        retryLoad=()=>load(preferred,{refresh,error,reopen});
        show('Review action item','',button('reload','Reload item','primary'));
        warn(e.message);
      }
    }
  }
  async function lookup(run) {
    const form=body.querySelector('#ar-edit'), query=form.elements.lookup.value.trim();
    if(!query) {form.elements.lookup.focus();return;}
    const people=await api(base()+'/jira/people?q='+encodeURIComponent(query));
    if(!current(run))return;
    const select=form.elements.assignee;
    for(const user of people) {
      if(![...select.options].some(o=>o.value===user.id)) select.add(new Option(user.name,user.id));
    }
    form.querySelector('[data-search]').textContent=people.length?'Choose a match in Jira assignee.':'No matches found.';
    if(people.length)select.focus();
  }
  async function perform(cmd,el,payload) {
    if(cmd==='close'&&!sending){panel.close();return;}
    if(busy)return;
    if(cmd==='reload'){await retryLoad?.();return;}
    if(cmd==='next'){await load(null);return;}
    if(cmd==='edit'){
      show('Edit Jira fields',editContent(staged.draft),
        button('cancel','Cancel','subtle')+'<button class="btn primary" form="ar-edit">Preview changes</button>');
      enhanceSelects(body);
      body.querySelector('textarea').focus();
      return;
    }
    if(cmd==='cancel'){draft();return;}
    busy=true;
    sending=Boolean(labels[cmd])||['keep','verify','check','retry','resolve'].includes(cmd);
    // Ignore a late search response if the host keeps the action locally during initial staging.
    if(cmd==='keep'&&!staged)++version;
    const request=version, original=el.textContent;
    el.textContent=sending?(cmd==='check'?'Checking…':'Saving…'):'Loading…';
    warn('');
    panel.setAttribute('aria-busy','true');
    const controls=[...panel.querySelectorAll('button:enabled,input:enabled,textarea:enabled,select:enabled')];
    for(const c of controls)if(sending||c.dataset.ar!=='close')c.disabled=true;
    try {
      if(cmd==='search')await lookup(request);
      else if(cmd==='refresh')await load(item.id,{refresh:true,reopen:item.change_status==='skipped'});
      else if(cmd==='select'||cmd==='new'||cmd==='preview') {
        await stage(payload||{target:cmd==='new'?'create':el.dataset.id},request);
      } else if(cmd==='check'||cmd==='retry'||cmd==='resolve'||cmd==='verify') {
        const result=cmd==='verify'?await api(jira('verify'),'POST',payload):await api(jira('recover'),'POST',
          {revision:item.delivery.revision,action:cmd==='resolve'?'keep':cmd});
        if(!current(request))return;
        if(result.status==='uncertain'){item.delivery=result;delivery();}
        else if(result.status==='failed'){
          if(group)group={ids:[item.id],check:false};
          await load(item.id,{refresh:true});
        }
        else finish(result);
      } else if(cmd==='keep'||labels[cmd]) {
        const result=cmd==='keep'&&!staged
          ?await api(endpoint('keep'),'POST',{revision:item.change_revision,source_revision:item.revision,binding:item.binding})
          :await api(endpoint('confirm'),'POST',{revision:staged.revision,decision:cmd});
        if(current(request))finish(result);
      }
    } catch(e) {
      if(!current(request))return;
      if(sending&&!item.delivery) {
        await load(item.id,{refresh:e.status===409,error:e});
      } else if(e.status===409 && cmd!=='verify' && cmd!=='check') {
        await load(item.id,{refresh:true,error:e});
      } else warn(e.message);
    } finally {
      if(request===version) {
        for(const c of controls)c.disabled=false;
        el.textContent=original;
        busy=sending=false;
        panel.removeAttribute('aria-busy');
      }
    }
  }
  panel.onclick=e=>{
    const el=e.target.closest('button[data-ar]');
    if(el)perform(el.dataset.ar,el);
  };
  panel.onchange=e=>{
    if(e.target.matches('[data-checked]')) {
      for(const el of body.querySelectorAll('.ar-retry button'))el.disabled=!e.target.checked;
    }
  };
  panel.onsubmit=e=>{
    e.preventDefault();
    const form=e.target, data=Object.fromEntries(new FormData(form));
    if(form.id==='ar-edit'){
      if(!data.summary.trim()){warn('Enter a ticket summary.');return;}
      const fields={target:staged.draft.target,summary:data.summary.trim(),due:data.due||null};
      if(!staged.draft.before || data.assignee!==(staged.draft.before.assignee||''))fields.assignee=data.assignee||null;
      perform('preview',e.submitter,fields);
    }else if(data.key.trim())perform(form.hasAttribute('data-verify')?'verify':'select',e.submitter,
      form.hasAttribute('data-verify')?{key:data.key.trim()}:{target:data.key.trim()});
  };
  panel.onkeydown=e=>{
    if(e.key==='Enter'&&e.target.name==='lookup'){
      e.preventDefault();panel.querySelector('[data-ar=search]').click();
    }
  };
  panel.oncancel=e=>{if(sending)e.preventDefault();};
  panel.onclose=()=>{
    version++;
    const dest=trigger?.isConnected&&trigger.getClientRects().length?trigger:focusFallback?.(mid,item?.id);
    dest?.focus({preventScroll:true});
  };
  return {open(id,title,from,preferred,reopen=false,ids=null,check){
    group=ids ? {ids,check} : null;
    mid=id;trigger=from;
    panel.querySelector('[data-meeting]').textContent=title;
    panel.showModal();
    load(preferred,{reopen});
  },dispose(){version++;panel.onclose=null;panel.close();panel.remove();}};
}
