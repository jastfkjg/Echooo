import {recapContent} from './recap-content.js?v=opening-room-2';
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = new Intl.DateTimeFormat('en-US', {year:'numeric', month:'short', day:'numeric'});
const activityDate = m => date.format((m.last_activity_at ?? m.created_at) * 1000);
const pageSize = 6;

export const recapPickerHTML = `<section class="recap-picker" aria-labelledby="recap-question">
  <h3 id="recap-question">What should we bring into this meeting? <small>(optional)</small></h3>
  <p class="recap-description muted"></p>
  <div class="recap-columns"><div class="recap-history">
    <div class="recap-heading"><h4>Previous meetings</h4><span class="recap-count" role="status"></span></div>
    <input type="search" class="recap-search" aria-label="Find a meeting" placeholder="Find a meeting" hidden>
    <div class="recap-list"><label class="recap-all"><input type="checkbox"><span>Select all meetings</span></label>
      <div class="recap-rows"></div></div>
    <p class="recap-status muted" role="status"></p>
    <div class="actions"><button type="button" class="meeting-text-button" data-more hidden>Show more meetings</button>
    <button type="button" class="meeting-text-button" data-retry hidden>Try again</button>
    <button type="button" class="meeting-text-button" data-omit hidden>Continue without a recap</button></div>
  </div><aside class="recap-card" aria-label="Your opening card">
    <h4>Your opening card</h4><p data-total role="status"></p><div data-content></div>
    <button type="button" class="meeting-text-button" data-preview-retry hidden>Refresh preview</button>
    <p data-delivery>When Echooo joins, it posts this recap to everyone in the meeting chat.</p>
  </aside></div></section>`;

export function mountRecapPicker(modal, {api, meetingId, previousId, savedIds = null}) {
  const root = modal.querySelector('.recap-picker'), q = selector => root.querySelector(selector);
  const search = q('input[type=search]'), master = q('.recap-all input'), list = q('.recap-rows');
  const status = q('.recap-status'), more = q('[data-more]'), retry = q('[data-retry]'), omit = q('[data-omit]');
  const submit = modal.querySelector('button[type=submit]');
  let rows = [], visible = [], selected = new Set(), limit = pageSize, generation = 0, ready = false, project = '';

  let preview = null, request = 0, timer, availabilityTimer;
  function updateChecks() {
    const selectable = visible.filter(m => !m.recording);
    q('.recap-count').textContent = ready ? `${selected.size} of ${rows.filter(m => !m.recording).length} selected` : '';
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
          project_id:previousId ? null : project || null, meeting_id:meetingId || null});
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
  function render() {
    const term = search.value.trim().toLocaleLowerCase();
    visible = rows.filter(m => !term || [m.title, m.project_name, activityDate(m)].join(' ').toLocaleLowerCase().includes(term));
    search.hidden = rows.length <= pageSize;
    more.hidden = limit >= visible.length;
    q('.recap-list').hidden = !visible.length;
    q('.recap-all span').textContent = term ? 'Select search results' : previousId ? 'Select all series meetings' : project ? 'Select all project meetings' : 'Select all meetings';
    list.innerHTML = visible.slice(0,limit).map(m => `<label class="recap-row">
      <input type="checkbox" value="${esc(m.id)}" ${m.recording?'disabled':''} ${selected.has(m.id)?'checked':''}><span class="recap-row-body">
      <span class="recap-row-heading"><strong>${esc(m.title)}</strong><small>${esc(activityDate(m))}</small></span>
      ${project?'':`<small>${esc(m.project_name || 'No project')}</small>`}
      <span class="recap-example">${m.recording?'<span class="recap-recording">Recording</span>':esc(m.preview[0]?.statement || (m.has_transcript?'No shared open follow-ups':'No transcript yet'))}
      ${!m.recording && m.count>1?`<small>+${m.count-1} more</small>`:''}</span></span></label>`).join('');
    if (ready) status.textContent = visible.length ? '' : term ? 'No matching meetings.' : 'No previous meetings.';
    updateChecks();
  }
  function finish(data, ids) {
    rows = data;
    const available = new Set(rows.filter(m => !m.recording).map(m => m.id));
    selected = new Set((ids ?? (project || previousId ? [...available] : [])).filter(id => available.has(id)));
    ready = true;
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = false;
    render(); refreshPreview();
  }
  async function load(projectId, initialIds = savedIds) {
    clearTimeout(availabilityTimer);
    const version = ++generation;
    project = projectId;
    rows = []; selected.clear(); ready = false; limit = pageSize; search.value = '';
    q('.recap-description').textContent = 'Choose meetings to include their discussion and shared follow-ups in your opening recap.';
    refreshPreview();
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = true;
    render();
    if (project === ':new') { finish([], []); return; }
    status.textContent = 'Loading previous meetings…';
    const params = new URLSearchParams();
    if (meetingId) params.set('meeting_id',meetingId);
    else if (previousId) params.set('previous_id', previousId);
    else if (project) params.set('project_id',project);
    const url = '/meeting-recap-sources?' + params;
    const current = () => version === generation && root.isConnected && modal.open;
    async function checkAvailability() {
      if (!current()) return;
      try {
        if (document.visibilityState === 'visible' && !modal.querySelector('.dialog-body').inert) {
          const data = await api(url);
          if (current() && !modal.querySelector('.dialog-body').inert && JSON.stringify(data) !== JSON.stringify(rows)) {
            const oldSize = selected.size;
            const focusId = list.contains(document.activeElement) && document.activeElement.value;
            rows = data;
            selected = new Set(data.filter(m => !m.recording && selected.has(m.id)).map(m => m.id));
            render();
            if (focusId) list.querySelector(`input:not(:disabled)[value="${CSS.escape(focusId)}"]`)?.focus({preventScroll:true});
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
  list.onchange = ({target}) => {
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
  return {load, async save(submitSelection) {
    if (!ready || (selected.size && !preview)) throw new Error('Review the opening preview before saving.');
    const choice = {source_meeting_ids:[...selected], preview_id:preview?.preview_id || null};
    const body = modal.querySelector('.dialog-body');
    body.inert = true;
    try { return await submitSelection(choice); }
    catch (error) {
      if (error.status === 409) await load(project, [...selected]);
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
  const picker = mountRecapPicker(modal, {api, meetingId:meeting.id, savedIds:followups.source_meeting_ids});
  picker.load(knowledge.project_id);
}
