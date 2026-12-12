import test from 'node:test';
import assert from 'node:assert/strict';
import {followupContent, mountJiraFollowups, reviewContent} from '../web/jira-followups.js';

const first={id:'s1',revision:1,key:'DEL-4',url:'https://team.atlassian.net/browse/DEL-4',
  summary:'Retest <orders>',status:'In Review',question:'What is blocking the test?',update:'Waiting for access.',
  evidence:[{utterance_id:'u1',recording_id:'r1',speaker:'Jo',start_ms:3300,quote:'Access <pending>'}],
  state:'suggested',message:''};
const second={...first,id:'s2',key:'DEL-5',url:'https://team.atlassian.net/browse/DEL-5',question:'Who will confirm?',
  evidence:[{...first.evidence[0],recording_id:null}]};
const payload=(...items)=>({items,phase:'idle'});

test('live follow-ups are private suggestions with only one question expanded',()=>{
  const {live,summary}=followupContent(payload(first,second),false,'r1');
  assert.equal(summary,'');
  assert.match(live,/Retest &lt;orders&gt;/);
  assert.match(live,/What is blocking the test\?[\s\S]*<details>[\s\S]*Who will confirm\?/);
  assert.match(live,/target="_blank" rel="noopener noreferrer"/);
  assert.match(live,/Copy question/);
  assert.match(live,/View evidence/);
  assert.match(live,/Dismiss/);
  assert.doesNotMatch(live,/Waiting for access|Post comment|Ask in meeting|<orders>|<details open/);
});

test('empty, disabled and background checks stay quiet, errors offer one retry',()=>{
  for(const data of [undefined,{phase:'disabled',items:[first]},payload(),{phase:'checking',items:[]}]){
    for(const ended of [false,true]){
      const {live,summary}=followupContent(data,ended);
      assert.equal(live+summary,'');
    }
  }
  for(const ended of [false,true]){
    const {live,summary}=followupContent({phase:'error',error:'Unavailable <retry>',items:[]},ended);
    assert.equal((live+summary).match(/Try again/g).length,1);
    assert.match(live+summary,/Unavailable &lt;retry&gt;/);
  }
});

test('Summary follows recording scope, with an entry point for work in another recording',()=>{
  const data=payload(first,second,{...first,state:'dismissed'});
  const {summary,live,recording}=followupContent(data,true,'notes');
  assert.match(live,/Review Jira updates · 2/);
  assert.equal(recording,'notes');
  assert.match(summary,/DEL-5/);
  assert.doesNotMatch(summary,/DEL-4|What is blocking|Post comment/);
  assert.match(summary,/Review update/);
  assert.equal(followupContent(data,true,'r2').recording,'r1');
  assert.equal(followupContent(data,true,'r2').summary,'');
  assert.equal(followupContent(data,true).summary.match(/Review update/g).length,2);
});

test('a receipt remains reachable when the source changes, without old evidence or write controls',()=>{
  const posted={...first,state:'posted',comment_url:first.url+'?focusedCommentId=3',evidence:[]};
  const {summary,live}=followupContent(payload(posted),true,'r2');
  assert.equal(live,'');
  assert.match(summary,/Comment posted/);
  assert.match(summary,/focusedCommentId=3/);
  assert.doesNotMatch(summary,/View evidence|Review update|Post comment|Dismiss/);
  for(const state of ['sending','uncertain']){
    const pending={...first,state};
    for(const html of [followupContent(payload(pending),true).summary,reviewContent(pending,pending.update)]){
      assert.match(html,/Check delivery/);
      assert.doesNotMatch(html,/Review update|Post comment|Dismiss/);
    }
  }
});

test('review identifies destination, audience and evidence and escapes user edits',()=>{
  const html=reviewContent(first,'</textarea><script>alert(1)</script>');
  assert.match(html,/Visible to everyone who can view DEL-4 in Jira/);
  assert.match(html,/Access &lt;pending&gt;/);
  assert.match(html,/Post comment/);
  assert.match(html,/maxlength="2000"/);
  assert.doesNotMatch(html,/<script>/);
  const injected={...first,url:'javascript:alert(1)',state:'posted',comment_url:'javascript:alert(2)'};
  assert.doesNotMatch(followupContent(payload(injected),true).summary,/javascript:/);
});

