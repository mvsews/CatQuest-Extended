// Lasthavens for desktop (owner 2026-11-07: "a desktop app version where users can upload their own addons", "Do
// electron"). A window on https://lasthavens.com/play?app=desktop, the same game the browser runs, plus the player's own
// AddOns: any folder in <userData>/AddOns (menu: AddOns > Open AddOns folder) is added to the game's files on this
// computer only. Nothing is uploaded: the server keeps refusing Interface/ in its user data (userdata-paths.mjs).
//
// How: the client reads its file list from /game-manifest.txt ("size<TAB>path" lines) and each file from /game/<path>
// with a Range header, after trying /blocks/<path>/... (a cached block, or an AddOn folder's bundle) and falling back
// on any failure (WebVfs.cpp). The page's requests for the manifest and for local folders' files are redirected to a
// private lh-local: scheme: the manifest gets the local folders' files, /blocks/ for them answers 404 (so nothing stale
// sits in the year-long block cache), and /game/ for them is read from disk. Every other request is plain Chromium,
// untouched. LH_URL points it elsewhere (a local realm).

const { app, BrowserWindow, Menu, net, protocol, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");

const START = process.env.LH_URL || "https://lasthavens.com/play?app=desktop";
const ORIGIN = new URL(START).origin;
const NAME = /^\w[\w.-]{0,63}$/; // the bridge's rule for addon folder names (library.mjs)
const NATIVE_HOST = process.env.CATQUEST_BRIDGE_HOST || "127.0.0.1";
const NATIVE_PORT = Number(process.env.CATQUEST_BRIDGE_PORT || 28741);
const NATIVE_AUDIO_SIZE = 4 * 1024 * 1024;
const NATIVE_LOG_NAME = "CatQuestNative.log";
if (process.env.LH_USERDATA) app.setPath("userData", process.env.LH_USERDATA); // tests: a throwaway profile
// Cloudflare's bot check in front of the site loops forever on Electron's user agent ("... Lasthavens/0.1.0 ...
// Electron/33.2.1 ..."), so the app says it is the Chrome it is built on, like any browser.
app.userAgentFallback = app.userAgentFallback.replace(/ (Lasthavens|Electron)\/\S+/g, "");

function addonsDir() {
    const dir = path.join(app.getPath("userData"), "AddOns");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function nativeLog(event, detail = "") {
    try {
        const file = path.join(app.getPath("userData"), NATIVE_LOG_NAME);
        const line = `${new Date().toISOString()}\t${event}\t${String(detail).slice(0, 240)}\n`;
        if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.writeFileSync(file, "");
        fs.appendFileSync(file, line, "utf8");
    } catch (_) {}
}

// The local AddOn folders: a valid name, not Blizzard's, with <name>/<name>.toc inside. folder -> [{ rel, size, abs }].
function scanAddons() {
    const root = addonsDir(), found = new Map();
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !NAME.test(entry.name) || /^blizzard_/i.test(entry.name)) continue;
        const dir = path.join(root, entry.name);
        const toc = fs.readdirSync(dir).find((f) => f.toLowerCase() === `${entry.name.toLowerCase()}.toc`);
        if (!toc) continue;
        const files = [];
        (function walk(abs, rel) {
            for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
                if (e.name.startsWith(".")) continue;
                const a = path.join(abs, e.name), r = rel ? `${rel}/${e.name}` : e.name;
                if (e.isDirectory()) walk(a, r);
                else if (e.isFile()) files.push({ rel: r, size: fs.statSync(a).size, abs: a });
            }
        })(dir, "");
        found.set(entry.name.toLowerCase(), { name: entry.name, files });
    }
    return found;
}

// "Interface/AddOns/<folder>/<rest>" -> [folder, rest], case kept.
function addonPath(p) {
    const m = /^Interface\/AddOns\/([^/]+)\/(.+)$/.exec(p);
    return m ? [m[1], m[2]] : null;
}

