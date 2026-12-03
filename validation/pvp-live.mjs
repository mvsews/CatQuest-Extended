import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const root = new URL('..', import.meta.url);
const font = name => ({...JSON.parse(readFileSync(new URL(`lasthavens-addon-manager/vendor/${name}.json`, root))),
  body64:readFileSync(new URL(`lasthavens-addon-manager/vendor/${name}.ttf`, root)).toString('base64')});
const ready = font('catquest-ready'), dataFont = font('pvp-data'), listeners = [];
const ctx = vm.createContext({ XMLHttpRequest:class {open(){} send(){throw Error('unexpected network')}},
  URL, TextDecoder, TextEncoder, Uint8Array, DataView, atob, setTimeout:()=>1, clearTimeout(){},
  BroadcastChannel:class {addEventListener(_, fn){listeners.push(fn)} postMessage(){}}, Headers, Response,
  fetch(){throw Error('unexpected network')} });
const source=readFileSync(new URL('lasthavens-addon-manager/runtime-core.js', root), 'utf8');
const instrumented=source.replace('const pvpStates = new Map();', `const pvpStates = new Map();
  globalThis.pvpCacheStats = () => ({states:pvpStates.size,
    fonts:[...pvpStates.values()].reduce((sum,state)=>sum+(state.fonts?.size||0),0)});`)
  .replace('const fontForDigits = (digits, info = readinessFont, template = readyFontBytes) => {',
    'const fontForDigits = (digits, info = readinessFont, template = readyFontBytes) => { globalThis.pvpGenerated=(globalThis.pvpGenerated||0)+1;');
vm.runInContext(instrumented, ctx);
ctx.LHInstallOverlay({}, 'https://game.test/play', 'https://api.test', '3.3.5a', {}, null, [], null, '', ready,
  {pvpEnabled:true, pvpFont:dataFont});
const url = (channel, pos, alias=1) => `https://game.test/game/Interface/AddOns/CatQuest335_ServerVoices/pvp2/${channel}/${pos}/${alias}.ttf`;
function read(channel, pos, alias=1, suffix='') {
  const x = new ctx.XMLHttpRequest(); x.open('GET', url(channel,pos,alias)+suffix, false);
  x.responseType='arraybuffer'; x.send(); return x;
}
assert.equal(read(1,1).status,404);
const profile = {server:'catquest',realm:'Lasthavens',name:'Wednes',last_seen:1796069304,
  stats:{gear_score:5000,max_health:10673,lifetime_kills:205,weekly_honor:24652,session_honor:0},
  rank:{gear_score:2,lifetime_kills:3,weekly_honor:4}, usage:{realm_players:40,server_players:48}, top:{}};
profile.strength={server_percent:34,level_percent:14,server_total:100,level_total:50,level:80,gear_score:5000};
profile.comparison={name:'Target',realm:'Lasthavens',strength:{
  server_percent:60,level_percent:40,server_total:100,level_total:50,level:79,gear_score:6000}};
for(const key of ['gear_score','lifetime_kills','weekly_honor']) profile.top[key]=Array.from({length:10},(_,i)=>
  ({rank:i+1,name:i===0?'Жрец%|,;':`Персонаж${i}ДлинноеИмя`,value:10000-i}));
const send = (channel, value=profile, acknowledged=true) => listeners.forEach(fn=>fn({data:{kind:'pvp-remote',
  profile:value,responseChannel:channel,responseAlias:1,acknowledged,protocol:'v3'}}));
