// Reduce peaks to the available track width without losing the loudest sample per bar.
export function waveformPath(peaks,width){
  const count=Math.min(peaks.length,Math.floor(width/4));
  const max=Math.max(...peaks);
  if(!count||!max)return '';
  const bars=[];
  for(let i=0;i<count;i++){
    const start=Math.floor(i*peaks.length/count),end=Math.floor((i+1)*peaks.length/count);
    const height=Math.max(1,Math.round(14*Math.sqrt(Math.max(...peaks.slice(start,end))/max)));
    bars.push(`M${i*4+2} ${16-height}v${height*2}`);
  }
  return bars.join('');
}

export function mountWaveform(track,api){
  const svg=track.querySelector('svg');
  let source=null,peaks=[];
  function draw(){
    const width=track.clientWidth;
    const path=waveformPath(peaks,width);
    svg.style.display=path?'block':'none';
    track.classList.toggle('has-waveform',!!path);
    if(!path)return;
    svg.setAttribute('viewBox',`0 0 ${Math.min(peaks.length,Math.floor(width/4))*4} 32`);
    for(const line of svg.querySelectorAll('path'))line.setAttribute('d',path);
  }
  const resize=new ResizeObserver(draw);
  resize.observe(track);
  return {
    async load(url){
      if(url===source)return;
      source=url;peaks=[];draw();
      if(!url)return;
      try {
        const values=await api(url);
        if(source!==url)return;
        peaks=values;
        draw();
      }catch{
        // The native seek control works independently of this optional preview.
        if(source===url)source=null;
      }
    },
    progress(fraction){svg.style.setProperty('--played',fraction*100+'%');},
    dispose(){source=null;resize.disconnect();},
  };
}
