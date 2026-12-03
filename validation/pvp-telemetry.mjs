import vm from 'node:vm';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
let now=1e6, fail=false, requests=[], rank=1;
const local={telemetry:{id:'install',token:'secret',accountId:'account'}},session={};
const storage = data => ({async get(keys){
  return Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(key=>[key,structuredClone(data[key])]));
},async set(values){Object.assign(data,structuredClone(values))}});
class Clock extends Date {static now(){return now}}
const ctx=vm.createContext({Date:Clock,crypto:{randomUUID:()=> 'install'},setTimeout:()=>1,clearTimeout(){},
  UPDATE_ORIGIN:'https://api.test',readLibrary:async()=>({addons:[]}),
  chrome:{storage:{local:storage(local),session:storage(session)}},
  fetch:async(url,request)=>{
    const body=JSON.parse(request.body);requests.push({url,body});
    if(fail)throw Error('offline');
    return {ok:true,status:200,json:async()=>({ok:true,profile:{server:body.server || 'catquest',realm:body.realm || 'Realm',
      name:body.character?.name || 'FileActor',rank:{gear_score:rank},stats:body.stats||{},usage:{realm_players:2}}})};
  }});
const source=readFileSync(new URL('../lasthavens-addon-manager/telemetry.js',import.meta.url),'utf8')
  .replace(/^import .*;\r?\n/gm,'').replace(/^export /gm,'');
vm.runInContext(source+'\nglobalThis.test={reportPvp,reportCharacter,reportPvpFile,refreshPvpSnapshot};',ctx);
const character = (name,guid) => ({realm:'Realm',name,guid});
ctx.test.reportCharacter(character('One','0x0000000000000001'),1);
ctx.test.reportCharacter(character('Two','0x0000000000000002'),2);
const message={server:'catquest',channel:1,alias:1,stats:{gear_score:5000},
  observations:[{name:'Sample',guild:'',class:'MAGE',gear_score:4000,max_health:14000}]};
fail=true;assert.equal((await ctx.test.reportPvp(message,1)).ok,false);
assert.equal(Object.values(session.pvpActors)[0].pending.length,1,'offline samples persist');
fail=false;let answer=await ctx.test.reportPvp({...message,observations:[]},1);
assert.equal(answer.profile.name,'One');assert.equal(answer.acknowledged,true);
assert.equal(requests.at(-1).body.observations.length,1,'retry includes unsent observations');
answer=await ctx.test.reportPvp(message,1);assert.equal(answer.acknowledged,false);
answer=await ctx.test.reportPvp({...message,channel:256},2);assert.equal(answer.profile.name,'Two');
assert.equal(answer.acknowledged,true,'the other tab must not inherit the first tab throttle');
answer=await ctx.test.reportPvp({...message,observations:[]},99);
assert.equal(answer.profile.name,'Two','a new tab mapping must fall back to the known session character');
now+=31000;rank=7;answer=await ctx.test.reportPvp(message,1);
assert.equal(answer.profile.rank.gear_score,7);assert.equal(requests.at(-1).body.mode,'query');
assert.equal(answer.acknowledged,false,'a query does not acknowledge queued samples');
const before=requests.length;local.pvpStatsOff=true;await ctx.test.reportPvp(message,1);
assert.equal(requests.length,before);assert.equal(Object.keys(session.pvpActors).length,0);
local.pvpStatsOff=false;
const compared={name:'Target',realm:'Realm',gear_score:6000,level:79};
await ctx.test.reportPvp({...message,stats:{gear_score:5000,level:80},compare:compared},1);
assert.deepEqual(requests.at(-1).body.compare,compared);
assert.equal(requests.at(-1).body.stats.level,80);
await ctx.test.reportPvp({...message,stats:{gear_score:5000,level:80},compare:{...compared,name:'OtherTarget'}},1);
assert.equal(requests.at(-1).body.mode,'query','a new target must not reuse the previous target comparison');
assert.equal(requests.at(-1).body.compare.name,'OtherTarget');
const automaticReports=requests.filter(r=>r.body.mode==='report').length;
await ctx.test.reportPvp({...message,manual:true},1);
await ctx.test.reportPvp({...message,manual:true},1);
assert.equal(requests.filter(r=>r.body.mode==='report').length,automaticReports+2,'manual send must bypass the five-minute report cooldown');
now+=301000;
fail=true;
await ctx.test.reportPvp({...message,manual:true},1);
assert.equal(Object.values(local.pvpActors).find(a=>a.character.name==='One').pending.length,1);
delete session.pvpActors;
fail=false;
await ctx.test.reportPvp({...message,observations:[],manual:true},1);
assert.equal(requests.at(-1).body.observations.length,1,'durable queue survives session actor loss');
assert.equal(Object.values(local.pvpActors).find(a=>a.character.name==='One').pending.length,0);
console.log('PvPMeter telemetry: durable queue recovery, offline retry, server ACK, per-tab identities and throttles passed');
const fileCharacter=character('FileActor','0x00000000000000ab');
now+=301000;
const filePacket='pvp2\t1:12345\tcatquest\tRealm\tFileActor\t0x00000000000000AB\tHorde\tHuman\tMAGE\t2136\t10673\t205\t24652\t0\t80\t\t\t0\t0\tFileSample,,Alliance,Orc,PALADIN,2200,30000,80,100,500,600,Recount,12345';
await ctx.test.reportPvpFile({id:'1:12345',payload:filePacket},999);
assert.equal(requests.at(-1).body.mode,'file');
assert.equal(requests.at(-1).body.packet,filePacket);
console.log('PvPMeter file transport: opaque addon packet is queued and sent unchanged');
rank=12;
const refreshed=await ctx.test.refreshPvpSnapshot();
assert.equal(refreshed.rank.gear_score,12);
assert.equal(requests.at(-1).body.mode,'file');
assert.equal(requests.at(-1).body.query,true);
assert.equal(local.pvpRemote.rank.gear_score,12);
console.log('PvPMeter startup snapshot refresh retrieves current server ranking');
