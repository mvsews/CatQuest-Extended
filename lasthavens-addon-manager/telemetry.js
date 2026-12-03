// Anonymous usage statistics for the voice server (POST /api/v1/telemetry).
// Sent: a random install ID made here, extension and addon versions, voice
// language, browser language and counters of what the game did with voice
// files. The server stores nothing derived from the IP. The player can turn
// it off in the manager. With it on, the character playing and the quests
// ordered are sent too (below), unless the player turns that part off.
import { UPDATE_ORIGIN } from "./updates.js";
import { readLibrary } from "./repository.js";

const SEND_EVERY_MS = 55 * 60 * 1000;
const CLIENT_VERSION = "3.3.5a";
let chain = Promise.resolve();
const serial = (fn) => (chain = chain.then(fn).catch(() => {}));

// A game read can happen every few hundred milliseconds. Writing one
// chrome.storage.local record for every read creates an unbounded promise
// queue and makes the game tab stutter even when the addon itself is disabled.
// Accumulate counters in memory and flush them as one small write instead.
let pendingCounters = Object.create(null);
let pendingLocale = "";
let counterTimer = null;
function flushCounters() {
  const counters = pendingCounters;
  const locale = pendingLocale;
  pendingCounters = Object.create(null);
  pendingLocale = "";
  if (!Object.keys(counters).length && !locale) return;
  serial(async () => {
    const { telemetry = {}, telemetryOff = false } = await chrome.storage.local.get(["telemetry", "telemetryOff"]);
    if (telemetryOff) return;
    const merged = { ...(telemetry.counters || {}) };
    for (const [key, value] of Object.entries(counters))
      merged[key] = Math.min((merged[key] || 0) + value, 100000);
    await chrome.storage.local.set({
      telemetry: { ...telemetry, counters: merged, locale: locale || telemetry.locale || "" },
    });
  });
}
function scheduleCounterFlush() {
  if (counterTimer) return;
  counterTimer = setTimeout(() => {
    counterTimer = null;
    flushCounters();
  }, 2000);
}

async function load() {
  const { telemetry = {}, telemetryOff = false } = await chrome.storage.local.get(["telemetry", "telemetryOff"]);
  return { telemetry, off: telemetryOff };
}

// Probe events from the game page (background.js appendProbe).
function counterFor(event) {
  switch (event?.type) {
    case "install": return "sessions"; // the game page loaded the addons
    case "read": return "reads"; // the game read a voice file
    case "demand": return "demand"; // a track was ordered from the server
    case "size-mismatch":
    case "read-unmatched":
    case "lua-error":
    case "runtime-error":
    case "bridge-error": return "errors";
    case "fetch-done": return event.ok ? "fetch_ok" : "fetch_fail";
    case "direct":
      if (event.status === 200) return "fetch_ok";
      return event.status === 0 || event.status >= 500 ? "fetch_fail" : null;
    default: return null;
  }
}

export function countProbe(event) {
  const field = counterFor(event);
  const locale = (event?.type === "install" || event?.type === "voice-locale") && event.locale;
  if (!field && !locale) return;
  if (field) pendingCounters[field] = (pendingCounters[field] || 0) + 1;
  if (locale) pendingLocale = locale;
  scheduleCounterFlush();
}

