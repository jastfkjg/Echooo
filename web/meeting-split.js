// Keep the user's preferred percentage even when a smaller window temporarily limits it.
const preference='echooo.meeting.transcriptPercent';
const initial=60;
export function splitBounds(width){
  return {min:50,max:Math.max(50,Math.min(72,Math.floor(100*(1-310/width))))};
}

export function mountMeetingSplit(panel){
  const handle=panel.querySelector('.meeting-splitter');
  let preferred=initial,offset=0,current=initial;
  try{
    const saved=Number(localStorage.getItem(preference));
    if(saved>=50&&saved<=72)preferred=saved;
  }catch{}
  function paint(){
    const width=panel.clientWidth;
    if(!width)return;
    const {min,max}=splitBounds(width);
    current=Math.min(max,Math.max(min,preferred));
    panel.style.setProperty('--transcript-width',current+'%');
    handle.setAttribute('aria-valuemin',min);
    handle.setAttribute('aria-valuemax',max);
    handle.setAttribute('aria-valuenow',current);
    handle.setAttribute('aria-valuetext',current+'% transcript, '+Math.round((100-current)*10)/10+'% sidebar');
  }
  function set(value){
    preferred=value;
    paint();
    preferred=current;
  }
  function save(){
    try{localStorage.setItem(preference,String(preferred));}catch{}
  }
  handle.onpointerdown=e=>{
    if(!e.isPrimary||e.button!==0)return;
    e.preventDefault();
    handle.focus({preventScroll:true});
    handle.setPointerCapture(e.pointerId);
    offset=e.clientX-panel.getBoundingClientRect().left-panel.clientWidth*current/100;
    panel.classList.add('resizing');
  };
  handle.onpointermove=e=>{
    if(!handle.hasPointerCapture(e.pointerId)||!panel.clientWidth)return;
    const x=e.clientX-panel.getBoundingClientRect().left-offset;
    set(Math.round(1000*x/panel.clientWidth)/10);
  };
  handle.onlostpointercapture=()=>{
    panel.classList.remove('resizing');
    save();
  };
  handle.ondblclick=()=>{set(initial);save();};
  handle.onkeydown=e=>{
    const {min,max}=splitBounds(panel.clientWidth);
    const target={ArrowLeft:current-2,ArrowRight:current+2,Home:min,End:max,Enter:initial}[e.key];
    if(target===undefined)return;
    e.preventDefault();
    set(target);save();
  };
  const observer=new ResizeObserver(paint);
  observer.observe(panel);
  paint();
  return ()=>observer.disconnect();
}