// Local files are served on a private scheme; the page's requests for them are redirected there (see redirect()).
const LOCAL = "lh-local";
protocol.registerSchemesAsPrivileged([
    { scheme: LOCAL, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);
const PASS = "lh-pass=1"; // marks the app's own fetch of the server manifest, which redirect() must let through
const CORS = {
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
    "Cache-Control": "no-store",
};

async function manifest() {
    const res = await net.fetch(`${ORIGIN}/game-manifest.txt?${PASS}`, { cache: "no-store" });
    if (!res.ok) return new Response(null, { status: res.status, headers: CORS });
    const local = scanAddons();
    nativeLog("manifest", Array.from(local.keys()).join(",") || "-");
    // A local folder replaces the server's of the same name (a newer copy of a library addon, say).
    const lines = (await res.text()).split("\n").filter((line) => {
        const p = addonPath(line.split("\t")[1] || "");
        return !(p && local.has(p[0].toLowerCase()));
    });
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    for (const { name, files } of local.values())
        for (const f of files) lines.push(`${f.size}\tInterface/AddOns/${name}/${f.rel}`);
    // Native CatQuest transport uses fixed, manifest-visible slots. Markers
    // remain tiny local reads, while Hybrid supplies the real font/OGG over
    // localhost after decoding the frame.
    if (local.has("catquest335_servervoices")) lines.push(...nativeManifestLines());
    return new Response(lines.join("\n") + "\n", { status: 200, headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8" } });
}

function localFile(rel) {
    const p = addonPath(rel);
    if (!p) return null;
    const addon = scanAddons().get(p[0].toLowerCase());
    if (!addon) return null;
    return addon.files.find((f) => f.rel.toLowerCase() === p[1].toLowerCase()) || false;
}

function serveFile(req, file) {
    const data = fs.readFileSync(file.abs);
    const headers = { ...CORS, "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes" };
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") || "");
    if (!m) return new Response(data, { status: 200, headers: { ...headers, "Content-Length": String(data.length) } });
    const start = Number(m[1]), end = Math.min(m[2] ? Number(m[2]) : data.length - 1, data.length - 1);
    if (start >= data.length || start > end)
        return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${data.length}` } });
    const part = data.subarray(start, end + 1);
    return new Response(part, {
        status: 206,
        headers: { ...headers, "Content-Length": String(part.length), "Content-Range": `bytes ${start}-${end}/${data.length}` },
    });
}

function nativeRequest(method, pathname, body = null) {
    return new Promise((resolve) => {
        const payload = body == null ? null : Buffer.from(body, "utf8");
        const request = http.request({
            hostname: NATIVE_HOST,
            port: NATIVE_PORT,
            path: pathname,
            method,
            headers: payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {},
            timeout: 2000,
        }, (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => resolve({ status: response.statusCode || 0, body: Buffer.concat(chunks) }));
        });
        request.on("error", () => resolve({ status: 0, body: Buffer.alloc(0) }));
        request.on("timeout", () => request.destroy());
        if (payload) request.write(payload);
        request.end();
    });
}

const nativeMarkers = new Map();
const nativeLocales = ["ruRU", "enUS", "zhCN", "zhTW", "deDE", "frFR", "esES", "esMX", "ptBR", "koKR", "itIT"];
const NATIVE_PREFETCH_SLOTS = 64;

function nativeMarkerByte(nibbles, index) {
    const high = nibbles[index * 2], low = nibbles[index * 2 + 1];
    return high === undefined || low === undefined ? -1 : high * 16 + low;
}

function recordNativeMarker(slot, position, value) {
    if (!nativeMarkers.has(slot)) nativeMarkers.set(slot, []);
    const nibbles = nativeMarkers.get(slot);
    nibbles[position] = value;
    const kind = nativeMarkerByte(nibbles, 0), length = nativeMarkerByte(nibbles, 1);
    // Quest frames are kind 8 (quest id/type/locale/signal/volume).  Book and
    // place narration frames are kind 9 (SHA-256 book hash/variant/signal,
    // plus locale and volume for the native transport).  Both fit in the
    // fixed prefetch marker files declared by nativeManifestLines().
    if (kind !== 8 && kind !== 9) return;
    if (length < (kind === 8 ? 8 : 7) || length > 9) return;
    const frame = Array.from({ length: length + 3 }, (_, index) => nativeMarkerByte(nibbles, index));
    if (frame.includes(-1) || frame.slice(0, -1).reduce((sum, byte) => sum + byte, 0) % 256 !== frame.at(-1)) return;
    const payload = frame.slice(2, -1);
    nativeMarkers.delete(slot);
    if (kind === 8) {
        const quest = ((payload[0] * 256 + payload[1]) * 256 + payload[2]) * 256 + payload[3];
        const questType = ["DETAIL", "COMPLETE", "PROGRESS"][payload[4] - 1];
        const locale = nativeLocales[payload[5] - 1];
        const signal = payload[6] * 256 + payload[7];
        const volume = payload.length >= 9 ? Math.max(0, Math.min(255, payload[8])) / 255 : 1;
        if (!quest || quest >= 10000000 || !questType || questType === "PROGRESS" || !locale || signal < 1 || signal > 512) return;
        nativeRequest("POST", "/v1/quest-marker", JSON.stringify({ quest_id: quest, quest_type: questType, locale, slot: signal, volume }));
        return;
    }
    const hash = payload.slice(0, 4).map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const variant = payload[4] === 1 ? "m" : payload[4] === 2 ? "f" : "";
    const signal = payload[5] * 256 + payload[6];
    const locale = nativeLocales[(payload[7] || 1) - 1] || "ruRU";
    const volume = payload.length >= 9 ? Math.max(0, Math.min(255, payload[8])) / 255 : 1;
    if (!/^[0-9a-f]{8}$/.test(hash) || signal < 1 || signal > 512 || !locale) return;
    nativeRequest("POST", "/v1/narration-marker", JSON.stringify({ hash, variant, locale, slot: signal, volume }));
}

function nativeBytesResponse(req, data, contentType) {
    const headers = { ...CORS, "Content-Type": contentType, "Accept-Ranges": "bytes" };
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") || "");
    if (!m) return new Response(data, { status: 200, headers: { ...headers, "Content-Length": String(data.length) } });
    const start = Number(m[1]), end = Math.min(m[2] ? Number(m[2]) : data.length - 1, data.length - 1);
    if (start >= data.length || start > end)
        return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${data.length}` } });
    const part = data.subarray(start, end + 1);
    return new Response(part, {
        status: 206,
        headers: { ...headers, "Content-Length": String(part.length), "Content-Range": `bytes ${start}-${end}/${data.length}` },
    });
}

function nativeVirtualPath(req, rel) {
    const stop = /^Interface\/AddOns\/CatQuest335_ServerVoices\/control\/stop\/(\d{1,2})\.ogg$/i.exec(rel);
    if (stop) {
        nativeLog("stop", rel);
        nativeRequest("POST", "/v1/stop");
        return nativeBytesResponse(req, Buffer.from([0]), "audio/ogg");
    }
    const marker = /^Interface\/AddOns\/CatQuest335_ServerVoices\/(?:gossip-msg|prefetch)\/(\d{1,3})\/(\d{1,2})\/([0-9a-f])\.ogg$/i.exec(rel);
    if (marker) {
        nativeLog("marker", rel);
        recordNativeMarker(Number(marker[1]), Number(marker[2]), parseInt(marker[3], 16));
        return nativeBytesResponse(req, Buffer.from([0]), "audio/ogg");
    }
    const ready = /^Interface\/AddOns\/CatQuest335_ServerVoices\/ready-signal\/(\d{1,3})(?:\/(\d{1,2}))?\.ttf$/i.exec(rel);
    if (ready) {
        nativeLog("ready", rel);
        return nativeRequest("GET", `/v1/ready/${ready[1]}/${ready[2] || 0}.ttf`).then((answer) =>
        answer.status === 200 ? nativeBytesResponse(req, answer.body, "font/ttf") : new Response(null, { status: 404, headers: CORS }));
    }
    const audio = /^Interface\/AddOns\/CatQuest335_ServerVoices\/desktop\/(\d{1,3})\.ogg$/i.exec(rel);
    if (audio) {
        nativeLog("audio", rel);
        return nativeRequest("GET", `/v1/audio/${audio[1]}`).then((answer) =>
        answer.status === 200 ? nativeBytesResponse(req, answer.body, "audio/ogg") : new Response(null, { status: 404, headers: CORS }));
    }
    return null;
}

function nativeManifestLines() {
    const lines = [];
    for (let slot = 1; slot <= 16; slot++)
        for (let position = 0; position < 22; position++)
            for (let nibble = 0; nibble < 16; nibble++)
                lines.push(`1\tInterface/AddOns/CatQuest335_ServerVoices/gossip-msg/${slot}/${position}/${nibble.toString(16)}.ogg`);
    for (let slot = 1; slot <= 512; slot++) {
        if (slot <= NATIVE_PREFETCH_SLOTS)
            for (let position = 0; position < 24; position++)
                for (let nibble = 0; nibble < 16; nibble++)
                    lines.push(`1\tInterface/AddOns/CatQuest335_ServerVoices/prefetch/${slot}/${position}/${nibble.toString(16)}.ogg`);
        lines.push(`${NATIVE_AUDIO_SIZE}\tInterface/AddOns/CatQuest335_ServerVoices/desktop/${slot}.ogg`);
        lines.push(`1588\tInterface/AddOns/CatQuest335_ServerVoices/ready-signal/${slot}.ttf`);
        for (let alias = 1; alias <= 16; alias++)
            lines.push(`1588\tInterface/AddOns/CatQuest335_ServerVoices/ready-signal/${slot}/${alias}.ttf`);
    }
    for (let slot = 1; slot <= NATIVE_PREFETCH_SLOTS; slot++)
        lines.push(`1\tInterface/AddOns/CatQuest335_ServerVoices/control/stop/${slot}.ogg`);
    return lines;
}

// lh-local://app/<path>: the merged manifest, or a local addon file.
async function handleLocal(req) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": "GET" } });
    const p = decodeURIComponent(new URL(req.url).pathname);
    try {
        if (p === "/game-manifest.txt") return await manifest();
        const native = p.startsWith("/game/") && nativeVirtualPath(req, p.slice("/game/".length));
        if (native) return await native;
        const file = p.startsWith("/game/") && localFile(p.slice("/game/".length));
        if (file) {
            console.log(`local addons: ${p.slice("/game/".length)} ${req.headers.get("range") || "whole"}`);
            return serveFile(req, file);
        }
    } catch (e) {
        console.error("local addons:", e);
    }
    return new Response(null, { status: 404, headers: CORS });
}

