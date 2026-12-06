import {recapContent, sectionChoices} from './recap-content.js?v=opening-1';
import {serverAudioURL} from './server-audio.js?v=1';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ref=i=>({id:i.id,token:i.token});
const meta=i=>[i.owner,i.deadline&&`Original deadline: ${i.deadline}`].filter(Boolean).map(esc).join(' · ');
const closeLabel=i=>i.kind==='unresolved_question'?'Mark resolved':'Mark done';
const evidence=i=>`<details><summary>Source</summary>${i.evidence.map(e=>`<blockquote>${esc(e.quote)} <small>— ${esc(e.speaker)}</small></blockquote>`).join('')}</details>`;

function reviewHTML(items,knowledge,processing){
  const project=knowledge?.project_id;
  const count=items.filter(i=>i.status==='draft').length;
  const label=count?`${count} to review`:`${items.length} reviewed`;
  return `<details data-list><summary>Meeting follow-ups <span class="muted">· ${label}</span></summary>
    ${count?`<p class="muted">${processing?'Review is available when transcript processing finishes.':project?'Confirm drafts to share them in future project meetings.':knowledge?.project_locked?'Drafts stay in this meeting because it has no project.':'Choose a project to share these drafts.'}</p>`:''}
    <ul>${items.map(i=>`<li><p>${esc(i.statement)}</p><small>${[i.status==='open'?'Shared':i.status==='closed'?'Closed':'Draft',meta(i)].filter(Boolean).join(' · ')}</small>
      ${evidence(i)}<div class="actions">${i.status==='closed'?`<button class="meeting-text-button" data-action="reopen" data-id="${esc(i.id)}">Reopen</button>`:
        `<button class="meeting-text-button" data-action="edit" data-id="${esc(i.id)}">Edit</button>
        ${i.status==='open'?`<button class="meeting-text-button" data-action="close" data-id="${esc(i.id)}">${closeLabel(i)}</button>`:''}`}
        <button class="meeting-text-button" data-action="remove" data-id="${esc(i.id)}">Remove</button></div></li>`).join('')}</ul>
    ${count&&project&&!processing?`<button class="btn primary" data-action="share">Confirm &amp; share ${count===1?'draft':`${count} drafts`}</button>`:''}</details>`;
}

function openingHTML(card,playing,online,busy,chosen){
  if (card.sections) {
    const queued = card.mode === 'queued';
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
      : 'Echooo will post this recap when it joins the meeting.';
    return `<div class="meeting-section-heading"><h2>Opening recap</h2></div>${recapContent(card.sections, actions)}${fullList}
      <p class="muted recap-delivery" role="status">${status}${card.delivery.voice==='skipped'?' Automatic reading was unavailable.':''}</p>
      <details data-read-parts><summary>Sections to read aloud</summary>
      <fieldset class="recap-read-parts"><legend class="sr-only">Sections to read aloud</legend>${sectionChoices(card.sections, chosen)}</fieldset></details>
      <div class="actions">${playing ? '<button class="btn" data-action="stop">Stop playback</button>'
        : queued ? `<span role="status">Recap playback in progress</span>${online?'<button class="btn" data-action="stop-room">Stop playback</button>':''}`
        : `<button class="btn primary" data-action="speak">${busy === 'speak' ? 'Preparing audio…' : online ? 'Read to meeting' : 'Read aloud'}</button>`}
      </div>`;
  }
  const suggested=card.mode==='suggested',queued=card.mode==='queued';
  return `<div class="meeting-section-heading"><h2>${suggested?'Suggested follow-ups':'Opening recap'}</h2></div>
    <ul>${card.items.map(i=>`<li><p>${esc(i.statement)}</p><small>${meta(i)}${meta(i)?' · ':''}<a href="#meetings/${encodeURIComponent(i.meeting_id)}">${esc(i.meeting_title)}</a></small>
    ${!suggested&&!queued&&!playing?`<button class="meeting-text-button" data-action="close" data-id="${esc(i.id)}">${closeLabel(i)}</button>`:''}</li>`).join('')}</ul>
    <div class="actions">${playing?'<button class="btn" data-action="stop">Stop playback</button>':queued?'<span role="status">Recap playback in progress</span>':
      `<button class="btn primary" data-action="${suggested?'include':'speak'}">${suggested?'Choose follow-ups':busy==='speak'?'Preparing audio…':online?'Read to meeting':'Read aloud'}</button><button class="btn" data-action="skip">Skip</button>`}</div>`;
}

