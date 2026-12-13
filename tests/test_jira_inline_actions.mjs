import test from 'node:test';
import assert from 'node:assert/strict';
import {mountInlineActions} from '../web/inline-actions.js';

test('changing Jira grants immediately clears review previews and ignores superseded responses', async t=>{
  const prior=globalThis.document;
  globalThis.document={activeElement:null};
  t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
  const body={contains:()=>false};
  const root={isConnected:true,querySelector:s=>s==='[data-items]'?body:{}};
  const requests=[],rows=[];
  let failures=0;
  const actions=mountInlineActions(root,{
    getPanel:()=> 'transcript',
    base:'/meetings/demo',
    api:()=>new Promise((resolve,reject)=>requests.push({resolve,reject})),
    onRows:(list,loaded)=>rows.push([list.map(row=>row.id),loaded]),
    onError:()=>{failures++;}
  });
  const show=key=>actions.update({status:'ended',knowledge:{project_id:'project'},followups:{jira_review_scope:key}});
  const first=show('a');
  requests[0].resolve([{id:'1',title:'Old grant',status:'ready'}]);
  await first;
  assert.match(body.innerHTML,/Old grant/);
  const delayed=show('b');
  assert.doesNotMatch(body.innerHTML,/Old grant/);
  assert.deepEqual(rows.at(-1),[[],false]);
  const next=show('c');
  requests[2].reject(new Error('Offline'));
  await next;
  assert.equal(failures,1);
  const retry=show('c');
  requests[3].resolve([{id:'3',title:'Current',status:'ready'}]);
  await retry;
  requests[1].resolve([{id:'2',title:'Obsolete',status:'ready'}]);
  await delayed;
  assert.deepEqual(rows.at(-1),[['3'],true]);
  assert.match(body.innerHTML,/Current/);
  assert.doesNotMatch(body.innerHTML,/Obsolete/);
});

test('live actions without a binding open the meeting review and stay out of Jira',async t=>{
  const prior=globalThis.document;
  globalThis.document={activeElement:null};
  t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
  const body={contains:()=>false};
  const root={isConnected:true,querySelector:s=>s==='[data-items]'?body:{}};
  let opened;
  const actions=mountInlineActions(root,{
    getPanel:()=> 'transcript',base:'/meetings/demo',api:async()=>[],
    openFinding:id=>{opened=id;},onRows:rows=>assert.deepEqual(rows,[])
  });
  const finding={id:'f',kind:'action_item',status:'provisional',statement:'Send the report',evidence_current:true};
  const meeting={status:'active',recording:true,findings:[finding]};
  await actions.update(meeting);
  assert.match(body.innerHTML,/Send the report/);
  assert.doesNotMatch(body.innerHTML,/Jira/);
  const button={hasAttribute:key=>key==='data-review-inline',closest:()=>({dataset:{item:'f'}})};
  root.onclick({target:{closest:()=>button}});
  assert.equal(opened,'f');
  finding.review_paused=true;
  await actions.update(meeting);
  assert.equal(root.hidden,true);
});

test('receipt uses the saved Jira summary, collapses once, and keeps pending work reachable',async t=>{
  const prior=globalThis.document;
  globalThis.document={activeElement:null};
  t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
  t.mock.timers.enable({apis:['setTimeout']});
  const body={contains:()=>false},count={},status={};
  const root={isConnected:true,querySelector:s=>({'[data-items]':body,'[data-review-count]':count,'[data-action-status]':status}[s]||{})};
  const entries=['First','Next','Last'].map((title,i)=>({id:String(i),title,status:'ready'}));
  const actions=mountInlineActions(root,{getPanel:()=> 'transcript',api:async()=>entries});
  t.after(()=>actions.dispose());
  await actions.update({status:'active'});
  assert.match(body.innerHTML,/View 1 more action/);
  assert.doesNotMatch(body.innerHTML,/Last/);
  const result={snapshot:true,key:'KAN-5',url:'https://example.atlassian.net/browse/KAN-5',
    summary:'Edited <title>',status:'To do',unknown_fields:['due']};
  actions.apply({finding_id:'2',status:'applied',result,draft:{target:'create',fields:{}}});
  assert.equal(count.textContent,'2 to review');
  assert.match(body.innerHTML,/Created in Jira/);
  assert.match(body.innerHTML,/Edited &lt;title&gt;/);
  assert.match(body.innerHTML,/Unavailable/);
  assert.doesNotMatch(body.innerHTML,/No due date/);
  assert.match(status.textContent,/KAN-5/);
  t.mock.timers.tick(5999);
  assert.match(body.innerHTML,/Just now/);
  t.mock.timers.tick(1);
  assert.doesNotMatch(body.innerHTML,/Just now/);
  assert.match(body.innerHTML,/KAN-5/);
  assert.match(body.innerHTML,/To do/);
  assert.match(body.innerHTML,/First/);
  root.onclick({target:{closest:()=>({hasAttribute:key=>key==='data-expand'})}});
  assert.match(body.innerHTML,/Next/);
  assert.match(body.innerHTML,/Show fewer/);
});

test('a receipt without a snapshot shows only the meeting title and Jira identity',async t=>{
  const prior=globalThis.document;
  globalThis.document={activeElement:null};
  t.after(()=>{if(prior===undefined)delete globalThis.document;else globalThis.document=prior;});
  const body={contains:()=>false};
  const root={isConnected:true,querySelector:s=>s==='[data-items]'?body:{}};
  const entries=[{id:'1',title:'Meeting action',status:'applied',target:'create',
    ticket:{key:'KAN-1',url:'https://example.atlassian.net/browse/KAN-1',summary:'Old title',status:'Done'}}];
  const actions=mountInlineActions(root,{getPanel:()=> 'transcript',api:async()=>entries});
  await actions.update({status:'active'});
  assert.match(body.innerHTML,/KAN-1/);
  assert.match(body.innerHTML,/Meeting action/);
  assert.doesNotMatch(body.innerHTML,/Old title|Done|Just now|No due date/);
});
