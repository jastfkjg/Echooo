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
