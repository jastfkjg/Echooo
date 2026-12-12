import test from 'node:test';
import assert from 'node:assert/strict';
import {mountJiraSources} from '../web/meeting-series.js';

const history = [
  {id:'a',title:'Planning <1>',created_at:1700000000,ticket_keys:['DEV-1','DEV-2']},
  {id:'b',title:'Planning 2',created_at:1700000100,ticket_keys:['DEV-1']},
  {id:'c',title:'Live',created_at:1700000200,ticket_keys:['DEV-3'],recording:true},
];
function mount(api, previousId) {
  const fields = new Map();
  const q = selector => {
    if (!fields.has(selector)) fields.set(selector,{isConnected:true,querySelector:q,focus(){}});
    return fields.get(selector);
  };
  const modal = {querySelector:q,open:true,addEventListener(){}};
  const picker = mountJiraSources(modal,{api,previousId});
  const set = (selector, checked) => {
    const control = q(selector);
    control.checked = checked;
    control.onchange();
  };
  const pick = (value,checked) => q('.recap-rows').onchange({target:{value,checked,matches:()=>true}});
  return {q,picker,modal,set,pick};
}

test('private selection never requests a public preview and deduplicates linked tickets', async () => {
  const requests = [];
  const {q,picker,set,pick} = mount(async url => {
    requests.push(url);
    return {enabled:false,meetings:history,selected_ids:['a','b']};
  });
  await picker.load('p');
  assert.deepEqual(picker.selection(),[]);
  set('#track-jira',true);
  assert.deepEqual(picker.selection(),['a','b']);
  assert.equal(q('summary').textContent,'2 tickets from 2 meetings');
  assert.match(q('.recap-rows').innerHTML,/Planning &lt;1&gt;/);
  pick('a',false);
  assert.equal(q('summary').textContent,'1 ticket from 1 meeting');
  set('#track-jira',false);
  assert.deepEqual(picker.selection(),[]);
  set('#track-jira',true);
  assert.deepEqual(picker.selection(),['b']);
  set('.recap-all input',false);
  assert.throws(picker.selection,/Choose a previous meeting/);
  assert.equal(q('details').open,true);
  assert.deepEqual(requests,['/meeting-recap-sources?jira_only=true&project_id=p']);
});

test('continuation honors opt-outs and a conflict refresh never adds a new source', async () => {
  const {picker,set,pick} = mount(async url => {
    assert.equal(url,'/meeting-recap-sources?jira_only=true&previous_id=prior');
    return {enabled:false,meetings:history,selected_ids:['a','b']};
  },'prior');
  await picker.load();
  assert.deepEqual(picker.selection(),[]);
  set('#track-jira',true);
  pick('b',false);
  await picker.refresh();
  assert.deepEqual(picker.selection(),['a']);
  set('#track-jira',false);
  await picker.refresh();
  assert.deepEqual(picker.selection(),[]);
});

test('switching away from a bound project or closing the dialog discards late results', async () => {
  let resolve;
  const {picker,q,modal} = mount(url => url.endsWith('=unbound') ? null : new Promise(r => {resolve=r;}));
  const first = picker.load('bound');
  await picker.load('unbound');
  resolve({enabled:true,meetings:history});
  await first;
  assert.deepEqual(picker.selection(),[]);
  assert.equal(q('.jira-sources').hidden,true);
  const second = picker.load('bound');
  modal.open = false;
  resolve({enabled:true,meetings:history});
  await second;
  assert.deepEqual(picker.selection(),[]);
  assert.equal(q('.jira-sources').hidden,true);
});