export function sendTelemetry({ force = false } = {}) {
  // Commit any counters collected since the last timer tick before taking a
  // telemetry snapshot. This is one batched write, never one write per read.
  flushCounters();
  return serial(async () => {
    const { telemetry, off } = await load();
    if (off) return;
    if (!force && Date.now() - (telemetry.sentAt || 0) < SEND_EVERY_MS) return;
    const id = telemetry.id || crypto.randomUUID();
    const library = await readLibrary();
    const addon = library.addons.find((a) => a.folder === "CatQuest");
    const { voiceLocale, voiceLocaleAuto } = await chrome.storage.local.get(["voiceLocale", "voiceLocaleAuto"]);
    const counters = telemetry.counters || {};
    const body = {
      id,
      ext: chrome.runtime.getManifest().version,
      addon: addon?.version || "",
      addonEnabled: Boolean(addon?.enabled),
      locale: (voiceLocale !== "auto" && voiceLocale) || telemetry.locale || voiceLocaleAuto || "",
      ui: chrome.i18n.getUILanguage().slice(0, 8),
      counters,
    };
    let ok = false;
    try {
      const response = await fetch(`${UPDATE_ORIGIN}/api/v1/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ok = response.ok;
    } catch {
      // Offline: the counters wait for the next report.
    }
    await chrome.storage.local.set({
      telemetry: {
        ...telemetry,
        id,
        sentAt: ok ? Date.now() : telemetry.sentAt || 0,
        counters: ok ? {} : counters,
      },
    });
  });
}

export async function setTelemetryOff(off) {
  await serial(async () => {
    const { telemetry } = await load();
    // Turning it off also drops what was counted and not sent, the token
    // and the errors waiting for a report.
    await chrome.storage.local.set({
      telemetryOff: off,
      telemetry: off ? { id: telemetry.id } : telemetry,
      ...(off ? { errorLog: [] } : {}),
    });
  });
}

// Players (backend/accounts.py): this install's token, the character playing
// and the quests it ordered, for the server's list of who uses the voice-over.
// Only while statistics are on (one switch in the manager; identityOff is
// left from 0.6.13). The token is made by the server on registration; only
// this copy of the extension knows it.
const ORDER_REPEAT_MS = 30 * 60 * 1000;

async function resolveIdentity() {
  const { telemetry = {}, telemetryOff = false, identityOff = false } =
    await chrome.storage.local.get(["telemetry", "telemetryOff", "identityOff"]);
  if (telemetryOff || identityOff) return null;
  if (telemetry.id && telemetry.token) {
    const who = { id: telemetry.id, token: telemetry.token };
    if (!telemetry.accountId) {
      try {
        const response = await fetch(`${UPDATE_ORIGIN}/api/v1/account`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...who, mode: "status" }),
        });
        const answer = response.ok ? await response.json().catch(() => null) : null;
        if (answer?.account_id) {
          await chrome.storage.local.set({ telemetry: { ...telemetry, accountId: answer.account_id } });
          return { ...who, accountId: answer.account_id };
        }
      } catch {
        // The normal signed request will retry when the server is available.
      }
    }
    return { ...who, accountId: telemetry.accountId || "" };
  }
  // An ID registers once: if this one is taken (its token was lost), start a new one.
  for (const id of [telemetry.id || crypto.randomUUID(), crypto.randomUUID()]) {
    let response;
    try {
      response = await fetch(`${UPDATE_ORIGIN}/api/v1/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
    } catch {
      return null; // offline: next time
    }
    if (response.status === 409) continue;
    const answer = response.ok ? await response.json().catch(() => null) : null;
    if (!answer?.token) return null;
    await chrome.storage.local.set({ telemetry: {
      ...telemetry, id, token: answer.token,
      accountId: String(answer.account_id || ""),
      recoveryCode: String(answer.recovery_code || ""),
    } });
    return {
      id, token: answer.token, accountId: String(answer.account_id || ""),
      recoveryCode: String(answer.recovery_code || ""),
    };
  }
  return null;
}

// Settings and heard-place restoration can start together when the game page
// opens. Share one registration promise so one extension install cannot create
// two server identities during that first load.
let identityInFlight = null;
async function identity() {
  if (!identityInFlight) identityInFlight = resolveIdentity();
  const current = identityInFlight;
  try {
    return await current;
  } finally {
    if (identityInFlight === current) identityInFlight = null;
  }
}

async function postSigned(path, body) {
  const who = await identity();
  if (!who) return false;
  try {
    const response = await fetch(`${UPDATE_ORIGIN}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, id: who.id, token: who.token }),
    });
    if (response.status === 403) {
      // The server does not know this token any more: register again next time.
      const { telemetry = {} } = await chrome.storage.local.get("telemetry");
      await chrome.storage.local.set({ telemetry: { ...telemetry, token: "" } });
    }
    return response.ok;
  } catch {
    return false;
  }
}

const SETTING_BOOLS = new Set([
  "enabled", "auto", "showSubtitle", "books", "turnin", "queue", "readAfterAccept",
  "stopOnClose", "readButton", "bookPages", "head", "headLocked", "keepInBackground",
  "compact", "minimap", "minimapLocked", "storyQuestTitles", "places", "remoteEnabled", "requestPanel", "questRatings",
]);
const SETTING_NUMBERS = {
  trackGap: [0, 10], duck: [0, 100], scale: [0.5, 2], minimapAngle: [0, 360],
  remoteDuration: [3, 600], pendingTimeout: [10, 1800],
};
const SETTING_TEXT = {
  volumeChannel: new Set(["Auto", "Master", "SFX", "Music", "Ambience", "Dialog", "Browser"]),
  language: new Set(["auto", "ruRU", "enUS", "zhCN", "zhTW", "deDE", "frFR", "esES", "esMX", "ptBR", "koKR", "itIT"]),
  uiLanguage: new Set(["auto", "ruRU", "enUS"]),
  pack: new Set(["auto", "original"]),
};

export function cleanAddonSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const key of SETTING_BOOLS)
    if (typeof value[key] === "boolean") out[key] = value[key];
  for (const [key, [min, max]] of Object.entries(SETTING_NUMBERS)) {
    const number = Number(value[key]);
    if (Number.isFinite(number) && number >= min && number <= max) out[key] = Math.round(number * 1000) / 1000;
  }
  for (const [key, allowed] of Object.entries(SETTING_TEXT))
    if (allowed.has(value[key])) out[key] = value[key];
  const position = value.headPosition;
  if (position && typeof position === "object" && !Array.isArray(position)) {
    const x = Number(position.x), y = Number(position.y);
    if (typeof position.point === "string" && position.point.length <= 32 &&
        typeof position.relativePoint === "string" && position.relativePoint.length <= 32 &&
        Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 10000 && Math.abs(y) <= 10000) {
      out.headPosition = {
        point: position.point, relativePoint: position.relativePoint,
        x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100,
      };
    }
  }
  return out;
}

async function postSignedJson(path, body) {
  const who = await identity();
  if (!who) return null;
  try {
    const response = await fetch(`${UPDATE_ORIGIN}${path}`, {
      method: "POST",
      ...(["/api/v1/pvp", "/api/v1/pvp-file"].includes(path) ? { signal: globalThis.AbortSignal?.timeout?.(15000) } : {}),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, id: who.id, token: who.token }),
    });
    if (response.status === 403) {
      const { telemetry = {} } = await chrome.storage.local.get("telemetry");
      await chrome.storage.local.set({ telemetry: { ...telemetry, token: "" } });
      return null;
    }
    return response.ok ? await response.json().catch(() => null) : null;
  } catch {
    return null;
  }
}

export async function getAddonSettings() {
  await addonSettingsSaveChain;
  const { addonSettings = {}, addonSettingsDirty = false } =
    await chrome.storage.local.get(["addonSettings", "addonSettingsDirty"]);
  const local = cleanAddonSettings(addonSettings);
  if (addonSettingsDirty && Object.keys(local).length) {
    const saved = await postSignedJson("/api/v1/settings", { mode: "put", scope: "account", settings: local });
    if (saved) await chrome.storage.local.set({ addonSettingsDirty: false });
    return local;
  }
  const answer = await postSignedJson("/api/v1/settings", { mode: "get", scope: "account" });
  const remote = cleanAddonSettings(answer?.settings);
  if (Object.keys(remote).length) {
    // Older servers omit Music from the account reply. Keep the local choice
    // across page reloads until the server accepts it too.
    const settings = { ...remote };
    if (!settings.volumeChannel && local.volumeChannel === "Music") settings.volumeChannel = "Music";
    await chrome.storage.local.set({ addonSettings: settings, addonSettingsDirty: false });
    return settings;
  }
  if (Object.keys(local).length && answer?.updated_at === 0)
    await postSignedJson("/api/v1/settings", { mode: "put", scope: "account", settings: local });
  return local;
}

let addonSettingsSaveChain = Promise.resolve(false);

export function saveAddonSettings(value, { fromSnapshot = false } = {}) {
  const incoming = cleanAddonSettings(value);
  if (!Object.keys(incoming).length) return Promise.resolve(false);
  addonSettingsSaveChain = addonSettingsSaveChain.then(async () => {
    const { addonSettings = {} } = await chrome.storage.local.get("addonSettings");
    // The browser can return an older SavedVariables snapshot after F5. Its
    // window fields must not replace values already received via markers.
    const current = cleanAddonSettings(addonSettings);
    if (fromSnapshot && !Object.keys(current).length) {
      // The initial settings fetch may have timed out while the game read its
      // SavedVariables. Recover the account's window values before importing.
      const answer = await postSignedJson("/api/v1/settings", { mode: "get", scope: "account" });
      const remote = cleanAddonSettings(answer?.settings);
      for (const key of ["scale", "duck", "headPosition", "volumeChannel", "questRatings", "places"])
        if (Object.prototype.hasOwnProperty.call(remote, key)) current[key] = remote[key];
    }
    const updates = { ...incoming };
    if (fromSnapshot)
      for (const key of ["scale", "duck", "headPosition", "volumeChannel", "questRatings", "places"])
        if (Object.prototype.hasOwnProperty.call(current, key)) delete updates[key];
    const settings = cleanAddonSettings({ ...current, ...updates });
    await chrome.storage.local.set({ addonSettings: settings, addonSettingsDirty: true });
    const saved = await postSignedJson("/api/v1/settings", { mode: "put", scope: "account", settings });
    if (saved) await chrome.storage.local.set({ addonSettingsDirty: false });
    return Boolean(saved);
  }).catch(() => false);
  return addonSettingsSaveChain;
}

export async function getAccountStatus() {
  const answer = await postSignedJson("/api/v1/account", { mode: "status" });
  if (answer?.account_id) {
    const { telemetry = {} } = await chrome.storage.local.get("telemetry");
    if (telemetry.accountId !== answer.account_id)
      await chrome.storage.local.set({ telemetry: { ...telemetry, accountId: answer.account_id } });
  }
  return answer?.ok ? answer : null;
}

export async function rotateRecoveryCode() {
  const answer = await postSignedJson("/api/v1/account", { mode: "rotate-recovery" });
  if (!answer?.recovery_code) return null;
  const { telemetry = {} } = await chrome.storage.local.get("telemetry");
  await chrome.storage.local.set({ telemetry: {
    ...telemetry, accountId: answer.account_id || telemetry.accountId,
    recoveryCode: answer.recovery_code,
  } });
  return answer;
}

export async function linkAccount(recoveryCode) {
  const code = String(recoveryCode || "").toUpperCase().replace(/-/g, "");
  if (!/^[A-Z2-9]{16}$/.test(code)) return null;
  const answer = await postSignedJson("/api/v1/account", { mode: "link", recovery_code: code });
  if (!answer?.account_id) return null;
  const { telemetry = {} } = await chrome.storage.local.get("telemetry");
  await chrome.storage.local.set({ telemetry: {
    ...telemetry, accountId: answer.account_id, recoveryCode: code,
  } });
  return answer;
}

const PLACE_HEARD_MAX = 5000;
const cleanHeard = (value) => [...new Set(
  (Array.isArray(value) ? value : []).filter((hash) => /^[0-9a-f]{8}$/.test(String(hash))).map(String),
)].slice(-PLACE_HEARD_MAX);

async function placeMemory() {
  // Place lore is a character journey, not an install-wide preference. Keep
  // the account scope available in the manager, but make a fresh install
  // character-scoped so relogging a different character does not replay all
  // zones already heard by another one.
  const { placesScope = "character" } = await chrome.storage.local.get("placesScope");
  const { character = null } = await chrome.storage.session.get("character");
  if (placesScope === "character" && character?.realm && GUID_RE.test(String(character.guid || ""))) {
    return {
      scope: "character", realm: character.realm, guid: character.guid,
      key: `character:${character.realm}\u001f${character.guid}`,
    };
  }
  if (placesScope === "character") {
    // Do not fall back to the account list while the addon is still sending
    // the character marker. That fallback was the source of replayed login
    // zones after a relog; the real character list is pushed a moment later.
    return { scope: "character", realm: "", guid: "", key: "character:pending" };
  }
  return { scope: "account", key: "account" };
}

export async function getHeardPlaces() {
  const memory = await placeMemory();
  const { placesHeard = [], placesHeardScopeKey = "" } = await chrome.storage.local.get([
    "placesHeard", "placesHeardScopeKey",
  ]);
  const local = placesHeardScopeKey === memory.key ? cleanHeard(placesHeard) : [];
  const answer = await postSignedJson("/api/v1/place-heard", {
    mode: "get", ...memory, client: CLIENT_VERSION,
  });
  const remote = cleanHeard(answer?.heard);
  const merged = cleanHeard([...local, ...remote]);
  if (merged.length !== local.length || merged.some((hash, index) => hash !== local[index]) || placesHeardScopeKey !== memory.key)
    await chrome.storage.local.set({ placesHeard: merged, placesHeardScopeKey: memory.key });
  return merged;
}

export async function markHeardPlace(hash, areaId = 0) {
  hash = String(hash || "").toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(hash)) return false;
  const memory = await placeMemory();
  return Boolean(await postSignedJson("/api/v1/place-heard", {
    mode: "mark", ...memory, client: CLIENT_VERSION, hash,
    area_id: Number.isInteger(areaId) && areaId >= 0 && areaId <= 9999999 ? areaId : 0,
  }));
}

export async function resetHeardPlaces() {
  const memory = await placeMemory();
  await chrome.storage.local.set({ placesHeard: [] });
  return Boolean(await postSignedJson("/api/v1/place-heard", {
    mode: "reset", ...memory, client: CLIENT_VERSION,
  }));
}

const GUID_RE = /^0x[0-9A-F]{16}$/;
function cleanPvpCharacter(value) {
  if (!value || typeof value !== "object") return null;
  const realm = String(value.realm || "").slice(0, 48);
  const name = String(value.name || "").slice(0, 24);
  const rawGuid = String(value.guid || "");
  const guid = /^0x[0-9a-f]{16}$/i.test(rawGuid) ? "0x" + rawGuid.slice(2).toUpperCase() : "";
  return realm && name && GUID_RE.test(guid) ? { realm, name, guid } : null;
}
export function reportCharacter({ realm, name, guid } = {}, tabId) {
  realm = String(realm || "").slice(0, 48);
  name = String(name || "").slice(0, 24);
  guid = String(guid || "");
  if (!realm || !name || !GUID_RE.test(guid)) return;
  return serial(async () => {
    const { charactersByTab = {} } = await chrome.storage.session.get("charactersByTab");
    if (Number.isInteger(tabId)) charactersByTab[tabId] = { realm, name, guid };
    await chrome.storage.session.set({ character: { realm, name, guid }, charactersByTab });
    await postSigned("/api/v1/character", { realm, name, guid });

    // The initial page payload may have been built before the addon emitted
    // its character marker. Re-read the now character-scoped server memory and
    // push it into the live game tab; this avoids replaying the login zone.
    const { placesScope = "character" } = await chrome.storage.local.get("placesScope");
    if (placesScope === "character" && Number.isInteger(tabId)) {
      const heard = await getHeardPlaces();
      await chrome.tabs.sendMessage(tabId, { kind: "places-heard-update", heard }).catch(() => {});
    }
  });
}

// Optional PvPMeter data. The addon remains useful without the server: this
// path is only used when the CatQuest bridge and telemetry consent are on.
const PVP_NUMBER_LIMITS = {
  gear_score: [0, 10000], max_health: [0, 2000000000], lifetime_kills: [0, 2000000000],
  weekly_honor: [0, 2000000000], session_honor: [0, 2000000000],
  arena_wins: [0, 2000000], arena_losses: [0, 2000000],
  level: [1, 255],
};

function cleanPvpStats(value) {
  const input = value && typeof value === "object" ? value : {};
  const out = {};
  for (const [key, [low, high]] of Object.entries(PVP_NUMBER_LIMITS)) {
    if (input[key] === undefined || input[key] === null) continue;
    const number = Number(input[key]);
    if (Number.isInteger(number) && number >= low && number <= high) out[key] = number;
  }
  return out;
}

function cleanPvpObservations(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const gear_score = Number(row.gear_score ?? row.gs);
    const max_health = Number(row.max_health ?? row.hp);
    if (!Number.isInteger(gear_score) || gear_score <= 0 || gear_score > 10000 ||
        !Number.isInteger(max_health) || max_health <= 0 || max_health > 2000000000) return [];
    const confidence = Number(row.confidence ?? 1);
    const cleanText = (input, limit) => typeof input === "string"
      ? input.replace(/[\u0000-\u001f,;]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)
      : "";
    return [{
      class: typeof row.class === "string" ? row.class.slice(0, 24) : "",
      name: cleanText(row.name, 24), guild: cleanText(row.guild, 48),
      gear_score, max_health,
      ...(Number.isInteger(Number(row.level)) && Number(row.level) >= 1 && Number(row.level) <= 255 ? {level:Number(row.level)} : {}),
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 1,
    }];
  });
}

function mergePvpObservations(current, pending) {
  const rows = [];
  const seen = new Set();
  for (const row of [...(Array.isArray(current) ? current : []), ...(Array.isArray(pending) ? pending : [])]) {
    // Current rows come first. Keep one latest named character observation
    // instead of sending an older queued GS/level after the current one.
    const key = row.name ? `name:${row.name.toLowerCase()}`
      : `anonymous:${row.class || ""}|${row.gear_score}|${row.max_health}|${row.level || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
    if (rows.length >= 100) break;
  }
  return cleanPvpObservations(rows);
}

const PVP_WIRE_MAX = 180000;
function cleanPvpWirePacket(value) {
  const packet = typeof value === "string" ? value : "";
  if (packet.length < 40 || packet.length > PVP_WIRE_MAX || !packet.startsWith("pvp2\t")) return "";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(packet)) return "";
  const id = packet.split("\t", 3)[1] || "";
  return /^\d{1,10}:\d{1,12}$/.test(id) ? packet : "";
}

async function sendPvpWirePacket(packet) {
  const answer = await postSignedJson("/api/v1/pvp-file", { mode: "file", packet });
  if (answer?.ok && answer.profile) await chrome.storage.local.set({ pvpRemote: answer.profile });
  return answer;
}

async function queryPvpWirePacket(packet) {
  const answer = await postSignedJson("/api/v1/pvp-file", { mode: "file", query: true, packet });
  if (answer?.ok && answer.profile) await chrome.storage.local.set({ pvpRemote: answer.profile });
  return answer;
}

export function reportPvp({ server = "catquest", stats = {}, observations = [], compare, manual = false, channel = 0, alias = 0, character: sourceCharacter, fileSnapshotId = "" } = {}, tabId) {
  const responseChannel = Number.isInteger(Number(channel)) && Number(channel) >= 1 && Number(channel) <= 256
    ? Number(channel) : 0;
  const responseAlias = Number.isInteger(Number(alias)) && Number(alias) >= 1 && Number(alias) <= 16
    ? Number(alias) : 1;
  return serial(async () => {
    const { telemetryOff = false, pvpStatsOff = false } = await chrome.storage.local.get([
      "telemetryOff", "pvpStatsOff",
    ]);
    if (telemetryOff || pvpStatsOff) {
      await chrome.storage.session.set({ pvpActors: {} });
      await chrome.storage.local.set({ pvpActors: {} });
      return { ok: false };
    }
    const session = await chrome.storage.session.get(["character", "charactersByTab", "pvpActors"]);
    // A game-page reload can receive a new tab mapping before the first
    // character marker arrives. Reuse the session identity instead of
    // dropping the PvPMeter report in that short window.
    const fileCharacter = cleanPvpCharacter(sourceCharacter);
    const character = fileCharacter || (Number.isInteger(tabId) ? session.charactersByTab?.[tabId] : null) || session.character;
    if (!character?.realm || !character?.name || !character?.guid) return { ok: false };
    if (fileCharacter) {
      const charactersByTab = session.charactersByTab || {};
      if (Number.isInteger(tabId)) charactersByTab[tabId] = fileCharacter;
      await chrome.storage.session.set({ character: fileCharacter, charactersByTab });
    }
    const actorKey = JSON.stringify([server, character.realm, character.guid]);
    const durable = await chrome.storage.local.get("pvpActors");
    const actors = durable.pvpActors || session.pvpActors || {};
    if (!actors[actorKey] && Object.keys(actors).length >= 32) delete actors[Object.keys(actors)[0]];
    const state = actors[actorKey] || { sentAt: 0, pending: [], remote: null };
    const pvpSentAt = state.sentAt || 0, pvpPendingObservations = state.pending || [];
    const cleanObservations = mergePvpObservations(observations, pvpPendingObservations);
    const cleanStats = cleanPvpStats(stats);
    const comparison = compare && typeof compare.name === "string" && typeof compare.realm === "string" &&
      /^[^\x00-\x1f]{1,24}$/.test(compare.name) && /^[^\x00-\x1f]{1,48}$/.test(compare.realm) &&
      Number.isInteger(compare.gear_score) && compare.gear_score > 0 && compare.gear_score <= 10000
      ? {name:compare.name,realm:compare.realm,gear_score:compare.gear_score,
        ...(Number.isInteger(compare.level) && compare.level > 0 && compare.level <= 255 ? {level:compare.level} : {})}
      : undefined;
    const comparisonKey = JSON.stringify([comparison || null, cleanStats.gear_score, cleanStats.level]);
    state.pending = cleanObservations;
    actors[actorKey] = state;
    state.character = character;
    state.server = server;
    state.stats = cleanStats;
    const saveState = async () => {
      await chrome.storage.local.set({ pvpActors: actors });
      await chrome.storage.session.set({ pvpActors: actors });
    };
    await saveState();
    if (fileSnapshotId && state.fileSnapshotId === String(fileSnapshotId)) {
      if (Date.now() - (state.queriedAt || 0) >= 30000) {
        state.queriedAt = Date.now();
        const fresh = await postSignedJson("/api/v1/pvp", { mode: "query", server,
          realm: character.realm, character, stats: cleanStats, compare: comparison });
        if (fresh?.ok && fresh.profile) {
          state.remote = fresh.profile;
          await chrome.storage.local.set({pvpRemote:fresh.profile});
        }
        await saveState();
      }
      return state.remote ? { ok: true, profile: state.remote, channel: responseChannel,
        alias: responseAlias, acknowledged: false, cached: true } : { ok: false };
    }
    if (manual !== true && Date.now() - pvpSentAt < 5 * 60 * 1000) {
      // A manual request can refresh the ranking without writing a new
      // report. Keep the query rate bounded independently of the report rate.
      if (Date.now() - (state.queriedAt || 0) >= 30000 || state.comparisonKey !== comparisonKey) {
        state.queriedAt = Date.now();
        state.comparisonKey = comparisonKey;
        const fresh = await postSignedJson("/api/v1/pvp", { mode: "query", server,
          realm: character.realm, character, stats:cleanStats, compare:comparison });
        if (fresh?.ok && fresh.profile) {
          state.remote = fresh.profile;
          await chrome.storage.local.set({pvpRemote:fresh.profile});
        }
        await saveState();
      }
      return state.remote ? { ok: true, profile: state.remote, channel: responseChannel,
        alias: responseAlias, acknowledged: false, cached: true } : { ok: false };
    }
    const answer = await postSignedJson("/api/v1/pvp", {
      mode: "report",
      server: String(server || "catquest").slice(0, 64),
      realm: character.realm,
      character,
      stats: cleanStats,
      compare: comparison,
      observations: cleanObservations,
    });
    if (answer?.ok) {
      state.sentAt = Date.now();
      state.queriedAt = Date.now();
      state.pending = [];
      state.remote = answer.profile || null;
      state.comparisonKey = comparisonKey;
      if (fileSnapshotId) state.fileSnapshotId = String(fileSnapshotId);
      await saveState();
      if (answer.profile) await chrome.storage.local.set({ pvpRemote: answer.profile });
      return answer.profile
        ? { ok: true, profile: answer.profile, channel: responseChannel, alias: responseAlias, acknowledged: true }
        : { ok: false };
    }
    return { ok: false };
  });
}

export function reportPvpFile(snapshot, tabId) {
  const packet = cleanPvpWirePacket(snapshot?.payload);
  if (!packet) return Promise.resolve({ ok: false });
  const id = packet.split("\t", 3)[1];
  return serial(async () => {
    const { telemetryOff = false, pvpStatsOff = false, pvpWireOutbox = [] } =
      await chrome.storage.local.get(["telemetryOff", "pvpStatsOff", "pvpWireOutbox"]);
    if (telemetryOff || pvpStatsOff) return { ok: false };
    const queue = Array.isArray(pvpWireOutbox) ? pvpWireOutbox.filter(item => item?.id && item.packet) : [];
    const existing = queue.findIndex(item => item.id === id);
    if (existing >= 0) queue[existing] = { id, packet, queuedAt: queue[existing].queuedAt || Date.now() };
    else queue.push({ id, packet, queuedAt: Date.now() });
    while (queue.length > 8) queue.shift();
    await chrome.storage.local.set({ pvpWireOutbox: queue });
    const answer = await sendPvpWirePacket(packet).catch(() => null);
    if (answer?.ok) {
      await chrome.storage.local.set({ pvpWireOutbox: queue.filter(item => item.id !== id), pvpWireLastPacket: packet });
      return { ok: true, profile: answer.profile || null, acknowledged: true };
    }
    return { ok: false };
  });
}

export async function refreshPvpSnapshot() {
  const stored = await chrome.storage.local.get(['pvpActors','pvpRemote','pvpWireLastPacket','telemetryOff','pvpStatsOff']);
  if (stored.telemetryOff || stored.pvpStatsOff) return null;
  if (cleanPvpWirePacket(stored.pvpWireLastPacket)) {
    const fresh = await queryPvpWirePacket(stored.pvpWireLastPacket).catch(() => null);
    if (fresh?.ok && fresh.profile) return fresh.profile;
  }
  const old = stored.pvpRemote;
  const actor = Object.values(stored.pvpActors || {}).find(a => a.character?.name === old?.name && a.character?.realm === old?.realm);
  if (!actor?.character) return old || null;
  const reply = await postSignedJson('/api/v1/pvp', {mode:'query', server:actor.server,
    realm:actor.character.realm,character:actor.character,stats:actor.stats || {}});
  if (reply?.ok && reply.profile) {
    await chrome.storage.local.set({pvpRemote:reply.profile});
    return reply.profile;
  }
  return old || null;
}

// Called by the existing five-minute alarm and after browser startup.
// Read identity from the durable actor, never from whichever tab is active.
export async function flushPvpReports() {
  const { pvpActors = {}, pvpWireOutbox = [], telemetryOff = false, pvpStatsOff = false } =
    await chrome.storage.local.get(["pvpActors", "pvpWireOutbox", "telemetryOff", "pvpStatsOff"]);
  if (telemetryOff || pvpStatsOff) return;
  const queue = Array.isArray(pvpWireOutbox) ? pvpWireOutbox.slice() : [];
  for (const item of queue) {
    if (!item?.packet || !cleanPvpWirePacket(item.packet)) continue;
    const answer = await sendPvpWirePacket(item.packet).catch(() => null);
    if (answer?.ok) {
      const index = queue.findIndex(candidate => candidate.id === item.id);
      if (index >= 0) queue.splice(index, 1);
      await chrome.storage.local.set({ pvpWireOutbox: queue, pvpWireLastPacket: item.packet });
    }
  }
  for (const state of Object.values(pvpActors)) {
    if (!state?.pending?.length || !state.character) continue;
    await reportPvp({server: state.server, character: state.character,
      stats: state.stats, observations: []});
  }
}

export function reportOrder({ quest, kind, locale } = {}) {
  if (!Number.isInteger(quest) || !["DETAIL", "PROGRESS", "COMPLETE"].includes(kind) || !/^[a-z]{2}[A-Z]{2}$/.test(locale))
    return;
  serial(async () => {
    // The game asks again every few seconds while a track is voiced: one order.
    const key = `${quest}|${kind}|${locale}`;
    const { ordersSent = {}, character = null } = await chrome.storage.session.get(["ordersSent", "character"]);
    const now = Date.now();
    if (now - (ordersSent[key] || 0) < ORDER_REPEAT_MS) return;
    for (const k of Object.keys(ordersSent)) if (now - ordersSent[k] > ORDER_REPEAT_MS) delete ordersSent[k];
    await chrome.storage.session.set({ ordersSent: { ...ordersSent, [key]: now } });
    await postSigned("/api/v1/order", {
      quest, type: kind, locale, client: "3.3.5a",
      realm: character?.realm || "", guid: character?.guid || "",
    });
  });
}

// Quest lifecycle is sent independently of voice orders so the server can
// distinguish accepted, completed, abandoned and auto-removed quests.
export function reportQuestLifecycle({ quest, status, locale, event_id } = {}) {
  const statuses = new Set(["accepted", "completed", "abandoned", "removed"]);
  if (!Number.isInteger(quest) || quest <= 0 || quest >= 1e7 ||
      !statuses.has(status) || !/^[a-z]{2}[A-Z]{2}$/.test(locale) ||
      !/^[0-9a-f]{16}$/.test(String(event_id || ""))) return;
  serial(async () => {
    const key = `${event_id}|${quest}|${status}`;
    const { lifecycleSent = {}, character = null } = await chrome.storage.session.get([
      "lifecycleSent", "character",
    ]);
    const now = Date.now();
    if (lifecycleSent[key]) return;
    lifecycleSent[key] = now;
    for (const k of Object.keys(lifecycleSent)) if (now - lifecycleSent[k] > 24 * 3600 * 1000) delete lifecycleSent[k];
    await chrome.storage.session.set({ lifecycleSent });
    await postSigned("/api/v1/quest-lifecycle", {
      quest, status, locale, event_id, client: "3.3.5a",
      realm: character?.realm || "", guid: character?.guid || "",
    });
  });
}

// A place is reported once per install and place/hash every 30 minutes. The
// empty hash is meaningful: it says the player requested lore we do not have.
const PLACE_REPEAT_MS = 30 * 60 * 1000;
export function reportPlaceRequest({ zone, subzone, hash, areaId } = {}) {
  zone = String(zone || "").replace(/\s+/g, " ").trim().slice(0, 80);
  subzone = String(subzone || "").replace(/\s+/g, " ").trim().slice(0, 80);
  hash = String(hash || "").toLowerCase();
  areaId = Number.isInteger(areaId) && areaId >= 0 && areaId <= 9999999 ? areaId : 0;
  if (!zone || !subzone || (hash && !/^[0-9a-f]{8}$/.test(hash))) return;
  serial(async () => {
    const key = `${zone}\t${subzone}\t${hash}\t${areaId}`;
    const { placeRequestsSent = {} } = await chrome.storage.session.get("placeRequestsSent");
    const now = Date.now();
    if (now - (placeRequestsSent[key] || 0) < PLACE_REPEAT_MS) return;
    for (const k of Object.keys(placeRequestsSent))
      if (now - placeRequestsSent[k] > PLACE_REPEAT_MS) delete placeRequestsSent[k];
    const { character = null } = await chrome.storage.session.get("character");
    const ok = await postSigned("/api/v1/place", {
      zone, subzone, hash, area_id: areaId, locale: "ruRU", client: "3.3.5a",
      realm: character?.realm || "", guid: character?.guid || "",
    });
    if (ok) {
      placeRequestsSent[key] = now;
      await chrome.storage.session.set({ placeRequestsSent });
    }
  });
}

export async function setIdentityOff(off) {
  await chrome.storage.local.set({ identityOff: off });
}

// "Something is wrong with this voice-over" from the game (the bug button).
// The player sent it on purpose, so it goes out even with statistics off,
// but then without the install and the character.
const FEEDBACK_TARGETS = ["quest", "turnin", "book", "npc"];
export function reportFeedback({ target, id, reason, locale, note } = {}) {
  if (!FEEDBACK_TARGETS.includes(target) || !Number.isInteger(reason) || reason < 1 || reason > 20) return;
  if (target === "book" ? !/^[0-9a-f]{8}$/.test(String(id)) : !(Number.isInteger(id) && id > 0 && id < 1e7)) return;
  // "id" of a signed request is the install: the quest or book goes in "quest".
  const body = {
    target, quest: id, reason,
    locale: /^[a-z]{2}[A-Z]{2}$/.test(locale) ? locale : "",
    note: String(note || "").slice(0, 200),
    ext: chrome.runtime.getManifest().version,
  };
  serial(async () => {
    const { telemetryOff = false } = await chrome.storage.local.get("telemetryOff");
    const { character = null } = await chrome.storage.session.get("character");
    if (!telemetryOff && (await postSigned("/api/v1/feedback", {
      ...body, realm: character?.realm || "", guid: character?.guid || "",
    }))) return;
    try {
      await fetch(`${UPDATE_ORIGIN}/api/v1/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      // Offline: lost; the player can send it again.
    }
  });
}
