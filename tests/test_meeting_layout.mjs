import test from 'node:test';
import assert from 'node:assert/strict';
import {meetingGroups} from '../web/meeting-library.js';
import {initials} from '../web/meeting-transcript.js';
import {waveformPath} from '../web/meeting-waveform.js';

const when=(day,hour)=>new Date(2020,0,day,hour).getTime()/1000;
const meetings=[
  {id:'a',title:'Launch review',project_id:'one',project_name:'Atlas',created_at:when(4,23)},
  {id:'b',title:'项目安排',project_id:'two',project_name:'Atlas',created_at:when(4,1)},
  {id:'c',title:'Review',project_id:'one',project_name:'Atlas',created_at:when(3,23)},
  {id:'d',title:'Notes',created_at:when(3,18)},
];
const inbox={a:{pending:2},b:{pending:0},d:{pending:1}};

test('the library groups by local calendar date, keeping newest-first API order',()=>{
  const groups=meetingGroups(meetings,inbox);
  assert.equal(groups.size,2);
  assert.deepEqual([...groups.values()],[meetings.slice(0,2),meetings.slice(2)]);
  assert.match([...groups.keys()][0],/Jan 4, 2020/);
});

test('search, project IDs and pending review compose even with duplicate names',()=>{
  const matching=filter=>[...meetingGroups(meetings,inbox,filter).values()].flat().map(m=>m.id);
  assert.deepEqual(matching({query:'  ATLas '}),['a','b','c']);
  assert.deepEqual(matching({query:'安排'}),['b']);
  assert.deepEqual(matching({query:'review',review:true,project:'one'}),['a']);
  assert.deepEqual(matching({review:true}),['a','d']);
  assert.deepEqual(matching({project:'two',review:true}),[]);
});

test('speaker initials support multiple scripts and unassigned speakers',()=>{
  assert.equal(initials(' Maya Marie Chen '),'MC');
  assert.equal(initials('王芳'),'王');
  assert.equal(initials('Unidentified speaker'),'?');
  assert.equal(initials(''),'?');
});

test('waveform respects the width, retains peaks and falls back to a slider for silence',()=>{
  assert.equal(waveformPath([4,16,0,1],8),'M2 2v28M6 12v8');
  assert.equal(waveformPath([0,0],16),'');
  assert.equal(waveformPath([],100),'');
  assert.equal(waveformPath([7],0),'');
});
