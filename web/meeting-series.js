const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = new Intl.DateTimeFormat(undefined, {year:'numeric', month:'short', day:'numeric'});
const pageSize = 6;

export const recapPickerHTML = `<section class="recap-picker" aria-labelledby="recap-question">
  <h3 id="recap-question">What should we follow up on today? <small>(optional)</small></h3>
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
    <h4>Your opening card</h4><p data-total role="status"></p><ol></ol>
    <p data-delivery>When the meeting starts, you can read this aloud or skip it.</p>
  </aside></div></section>`;

export function mountRecapPicker(modal, {api, meetingId, savedIds = null}) {
  const root = modal.querySelector('.recap-picker'), q = selector => root.querySelector(selector);
  const search = q('input[type=search]'), master = q('.recap-all input'), list = q('.recap-rows');
  const status = q('.recap-status'), more = q('[data-more]'), retry = q('[data-retry]'), omit = q('[data-omit]');
  const submit = modal.querySelector('button[type=submit]');
  let rows = [], visible = [], selected = new Set(), limit = pageSize, generation = 0, ready = false, project = '';

  function updateCard() {
    const chosen = rows.filter(m => selected.has(m.id));
    const total = chosen.reduce((sum, m) => sum + m.count, 0);
    const items = chosen.flatMap(m => m.preview.map(item => ({...item, source:m.title})))
      .sort((a,b) => a.rank - b.rank).slice(0,3);
    q('.recap-count').textContent = ready ? `${chosen.length} of ${rows.length} selected` : '';
    const checked = visible.filter(m => selected.has(m.id)).length;
    master.checked = visible.length > 0 && checked === visible.length;
    master.indeterminate = checked > 0 && checked < visible.length;
    master.disabled = !visible.length;
    q('[data-total]').textContent = !ready ? 'Waiting for meeting history.' : total > 3 ? `Showing 3 of ${total} shared follow-ups`
      : total ? `${total} shared follow-up${total === 1 ? '' : 's'}`
      : chosen.length ? 'These meetings have no shared open follow-ups.' : 'No meetings selected. You can start without a recap.';
    q('.recap-card ol').innerHTML = items.map(item => `<li>${esc(item.statement)}<small>${esc(item.source)}</small></li>`).join('');
    q('.recap-card ol').hidden = !total;
    q('[data-delivery]').hidden = !total;
  }
  function render() {
    const term = search.value.trim().toLocaleLowerCase();
    visible = rows.filter(m => !term || [m.title, m.project_name, date.format(m.created_at * 1000)].join(' ').toLocaleLowerCase().includes(term));
    search.hidden = rows.length <= pageSize;
    more.hidden = limit >= visible.length;
    q('.recap-list').hidden = !visible.length;
    q('.recap-all span').textContent = term ? 'Select search results' : project ? 'Select all project meetings' : 'Select all meetings';
    list.innerHTML = visible.slice(0,limit).map(m => `<label class="recap-row">
      <input type="checkbox" value="${esc(m.id)}" ${selected.has(m.id)?'checked':''}><span class="recap-row-body">
      <span class="recap-row-heading"><strong>${esc(m.title)}</strong><small>${esc(date.format(m.created_at*1000))}</small></span>
      ${project?'':`<small>${esc(m.project_name || 'No project')}</small>`}
      <span class="recap-example">${esc(m.preview[0]?.statement || 'No open follow-ups')}
      ${m.count>1?`<small>+${m.count-1} more</small>`:''}</span></span></label>`).join('');
    if (ready) status.textContent = visible.length ? '' : term ? 'No matching meetings.' : 'No previous meetings.';
    updateCard();
  }
  function finish(data, ids) {
    rows = data;
    const available = new Set(rows.map(m => m.id));
    selected = new Set((ids ?? (project ? [...available] : [])).filter(id => available.has(id)));
    ready = true;
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = false;
    render();
  }
  async function load(projectId) {
    const version = ++generation;
    project = projectId;
    rows = []; selected.clear(); ready = false; limit = pageSize; search.value = '';
    q('.recap-description').textContent = project
      ? 'At the start of this meeting, Echooo will show you the open items from the meetings you keep checked.'
      : 'These are your recent meetings. Check any you want to follow up on, and Echooo will add their open items to your opening card.';
    retry.hidden = true;
    omit.hidden = true;
    submit.disabled = true;
    render();
    if (project === ':new') { finish([], []); return; }
    status.textContent = 'Loading previous meetings…';
    const params = new URLSearchParams();
    if (meetingId) params.set('meeting_id',meetingId);
    else if (project) params.set('project_id',project);
    try {
      const data = await api('/meeting-recap-sources?' + params);
      if (version === generation && root.isConnected && modal.open) finish(data, savedIds);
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
    if (!target.matches('input[type=checkbox]')) return;
    target.checked ? selected.add(target.value) : selected.delete(target.value);
    updateCard();
  };
  master.onchange = () => {
    for (const m of visible) master.checked ? selected.add(m.id) : selected.delete(m.id);
    render();
  };
  more.onclick = () => {
    const start = limit;
    limit += pageSize; render();
    list.querySelectorAll('input')[start]?.focus();
  };
  retry.onclick = () => load(project);
  omit.onclick = () => { ++generation; finish([], []); };
  return {load, selection() {
    if (!ready) throw new Error('Wait for the meeting list or try again.');
    return [...selected];
  }};
}

export function findPreviousFollowups({api, openDialog, meeting, onSave}) {
  const {knowledge, followups} = meeting;
  const modal = openDialog('Opening recap', recapPickerHTML, async () => {
    await api(`/meetings/${meeting.id}/recap-sources`, 'PUT', {
      source_meeting_ids:picker.selection(), knowledge_revision:knowledge.revision, recap_revision:followups.recap_revision
    });
    await onSave();
  }, 'Save recap', {className:'recap-dialog', focusSelector:'[data-close]'});
  const picker = mountRecapPicker(modal, {api, meetingId:meeting.id, savedIds:followups.source_meeting_ids});
  picker.load(knowledge.project_id);
}
