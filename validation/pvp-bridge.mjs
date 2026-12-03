import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const source = readFileSync(new URL("../lasthavens-addon-manager/bridge.js", import.meta.url), "utf8");
const start = source.indexOf("  const decodeMessage =");
const end = source.indexOf("  const onCharacter =", start);
assert(start > 0 && end > start);

const context = vm.createContext({ TextDecoder });
vm.runInContext(`
  const WHO_NIBBLES = 512;
  const VOICE_LOCALES = ["ruRU"];
  const whoNibbles = new Map();
  const utf8 = bytes => new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  ${source.slice(start, end)}
  globalThis.read = bytes => {
    whoNibbles.set(1, bytes.flatMap(b => [b >> 4, b & 15]));
    return decodeMessage(1);
  };
`, context);

const payload = [...new TextEncoder().encode("v1\tcatquest\t5000\t100000\t42\t700\t12")];
const frame = [11, payload.length, ...payload];
frame.push(frame.reduce((sum, value) => sum + value, 0) % 256);
const result = context.read(frame);
assert.equal(result.kind, "pvp-report");
assert.equal(result.server, "catquest");
assert.deepEqual({ ...result.stats }, {
  gear_score: 5000,
  max_health: 100000,
  lifetime_kills: 42,
  weekly_honor: 700,
  session_honor: 12,
});
console.log("PvPMeter bridge: compact kind-11 report decodes correctly");

const livePayload = [...new TextEncoder().encode(
  "v1\tcatquest\t5000\t100000\t42\t700\t12\t3\t2",
)];
const liveFrame = [11, livePayload.length, ...livePayload];
liveFrame.push(liveFrame.reduce((sum, value) => sum + value, 0) % 256);
const liveResult = context.read(liveFrame);
assert.equal(liveResult.channel, 3);
assert.equal(liveResult.alias, 2);
assert.deepEqual(JSON.parse(JSON.stringify(liveResult.observations)), []);
console.log("PvPMeter bridge: live response channel decodes correctly");

const liveObservedPayload = [...new TextEncoder().encode(
  "v1\tcatquest\t5000\t100000\t42\t700\t12\t4\t1\tROGUE,4800,80000,Arthas,Knights",
)];
const liveObservedFrame = [11, liveObservedPayload.length, ...liveObservedPayload];
liveObservedFrame.push(liveObservedFrame.reduce((sum, value) => sum + value, 0) % 256);
const liveObservedResult = context.read(liveObservedFrame);
assert.equal(liveObservedResult.channel, 4);
assert.deepEqual(JSON.parse(JSON.stringify(liveObservedResult.observations)), [
  { name: "Arthas", guild: "Knights", class: "ROGUE", gear_score: 4800, max_health: 80000, confidence: 1 },
]);
console.log("PvPMeter bridge: live response channel keeps observations");
for(const [channel,alias,valid] of [[256,16,true],[257,1,false],[1,17,false]]) {
  const bytes=[...new TextEncoder().encode(`v2\tcatquest\t5000\t100000\t42\t700\t12\t${channel}\t${alias}`)];
  const frame=[11,bytes.length,...bytes];frame.push(frame.reduce((a,b)=>a+b,0)%256);
  const decoded=context.read(frame);
  assert.equal(Boolean(decoded),valid);
  if(valid)assert.equal(decoded.channel,256);
}
console.log("PvPMeter bridge: v2 mailbox bounds validated");
const compareBytes=[...new TextEncoder().encode("v3\tcatquest\t5000\t10000\t42\t700\t12\t3\t1\t80\t6000\t79\tTarget\tRealm\tMAGE,4000,9000,Sample,,78")];
const compareFrame=[11,compareBytes.length,...compareBytes];compareFrame.push(compareFrame.reduce((a,b)=>a+b,0)%256);
const comparison=context.read(compareFrame);
assert.equal(comparison.stats.level,80);
assert.deepEqual(JSON.parse(JSON.stringify(comparison.compare)),{name:"Target",realm:"Realm",gear_score:6000,level:79});
assert.equal(comparison.observations[0].level,78);
console.log("PvPMeter bridge: self level, target comparison and observation levels decode correctly");
for(const manual of [0,1]) {
  const bytes=[...new TextEncoder().encode(`v4\tcatquest\t5000\t10000\t42\t700\t12\t3\t1\t80\t0\t0\t\t\t${manual}\tMAGE,4000,9000,Sample,,78`)];
  const frame=[11,bytes.length,...bytes];frame.push(frame.reduce((a,b)=>a+b,0)%256);
  const decoded=context.read(frame);assert(decoded);assert.equal(decoded.manual,manual===1);
  assert.equal(decoded.observations[0].level,78);
}
console.log("PvPMeter bridge: explicit manual-send flag decodes without changing automatic reports");

