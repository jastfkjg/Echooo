export const escapeJira = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const esc = escapeJira;
export function jiraOptions(rows, selected) {
  return rows.map(row => `<option value="${esc(row.id)}" ${row.id === selected ? 'selected' : ''}>${esc(row.name)}</option>`).join('');
}

const localTime = new Intl.DateTimeFormat('en-US', {dateStyle:'medium', timeStyle:'short'});
const externalIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18 18 6M7 6h11v11"/></svg>';
const action = (name, text, style='') => `<button type="button" class="btn ${style}" id="${name}">${text}</button>`;
function siteLabel(site, sites) {
  if (!site?.name) return site?.url || 'Jira';
  if (sites.some(s=>s.id!==site.id && s.name===site.name)) return site.name+' ('+site.url+')';
  return site.name;
}
const domainName = (domains, id) => domains.find(d => d.id === id)?.name || 'Project';

export function jiraProjectLink(binding) {
  const label = esc(binding.project.name) + ' (' + esc(binding.project.key) + ')';
  let site;
  try { site = new URL(binding.url); } catch { return label; }
  if (site.protocol !== 'https:' || site.username || site.password) return label;
  const url = site.origin + '/browse/' + encodeURIComponent(binding.project.key);
  return `<a href="${esc(url)}" rel="noopener noreferrer" target="_blank">${label}${externalIcon}</a>`;
}

export function unboundProjects(domains, bindings) {
  const taken = new Set(bindings.map(row=>row.domain_id));
  return domains.filter(d=>!taken.has(d.id));
}

export function connectionContent(state, domains) {
  const {configured, sites, bindings, check} = state;
  const connected = sites.length > 0;
  const problem = connected && check && check.status !== 'ok';
  const retry = problem && check.status === 'error';
  const status = !configured ? 'Setup required' : !connected ? 'Not connected' :
    problem ? (check.status==='reconnect' ? 'Reconnect required' : 'Check failed') : 'Connected';
  const message = !configured ? 'Ask your administrator to configure Jira Cloud on this server.'
    : !connected ? 'Connect Jira to track tickets and review meeting actions.'
    : sites.map(s=>esc(siteLabel(s,sites))).join(', ');
  const last = check?.checked_at ? new Date(check.checked_at*1000) : null;
  const stamp = last && !Number.isNaN(last.valueOf()) ?
    `Last checked <time datetime="${last.toISOString()}">${esc(localTime.format(last))}</time>` : 'Not tested yet';
  const free = unboundProjects(domains,bindings);
  const rows = bindings.map(b=>{
    const name = esc(domainName(domains,b.domain_id)), title = esc(b.domain_id);
    const site = sites.find(s=>s.id===b.site_id);
    return `<li class="jc-binding">
      <strong><a href="#domain/${encodeURIComponent(b.domain_id)}/memories">${name}</a></strong>
      <div class="jc-target">${jiraProjectLink(b)}<small>${esc(siteLabel(site || b,sites))} · ${esc(b.issue_type.name)}</small></div>
      <div class="jc-actions">
        ${configured?`<button type="button" class="btn" data-edit="${title}" aria-label="Edit binding for ${name}">Edit</button>`:''}
        <button type="button" class="btn subtle" data-unbind="${title}" aria-label="Unbind ${name}">Unbind</button>
      </div></li>`;
  }).join('');
  return `<div class="heading"><h1>Connections</h1></div>
    <section class="jc-account" aria-labelledby="jc-service">
      <div><div class="jc-title"><h2 id="jc-service">Jira Cloud</h2>
        <span class="jc-state${!configured||!connected?'':problem?' is-error':' is-ok'}">${status}</span></div>
        <p>${message}</p>
        <small><a href="/privacy#jira" target="_blank" rel="noopener">How Echooo uses Jira data</a></small>
        ${connected&&configured?`<small>${stamp}</small>`:''}
        ${connected&&configured&&check?`<p class="jc-result${problem?' is-error':''}" role="status">${esc(check.message)}</p>`:''}
      </div>
      <div class="jc-actions">
      ${!connected ? (configured?action('connect-jira','Connect Jira','primary'):'') :
        (configured ? (problem?action('reconnect-jira','Reconnect',retry?'':'primary'):'') +
          action('test-jira',retry?'Try again':'Test connection',retry?'primary':''):'') +
          action('disconnect-jira','Disconnect','subtle')}
      </div>
    </section>
    <p id="jira-error" role="alert" hidden></p>
    ${!connected?'':`<section aria-labelledby="jc-bindings">
      <div class="jc-bind-head"><h2 id="jc-bindings">Project bindings</h2>
        ${configured&&free.length?action('bind-jira','Bind project',bindings.length?'':'primary'):''}</div>
      ${rows?`<ul class="jc-bind-list">${rows}</ul>`:
        `<p class="jc-empty">${domains.length?'Choose where meeting actions go in Jira.':'<a href="#domains">Create an Echooo project</a> to bind it to Jira.'}</p>`}
    </section>`}`;
}