// Minimal dialog surface. Submit through the same delegated controls as a host would.
function harness(t,api){
  const previous=globalThis.document, calls=[], notices=[], sources=[];
  let refreshes=0;
  const field={value:'',matches:()=>true};
  function root(dialog=false){
    return {hidden:true,open:false,contains:node=>node?.dialog===dialog,querySelectorAll:()=>[],setAttribute(){},
      querySelector(s){
        if(s==='h2')return {focus(){}};
        if(s==='textarea'&&this.innerHTML?.includes('<textarea'))return field;
        if(s==='[role="alert"]')return {};
        return null;
      },
      showModal(){this.open=true;},close(){this.open=false;},remove(){this.removed=true;},
      click(action){
        const button={dialog,dataset:{jf:action},closest:s=>s==='button[data-jf]'?button:{dataset:{jfId:'s1'}}};
        this.onclick({target:button});
      }};
  }
  const panel=root(true), live=root(), summary=root();
  globalThis.document={createElement:()=>panel,body:{append(){}}};
  const widget=mountJiraFollowups(live,summary,{
    api:(...args)=>{calls.push(args);return api(...args);},base:'/meetings/m',
    showSource:source=>sources.push(source),toast:m=>notices.push(m),getScope:()=> 'r1',
    refresh:async()=>{refreshes++;}, openSummary(){}
  });
  t.after(()=>{
    widget.dispose();
    if(previous===undefined)delete globalThis.document;
    else globalThis.document=previous;
  });
  const show=(item=first)=>widget.render({status:'ended',jira_followups:payload(item)});
  show();
  return {show,summary,widget,panel,calls,notices,sources,refreshes:()=>refreshes,
    edit(text){field.value=text;panel.oninput({target:field});}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('typed changes survive a known failure and require a second deliberate post',async t=>{
  const {show,summary,panel,calls,edit,sources}=harness(t,async(_path,_method,body)=>
    ({...first,state:body.revision===1?'failed':'posted',revision:body.revision+1}));
  summary.click('source');
  assert.deepEqual(sources,[{text:first.update,evidence_ids:['u1']}]);
  summary.click('review');
  edit('Access was granted.');
  show();
  assert.equal(calls.length,0);
  panel.click('post');
  panel.click('post');
  await tick();
  assert.deepEqual(calls,[['/meetings/m/jira/followups/s1','POST',{revision:1,action:'post',text:'Access was granted.'}]]);
  assert.match(panel.innerHTML,/Access was granted\./);
  panel.click('close');
  summary.click('review');
  assert.match(panel.innerHTML,/Access was granted\./);
  panel.click('post');
  await tick();
  assert.equal(calls[1][2].revision,2);
  assert.equal(panel.open,false);
  show(first);
  assert.match(summary.innerHTML,/Comment posted/);
});

test('a lost response offers verification only, without replaying the comment',async t=>{
  const {show,summary,panel,calls,edit}=harness(t,async(_path,_method,body)=>{
    if(body.action==='post')throw new Error('Network');
    return {...first,state:'posted',revision:3};
  });
  summary.click('review');
  edit('Confirmed progress');
  panel.click('post');
  await tick();
  show(first);
  assert.match(panel.innerHTML,/Check delivery/);
  assert.doesNotMatch(panel.innerHTML,/Post comment/);
  panel.click('check');
  await tick();
  assert.deepEqual(calls.map(c=>c[2].action),['post','check']);
  assert.equal(panel.open,false);
});

test('a conflict refreshes without submitting again, stale and disposed forms cannot write',async t=>{
  const {show,summary,panel,calls,edit,refreshes,widget,notices}=harness(t,async()=>{throw Object.assign(new Error(),{status:409});});
  summary.click('review');
  edit('Comment');
  panel.click('post');
  await tick();
  assert.equal(panel.open,false);
  assert.equal(refreshes(),1);
  assert.match(notices[0],/changed/);
  summary.click('review');
  show({...first,revision:3});
  assert.equal(panel.open,false);
  widget.dispose();
  assert.equal(panel.onclick,null);
  assert.equal(panel.removed,true);
  assert.equal(calls.length,1);
});