// Only the page's requests for the manifest and for local addons' files leave the network: everything else (Cloudflare's
// bot check included, which loops forever when https goes through protocol.handle) is plain Chromium, as in a browser.
// /blocks/ for a local folder answers 404, so the client falls back to range reads and caches nothing stale.
function redirect(details, callback) {
    const url = details.url;
    if (details.method !== "GET" || !url.startsWith(ORIGIN + "/") || url.includes(PASS)) return callback({});
    const p = decodeURIComponent(new URL(url).pathname);
    if (p === "/game-manifest.txt") return callback({ redirectURL: `${LOCAL}://app/game-manifest.txt` });
    const a = p.startsWith("/game/") ? addonPath(p.slice("/game/".length)) : p.startsWith("/blocks/") ? addonPath(p.slice("/blocks/".length)) : null;
    if (a && scanAddons().has(a[0].toLowerCase()))
        return callback({ redirectURL: `${LOCAL}://app${encodeURI(p)}` }); // /blocks/ answers 404 there
    callback({});
}

function buildMenu(win) {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
        {
            label: "AddOns",
            submenu: [
                { label: "Open AddOns folder", click: () => shell.openPath(addonsDir()) },
                { label: "How to add an addon", click: () => shell.openExternal("https://lasthavens.com/guides/best-wotlk-addons") },
                { type: "separator" },
                { label: "Reload game", accelerator: "CmdOrCtrl+R", click: () => win.reload() },
            ],
        },
        {
            label: "View",
            submenu: [
                { label: "Full screen", accelerator: "F11", click: () => win.setFullScreen(!win.isFullScreen()) },
                { label: "Developer tools", accelerator: "CmdOrCtrl+Shift+I", click: () => win.webContents.toggleDevTools() },
            ],
        },
    ]));
}

