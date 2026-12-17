import test from 'node:test';
import assert from 'node:assert/strict';
import {bindingComparison,connectionContent,jiraProjectLink,showConnections,unboundProjects} from '../web/jira-connections.js';

const domains=[{id:'p',name:'Project <one>'},{id:'q',name:'Second'}];
const site={id:'s',url:'https://atlas.atlassian.net',name:'Atlas'};
const site2={id:'t',url:'https://other.atlassian.net',name:'Other'};
const project={id:'100',key:'DEL',name:'Delivery <Atlas>'};
const type={id:'2',name:'Bug'};
const binding={id:'b',domain_id:'p',site_id:'s',url:site.url,project,issue_type:type};
const connected={configured:true,account_id:'grant',sites:[site,site2],bindings:[binding]};

test('setup, disconnected, verified and expired grants show distinct actions and local timestamps',()=>{
  const empty={configured:false,sites:[],bindings:[]};
  const setup=connectionContent(empty,domains);
  assert.match(setup,/Setup required/);
  assert.doesNotMatch(setup,/id="(connect|bind|test)-jira"/);
  const disconnected=connectionContent({...empty,configured:true},domains);
  assert.ok(disconnected.includes('href="/privacy#jira"'));
  assert.match(disconnected,/id="connect-jira"/);
  const valid=connectionContent({...connected,check:{checked_at:1700000000,status:'ok',message:'Verified.'}},domains);
  assert.match(valid,/Last checked <time datetime="2023-11-14T22:13:20.000Z"/);
  assert.match(valid,/id="test-jira"/);
  assert.doesNotMatch(valid,/id="reconnect-jira"/);
  const expired=connectionContent({...connected,check:{status:'reconnect',message:'Auth <expired>'}},domains);
  assert.match(expired,/id="reconnect-jira"/);
  assert.match(expired,/Auth &lt;expired&gt;/);
  assert.doesNotMatch(expired,/<expired>|<one>|<Atlas>/);
  const temporary=connectionContent({...connected,check:{status:'error',message:'Unavailable'}},domains);
  assert.match(temporary,/class="btn primary" id="test-jira">Try again/);
  assert.doesNotMatch(temporary,/Reconnect required/);
});

test('bound projects are edited separately, destinations are escaped and external links are restricted',()=>{
  assert.deepEqual(unboundProjects(domains,[binding]),[domains[1]]);
  const html=connectionContent(connected,[domains[0]]);
  assert.doesNotMatch(html,/id="bind-jira"/);
  assert.match(html,/data-edit="p"/);
  assert.match(html,/data-unbind="p"/);
  assert.match(html,/href="https:\/\/atlas.atlassian.net\/browse\/DEL" rel="noopener noreferrer" target="_blank"/);
  assert.doesNotMatch(jiraProjectLink({...binding,url:'javascript:foo()'}),/href/);
  assert.equal(bindingComparison(binding,site,project,type,[site]),'');
  const change=bindingComparison(binding,site2,project,type,[site,site2]);
  assert.match(change,/Current.*Atlas · Bug/s);
  assert.match(change,/New.*Other · Bug/s);
  assert.match(change,/Tracking will switch/);
  assert.match(bindingComparison(binding,site,project,{id:'3',name:'Task'},[site]),/New tickets/);
});

// Capture the actual settings handlers without starting a browser.
async function mount(t, api) {
  const previous=globalThis.document;
  t.after(()=>{globalThis.document=previous;});
  const attrs=new Map();
  const root={isConnected:true,setAttribute:(k,v)=>attrs.set(k,v),removeAttribute:k=>attrs.delete(k),
    getAttribute:k=>attrs.get(k),querySelector:()=>null};
  globalThis.document={querySelector:()=>root};
  const dialog={open:true,addEventListener(){},removeEventListener(){},close(){this.open=false;}};
  const controls=new Map();
  const q=selector=>{
    if(!controls.has(selector)){
      const field={replaceChildren(){this.value='';}};
      if(selector.startsWith('[name='))Object.defineProperty(field,'innerHTML',{set(html){
        this.value=html.match(/value="([^"]*)" selected/)?.[1] ?? html.match(/value="([^"]*)"/)?.[1] ?? '';
      }});
      controls.set(selector,field);
    }
    return controls.get(selector);
  };
  const form={isConnected:true,closest:()=>dialog,querySelector:q};
  dialog.querySelector=selector=>selector==='form'?form:q(selector);
  await showConnections({api,shell(){},isCurrent:()=>true,domains,openDialog(title,body,submit){
    for(const [,name,options] of body.matchAll(/<select[^>]*name="([^"]+)"[^>]*>(.*?)<\/select>/gs)){
      q('[name='+name+']').innerHTML=options;
    }
    Object.assign(dialog,{title,body,submit:()=>submit({},form)});
    return dialog;
  }});
  const click=(dataset,id)=>root.onclick({target:{closest:()=>({dataset,id})}});
  return {click,dialog,root,q};
}

