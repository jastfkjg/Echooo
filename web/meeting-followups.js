import {recapContent, sectionChoices} from './recap-content.js?v=recap-layout-1';
import {serverAudioURL} from './server-audio.js?v=1';
import {mountJiraProgress,readingChoice} from './jira-progress.js?v=4';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const ref=i=>({id:i.id,token:i.token});
const meta=i=>[i.owner,i.deadline&&`Original deadline: ${i.deadline}`].filter(Boolean).map(esc).join(' · ');
const closeLabel=i=>i.kind==='unresolved_question'?'Mark resolved':'Mark done';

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

function openingHTML(card,playing,target,busy,hasJira){
  const queued = card.mode === 'queued';
  let playback = '';
  if (playing) playback = '<button class="btn" data-action="stop">Stop playback</button>';
  else if (queued) playback = `<span role="status">Recap playback in progress</span>${target==='meeting'?'<button class="btn" data-action="stop-room">Stop playback</button>':''}`;
  else if (target) playback = `<button class="btn" data-action="speak"${card.sections && (card.sections.length>1||hasJira)?' aria-haspopup="dialog"':''}>${busy==='speak'?'Preparing audio…':playLabel(target)}</button>`;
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

export function mountFollowups(root,{api,base,openDialog,field,refresh,toast,localRecording,guardLocal,progressRoot}){
  let meeting,lastHTML,busy=false,disposed=false,playback=null,generation=0;
  const jira=mountJiraProgress(progressRoot,{api,base,onChange:()=>render(meeting)});
  const destination = () => meeting?.followups?.opening?.room_audio_ready ? 'meeting' : localRecording() ? 'browser' : null;
  function render(next){
    meeting=next;
    jira.render(next);
    const {opening}=next.followups||{};
    if(playback&&(!opening||![playback.token,playback.previous].includes(opening.token)||destination()!=='browser'))stop();
    const html=next.status!=='ended' && opening ? openingHTML(opening,!!playback,destination(),busy,!!jira.reading()) : '';
    if(html!==lastHTML){
      const details = ['[data-opening]','[data-origins]','[data-extra]'].map(selector=>
        [selector,root.querySelector(selector)?.open]);
      root.innerHTML=html;lastHTML=html;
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

  async function speak(card,target,sections,report=null){
    if(disposed || !target || target!==destination() || meeting.followups.opening?.token!==card.token)
      throw new Error('Meeting audio or the recap changed. Open the recap and try again.');
    const run=++generation;
    const result=await act('speak',card.token,{delivery:target, ...(sections ? {sections} : {}),
      ...(report ? {jira:{token:report.token,offset:report.offset}} : {})});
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
    const {action,id}=button.dataset,opening=meeting.followups?.opening;
    if(!opening)return;
    const item=opening.items.find(i=>i.id===id);
    if(action==='include'){
      openDialog('Choose follow-ups',opening.items.map(i=>`<label class="project-choice"><input type="checkbox" name="item" value="${esc(i.id)}" checked>${esc(i.statement)}</label>`).join(''),async fd=>{
        const ids=fd.getAll('item');
        if(!ids.length)throw new Error('Select at least one follow-up.');
        await act('include',opening.token,{ids});await refresh();
      },'Add to opening recap');
      return;
    }
    const target=destination();
    const report=jira.reading();
    if(action==='speak' && opening.sections && (opening.sections.length>1||report) && target){
      const keys=opening.sections.map(s=>s.key);
      const modal=openDialog('Sections to read aloud',sectionChoices(opening.sections,keys)+readingChoice(report),async fd=>{
        const sections=fd.getAll('section');
        const include=fd.has('jira');
        if(!sections.length&&!include)throw new Error('Choose at least one section.');
        try {await speak(opening,target,sections,include?report:null);}
        catch(e){
          if(include&&e.status===409){
            modal.close();
            toast(e.message);
            jira.refresh();
            await refresh();
            return;
          }
          throw e;
        }
        if(!disposed)await refresh();
      },playLabel(target),{focusSelector:'input[type=checkbox]'});
      const update=()=>{modal.querySelector('[type=submit]').disabled=!modal.querySelector('input:checked');};
      modal.querySelector('form').onchange=update;
      return;
    }
    busy=action;render(meeting);
    try{
      if(action==='skip')await act('skip',opening.token);
      else if(action==='speak')await speak(opening,target,opening.sections?.map(s=>s.key));
      else if(action==='stop')await stop();
      else if(action==='stop-room')await api(`${base}/bot/stop`,'POST');
      else await review(action,[item]);
    }catch(e){if(!disposed)toast(e.message);}
    finally{if(!disposed){busy=false;render(meeting);await refresh().catch(e=>toast(e.message));}}
  };
  return {render,stop,dispose(){disposed=true;jira.dispose();stop();root.onclick=null;}};
}
