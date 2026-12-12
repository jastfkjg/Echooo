import test from 'node:test';
import assert from 'node:assert/strict';
import {mountJiraProgress,progressContent,readingChoice} from '../web/jira-progress.js';

const source={id:'prior',title:'Review <week 1>',created_at:1700000000};
const ticket={source,key:'DEV-12',url:'https://acme.atlassian.net/browse/DEV-12',summary:'Review <checklist>',
  status:'Review',state:'in_progress',due_state:'overdue',due:'2026-12-10',person:'Jo Taylor',
  previous:{status:'Open',due:'2026-12-09',person:'Maya'}};
const report={scope:'a',tickets:[ticket],counts:{total:1,overdue:1,in_progress:1,unavailable:0},
  token:'preview',speech:'Jira update for 1 linked ticket. 1 in progress. 1 overdue. Can we discuss the overdue work first?'};

test('opening suggests the urgent ticket and renders progress without inline styles',()=>{
  const html=progressContent(report,false);
  assert.match(html,/1 overdue/);
  assert.match(html,/Review &lt;checklist&gt;/);
  assert.match(html,/aria-expanded="false"/);
  assert.match(html,/href="https:\/\/acme.atlassian.net\/browse\/DEV-12"/);
  assert.match(html,/target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html,/style=|<checklist>|Jo Taylor/);
});

test('expanded progress displays field changes and a link to the original meeting',()=>{
  const html=progressContent(report,true);
  assert.match(html,/<del>Open<\/del> → Review/);
  assert.match(html,/<del>Maya<\/del> → Jo Taylor/);
  assert.match(html,/<del>Dec 9, 2026<\/del> → Dec 10, 2026/);
  assert.match(html,/href="#meetings\/prior"/);
  assert.match(html,/Review &lt;week 1&gt;/);
  assert.doesNotMatch(html,/Start with/);
});

test('voice is opt-in and unavailable tickets never reveal cached progress',()=>{
  const choice=readingChoice(report);
  assert.match(choice,/counts only/);
  assert.doesNotMatch(choice,/checked|DEV-12|Jo Taylor|checklist/);
  const failed={...report,counts:{unavailable:1,total:1},tickets:[{...ticket,error:'Check access'}]};
  assert.equal(readingChoice(failed),'');
  const html=progressContent(failed,true);
  assert.match(html,/Check access/);
  assert.doesNotMatch(html,/Jo Taylor|checklist|Overdue|<del>/);
});

test('meeting polling, stale responses, manual refresh and disposal',async t=>{
  const previous=globalThis.document;
  const listeners=new Map();
  globalThis.document={addEventListener:(event,fn)=>listeners.set(event,fn),
    removeEventListener:event=>listeners.delete(event)};
  const body={contains:()=>false};
  const root={querySelector:s=>s==='[data-jira-body]'?body:{setAttribute(){}}};
  const requests=[];
  let changed=0;
  const widget=mountJiraProgress(root,{base:'/meetings/now',
    api:url=>new Promise(resolve=>requests.push({url,resolve})),onChange:()=>changed++});
  t.after(()=>{
    widget.dispose();
    if(previous===undefined)delete globalThis.document;
    else globalThis.document=previous;
  });
  const show=key=>widget.render({status:'active',followups:{jira_scope:key}});
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  show(null);
  assert.equal(requests.length,0);
  show('a');show('a');show('a');
  assert.equal(requests.length,1);
  assert.match(requests[0].url,/^\/meetings\/now\/jira\/opening\?offset=-?\d+$/);
  show('b');
  requests[1].resolve({...report,scope:'b'});
  await tick();
  requests[0].resolve(report);
  await tick();
  assert.equal(widget.reading().scope,'b');
  assert.equal(changed,1);
  show('b');listeners.get('visibilitychange')();
  assert.equal(requests.length,2);
  const manual=widget.refresh();
  show(null);
  requests[2].resolve({...report,scope:'b'});
  await manual;
  assert.equal(root.hidden,true);
  assert.equal(widget.reading(),null);
  show('a');
  widget.dispose();
  requests[3].resolve(report);
  await tick();
  assert.equal(listeners.size,0);
  assert.equal(changed,1);
});
