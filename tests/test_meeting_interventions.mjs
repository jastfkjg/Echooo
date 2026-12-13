import test from 'node:test';
import assert from 'node:assert/strict';
import {mountInterventions,interventionHTML,evidenceGroups,suggestionQueue,suggestionQueueHTML,speechRequirement,unaskedTaskGaps,trackedGapHTML,trackedGapsHTML} from '../web/meeting-interventions.js';
import {approvedRecordHTML, findingEditorHTML} from '../web/meeting-findings.js';
const p={id:'p',kind:'missing_detail',status:'proposed',question:'Who owns <script>this</script>?',reason:'Missing owner',evidence:[{utterance_id:'u',speaker:'Alice',quote:'<b>Owner needed</b>',start_ms:61000}],state:{}};
const task={id:'t',task:'Prepare the launch checklist',status:'open',readiness:'wait',missing:['owner','timing'],evidence_current:true,reason:'The allocation exchange is still continuing.',evidence:p.evidence};
test('recognized gaps remain visible when no question is ready, with no speech controls',()=>{
  const tasks=unaskedTaskGaps([task],[]);
  assert.equal(tasks.length,1);
  const html=suggestionQueueHTML(suggestionQueue([]),p=>interventionHTML(p),trackedGapsHTML(tasks));
  assert.match(html,/Tracked gaps/);
  assert.match(html,/Missing owner · Timing not agreed/);
  assert.match(html,/data-task-source="t"/);
  assert.ok(!html.includes('data-proposal-action')&&!html.includes('Play locally')&&!html.includes('Ask in meeting'));
  assert.ok(!html.includes('<b>'));
  assert.ok(trackedGapHTML({...task,task:'<script>unsafe</script>',reason:'<b>unsafe</b>'}).includes('&lt;script&gt;'));
});
test('tracking follows partial answers and resolution, without inferring a missing deadline',()=>{
  assert.match(trackedGapHTML({...task,missing:['owner']}),/Missing owner/);
  assert.ok(!trackedGapHTML({...task,missing:['owner']}).includes('Timing not agreed'));
  const partial=trackedGapHTML({...task,missing:['timing']});
  assert.ok(!partial.includes('Missing owner'));
  assert.deepEqual(unaskedTaskGaps([{...task,status:'resolved',missing:[]},{...task,status:'dropped',missing:[]},{...task,evidence_current:false}]),[]);
});
test('tracked gaps do not duplicate pending, saved, dismissed, or spoken questions',()=>{
  for(const status of ['proposed','deferred','approved','speaking','spoken','rejected','cancelled','failed']){
    assert.deepEqual(unaskedTaskGaps([task],[{...p,status,state:{task_ids:['t']}}]),[]);
    assert.deepEqual(unaskedTaskGaps([{...task,related_proposal_ids:['p']}],[{...p,status}]),[]);
  }
  assert.equal(unaskedTaskGaps([task],[{...p,state:{task_ids:['other']}}]).length,1);
  assert.equal(unaskedTaskGaps([task],[{...p,status:'stale',state:{task_ids:['t'],task_reassess:true}}]).length,1);
  assert.deepEqual(unaskedTaskGaps([task],[{...p,status:'stale',state:{task_ids:['t']}}]),[]);
});
test('large tracked gap lists use progressive disclosure without losing items',()=>{
  const html=trackedGapsHTML(Array.from({length:5},(_,i)=>({...task,id:String(i)})));
  assert.match(html,/<summary>More tracked gaps · 2<\/summary>/);
  assert.equal((html.match(/data-tracked-task=/g)||[]).length,5);
});
test('queue prioritizes delivery and blockers, retains all overflow and saved questions',()=>{
  const items=[0,1,2,3,4].map(i=>({...p,id:String(i),created_at:i}));
  items[4]={...items[4],state:{task_priority:'blocking'}};
  items.push({...p,id:'speaking',status:'speaking'},{...p,id:'saved',status:'deferred'}, {...p,id:'dismissed',status:'rejected'});
  const original=JSON.stringify(items),queue=suggestionQueue(items);
  assert.deepEqual(queue.pending.map(p=>p.id),['speaking','4','0','1','2','3']);
  assert.deepEqual(queue.saved.map(p=>p.id),['saved']);
  assert.deepEqual(queue.history.map(p=>p.id),['dismissed']);
  assert.equal(JSON.stringify(items),original);
  const row=(proposal,index,total)=>interventionHTML(proposal,[],false,{index,total});
  const html=suggestionQueueHTML(suggestionQueue(items,'3'),row);
  assert.match(html,/data-intervention="speaking"/);
  assert.match(html,/Saved for later · 1/);
  assert.equal((html.match(/data-intervention=/g)||[]).length,3);
  const page=suggestionQueueHTML(suggestionQueue(items.slice(0,5),'3'),row);
  assert.match(page,/data-intervention="3"/);
  assert.match(page,/5 \/ 5/);
  assert.match(page,/Next question/);
  assert.equal((page.match(/data-intervention=/g)||[]).length,1);
  assert.equal(suggestionQueue(items.slice(0,5),'missing').index,0);
});
test('private suggestions escape model text and show explicit speech approval controls',()=>{
  const html=interventionHTML(p);
  assert.ok(!html.includes('<script>')&&!html.includes('<b>'));
  assert.ok(html.includes('Ask in meeting')&&html.includes('Save for later')&&html.includes('Dismiss'));
  assert.ok(!html.includes('Needs approval')&&!html.includes('Review & ask'));
  assert.match(html, /<details class="suggestion-detail"[^>]*><summary>[\s\S]*?Who owns[\s\S]*?<\/summary><div class="intervention-body"><p class="intervention-reason">Missing owner/);
  assert.match(html, /<\/details><div class="suggestion-actions">[\s\S]*?data-proposal-action="approve"/);
  assert.ok(html.includes('intervention-kind')&&html.includes('Supporting conversation'));
  assert.ok(html.includes('1:01')&&html.includes('Open transcript'));
});
test('chronological evidence joins adjacent fragments with one source control per speech group',()=>{
  const rows=[{id:'a',content:'So',start_ms:303000,end_ms:304000},{id:'b',content:'the project will be deployed next Friday',start_ms:304000,end_ms:309000},{id:'c',content:'deployment be done next',start_ms:345000,end_ms:349000},{id:'d',content:'Tuesday',start_ms:349000,end_ms:350000}].map(r=>({...r,recording_id:'r',speaker:'Speaker C'}));
  const evidence=rows.map(r=>({...r,utterance_id:r.id,quote:r.content})).reverse();
  const groups=evidenceGroups(evidence,rows);
  assert.deepEqual(groups.map(g=>g.quote),['So the project will be deployed next Friday','deployment be done next Tuesday']);
  assert.deepEqual(groups[0].items.map(e=>e.utterance_id),['a','b']);
  const html=interventionHTML({...p,evidence},[],false,{records:rows});
  assert.equal((html.match(/Open transcript/g)||[]).length,2);
  assert.ok(html.includes('5:03–5:09'));
});
test('evidence does not silently bridge omissions, speakers, recordings or notes',()=>{
  const a={utterance_id:'a',quote:'Ready',speaker:'Alice',recording_id:'r',start_ms:0,end_ms:1000};
  const b={...a,utterance_id:'b',quote:'tomorrow.',start_ms:1100,end_ms:2000};
  assert.equal(evidenceGroups([a,b])[0].quote,'Ready … tomorrow.');
  for(const changed of [{speaker:'Bob'},{recording_id:'other'},{recording_id:null},{start_ms:40000}])assert.equal(evidenceGroups([a,{...b,...changed}]).length,2);
  const records=[{...a,id:'a',content:'Ready but not approved'},{...b,id:'b',content:'Only tomorrow.'}];
  assert.equal(evidenceGroups([a,b],records)[0].quote,'Ready … tomorrow.');
  records.splice(1,0,{id:'other',recording_id:'r',speaker:'Bob',content:'Wait.',start_ms:1050,end_ms:1090});
  assert.equal(evidenceGroups([a,b],records).length,2);
});
test('Chinese fragments join without added spaces and evidence is not mutated',()=>{
  const records=[{id:'a',content:'计划周三',start_ms:0,end_ms:1000},{id:'b',content:'发布。',start_ms:1100,end_ms:2000}].map(r=>({...r,recording_id:'r',speaker:'A'}));
  const evidence=records.map(r=>({...r,utterance_id:r.id,quote:r.content}));
  const original=JSON.stringify(evidence);
  assert.equal(evidenceGroups(evidence,records)[0].quote,'计划周三发布。');
  assert.equal(JSON.stringify(evidence),original);
});
test('delivery state exposes cancellation; stale, dismissed and ended suggestions cannot speak',()=>{
  assert.ok(interventionHTML({...p,status:'approved'}).includes('>Stop</button>'));
  for(const status of ['stale','rejected','spoken'])assert.ok(!interventionHTML({...p,status}).includes('data-proposal-action="approve"'));
  assert.ok(!interventionHTML(p,[],true).includes('data-proposal-action="approve"'));
  assert.ok(interventionHTML({...p,status:'failed'}).includes('Ask in meeting'));
});
test('delivery is explicit and editing is inline with escaped draft text',()=>{
  assert.ok(interventionHTML(p,[],false,{local:true}).includes('Play locally'));
  const html=interventionHTML(p,[],false,{local:true,editing:{id:'p',text:'</textarea><script>bad</script>'}});
  assert.ok(html.includes('data-question-draft')&&html.includes('Cancel edit'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!interventionHTML({...p,status:'deferred'}).includes('data-proposal-action="defer"'));
});
test('speech approval is disabled until the current delivery path is ready',()=>{
  const local={recording:false,connector:{bot:null}};
  assert.equal(speechRequirement(local,null,true),'Start recording in this browser to play.');
  assert.equal(speechRequirement({...local,recording:true},null,true),'Play from the browser tab that is recording.');
  assert.equal(speechRequirement(local,'recording-id',true),'');
  assert.match(speechRequirement(local,'recording-id',false),/unavailable/);
  const bot={state:'joined_recording',desired_state:'joined'};
  const agent={voice_available:true,voice_enabled:true};
  const remote={connector:{bot,agent,audio_connected:true}};
  assert.equal(speechRequirement(remote,null,true),'');
  assert.match(speechRequirement({...remote,connector:{...remote.connector,audio_connected:false}},null,true),/audio/);
  assert.match(speechRequirement({...remote,connector:{...remote.connector,agent:{...agent,voice_enabled:false}}},null,true),/Answer when called/);
  assert.match(speechRequirement({...remote,connector:{...remote.connector,bot:{...bot,state:'waiting_room'}}},null,true),/join/);
  assert.match(speechRequirement({...remote,connector:{...remote.connector,bot:{...bot,deadline:1}}},null,true),/join/);
  assert.match(interventionHTML(p,[],false,{local:true,speechBlocked:true}),/data-proposal-action="approve" disabled aria-describedby="suggestion-speech-requirement"/);
  assert.doesNotMatch(interventionHTML(p,[],false,{local:true}),/data-proposal-action="approve" disabled/);
});
test('review history preserves changed wording',()=>{
  assert.ok(interventionHTML(p,[{action:'approve',created_at:0,before:{question:'Original'},after:{question:'Edited'}}]).includes('Original → Edited'));
});
test('linked participant answer and provisional action remain separate from approval',()=>{
  const html=interventionHTML({...p,status:'spoken',responses:[{utterance_id:'reply',speaker:'Alice',content:'I will do it Friday.',start_ms:9000}],
    action_items:[{id:'finding',statement:'Prepare the presentation.',status:'provisional'}]});
  assert.match(html,/Participant replies · 1/);
  assert.match(html,/data-proposal-source="reply"/);
  assert.match(html,/Awaiting review/);
  assert.match(html,/data-proposal-finding="finding"/);
  assert.ok(!html.includes('Confirmed'));
});
test('approved risks and contradictions appear in the record and category editor',()=>{
  const finding={...p,statement:'Release dates conflict.',details:{},evidence:[],evidence_current:true,kind:'contradiction'};
  assert.ok(approvedRecordHTML({contradictions:[finding],risks:[finding]}).includes('Contradictions'));
  assert.ok(approvedRecordHTML({risks:[finding]}).includes('Risks'));
  assert.ok(findingEditorHTML(finding).includes('value="contradiction"'));
});

test('a new suggestion check clears retry feedback and keeps the saved queue visible',async t=>{
  const elements=new Map();
  const element=()=>({setAttribute(){},querySelector:()=>null,querySelectorAll:()=>[]});
  const root={...element(),querySelector(selector){
    if(!elements.has(selector))elements.set(selector,element());
    return elements.get(selector);
  }};
  const originalWindow=globalThis.window;
  globalThis.window=new EventTarget();
  const panel=mountInterventions(root,{
    api:async()=>{throw new Error('Connection lost.');},refresh:async()=>{},base:'/meetings/test',
  });
  t.after(()=>{
    panel.dispose();
    if(originalWindow===undefined)delete globalThis.window;else globalThis.window=originalWindow;
  });
  const render=(phase,error='')=>panel.render({interventions:[p],intervention_progress:{phase,available:true,error}});
  const alert=root.querySelector('[data-intervention-error]'),status=root.querySelector('[data-intervention-status]');
  render('error','Could not refresh suggestions. Try again.');
  assert.match(alert.textContent,/Try again/);
  const button={dataset:{},closest:selector=>selector==='button'?button:null,hasAttribute:()=>false};
  await root.onclick({target:button});
  assert.equal(alert.textContent,'Connection lost.');
  render('checking','Could not refresh suggestions. Try again.');
  assert.equal(alert.textContent,'');
  assert.equal(status.textContent,'Checking recent discussion…');
  assert.equal(root.querySelector('[data-check-suggestions]').disabled,true);
  render('unavailable');
  assert.equal(alert.textContent,'');
  assert.match(status.textContent,/temporarily unavailable/);
  assert.equal(root.querySelector('[data-check-suggestions]').disabled,false);
  assert.equal(root.querySelector('[data-suggestion-count]').textContent,'1');
});