send(1);
const digits = bytes => dataFont.glyph_offsets.map(at => bytes.readUInt16BE(at)/dataFont.units_per_em-1).join('');
const header = digits(Buffer.from(read(1,1,2).response));
const length=Number(header.slice(4,8)), chunks=Math.ceil(length*3/64);
assert(length>1000 && chunks<100, 'A full Cyrillic top must fit and require fewer than 100 font reads');
const temp=mkdtempSync(join(tmpdir(),'pvp-live-'));
try {
  const samples={profile,alphabet:dataFont.alphabet,fonts:{},chunks,length};
  let packed='';
  for(let pos=1;pos<=chunks+1;pos++) {
    const response=read(1,pos,pos===1?2:1); assert.equal(response.status,200);
    const bytes=Buffer.from(response.response);
    let sum=0; for(let at=0;at<bytes.length;at+=4)sum=(sum+bytes.readUInt32BE(at))>>>0;
    assert.equal(sum,0xb1b0afba,'TrueType checksum');
    const filename=join(temp,`${pos}.ttf`);writeFileSync(filename,bytes);samples.fonts[pos]=filename;
    if(pos>1)packed+=digits(bytes);
  }
  const payload=Buffer.from(packed.slice(0,length*3).match(/.{3}/g).map(Number)).toString('utf8');
  assert(payload.includes('Персонаж9ДлинноеИмя'));
  assert(payload.includes('Жрец%25%7c%2c%3b'));
  const block=read(1,2,1,`/${dataFont.bytes}-0-64k.bin`);
  assert.equal(Buffer.from(block.response).length,dataFont.bytes);
  const fetched=await ctx.fetch(url(1,2)); assert.equal(fetched.status,200);
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), Buffer.from(read(1,2).response));
  // The native render worker may never service JS callbacks. Only the page
  // receives this response; the worker must obtain it synchronously via SAB.
  const shared={pvpEnabled:true,pvpFont:dataFont,pvpHeader:new SharedArrayBuffer(64),
    pvpData:new SharedArrayBuffer(8*16384)};
  function sharedContext(page) {
    const callbacks=[];
    const environment=vm.createContext({XMLHttpRequest:class {open(){} send(){throw Error('unexpected network')}},
      URL,TextDecoder,TextEncoder,Uint8Array,DataView,Int32Array,SharedArrayBuffer,Atomics,atob,
      setTimeout:()=>1,clearTimeout(){},Headers,Response,location:{origin:'https://game.test'},
      BroadcastChannel:class {addEventListener(_,fn){callbacks.push(fn)}postMessage(){}},
      fetch(){throw Error('unexpected network')}});
    if(page)vm.runInContext('window=globalThis;addEventListener=()=>{};postMessage=()=>{};',environment);
    vm.runInContext(instrumented,environment);
    const overlay=environment.LHInstallOverlay({},'https://game.test/play','https://api.test','3.3.5a',{},null,[],null,'',ready,shared);
    return {environment,callbacks,overlay};
  }
  const page=sharedContext(true),blocked=sharedContext(false);
  for(const fn of page.callbacks)fn({data:{kind:'pvp-remote',profile,responseChannel:7,responseAlias:1,acknowledged:true}});
  const x=new blocked.environment.XMLHttpRequest();x.open('GET',url(7,1),false);x.responseType='arraybuffer';x.send();
  assert.equal(x.status,200,'Blocked worker must decode the response with zero callbacks');
  assert.equal(digits(Buffer.from(x.response)).slice(0,4),'0007');
  const fsFiles=new Map();
  blocked.environment.FS={open(path){return fsFiles.get(path)},lookupPath(path){return fsFiles.get(path)},mkdirTree(){},
    unlink(path){fsFiles.delete(path)},createDataFile(parent,name,bytes){fsFiles.set(parent+'/'+name,bytes)}};
  assert(blocked.environment.LHAttachReadyFontFS());
  const nativePath='/Interface/AddOns/CatQuest335_ServerVoices/pvp2/7/2/1.ttf';
  assert.equal(blocked.environment.FS.open(nativePath).length,dataFont.bytes,'FreeType native FS route');
  const built=blocked.environment.pvpGenerated;
  for(let i=0;i<1000;i++) {
    blocked.environment.FS.lookupPath(nativePath);blocked.environment.FS.open(nativePath);
    const x=new blocked.environment.XMLHttpRequest();x.open('GET',url(7,2),false);x.send();
  }
  assert.equal(blocked.environment.pvpGenerated,built,'Repeated lookup/open/XHR must reuse the generated TTF');
  const directory=page.overlay.sharedManifest.text;
  assert(directory.includes('/pvp2/256/256/1.ttf'));
  assert(!directory.includes('/pvp2/256/256/2.ttf'),'Only header probes need aliases');
  assert(source.includes('const WHO_SLOTS = 8, WHO_NIBBLES = 512'),
    'The bridge source must reserve all manual-upload marker slots');
  send(2,{...profile,name:'Other'}); assert.equal(read(1,2).status,200,'In-flight snapshots are immutable');
  send(1,{...profile,name:'Wrong'}); assert.equal(digits(Buffer.from(read(1,1).response)),header);
  const manifest=join(temp,'samples.json');writeFileSync(manifest,JSON.stringify(samples));
  console.log(execFileSync('python',['validation/run_pvp_live_tests.py',manifest,...(process.argv[2]?[process.argv[2]]:[])],{encoding:'utf8'}).trim());
  for(let channel=10;channel<=200;channel++) {
    send(channel);
    for(let pos=1;pos<=16;pos++)assert.equal(read(channel,pos).status,200);
  }
  assert(ctx.pvpCacheStats().states<=4 && ctx.pvpCacheStats().fonts<=32,
    'Long sessions must retain at most 4 response snapshots and 8 TTFs per snapshot');
  console.log('PvPMeter font load: 1,000 repeated native lookups/opens/XHR without rebuilding; 191 replies with bounded caches passed');
  console.log(`PvPMeter live: full UTF-8 top, ${chunks+1} font reads, checksums, XHR/fetch/block/native FS and blocked-worker shared memory passed`);
} finally {rmSync(temp,{recursive:true,force:true})}
