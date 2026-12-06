const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function recapContent(sections, action = () => '') {
  return sections.map(section => {
    const content = section.key === 'summary'
      ? section.lines.map(line => `<p>${esc(line.text)}</p>`).join('')
      : `<ul>${section.lines.map(line => `<li>${esc(line.text)}${action(line)}</li>`).join('')}</ul>`;
    return `<section class="recap-part"><h5>${esc(section.title)}</h5>${content}</section>`;
  }).join('');
}

export function sectionChoices(sections, selected) {
  return sections.map(({key, title}) =>
    `<label class="recap-choice"><input type="checkbox" name="section" value="${esc(key)}" ${selected.includes(key) ? 'checked' : ''}>${esc(title)}</label>`).join('');
}
