import {escapeJira as esc} from './jira-connections.js';
import {dateLabel, evidence, ticketLink} from './jira-meeting.js';

export const verifying=item=>['sending','uncertain'].includes(item.state);
export const retryable=item=>['suggested','failed'].includes(item.state);
export const isPending=item=>verifying(item)||(retryable(item)&&!!item.update);
export const button=(action,label,style='meeting-text-button')=>
  `<button type="button" class="${style}" data-jf="${action}">${label}</button>`;

export function jiraLink(item,comment=false){
  try{
    const site=new URL(item.url);
    if(site.protocol!=='https:')return comment?'':esc(item.key);
    if(comment && item.comment_url && new URL(item.comment_url).origin===site.origin){
      return `<a href="${esc(item.comment_url)}" target="_blank" rel="noopener noreferrer" class="jf-comment-link">View comment ↗</a>`;
    }
  }catch{return comment?'':esc(item.key);}
  return comment?'':ticketLink(item,true);
}

function statusChip(item){
  if(!item.status)return '';
  const tone=item.category==='indeterminate'?'active':item.category==='done'?'done':'';
  return `<span class="jf-status ${tone}">${esc(item.status)}</span>`;
}

const copyIcon='<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1"/></svg>';
const checkIcon='<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m4 12 5 5L20 6"/></svg>';

function moreActions(item){
  return `<details class="jf-options"><summary aria-label="More actions for ${esc(item.key)}">
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.5"/></svg>
    </summary><div>${button('dismiss','Dismiss')}${button('exclude','Not this ticket')}</div></details>`;
}

function row(item,ended,recordingLabel,getDraft){
  const posted=item.state==='posted';
  const draft=ended&&retryable(item)?getDraft?.(item):null;
  const changed=draft&&draft.revision!==item.revision;
  const edited=draft&&(changed||draft.text!==item.update);
  const preview=edited?draft.text:item.update;
  const source=!item.evidence.length?'':ended?button('source','View evidence'):
    '<button type="button" class="meeting-text-button" data-jf="source" aria-label="View evidence">Evidence</button>';
  const origins=ended&&recordingLabel?[...new Set(item.evidence.map(e=>recordingLabel(e.recording_id||'notes')))]:[];
  const meta=`<div class="jf-meta">${ended?`<span class="jf-kind">${edited?'Comment draft':'Comment'}</span>`:''}${jiraLink(item)}${statusChip(item)}
    ${origins.length?`<span>${esc(origins.join(', '))}</span>`:''}${ended||item.blocked?'':moreActions(item)}</div>`;
  const title=`<p class="jf-title">${esc(item.summary)}</p>`;
  const id=esc(item.id);
  if(!ended)return `<article data-jf-id="${id}">${meta}${title}
    ${item.blocked?`<p class="jf-warning">${esc(item.message)}</p>`:`<p class="jf-question">${esc(item.question)}</p>
    <div class="jf-actions">${button('copy',copyIcon+'Copy question','btn')}${button('asked',checkIcon+'Asked')}${source}</div>
    <div class="jf-exclude" hidden>
      <p>Exclude ${esc(item.key)} from follow-ups and comment suggestions for this meeting?</p>
      <div class="jf-actions">${button('cancel','Cancel')}${button('wrong_ticket','Exclude ticket')}</div>
    </div>`}</article>`;
  const action=posted?jiraLink(item,true):button('review',verifying(item)?'Check delivery':'Review comment','btn');
  const message=posted?'Comment posted':item.message||(verifying(item)?'Delivery unconfirmed.':
    item.state==='failed'?'Comment not posted.':changed?'Suggestion changed':'');
  return `<article data-jf-id="${id}"><div class="jf-content">
    ${meta}${title}${!posted&&preview?`<p class="jf-preview">${esc(preview)}</p>`:''}
    <div class="jf-actions">${message?`<span class="${posted?'jf-posted':'jf-warning'}">${esc(message)}</span>`:''}${source}</div>
    </div>${action}</article>`;
}

const actionLabels={
  create:['New ticket','Review ticket'],link:['Link existing','Review link'],
  update:['Ticket update','Review changes'],choose:['Possible matches','Choose ticket']
};

function actionRow(item,check){
  const preview=item.preview, ticket=preview?.ticket;
  const [label,review]=actionLabels[preview?.operation]||['Action item','Review action'];
  const person=preview?preview.person:item.owner;
  const due=preview?preview.due:item.due;
  const facts=[person,due&&'Due '+dateLabel(due)].filter(Boolean);
  const warning=check?'Delivery unconfirmed':item.failed?'Previous attempt failed':preview?.incomplete?'Needs details':'';
  return `<article data-jf-action-id="${esc(item.id)}"><div class="jf-content">
    <div class="jf-meta"><span class="jf-kind">${label}</span>${ticket?jiraLink(ticket)+statusChip(ticket):''}
      ${warning?`<span class="jf-warning">${warning}</span>`:''}</div>
    <p class="jf-title">${esc(preview?.summary||item.title)}</p>
    ${facts.length?`<p class="jf-preview">${esc(facts.join(' · '))}</p>`:''}</div>
    ${button(check?'verify_actions':'actions',check?'Check delivery':review,'btn')}</article>`;
}

