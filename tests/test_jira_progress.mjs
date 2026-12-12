import test from 'node:test';
import assert from 'node:assert/strict';
import {mountJiraProgress,progressContent,readingChoice} from '../web/jira-progress.js';

const source={id:'prior',title:'Review <week 1>',created_at:1700000000};
const ticket={source,key:'DEV-12',url:'https://acme.atlassian.net/browse/DEV-12',summary:'Review <checklist>',
  status:'Review',state:'in_progress',due_state:'overdue',due:'2026-12-10',person:'Jo Taylor',
  previous:{status:'Open',due:'2026-12-09',person:'Maya'}};
const report={scope:'a',tickets:[ticket],counts:{total:1,overdue:1,in_progress:1,unavailable:0},
  change_counts:{total:1,compared:1,status:1,assignee:1,due:1},
  token:'preview',speech:'Jira update for 1 linked ticket. 1 in progress. 1 overdue. Can we discuss the overdue work first?'};
const mixed={...report,counts:{total:3,in_progress:1,overdue:1,unknown:1,unavailable:1},
  change_counts:{...report.change_counts,compared:2},
  tickets:[ticket,{...ticket,key:'DEV-14',state:'unknown',due_state:null,previous:{},summary:'Same as before'},
    {key:'DEV-15',source,url:'https://acme.atlassian.net/browse/DEV-15',error:'Not available'}]};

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

test('change counts describe unique tickets and filtered rows keep both links and global warnings',()=>{
  const overview=progressContent(mixed,false);
  assert.match(overview,/1 ticket changed/);
  assert.match(overview,/Status 1.*Assignee 1.*Due date 1/);
  assert.match(overview,/2 of 3 compared/);
  assert.match(overview,/data-jira-filter aria-pressed="false"/);
  const html=progressContent(mixed,true,true);
  assert.match(html,/aria-label="Changed Jira tickets"/);
  assert.match(html,/data-jira-filter aria-pressed="true"/);
  assert.match(html,/1 unavailable/);
  assert.match(html,/1 status unknown/);
  assert.match(html,/1 overdue/);
  assert.match(html,/href="#meetings\/prior"/);
  assert.match(html,/href="https:\/\/acme.atlassian.net\/browse\/DEV-12"/);
  assert.doesNotMatch(html,/DEV-14|DEV-15|Same as before/);
  assert.equal(html.match(/<li>/g).length,1);
});

