import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
import {gzipSync} from 'node:zlib';

const source = readFileSync(new URL("../lasthavens-addon-manager/runtime-core.js", import.meta.url), "utf8");
const instrumented = source.replace(
  "  const probe = (event) => {",
  "  globalThis.parsePvpSavedOutbox = parsePvpSavedOutbox;\n  const probe = (event) => {",
);
const messages = [];
const context = vm.createContext({
  XMLHttpRequest: class { open() {} send() {} }, URL, TextDecoder, TextEncoder, Request, DecompressionStream,
  Uint8Array, DataView, atob, setTimeout: () => 1, clearTimeout() {},
  BroadcastChannel: class { addEventListener() {} postMessage(message) { messages.push(message); } }, Headers, Response,
  fetch() { return Promise.resolve(new Response('native-save', {status:200})); },
  window: { postMessage(message) { messages.push(message); } },
  location: { origin: "https://game.test" },
});
vm.runInContext(instrumented, context);
const overlay = context.LHInstallOverlay({}, "https://game.test/play", "https://api.test", "3.3.5a",
  {}, null, [], null, "", null, { pvpEnabled: true, pvpFileMode: true });

const packet = "pvp2\t7:1796095000\tcatquest\tLasthavens\tWednes\t0x0011223344556677\tHorde\tHuman\tMAGE\t2136\t10673\t205\t24652\t0\t80\tTarget\tLasthavens\t2200\t80\tTarget,Guild,Alliance,Orc,PALADIN,2200,30000,80,100,500,600,Recount,1796095000";
const saved = `PvPMeterDB = {}\nPvPMeterOutbox = "${packet}"\n`;
const snapshot = context.parsePvpSavedOutbox(saved);
assert.equal(snapshot.id, "7:1796095000");
assert.equal(snapshot.payload, packet);
assert(snapshot.payload.includes("Horde\tHuman\tMAGE"));
assert(snapshot.payload.includes("Alliance,Orc,PALADIN"));
assert(!overlay.sharedManifest.text.includes("/pvp-msg/"));
console.log("PvPMeter file transport: SavedVariables parser and no-live manifest passed");
const drain = () => new Promise(r=>setTimeout(r,60));
const url='https://game.test/userdata/WTF/Account/Test/SavedVariables/PvPMeter.lua';
const sends=()=>messages.filter(m=>m.kind==='pvp-file');
let response=await context.fetch(url,{method:'PUT',body:saved});
assert.equal(await response.text(),'native-save');
await drain(); assert.equal(sends().length,1);
await context.fetch(url,{method:'PUT',headers:{'X-Wow-Gzip':'1'},body:gzipSync(saved)});
await drain(); assert.equal(sends().length,2);
assert.equal(sends()[1].snapshot.payload,packet);
await context.fetch(url.replace('PvPMeter.lua','Other.lua'),{method:'PUT',body:saved});
await context.fetch(url.replace('game.test','other.test'),{method:'PUT',body:saved});
await context.fetch(url,{method:'PUT',body:'PvPMeterOutbox = "malformed"'});
await drain(); assert.equal(sends().length,2);
await context.fetch(new Request(url,{method:'PUT',body:saved}));
await drain(); assert.equal(sends().length,3);
console.log('PvPMeter save capture: plain/gzip/Request, native response and strict scope passed');
