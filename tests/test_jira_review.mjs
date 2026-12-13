import test from 'node:test';
import assert from 'node:assert/strict';
import {draftContent, operation, ticketFacts, ticketLink} from '../web/jira-meeting.js';

const item={statement:'Send the report', details:{deadline:null}, evidence:[{speaker:'Maya',quote:'<draft>'}]};
const draft={target:'create', summary:item.statement, project:{name:'Delivery',key:'DEL'},
  issue_type:'Task', site:'https://atlas.atlassian.net', owner_hint:'Maya', deadline_hint:'next Friday',
  fields:{summary:item.statement}, matches:[], missing:[], unsupported:[]};
const ticket={id:'12',key:'DEL-12',summary:'Review <report>',status:'Open',person:'Maya Rahman',
  assignee:'maya',due:'2026-12-18'};

test('related Jira issues display scope, status and a safe independent link before selection',()=>{
  const html=draftContent(item,{...draft,target:'choose',matches:[ticket]});
  assert.match(html,/Review &lt;report&gt;/);
  assert.match(html,/Open<\/span>/);
  assert.match(html,/Maya Rahman · Dec 18, 2026/);
  assert.match(html,/href="https:\/\/atlas.atlassian.net\/browse\/DEL-12"/);
  assert.match(html,/target="_blank" rel="noopener noreferrer"/);
  assert.match(html,/data-ar="select"[^>]*data-id="12"/);
  assert.match(html,/&lt;draft&gt;/);
});

test('a link and an edit use different actions and display changed values',()=>{
  const linked={...draft,target:ticket.id,before:ticket,summary:ticket.summary,
    person:ticket.person,assignee:ticket.assignee,due:ticket.due,fields:{}};
  assert.equal(operation(linked),'link');
  assert.match(draftContent(item,linked),/leaves Jira fields unchanged/);
  const edit={...linked,due:'2026-12-21',fields:{duedate:'2026-12-21'}};
  assert.equal(operation(edit),'update');
  assert.match(draftContent(item,edit),/<del>Dec 18, 2026<\/del>.*Dec 21, 2026/);
});

test('ambiguous meeting details stay visible until explicitly resolved',()=>{
  const html=draftContent(item,draft);
  assert.match(html,/Project default/);
  assert.match(html,/No due date/);
  assert.match(html,/Check the Jira assignee for “Maya”/);
  assert.match(html,/Confirm a date for “next Friday”/);
  const fixed=draftContent(item,{...draft,edited_fields:['assignee','due'],
    person:ticket.person,assignee:ticket.assignee,due:ticket.due});
  assert.doesNotMatch(fixed,/ar-hint/);
  assert.match(fixed,/Dec 18, 2026/);
});

test('receipts use verified Jira fields and keep the ticket link on failed readback',()=>{
  assert.deepEqual(ticketFacts({...ticket,snapshot:true}),[['Jira assignee','Maya Rahman'],['Jira due date','Dec 18, 2026']]);
  assert.deepEqual(ticketFacts({...ticket,snapshot:true,due:null,person:null,assignee:null}),
    [['Jira assignee','Unassigned'],['Jira due date','No due date']]);
  assert.deepEqual(ticketFacts(ticket),[['Jira','Open ticket for details']]);
  assert.match(ticketLink({key:'DEL-12',url:draft.site+'/browse/DEL-12'}),/Open DEL-12 in Jira \(new tab\)/);
});

test('creation shows the actual Jira title once and omits the meeting excerpt',()=>{
  const html=draftContent(item,{...draft,summary:'Send <updated> report'});
  assert.match(html,/Delivery \(DEL\) · atlas.atlassian.net/);
  assert.equal(html.split('Send &lt;updated&gt; report').length,2);
  assert.doesNotMatch(html,/Meeting excerpt|Send the report|&lt;draft&gt;/);
  assert.match(html,/Edit fields/);
  assert.match(html,/Link an existing ticket/);
});