test('changes distinguish cleared values, ambiguous names and unavailable comparisons',()=>{
  const cleared=progressContent({...report,tickets:[{...ticket,person:null,due:null,due_state:null}]},true);
  assert.match(cleared,/<del>Maya<\/del> → Unassigned/);
  assert.match(cleared,/<del>Dec 9, 2026<\/del> → No due date/);
  const same=progressContent({...report,tickets:[{...ticket,person:'Maya',status:'Open'}]},true);
  assert.match(same,/Maya \(different account\)/);
  assert.match(same,/Open \(different status\)/);
  const unavailable=progressContent({...report,change_counts:{total:0,compared:0},
    tickets:[{...ticket,previous:{},person:null,due:null,compared:false,unknown_fields:['assignee','due']}]},true,true);
  assert.match(unavailable,/No comparison available/);
  assert.match(unavailable,/Assignee unknown/);
  assert.match(unavailable,/Due date unknown/);
  assert.doesNotMatch(unavailable,/No changes|No due date|Unassigned|Changes only|<del>/);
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

function setupPanel(t,{mobile=false,load=async()=>report}={}) {
  const previous=globalThis.document, previousMedia=globalThis.matchMedia;
  const media={matches:mobile,addEventListener:(_,fn)=>{media.change=fn;},removeEventListener:()=>{media.change=null;}};
  globalThis.matchMedia=()=>media;
  globalThis.document={addEventListener(){},removeEventListener(){}};
  const control=()=>({setAttribute(key,value){this[key]=value;},focus(){this.focused=true;document.activeElement=this;}});
  const toggle=control(),shortcut=control(),filter={...control(),hasAttribute:key=>key==='data-jira-filter',getAttribute:()=>null};
  const body={contains:node=>node===filter,querySelector:s=>s==='[data-jira-filter]'&&body.innerHTML.includes('data-jira-filter')?filter:null};
  const summary={};
  const nodes={'.jp-toggle':toggle,'.jp-compact':summary,'[data-jira-body]':body,
    '[data-jira-changed]':shortcut,
    '[data-checked]':{},'[data-jira-refresh]':{setAttribute(){}}};
  const root={querySelector:selector=>nodes[selector]};
  const panel=mountJiraProgress(root,{base:'/meetings/now',api:load,onChange(){}});
  t.after(()=>{
    panel.dispose();
    if(previous===undefined)delete globalThis.document;
    else globalThis.document=previous;
    if(previousMedia===undefined)delete globalThis.matchMedia;
    else globalThis.matchMedia=previousMedia;
  });
  const render=(extra={})=>panel.render({id:'now',status:'active',followups:{jira_scope:'a'},...extra});
  const click=selector=>root.onclick({target:{closest:q=>q===selector}});
  return {body,toggle,summary,media,root,panel,render,click,shortcut,filter};
}

test('refresh keeps focus on the original ticket when multiple rows link to the same source meeting',async t=>{
  const {body,click,render,panel}=setupPanel(t,{load:async()=>mixed});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  click('[data-jira-list]');
  const links=mixed.tickets.map(ticket=>({
    hasAttribute:()=>false,
    getAttribute:key=>({'href':'#meetings/prior','data-jira-source-for':ticket.key})[key],
    focus(){document.activeElement=this;}
  }));
  body.contains=node=>links.includes(node);
  body.querySelectorAll=()=>links;
  links[1].focus();
  await panel.refresh();
  assert.equal(document.activeElement,links[1]);
  assert.match(body.innerHTML,/data-jira-source-for="DEV-14"/);
});

test('compact changed shortcut jumps to the filter, preserves it across refreshes and releases it at zero',async t=>{
  let data=mixed;
  const {body,summary,shortcut,filter,click,render,panel}=setupPanel(t,{mobile:true,load:async()=>data});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(shortcut.hidden,false);
  assert.equal(shortcut.textContent,'1 changed');
  assert.match(shortcut['aria-label'],/Status 1.*Assignee 1.*Due date 1/);
  assert.match(summary.innerHTML,/1 overdue/);
  assert.match(summary.innerHTML,/1 unavailable/);
  shortcut.focus();
  click('[data-jira-changed]');
  assert.equal(shortcut.hidden,true);
  assert.equal(document.activeElement,filter);
  assert.match(body.innerHTML,/DEV-12/);
  assert.doesNotMatch(body.innerHTML,/DEV-14|DEV-15/);
  await panel.refresh();
  assert.match(body.innerHTML,/data-jira-filter aria-pressed="true"/);
  assert.doesNotMatch(body.innerHTML,/DEV-14|DEV-15/);
  click('[data-jira-filter]');
  assert.match(body.innerHTML,/DEV-14/);
  assert.match(body.innerHTML,/DEV-15/);
  click('[data-jira-filter]');
  data={...mixed,tickets:mixed.tickets.map(t=>({...t,previous:{}})),change_counts:{total:0,compared:2}};
  await panel.refresh();
  assert.match(body.innerHTML,/No changes detected/);
  assert.match(body.innerHTML,/DEV-14/);
  assert.doesNotMatch(body.innerHTML,/Changes only/);
  data=mixed;
  await panel.refresh();
  assert.match(body.innerHTML,/data-jira-filter aria-pressed="false"/);
});

test('filter opens the desktop overview directly and resets on explicit collapse and source changes',async t=>{
  let current=mixed;
  const {body,click,render,root}=setupPanel(t,{load:async()=>current});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  click('[data-jira-filter]');
  assert.match(body.innerHTML,/aria-pressed="true"/);
  assert.doesNotMatch(body.innerHTML,/DEV-14/);
  root.onkeydown({key:'Escape',preventDefault(){}});
  click('.jp-toggle');
  assert.match(body.innerHTML,/DEV-14/);
  click('[data-jira-filter]');
  current={...mixed,scope:'b'};
  render({followups:{jira_scope:'b'}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(body.innerHTML,/aria-pressed="false"/);
  assert.match(body.innerHTML,/DEV-14/);
});

test('a partial comparison cannot imply that all fields are unchanged',async t=>{
  const data={...report,tickets:[{...ticket,partial:true,previous:{}}],change_counts:{total:0,compared:1}};
  const {summary,body,shortcut,click,render}=setupPanel(t,{mobile:true,load:async()=>data});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(shortcut.hidden,true);
  assert.doesNotMatch(summary.innerHTML,/0 changed/);
  click('.jp-toggle');
  assert.match(body.innerHTML,/Partial comparison/);
  assert.doesNotMatch(body.innerHTML,/Changes only/);
});

test('the desktop overview yields to discussion until the host chooses a view',async t=>{
  const {body,toggle,summary,root,panel,render,click}=setupPanel(t);
  render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(root.innerHTML,/Host only/);
  assert.match(root.innerHTML,/aria-controls="jira-progress-body"/);
  assert.match(body.innerHTML,/Start with/);
  render({utterances:[{id:'turn'}]});
  assert.equal(toggle['aria-expanded'],'false');
  assert.equal(body.hidden,true);
  assert.equal(body.innerHTML,'');
  assert.match(summary.innerHTML,/1 overdue/);
  assert.doesNotMatch(summary.innerHTML,/DEV-12|checklist/);
  click('.jp-toggle');
  assert.match(body.innerHTML,/Jo Taylor/);
  render({jira_followups:{items:[{question:'Is it ready?'}]}});
  await panel.refresh();
  assert.equal(toggle['aria-expanded'],'true');
  assert.match(body.innerHTML,/DEV-12/);
  root.onkeydown({key:'Escape',preventDefault(){}});
  assert.ok(toggle.focused);
  render();
  assert.equal(body.hidden,true);
  render({id:'another'});
  assert.match(body.innerHTML,/Start with/);
});

test('mobile and live prompts start compact and preserve an explicit expansion across resizing',async t=>{
  const {body,summary,media,click,render,panel}=setupPanel(t,{mobile:true,load:async()=>({
    ...report,counts:{...report.counts,total:2,unavailable:1}
  })});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(body.hidden);
  assert.match(summary.innerHTML,/1 overdue/);
  assert.match(summary.innerHTML,/1 unavailable/);
  media.matches=false;
  media.change();
  assert.match(body.innerHTML,/Start with/);
  render({jira_followups:{items:[{question:'What is blocking the review?'}]}});
  assert.ok(body.hidden);
  click('.jp-toggle');
  media.matches=true;
  media.change();
  assert.match(body.innerHTML,/View|Hide tickets/);
  click('[data-jira-list]');
  assert.ok(body.hidden);
  panel.dispose();
  assert.equal(media.change,null);
});

test('a compact failure can be expanded to inspect or retried from the header',async t=>{
  let failed=true;
  const {body,summary,click,render,panel}=setupPanel(t,{mobile:true,load:async()=>{
    if(failed)throw new Error('Check <access>.');
    return report;
  }});
  render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(summary.innerHTML,/Unavailable/);
  assert.doesNotMatch(summary.innerHTML,/<access>/);
  click('.jp-toggle');
  assert.match(body.innerHTML,/Check &lt;access&gt;/);
  click('.jp-toggle');
  failed=false;
  await panel.refresh();
  assert.match(summary.innerHTML,/1 overdue/);
  assert.ok(body.hidden);
});
