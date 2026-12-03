// Manual, bounded probe. Does not send screenshots or player data anywhere.
(() => {
  const emit = (detail) => {
    if (typeof globalThis.dispatchEvent === 'function' && typeof CustomEvent === 'function')
      globalThis.dispatchEvent(new CustomEvent('wtt-observation', {detail}));
  };
  const token = 'PVPMETER_PROBE_STDOUT_V1_1971';
  let timer = null, hits = 0, last = -1, attempts=0;
  const canvas = document.createElement('canvas');
  canvas.width = 512; canvas.height = 16;
  const ctx = canvas.getContext('2d', {willReadFrequently:true});
  const decode = (data, width, cell) => {
    const bytes = [];
    for (let index=0; index<64; index++) {
      const x=Math.floor((index+.5)*cell), y=Math.min(3,7);
      if (x>=width) return null;
      const at=(y*width+x)*4;
      const low=Math.max(data[at],data[at+1],data[at+2])<70;
      const high=Math.min(data[at],data[at+1],data[at+2])>185;
      if (!low && !high) return null;
      const k=index>>3;
      bytes[k]=((bytes[k]||0)<<1)|(high?1:0);
    }
    const sum=bytes.slice(0,6).reduce((a,b)=>(a+b)%256,0);
    return bytes[0]===80 && bytes[1]===86 && bytes[2]===1 && bytes[4]===19 && bytes[5]===71 &&
      bytes[6]===sum && bytes[7]===255-sum ? bytes[3] : null;
  };
  globalThis.PvPMeterTransportProbe = {
    decode,
    start() {
      this.stop(); hits=0; last=-1; attempts=0;
      const until=Date.now()+60000;
      timer=setInterval(()=>{
        if (Date.now()>until) { this.stop(); return; }
        try {
          const game=document.getElementById('canvas');
          attempts++;
          if (!game || !ctx) {
            emit({channel:'pixel',diagnostic:{attempts,canvasFound:!!game,contextFound:!!ctx}});return;
          }
          ctx.clearRect(0,0,512,16);
          ctx.drawImage(game,0,0,Math.min(512,game.width),Math.min(16,game.height),0,0,Math.min(512,game.width),Math.min(16,game.height));
          const pixels=ctx.getImageData(0,0,512,16).data;
          let min=255,max=0;
          for(let i=0;i<pixels.length;i+=4){min=Math.min(min,pixels[i],pixels[i+1],pixels[i+2]);max=Math.max(max,pixels[i],pixels[i+1],pixels[i+2]);}
          emit({channel:'pixel',diagnostic:{attempts,canvasFound:true,width:game.width,height:game.height,
            cssWidth:game.clientWidth,cssHeight:game.clientHeight,dpr:globalThis.devicePixelRatio||1,min,max,hits}});
          // UI/device scaling can produce fractional cell sizes (e.g. DPR 1.5).
          for (const size of [4,2,3,5,6,7,8,2.25,2.5,2.75,3.25,3.5,3.75,4.25,4.5,4.75,5.25,5.5,5.75,6.25,6.5,6.75,7.25,7.5,7.75]) {
            const seq=decode(pixels,512,size);
            if (seq!==null && seq!==last) {
              hits++; last=seq; emit({channel:'pixel',sequence:seq});
              console.info('[PvPMeter probe] pixel decoded', {sequence:seq,cell:size,hits});
              break;
            }
          }
        } catch(e) { emit({channel:'pixel',error:String(e)}); this.stop(); }
      },500);
      console.info('[PvPMeter probe] reading top-left 512x16 for 60 seconds');
    },
    stop() { if(timer!==null)clearInterval(timer); timer=null; },
    status() { return {running:timer!==null,hits,last}; },
    stdout() {
      const module=globalThis.Module;
      if (!module) { console.info('[PvPMeter probe] Module unavailable'); return; }
      for (const key of ['print','printErr']) {
        const original=module[key];
        if (typeof original!=='function' || original.pvpProbe) continue;
        const wrapper=function(...args) {
          if(args.some(a=>String(a).includes(token))) emit({channel:'stdout',sequence:1});
          return original.apply(this,args);
        };
        wrapper.pvpProbe=true; module[key]=wrapper;
      }
      console.info('[PvPMeter probe] Module callbacks wrapped; runtime may already hold older references');
    }
  };
})();