const field = (name,label,options) => `<div class="form-field"><label for="jira-${name}">${label}</label>
  <select id="jira-${name}" name="${name}" required>${options}</select></div>`;

const destination = (site,project,type) => `${esc(project.name)} (${esc(project.key)})<small>${esc(site)} · ${esc(type.name)}</small>`;

export function bindingComparison(binding, site, project, type, sites) {
  if (!binding || !site || !project || !type || (binding.site_id===site.id &&
      binding.project.id===project.id && binding.issue_type.id===type.id)) return '';
  const oldSite = sites.find(s=>s.id===binding.site_id);
  const moved = binding.site_id!==site.id || binding.project.id!==project.id;
  return `<dl><dt>Current</dt><dd>${destination(siteLabel(oldSite||binding,sites),binding.project,binding.issue_type)}</dd>
    <dt>New</dt><dd>${destination(siteLabel(site,sites),project,type)}</dd></dl>
    <p>${moved?'Tracking will switch to the new project.':'New tickets will use the selected issue type.'} Existing Jira tickets will stay unchanged.</p>`;
}

function editBinding({api, openDialog, state, domains, binding, done, reconnect, refresh}) {
  const {sites,bindings,account_id} = state;
  const available = unboundProjects(domains,bindings);
  const domain = binding ?
    `<p class="jc-domain">${esc(domainName(domains,binding.domain_id))}</p>` :
    field('domain','Echooo project',jiraOptions(available));
  const modal = openDialog(binding?'Edit Jira binding':'Bind Jira project',
    domain + field('site','Jira site',jiraOptions(sites.map(s=>({...s,name:siteLabel(s,sites)})),binding?.site_id)) +
    field('project','Jira project','') + field('type','Issue type','') +
    `<div class="jc-notice"><p role="status" data-load></p><button type="button" class="btn" data-retry hidden>Try again</button>
      <button type="button" class="btn" data-reconnect hidden>Reconnect</button></div>
      <div class="jc-compare" aria-live="polite" hidden></div>
      <button type="button" class="btn" data-refresh hidden>Refresh bindings</button>`, async (fd,form) => {
      if (!valid()) throw new Error('Choose a Jira project and issue type.');
      const id = binding?.domain_id || fd.get('domain');
      await saving(form, async () => {
        try {
          const row = await api('/jira/projects/'+encodeURIComponent(id),'PUT',{
            site_id:site.value,project_id:project.value,type_id:type.value,
            expected_binding_id:binding?.id || null,account_id
          });
          done(row);
        } catch (error) {
          if (error.status===409 || error.status===404) {
            stale=true;
            save.hidden=true;
            q('[data-refresh]').hidden=false;
          } else if (error.status===401) auth.hidden=false;
          throw error;
        }
      });
    }, binding?'Confirm change':'Save binding',{className:'jc-dialog'});
  const root = modal.querySelector('form'), q = s=>root.querySelector(s);
  const site=q('[name=site]'), project=q('[name=project]'), type=q('[name=type]');
  const notice=q('[data-load]'), retry=q('[data-retry]'), auth=q('[data-reconnect]');
  const save=q('[type=submit]'), compare=q('.jc-compare');
  let version=0, projects=[], types=[], stale=false, loading=false;
  const selection=()=>[sites.find(s=>s.id===site.value),projects.find(p=>p.id===project.value),types.find(t=>t.id===type.value)];
  const valid=()=>!loading && !stale && selection().every(Boolean) && (!binding || !!bindingComparison(binding,...selection(),sites));
  function update() {
    compare.innerHTML=bindingComparison(binding,...selection(),sites);
    compare.hidden=!compare.innerHTML;
    save.disabled=!valid();
  }
  async function load(fromSite,refreshCatalog=false) {
    const request=++version;
    const current=()=>request===version && modal.open && root.isConnected;
    loading=true;
    types=[];
    type.replaceChildren();
    type.disabled=retry.hidden=auth.hidden=true;
    notice.textContent='Loading…';
    if(fromSite){ projects=[];project.replaceChildren();project.disabled=true; }
    update();
    const path='/jira/sites/'+encodeURIComponent(site.value)+'/projects';
    const query=refreshCatalog?'?refresh=true':'';
    const original=binding?.site_id===site.value;
    let failedSite=fromSite;
    try {
      if(fromSite){
        const list=await api(path+query);
        if(!current())return;
        projects=list;
        const missing=original && !projects.some(p=>p.id===binding.project.id);
        project.innerHTML=(missing?'<option value="">Choose a replacement project</option>':'')+
          jiraOptions(projects.map(p=>({...p,name:p.name+' ('+p.key+')'})),original?binding.project.id:null);
        project.disabled=!projects.length;
      }
      if(!project.value){
        notice.textContent=original?'The current Jira project is unavailable.':'No Jira projects found. Check your access.';
        retry.hidden=false;
        failedSite=true;
        return;
      }
      failedSite=false;
      const options=await api(path+'/'+encodeURIComponent(project.value)+'/types'+query);
      if(!current())return;
      types=options;
      const same=original && project.value===binding.project.id;
      const missing=same && !types.some(t=>t.id===binding.issue_type.id);
      const preferred=same?binding.issue_type.id:types.find(t=>t.name.toLowerCase()==='task')?.id;
      type.innerHTML=(missing?'<option value="">Choose another issue type</option>':'')+jiraOptions(types,preferred);
      type.disabled=!types.length;
      notice.textContent=missing?'The current issue type is unavailable.':types.length?'':'No creatable issue types found. Check your access.';
      retry.hidden=!!types.length&&!missing;
    } catch(error) {
      if(!current())return;
      notice.textContent=error.message;
      retry.hidden=false;
      auth.hidden=error.status!==401 && error.status!==403;
    } finally {
      if(current()){
        loading=false;
        retry.onclick=()=>load(failedSite,true);
        update();
      }
    }
  }
  site.onchange=()=>load(true);
  project.onchange=()=>load(false);
  type.onchange=update;
  auth.onclick=()=>{modal.close();reconnect();};
  q('[data-refresh]').onclick=()=>{modal.close();refresh();};
  load(true);
}

