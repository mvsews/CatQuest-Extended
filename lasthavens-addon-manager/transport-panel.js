// Explicitly opened test panel. No polling, capture or network on page startup.
(() => {
  if (typeof window === 'undefined') return;
  let active=null, ticker=null, observer=null, host=null, output=null, qrBusy=false;
  const history=[];
  const publish=()=>{
    if(output) output.value=JSON.stringify({schema:1,tool:'WoWTransportTest',
      viewport:[innerWidth,innerHeight,devicePixelRatio],visibility:document.visibilityState,
      runs:history},null,2);
  };
  const finish=()=>{
    if(ticker)clearInterval(ticker); ticker=null;
    observer?.disconnect();observer=null;
    globalThis.PvPMeterTransportProbe?.stop();
    if(active){active.finished=Date.now();active.elapsedMs=active.finished-active.started;
      active.state=active.elapsedMs>=60000?'finished':'interrupted';active=null;}
    publish();
  };
  const start=(channel)=>{
    if(active && active.channel===channel)return;
    finish();
    active={id:crypto.randomUUID(),channel,started:Date.now(),state:'running',
      durationLimitSeconds:60,observations:0,sequences:[],errors:[],longTasks:0,longTaskMs:0,
      visibility:document.visibilityState,note:'Local observation only; no server or Lua ACK'};
    history.push(active);if(history.length>20)history.shift();
    if(typeof PerformanceObserver==='function')try{
      observer=new PerformanceObserver(list=>{if(active)for(const item of list.getEntries()){
        active.longTasks++;active.longTaskMs+=item.duration;
      }});observer.observe({type:'longtask',buffered:false});
    }catch{}
    if(channel==='pixel')globalThis.PvPMeterTransportProbe?.start();
    if(channel==='stdout')globalThis.PvPMeterTransportProbe?.stdout();
    if(channel==='qr' && typeof BarcodeDetector!=='function')active.errors.push('BarcodeDetector unavailable: QR receiver unsupported in this browser');
    ticker=setInterval(async()=>{
      if(active && Date.now()-active.started>=60000){finish();return;}
      if(active?.channel==='qr'&&!qrBusy&&typeof BarcodeDetector==='function'){
        const run=active;qrBusy=true;
        try{
          const game=document.getElementById('canvas');
          if(game){
            const crop=document.createElement('canvas');crop.width=256;crop.height=256;
            crop.getContext('2d').drawImage(game,0,0,Math.min(256,game.width),Math.min(256,game.height),0,0,256,256);
            const found=await new BarcodeDetector({formats:['qr_code']}).detect(crop);
            if(active===run&&found.some(x=>x.rawValue==='WTT1:1971:QR'))observe({channel:'qr',sequence:1});
          }
        }catch(e){if(active===run&&run.errors.length<10)run.errors.push(String(e).slice(0,160));}
        finally{qrBusy=false;}
      }
      publish();
    },1000);
    publish();
  };
  const observe=(data)=>{
    if(!active||data?.channel!==active.channel)return;
    if(data.diagnostic){active.receiver=data.diagnostic;publish();return;}
    if(data.error){if(active.errors.length<10)active.errors.push(String(data.error).slice(0,160));return;}
    active.observations++;
    if(Number.isInteger(data.sequence)&&!active.sequences.includes(data.sequence))active.sequences.push(data.sequence);
    if(!active.firstObservedAt)active.firstObservedAt=Date.now();
    active.lastObservedAt=Date.now();publish();
  };
  addEventListener('wtt-observation',event=>observe(event.detail));
  if(typeof BroadcastChannel==='function'){
    const channel=new BroadcastChannel('lh-catquest-voice-v1');
    channel.addEventListener('message',event=>{
      if(event.data?.kind==='wtt-file')observe({channel:'file',sequence:1});
    });
  }
  addEventListener('message',event=>{
    if(event.source===window&&event.origin===location.origin&&event.data?.kind==='wtt-file'&&
       event.data?.channel==='lh-catquest-voice-v1')observe({channel:'file',sequence:1});
  });
  const open=()=>{
    if(host){host.hidden=false;return;}
    host=document.createElement('div');
    Object.assign(host.style,{position:'fixed',right:'16px',top:'50px',zIndex:2147483647});
    const shadow=host.attachShadow({mode:'open'});
    const box=document.createElement('section');
    box.style.cssText='width:390px;max-width:85vw;padding:14px;background:#151b24;color:#eee;border:1px solid #71829c;font:14px sans-serif';
    const title=document.createElement('h3');title.textContent='WoWTransportTest — Отладка';box.append(title);
    const hint=document.createElement('p');hint.textContent='Выберите один канал, затем запустите соответствующую пробу через /wtt. Каждый замер — 60 секунд.';box.append(hint);
    const button=(label,action)=>{const b=document.createElement('button');b.textContent=label;
      b.style.cssText='margin:3px;padding:6px';b.onclick=action;box.append(b);};
    button('Baseline',()=>start('baseline'));button('Пиксели',()=>start('pixel'));
    button('stdout',()=>start('stdout'));button('Сохранение файла',()=>start('file'));
    button('QR',()=>start('qr'));
    button('LoD: заменить слот 2 на B',()=>{
      const c=new BroadcastChannel('lh-catquest-voice-v1');c.postMessage({kind:'wtt-slot-update',revision:'B'});c.close();
      window.dispatchEvent(new CustomEvent('wtt-slot-update'));
    });
    button('Стоп',finish);button('Закрыть',()=>{finish();host.hidden=true;});
    const unavailable=document.createElement('p');unavailable.textContent='QR: нужен BarcodeDetector. Font A/B проверяется через /wtt font. LoD: сначала slot1, затем замена на B, затем slot2. AIO требует игрового сервера.';box.append(unavailable);
    output=document.createElement('textarea');output.readOnly=true;output.style.cssText='width:100%;height:230px;box-sizing:border-box';box.append(output);
    button('Выделить отчёт (Ctrl+C)',()=>{publish();output.focus();output.select();});
    shadow.append(box);document.documentElement.append(host);publish();
  };
  globalThis.WoWTransportTestPanel={open,start,stop:finish,report:()=>JSON.stringify(history)};
  addEventListener('keydown',e=>{if(e.altKey&&e.shiftKey&&e.code==='KeyT'){e.preventDefault();open();}});
})();