app.whenReady().then(() => {
    session.defaultSession.protocol.handle(LOCAL, handleLocal);
    session.defaultSession.webRequest.onBeforeRequest({ urls: [`${ORIGIN}/*`] }, redirect);
    const win = new BrowserWindow({
        width: 1280,
        height: 800,
        backgroundColor: "#000000",
        title: "Lasthavens",
        autoHideMenuBar: true,
        icon: path.join(__dirname, "icon.png"),
        webPreferences: { contextIsolation: true, sandbox: true },
    });
    buildMenu(win);
    // The game takes every key (preventDefault), so the menu never sees Alt, F11 or Ctrl+R (Sefio, 2026-11-07): the
    // app's own keys are caught here, before the page. Alt alone (pressed and released) shows or hides the menu.
    let altAlone = false;
    win.webContents.on("before-input-event", (event, input) => {
        const key = input.key, ctrl = input.control || input.meta;
        if (input.type === "keyDown") altAlone = key === "Alt" && !ctrl && !input.shift;
        else if (key === "Alt" && altAlone) {
            altAlone = false;
            win.setMenuBarVisibility(!win.isMenuBarVisible());
            return;
        }
        if (input.type !== "keyDown") return;
        if (key !== "Alt") altAlone = false;
        if (key === "F11") win.setFullScreen(!win.isFullScreen());
        else if (ctrl && !input.shift && key.toLowerCase() === "r") win.reload();
        else if (ctrl && input.shift && key.toLowerCase() === "i") win.webContents.toggleDevTools();
        else return;
        event.preventDefault();
    });
    // Links out of the game (Discord, the site's pages) open in the player's browser, not in a second app window.
    win.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url);
        return { action: "deny" };
    });
    win.loadURL(START);
});

app.on("window-all-closed", () => app.quit());
