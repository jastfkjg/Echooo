import {recapContent} from './recap-content.js?v=opening-room-2';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = new Intl.DateTimeFormat('en-US', {year:'numeric', month:'short', day:'numeric'});
const activityDate = m => date.format((m.last_activity_at ?? m.created_at) * 1000);
const pageSize = 6;

export const jiraSourcesHTML = `<section class="jira-sources" hidden>
  <label class="recap-option" for="track-jira">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v3a3 3 0 0 0 0 6v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a3 3 0 0 0 0-6V6a2 2 0 0 1 2-2Zm4 8 2 2 4-4"/></svg>
    Track previous Jira tickets<input type="checkbox" role="switch" id="track-jira" aria-controls="jira-source-choice" aria-describedby="jira-source-hint">
  </label>
  <p id="jira-source-hint" class="muted"></p>
  <details id="jira-source-choice" hidden><summary></summary>
    <div class="recap-list">
      <label class="recap-all"><input type="checkbox"> Select all meetings</label>
      <div class="recap-rows"></div>
    </div>
  </details>
</section>`;

// Keep the private selection separate from the preview, even when the host edits both.
export function mountJiraSources(modal, {api, previousId}) {
  const root = modal.querySelector('.jira-sources'), q = s => root.querySelector(s);
  const toggle = q('#track-jira'), choice = q('details'), hint = q('#jira-source-hint');
  const master = q('.recap-all input'), list = q('.recap-rows');
  let project, version = 0, rows = [], selected = new Set();
  function update() {
    const available = rows.filter(row => !row.recording);
    toggle.disabled = !available.length;
    hint.textContent = available.length ? 'Private to you. Tickets stay out of the opening recap.'
      : rows.length ? 'Previous meetings are still recording.' : 'No linked tickets in previous meetings.';
    choice.hidden = !toggle.checked;
    master.checked = selected.size > 0 && selected.size === available.length;
    master.indeterminate = selected.size > 0 && !master.checked;
    const count = new Set(rows.filter(row => selected.has(row.id)).flatMap(row => row.ticket_keys)).size;
    q('summary').textContent = count ? `${count} ticket${count===1?'':'s'} from ${selected.size} meeting${selected.size===1?'':'s'}` : 'Choose meetings';
  }
  function render() {
    list.innerHTML = rows.map(row => `<label class="recap-row">
      <input type="checkbox" value="${esc(row.id)}" ${row.recording?'disabled':''} ${selected.has(row.id)?'checked':''}>
      <span class="recap-row-body"><span class="recap-row-heading"><strong>${esc(row.title)}</strong><small>${esc(activityDate(row))}</small></span>
        <span class="recap-example">${row.recording?'<span class="recap-recording">Recording</span>':esc(row.ticket_keys.join(', '))}</span>
      </span></label>`).join('');
    update();
  }
  async function load(projectId, keep = false) {
    const turn = ++version;
    project = projectId;
    const old = keep ? selected : null;
    const enabled = keep && toggle.checked;
    selected = new Set();
    rows = [];
    root.hidden = true;
    toggle.checked = choice.open = false;
    if (!previousId && !project) return;
    const params = new URLSearchParams({jira_only:'true', ...(previousId ? {previous_id:previousId} : {project_id:project})});
    const current = () => turn === version && modal.open && root.isConnected && !modal.querySelector('.dialog-body').inert;
    try {
      const options = await api('/meeting-recap-sources?' + params);
      if (!current() || !options) return;
      rows = options.meetings;
      const ids = old || new Set(options.selected_ids);
      selected = new Set(rows.filter(row => !row.recording && ids.has(row.id)).map(row => row.id));
      toggle.checked = (keep ? enabled : options.enabled) && selected.size > 0;
      choice.open = keep && toggle.checked;
      root.hidden = false;
      render();
    } catch {
      // An unavailable Jira connection must never enable tracking or block meeting creation.
      if (current() && keep) {
        root.hidden = false;
        toggle.disabled = choice.hidden = true;
        hint.textContent = 'Could not refresh Jira tickets. Tracking is off.';
      }
    }
  }
  toggle.onchange = () => {
    if (toggle.checked && !selected.size) choice.open = true;
    update();
  };
  master.onchange = () => {
    selected = new Set(master.checked ? rows.filter(row => !row.recording).map(row => row.id) : []);
    render();
  };
  list.onchange = ({target}) => {
    if (!target.matches('input[type=checkbox]:enabled')) return;
    target.checked ? selected.add(target.value) : selected.delete(target.value);
    update();
  };
  modal.addEventListener('close', () => { ++version; }, {once:true});
  return {load, refresh:() => load(project, true), selection() {
    if (!toggle.checked || root.hidden) return [];
    if (!selected.size) {
      choice.open = true;
      master.focus();
      throw new Error('Choose a previous meeting or turn off Jira tracking.');
    }
    return [...selected];
  }};
}

