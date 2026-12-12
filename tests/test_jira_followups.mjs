import test from 'node:test';
import assert from 'node:assert/strict';
import {commentDrafts,clearCommentDrafts} from '../web/jira-comment-drafts.js';
import {mountActionReview,reviewQueue} from '../web/action-review.js';
import {followupContent, mountJiraFollowups, reviewContent} from '../web/jira-followups.js';

const first={id:'s1',revision:1,key:'DEL-4',url:'https://team.atlassian.net/browse/DEL-4',
  summary:'Retest <orders>',status:'In Review',question:'What is blocking the test?',update:'Waiting for access.',
  evidence:[{utterance_id:'u1',recording_id:'r1',speaker:'Jo',start_ms:3300,quote:'Access <pending>'}],
  state:'suggested',message:''};
const second={...first,id:'s2',key:'DEL-5',url:'https://team.atlassian.net/browse/DEL-5',question:'Who will confirm?',
  evidence:[{...first.evidence[0],recording_id:null}]};
const payload=(...items)=>({items,phase:'idle'});

test('live follow-ups are private suggestions with only one question expanded',()=>{
  const {live,summary}=followupContent(payload(first,second),false);
  assert.equal(summary,'');
  assert.match(live,/Retest &lt;orders&gt;/);
  assert.match(live,/What is blocking the test\?[\s\S]*<details>[\s\S]*Who will confirm\?/);
  assert.match(live,/target="_blank" rel="noopener noreferrer"/);
  assert.match(live,/Copy question/);
  assert.match(live,/View evidence/);
  assert.match(live,/More actions for DEL-4[\s\S]*Dismiss[\s\S]*Not this ticket[\s\S]*<\/details>/);
  assert.match(live,/data-jf="copy"[\s\S]*data-jf="asked"[\s\S]*data-jf="source"/);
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

test('Jira review includes all recordings, notes and actionable tasks in one meeting count',()=>{
  const data=payload(first,second,{...first,state:'dismissed'},{...first,state:'posted'});
  const {summary,live,pending}=followupContent(data,true,[{title:'Confirm delivery',status:'ready'}],
    id=>id==='r1'?'Recording 1':'Meeting notes');
  assert.equal(live,'');
  assert.equal(pending,3);
  assert.match(summary,/3 pending/);
  assert.match(summary,/DEL-5[\s\S]*Meeting notes/);
  assert.match(summary,/DEL-4[\s\S]*Recording 1/);
  assert.match(summary,/Action item[\s\S]*Confirm delivery[\s\S]*Review action/);
  assert.doesNotMatch(summary,/New ticket|Ticket update/);
  assert.match(summary,/Posted comments · 1/);
  assert.doesNotMatch(summary,/What is blocking|Post comment/);
  assert.equal(summary.match(/Review comment/g).length,2);
  assert.equal(followupContent({phase:'disabled'},true,[{title:'Item',status:'ready'}]).pending,1);
});

test('a receipt remains reachable when the source changes, without old evidence or write controls',()=>{
  const posted={...first,state:'posted',comment_url:first.url+'?focusedCommentId=3',evidence:[]};
  const {summary,live}=followupContent(payload(posted),true);
  assert.equal(live,'');
  assert.match(summary,/Comment posted/);
  assert.match(summary,/focusedCommentId=3/);
  assert.doesNotMatch(summary,/View evidence|Review comment|Post comment|Dismiss/);
  for(const state of ['sending','uncertain']){
    const pending={...first,state};
    for(const html of [followupContent(payload(pending),true).summary,reviewContent(pending,pending.update)]){
      assert.match(html,/Check delivery/);
      assert.doesNotMatch(html,/Review comment|Post comment|Dismiss/);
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
  const previous=globalThis.document, calls=[], notices=[], sources=[], groups=[];
  let refreshes=0;
  const field={value:'',matches:()=>true},check={checked:false};
  function root(dialog=false){
    return {hidden:true,open:false,contains:node=>node?.dialog===dialog,querySelectorAll:()=>[],setAttribute(){},
      querySelector(s){
        if(s==='[data-checked]'&&this.innerHTML?.includes('data-checked'))return check;
        if(s==='[data-reviewed]'&&this.innerHTML?.includes('data-reviewed'))return check;
        if(s==='h2')return {focus(){}};
        if(s==='textarea'&&this.innerHTML?.includes('<textarea'))return field;
        if(s==='[role="alert"]')return {};
        return null;
      },
      showModal(){this.open=true;},close(){this.open=false;},remove(){this.removed=true;},
      click(action,jfActionId){
        const button={dialog,dataset:{jf:action},closest:s=>s==='button[data-jf]'?button:{dataset:{jfId:'s1',jfActionId}}};
        this.onclick({target:button});
      }};
  }
  const panel=root(true), live=root(), summary=root();
  globalThis.document={createElement:()=>panel,body:{append(){}},addEventListener(){},removeEventListener(){}};
  const widget=mountJiraFollowups(live,summary,{
    api:(...args)=>{calls.push(args);return api(...args);},base:'/meetings/m',
    showSource:source=>sources.push(source),toast:m=>notices.push(m),
    reviewGroup:(ids,_,id,check)=>groups.push([ids,id,check]),
    refresh:async()=>{refreshes++;}
  });
  t.after(()=>{
    widget.dispose();
    if(previous===undefined)delete globalThis.document;
    else globalThis.document=previous;
  });
  const show=(item=first)=>widget.render({status:'ended',jira_followups:payload(item)});
  show();
  return {show,summary,widget,panel,check,calls,notices,sources,groups,refreshes:()=>refreshes,
    edit(text){field.value=text;panel.oninput({target:field});}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('reloading after a queue request fails preserves the chosen action, group and reopen mode',async t=>{
  const previous=globalThis.document, calls=[], footer={querySelector:()=>({})};
  const content={'footer':footer,'h2':{focus(){}},'.ar-body':{},'.ar-head button':{},'[data-meeting]':{}};
  const panel={querySelector:s=>content[s],setAttribute(){},removeAttribute(){},
    showModal(){this.open=true;},close(){this.open=false;},remove(){}};
  globalThis.document={createElement:()=>panel,body:{append(){}}};
  let fail=true;
  const widget=mountActionReview({api:async(path,method,body)=>{
    calls.push([path,body]);
    if(fail){fail=false;throw new Error('Temporarily offline');}
    if(method==='POST')throw new Error('Draft unavailable');
    const item={binding:'project',account_id:'grant',revision:3,change_revision:5,
      statement:'Review launch',evidence:[]};
    return [{...item,id:'first'},{...item,id:'selected',change_status:path.includes('?reopen')?'skipped':'draft'}];
  }});
  t.after(()=>{
    widget.dispose();
    if(previous===undefined)delete globalThis.document;
    else globalThis.document=previous;
  });
  for(const reopen of [false,true]){
    fail=true;
    calls.length=0;
    widget.open('m','Meeting',null,'selected',reopen,reopen?null:['first','selected'],false);
    await tick();
    assert.match(footer.innerHTML,/Reload item/);
    panel.onclick({target:{closest:()=>({dataset:{ar:'reload'}})}});
    await tick();
    assert.equal(calls[1][0],calls[0][0]);
    assert.deepEqual(calls[2],['/meetings/m/action-inbox/selected/stage'+(reopen?'?reopen=true':''),
      {binding:'project',account_id:'grant',source_revision:3,revision:5,refresh:false}]);
    panel.close();
  }
});

test('review rows distinguish saved intentions and preserve the selected item and verification order',t=>{
  const checks={id:'x',status:'uncertain',preview:{operation:'create',summary:'Unconfirmed'}};
  const link={id:'y',status:'ready',preview:{operation:'link',ticket:{...first,category:'indeterminate'},summary:'Retest <orders>'}};
  const edit={id:'z',status:'ready',preview:{operation:'update',ticket:second,summary:'Updated',person:'<Maya>',due:'2026-12-18'}};
  const rows=[checks,link,edit,{id:'u',status:'ready',preview:{operation:'choose',summary:'Choose'}},
    {id:'v',status:'ready',preview:{operation:'create',summary:'Draft',incomplete:true}},{id:'w',status:'ready',failed:true}];
  const {pending,summary}=followupContent(payload(first),true,rows);
  assert.equal(pending,7);
  assert.match(summary,/Delivery unconfirmed[\s\S]*Check delivery[\s\S]*Review comment/);
  assert.match(summary,/Link existing[\s\S]*jf-status active[\s\S]*Retest &lt;orders&gt;[\s\S]*Review link/);
  assert.match(summary,/Ticket update[\s\S]*&lt;Maya&gt; · Due Dec 18, 2026[\s\S]*Review changes/);
  assert.match(summary,/More to review · 3[\s\S]*Choose ticket[\s\S]*Needs details[\s\S]*Previous attempt failed/);
  const {widget,summary:root,groups}=harness(t);
  widget.setActions(rows);
  root.click('actions','z');
  root.click('verify_actions','x');
  assert.deepEqual(groups,[[['y','z','u','v','w'],'z',false],[['x'],'x',true]]);
  const items=[{id:'z'},{id:'x',delivery:{}},{id:'y'},{id:'other'}];
  const ids=['y','x','missing','z'];
  assert.deepEqual(reviewQueue(items,{ids,check:true}),[items[1]]);
  assert.deepEqual(reviewQueue(items,{ids,check:false}),[items[2],items[0]]);
});

test('closing a comment previews the local draft, but delivery checks only display submitted text',t=>{
  const {panel,summary,edit,show,calls}=harness(t);
  summary.click('review');
  edit('Edited <draft>');
  panel.click('close');
  assert.match(summary.innerHTML,/Comment draft[\s\S]*Edited &lt;draft&gt;/);
  assert.doesNotMatch(summary.innerHTML,/Waiting for access/);
  show({...first,revision:2,update:'New suggestion'});
  assert.match(summary.innerHTML,/Suggestion changed/);
  show({...first,revision:3,state:'uncertain'});
  assert.doesNotMatch(summary.innerHTML,/Comment draft|Edited/);
  assert.match(summary.innerHTML,/Waiting for access/);
  assert.equal(calls.length,0);
});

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

test('a receipt arriving on refresh resolves an unconfirmed post with no second request',async t=>{
  const {show,summary,panel,calls,edit,notices}=harness(t,async()=>{throw new Error('Network');});
  summary.click('review');
  edit('Confirmed progress');
  panel.click('post');
  await tick();
  assert.match(panel.innerHTML,/Check delivery/);
  show({...first,state:'posted',revision:3,update:'Confirmed progress',comment_url:first.url+'?focusedCommentId=77'});
  assert.equal(panel.open,false);
  assert.match(notices.at(-1),/Comment posted to DEL-4/);
  assert.match(summary.innerHTML,/focusedCommentId=77/);
  assert.equal(calls.length,1);
});

test('a conflict preserves the host draft and requires confirmation of refreshed suggestions',async t=>{
  const {show,summary,panel,calls,edit,refreshes,widget,notices,check}=harness(t,async()=>{throw Object.assign(new Error(),{status:409});});
  summary.click('review');
  edit('My comment');
  panel.click('post');
  await tick();
  assert.equal(panel.open,true);
  assert.match(panel.innerHTML,/My comment/);
  assert.doesNotMatch(panel.innerHTML,/Post comment/);
  assert.equal(refreshes(),1);
  assert.match(notices[0],/changed/);
  show({...first,revision:3,update:'New suggestion'});
  assert.match(panel.innerHTML,/New suggestion[\s\S]*My comment/);
  panel.click('close');
  summary.click('review');
  assert.match(panel.innerHTML,/My comment/);
  panel.click('post');
  assert.equal(calls.length,1);
  check.checked=true;
  panel.click('post');
  await tick();
  assert.deepEqual(calls[1][2],{action:'post',revision:3,text:'My comment'});
  widget.dispose();
  assert.equal(panel.onclick,null);
  assert.equal(panel.removed,true);
});

test('only a complete check and explicit confirmation allow preparation, never automatic posting',async t=>{
  const {show,summary,panel,calls,check}=harness(t,async()=>({...first,state:'failed',revision:3,update:'Preserved draft'}));
  show({...first,state:'uncertain',revision:2,checked:true,can_retry:true});
  summary.click('review');
  assert.match(panel.innerHTML,/Prepare again[\s\S]*Stop tracking/);
  panel.click('retry');
  panel.click('stop');
  assert.equal(calls.length,0);
  check.checked=true;
  panel.click('retry');
  await tick();
  assert.deepEqual(calls.map(c=>c[2]),[{action:'retry',revision:2,confirmed:true}]);
  assert.match(panel.innerHTML,/Preserved draft[\s\S]*Post comment/);
  const closed=reviewContent({...first,state:'uncertain',checked:true,can_retry:false},first.update);
  assert.doesNotMatch(closed,/Prepare again|Post comment/);
  assert.match(closed,/Stop tracking/);
});

test('temporary failures leave evidence and draft visible without suggesting a post or question',()=>{
  const blocked={...first,blocked:true,message:'Refresh required'};
  const live=followupContent(payload(blocked),false).live;
  assert.doesNotMatch(live,/Copy question|What is blocking/);
  const html=reviewContent(blocked,'My edits');
  assert.match(html,/My edits[\s\S]*Refresh required[\s\S]*Try again/);
  assert.doesNotMatch(html,/Post comment/);
});

test('drafts survive a refresh in the same tab and stay isolated by host, meeting and ticket',t=>{
  const old=globalThis.sessionStorage;
  globalThis.sessionStorage={getItem(k){return this[k]},setItem(k,v){this[k]=v},removeItem(k){delete this[k]}};
  t.after(()=>{if(old)globalThis.sessionStorage=old;else delete globalThis.sessionStorage;});
  commentDrafts('host','m1').save(first,'My edit');
  assert.equal(commentDrafts('host','m1').get({...first,revision:10}).text,'My edit');
  assert.equal(commentDrafts('host','m2').get(first),undefined);
  assert.equal(commentDrafts('guest','m1').get(first),undefined);
  assert.equal(commentDrafts('host','m1').get({...first,url:'https://other.example'}),undefined);
  clearCommentDrafts();
  assert.equal(commentDrafts('host','m1').get(first),undefined);
});