test('unbind requires confirmation and sends both identities for stale-form protection',async t=>{
  const calls=[];
  const {click,dialog,root}=await mount(t,async (...args)=>{
    calls.push(args);
    return {...connected};
  });
  await click({unbind:'p'});
  assert.equal(calls.length,1);
  assert.match(dialog.body,/Existing tickets and comments will stay in Jira/);
  await dialog.submit();
  assert.deepEqual(calls.at(-1),['/jira/projects/p','DELETE',{account_id:'grant',expected_binding_id:'b'}]);
  assert.doesNotMatch(root.innerHTML,/data-unbind/);
});

test('disconnect verifies the displayed bindings and a stale confirmation offers a refresh',async t=>{
  const calls=[];
  const {click,dialog,q}=await mount(t,async (...args)=>{
    calls.push(args);
    if(args[1]==='DELETE')throw Object.assign(new Error('Bindings changed.'),{status:409});
    return connected;
  });
  await click({},'disconnect-jira');
  assert.equal(calls.length,1);
  assert.match(dialog.body,/remove 1 project binding/);
  await assert.rejects(dialog.submit(),/Bindings changed/);
  assert.deepEqual(calls.at(-1),['/jira','DELETE',{account_id:'grant',expected_binding_ids:['b']}]);
  assert.equal(q('[type=submit]').hidden,true);
  assert.equal(q('[data-refresh]').hidden,false);
});

test('a disconnected page guards the initial account state when starting OAuth',async t=>{
  const calls=[];
  const previous=globalThis.location;
  t.after(()=>{globalThis.location=previous;});
  globalThis.location={assign(){}};
  const {click}=await mount(t,async (...args)=>{
    calls.push(args);
    return args[0]==='/jira'?{configured:true,sites:[],bindings:[]}:{url:'https://example.test'};
  });
  await click({},'connect-jira');
  assert.deepEqual(calls.at(-1),['/jira/connect','POST',{account_id:null}]);
});

test('retry bypasses stale project and issue type catalogs and reselects the saved choices',async t=>{
  const calls=[];
  const {click,q}=await mount(t,async path=>{
    calls.push(path);
    if(path==='/jira')return connected;
    if(path.endsWith('/projects?refresh=true'))return [project];
    if(path.endsWith('/types?refresh=true'))return [type];
    return [];
  });
  await click({edit:'p'});
  await new Promise(done=>setImmediate(done));
  assert.equal(q('[data-retry]').hidden,false);
  await q('[data-retry]').onclick();
  assert.deepEqual(calls.slice(-2),['/jira/sites/s/projects?refresh=true','/jira/sites/s/projects/100/types?refresh=true']);
  assert.equal(q('[name=project]').value,'100');
  assert.equal(q('[name=type]').value,'2');
  assert.equal(q('[data-retry]').hidden,true);
  assert.equal(q('[type=submit]').disabled,true);
});

test('editing preselects the saved issue type and ignores a late site response',async t=>{
  let resolve,loads=0;
  const {click,q}=await mount(t,async path=>{
    if(path==='/jira')return connected;
    if(path.endsWith('/types'))return [{id:'1',name:'Task'},type];
    if(path.includes('/t/'))return new Promise(done=>{resolve=done;});
    loads++;
    return [{id:'101',key:'X',name:'Other'},project];
  });
  await click({edit:'p'});
  await new Promise(done=>setImmediate(done));
  assert.equal(q('[name=project]').value,'100');
  assert.equal(q('[name=type]').value,'2');
  assert.equal(q('[type=submit]').disabled,true);
  const control=q('[name=site]');
  control.value='t';
  const stale=control.onchange();
  control.value='s';
  await control.onchange();
  resolve([{id:'302',name:'Late'}]);
  await stale;
  assert.equal(loads,2);
  assert.equal(q('[name=project]').value,'100');
  q('[name=type]').value='1';
  q('[name=type]').onchange();
  assert.equal(q('[type=submit]').disabled,false);
  assert.match(q('.jc-compare').innerHTML,/Atlas · Task/);
});