export const recapPickerHTML = `<section class="recap-picker" aria-labelledby="recap-question">
  <h3 id="recap-question">Choose meetings</h3>
  <div class="recap-columns"><div class="recap-history">
    <div class="recap-heading"><h4 data-primary-heading>Previous meetings</h4><span class="recap-count" role="status"></span></div>
    <input type="search" class="recap-search" aria-label="Find a meeting" placeholder="Find a meeting" hidden>
    <div class="recap-list"><label class="recap-all"><input type="checkbox"><span>Select all meetings</span></label>
      <div class="recap-rows"></div></div>
    <p class="recap-status muted" role="status"></p>
    <div class="actions"><button type="button" class="meeting-text-button" data-more hidden>Show more meetings</button>
    <button type="button" class="meeting-text-button" data-retry hidden>Try again</button>
    <button type="button" class="meeting-text-button" data-omit hidden>Continue without a recap</button></div>
    <details data-external hidden><summary>Add meetings from other projects</summary>
      <div class="recap-external-filters"><input type="search" data-external-search aria-label="Find a meeting in other projects" placeholder="Find a meeting">
      <select data-native-select data-project-filter aria-label="Filter other projects"><option value="">All other projects</option></select></div>
      <div class="recap-list" data-external-list></div><p class="muted recap-status" data-external-empty></p>
      <button type="button" class="meeting-text-button" data-external-more hidden>Show more meetings</button>
    </details>
  </div><aside class="recap-card" aria-label="Opening recap">
    <h4>Opening recap</h4><p data-selection-count class="muted" aria-live="polite"></p><p data-total role="status"></p><div data-content></div>
    <button type="button" class="meeting-text-button" data-preview-retry hidden>Refresh preview</button>
    <p data-delivery>When Echooo joins, it posts this recap to everyone in the meeting chat.</p>
  </aside></div></section>`;

