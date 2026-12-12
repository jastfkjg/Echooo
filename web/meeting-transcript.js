export const meetingTime = ms => `${String(Math.floor(ms/60000)).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}`;

export function initials(name) {
  const parts = name.trim().split(/\s+/u);
  if (name === 'Unidentified speaker' || !parts[0]) return '?';
  const first = Array.from(parts[0]);
  return (first[0] + (parts.length > 1 ? Array.from(parts.at(-1))[0] : '')).toLocaleUpperCase();
}

export function speakerName(value) {
  if (!value || /^(Unknown speaker|Speaker (PENDING|UNKNOWN)(\s|·|$))/i.test(value)) return 'Unidentified speaker';
  return value.replace(/^((?:Recovered speaker|Speaker) .+?)\s*·\s*[a-f0-9]+$/i, '$1');
}

// Count displayed human speech, after playback matches have been folded away.
// A short one-off label stays in the transcript even if it cannot establish a
// new participant. Connection-local labels cannot be added across reconnects.
export function speakerCount(groups,singleSpeaker=false) {
  const names=new Set(), labels=new Map(), connections=new Map();
  for(const {speaker,records} of groups){
    if(records[0].assistant||speaker==='Unidentified speaker')continue;
    const match=/^(Recovered speaker|Speaker) [A-Z]+(?: \(connection (\d+)\))?$/.exec(speaker);
    if(!match||!records[0].recording_id){names.add(speaker);continue;}
    const connection=match[1]==='Recovered speaker'?'recovered':match[2]||'1';
    const evidence=labels.get(speaker)||{connection,passages:0,ms:0};
    evidence.passages+=records.length;
    for(const row of records)evidence.ms+=Math.max(0,row.end_ms-row.start_ms);
    labels.set(speaker,evidence);
  }
  let uncertain=false;
  for(const {connection,passages,ms} of labels.values()){
    if(passages===1&&ms<1000){uncertain=true;continue;}
    connections.set(connection,(connections.get(connection)||0)+1);
  }
  const anonymous=singleSpeaker?0:Math.max(0,...connections.values());
  const count=Math.max(names.size+anonymous,labels.size?1:0);
  if(!count)return '';
  const estimate=!singleSpeaker&&(connections.size>1||(uncertain&&names.size+labels.size>count));
  return `${estimate?'At least ':''}${count} ${count===1?'speaker':'speakers'}`;
}

// Presentation groups only: original utterances and audio anchors stay intact.
export function groupTranscript(records) {
  const normalized=text=>text.normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}]/gu,'');
  // Match complete playback text before grouping for display: transcription may
  // split one reply across several turns and change its automatic speaker label.
  // Keep originals intact, and require exact text plus a bounded playback window.
  const replies=records.filter(u=>u.assistant&&!u.timing_estimated&&u.recording_id&&u.end_ms>u.start_ms);
  const associations=new Map();
  for(const reply of replies){
    const expected=normalized(reply.content);
    if(expected.length<40)continue;
    const turns=records.filter(u=>!u.assistant&&u.recording_id===reply.recording_id)
      .sort((a,b)=>a.start_ms-b.start_ms||a.end_ms-b.end_ms);
    for(let i=0;i<turns.length;i++){
      let text='';const matched=[];
      for(let j=i;j<turns.length;j++){
        const u=turns[j],speaker=speakerName(u.speaker),part=normalized(u.content);
        if(u.user_edited||!(speaker==='Unidentified speaker'||/^Speaker [A-Z]+(?: \(connection \d+\))?$/.test(speaker))||
          u.start_ms<reply.start_ms-250||u.start_ms>reply.end_ms||u.end_ms<reply.start_ms||u.end_ms>reply.end_ms+2000||!part)break;
        text+=part;matched.push(u);
        if(!expected.startsWith(text))break;
        if(text===expected){
          for(const turn of matched){
            if(!associations.has(turn))associations.set(turn,new Set());
            associations.get(turn).add(reply);
          }
          break;
        }
      }
    }
  }
  const hidden=new Map([...associations].filter(([,matches])=>matches.size===1).map(([u,matches])=>[u,[...matches][0]]));
  const groups=[];
  for(const record of records){
    if(hidden.has(record))continue;
    const last=groups.at(-1),speaker=speakerName(record.speaker);
    if(last&&!record.assistant&&!last.records[0].assistant&&last.speaker===speaker&&last.recordingId===record.recording_id&&
      record.start_ms-last.records.at(-1).end_ms<=12000&&record.start_ms-last.records[0].start_ms<=45000&&last.length+record.content.length<=450){
      last.records.push(record);last.length+=record.content.length;
    }else{
      groups.push({speaker,recordingId:record.recording_id,records:[record],length:record.content.length});
    }
  }
  for(const [record,reply] of hidden){
    const group=groups.find(g=>g.records[0]===reply);
    (group.echoGroups??=[]).push({speaker:speakerName(record.speaker),recordingId:record.recording_id,records:[record],length:record.content.length});
  }
  return groups;
}