export function mountFollowups(root,{api,base,openDialog,field,refresh,toast,botActive,guardLocal}){
  let meeting,lastHTML,busy=false,disposed=false,playback=null,generation=0;
  let chosen = null, previousPreset;
  function render(next){
    meeting=next;
    const {opening,items=[]}=next.followups||{};
    if(playback&&(!opening||![playback.token,playback.previous].includes(opening.token)||botActive()))stop();
    const progress=next.finding_progress;
    const processing=progress?.updating_recordings?.length>0||progress?.pending>0&&progress.phase!=='unavailable';
    const keys=opening?.sections?.map(s=>s.key) || [];
    const preset=JSON.stringify(opening?.voice_sections || []);
    if(keys.length && (chosen===null || previousPreset!==preset)){
      chosen=new Set(opening.voice_sections.length?opening.voice_sections:keys);
      previousPreset=preset;
    }
    const selected=keys.filter(key=>chosen?.has(key));
    let html=opening?openingHTML(opening,!!playback,botActive(),busy,selected):'';
    if(next.status==='ended'){
      if(items.length)html=reviewHTML(items,next.knowledge,processing);
      else if(processing)html=`<p role="status">${progress.phase==='error'?'Follow-up extraction needs attention in Review.':'Preparing follow-up drafts…'}</p>`;
    }
    if(html!==lastHTML){
      const expanded=root.querySelector('[data-list]')?.open, partsOpen=root.querySelector('[data-read-parts]')?.open;
      root.innerHTML=html;lastHTML=html;
      if(expanded&&root.querySelector('[data-list]'))root.querySelector('[data-list]').open=true;
      if(partsOpen&&root.querySelector('[data-read-parts]'))root.querySelector('[data-read-parts]').open=true;
    }
    root.hidden=!html;
    root.setAttribute('aria-busy',String(Boolean(busy)));
    root.querySelectorAll('button').forEach(b=>{b.disabled=Boolean(busy)||Boolean(keys.length && b.dataset.action==='speak' && !selected.length);});
  }
  root.onchange=({target})=>{
    if(!target.closest('[data-read-parts]'))return;
    target.checked?chosen.add(target.value):chosen.delete(target.value);
    render(meeting); root.querySelector(`[data-read-parts] input[value="${target.value}"]`)?.focus();
  };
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

  async function speak(card){
    const run=++generation;
    const result=await act('speak',card.token,{delivery:botActive()?'meeting':'browser',
      ...(card.sections ? {sections:card.sections.filter(s=>chosen.has(s.key)).map(s=>s.key)} : {})});
    if(!result.audio)return;
    if(disposed||run!==generation){await act('cancel',result.token);return;}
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
    const item=(opening?.items||items).find(i=>i.id===id);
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
    busy=action;render(meeting);
    try{
      if(action==='share')await review('share',items.filter(i=>i.status==='draft'));
      else if(action==='skip')await act('skip',opening.token);
      else if(action==='speak')await speak(opening);
      else if(action==='stop')await stop();
      else if(action==='stop-room')await api(`${base}/bot/stop`,'POST');
      else await review(action,[item]);
    }catch(e){if(!disposed)toast(e.message);}
    finally{if(!disposed){busy=false;render(meeting);await refresh().catch(e=>toast(e.message));}}
  };
  return {render,stop,dispose(){disposed=true;stop();root.onclick=null;root.onchange=null;}};
}