const maxPayloadText = [
  "v1",
  "s".repeat(32),
  ...Array(5).fill("1".repeat(10)),
  [
    "A".repeat(24), "5000", "100000",
    "n".repeat(24), "g".repeat(48),
  ].join(",") + ";" + ["B".repeat(20), "5000", "100000"].join(",") + ";C,1,1",
].join("\t");
const maxPayload = [...new TextEncoder().encode(maxPayloadText)];
assert.equal(maxPayload.length, 240);
const maxFrame = [11, maxPayload.length, ...maxPayload];
maxFrame.push(maxFrame.reduce((sum, value) => sum + value, 0) % 256);
const maxResult = context.read(maxFrame);
assert.equal(maxResult && maxResult.kind, "pvp-report");
console.log("PvPMeter bridge: maximum 240-byte kind-11 payload decodes correctly");

const observedPayload = [...new TextEncoder().encode(
  "v1\tcatquest\t5000\t100000\t42\t700\t12\tWARRIOR,5100,110000,Arthas,Knights;MAGE,4900,90000,Jaina,",
)];
const observedFrame = [11, observedPayload.length, ...observedPayload];
observedFrame.push(observedFrame.reduce((sum, value) => sum + value, 0) % 256);
const observedResult = context.read(observedFrame);
assert.deepEqual(JSON.parse(JSON.stringify(observedResult.observations)), [
  { name: "Arthas", guild: "Knights", class: "WARRIOR", gear_score: 5100, max_health: 110000, confidence: 1 },
  { name: "Jaina", guild: "", class: "MAGE", gear_score: 4900, max_health: 90000, confidence: 1 },
]);
console.log("PvPMeter bridge: exact player GS observations with names and guilds decode correctly");

const legacyObservedPayload = [...new TextEncoder().encode(
  "v1\tcatquest\t5000\t100000\t42\t700\t12\tROGUE,4800,80000",
)];
const legacyObservedFrame = [11, legacyObservedPayload.length, ...legacyObservedPayload];
legacyObservedFrame.push(legacyObservedFrame.reduce((sum, value) => sum + value, 0) % 256);
const legacyObservedResult = context.read(legacyObservedFrame);
assert.deepEqual(JSON.parse(JSON.stringify(legacyObservedResult.observations)), [
  { name: "", guild: "", class: "ROGUE", gear_score: 4800, max_health: 80000, confidence: 1 },
]);
console.log("PvPMeter bridge: legacy anonymous observations remain compatible");

const luaStart = source.indexOf("  const luaString =");
const settingsStart = source.indexOf("  const settingsLua =", luaStart);
const pvpStart = source.indexOf("  const pvpLua =", settingsStart);
const bridgeStart = source.indexOf("  const withBridge =", pvpStart);
assert(luaStart > 0 && settingsStart > luaStart && pvpStart > settingsStart && bridgeStart > pvpStart);
vm.runInContext(
  `${source.slice(luaStart, settingsStart)}${source.slice(pvpStart, bridgeStart)}\nglobalThis.renderPvp = pvpLua;`,
  context,
);
assert.equal(
  context.renderPvp({}, { available: "0.1.1" }),
  'PvPMeterUpdate = { ["available"] = "0.1.1" }\n',
);
console.log("PvPMeter bridge: server version reaches the addon");

const topLua = context.renderPvp({
  stats: { gear_score: 5000 },
  rank: { gear_score: 2 },
  usage: { realm_players: 3, gear_score_players:20, realm_active_players_30d:2 },
  top: { gear_score: [{ rank: 1, name: "Two", value: 6000 }] },
  realm: "Lasthavens",
}, {});
assert.match(topLua, /\["top"\] = \{ \["gear_score"\] = \{/);
assert.match(topLua, /\["name"\] = "Two"/);
assert.match(topLua, /\["gear_score_players"\] = 20/);
assert.match(topLua, /\["realm_active_players_30d"\] = 2/);
console.log("PvPMeter bridge: realm top reaches the addon");
