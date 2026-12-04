const esc = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = new Intl.DateTimeFormat(undefined, {year:'numeric', month:'short', day:'numeric'});
const countLabel = n => n === 1 ? '1 open follow-up' : `${n} open follow-ups`;

export const seriesPickerHTML = `<div class="series-picker">
  <div class="form-field"><label for="series-search">Search past meetings</label>
    <input id="series-search" type="search" maxlength="120" autocomplete="off" placeholder="Meeting title"></div>
  <p class="series-status muted" role="status"></p><div class="series-results" role="group" aria-label="Meeting series"></div>
  <button type="button" class="meeting-text-button" data-series-more hidden>Show more meetings</button>
  <button type="button" class="meeting-text-button" data-series-retry hidden>Try again</button></div>`;

export function mountSeriesPicker(root, {api, scope, onPreview}) {
  const search = root.querySelector('[type=search]'), list = root.querySelector('.series-results');
  const status = root.querySelector('[role=status]'), retry = root.querySelector('[data-series-retry]');
  const more = root.querySelector('[data-series-more]'), modal = root.closest('dialog');
  let generation = 0, timer, rows = [], choice = null, offset = 0;

  function clear() {
    ++generation;
    clearTimeout(timer);
    rows = [];
    offset = 0;
    choice = null;
    list.replaceChildren();
    retry.hidden = true;
    more.hidden = true;
    onPreview(null);
  }
  function load(delay = 0, append = false) {
    if (!append) clear();
    retry.hidden = true;
    more.disabled = true;
    const version = generation, query = search.value.trim(), params = new URLSearchParams(scope());
    if (query) params.set('q', query);
    if (offset) params.set('offset', offset);
    status.textContent = 'Finding meetings…';
    timer = setTimeout(async () => {
      if (!modal.open || !root.isConnected) return;
      try {
        const data = await api('/meeting-series?' + params);
        if (version !== generation || !modal.open || !root.isConnected) return;
        const start = rows.length;
        offset += data.series.length;
        const added = data.series.filter(s => !rows.some(old => old.project_id === s.project_id && old.series_id === s.series_id));
        rows.push(...added);
        status.textContent = rows.length
          ? (query ? 'Matching series' : 'Recent series')
          : (query ? 'No matching meetings. Try another title.' : 'No completed project meetings yet.');
        list.insertAdjacentHTML('beforeend', added.map((s, i) => `<div class="series-row"><label>
          <input type="radio" name="meeting-series-choice" value="${start+i}" aria-controls="series-preview-${start+i}">
          <span><strong>${esc(s.title)}</strong><small>${esc(s.project_name)} · ${esc(date.format(s.created_at * 1000))} · ${countLabel(s.count)}</small>
            ${s.matched_title && s.matched_title !== s.title ? `<small>Includes “${esc(s.matched_title)}”</small>` : ''}</span></label>
          <div class="series-preview" id="series-preview-${start+i}" hidden>${s.count
            ? `<ul>${s.preview.map(item => `<li>${esc(item)}</li>`).join('')}</ul>${s.count > s.preview.length ? `<small>Showing ${s.preview.length} of ${s.count} follow-ups</small>` : ''}`
            : '<small>No shared open follow-ups.</small>'}</div></div>`).join(''));
        more.disabled = false;
        more.hidden = !data.has_more;
        if (append && added.length) list.querySelector(`input[value="${start}"]`).focus();
      } catch (error) {
        if (version !== generation || !root.isConnected || !modal.open) return;
        status.textContent = error.message || 'Could not load meetings.';
        more.hidden = true;
        retry.hidden = false;
      }
    }, delay);
  }
  list.onchange = event => {
    const radio = event.target.closest('input[type=radio]');
    if (!radio) return;
    choice = rows[Number(radio.value)];
    list.querySelectorAll('.series-preview').forEach(panel => { panel.hidden = panel.id !== radio.getAttribute('aria-controls'); });
    onPreview(choice);
  };
  search.oninput = () => load(180);
  search.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); if (!event.isComposing) load(); }
  };
  more.onclick = () => load(0, true);
  retry.onclick = () => load(0, offset > 0);
  modal.addEventListener('close', () => { ++generation; clearTimeout(timer); }, {once:true});
  return {load, clear, get choice() { return choice; }};
}

export function findPreviousFollowups({api, openDialog, meeting, onSave}) {
  const {knowledge, followups} = meeting;
  const modal = openDialog('Find previous follow-ups', seriesPickerHTML, async () => {
    const series = picker.choice;
    if (!series) throw new Error('Choose a meeting series.');
    await api(`/meetings/${meeting.id}/continuation`, 'POST', {
      previous_id:series.id, project_id:series.project_id,
      knowledge_revision:knowledge.revision, recap_revision:followups.recap_revision
    });
    await onSave(series);
  }, 'Continue series');
  const confirm = modal.querySelector('button[type=submit]');
  const picker = mountSeriesPicker(modal.querySelector('.series-picker'), {api,
    scope:() => ({meeting_id:meeting.id}), onPreview:series => { confirm.disabled = !series; }});
  picker.load();
}
