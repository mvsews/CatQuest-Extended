import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {chromium} from '../.tmp/browser-tests/node_modules/playwright-core/index.mjs';
const server=createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<body style="background:#101820;color:#4f6770;font:20px system-ui"><p style="padding:40px">CatQuest · Player preview</p></body>')});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
try {
 const page=await browser.newPage({viewport:{width:1100,height:760}});
 await page.goto(`http://127.0.0.1:${server.address().port}/play`);
 await page.evaluate(()=>{
  window.savedVolumes=[];
  window.Audio=function(url){const a=document.createElement('audio');
   a.play=()=>{a.dispatchEvent(new Event('play'));return Promise.resolve()};a.pause=()=>a.dispatchEvent(new Event('pause'));return a;};
  addEventListener('message',e=>{
   if(e.data.kind==='browser-volume')savedVolumes.push(e.data.volume);
   if(e.data.kind==='voice-fetch')postMessage({channel:e.data.channel,kind:'voice-response',id:e.data.id,status:200,contentType:'audio/ogg',body64:btoa('OggS'+'x'.repeat(100))},location.origin);
  });
 });
 await page.addScriptTag({content:readFileSync('lasthavens-addon-manager/runtime-core.js','utf8')});
 await page.evaluate(()=>{
  LHInstallOverlay({},location.href,'https://api.test','3.3.5a',{ruRU:[[11960,'DETAIL',104]]},null,[],null,'',null,{volume:.35});
  window.sender=new BroadcastChannel('lh-catquest-voice-v1');
  sender.postMessage({kind:'prefetch-start',slot:1,path:'Interface/AddOns/CatQuest335_ServerVoices/ruRU/Sounds/q/11960.ogg'});
 });
 await page.waitForTimeout(150);
 await page.evaluate(()=>{const x=new XMLHttpRequest();x.open('GET','/game/Interface/AddOns/CatQuest335_ServerVoices/trace/1/34.ogg',false);x.send()});
 const panel=page.locator('[data-catquest-audio]');await panel.waitFor();
 assert.equal(await panel.locator('input[aria-label="Громкость озвучки"]').inputValue(),'0.35');
 await panel.locator('input[aria-label="Громкость озвучки"]').evaluate(el=>{el.value='.62';el.dispatchEvent(new Event('input'));el.dispatchEvent(new Event('change'))});
 await page.waitForFunction(()=>savedVolumes.includes(.62));
 await page.evaluate(()=>postMessage({channel:'lh-catquest-voice-v1',kind:'browser-layout',settings:{scale:1.25,headPosition:{point:'TOPLEFT',relativePoint:'TOPLEFT',x:24,y:-24}}},location.origin));
 await page.waitForFunction(()=>document.querySelector('[data-catquest-audio]').style.transform==='scale(1.25)');
 assert.equal(await panel.evaluate(el=>el.style.left),'30px');
 await panel.getByRole('combobox',{name:'Оформление плеера'}).selectOption('violet');
 assert.equal(await panel.evaluate(el=>el.style.getPropertyValue('--cq-accent')),'#c3a7ed');
 await page.screenshot({path:'.tmp/browser-player-preview.png'});
 await page.getByRole('button',{name:'Остановить озвучку',exact:true}).click();
 assert.equal(await panel.isVisible(),false);
 await page.setViewportSize({width:360,height:640});
 console.log('Browser player: volume, live shared scale/position, theme and Stop passed');
} finally {await browser.close();await new Promise(r=>server.close(r))}