// The Jira queue spans the meeting, including earlier recordings and text notes.
export function followupContent(data,ended,actions=[],recordingLabel,getDraft){
  const items=(!data||data.phase==='disabled'?[]:data.items||[]).filter(item=>ended?isPending(item)||item.state==='posted':
    item.state==='suggested'&&item.question);
  const error=data?.phase==='error'?`<div class="jf-error" role="status">${esc(data.error||'Jira follow-ups are unavailable.')} ${button('refresh','Try again')}</div>`:'';
  if(!ended){
    const more=items.length>1?`<details><summary>More follow-ups · ${items.length-1}</summary>${items.slice(1).map(i=>row(i,false)).join('')}</details>`:'';
    const content=items.length?row(items[0],false)+more:'';
    return {live:content||error?'<h2>Jira follow-up</h2>'+content+error:'',summary:'',questions:items.length,pending:0};
  }
  const comments=items.filter(isPending);
  const posted=items.filter(i=>i.state==='posted');
  const pending=actions.length+comments.length;
  const render=i=>row(i,true,recordingLabel,getDraft);
  const tasks=actions.filter(a=>a.status==='ready');
  const checks=actions.filter(a=>a.status!=='ready');
  const unconfirmed=comments.filter(verifying);
  const attention=unconfirmed.map(render).join('')+checks.map(a=>actionRow(a,true)).join('');
  const remaining=[...comments.filter(i=>!verifying(i)).map(render),...tasks.map(a=>actionRow(a,false))];
  const visible=Math.max(1,4-checks.length-unconfirmed.length);
  const rest=remaining.length>visible+1?remaining.splice(visible):[];
  const queue=attention+remaining.join('')+(rest.length?`<details class="jf-overflow"><summary>More to review · ${rest.length}</summary>${rest.join('')}</details>`:'');
  const receipts=posted.length?`<details class="jf-receipts"><summary>Posted comments · ${posted.length}</summary>${posted.map(render).join('')}</details>`:'';
  const header=pending?`<h2>Jira review <small>${pending} pending</small></h2>`:'';
  return {live:'',summary:header+queue+error+receipts,pending};
}

export function reviewContent(item,text,changed=false,pending=1){
  const verify=verifying(item);
  const missing=verify&&item.checked;
  const warning=item.message||(verify?'Delivery unconfirmed. Check before continuing.':'');
  return `<header class="ar-head"><div><p>Jira${pending>1?' · '+pending+' pending':''}</p>
    <h2 id="jf-review-title" tabindex="-1">${verify?'Check delivery':'Review comment'}</h2></div>
    <button type="button" aria-label="Close review" data-jf="close">×</button></header>
    <div class="ar-body"><div class="ar-line">${jiraLink(item)}${statusChip(item)}</div>
    <h3>${esc(item.summary)}</h3>
    ${changed?`<section class="jf-compare"><h4>Suggestion changed</h4>
      <p>${esc(item.update)}</p>${button('latest','Use latest suggestion')}</section>`:''}
    <div class="form-field"><label for="jf-comment">${changed?'Your draft':'Comment'}</label>
    <textarea id="jf-comment" rows="6" maxlength="2000" aria-describedby="jf-visibility" ${verify?'readonly':'required'}>${esc(text)}</textarea>
    <small id="jf-visibility">Visible to everyone who can view ${esc(item.key)} in Jira.</small></div>
    ${changed?'<label class="check"><input type="checkbox" data-reviewed> I reviewed the changes and want to post my draft.</label>':''}
    ${missing?`<section class="ar-retry"><label class="check"><input type="checkbox" data-checked>
      I checked Jira and confirmed the comment is missing.</label>
      ${item.can_retry===false?'':button('retry','Prepare again','btn')}${button('stop','Stop tracking','btn subtle')}</section>`:''}
    ${item.evidence.length?evidence(item):''}</div>
    <footer class="ar-footer" aria-live="polite"><p class="meeting-warning" role="alert">${esc(warning)}</p>
    <div>${verify?button('close','Close','btn subtle')+button('check','Check delivery','btn primary'):
      button('dismiss','Dismiss','btn subtle')+(item.blocked?button('refresh','Try again','btn primary'):button('post','Post comment','btn primary'))}</div></footer>`;
}