async function saving(form, work) {
  const modal = form.closest('dialog'), prevent = event=>event.preventDefault();
  const save = form.querySelector('[type=submit]'), label=save.textContent;
  modal.addEventListener('cancel',prevent);
  form.inert=true;
  save.textContent='Saving…';
  try { await work(); }
  finally {
    modal.removeEventListener('cancel',prevent);
    form.inert=false;
    save.textContent=label;
  }
}

export async function showConnections({api, shell, domains, openDialog, isCurrent}) {
  shell('<div class="jc" aria-busy="true"><h1>Connections</h1></div>', 'Connections');
  const root = document.querySelector('.workspace .jc'), q = s=>root.querySelector(s);
  const live = ()=>isCurrent() && root.isConnected;
  let state, version=0;
  function paint(focus) {
    if(!live())return;
    root.innerHTML=connectionContent(state,domains);
    root.removeAttribute('aria-busy');
    if(focus)q(focus)?.focus({preventScroll:true});
  }
  function warn(error) {
    if(!live())return;
    const alert=q('#jira-error');
    alert.hidden=false;
    alert.textContent=error.message+' ';
    const refresh=document.createElement('button');
    refresh.className='btn';
    refresh.textContent='Refresh';
    refresh.onclick=load;
    alert.append(refresh);
  }
  async function load(){
    const turn=++version;
    root.setAttribute('aria-busy','true');
    try {
      const next=await api('/jira');
      if(!live()||turn!==version)return;
      state=next;
      paint();
    } catch(error) {
      if(!live()||turn!==version)return;
      root.removeAttribute('aria-busy');
      root.innerHTML='<h1>Connections</h1><p id="jira-error" role="alert"></p>';
      warn(error);
    }
  }
  function confirm(title, body, label, work, danger=false) {
    const modal=openDialog(title,body + '<button class="btn" type="button" data-refresh hidden>Refresh bindings</button>',
      async (_,form)=>saving(form,async()=>{
        try { await work(); }
        catch(error) {
          if(error.status===409){
            form.querySelector('[type=submit]').hidden=true;
            form.querySelector('[data-refresh]').hidden=false;
          }
          throw error;
        }
      }),label,{className:'jc-dialog'+(danger?' jc-danger':'')});
    modal.querySelector('[data-refresh]').onclick=()=>{modal.close();load();};
  }
  async function authorize() {
    const result=await api('/jira/connect','POST',{account_id:state.account_id??null});
    if(live())location.assign(result.url);
  }
  const reconnect=()=>confirm('Reconnect Jira?',
    '<p>Sign in with the same Atlassian account and authorize all linked sites. Your project bindings will be kept.</p>',
    'Reconnect',authorize);
  root.onclick=async event=>{
    const button=event.target.closest('button');
    if(!button||button.disabled||root.getAttribute('aria-busy')==='true'||!state)return;
    const binding=state.bindings.find(b=>b.domain_id===(button.dataset.edit||button.dataset.unbind));
    if(button.id==='reconnect-jira'){reconnect();return;}
    if(button.id==='disconnect-jira'){
      const expected=state.bindings.map(b=>b.id);
      const count=expected.length;
      confirm('Disconnect Jira?',`<p>${count?`This will remove ${count} project binding${count===1?'':'s'} and stop Jira tracking. `:''}Existing tickets and comments will stay in Jira.</p>`,
        'Disconnect',async()=>{
          await api('/jira','DELETE',{account_id:state.account_id,expected_binding_ids:expected});
          state={...state,sites:[],bindings:[],account_id:null,check:null};paint();
        },true);
      return;
    }
    if(binding && button.dataset.unbind){
      confirm('Unbind Jira project?',`<p><strong>${esc(domainName(domains,binding.domain_id))}</strong> will stop tracking and sending updates to ${jiraProjectLink(binding)}. Existing tickets and comments will stay in Jira.</p>`,
        'Unbind project',async()=>{
          await api('/jira/projects/'+encodeURIComponent(binding.domain_id),'DELETE',{
            expected_binding_id:binding.id,account_id:state.account_id});
          state.bindings=state.bindings.filter(b=>b.id!==binding.id);
          paint();
        },true);
      return;
    }
    if(button.id==='bind-jira'||binding){
      editBinding({api,openDialog,state,domains,binding,reconnect,refresh:load,done:row=>{
        if(binding)state.bindings=state.bindings.map(b=>b.id===binding.id?row:b);
        else state.bindings.push(row);
        paint();
      }});
      return;
    }
    if(!['connect-jira','test-jira'].includes(button.id))return;
    root.setAttribute('aria-busy','true');
    button.disabled=true;
    const label=button.textContent;
    button.textContent=button.id==='test-jira'?'Testing…':'Connecting…';
    try {
      if(button.id==='connect-jira')await authorize();
      else {
        state.check=await api('/jira/test','POST',{account_id:state.account_id});
        paint('#test-jira');
      }
    } catch(error){warn(error);}
    finally {
      button.disabled=false;button.textContent=label;root.removeAttribute('aria-busy');
    }
  };
  await load();
}
