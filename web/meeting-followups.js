import {recapContent, sectionChoices} from './recap-content.js?v=recap-layout-1';
import {serverAudioURL} from './server-audio.js?v=1';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ref=i=>({id:i.id,token:i.token});
const meta=i=>[i.owner,i.deadline&&`Original deadline: ${i.deadline}`].filter(Boolean).map(esc).join(' · ');
const closeLabel=i=>i.kind==='unresolved_question'?'Mark resolved':'Mark done';
const evidence=i=>`<details><summary>Source</summary>${i.evidence.map(e=>`<blockquote>${esc(e.quote)} <small>— ${esc(e.speaker)}</small></blockquote>`).join('')}</details>`;

function followupRow(item, allDrafts) {
  const action = (name, label) => `<button type="button" class="meeting-text-button" data-action="${name}" data-id="${esc(item.id)}">${label}</button>`;
  const kind = item.kind === 'unresolved_question' ? 'Question' : 'Action item';
  const status = item.status === 'open' ? 'Shared' : item.status === 'closed' ? 'Closed' : 'Draft';
  const quotes = (item.evidence || []).filter(e => e.quote);
  const verbatim = quotes.length === 1 && quotes[0].quote.trim() === item.statement.trim();
  return `<details class="followup-row" data-followup-id="${esc(item.id)}" name="meeting-followup-details">
    <summary>
      <span class="followup-type">${kind}${allDrafts ? '' : `<span class="followup-state">${status}</span>`}</span>
      <strong class="followup-statement">${esc(item.statement)}</strong>
      ${item.owner || item.deadline ? `<span class="followup-meta">${item.owner ? `<span>Owner <b>${esc(item.owner)}</b></span>` : ''}
        ${item.deadline ? `<span>Original deadline <b>${esc(item.deadline)}</b></span>` : ''}</span>` : ''}
    </summary>
    <div class="followup-detail">
      ${verbatim ? `<p class="followup-attribution">Quoted directly from <strong>${esc(quotes[0].speaker || 'the transcript')}</strong></p>` :
        `<div class="followup-excerpts"><h3>Meeting excerpt${quotes.length > 1 ? 's' : ''}</h3>
        ${quotes.length ? quotes.map(e => `<figure><blockquote>${esc(e.quote)}</blockquote>${e.speaker ? `<figcaption>${esc(e.speaker)}</figcaption>` : ''}</figure>`).join('') : '<p>No excerpt available.</p>'}</div>`}
      <div class="followup-actions">${item.status === 'closed' ? action('reopen', 'Reopen') : action('edit', 'Edit follow-up')}
        ${item.status === 'open' ? action('close', closeLabel(item)) : ''}${action('remove', 'Remove')}</div>
    </div></details>`;
}

