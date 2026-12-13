import test from 'node:test';
import assert from 'node:assert/strict';
import {mountMeetingSplit,splitBounds} from '../web/meeting-split.js';

test('the transcript stays primary and the sidebar has room for review controls',()=>{
  for(const width of [730,800,900,1040,1600]){
    const {min,max}=splitBounds(width);
    assert.equal(min,50);
    assert.ok(max>=min&&max<=72);
    assert.ok(width*(100-max)/100>=310);
  }
});

test('split remembers a manual width, adapts to a narrower panel and resets',t=>{
  let resize,saved='bad',disconnected=false;
  const old={ResizeObserver:globalThis.ResizeObserver,localStorage:globalThis.localStorage};
  t.after(()=>{for(const [key,value] of Object.entries(old)){
    if(value===undefined)delete globalThis[key];else globalThis[key]=value;
  }});
  globalThis.ResizeObserver=class {
    constructor(callback){resize=callback;}
    observe(){}
    disconnect(){disconnected=true;}
  };
  globalThis.localStorage={getItem:()=>saved,setItem:(_,value)=>{saved=value;}};
  const handle={setAttribute(name,value){this[name]=value;}};
  const panel={querySelector:()=>handle,clientWidth:1040,style:{setProperty(key,value){this[key]=value;}}};
  const dispose=mountMeetingSplit(panel);
  assert.equal(panel.style['--transcript-width'],'60%');
  const press=key=>handle.onkeydown({key,preventDefault(){}});
  press('ArrowRight');
  assert.equal(saved,'62');
  panel.clientWidth=800;resize();
  assert.equal(handle['aria-valuenow'],61);
  panel.clientWidth=1040;resize();
  assert.equal(handle['aria-valuenow'],62);
  press('Home');assert.equal(saved,'50');
  handle.ondblclick();assert.equal(saved,'60');
  dispose();assert.equal(disconnected,true);
});