export function mountRecapPicker(modal, {api, meetingId, previousId, seriesOnly = Boolean(previousId), savedIds = null}) {
  const root = modal.querySelector('.recap-picker'), q = selector => root.querySelector(selector);
  const search = q('input[type=search]'), master = q('.recap-all input'), list = q('.recap-rows');
  const status = q('.recap-status'), more = q('[data-more]'), retry = q('[data-retry]'), omit = q('[data-omit]');
  const submit = modal.querySelector('button[type=submit]');
  let rows = [], visible = [], selected = new Set(), limit = pageSize, generation = 0, ready = false, project = '';

  const external = q('[data-external]'), externalList = q('[data-external-list]');
  const externalSearch = q('[data-external-search]'), projectFilter = q('[data-project-filter]');
  const externalMore = q('[data-external-more]');
  let externalLimit = pageSize;
  const grouped = () => Boolean(project && !seriesOnly);
  const isExternal = m => grouped() && m.project_id !== project;
  const crossSelection = () => rows.some(m => isExternal(m) && selected.has(m.id)) ? {include_other_projects:true} : {};
  const matches = (m, term) => !term || [m.title, m.project_name, activityDate(m)].join(' ').toLocaleLowerCase().includes(term);
  let preview = null, request = 0, timer, availabilityTimer;
  function updateChecks() {
    const selectable = visible.filter(m => !m.recording);
    const picked = rows.filter(m => selected.has(m.id));
    const projectCount = new Set(picked.map(m=>m.project_id).filter(Boolean)).size;
    q('.recap-count').textContent = ready ? `${picked.filter(m=>!isExternal(m)).length} selected` : '';
    q('[data-selection-count]').textContent = ready && picked.length
      ? `${picked.length} meeting${picked.length===1?'':'s'}${projectCount ? ` · ${projectCount} project${projectCount===1?'':'s'}` : ''}` : '';
    const checked = selectable.filter(m => selected.has(m.id)).length;
    master.checked = selectable.length > 0 && checked === selectable.length;
    master.indeterminate = checked > 0 && checked < selectable.length;
    master.disabled = !selectable.length;
  }
  function paintPreview(message) {
    const sections = preview?.sections || [];
    q('[data-total]').textContent = message;
    const extra = preview?.more_items || [];
    q('[data-content]').innerHTML = recapContent(sections) + (extra.length ?
      `<details><summary>More shared follow-ups (${extra.length})</summary><ul>${extra.map(s=>`<li>${esc(s)}</li>`).join('')}</ul></details>` : '');
    q('[data-delivery]').hidden = !sections.length;
    submit.disabled = !ready || (selected.size > 0 && !preview);
  }
  function refreshPreview() {
    clearTimeout(timer);
    const version = ++request;
    preview = null;
    q('[data-preview-retry]').hidden = true;
    if (!ready || !selected.size) {
      paintPreview(!ready ? '' : 'Select a previous meeting to preview its recap.');
      return;
    }
    paintPreview('Preparing opening recap…');
    timer = setTimeout(async () => {
      if (!root.isConnected || !modal.open || version !== request) return;
      try {
        const data = await api('/meeting-recap-preview', 'POST', {source_meeting_ids:[...selected],
          project_id:previousId || project===':new' ? null : project || null, meeting_id:meetingId || null, ...crossSelection()});
        if (version !== request || !root.isConnected || !modal.open) return;
        preview = data;
        paintPreview(data.notice || (data.sections.length ? '' : 'No transcript or shared follow-ups are available for this recap.'));
        q('[data-preview-retry]').hidden = !data.notice;
      } catch (error) {
        if (version !== request || !modal.open || !root.isConnected) return;
        paintPreview(error.message || 'Could not prepare the recap.');
        q('[data-preview-retry]').hidden = false;
      }
    }, 220);
  }
  q('[data-preview-retry]').onclick = refreshPreview;
  function rowHTML(m,showProject) {
    return `<label class="recap-row">
      <input type="checkbox" value="${esc(m.id)}" ${m.recording?'disabled':''} ${selected.has(m.id)?'checked':''}><span class="recap-row-body">
      <span class="recap-row-heading"><strong>${esc(m.title)}</strong><small>${esc(activityDate(m))}</small></span>
      ${!showProject?'':`<small>${esc(m.project_name || 'No project')}</small>`}
      <span class="recap-example">${m.recording?'<span class="recap-recording">Recording</span>':esc(m.preview[0]?.statement || (m.has_transcript?'No shared open follow-ups':'No transcript yet'))}
      ${!m.recording && m.count>1?`<small>+${m.count-1} more</small>`:''}</span></span></label>`;
  }
  function renderExternal() {
    const others = rows.filter(isExternal);
    const projects = new Map(others.map(m=>[m.project_id || ':none',m.project_name || 'No project']));
    const options = '<option value="">All other projects</option>' + [...projects].sort((a,b)=>a[1].localeCompare(b[1]))
      .map(([id,name])=>`<option value="${esc(id)}">${esc(name)}</option>`).join('');
    if (projectFilter.innerHTML !== options) {
      const filter = projectFilter.value;
      projectFilter.innerHTML = options;
      projectFilter.value = projects.has(filter) ? filter : '';
    }
    const term = externalSearch.value.trim().toLocaleLowerCase();
    const results = others.filter(m=>(!projectFilter.value || (m.project_id || ':none')===projectFilter.value) && matches(m,term));
    externalList.innerHTML = results.slice(0,externalLimit).map(m=>rowHTML(m,true)).join('');
    externalList.hidden = !results.length;
    q('[data-external-empty]').textContent = ready && !results.length ? (others.length?'No matching meetings.':'No meetings from other projects.') : '';
    externalMore.hidden = results.length<=externalLimit;
  }
  function render() {
    const term = search.value.trim().toLocaleLowerCase();
    const primary = rows.filter(m=>!isExternal(m));
    q('[data-primary-heading]').textContent = grouped() ? (project===':new' ? 'New project' : primary[0]?.project_name || modal.querySelector('#new-project')?.selectedOptions[0]?.label || 'Current project') : 'Previous meetings';
    visible = primary.filter(m=>matches(m,term));
    search.hidden = primary.length <= pageSize && !term;
    more.hidden = limit >= visible.length;
    q('.recap-list').hidden = !visible.length;
    q('.recap-all span').textContent = term ? 'Select search results' : previousId ? 'Select all series meetings' : project ? 'Select all project meetings' : 'Select all meetings';
    list.innerHTML = visible.slice(0,limit).map(m=>rowHTML(m,!project)).join('');
    external.hidden = !grouped();
    if (grouped()) renderExternal();
    if (ready) status.textContent = visible.length ? '' : term ? 'No matching meetings.' : 'No previous meetings.';
    updateChecks();
  }
  function finish(data, ids) {
    rows = data;
    const available = new Set(rows.filter(m => !m.recording).map(m => m.id));
    selected = new Set((ids ?? (project || previousId ? rows.filter(m=>!isExternal(m)).map(m=>m.id) : [])).filter(id => available.has(id)));
    ready = true;
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = false;
    if (crossSelection().include_other_projects) external.open = true;
    render(); refreshPreview();
  }
  async function load(projectId, initialIds = savedIds) {
    clearTimeout(availabilityTimer);
    const version = ++generation;
    project = projectId;
    external.open = false; externalLimit = pageSize; externalSearch.value = ''; projectFilter.value = '';
    rows = []; selected.clear(); ready = false; limit = pageSize; search.value = '';
    refreshPreview();
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = true;
    render();
    status.textContent = 'Loading previous meetings…';
    const params = new URLSearchParams();
    if (meetingId) params.set('meeting_id',meetingId);
    else if (previousId) params.set('previous_id', previousId);
    else if (project && project!==':new') params.set('project_id',project);
    if (grouped()) params.set('include_other_projects','true');
    const url = '/meeting-recap-sources?' + params;
    const current = () => version === generation && root.isConnected && modal.open;
    async function checkAvailability() {
      if (!current()) return;
      try {
        if (document.visibilityState === 'visible' && !modal.querySelector('.dialog-body').inert) {
          const data = await api(url);
          if (current() && !modal.querySelector('.dialog-body').inert && JSON.stringify(data) !== JSON.stringify(rows)) {
            const oldSize = selected.size;
            const focusId = root.querySelector('.recap-row input:focus')?.value;
            rows = data;
            selected = new Set(data.filter(m => !m.recording && selected.has(m.id)).map(m => m.id));
            render();
            if (focusId) root.querySelector(`input:not(:disabled)[value="${CSS.escape(focusId)}"]`)?.focus({preventScroll:true});
            if (selected.size !== oldSize) {
              refreshPreview();
              status.textContent = 'An unavailable meeting was removed from your selection.';
            }
          }
        }
      } catch { /* Saving also rechecks source availability on the server. */ }
      if (current()) availabilityTimer = setTimeout(checkAvailability, 5000);
    }
    try {
      const data = await api(url);
      if (current()) {
        finish(data, initialIds);
        availabilityTimer = setTimeout(checkAvailability, 5000);
      }
    } catch (error) {
      if (version !== generation || !root.isConnected || !modal.open) return;
      status.textContent = error.message || 'Could not load previous meetings.';
      retry.hidden = false;
      omit.hidden = !!meetingId;
    }
  }
  search.oninput = () => { limit = pageSize; render(); };
  search.onkeydown = event => { if (event.key === 'Enter') event.preventDefault(); };
  externalSearch.oninput = projectFilter.onchange = () => { externalLimit=pageSize; renderExternal(); };
  externalSearch.onkeydown = search.onkeydown;
  externalMore.onclick = () => {
    const start = externalLimit;
    externalLimit += pageSize; renderExternal(); externalList.querySelectorAll('input')[start]?.focus();
  };
  list.onchange = externalList.onchange = ({target}) => {
    if (!target.matches('input[type=checkbox]:enabled')) return;
    target.checked ? selected.add(target.value) : selected.delete(target.value);
    updateChecks(); refreshPreview();
  };
  master.onchange = () => {
    for (const m of visible.filter(m => !m.recording)) master.checked ? selected.add(m.id) : selected.delete(m.id);
    render(); refreshPreview();
  };
  more.onclick = () => {
    const start = limit;
    limit += pageSize; render();
    list.querySelectorAll('input')[start]?.focus();
  };
  retry.onclick = () => load(project);
  omit.onclick = () => { ++generation; finish([], []); };
  modal.addEventListener('close', () => {
    ++generation; ++request; clearTimeout(timer); clearTimeout(availabilityTimer);
  }, {once:true});
  function disable(){
    // An opt-out must cancel both in-flight requests and any previously previewed selection.
    ++generation; ++request;
    clearTimeout(timer);clearTimeout(availabilityTimer);
    rows=[];selected.clear();preview=null;ready=true;
    submit.disabled=false;
  }
  return {load, disable, async save(submitSelection) {
    if (!ready || (selected.size && !preview)) throw new Error('Review the opening preview before saving.');
    const choice = {source_meeting_ids:[...selected], preview_id:preview?.preview_id || null,...crossSelection()};
    const body = modal.querySelector('.dialog-body');
    body.inert = true;
    try { return await submitSelection(choice); }
    catch (error) {
      if (error.status === 409 && !root.closest('[hidden]')) await load(project, [...selected]);
      throw error;
    } finally { body.inert = false; }
  }};
}

export function findPreviousFollowups({api, openDialog, meeting, onSave}) {
  const {knowledge, followups} = meeting;
  const modal = openDialog('Opening recap', recapPickerHTML, async () => {
    await picker.save(choice => api(`/meetings/${meeting.id}/recap-sources`, 'PUT', {
      ...choice, knowledge_revision:knowledge.revision, recap_revision:followups.recap_revision
    }));
    await onSave();
  }, 'Save recap', {className:'recap-dialog', focusSelector:'[data-close]'});
  const picker = mountRecapPicker(modal, {api, meetingId:meeting.id, seriesOnly:Boolean(followups.previous_id), savedIds:followups.source_meeting_ids});
  picker.load(knowledge.project_id);
}