function reviewHTML(items, knowledge, processing) {
  const draftCount = items.filter(i => i.status === 'draft').length;
  const drafts = draftCount === 1 ? '1 draft' : `${draftCount} drafts`;
  const countLabel = draftCount ? drafts : `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
  const project = knowledge?.project_id;
  const canShare = project && !processing;
  const guidance = processing ? 'Drafts will be ready when the transcript finishes processing.' :
    project ? 'Share these drafts with future meetings in this project.' :
    knowledge?.project_locked ? 'These drafts are saved in this meeting only.' : 'Choose a project to share these drafts.';
  return `<details data-list><summary class="followup-heading"><span>Meeting follow-ups</span><span class="followup-count">${countLabel}</span></summary>
    <div class="followup-list">${items.map(item => followupRow(item, draftCount === items.length)).join('')}</div>
    ${draftCount ? `<footer class="followup-share"><span>${guidance}</span>
      ${canShare ? `<button type="button" class="btn primary" data-action="share">Confirm &amp; share ${draftCount === 1 ? 'draft' : drafts}</button>` : ''}</footer>` : ''}
  </details>`;
}

const sourceDate = new Intl.DateTimeFormat('en', {month:'short', day:'numeric', year:'numeric'});
const playLabel = target => target === 'meeting' ? 'Read to meeting' : 'Play on this device';

function sourceLinks(card) {
  const sources = new Map();
  for (const m of card.summary_sources || []) sources.set(m.id, m);
  for (const i of card.items) sources.set(i.meeting_id, {id:i.meeting_id, title:i.meeting_title, created_at:i.source_time});
  const links = [...sources.values()].sort((a,b)=>b.created_at-a.created_at).map(m=>
    `<a href="#meetings/${encodeURIComponent(m.id)}">${esc(m.title)} · ${sourceDate.format(m.created_at*1000)}</a>`);
  if (!links.length) return '';
  if (links.length === 1) return `<p class="recap-origins">From ${links[0]}</p>`;
  return `<details data-origins class="recap-origins"><summary>From ${links.length} previous meetings</summary><ul>${links.map(link=>`<li>${link}</li>`).join('')}</ul></details>`;
}

function openingHTML(card,playing,target,busy){
  const queued = card.mode === 'queued';
  let playback = '';
  if (playing) playback = '<button class="btn" data-action="stop">Stop playback</button>';
  else if (queued) playback = `<span role="status">Recap playback in progress</span>${target==='meeting'?'<button class="btn" data-action="stop-room">Stop playback</button>':''}`;
  else if (target) playback = `<button class="btn" data-action="speak"${card.sections?.length>1?' aria-haspopup="dialog"':''}>${busy==='speak'?'Preparing audio…':playLabel(target)}</button>`;
  if (card.sections) {
    const actions = line => {
      if (!line.item_id) return '';
      const item = card.items.find(i => i.id === line.item_id);
      return `<small class="recap-source"><a href="#meetings/${encodeURIComponent(line.source_id)}">${esc(line.source)}</a>
        ${!queued && !playing && item ? ` · <button class="meeting-text-button" data-action="close" data-id="${esc(item.id)}">${closeLabel(item)}</button>` : ''}</small>`;
    };
    const visible = new Set(card.sections.flatMap(s=>s.lines.map(l=>l.item_id)));
    const extra = card.items.filter(i=>!visible.has(i.id));
    const fullList = extra.length ? `<details data-extra><summary>More shared follow-ups (${extra.length})</summary><ul>${extra.map(i=>
      `<li>${esc(i.statement)}${actions({item_id:i.id,source:i.meeting_title,source_id:i.meeting_id})}</li>`).join('')}</ul></details>` : '';
    const chat = card.delivery.chat;
    const status = chat === 'submitted' ? 'Posted to meeting chat.' : ['sending','uncertain'].includes(chat)
      ? 'Meeting chat delivery is unconfirmed.' : chat === 'skipped' ? 'Meeting chat was turned off.'
      : 'Echooo will share this recap in chat when it joins.';
    const sections = card.sections.map(s=>s.key==='summary'
      ? {...s,title:card.summary_sources?.length>1?'Summary of previous meetings':'Previous meeting summary'} : s);
    return `<details data-opening open><summary><h2>Opening recap</h2></summary>
      ${sourceLinks(card)}${recapContent(sections, actions)}${fullList}
      <p class="muted recap-delivery" role="status"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 15a2 2 0 0 1-2 2H9l-5 4V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z"/></svg>${status}</p>
      ${playback?`<div class="actions">${playback}</div>`:''}</details>`;
  }
  const suggested=card.mode==='suggested';
  return `<div class="meeting-section-heading"><h2>${suggested?'Suggested follow-ups':'Opening recap'}</h2></div>
    <ul>${card.items.map(i=>`<li><p>${esc(i.statement)}</p><small>${meta(i)}${meta(i)?' · ':''}<a href="#meetings/${encodeURIComponent(i.meeting_id)}">${esc(i.meeting_title)}</a></small>
    ${!suggested&&!queued&&!playing?`<button class="meeting-text-button" data-action="close" data-id="${esc(i.id)}">${closeLabel(i)}</button>`:''}</li>`).join('')}</ul>
    <div class="actions">${suggested?'<button class="btn" data-action="include">Choose follow-ups</button>':playback}
      ${!playing&&!queued?'<button class="btn" data-action="skip">Skip</button>':''}</div>`;
}

export function mountFollowups(root,{api,base,openDialog,field,refresh,toast,localRecording,guardLocal}){
  let meeting,lastHTML,busy=false,disposed=false,playback=null,generation=0;
  const destination = () => meeting?.followups?.opening?.room_audio_ready ? 'meeting' : localRecording() ? 'browser' : null;
  function render(next){
    meeting=next;
    const {opening,items=[]}=next.followups||{};
    if(playback&&(!opening||![playback.token,playback.previous].includes(opening.token)||destination()!=='browser'))stop();
    const progress=next.finding_progress;
    const processing=progress?.updating_recordings?.length>0||progress?.pending>0&&progress.phase!=='unavailable';
    let html=opening?openingHTML(opening,!!playback,destination(),busy):'';
    if(next.status==='ended'){
      if(items.length)html=reviewHTML(items,next.knowledge,processing);
      else if(processing)html=`<p role="status">${progress.phase==='error'?'Follow-up extraction needs attention in Review.':'Preparing follow-up drafts…'}</p>`;
    }
    if(html!==lastHTML){
      const details = ['[data-opening]','[data-list]','[data-origins]','[data-extra]'].map(selector=>
        [selector,root.querySelector(selector)?.open]);
      const expandedId = root.querySelector('.followup-row[open]')?.dataset.followupId;
      root.innerHTML=html;lastHTML=html;
      if (expandedId) {
        const row = root.querySelector('[data-followup-id="' + CSS.escape(expandedId) + '"]');
        if (row) row.open = true;
      }
      for (const [selector,open] of details) {
        const section = root.querySelector(selector);
        if (section && open!==undefined) section.open=open;
      }
    }
    root.hidden=!html;
    root.setAttribute('aria-busy',String(Boolean(busy)));
    root.querySelectorAll('button').forEach(b=>{b.disabled=Boolean(busy);});
  }
  function stop(outcome='cancel'){
    generation++;
    if(!playback)return;
    const {audio,url,token,timer}=playback;playback=null;clearInterval(timer);
    audio.onended=audio.onerror=null;audio.pause();audio.removeAttribute('src');audio.load();
    URL.revokeObjectURL(url);
    guardLocal(false).catch(()=>{});
    return act(outcome,token).catch(e=>{if(!disposed)toast(e.message);});
  }
  const review=(action,items,edits={})=>api(`${base}/followups`,'POST',{action,items:items.map(ref),...edits});
  const act=(action,token,extra={})=>api(`${base}/opening`,'POST',{action,token,...extra});

  async function speak(card,target,sections){
    if(disposed || !target || target!==destination() || meeting.followups.opening?.token!==card.token)
      throw new Error('Meeting audio or the recap changed. Open the recap and try again.');
    const run=++generation;
    const result=await act('speak',card.token,{delivery:target, ...(sections ? {sections} : {})});
    if(!result.audio)return;
    if(disposed||run!==generation||destination()!==target){await act('cancel',result.token);return;}
    const url=serverAudioURL(result.audio),audio=new Audio(url);
    playback={audio,url,token:result.token,previous:card.token};
    audio.onended=async()=>{
      await stop('played');
      if(!disposed)await refresh();
    };
    audio.onerror=()=>{stop();toast('Could not play the recap. Check your audio output and try again.');render(meeting);};
    try{
      await guardLocal(true);
      if(playback?.audio!==audio)return;
      playback.timer=setInterval(()=>guardLocal(true).catch(()=>{if(playback?.audio===audio)stop();}),2000);
      await audio.play();
    }
    catch(e){stop();throw e;}
  }

  root.onclick=async event=>{
    const button=event.target.closest('[data-action]');
    if(!button||busy||disposed)return;
    const {action,id}=button.dataset,{opening,items}=meeting.followups;
    const item=(button.closest('[data-list]')?items:opening?.items||items).find(i=>i.id===id);
    if(action==='edit'){
      openDialog('Edit follow-up',`<div class="form-field"><label for="followup-text">Follow-up</label>
        <textarea id="followup-text" name="statement" required maxlength="1000">${esc(item.statement)}</textarea></div>`+
        (item.kind==='action_item'?field('owner','Owner (optional)',item.owner||'','text','maxlength="200"')+
          field('deadline','Original deadline (optional)',item.deadline||'','text','maxlength="200"'):'')+evidence(item),
        async fd=>{await review('edit',[item],Object.fromEntries(fd));await refresh();},'Save draft');
      return;
    }
    if(action==='include'){
      openDialog('Choose follow-ups',opening.items.map(i=>`<label class="project-choice"><input type="checkbox" name="item" value="${esc(i.id)}" checked>${esc(i.statement)}</label>`).join(''),async fd=>{
        const ids=fd.getAll('item');
        if(!ids.length)throw new Error('Select at least one follow-up.');
        await act('include',opening.token,{ids});await refresh();
      },'Add to opening recap');
      return;
    }
    const target=destination();
    if(action==='speak' && opening.sections?.length>1 && target){
      const keys=opening.sections.map(s=>s.key);
      const modal=openDialog('Sections to read aloud',sectionChoices(opening.sections,keys),async fd=>{
        const sections=fd.getAll('section');
        if(!sections.length)throw new Error('Choose at least one section.');
        await speak(opening,target,sections);
        if(!disposed)await refresh();
      },playLabel(target),{focusSelector:'input[type=checkbox]'});
      const update=()=>{modal.querySelector('[type=submit]').disabled=!modal.querySelector('input:checked');};
      modal.querySelector('form').onchange=update;
      return;
    }
    busy=action;render(meeting);
    try{
      if(action==='share')await review('share',items.filter(i=>i.status==='draft'));
      else if(action==='skip')await act('skip',opening.token);
      else if(action==='speak')await speak(opening,target,opening.sections?.map(s=>s.key));
      else if(action==='stop')await stop();
      else if(action==='stop-room')await api(`${base}/bot/stop`,'POST');
      else await review(action,[item]);
    }catch(e){if(!disposed)toast(e.message);}
    finally{if(!disposed){busy=false;render(meeting);await refresh().catch(e=>toast(e.message));}}
  };
  return {render,stop,dispose(){disposed=true;stop();root.onclick=null;}};
}
