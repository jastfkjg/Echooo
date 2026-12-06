export const escapeJira = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const esc = escapeJira;
export function jiraOptions(rows, selected) {
  return rows.map(row => `<option value="${esc(row.id)}" ${row.id === selected ? 'selected' : ''}>${esc(row.name)}</option>`).join('');
}

export async function showConnections({api, shell, domains, openDialog, isCurrent}) {
  const state = await api('/jira');
  if (!isCurrent()) return;
  const connected = state.sites.length > 0;
  const projectName = id => domains.find(d => d.id === id)?.name || 'Project';
  shell(`<div class="heading"><h1>Connections</h1></div><section class="settings-section"><div><h3>Jira Cloud</h3>
    <p>${!state.configured ? 'Ask your administrator to configure Jira on the Echooo server.' : connected ? state.sites.map(s => esc(s.name)).join(', ') : 'Connect your account to link meeting actions to Jira issues.'}</p></div>
    ${connected ? '<button class="btn" id="disconnect-jira">Disconnect</button>' : '<button class="btn primary" id="connect-jira" '+(!state.configured?'disabled':'')+'>Connect Jira</button>'}</section>
    ${connected ? `<div class="list-head"><h2>Project bindings</h2><button id="bind-jira" class="btn">Bind project</button></div>
      ${state.bindings.map(b => `<div class="session-row"><div><h3>${esc(projectName(b.domain_id))}</h3><p>${esc(b.project.name)} · ${esc(b.project.key)} · ${esc(b.issue_type.name)}</p><small>${esc(b.url)}</small></div>
        <button class="btn" data-unbind="${esc(b.domain_id)}">Unbind</button></div>`).join('') || '<p class="muted">Choose which Jira project receives meeting actions.</p>'}` : ''}
    <p role="alert" class="meeting-warning" id="jira-error"></p>`, 'Connections');
  const root = document.querySelector('.workspace');
  const reload = () => showConnections({api,shell,domains,openDialog,isCurrent});
  const bind = (selector, handler) => {
    root.querySelectorAll(selector).forEach(btn => btn.onclick = async () => {
      btn.disabled = true;
      try { await handler(btn); }
      catch (e) { root.querySelector('#jira-error').textContent = e.message; }
      finally { btn.disabled = false; }
    });
  };
  bind('#connect-jira', async () => {location.assign((await api('/jira/connect','POST')).url);});
  bind('#disconnect-jira', () => openDialog('Disconnect Jira?', '<p>Project bindings will be removed. Existing Jira issues will stay in Jira.</p>',
    async () => {await api('/jira','DELETE');await reload();},'Disconnect'));
  bind('[data-unbind]', async btn => {await api('/jira/projects/'+btn.dataset.unbind,'DELETE');await reload();});
  bind('#bind-jira', () => {
    const select = (name,label,options) => `<div class="form-field"><label for="jira-${name}">${label}</label><select id="jira-${name}" name="${name}" required>${options}</select></div>`;
    const modal = openDialog('Bind Jira project', select('domain','Echooo project',jiraOptions(domains))+
      select('site','Jira site',jiraOptions(state.sites))+select('project','Jira project','')+select('type','Issue type','')+
      '<p class="muted" role="status" data-load></p>', async (fd,form) => {
      if (!fd.get('type') || !fd.get('project')) throw new Error('Choose a Jira project and issue type.');
      const submit=form.querySelector('[type=submit]');
      submit.textContent='Saving…';
      try {
        await api('/jira/projects/'+fd.get('domain'),'PUT',{site_id:fd.get('site'),project_id:fd.get('project'),type_id:fd.get('type')});
        await reload();
      } finally { submit.textContent='Save binding'; }
    },'Save binding');
    const site=modal.querySelector('[name=site]'), project=modal.querySelector('[name=project]'), type=modal.querySelector('[name=type]');
    const notice=modal.querySelector('[data-load]');
    const save=modal.querySelector('[type=submit]');
    let version=0;
    async function load(fromSite) {
      const request=++version;
      type.replaceChildren();save.disabled=true;notice.textContent='Loading…';
      try {
        const path='/jira/sites/'+encodeURIComponent(site.value)+'/projects';
        if (fromSite) {
          project.replaceChildren();
          const list=await api(path);
          if(request!==version)return;
          project.innerHTML=jiraOptions(list.map(p=>({...p,name:p.name+' ('+p.key+')'})));
        }
        const list=project.value ? await api(path+'/'+encodeURIComponent(project.value)+'/types') : [];
        if(request!==version)return;
        type.innerHTML=jiraOptions(list,list.find(t=>t.name.toLowerCase()==='task')?.id);
        save.disabled=!type.value || !domains.length;
        notice.textContent=list.length?'':'No creatable issue types found. Check Jira access.';
      } catch(e){if(request===version)notice.textContent=e.message;}
    }
    site.onchange=()=>load(true);project.onchange=()=>load(false);load(true);
  });
}
