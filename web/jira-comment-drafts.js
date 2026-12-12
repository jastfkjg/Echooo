// Private to this signed-in host and browser tab. Never use a draft as a delivery receipt.
const prefix='echooo:jira-comment:';
export function clearCommentDrafts(){
  try{
    for(const key of Object.keys(sessionStorage))if(key.startsWith(prefix))sessionStorage.removeItem(key);
  }catch{/* Storage can be disabled. */}
}

export function commentDrafts(owner,meeting){
  const memory=new Map();
  const key=item=>prefix+JSON.stringify([owner,meeting,item.id,item.url]);
  function get(item){
    const id=key(item);
    if(memory.has(id))return memory.get(id);
    if(!owner)return;
    try{
      const draft=JSON.parse(sessionStorage.getItem(id));
      if(typeof draft?.text==='string'&&draft.text.length<=2000&&Number.isInteger(draft.revision))return draft;
    }catch{/* Missing or unavailable storage. */}
  }
  function save(item,text,revision=item.revision){
    const id=key(item), draft=text==null?null:{text,revision};
    memory.set(id,draft);
    if(!owner)return;
    try{
      if(draft)sessionStorage.setItem(id,JSON.stringify(draft));
      else sessionStorage.removeItem(id);
    }catch{/* Keep the in-memory copy if storage is unavailable. */}
  }
  return {get,save};
}
