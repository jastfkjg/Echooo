import {escapeJira as esc} from './jira-connections.js';

export const itemCount = n => n === 1 ? '1 action item' : n + ' action items';

export function mountActionReview({api, onChange, focusFallback, returnToItem=false}) {
  const panel = document.createElement('dialog');
  panel.className = 'action-review-sheet';
  panel.setAttribute('aria-labelledby', 'action-review-heading');
  panel.innerHTML = `<header class="ar-head"><div><p data-meeting></p><h2 id="action-review-heading" tabindex="-1">Review action item</h2></div>
    <button type="button" data-close aria-label="Close action review">×</button></header>
    <div class="ar-body" aria-live="polite"></div><footer class="ar-footer"></footer>`;
  document.body.append(panel);
  const body = panel.querySelector('.ar-body'), footer = panel.querySelector('footer');
  let mid, queue, item, staged, trigger, version = 0, sending = false;
  const path = () => '/meetings/' + encodeURIComponent(mid) + '/action-inbox';
  const endpoint = action => path() + '/' + encodeURIComponent(item.id) + '/' + action;
  const button = (name,label,primary=false) => `<button type="button" data-ar="${name}" class="btn ${primary?'primary':''}">${label}</button>`;
  function message(content) {
    body.innerHTML = '<p role="status" class="ar-message">' + esc(content) + '</p>';
    footer.innerHTML = '';
  }
  function problem(e) {
    body.innerHTML = '<p role="alert" class="meeting-warning">' + esc(e.message) + '</p>';
    footer.innerHTML = button('reload','Reload item');
  }
  function draftView() {
    const d=staged.draft;
    const mayCreate=d.target==='create' && !d.missing.length && !d.unsupported.length;
    const facts=[['Project',d.project.name+' ('+d.project.key+')'],['Issue type',d.issue_type],
      ['Assignee',d.person || 'Project default'],['Due date',d.due||'No due date']];
    body.innerHTML = `<div class="ar-draft-label">Jira draft</div><h3>${esc(d.summary)}</h3>
      <dl class="ar-facts">${facts.map(([k,v])=>`<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      <details class="ar-source"><summary>Meeting excerpt</summary>${item.evidence.map(e=>`<figure><blockquote>${esc(e.quote)}</blockquote><figcaption>${esc(e.speaker)}</figcaption></figure>`).join('')}</details>
      ${d.target!=='create'?'<p class="ar-message">A related ticket was found. Choose a new ticket only if this is separate work.</p>':''}
      ${d.missing.length || d.unsupported.length ? '<p class="meeting-warning">Check required Jira fields: '+esc([...d.missing,...d.unsupported].join(', '))+'.</p>':''}`;
    footer.innerHTML = '<p class="ar-footnote">Creating a ticket also confirms this action in the meeting record.</p><div>'+
      (mayCreate?button('create','Confirm &amp; create in Jira',true):d.target!=='create'?button('new','Use a new ticket',true):'')+
      button('keep','Keep in Echooo')+'</div>';
  }
  async function load(preferred) {
    const run=++version;
    message('Loading action item…');
    try {
      const items=await api(path());
      if(run!==version)return;
      queue=items;
      item=preferred ? queue.find(f=>f.id===preferred) : queue[0];
      if(preferred && !item){
        message('This action is no longer waiting for review.');
        footer.innerHTML=button('close','Done');
        onChange(mid,items.length);
        return;
      }
      if(!item) {
        message('All action items have been reviewed.');
        footer.innerHTML=button('close','Done');
        onChange(mid,0);
        return;
      }
      const row=await api(endpoint('stage'),'POST',{});
      if(run!==version)return;
      staged=row;
      draftView();
    } catch(e) { if(run===version)problem(e); }
  }
  function finished(result, remaining) {
    const created=result.status==='applied';
    const issue=result.result;
    body.innerHTML=`<div class="ar-result"><span aria-hidden="true">✓</span>
      <h3>${created?'Jira ticket created':'Kept in Echooo'}</h3></div>
      ${created?`<span class="jira-key">${esc(issue.key)}</span>`:''}
      <p class="ar-result-title">${esc(result.draft.summary)}</p>
      ${created?`<a class="btn jira-open" href="${esc(issue.url)}" rel="noopener noreferrer" target="_blank">Open in Jira ↗</a>`:'<p class="ar-message">Saved to the meeting record.</p>'}`;
    footer.innerHTML='<div>'+ (remaining?button('next','Review next item',true):'')+button('close','Done',!remaining)+'</div>';
  }
  panel.addEventListener('click', async e=>{
    const el=e.target.closest('button'), cmd=el?.dataset.ar;
    if(!el || sending)return;
    if(el.hasAttribute('data-close') || cmd==='close') {panel.close();return;}
    if(cmd==='reload'||cmd==='next'){await load(cmd==='reload'?item?.id:null);return;}
    if(!['create','keep','new'].includes(cmd))return;
    sending=true;
    panel.querySelectorAll('button').forEach(b=>b.disabled=true);
    el.textContent=cmd==='create'?'Creating ticket…':cmd==='new'?'Preparing draft…':'Saving…';
    const run=version;
    try {
      if(cmd==='new'){
        const row=await api(endpoint('stage'),'POST',{target:'create',revision:staged.revision});
        if(run===version){staged=row;draftView();}
      } else {
        const result=await api(endpoint('confirm'),'POST',{revision:staged.revision,decision:cmd});
        if(run!==version)return;
        const remaining=queue.filter(f=>f.id!==item.id).length;
        if(!returnToItem)finished(result,remaining);
        onChange(mid,remaining,result);
        if(returnToItem){
          panel.close();
          focusFallback?.(mid,result.finding_id)?.focus({preventScroll:true});
        }
      }
    } catch(err) {if(run===version)problem(err);}
    finally {sending=false; panel.querySelectorAll('button').forEach(b=>b.disabled=false);}
  });
  panel.oncancel=e=>{if(sending)e.preventDefault();};
  panel.onclose=()=>{
    version++;
    const dest=trigger?.isConnected && trigger.getClientRects().length?trigger:focusFallback?.(mid,item?.id);
    dest?.focus({preventScroll:true});
  };
  return {open(id,title,from,preferred){
    mid=id;trigger=from;
    panel.querySelector('[data-meeting]').textContent=title;
    panel.showModal();
    panel.querySelector('h2').focus({preventScroll:true});
    load(preferred);
  },dispose(){version++;panel.onclose=null;panel.close();panel.remove();}};
}