export const transcriptRecords = meeting => [...meeting.utterances,...(meeting.assistant_utterances||[])];

export function recordingContent(meeting, recordingId) {
  const records = transcriptRecords(meeting).filter(u=>u.recording_id === (recordingId==='notes'?null:recordingId)).sort((a,b)=>a.start_ms-b.start_ms||a.end_ms-b.end_ms||(a.created_at||0)-(b.created_at||0));
  const humanRecords=records.filter(u=>!u.assistant);
  const ids = new Set(humanRecords.map(u=>u.id));
  const sections = meeting.sections.filter(s=>s.status!=='stale' && s.evidence_ids.length && s.evidence_ids.every(id=>ids.has(id)));
  const overview = [...(meeting.overviews||[])].reverse().find(s=>s.scope_key===recordingId);
  const covered = new Set(overview?.evidence_ids||[]);
  return {records, sections, overview, overviewCurrent:!!overview && overview.revision===meeting.revision && humanRecords.every(u=>covered.has(u.id))};
}

export function transcriptMatches(records, query) {
  const needle = query.trim().toLocaleLowerCase();
  return needle ? records.filter(u=>u.content.replace(/\s+/g,' ').toLocaleLowerCase().includes(needle)).map(u=>u.id) : [];
}

// Use literal matching, not a user-supplied regular expression or HTML.
export function searchParts(text, query) {
  const needle = query.trim();
  if (!needle) return [{text, match:false}];
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = text.matchAll(new RegExp(escaped, 'giu'));
  const parts=[]; let offset=0;
  for (const match of matches) {
    if(match.index>offset)parts.push({text:text.slice(offset,match.index),match:false});
    parts.push({text:match[0],match:true});offset=match.index+match[0].length;
  }
  if(offset<text.length)parts.push({text:text.slice(offset),match:false});
  return parts;
}

export function playingUtterance(records, ms) {
  // Half-open intervals prevent the preceding sentence winning at a boundary.
  return records.find(u=>!u.assistant && u.recording_id && u.start_ms<=ms && ms<u.end_ms)?.id || null;
}

export const findingTypes = [
  {key:'knowledge',label:'Knowledge points',kinds:['knowledge'],description:'Concepts, procedures, constraints and examples explained in this meeting.'},
  {key:'decision',label:'Decisions',kinds:['decision'],description:'Explicitly adopted choices; not suggestions or descriptions of existing rules.'},
  {key:'action',label:'Follow-up actions',kinds:['action','commitment'],description:'Concrete future work requested or promised. Missing owners and dates remain unspecified.'},
  {key:'question',label:'Open questions',kinds:['question'],description:'Questions still unresolved, not teaching questions already answered.'},
  {key:'contradiction',label:'Possible conflicts',kinds:['contradiction'],description:'Potentially incompatible statements with sources for both sides.'},
  {key:'gap',label:'Missing action details',kinds:['gap'],description:'Missing information needed for an actual follow-up, not a mandatory checklist.'},
];

export function findingGroups(sections) {
  const items=sections.filter(s=>!['rejected','stale'].includes(s.status)).flatMap(s=>s.items||[]);
  return findingTypes.map(type=>({...type,items:items.filter(item=>type.kinds.includes(item.kind))})).filter(group=>group.items.length);
}

export function minutesContent(meeting, recordingId) {
  const minutes=(meeting.minutes||[]).find(s=>s.scope_key===recordingId);
  const records=meeting.utterances.filter(u=>u.recording_id===(recordingId==='notes'?null:recordingId));
  const covered=new Set(minutes?.evidence_ids||[]);
  return {minutes, current:!!minutes && minutes.revision===meeting.revision && minutes.status==='ready' && records.every(u=>covered.has(u.id))};
}
