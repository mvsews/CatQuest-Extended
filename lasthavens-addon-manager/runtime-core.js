// Runs both on the page and in game workers. Addon bytes stay local; CatQuest
// audio is fetched from the voice API through the extension on demand.
//
// The game reads files with synchronous XHR, and a synchronous read cannot
// wait for the network. So the first read of a server track answers 404 and
// starts a background fetch; the addon retries PlaySoundFile and a later read
// is served from the in-memory cache. Every CatQuest read is also reported to
// the extension as a Phase 0 probe event, so the manager page shows how the
// client actually requests audio.
globalThis.LHInstallOverlay = function (
  files,
  base,
  voiceApi,
  clientVersion,
  remoteTracks,
  remoteDemand,
  remoteBooks,
  remoteGossip,
  player,
  readinessFont,
  sharedVoice,
  sharedManifest,
) {
  const Native = XMLHttpRequest,
    NativeFetch = globalThis.fetch,
    paths = Object.keys(files),
    api = String(voiceApi || "https://quester.mvse.ws").replace(/\/+$/, ""),
    // Whose request it is, for the server's history of plays: the install
    // number, only when statistics are on (else the server counts a guest).
    playerParam = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(player || ""))
      ? `&p=${player}`
      : "",
    version = encodeURIComponent(clientVersion || "3.3.5a"),
    CHANNEL = "lh-catquest-voice-v1",
    REMOTE_FOLDER = "Interface/AddOns/CatQuest335_ServerVoices",
    pageContext = typeof window !== "undefined" && window === globalThis,
    context = pageContext ? "page" : "worker",
    voiceChannel =
      !pageContext && typeof BroadcastChannel === "function"
        ? new BroadcastChannel(CHANNEL)
        : null,
    pending = new Map(),
    audio = new Map(),
    inflight = new Map(),
    manualRequested = new Set(),
    missedAt = new Map(),
    retryAt = new Map(),
    declared = new Map(),
    probeSeen = new Map(),
    VOICE_LOCALES = [
      "ruRU", "enUS", "zhCN", "zhTW", "deDE", "frFR",
      "esES", "esMX", "ptBR", "koKR", "itIT",
    ],
    // Cloudflare Tunnel drops a response after 100 s (HTTP 524), so the
    // server must answer before that: wait at most 90 s per request.
    SERVER_WAIT_S = 90,
    // A failed/unfinished request is retried only by the player's next click.
    // Never keep a browser timer alive for a voice track.
    MISS_BACKOFF_MS = 5000,
    // Automatic retry remains available when the player enabled it, but a
    // missing/generated track must not create an endless browser timer or a
    // request storm while several quest events arrive together.
    MAX_AUTO_RETRIES = 5,
    AUDIO_CACHE_LIMIT = 32,
    AUDIO_CACHE_BYTES = 8 * 1024 * 1024,
    READY_CACHE_BYTES = 8 * 1024 * 1024,
    BRIDGE_TIMEOUT_MS = 100000;
  const voiceLocale = VOICE_LOCALES.includes(sharedVoice?.voiceLocale)
    ? sharedVoice.voiceLocale : "ruRU";
  const voiceEnabled = Object.keys(remoteTracks || {}).length > 0 || !!remoteDemand ||
    (Array.isArray(remoteBooks) && remoteBooks.length > 0) || !!remoteGossip;
  const pvpEnabled = sharedVoice?.pvpEnabled === true;
  const pvpFileMode = sharedVoice?.pvpFileMode === true || sharedVoice?.pvpTransport === "file";
  const pvpResponseEnabled = sharedVoice?.pvpResponseEnabled !== false;
  const AUTO_RETRY = sharedVoice?.autoRetry === true;
  // With every addon disabled this must be an exact native-game launch.
  if (paths.length === 0 && !voiceEnabled && !pvpEnabled) {
    // The loader's bootstrap worker has a blob: URL, so native relative XHR
    // URLs still need resolving even when no addon overlay is installed.
    if (!pageContext) {
      globalThis.XMLHttpRequest = class extends Native {
        open(method, url, ...args) { return super.open(method, new URL(String(url), base).href, ...args); }
      };
      if (typeof NativeFetch === "function") globalThis.fetch = (input, init) =>
        NativeFetch.call(globalThis, typeof input === "string" || input instanceof URL ? new URL(String(input), base).href : input, init);
    }
    return {sharedManifest:null};
  }
  const placeholders = new Set(),
    directMissAt = new Map();
  const READY_ALIASES = 4;
  let readyTarget = null, readyFontLines = sharedManifest?.readyFonts || 0;
  let readyTrackCount = 0;
  const GOSSIP_PLACEHOLDER_SIZE = Number.isInteger(remoteGossip)
    ? remoteGossip
    : Number(remoteGossip?.size) || 0;
  const GOSSIP_LOCALE = VOICE_LOCALES.includes(remoteGossip?.locale)
    ? remoteGossip.locale
    : "ruRU";
  const GOSSIP_AUDIO_SLOTS = 255;
  const GOSSIP_MARKER_SLOTS = 16;
  const READY_SIGNAL_SLOTS = 512;
  // PvPMeter receives its signed server reply through the same live channel
  // as CatQuest. Never reuse a response path within a page session: the
  // native client caches successful font loads as well as missing files.
  const PVP_CHANNELS = 256;
  const PVP_ALIASES = 16;
  const PVP_CHUNKS = 256;
  const PREFETCH_NIBBLES = 22; // largest frame: kind + length + 8 bytes + checksum
  const GOSSIP_MARKER_NIBBLES = 144;
  const gossipNibbles = new Map(), gossipParts = new Map(), gossipTexts = new Map(), gossipHeardKeys = new Map();
  const pendingGossipPrefetch = new Map();
  const contactNibbles = new Map();
  // A prefetch marker is decoded in the game worker itself. This lets the
  // async fetch fill the worker cache and signal readiness without making
  // the addon perform a network-backed synchronous read.
  const prefetchNibbles = new Map();
  const readySignals = new Map();
  const limitBytes = (cache, budget) => {
    let total = 0;
    for (const bytes of cache.values()) total += bytes?.byteLength || 0;
    while (total > budget && cache.size > 1) {
      const key = cache.keys().next().value;
      total -= cache.get(key)?.byteLength || 0;
      cache.delete(key);
    }
  };
  const pinReady = (slot, bytes) => {
    readySignals.delete(slot);
    readySignals.set(slot, bytes);
    limitBytes(readySignals, READY_CACHE_BYTES);
  };
  const readySignalDurations = new Map();
  const readySignalKeys = new Map();
  const traceMeta = new Map();
  const traceStages = ["", "requested", "waiting", "ready", "playing (API returned; audibility unknown)",
    "finished (duration timer)", "stopped", "skipped", "timeout", "error", "queued",
    "font-ready (client confirmed)", "font-missing (client)", "play-call", "play-failed", "packet", "preload"];
  traceStages[33] = "font-waiting (client)";
  const CLIENT_TRACE_STAGES = 35;
  let browserPlayer = null, browserUrl = null, browserSlot = null;
  const browserQueue = [];
  const originalAudio = new Map();
  let browserPanel = null, browserVolume = typeof sharedVoice?.volume === "number" && Number.isFinite(sharedVoice.volume)
    ? Math.max(0,Math.min(1,sharedVoice.volume)) : 1;
  let browserPlayerPosition = sharedVoice?.playerPosition && Number.isFinite(Number(sharedVoice.playerPosition.left))
    && Number.isFinite(Number(sharedVoice.playerPosition.top))
    ? { left: Number(sharedVoice.playerPosition.left), top: Number(sharedVoice.playerPosition.top) } : null;
  let browserLayout = sharedVoice?.layout || {}, browserTheme = sharedVoice?.theme || "gold";
  const applyBrowserLayout = () => {
    if (!browserPanel) return;
    const scale = Math.max(.6,Math.min(1.5,Number(browserLayout.scale)||1));
    const anchor = name => [String(name).includes("LEFT")?0:String(name).includes("RIGHT")?1:.5,
      String(name).includes("TOP")?0:String(name).includes("BOTTOM")?1:.5];
    const saved = browserLayout.headPosition || {point:"CENTER",relativePoint:"CENTER",x:0,y:-180};
    const point=anchor(saved.point), relative=anchor(saved.relativePoint);
    const rect = document.querySelector("canvas")?.getBoundingClientRect() || {left:0,top:0,width:innerWidth,height:innerHeight};
    const x=rect.left+rect.width*relative[0]+(Number(saved.x)||0)*scale;
    const y=rect.top+rect.height*relative[1]-(Number(saved.y)||0)*scale;
    const width=browserPanel.offsetWidth*scale,height=browserPanel.offsetHeight*scale;
    const left = browserPlayerPosition && Number.isFinite(browserPlayerPosition.left)
      ? browserPlayerPosition.left : x-width*point[0];
    const top = browserPlayerPosition && Number.isFinite(browserPlayerPosition.top)
      ? browserPlayerPosition.top : y-height*point[1];
    browserPanel.style.left=`${Math.max(8,Math.min(innerWidth-width-8,left))}px`;
    browserPanel.style.top=`${Math.max(8,Math.min(innerHeight-height-8,top))}px`;
    browserPanel.style.right="auto";browserPanel.style.bottom="auto";
    browserPanel.style.transformOrigin="top left";browserPanel.style.transform=`scale(${scale})`;
    const accent=({gold:"#dfc58e",slate:"#a6ccdf",violet:"#c3a7ed"})[browserTheme] || "#dfc58e";
    browserPanel.style.borderColor=accent;
    browserPanel.style.setProperty("--cq-accent",accent);
    for (const input of browserPanel.querySelectorAll('input')) input.style.accentColor=accent;
  };
  if (pageContext) {
    window.addEventListener("resize",applyBrowserLayout);
    window.addEventListener("message",event=>{
      if(event.source!==window || event.origin!==location.origin || event.data?.channel!==CHANNEL || event.data.kind!=="browser-layout") return;
      const settings=event.data.settings;
      if(!settings || typeof settings!=="object") return;
      browserLayout={...browserLayout,...settings};applyBrowserLayout();
    });
  }
  const browserNext = () => {
    if (browserPlayer || !browserQueue.length) return;
    const next = browserQueue.shift();
    browserCommands.delete(`play:${next}`);
    browserControl(next,34);
  };
  const browserCommands = new Set();
  const browserControl = (slot, stage) => {
    if (!pageContext) { post({kind:"browser-audio",slot,stage}); return; }
    if (stage === 35) {
      browserCommands.add(`stop:${slot}`);
      const queued = browserQueue.indexOf(slot);
      if (queued >= 0) {
        // Lua may already have advanced its timer while HTML Audio is
        // paused or waiting for a user gesture. Stop its queued request
        // together with the older audible recording.
        for (const pendingSlot of browserQueue) browserCommands.add(`stop:${pendingSlot}`);
        browserQueue.length = 0;
        if (browserSlot !== null) browserControl(browserSlot,35);
        return;
      }
      if (browserSlot !== slot) return;
      browserVolume = browserPlayer?.volume ?? browserVolume;
      browserPlayer?.pause();
      if (browserPlayer) {
        browserPlayer.onended = null; browserPlayer.onerror = null;
        browserPlayer.removeAttribute?.("src");
        browserPlayer.load?.();
        browserPlayer.remove?.();
      }
      if (browserUrl) URL.revokeObjectURL(browserUrl);
      browserPlayer = null; browserUrl = null; browserSlot = null;
      probe({type:"browser-stopped",slot});
      if (browserPanel) browserPanel.hidden = true;
      browserNext();
      return;
    }
    if (stage !== 34 || browserCommands.has(`play:${slot}`) || browserCommands.has(`stop:${slot}`)) return;
    browserCommands.add(`play:${slot}`);
    if (browserPlayer) {
      browserQueue.push(slot);
      probe({type:"browser-queued",slot});
      return;
    }
    const bytes = originalAudio.get(readySignalKeys.get(slot)) || readySignals.get(slot) || readShared(slot);
    if (!bytes || typeof Audio !== "function") {
      probe({type:"browser-error",slot,error:"Audio unavailable or track evicted"}); return;
    }
    browserPlayer?.pause();
    if (browserUrl) URL.revokeObjectURL(browserUrl);
    browserUrl = URL.createObjectURL(new Blob([bytes],{type:"audio/ogg"}));
    const player = new Audio(browserUrl);
    browserPlayer = player; browserSlot = slot;
    player.loop = false;
    player.volume = browserVolume;
    player.onvolumechange = () => { browserVolume = player.volume; };
    if (typeof document !== "undefined" && document.body) {
      if (!browserPanel) {
        browserPanel = document.createElement("div");
        browserPanel.style.cssText = "position:fixed;bottom:100px;right:20px;z-index:2147483647;box-sizing:border-box;background:linear-gradient(145deg,#2b302ff7,#0d1417f8 72%);color:#e9e1cf;padding:13px 14px 12px;border:1px solid #806a3e;border-radius:13px;width:340px;max-width:calc(100vw - 24px);box-shadow:0 14px 42px #000b,inset 0 1px #e9cc8628,0 0 0 1px #0005;font:12px/1.4 system-ui,sans-serif;color-scheme:dark;backdrop-filter:blur(8px)";
        browserPanel.setAttribute("role","region");
        browserPanel.setAttribute("aria-label","CatQuest audio player");
        for (const event of ["keydown","keyup","mousedown","mouseup","click","pointerdown","pointerup"])
          browserPanel.addEventListener(event,e=>e.stopPropagation());
        document.body.append(browserPanel);
      }
      browserPanel.replaceChildren(); browserPanel.hidden = false;
      browserPanel.dataset.catquestAudio = "true";
      const label = document.createElement("div");
      const meta = traceMeta.get(slot);
      const title = meta?.quest ? `CatQuest · квест ${meta.quest}` : "CatQuest · повествование";
      label.textContent = title;
      label.style.cssText = "color:#f2d48a;font-weight:700;font-size:13px;line-height:1.25;margin:0;letter-spacing:.15px;cursor:move;user-select:none;touch-action:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap";
      label.title = "Перетащите, чтобы переместить плеер; двойной клик — вернуть по умолчанию";
      label.setAttribute("aria-live","polite");
      label.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault(); event.stopPropagation();
        const box = browserPanel.getBoundingClientRect();
        const dx = event.clientX - box.left, dy = event.clientY - box.top;
        label.setPointerCapture?.(event.pointerId);
        const move = e => {
          e.preventDefault(); e.stopPropagation();
          browserPlayerPosition = { left: Math.round(e.clientX - dx), top: Math.round(e.clientY - dy) };
          applyBrowserLayout();
        };
        const up = e => {
          e.stopPropagation();
          label.removeEventListener("pointermove", move);
          label.removeEventListener("pointerup", up);
          label.removeEventListener("pointercancel", up);
          post({ kind: "browser-player-position", position: browserPlayerPosition });
        };
        label.addEventListener("pointermove", move);
        label.addEventListener("pointerup", up);
        label.addEventListener("pointercancel", up);
      });
      label.addEventListener("dblclick", event => {
        event.preventDefault(); event.stopPropagation();
        browserPlayerPosition = null;
        applyBrowserLayout();
        post({ kind: "browser-player-position", position: null });
      });
      const playerHint = document.createElement("div");
      playerHint.textContent = "Браузерный плеер · тяните за заголовок";
      playerHint.style.cssText = "margin-top:3px;color:#9da49b;font-size:10px;letter-spacing:.15px;pointer-events:none";
      const titleWrap = document.createElement("div");
      titleWrap.style.cssText = "display:flex;flex-direction:column;min-width:0;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid #ffffff14";
      titleWrap.append(label,playerHint);
      player.controls = false;
      player.hidden = true;
      browserPanel.append(titleWrap,player);
      const row = document.createElement("div");
      row.style.cssText = "display:flex;align-items:center;gap:7px;margin-top:2px";
      const button = (text,description) => {
        const node = document.createElement("button");
        node.type = "button"; node.textContent = text; node.title = description;
        node.setAttribute("aria-label",description);
        node.style.cssText = "appearance:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;background:linear-gradient(#ffffff12,#ffffff05);border:1px solid #dbc28d42;border-radius:8px;color:#e9ddc2;height:34px;min-width:36px;padding:0 10px;font:14px system-ui;touch-action:manipulation;transition:background .12s,border-color .12s,transform .12s";
        node.onmouseenter = () => { node.style.background = "#d9b56d22"; };
        node.onmouseleave = () => { node.style.background = "#ffffff08"; };
        return node;
      };
      // Small local vector controls match the site's outlined icon style.
      const icon = type => {
        const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
        svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("width","18");svg.setAttribute("height","18");
        svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");svg.setAttribute("stroke-width","1.8");
        svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");svg.setAttribute("aria-hidden","true");
        const path=document.createElementNS("http://www.w3.org/2000/svg","path");
        path.setAttribute("d",type==="pause"?"M9 5v14M15 5v14":type==="stop"?"M6 6h12v12H6z":"m8 5 11 7-11 7z");
        svg.append(path);return svg;
      };
      const toggle = button("▶","Воспроизвести / пауза");
      toggle.replaceChildren(icon("play"));
      toggle.style.background = "#a88948"; toggle.style.color = "#12191c";
      toggle.onclick = () => {
        if (!player.paused) player.pause();
        else player.play().catch(error => { label.textContent = "Не удалось запустить · нажмите ▶"; probe({type:"browser-error",slot,error:String(error)}); });
      };
      const time = document.createElement("span");
      time.style.cssText = "margin-left:auto;color:#aaa897;font:11px ui-monospace,monospace;font-variant-numeric:tabular-nums";
      time.textContent = "0:00 / —";
      const seek = document.createElement("input");
      seek.type = "range"; seek.min = "0"; seek.max = "100"; seek.step = "0.1"; seek.value = "0"; seek.disabled = true;
      seek.setAttribute("aria-label","Позиция воспроизведения");
      seek.style.cssText = "display:block;width:100%;margin:11px 0 10px;accent-color:#d4b978;cursor:pointer;height:14px";
      seek.oninput = () => { if (Number.isFinite(player.duration) && player.duration > 0) player.currentTime = +seek.value*player.duration/100; };
      const clock = seconds => { seconds = Math.max(0,Math.floor(seconds || 0)); return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,"0")}`; };
      const update = () => {
        const duration = Number.isFinite(player.duration) ? player.duration : 0;
        seek.disabled = duration <= 0;
        seek.value = duration ? String(100*player.currentTime/duration) : "0";
        time.textContent = `${clock(player.currentTime)} / ${duration ? clock(duration) : "—"}`;
      };
      player.ontimeupdate = update; player.onloadedmetadata = update;
      player.addEventListener("play",()=>{toggle.replaceChildren(icon("pause"));toggle.setAttribute("aria-label","Пауза");});
      player.addEventListener("pause",()=>{toggle.replaceChildren(icon("play"));toggle.setAttribute("aria-label","Воспроизвести");});
      const volumeRow = document.createElement("label");
      volumeRow.style.cssText = "display:flex;align-items:center;gap:10px;color:#a5a797;font-size:10px;letter-spacing:.4px";
      volumeRow.textContent = "ГРОМКОСТЬ";
      const volume = document.createElement("input");
      volume.type="range";volume.min="0";volume.max="1";volume.step="0.01";volume.value=String(browserVolume);
      volume.setAttribute("aria-label","Громкость озвучки");
      volume.style.cssText="flex:1;min-width:0;accent-color:#b6a278;height:12px;cursor:pointer";
      volume.oninput=()=>{player.volume=+volume.value;browserVolume=player.volume;};
      volume.onchange=()=>{post({kind:"browser-volume",volume:player.volume});};
      volumeRow.append(volume);
      const stop = document.createElement("button");
      stop.textContent = "■ Стоп";
      stop.replaceChildren(icon("stop"));stop.title="Остановить озвучку";stop.setAttribute("aria-label","Остановить озвучку");
      stop.type="button";
      stop.style.cssText = button("","").style.cssText;
      stop.onclick = () => {
        for (const pendingSlot of browserQueue) browserCommands.add(`stop:${pendingSlot}`);
        browserQueue.length = 0;
        browserControl(slot,35);
      };
      row.append(toggle,stop,time);
      browserPanel.append(row,seek,volumeRow);
      const theme=document.createElement("select");
      theme.setAttribute("aria-label","Оформление плеера");
      theme.style.cssText="margin-top:10px;background:#171d22;color:#c5bcaa;border:1px solid #ffffff22;border-radius:7px;padding:5px 7px;font:10px system-ui;width:100%;cursor:pointer";
      for(const [value,text] of [["gold","Золото · CatQuest"],["slate","Сталь · прохладный"],["violet","Аркана · фиолетовый"]]){
        const option=document.createElement("option");option.value=value;option.textContent=text;theme.append(option);
      }
      theme.value=browserTheme;
      theme.onchange=()=>{browserTheme=theme.value;applyBrowserLayout();post({kind:"browser-theme",theme:browserTheme});};
      browserPanel.append(theme);
      applyBrowserLayout();
      const style=document.createElement("style");
      style.textContent='[data-catquest-audio] button:focus-visible,[data-catquest-audio] input:focus-visible{outline:2px solid #ffe4a3;outline-offset:3px}[data-catquest-audio] button:active{transform:translateY(1px)}[data-catquest-audio] input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:4px;background:#ffffff22}[data-catquest-audio] input[type=range]::-webkit-slider-thumb{margin-top:-5px}';
      browserPanel.append(style);
      player.onplay = () => { label.textContent = title; };
    }
    const diagnostic = type => {
      if (browserPlayer === player) probeOnce(`browser|${slot}|${type}`,{type:`browser-${type}`,slot,
        ms:Math.round((player.currentTime || 0)*1000)});
    };
    player.onwaiting = () => diagnostic("waiting");
    player.onstalled = () => diagnostic("stalled");
    player.onpause = () => diagnostic("paused");
    player.onseeking = () => diagnostic("seeking");
    player.onplaying = () => diagnostic("resumed");
    player.onended = () => { if (browserPlayer === player) { probe({type:"browser-ended",slot}); browserControl(slot,35); } };
    player.onerror = () => { if (browserPlayer === player) { probe({type:"browser-error",slot,error:"Audio decode/playback failed"}); browserControl(slot,35); } };
    player.play().then(() => { if(browserPlayer === player) probe({type:"browser-playing",slot}); })
      .catch(error => { if(browserPlayer === player) {
        probe({type:"browser-error",slot,error:String(error)});
        if (error?.name === "NotAllowedError" && browserPanel) {
          browserPanel.firstChild.textContent = "Нажмите ▶ для запуска озвучки";
        } else browserControl(slot,35);
      } });
  };
  const sharedHeader = sharedVoice?.header ? new Int32Array(sharedVoice.header) : null;
  const sharedBytes = sharedVoice?.audio ? new Uint8Array(sharedVoice.audio) : null;
  const sharedOwners = new Map();
  const sharedRequests = new Map(), sharedProbeAt = new Map();
  let sharedLane = 0, sharedSerial = 0;
  const publishShared = (slot, bytes, seconds) => {
    attachReadyFontFS();
    if (!pageContext || !sharedHeader || !sharedBytes || bytes.length > sharedVoice.laneBytes) return false;
    const lane = sharedLane++ % sharedVoice.lanes;
    const previous = sharedOwners.get(lane);
    if (previous) Atomics.store(sharedHeader, previous * 4, 0);
    for (const [oldLane, owner] of sharedOwners)
      if (owner === slot) sharedOwners.delete(oldLane);
    Atomics.store(sharedHeader, slot * 4, 0);
    sharedBytes.set(bytes, lane * sharedVoice.laneBytes);
    Atomics.store(sharedHeader, slot * 4 + 1, lane);
    Atomics.store(sharedHeader, slot * 4 + 2, bytes.length);
    Atomics.store(sharedHeader, slot * 4 + 3, Math.ceil(seconds * 10));
    sharedOwners.set(lane, slot);
    Atomics.store(sharedHeader, slot * 4, ++sharedSerial);
    probe({type:"shared-ready",slot,bytes:bytes.length,ok:true});
    return true;
  };
  const readShared = (slot) => {
    if (!sharedHeader || !sharedBytes || slot < 1 || slot > READY_SIGNAL_SLOTS) return null;
    const serial = Atomics.load(sharedHeader, slot * 4);
    if (serial <= 0) return null;
    const lane = Atomics.load(sharedHeader, slot * 4 + 1);
    const length = Atomics.load(sharedHeader, slot * 4 + 2);
    if (lane < 0 || lane >= sharedVoice.lanes || length <= 0 || length > sharedVoice.laneBytes) return null;
    const seconds = Atomics.load(sharedHeader, slot * 4 + 3) / 10;
    const bytes = sharedBytes.slice(lane * sharedVoice.laneBytes, lane * sharedVoice.laneBytes + length);
    if (Atomics.load(sharedHeader, slot * 4) !== serial) return null;
    pinReady(slot, bytes);
    readySignalDurations.set(slot, seconds);
    return bytes;
  };
  const prefetchJobs = new Map();
  const CONTACT_SLOTS = 80;
  let lastCatQuestAt = 0,
    pollTargetKey = null,
    // A first network failure may be temporary rather than a CSP rejection.
    // The native game loop can prevent async bridge replies from running,
    // so synchronous reads must be allowed to recover after a cooldown.
    directState = "unknown",
    directRetryAt = 0;

  const post = (message) => {
    message.channel = CHANNEL;
    if (pageContext) window.postMessage(message, location.origin);
    else if (voiceChannel) voiceChannel.postMessage(message);
  };
  const parseSavedAddonSettings = (text) => {
    const source = String(text || "");
    if (!/CatQuest335DB\s*=\s*\{/.test(source)) return null;
    const settings = {};
    const bools = [
      "enabled", "auto", "showSubtitle", "books", "turnin", "queue", "readAfterAccept",
      "stopOnClose", "readButton", "bookPages", "head", "headLocked", "keepInBackground",
      "compact", "minimap", "minimapLocked", "storyQuestTitles", "places", "remoteEnabled", "remoteAutoRetry", "requestPanel",
    ];
    const numbers = ["trackGap", "duck", "scale", "minimapAngle", "remoteDuration", "pendingTimeout"];
    const texts = ["volumeChannel", "language", "uiLanguage", "pack", "headStrata"];
    for (const key of bools) {
      const match = new RegExp(`\\["${key}"\\]\\s*=\\s*(true|false)`).exec(source);
      if (match) settings[key] = match[1] === "true";
    }
    for (const key of numbers) {
      const match = new RegExp(`\\["${key}"\\]\\s*=\\s*(-?\\d+(?:\\.\\d+)?)`).exec(source);
      if (match) settings[key] = Number(match[1]);
    }
    for (const key of texts) {
      const match = new RegExp(`\\["${key}"\\]\\s*=\\s*"([^"]*)"`).exec(source);
      if (match) settings[key] = match[1];
    }
    const position = /\["headPosition"\]\s*=\s*\{([\s\S]*?)\}/.exec(source)?.[1] || "";
    const point = /\["point"\]\s*=\s*"([^"\\]{1,32})"/.exec(position)?.[1];
    const relativePoint = /\["relativePoint"\]\s*=\s*"([^"\\]{1,32})"/.exec(position)?.[1];
    const x = /\["x"\]\s*=\s*(-?\d+(?:\.\d+)?)/.exec(position)?.[1];
    const y = /\["y"\]\s*=\s*(-?\d+(?:\.\d+)?)/.exec(position)?.[1];
    if (point && relativePoint && x !== undefined && y !== undefined)
      settings.headPosition = { point, relativePoint, x: Number(x), y: Number(y) };
    return Object.keys(settings).length ? settings : null;
  };
  const unescapeSavedString = (value) => String(value || "")
    .replace(/\\([\\"'nrt])/g, (_, code) => ({"n":"\n","r":"\r","t":"\t"}[code] || code));
  const parsePvpSavedOutbox = (text) => {
    const match = /(?:^|\n)PvPMeterOutbox\s*=\s*"((?:\\.|[^"\\])*)"/s.exec(String(text || ""));
    if (!match) return null;
    // PvPMeter owns the packet schema. The manager is deliberately a dumb
    // channel: it extracts the escaped SavedVariables string and forwards it
    // unchanged. Parsing/validation belongs to the addon protocol/backend.
    const payload = unescapeSavedString(match[1]);
    const fields = payload.split("\t");
    if (fields.length < 20 || fields[0] !== "pvp2" ||
        !/^\d{1,10}:\d{1,12}$/.test(fields[1]) || payload.length > 180000 ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(payload)) return null;
    return { id: fields[1], payload };
  };
  const probe = (event) => {
    try {
      const meta = event.slot && traceMeta.get(event.slot);
      const identity = event.path && !event.path.includes("?") ? event.path : undefined;
      post({ kind: "probe", event: { ...meta, ...event, path:identity,
        run:sharedVoice?.runId || "", ext:sharedVoice?.extensionVersion || "",
        addon:sharedVoice?.addonVersion || "", ctx: context, at: Date.now() } });
    } catch {
      // Diagnostics must never break the game.
    }
  };
  const runtimeError = (where, error, path) =>
    probe({ type: "runtime-error", error: `${where}: ${String(error?.stack || error).slice(0, 180)}`,
      path: String(path || "").slice(0, 120) });
  // Lua retries every 0.5 s; report the same read at most every 10 s.
  const probeOnce = (key, event) => {
    const now = Date.now();
    if (now - (probeSeen.get(key) || 0) < 10000) return;
    probeSeen.set(key, now);
    if (probeSeen.size > 200) probeSeen.delete(probeSeen.keys().next().value);
    probe(event);
  };

  const onResponse = (data) => {
    if (data?.kind !== "voice-response") return;
    const waiting = pending.get(data.id);
    if (!waiting) return;
    pending.delete(data.id);
    clearTimeout(waiting.timer);
    probe({type:"bridge-reply",...waiting.meta,request:data.id,status:data.status,ok:data.ok});
    waiting.resolve(data);
  };
  const updateWttSlot = () => {
    const key='Interface/AddOns/WoWTransportTestSlot2/Inbox.lua';
    if (!files[key]) return;
    const text='WoWTransportTestRevision = "slot2-B"\n';
    // Keep the declared size unchanged. Only a synthetic, dedicated slot.
    if(new TextEncoder().encode(text).length!==files[key].size)return;
    files[key]={...files[key],url:URL.createObjectURL(new Blob([text]))};
  };
  if(pageContext)window.addEventListener('wtt-slot-update',updateWttSlot);
  if (voiceChannel)
    voiceChannel.addEventListener("message", (event) => {
      const data = event.data;
      if(data?.kind==='wtt-slot-update'&&data.revision==='B')updateWttSlot();
      onResponse(data);
      if (data?.kind === "pvp-remote")
        receivePvpRemote(data.profile, data.responseChannel, data.responseAlias, data.acknowledged, data.protocol);
      // Gossip text may be reconstructed in the page context while the
      // dedicated kind-10 prefetch marker is decoded by the worker. Keep the
      // text in both contexts and resume the waiting prefetch when it arrives.
      if (data?.kind === "gossip-text" && Number.isInteger(data.id) && typeof data.text === "string") {
        gossipTexts.set(data.id, data.text);
        const signal = pendingGossipPrefetch.get(data.id);
        if (Number.isInteger(signal)) {
          pendingGossipPrefetch.delete(data.id);
          prefetchGossip(signal, data.id);
        }
      }
    });
  // Which track poll.ogg stands for now (page side, from the game worker).
  const pagePolls = new Map(); // poll file n -> remote picked by the worker
  const pageReadySignals = new Map();
  if (pageContext && typeof BroadcastChannel === "function")
    new BroadcastChannel(CHANNEL).addEventListener("message", (event) => {
      if (event.data?.kind === "browser-audio" && Number.isInteger(event.data.slot) && event.data.slot >= 1 && event.data.slot <= READY_SIGNAL_SLOTS)
        browserControl(event.data.slot,event.data.stage);
      if (event.data?.kind === "prefetch-start" && Number.isInteger(event.data.slot) &&
          event.data.slot >= 1 && event.data.slot <= READY_SIGNAL_SLOTS && typeof event.data.path === "string") {
        const remote = remoteFor(event.data.path);
        if (remote) prefetchTrack(event.data.slot, remote,
          {quest:remote.quest, kind:remote.type, locale:remote.locale});
      }
      if (event.data?.kind === "poll-pick" && typeof event.data.path === "string" && Number.isInteger(event.data.n)) {
        pagePolls.set(event.data.n, remoteFor("/game/" + event.data.path));
        if (pagePolls.size > 64) pagePolls.delete(pagePolls.keys().next().value);
      }
      if (event.data?.kind === "gossip-text" && Number.isInteger(event.data.id) && typeof event.data.text === "string") {
        gossipTexts.set(event.data.id, event.data.text);
        const signal = pendingGossipPrefetch.get(event.data.id);
        if (Number.isInteger(signal)) {
          pendingGossipPrefetch.delete(event.data.id);
          prefetchGossip(signal, event.data.id);
        }
      }
      if (event.data?.kind === "ready-signal" && Number.isInteger(event.data.slot) &&
          Number.isFinite(event.data.seconds) && event.data.seconds > 0) {
        pageReadySignals.set(event.data.slot, event.data.seconds);
        readySignalDurations.set(event.data.slot, event.data.seconds);
      }
      if (event.data?.kind === "pvp-remote")
        receivePvpRemote(event.data.profile, event.data.responseChannel, event.data.responseAlias, event.data.acknowledged, event.data.protocol);
    });
  if (pageContext)
    window.addEventListener("message", (event) => {
      if (
        event.source === window &&
        event.origin === location.origin &&
        event.data?.channel === CHANNEL
      ) {
        if (event.data.kind === "places-heard-update" && Array.isArray(event.data.heard)) {
          const heard = event.data.heard
            .filter((hash) => /^[0-9a-f]{8}$/.test(String(hash)))
            .map(String)
            .slice(-5000);
          // Bridge.lua is evaluated once at addon load, but Books.lua reads
          // this live global on each zone transition. Updating it here makes
          // the character-scoped server result effective in the current tab.
          globalThis.CatQuest335_BridgeHeard = heard;
          return;
        }
        onResponse(event.data);
      }
    });

  const askBridge = (url, meta = {}) =>
    new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        probe({type:"bridge-timeout",...meta,request:id,error:"No extension reply within 100 s"});
        resolve({ ok: false, status: 504, error: "bridge timeout" });
      }, BRIDGE_TIMEOUT_MS);
      pending.set(id, { resolve, timer, meta });
      probe({type:"bridge-send",...meta,request:id});
      post({ kind: "voice-fetch", id, url, run:sharedVoice?.runId || "" });
    });

  const decode64 = (text) => {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  };
  const isAudio = (type) =>
    /^(audio\/|application\/ogg)/i.test(String(type || ""));
  const readyFontBytes = readinessFont?.body64 ? decode64(readinessFont.body64) : null;
  const readyFontEnabled = !!readyFontBytes && readyFontBytes.length === readinessFont?.bytes &&
    Array.isArray(readinessFont?.glyph_offsets) && readinessFont.glyph_offsets.length === 4;
  const waitingFontEnabled = readyFontEnabled && readinessFont.metrics_version === 2;
  const pvpFontInfo = sharedVoice?.pvpFont;
  const pvpFontBytes = pvpFontInfo?.body64 ? decode64(pvpFontInfo.body64) : null;
  const pvpFontEnabled = pvpEnabled && pvpResponseEnabled && !pvpFileMode && pvpFontBytes?.length === pvpFontInfo?.bytes &&
    pvpFontInfo?.alphabet?.length === 64 && pvpFontInfo?.glyph_offsets?.length === 64;
  const pvpStates = new Map();
  const pvpSharedHeader = sharedVoice?.pvpHeader ? new Int32Array(sharedVoice.pvpHeader) : null;
  const pvpSharedBytes = sharedVoice?.pvpData ? new Uint8Array(sharedVoice.pvpData) : null;
  const pvpStateFor = (channel) => {
    if (pvpStates.has(channel)) return pvpStates.get(channel);
    if (!pvpSharedHeader || !pvpSharedBytes) return null;
    const lane = (channel - 1) % 8, offset = lane * 2;
    if (Atomics.load(pvpSharedHeader, offset) !== channel) return null;
    const length = Atomics.load(pvpSharedHeader, offset + 1);
    if (length < 64 || length > 16384) return null;
    const packet = new TextDecoder().decode(pvpSharedBytes.slice(lane * 16384, lane * 16384 + length));
    if (Atomics.load(pvpSharedHeader, offset) !== channel) return null;
    const state = {header:packet.slice(0,64),digits:packet.slice(64)};
    pvpStates.set(channel,state);
    while (pvpStates.size > 4) pvpStates.delete(pvpStates.keys().next().value);
    return state;
  };
  const PVP_STATS = ["gear_score", "max_health", "lifetime_kills", "weekly_honor", "session_honor", "arena_wins", "arena_losses"];
  const PVP_RANKS = ["gear_score", "lifetime_kills", "weekly_honor"];
  const PVP_STRENGTH = ["server_percent", "level_percent", "server_total", "level_total", "level", "gear_score"];
  const PVP_USAGE = ["server_users", "server_active_30d", "realm_users", "realm_active_30d",
    "server_players", "server_active_players_30d", "realm_players", "realm_active_players_30d"];
  const PVP_TOP_LIMIT = 25;
  const pvpNumber = (object, key) => {
    if (object?.[key] === null || object?.[key] === undefined) return "";
    const value = Number(object?.[key]);
    return Number.isInteger(value) && value >= 0 ? String(value) : "";
  };
  const pvpTextValue = (value) => {
    // Preserve UTF-8: escaping all Cyrillic bytes triples the response size.
    return String(value ?? "").replace(/[%|,;\x00-\x1f]/g,
      (char) => `%${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
  };
  const pvpTop = (rows) => (Array.isArray(rows) ? rows : []).slice(0, PVP_TOP_LIMIT).flatMap((row) => {
    const rank = Number(row?.rank), value = Number(row?.value);
    if (!Number.isInteger(rank) || rank < 1 || !Number.isInteger(value) || value < 0) return [];
    return [`${rank},${pvpTextValue(row?.name || "unknown")},${value},${pvpTextValue(row?.faction || "")}`];
  }).join(";");
  const serializePvpProfile = (profile) => {
    if (!profile || typeof profile !== "object") return "";
    const stats = profile.stats && typeof profile.stats === "object" ? profile.stats : {};
    const rank = profile.rank && typeof profile.rank === "object" ? profile.rank : {};
    const usage = profile.usage && typeof profile.usage === "object" ? profile.usage : {};
    const top = profile.top && typeof profile.top === "object" ? profile.top : {};
    const lastSeen = Number(profile.last_seen);
    return ["v1", pvpTextValue(profile.server), pvpTextValue(profile.realm), pvpTextValue(profile.name),
      PVP_STATS.map((key) => pvpNumber(stats, key)).join(","),
      PVP_RANKS.map((key) => pvpNumber(rank, key)).join(","),
      PVP_USAGE.map((key) => pvpNumber(usage, key)).join(","),
      pvpTop(top.gear_score), pvpTop(top.lifetime_kills), pvpTop(top.weekly_honor),
      Number.isFinite(lastSeen) && lastSeen > 0 ? String(Math.floor(lastSeen)) : ""].join("|");
  };
  const receivePvpRemote = (profile, channel, alias, acknowledged = false, protocol = "v2") => {
    if (!pvpFontEnabled || !profile || typeof profile !== "object") return;
    const responseChannel = Number(channel), responseAlias = Number(alias);
    if (!Number.isInteger(responseChannel) || responseChannel < 1 || responseChannel > PVP_CHANNELS ||
        !Number.isInteger(responseAlias) || responseAlias < 1 || responseAlias > PVP_ALIASES) return;
    // Immutable snapshots prevent mixed packets if another tab replies while
    // Lua is reading the current response. A channel is never reused in Lua.
    if (pvpStates.has(responseChannel)) return;
    let text = serializePvpProfile(profile);
    if (protocol === "v3" || protocol === "v4") {
      const strength = PVP_STRENGTH.map(key => pvpNumber(profile.strength, key)).join(",");
      const compared = profile.comparison;
      const target = compared ? [pvpTextValue(compared.name), pvpTextValue(compared.realm),
        ...PVP_STRENGTH.map(key => pvpNumber(compared.strength, key))].join(",") : "";
      text += "|" + strength + "|" + target;
    }
    const bytes = new TextEncoder().encode(text + `|${acknowledged ? 1 : 0}`);
    const maxBytes = Math.floor((PVP_CHUNKS - 1) * 64 / 3);
    if (!bytes.length || bytes.length > maxBytes) return;
    let checksum = 0, digits = "";
    for (const byte of bytes) {
      digits += String(byte).padStart(3, "0");
      checksum = (checksum * 31 + byte) % 65521;
    }
    const header = String(responseChannel).padStart(4, "0") + String(bytes.length).padStart(4, "0") + String(checksum).padStart(5, "0");
    pvpStates.set(responseChannel, { digits, header, length: bytes.length });
    while (pvpStates.size > 4) pvpStates.delete(pvpStates.keys().next().value);
    // The render worker can remain in a native synchronous loop and never
    // dispatch a BroadcastChannel callback. The page writes shared memory;
    // the worker reads it directly during SetFont, as CatQuest does for audio.
    if (pageContext && pvpSharedHeader && pvpSharedBytes) {
      const lane = (responseChannel - 1) % 8, offset = lane * 2;
      const packet = new TextEncoder().encode(header.padEnd(64, "0") + digits);
      Atomics.store(pvpSharedHeader, offset, 0);
      pvpSharedBytes.set(packet, lane * 16384);
      Atomics.store(pvpSharedHeader, offset + 1, packet.length);
      Atomics.store(pvpSharedHeader, offset, responseChannel);
    }
  };

  // Strict path parser: only CatQuest server tracks, everything else passes.
  const remoteFor = (pathname) => {
    let p = String(pathname);
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep the raw path
    }
    p = p
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/^(game|blocks)\//i, "");
    const block = p.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/i);
    if (block) p = p.slice(0, block.index);
    // Free-form NPC greetings are sent by the addon through marker files and
    // then opened as one of these fixed virtual slots. Keep the text in the
    // URL only after the runtime has reconstructed it; the game never sees a
    // long or user-controlled path in its manifest.
    const gossip = p.match(
      /^Interface\/AddOns\/CatQuest335_ServerVoices\/gossip\/(\d{1,3})\.ogg$/i,
    );
    if (gossip) {
      const slot = Number(gossip[1]), packed = gossipTexts.get(slot);
      if (!GOSSIP_PLACEHOLDER_SIZE || !packed || slot < 1 || slot > GOSSIP_AUDIO_SLOTS) return null;
      const firstSplit = packed.indexOf("\n");
      let title = firstSplit >= 0 ? packed.slice(0, firstSplit) : "NPC dialogue";
      let text = firstSplit >= 0 ? packed.slice(firstSplit + 1) : packed;
      let npcId = "";
      let npcGender = "";
      // CatQuest 3.3.5 sends an optional v2 header so the backend can pick
      // the voice for the actual NPC instead of using one generic voice.
      if (firstSplit >= 0 && packed.slice(0, firstSplit).startsWith("v2\t")) {
        const header = packed.slice(0, firstSplit).split("\t");
        npcId = /^\d{1,7}$/.test(header[1] || "") ? header[1] : "";
        npcGender = ["male", "female"].includes(header[2]) ? header[2] : "";
        if (/^\d{1,7}:[a-z]{2}[A-Z]{2}:[0-9a-f]{16}$/.test(header[3] || "")) gossipHeardKeys.set(slot, header[3]);
        const secondSplit = packed.indexOf("\n", firstSplit + 1);
        title = secondSplit >= 0 ? packed.slice(firstSplit + 1, secondSplit) : "NPC dialogue";
        text = secondSplit >= 0 ? packed.slice(secondSplit + 1) : "";
      }
      if (!text) return null;
      if (!/^https?:\/\//i.test(api)) return null;
      const npcParam = npcId ? `&npc_id=${npcId}` : "";
      const genderParam = npcGender ? `&npc_gender=${npcGender}` : "";
      const url = `${api}/api/v1/gossip?wait=${SERVER_WAIT_S}&client=${version}&locale=${GOSSIP_LOCALE}` +
        `${npcParam}${genderParam}&title=${encodeURIComponent(title.slice(0, 120))}` +
        `&text=${encodeURIComponent(text.slice(0, 5000))}${playerParam}`;
      return {
        key: url,
        url,
        quest: 0,
        type: "GOSSIP",
        locale: GOSSIP_LOCALE,
        size: GOSSIP_PLACEHOLDER_SIZE,
        placeholder: true,
        path: p,
        block: block
          ? { start: Number(block[2]) * Number(block[3]) * 1024, size: Number(block[3]) * 1024 }
          : null,
      };
    }
    // Books, notes and place lore: narrator tracks keyed by an 8-hex hash.
    const book = p.match(
      /^Interface\/AddOns\/CatQuest335_ServerVoices\/(?:([a-z]{4})\/)?Sounds\/b\/([0-9a-f]{8})(?:_([mf]))?\.ogg$/i,
    );
    if (book) {
      if (!/^https?:\/\//i.test(api)) return null;
      const locale = VOICE_LOCALES.find((l) => l.toLowerCase() === String(book[1] || "ruRU").toLowerCase());
      if (!locale) return null;
      const hash = book[2].toLowerCase(),
        variant = (book[3] || "").toLowerCase();
      const url = `${api}/api/v1/book/${hash}?wait=${SERVER_WAIT_S}&client=${version}&locale=${locale}&variant=${variant || "x"}`;
      return {
        key: url,
        url,
        hash,
        quest: 0,
        type: "BOOK",
        locale,
        size: declared.get(`book|${locale}|${hash}|${variant}`) || 0,
        placeholder: false,
        path: p,
        block: block
          ? { start: Number(block[2]) * Number(block[3]) * 1024, size: Number(block[3]) * 1024 }
          : null,
      };
    }
    // The voice locale is a path segment; a path without it means ruRU.
    let quest, type, rawLocale, m;
    if (
      (m = p.match(
        /^Interface\/AddOns\/CatQuest335_ServerVoices\/(?:([a-z]{4})\/)?Sounds\/q\/(\d{1,7})(_t)?(?:_n(\d{1,7}))?(?:_[mf])?\.ogg$/i,
      ))
    ) {
      rawLocale = m[1];
      quest = m[2];
      type = m[3] ? "COMPLETE" : "DETAIL";
    } else if (
      (m = p.match(
        /^Interface\/AddOns\/CatQuest\/Sounds\/(?:([a-z]{4})\/)?q(\d{1,7})_(DETAIL|PROGRESS|COMPLETE)\.ogg$/i,
      ))
    ) {
      rawLocale = m[1];
      quest = m[2];
      type = m[3].toUpperCase();
    } else return null;
    const locale = VOICE_LOCALES.find(
      (l) => l.toLowerCase() === String(rawLocale || "ruRU").toLowerCase(),
    );
    if (!locale) return null;
    if (!/^https?:\/\//i.test(api)) return null;
    const npcId = m[4] || "";
    const npcParam = npcId ? `&npc_id=${npcId}` : "";
    const url = `${api}/api/v1/voice/${quest}/${type}?wait=${SERVER_WAIT_S}&client=${version}&locale=${locale}${npcParam}${playerParam}`;
    return {
      key: url,
      url,
      quest: Number(quest),
      type,
      locale,
      size: declared.get(`${locale}|${Number(quest)}|${type}`) || 0,
      placeholder: placeholders.has(`${locale}|${Number(quest)}|${type}`),
      path: p,
      block: block
        ? {
            start: Number(block[2]) * Number(block[3]) * 1024,
            size: Number(block[3]) * 1024,
          }
        : null,
    };
  };

  // A small ready cache can outlive the general LRU. Both are byte-bounded;
  // an evicted result must be fetched again before acknowledging readiness.
  const cachedAudio = (key) => {
    const hit = audio.get(key);
    if (hit) return hit;
    for (const [slot, target] of readySignalKeys)
      if (target === key) {
        const bytes = readySignals.get(slot) || readShared(slot);
        if (bytes) return bytes;
      }
    return null;
  };
  // One full download per track, shared by every reader; only real audio is cached.
  const fetchAudio = (remote, explicitRequest = false) => {
    // Placeholder tracks are on-demand. A game retry/read must never create a
    // second HTTP request after an error; only the next explicit Listen click
    // (which calls prefetchTrack with explicitRequest=true) may do that.
    if (remote.placeholder && !explicitRequest && !AUTO_RETRY && !manualRequested.has(remote.key))
      return Promise.resolve(null);
    const hit = cachedAudio(remote.key);
    if (hit) {
      audio.delete(remote.key);
      audio.set(remote.key, hit);
      limitBytes(audio, AUDIO_CACHE_BYTES);
      return Promise.resolve(hit);
    }
    if (inflight.has(remote.key)) return inflight.get(remote.key);
    const now = Date.now();
    if (now < (retryAt.get(remote.key) || 0) ||
        now - (missedAt.get(remote.key) || 0) < MISS_BACKOFF_MS)
      return Promise.resolve(null);
    const started = Date.now();
    probe({
      type: "fetch-start",
      quest: remote.quest,
      kind: remote.type,
      locale: remote.locale,
      ok: remote.placeholder,
    });
    const job = (async () => {
      let res;
      if (pageContext || voiceChannel) res = await askBridge(remote.url,
        {quest:remote.quest,kind:remote.type,locale:remote.locale,path:remote.path});
      else {
        try {
          const r = await NativeFetch.call(globalThis, remote.url, {
            cache: "no-store",
          });
          res = {
            ok: r.ok,
            status: r.status,
            contentType: r.headers.get("Content-Type"),
            bytes: new Uint8Array(await r.arrayBuffer()),
          };
        } catch (error) {
          res = { ok: false, status: 502, error: String(error) };
        }
      }
      let bytes = res.bytes instanceof Uint8Array ? res.bytes : null;
      if (!bytes && typeof res.body64 === "string") bytes = decode64(res.body64);
      const good =
        res.status === 200 && isAudio(res.contentType) && !!bytes?.length;
      probe({
        type: "fetch-done",
        quest: remote.quest,
        kind: remote.type,
        locale: remote.locale,
        status: res.status || 0,
        bytes: bytes ? bytes.length : 0,
        ms: Date.now() - started,
        ok: good,
        error: res.error || (good ? "" : String(res.contentType || "")),
      });
      if (!good) {
        missedAt.set(remote.key, Date.now());
        if (res.terminal) {
          // missing_text is a durable catalog state, not a transient HTTP
          // miss.  Keep the item out of the network retry loop until the
          // next addon/manifest update brings the text and track.
          manualRequested.delete(remote.key);
          retryAt.set(remote.key, Date.now() + 24 * 60 * 60 * 1000);
          probe({type:"missing-text", quest:remote.quest, kind:remote.type, locale:remote.locale,
            status:res.status, ok:false, error:res.error || "text is not in the catalog"});
          return null;
        }
        const retrySeconds = Number(res.retryAfter || 0);
        manualRequested.delete(remote.key);
        retryAt.set(remote.key, Date.now() +
          (Number.isFinite(retrySeconds) && retrySeconds > 0
            ? Math.min(3600, retrySeconds) * 1000
            : MISS_BACKOFF_MS));
        if (missedAt.size > 200) missedAt.delete(missedAt.keys().next().value);
        return null;
      }
      missedAt.delete(remote.key);
      retryAt.delete(remote.key);
      originalAudio.delete(remote.key);
      originalAudio.set(remote.key,bytes);
      limitBytes(originalAudio,AUDIO_CACHE_BYTES);
      if (!AUTO_RETRY) manualRequested.delete(remote.key);
      return store(remote, bytes);
    })().finally(() => inflight.delete(remote.key));
    inflight.set(remote.key, job);
    return job;
  };

  const prefetchRemote = (quest, type, locale) => {
    if (!VOICE_LOCALES.includes(locale) || !Number.isInteger(quest) || quest <= 0 || quest >= 1e7)
      return null;
    const suffix = type === "COMPLETE" ? "_t" : "";
    return remoteFor(`${REMOTE_FOLDER}/${locale}/Sounds/q/${quest}${suffix}.ogg`);
  };
  const prefetchBookRemote = (hash, variant, locale = voiceLocale) => {
    if (!/^[0-9a-f]{8}$/i.test(hash) || !["", "_m", "_f"].includes(variant)) return null;
    if (!VOICE_LOCALES.includes(locale)) return null;
    return remoteFor(`${REMOTE_FOLDER}/${locale}/Sounds/b/${hash.toLowerCase()}${variant}.ogg`);
  };
  const prefetchTrack = (slot, remote, meta) => {
    traceMeta.set(slot, meta);
    probe({type:"prefetch-received",...meta,slot,path:remote?.path});
    if (!remote) {
      readySignals.set(slot, null);
      probe({ type: "prefetch", ...meta, slot, status: 0, ok: false, error: "track path unavailable" });
      return;
    }
    const jobKey = `${slot}|${remote.key}`;
    if (readySignalKeys.get(slot) === remote.key && readySignals.get(slot)) {
      publishShared(slot, readySignals.get(slot), readySignalDurations.get(slot));
      return;
    }
    if (!pageContext && sharedHeader) {
      // Native pthread loops need not yield to incoming JS messages. Send the
      // work to the page, then read its shared-memory result synchronously.
      readySignalKeys.set(slot, remote.key);
      sharedRequests.set(slot, remote);
      post({kind:"prefetch-start", slot, path:remote.path});
      probe({type:"prefetch-sent", ...meta, slot});
      return;
    }
    if (prefetchJobs.has(jobKey)) return;
    readySignalKeys.set(slot, remote.key);
    readySignals.set(slot, null);
    readySignalDurations.delete(slot);
    const retry = (attempt) => {
      manualRequested.add(remote.key);
      const job = fetchAudio(remote, true).then((bytes) => {
        if (readySignalKeys.get(slot) !== remote.key) {
          return;
        }
        if (bytes) {
          // Keep the OGG in the bounded cache so the next explicit click can
          // hand it to the game without another network request.
          pinReady(slot, bytes);
          const seconds = oggSeconds(bytes);
          if (seconds > 0) readySignalDurations.set(slot, seconds);
          publishShared(slot, bytes, seconds);
          post({ kind: "ready-signal", slot, seconds });
          probe({ type: "prefetch", ...meta, slot, status: 200, bytes: bytes.length, ok: true });
          return;
        }
        if (AUTO_RETRY && attempt < MAX_AUTO_RETRIES) {
          probe({type:"prefetch-retry",...meta,slot,attempt:attempt+1,ms:5000});
          setTimeout(() => retry(attempt + 1), Math.max(5000,
            (retryAt.get(remote.key) || Date.now()) - Date.now()));
        } else {
          manualRequested.delete(remote.key);
          probe({ type: "prefetch", ...meta, slot, status: 202, ok: false, error: "not ready; retry on next click" });
        }
      }).catch((error) => {
        if (AUTO_RETRY && attempt < MAX_AUTO_RETRIES)
          setTimeout(() => retry(attempt + 1), Math.max(5000,
            (retryAt.get(remote.key) || Date.now()) - Date.now()));
        else {
          manualRequested.delete(remote.key);
          probe({ type: "prefetch", ...meta, slot, status: 502, ok: false, error: String(error) });
        }
      }).finally(() => prefetchJobs.delete(jobKey));
      prefetchJobs.set(jobKey, job);
    };
    retry(0);
  };
  const prefetchVoice = (slot, quest, type, locale) =>
    prefetchTrack(slot, prefetchRemote(quest, type, locale), { quest, kind: type, locale });
  const prefetchBook = (slot, hash, variant) =>
    prefetchTrack(slot, prefetchBookRemote(hash, variant), { quest: 0, kind: "BOOK", locale: voiceLocale, hash });
  const prefetchGossip = (slot, audioSlot) => {
    const path = `${REMOTE_FOLDER}/gossip/${audioSlot}.ogg`;
    const remote = remoteFor(path);
    if (!remote) {
      // The kind-10 prefetch marker can arrive before the kind-4 text frames
      // have been reconstructed in the other overlay context. Do not turn
      // that harmless ordering race into a permanent waiting item.
      pendingGossipPrefetch.set(audioSlot, slot);
      probe({ type: "gossip-waiting-text", quest: 0, kind: "GOSSIP", locale: GOSSIP_LOCALE,
        slot, gossipSlot: audioSlot, ok: false, error: "text not reconstructed yet" });
      return;
    }
    prefetchTrack(slot, remote,
      { quest: 0, kind: "GOSSIP", locale: GOSSIP_LOCALE, gossipSlot: audioSlot });
  };

  const slice = (bytes, remote, rangeHeader) => {
    // Delivering a normal file consumes its pending demand too. A previous
    // synchronous miss may have been followed by an async cache fill; leaving
    // that entry here lets a later poll replay audio already handed to WoW.
    waitingDemand.delete(remote.key);
    let start = 0,
      end = bytes.length,
      status = 200;
    if (remote.block) {
      start = remote.block.start;
      end = Math.min(bytes.length, start + remote.block.size);
    }
    const m = rangeHeader && /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(bytes.length, Number(m[2]) + 1) : bytes.length;
      status = 206;
    }
    start = Math.min(start, bytes.length);
    end = Math.max(start, end);
    return {
      bytes: bytes.slice(start, end),
      status,
      range: status === 206 ? `bytes ${start}-${end - 1}/${bytes.length}` : "",
    };
  };

  // Place lore heard: the game read its track. SavedVariables are lost on
  // F5, so the bridge keeps the list and gives it back in Bridge.lua; else
  // the place the player logs in at is read again on every login.
  const heardPosted = new Set();
  const noteRead = (via, remote, sync) => {
    lastCatQuestAt = Date.now();
    // Core retries its current item before polling. Poll only for that file,
    // never for an abandoned older request left in the browser's queue.
    pollTargetKey = remote.key;
    if (remote.type === "BOOK" && remote.hash && !heardPosted.has(remote.hash)) {
      heardPosted.add(remote.hash);
      post({ kind: "place-heard", hash: remote.hash });
    }
    const cached = !!cachedAudio(remote.key);
    probeOnce(`${via}|${remote.key}|${cached}`, {
      type: "read",
      via,
      sync,
      quest: remote.quest,
      kind: remote.type,
      locale: remote.locale,
      cached,
      path: remote.path,
    });
  };
  const noteUnmatched = (via, path) => {
    if (!/catquest/i.test(path)) return;
    probeOnce(`unmatched|${path}`, { type: "read-unmatched", via, path });
  };

  // Server tracks become ordinary files in the game's manifest: the game
  // only reads files it knows, and it needs their exact size.
  // Only the page constructs this large directory. Pthreads share its UTF-8
  // bytes rather than retaining hundreds of thousands of strings each.
  const remoteLines = sharedManifest || (!voiceEnabled && !pvpEnabled)
    ? {push(){},length:sharedManifest?.remoteCount || 0} : [];
  for (const [locale, tracks] of Object.entries(remoteTracks || {})) {
    if (!VOICE_LOCALES.includes(locale) || !Array.isArray(tracks)) continue;
    for (const track of tracks) {
      const [quest, type, size] = Array.isArray(track) ? track : [];
      if (!Number.isInteger(quest) || !Number.isInteger(size) || size <= 0) continue;
      if (type !== "DETAIL" && type !== "COMPLETE") continue;
      declared.set(`${locale}|${quest}|${type}`, size);
      readyTrackCount++;
      remoteLines.push(
        `${size}\t${REMOTE_FOLDER}/${locale}/Sounds/q/${quest}${type === "COMPLETE" ? "_t" : ""}.ogg`,
      );
    }
  }
  // Book and place tracks are ordinary files of the selected voice locale.
  for (const track of Array.isArray(remoteBooks) ? remoteBooks : []) {
    const [hash, variant, size] = Array.isArray(track) ? track : [];
    if (!/^[0-9a-f]{8}$/.test(hash) || !["", "m", "f"].includes(variant)) continue;
    if (!Number.isInteger(size) || size <= 0) continue;
    declared.set(`book|${voiceLocale}|${hash}|${variant}`, size);
    remoteLines.push(`${size}\t${REMOTE_FOLDER}/${voiceLocale}/Sounds/b/${hash}${variant ? "_" + variant : ""}.ogg`);
  }
  const bookCount = Array.isArray(remoteBooks) ? remoteBooks.length : 0;

  // Fixed virtual files for free-form NPC gossip. Their content is supplied
  // just before playback through gossip-msg marker files and is padded to the
  // same placeholder size as other on-demand tracks.
  if (GOSSIP_PLACEHOLDER_SIZE) {
    for (let slot = 1; slot <= GOSSIP_AUDIO_SLOTS; slot++)
      remoteLines.push(`${GOSSIP_PLACEHOLDER_SIZE}\t${REMOTE_FOLDER}/gossip/${slot}.ogg`);
  }

  // On-demand voicing: quests with text but no track yet are listed with a
  // placeholder size. Reading one asks the server to generate it; the real
  // OGG is padded to the placeholder size before the game sees it.
  const demand = remoteDemand && typeof remoteDemand === "object" ? remoteDemand : {};
  if (
    VOICE_LOCALES.includes(demand.locale) &&
    Number.isInteger(demand.size) && demand.size > 0 &&
    Array.isArray(demand.tracks)
  ) {
    for (const track of demand.tracks) {
      const [quest, type] = Array.isArray(track) ? track : [];
      const key = `${demand.locale}|${quest}|${type}`;
      if (!Number.isInteger(quest) || declared.has(key)) continue;
      if (type !== "DETAIL" && type !== "COMPLETE") continue;
      declared.set(key, demand.size);
      placeholders.add(key);
      remoteLines.push(
        `${demand.size}\t${REMOTE_FOLDER}/${demand.locale}/Sounds/q/${quest}${type === "COMPLETE" ? "_t" : ""}.ogg`,
      );
    }
  }
  if (voiceEnabled && readyFontEnabled && !sharedManifest) {
    const addFont = (path) => { remoteLines.push(`${readyFontBytes.length}\t${REMOTE_FOLDER}/ready/${path}.ttf`); readyFontLines++; };
    for (const [quest, type] of Array.isArray(demand.tracks) ? demand.tracks : [])
      if (Number.isInteger(quest) && ["DETAIL", "COMPLETE"].includes(type))
        for (let n = 1; n <= READY_ALIASES; n++) addFont(`${demand.locale}/q/${quest}_${type}/${n}`);
    if (GOSSIP_PLACEHOLDER_SIZE)
      for (let slot = 1; slot <= GOSSIP_AUDIO_SLOTS; slot++)
        for (let n = 1; n <= READY_ALIASES; n++) addFont(`gossip/${slot}/${n}`);
    for (let n = 1; n <= 2048; n++) addFont(`poll/${n}`);
    // A readiness signal is a small local font lookup. It never performs a
    // network read: the worker returns the font only after async prefetch has
    // filled its audio cache for the corresponding slot.
    for (let n = 1; n <= READY_SIGNAL_SLOTS; n++) {
      remoteLines.push(`${readyFontBytes.length}\t${REMOTE_FOLDER}/ready-signal/${n}.ttf`);
      remoteLines.push(`${readyFontBytes.length}\tInterface/AddOns/CatQuest/r/${n}.ttf`);
      for (let alias = 1; alias <= 16; alias++) {
        remoteLines.push(`${readyFontBytes.length}\t${REMOTE_FOLDER}/ready-signal/${n}/${alias}.ttf`);
        remoteLines.push(`${readyFontBytes.length}\tInterface/AddOns/CatQuest/r/${n}/${alias}.ttf`);
      }
    }
  }
  // PvPMeter's live reply channel. The files are tiny virtual fonts whose
  // four glyph advances carry decimal digits; their content is supplied by
  // the BroadcastChannel after the signed /api/v1/pvp request completes.
  if (pvpFontEnabled && !sharedManifest) {
    for (let channel = 1; channel <= PVP_CHANNELS; channel++)
      for (let position = 1; position <= PVP_CHUNKS; position++)
        for (let alias = 1; alias <= (position === 1 ? PVP_ALIASES : 1); alias++)
          remoteLines.push(`${pvpFontBytes.length}\t${REMOTE_FOLDER}/pvp2/${channel}/${position}/${alias}.ttf`);
  }
  // Language markers: the addon "plays" lang/<locale>.ogg at login and on
  // /cq lang, which tells the extension its voice language (a 3.3.5 addon has
  // no other way to send data out). Each marker is a 0.2 s silent OGG.
  const SILENT_OGG = decode64("T2dnUwACAAAAAAAAAAC9XsMQAAAAADftlNABHgF2b3JiaXMAAAAAASJWAAAAAAAAwF0AAAAAAACqAU9nZ1MAAAAAAAAAAAAAvV7DEAEAAADQ970wDj////////////////+aA3ZvcmJpcwwAAABMYXZmNjIuMy4xMDABAAAAHwAAAGVuY29kZXI9TGF2YzYyLjExLjEwMCBsaWJ2b3JiaXMBBXZvcmJpcyJCQ1YBAAgAAIAgChnGgNCQVQAAEAAAQohGxlCnlASXgoUQR8RQh5DzUGrpIHhKYcmY9BRrEEII33vPvffeeyA0ZBUAAAQAQBgFDmLgMQlCCKEYxQlRnCkIQghhOQmWch46CUL3IIQQLufecu699x4IDVkFAAACADAIIYQQQgghhBBCCimlFFKKKaaYYsoxxxxzzDHIIIMMOuikk04yqaSTjjLJqKPUWkotxRRTbLnFWGutNefca1DKGGOMMcYYY4wxxhhjjDHGCEJDVgEAIAAAhEEGGWQQQgghhRRSiimmHHPMMceA0JBVAAAgAIAAAAAAR5EUyZEcyZEkSbIkS9Ikz/Isz/IsTxM1UVNFVXVV27V925d923d12bd92XZ1WZdlWXdtW5d1V9d1Xdd1Xdd1Xdd1Xdd1Xdd1IDRkFQAgAQCgIzmOIzmOIzmSIymSAoSGrAIAZAAABADgKI7iOJIjOZZjSZakSZrlWZ7laZ4maqIHhIasAgAAAQAEAAAAAACgKIriKI4jSZalaZrnqZ4oiqaqqqJpqqqqmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmkBoyCoAQAIAQMdxHMdRHMdxHMmRJAkIDVkFAMgAAAgAwFAUR5Ecy7EkzdIsz/I00TM9V5RN3dRVGwgNWQUAAAIACAAAAAAAwPEcz/EcT/Ikz/Icz/EkT9I0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdOA0JBVAAACAAAgiEKGMSA0ZBUAAAQAgBCikTHUKSXBpWAhxBEx1CHkPJRaOgieUlgyJj3FGoQQwvfec++99x4IDVkFAAABABBGgYMYeEyCEEIoRnFCFGcKghBCWE6CpZyHToLQPQghhMu5t5x7770HQkNWAQCAAAAMQgghhBBCCCGEkEJKKYWUYooppphyzDHHHHMMMsgggw466aSTTCrppKNMMuootZZSSzHFFFtuMdZaa8059xqUMsYYY4wxxhhjjDHGGGOMMYLQkFUAAAgAAGGQQQYZhBBCSCGFlGKKKcccc8wxIDRkFQAACAAgAAAAwFEkRXIkR3IkSZIsyZI0ybM8y7M8y9NETdRUUVVd1XZt3/Zl3/ZdXfZtX7ZdXdZlWdZd29Zl3dV1Xdd1Xdd1Xdd1Xdd1Xdd1HQgNWQUASAAA6EiO40iO40iO5EiKpAChIasAABkAAAEAOIqjOI7kSI7lWJIlaZJmeZZneZqniZroAaEhqwAAQAAAAQAAAAAAKIqiOIrjSJJlaZrmeaoniqKpqqpomqqqqqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmqZpmiYQGrIKAJAAANBxHMdxFMdxHEdyJEkCQkNWAQAyAAACADAUxVEkx3IsSbM0y7M8TfRMzxVlUzd11QZCQ1YBAIAAAAIAAAAAAHA8x3M8x5M8ybM8x3M8yZM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0TdM0IDRkJQAABACAIMe0gyQJhKCC5BnEHMSkGYWgguQ6BiXF5CGnoGLkOcmYQeSC0kWmIggNWREARAEAAMYgxhBzyDknpZMUOeekdFIaCKGljlJnqbRaYswoldpSrQ2EjlJILaNUYi2tdtRKrSW2AgAAAhwAAAIshEJDVgQAUQAAhDFIKaQUYow5yBxEjDHoGGSGMQYhc05BxxyFVCoHHXVQUsMYc45BqKCDVDpHlYNQUkedAACAAAcAgAALodCQFQFAnACAQZI0zdI0z7M0z/M8UVRVTxRV1RI90/RMU1U901RVUzVlV1RNWbY80TQ901RVzzRVVTRV2TVN1XU9VbVl01V1WXRV3XZt2bddWRZuT1VlW1RdWzdVV9ZVWbZ9V7ZtXxJFVRVV1XU9VXVd1XV123RdXfdUVXZN15Vl03Vt2XVlW1dlWfg1VZVl03Vt2XRd2XZlV7dVWdZt0XV9XZVl4Tdl2fdlW9d9WbeVYXRd21dlWfdNWRZ+2ZaF3dV1X5hEUVU9VZVdUVVd13RdW1dd17Y11ZRd03Vt2VRdWVZlWfddV9Z1TVVl2ZRl2zZdV5ZVWfZ1V5Z1W3RdXTdlWfhVV9Z1V7eNY7ZtXxhdV/dNWdZ9VZZ1X9Z1YZh129c1VdV9U3Z94XRlXdh93xhmXReOz3V9X5Vt4Vhl2fh14ReWW9eF33NdX1dt2RhW2TaG3feNYfZ941h12xhmWze6uk4YfmE4bt84qrYtdHVbWF7dNurGT7iN36ipqq+brmv8piz7uqzbwnD7vnJ8ruv7qiwbvyrbwm/runLsvk/5XNcXVlkWhtWWhWHWdWHZhWGp2royvLpvHK+tK8PtC43fV4aqbRvLq9vCMPu28NvCbxy7sTMGAAAMOAAABJhQBgoNWREAxAkAWCTJ8yzLEkXLskRRNEVVFUVRVS1NM01N80xT0zzTNE1TdUXTVF1L00xT8zTT1DzNNE3VdFXTNGVTNE3XNVXTdkVVlWXVlWVZdV1dFk3TlUXVdGXTVF1ZdV1XVl1XliVNM03N80xT8zzTNFXTlU1TdV3L81RT80TT9URRVVVTVV1TVWVX8zxT9URPNT1RVFXTNWXVVFVZNlXTlk1TlWXTVW3ZVWVXll3Ztk1VlWVTNV3ZdF3Xdl3Xdl3ZFXZJ00xT8zzT1DxPNU1TdV1TVV3Z8jzV9ERRVTVPNFVVVV3XNFVXtjzPVD1RVFVN1FTTdF1ZVlVTVkXVtGVVVXXZNFVZdmXZtl3VdWVTVV3ZVF1ZNlVTdl1XtrmyKqueacqyqaq2bKqq7Mq2beuu6+q2qJqya5qqbKuqqruya+u+LMu2LKqq65quKsumqsq2LMu6Lsu2sKuua9um6sq6K8t0WbVd3/Ztuuq6tq/Krq+7smzrru3qsm7bvu+ZpiybqinbpqrKsiy7tm3Lsi+Mpunapqvasqm6su26rq7LsmzbomnKsqm6rm2qpizLsmz7sizbturKuuzasu27rizbsm0Lu+wKs6+6sq27sm0Lq6vatuzbPltXdVUAAMCAAwBAgAlloNCQlQBAFAAAYAxjjEFolHLOOQiNUs45ByFzDkIIqWTOQQihpMw5CKWklDkHoZSUQgilpNRaCKGUlForAACgwAEAIMAGTYnFAQoNWQkApAIAGBxH00zTdWXZGBbLEkVVlWXbNobFskRRVWXZtoVjE0VVlWXb1nU0UVRVWbZt3VeOU1Vl2bZ9XTgyVVWWbVvXfSNVlm1b14WhkirLtm3rvlFJtm1dN4bjqCTbtu77vnEs8YWhsCyV8JVfOCqBAADwBAcAoAIbVkc4KRoLLDRkJQCQAQAAGKSUUUopo5RSSinGlFKMCQAAGHAAAAgwoQwUGrIiAIgCAACcc84555xzzjnnnHPOOeecc8455xhjjDHGGGOMMcYYY4wxxhhjjDHGGGOMMcYYY4wxxgQA7EQ4AOxEWAiFhqwEAMIBAACEFIKSUimllBI556SUUkoppZTIQQillFJKKaVE0kkppZRSSimlcVBKKaWUUkopoZRSSimllFJKCaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSgEAJg8OAFAJNs6wknRWOBpcaMhKACA3AABQijnGJJSQSkglhBBK5RiEzkkJKbVWQgqthAo6aJ2jkFJLrZWUSkmZhBBCKKGEUlopJbVSMgihhFBKCCGlUkoJoWVQQgollJRSSS20VErJIIRQWgmpldRaCiWVlEEpqYSSUiqttZRKSq2D0lIprbXWSkohlZZSB6WkllIppbUWSmuttU5SKS2k1lJrrZVWSimdpZRKSa21llprKaVWQimttNJaKSW11lJrLZXUWkutpdZSa62l1kopJaWWWmuttZZaKim1lEIppZWSQmqppdZKKi2E0FJJpZVWWmsppZRKKCWVlFoqqbWWUmilhdJKSSWllkoqKaXUUiqhlBJSKqGV1FJrqaWWSiottdRSK6mUlkpKqRQAAHTgAAAQYESlhdhpxpVH4IhChgkoAAAQBAAYiJCZQKAACgxkAMABQoIUAFBYYChd6IIQIkgXQRYPXDhx44kbTujQBgAYiJCZAKEYIiRkA8AERYV0ALC4wChd6IIQIkgXQRYPXDhx44kbTujQAgEAAAAAAAIAHwAABwYQEdFchsYGR4fHB0iICAAAAAAAAAAAAAAAgE9nZ1MABDoRAAAAAAAAvV7DEAIAAAB2cKptCgEBAQEBAQEBAQEAAAAAAAAAAAAA");
  const announced = new Set();
  // Dedicated frame slots match the readiness slot. Headers cannot collide
  // with NPC text or be reused after only sixteen requests in one session.
  // Readiness/prefetch probes are deliberately disabled in the low-latency
  // transport. The old table expanded to ~180k virtual files and was a major
  // source of memory pressure in the game tab.
  for (let slot = 1; slot <= (sharedManifest || !voiceEnabled || !readyFontEnabled ? 0 : READY_SIGNAL_SLOTS); slot++)
    for (let pos = 0; pos < PREFETCH_NIBBLES; pos++)
      for (let n = 0; n < 16; n++)
        remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/prefetch/${slot}/${pos}/${n.toString(16)}.ogg`);
  for (let slot = 1; slot <= GOSSIP_AUDIO_SLOTS; slot++)
    remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/heard/gossip/${slot}.ogg`);
  // lang/<locale>.ogg: the language the addon runs with (played at login);
  // lang/set/<locale|auto>.ogg: the player just chose it (/cq lang, options).
  for (const locale of VOICE_LOCALES) {
    remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/lang/${locale}.ogg`);
    remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/lang/set/${locale}.ogg`);
  }
  remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/lang/set/auto.ogg`);
  // ui/<ruRU|enUS|auto>.ogg: the player chose the addon's interface language.
  const UI_LOCALES = ["ruRU", "enUS", "auto"];
  for (const ui of UI_LOCALES) remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/ui/${ui}.ogg`);
  // who/<slot>/<position>/<0-f>.ogg: who plays (realm, name, GUID), half a
  // byte per file (CatQuest's SendBytes: character, Lua errors and PvPMeter
  // reports). The game reads a file once per page load, so each message takes
  // the next one. Manual PvPMeter uploads can span several batches.
  const WHO_SLOTS = 8, WHO_NIBBLES = 512;
  for (let slot = 1; slot <= (sharedManifest || (!voiceEnabled && !pvpEnabled) ? 0 : WHO_SLOTS); slot++)
    for (let pos = 0; pos < WHO_NIBBLES; pos++)
      for (let n = 0; n < 16; n++)
        remoteLines.push(`${SILENT_OGG.length}	${REMOTE_FOLDER}/who/${slot}/${pos}/${n.toString(16)}.ogg`);
  // PvPMeter reports use a dedicated namespace. Keeping these files outside
  // CatQuest's who pool prevents the game/browser file cache from reusing a
  // character or error marker for a later PvP report.
  const PVP_MARKER_SLOTS = 8, PVP_MARKER_NIBBLES = 512;
  for (let slot = 1; slot <= (sharedManifest || !pvpEnabled || pvpFileMode ? 0 : PVP_MARKER_SLOTS); slot++)
    for (let pos = 0; pos < PVP_MARKER_NIBBLES; pos++)
      for (let n = 0; n < 16; n++)
        remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/pvp-msg/${slot}/${pos}/${n.toString(16)}.ogg`);
  // gossip-msg/<slot>/<position>/<0-f>.ogg: free-form NPC greeting frames.
  // Separate slots keep the character/error marker pool independent.
  for (let slot = 1; slot <= (sharedManifest || !voiceEnabled ? 0 : GOSSIP_MARKER_SLOTS); slot++)
    for (let pos = 0; pos < GOSSIP_MARKER_NIBBLES; pos++)
      for (let n = 0; n < 16; n++)
        remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/gossip-msg/${slot}/${pos}/${n.toString(16)}.ogg`);
  // places/reset.ogg: /cq lore reset, forget the places heard.
  // Explicit messages use a separate pool; no text is treated as NPC speech.
  for (let slot = 1; slot <= (sharedManifest || !voiceEnabled ? 0 : CONTACT_SLOTS); slot++)
    for (let pos = 0; pos < GOSSIP_MARKER_NIBBLES; pos++)
      for (let n = 0; n < 16; n++)
        remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/contact/${slot}/${pos}/${n.toString(16)}.ogg`);
  remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/places/reset.ogg`);
  // poll.ogg: how a track voiced on demand reaches the game. On Lasthavens
  // PlaySoundFile reports success before the file is read, and a read that
  // waits for the server (10-30 s) makes the game drop the sound. So the first
  // read of a quest only starts the job; while anything is being voiced the
  // addon "plays" poll.ogg every few seconds, and the first read after a track
  // is ready gets that track, once. Otherwise poll.ogg is missing.
  const pollSize = Number.isInteger(demand.size) && demand.size > 0 ? demand.size : 0;
  // poll/<n>.ogg: the game caches a played sound by its file name, so every
  // poll uses a new name (the addon counts n up and wraps at POLL_SLOTS).
  const POLL_SLOTS = 2048;
  if (pollSize && !sharedManifest && readyFontEnabled)
    for (let n = 1; n <= POLL_SLOTS; n++) remoteLines.push(`${pollSize}\t${REMOTE_FOLDER}/poll/${n}.ogg`);
  // Experiment: probe/yes.tga is a real 1x1 TGA, probe/no.tga is listed but
  // answers "missing" (probe/none.tga is not listed at all). /cq probe tex in
  // the addon shows what SetTexture returns for each.
  const PROBE_TGA = new Uint8Array([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 32, 8, 255, 255, 255, 255]);
  remoteLines.push(`${PROBE_TGA.length}\t${REMOTE_FOLDER}/probe/yes.tga`);
  remoteLines.push(`${PROBE_TGA.length}\t${REMOTE_FOLDER}/probe/no.tga`);
  const probeFor = (path) => {
    const m = /CatQuest335_ServerVoices\/probe\/(yes|no)\.tga(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    return m ? { yes: m[1].toLowerCase() === "yes" } : null;
  };
  // 32 small stage markers per slot, shared in the manifest across workers.
  for (let slot = 1; slot <= (sharedManifest || !voiceEnabled || !readyFontEnabled ? 0 : READY_SIGNAL_SLOTS); slot++)
    for (let stage = 1; stage <= CLIENT_TRACE_STAGES; stage++)
      remoteLines.push(`${SILENT_OGG.length}\t${REMOTE_FOLDER}/trace/${slot}/${stage}.ogg`);
  const markerCount = (readyFontEnabled ? READY_SIGNAL_SLOTS * CLIENT_TRACE_STAGES : 0) +
    VOICE_LOCALES.length * 2 + 2 + UI_LOCALES.length + WHO_SLOTS * WHO_NIBBLES * 16 +
    (pvpEnabled && !pvpFileMode ? PVP_MARKER_SLOTS * PVP_MARKER_NIBBLES * 16 : 0) +
    (GOSSIP_MARKER_SLOTS + CONTACT_SLOTS) * GOSSIP_MARKER_NIBBLES * 16 +
     (readyFontEnabled ? READY_SIGNAL_SLOTS * PREFETCH_NIBBLES * 16 : 0) +
     (pollSize && readyFontEnabled ? POLL_SLOTS : 0) +
     (pvpFontEnabled ? PVP_CHANNELS * (PVP_CHUNKS + PVP_ALIASES - 1) : 0) +
     2 + readyFontLines + GOSSIP_AUDIO_SLOTS;


  const waitingDemand = new Map(); // key -> remote, oldest first
  // The answer for each poll file, kept: one play reads the file more than
  // once (whole, again, by blocks) and must always get the same bytes.
  const pollAnswers = new Map(); // n -> { bytes, at }
  // Until when the last handed track plays: the addon does not know it is
  // playing, so the next ready track waits here and they never overlap.
  let pollBusyUntil = 0;
  // Length of an Ogg Vorbis track: last granule position / sample rate.
  const oggSeconds = (bytes) => {
    try {
      if (bytes[0] !== 0x4f || bytes[1] !== 0x67 || bytes[2] !== 0x67 || bytes[3] !== 0x53) return 0;
      const body = 27 + bytes[26];
      if (bytes[body] !== 1) return 0;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const rate = view.getUint32(body + 12, true);
      for (let at = bytes.length - 27; at >= 0; at--) {
        if (bytes[at] === 0x4f && bytes[at + 1] === 0x67 && bytes[at + 2] === 0x67 && bytes[at + 3] === 0x53) {
          const granule = view.getUint32(at + 6, true) + view.getUint32(at + 10, true) * 2 ** 32;
          return rate > 0 && granule > 0 && granule < 2 ** 52 ? granule / rate : 0;
        }
      }
    } catch {
      // not an OGG: unknown length
    }
    return 0;
  };
  const pollFor = (path) => {
    const m = /CatQuest335_ServerVoices\/poll\/(\d{1,5})\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (!m || !pollSize) return null;
    const n = Number(m[1]);
    if (n < 1 || n > POLL_SLOTS) return null;
    return {
      key: "poll",
      n,
      size: pollSize,
      block: m[2] ? { start: Number(m[3]) * Number(m[4]) * 1024, size: Number(m[4]) * 1024 } : null,
    };
  };
  // A tiny real font provides a synchronous acknowledgement to Lua through
  // GetFont. Unlike PlaySoundFile/SetTexture return values, this distinguishes
  // an actual file from a miss on the target 3.3.5 client. Its glyph advances
  // carry the exact audio duration, so the next queued line cannot start early.
  const readinessFor = (path) => {
    let decoded;
    try { decoded = decodeURIComponent(String(path)).replace(/\\/g, "/"); } catch { return null; }
    const block = decoded.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/i);
    const blockInfo = block
      ? { start: Number(block[2]) * Number(block[3]) * 1024, size: Number(block[3]) * 1024 }
      : null;
    if (block) decoded = decoded.slice(0, block.index);
    let signal = decoded.match(/CatQuest335_ServerVoices\/ready-signal\/(\d{1,4})(?:\/([1-9]|1[0-6]))?\.ttf$/i);
    if (!signal) signal = decoded.match(/Interface\/AddOns\/CatQuest\/r\/(\d{1,4})(?:\/([1-9]|1[0-6]))?\.ttf$/i);
    if (signal && Number(signal[1]) >= 1 && Number(signal[1]) <= READY_SIGNAL_SLOTS)
      return { signal: Number(signal[1]), block: blockInfo };
    if (!readyFontEnabled) return null;
    let m = /CatQuest335_ServerVoices\/ready\/([a-z]{4})\/q\/(\d{1,7})_(DETAIL|COMPLETE)\/([1-4])\.ttf$/i.exec(decoded);
    if (m) return { target: `${REMOTE_FOLDER}/${m[1]}/Sounds/q/${m[2]}${m[3].toUpperCase() === "COMPLETE" ? "_t" : ""}.ogg`, block: blockInfo };
    m = /CatQuest335_ServerVoices\/ready\/gossip\/(\d{1,3})\/([1-4])\.ttf$/i.exec(decoded);
    if (m && +m[1] > 0 && +m[1] <= GOSSIP_AUDIO_SLOTS) return { target: `${REMOTE_FOLDER}/gossip/${m[1]}.ogg`, block: blockInfo };
    m = /CatQuest335_ServerVoices\/ready\/poll\/(\d{1,4})\.ttf$/i.exec(decoded);
    return m && +m[1] > 0 && +m[1] <= POLL_SLOTS ? { poll: +m[1], block: blockInfo } : null;
  };
  const pvpFor = (path) => {
    let decoded;
    try { decoded = decodeURIComponent(String(path)).replace(/\\/g, "/"); } catch { return null; }
    const block = decoded.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/i);
    const blockInfo = block
      ? { start: Number(block[2]) * Number(block[3]) * 1024, size: Number(block[3]) * 1024 }
      : null;
    if (block) decoded = decoded.slice(0, block.index);
    const match = /CatQuest335_ServerVoices\/pvp2\/(\d{1,3})\/(\d{1,3})\/(\d{1,2})\.ttf$/i.exec(decoded);
    if (!match) return null;
    const channel = Number(match[1]), position = Number(match[2]), alias = Number(match[3]);
    return channel >= 1 && channel <= PVP_CHANNELS && position >= 1 && position <= PVP_CHUNKS &&
      alias >= 1 && alias <= (position === 1 ? PVP_ALIASES : 1) ? { pvp: true, channel, position, alias, block: blockInfo } : null;
  };
  const fontForDigits = (digits, info = readinessFont, template = readyFontBytes) => {
    if (!template || !new RegExp(`^\\d{${info.glyph_offsets.length}}$`).test(String(digits))) return null;
    const out = template.slice(), view = new DataView(out.buffer);
    info.glyph_offsets.forEach((at, i) => view.setUint16(at, (Number(digits[i]) + 1) * info.units_per_em, false));
    const sum = (start, size) => {
      let result = 0;
      for (let at = start; at < start + size; at += 4) result = (result + view.getUint32(at, false)) >>> 0;
      return result;
    };
    view.setUint32(info.hmtx_checksum_offset, sum(info.hmtx_offset, info.hmtx_length), false);
    view.setUint32(info.head_adjustment_offset, 0, false);
    view.setUint32(info.head_adjustment_offset, (0xb1b0afba - sum(0, out.length)) >>> 0, false);
    return out;
  };
  const readyFontForDuration = (seconds) => {
    if (!readyFontEnabled || !Number.isFinite(seconds) || seconds < 0 || seconds >= 1000 ||
        (seconds === 0 && !waitingFontEnabled)) return null;
    return fontForDigits(String(Math.ceil(seconds * 10)).padStart(4, "0"));
  };
  const readyFontFor = (audioBytes) => readyFontForDuration(oggSeconds(audioBytes));
  let waitingFontBytes;
  const waitingFont = () => waitingFontEnabled ? (waitingFontBytes ||= readyFontForDuration(0)) : null;
  const pvpFontFor = (probeFile) => {
    // The addon rotates aliases when a missing SetFont path may have been
    // cached by the client. The response channel identifies the payload;
    // every alias is deliberately allowed for that current channel.
    const state = pvpStateFor(probeFile.channel);
    if (!state) return null;
    const position = probeFile.position;
    const cached = state.fonts?.get(position);
    if (cached) return cached;
    const start = (position - 2) * 64;
    if (position !== 1 && start >= state.digits.length) return null;
    const digits = position === 1 ? state.header : state.digits.slice(start, start + 64);
    const font = fontForDigits(digits.padEnd(64, "0"), pvpFontInfo, pvpFontBytes);
    if (font) {
      state.fonts ||= new Map();
      state.fonts.set(position, font);
      while (state.fonts.size > 8) state.fonts.delete(state.fonts.keys().next().value);
    }
    return font;
  };
  // FreeType can open a font through libc/MEMFS rather than the game's MPQ
  // reader. Supply only our readiness namespace there, from the same local
  // audio acknowledgement; never route ordinary game files through this hook.
  function attachReadyFontFS() {
    const fs = globalThis.FS;
    if ((!readyFontEnabled && !pvpFontEnabled) || !fs || typeof fs.open !== "function" ||
        typeof fs.createDataFile !== "function" || typeof fs.mkdirTree !== "function") return false;
    if (fs.open.catquestReadyFont) return true;
    const nativeOpen = fs.open;
    const created = new Map();
    let materializing = false;
    const materialize = function(path) {
      if (materializing) return;
      materializing = true;
      try {
      if (typeof path === "string" && /(?:CatQuest335_ServerVoices[\\/]ready-signal|CatQuest335_ServerVoices[\\/]pvp2|CatQuest[\\/]r)[\\/]/i.test(path)) {
        const pvpProbe = pvpFor(path);
        if (pvpProbe) {
          // Channel snapshots are immutable. Do not rebuild/checksum a TTF
          // for every stat/lookup/open, or retain an evicted state in MEMFS.
          const token = pvpProbe.channel;
          const existing = created.get(path);
          if (existing && existing.token === token) return;
          const font = pvpFontFor(pvpProbe);
          if (existing && existing.token !== token) {
            try { fs.unlink(path); } catch {}
            created.delete(path);
          }
          if (font && (!existing || existing.token !== token)) {
            try {
              const slash = path.lastIndexOf("/");
              const parent = slash >= 0 ? path.slice(0, slash) || "/" : ".";
              const name = path.slice(slash + 1);
              fs.mkdirTree(parent);
              fs.createDataFile(parent, name, font, true, false, true);
              created.set(path, {ready:true, token});
              while (created.size > 32) {
                const old = created.keys().next().value;
                try { fs.unlink(old); } catch {}
                created.delete(old);
              }
            } catch (error) {
              probeOnce(`pvp-font-fs-error|${path}`, {type:"pvp-font-fs",ok:false,error:String(error)});
            }
          } else if (!font && created.has(path)) {
            try { fs.unlink(path); } catch {}
            created.delete(path);
          }
          if (pvpProbe.position === 1 || !font)
            probeOnce(`pvp-font-fs|${path}|${!!font}`, {type:"pvp-font-fs",ok:!!font,path});
          return;
        }
        const target = readinessFor(path);
        if (target?.signal) {
          const bytes = readySignals.get(target.signal) || readShared(target.signal);
          const actualFont = bytes && readyFontFor(bytes);
          const font = actualFont || waitingFont();
          const existing = created.get(path);
          if (existing?.ready && !actualFont) {
            try { fs.unlink(path); } catch {}
            created.delete(path);
          }
          // A native client may probe the signal before the async download
          // completes. Replace that local zero-duration placeholder as soon
          // as the real audio is available; otherwise libc/stat readers keep
          // seeing the old waiting font forever.
          if (font && (!existing || (!existing.ready && actualFont))) {
            try {
              if (existing) { try { fs.unlink(path); } catch {} }
              const slash = path.lastIndexOf("/");
              const parent = slash >= 0 ? path.slice(0, slash) || "/" : ".";
              const name = path.slice(slash + 1);
              fs.mkdirTree(parent);
              fs.createDataFile(parent, name, font, true, false, true);
              created.set(path, {ready:!!actualFont});
              while (created.size > 32) {
                const old = created.keys().next().value;
                try { fs.unlink(old); } catch {}
                created.delete(old);
              }
            } catch (error) {
              probeOnce(`font-fs-error|${path}`, {type:"font-fs",slot:target.signal,ok:false,error:String(error)});
            }
          } else if (!font && created.has(path)) {
            try { fs.unlink(path); } catch {}
            created.delete(path);
          }
          const provided = created.get(path);
          probeOnce(`font-fs|${target.signal}|${!!provided?.ready}`, {type:"font-fs",slot:target.signal,
            ok:!!provided?.ready,stage:provided ? (provided.ready ? "audio-ready" : "waiting-font") : "missing-font",path});
        }
      }
      } finally { materializing = false; }
    };
    fs.open = function(path, ...args) {
      materialize(path);
      return nativeOpen.call(this, path, ...args);
    };
    if (typeof fs.lookupPath === "function") {
      const nativeLookup = fs.lookupPath;
      fs.lookupPath = function(path, ...args) {
        materialize(path);
        return nativeLookup.call(this, path, ...args);
      };
    }
    fs.open.catquestReadyFont = true;
    return true;
  }
  const readinessRead = (probeFile) => {
    if (probeFile.target) readyTarget = probeFile.target;
    const remote = readyTarget && remoteFor(readyTarget);
    if (!remote) return null;
    const bytes = audio.get(remote.key) || directRead(remote);
    probeOnce(`ready-font|${remote.key}|${!!bytes}`, {type: "readiness", quest: remote.quest, kind: remote.type, locale: remote.locale, ok: !!bytes});
    return bytes ? readyFontFor(bytes) : null;
  };
  // The first read of a poll file picks the next ready track (each one is
  // handed over once) or answers "missing"; later reads of it repeat that.
  const pollRead = (poll) => {
    const now = Date.now();
    const known = pollAnswers.get(poll.n);
    // A slot comes back after the addon wrapped around: a new poll then.
    if (known && now - known.at < 10 * 60 * 1000) return known.bytes;
    let bytes = null;
    for (const [key, remote] of waitingDemand)
      if (now - remote.waitingSince > 600000) waitingDemand.delete(key);
    const target = waitingDemand.get(pollTargetKey);
    const candidates = now < pollBusyUntil || !target ? [] : [[pollTargetKey, target]];
    for (const [key, remote] of candidates) {
      if (now - remote.waitingSince > 600000) {
        waitingDemand.delete(key);
        continue;
      }
      const found = audio.get(key) || null;
      if (!found) fetchAudio(remote);
      if (found) {
        waitingDemand.delete(key);
        bytes = found;
        // Unknown length (not an OGG): assume a long line.
        pollBusyUntil = Date.now() + ((oggSeconds(found) || 30) + 1.5) * 1000;
        // The page may read the same play with fetch: tell it which track.
        post({ kind: "poll-pick", n: poll.n, path: remote.path });
        probe({ type: "poll", quest: remote.quest, kind: remote.type, locale: remote.locale, ok: true });
        break;
      }
    }
    pollAnswers.set(poll.n, { bytes, at: Date.now() });
    if (pollAnswers.size > 256) pollAnswers.delete(pollAnswers.keys().next().value);
    return bytes;
  };
  const gossipMarkerFor = (path) => {
    const m = /CatQuest335_ServerVoices\/gossip-msg\/(\d{1,2})\/(\d{1,3})\/([0-9a-f])\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (!m) return null;
    const slot = Number(m[1]), pos = Number(m[2]);
    return slot >= 1 && slot <= GOSSIP_MARKER_SLOTS && pos < GOSSIP_MARKER_NIBBLES
      ? { gossipMarker: { slot, pos, value: parseInt(m[3], 16) },
          block: m[4] ? { start: Number(m[5]) * Number(m[6]) * 1024, size: Number(m[6]) * 1024 } : null }
      : null;
  };
  const recordGossipMarker = (slot, pos, value) => {
    if (!gossipNibbles.has(slot)) gossipNibbles.set(slot, []);
    const nibbles = gossipNibbles.get(slot);
    nibbles[pos] = value;
    const byte = (index) =>
      nibbles[2 * index] === undefined || nibbles[2 * index + 1] === undefined
        ? -1
        : nibbles[2 * index] * 16 + nibbles[2 * index + 1];
    const kind = byte(0), length = byte(1);
    if (kind === 8 || kind === 9 || kind === 10) {
      // Pass the complete buffer: the first nibble arrived before kind
      // could be recognized and must not be discarded during dispatch.
      recordPrefetchMarker(`gossip:${slot}`, pos, value, nibbles);
      return;
    }
    if (kind !== 4 || length < 3 || length + 3 > GOSSIP_MARKER_NIBBLES / 2) return;
    const bytes = [];
    for (let i = 0; i < length + 3; i++) {
      const current = byte(i);
      if (current < 0) return;
      bytes.push(current);
    }
    const checksum = bytes.slice(0, -1).reduce((sum, current) => sum + current, 0) % 256;
    if (checksum !== bytes[bytes.length - 1]) return;
    const payload = bytes.slice(2, -1);
    const id = payload[0], index = payload[1], total = payload[2];
    if (id < 1 || id > GOSSIP_AUDIO_SLOTS || total < 1 || total > GOSSIP_MARKER_SLOTS || index < 1 || index > total) return;
    let part = gossipParts.get(id);
    if (!part || part.total !== total) {
      part = { total, chunks: new Map() };
      gossipParts.set(id, part);
    }
    part.chunks.set(index, payload.slice(3));
    if (part.chunks.size !== total) return;
    const joined = [];
    for (let i = 1; i <= total; i++) {
      if (!part.chunks.has(i)) return;
      joined.push(...part.chunks.get(i));
    }
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(joined));
      if (text) {
        gossipTexts.set(id, text);
        const signal = pendingGossipPrefetch.get(id);
        if (Number.isInteger(signal)) {
          pendingGossipPrefetch.delete(id);
          prefetchGossip(signal, id);
        }
        if (!pageContext && voiceChannel)
          voiceChannel.postMessage({ kind: "gossip-text", id, text });
      }
    } catch {
      // A partial or malformed UTF-8 frame is ignored; the addon retries with
      // a new marker slot on the next click.
    }
    gossipParts.delete(id);
  };
  const recordContactMarker = (slot, pos, value) => {
    if (!contactNibbles.has(slot)) contactNibbles.set(slot, []);
    const nibbles = contactNibbles.get(slot);
    nibbles[pos] = value;
    // The game worker can hold its event loop indefinitely. Decode on reads;
    // waiting for a worker-side timeout loses otherwise complete messages.
      const byte = (i) => nibbles[2*i] === undefined || nibbles[2*i+1] === undefined
        ? -1 : nibbles[2*i]*16+nibbles[2*i+1];
      const length = byte(1);
      if (byte(0) !== 7 || length < 12 || length > 69) return;
      const frame = Array.from({ length: length + 3 }, (_, i) => byte(i));
      if (frame.includes(-1) || frame.slice(0,-1).reduce((a,b)=>a+b,0)%256 !== frame.at(-1)) return;
      const p = frame.slice(2,-1);
      const id = p.slice(0,8).map((b)=>b.toString(16).padStart(2,"0")).join("");
      const [index,total,category] = p.slice(8,11);
      if (index < 1 || index > total || total > 78 || category < 1 || category > 3) return;
      post({ kind: "contact-part", id, index, total, category, bytes: p.slice(11) });
      contactNibbles.delete(slot);
  };
  const recordPrefetchMarker = (slot, pos, value, completeBuffer) => {
    if (!completeBuffer && !prefetchNibbles.has(slot)) prefetchNibbles.set(slot, []);
    const nibbles = completeBuffer || prefetchNibbles.get(slot);
    nibbles[pos] = value;
    const byte = (i) =>
      nibbles[2 * i] === undefined || nibbles[2 * i + 1] === undefined
        ? -1 : nibbles[2 * i] * 16 + nibbles[2 * i + 1];
    const kind = byte(0), length = byte(1);
    if ((kind !== 8 && kind !== 9 && kind !== 10) ||
        length < (kind === 8 ? 8 : kind === 9 ? 7 : 3) ||
        length + 3 > GOSSIP_MARKER_NIBBLES / 2) return;
    const frame = Array.from({ length: length + 3 }, (_, i) => byte(i));
    if (frame.includes(-1) || frame.slice(0, -1).reduce((a, b) => a + b, 0) % 256 !== frame.at(-1)) return;
    const payload = frame.slice(2, -1);
    let signal, start;
    if (kind === 8) {
      const quest = ((payload[0] * 256 + payload[1]) * 256 + payload[2]) * 256 + payload[3];
      const type = ["DETAIL", "COMPLETE", "PROGRESS"][payload[4] - 1];
      const locale = VOICE_LOCALES[payload[5] - 1];
      signal = payload[6] * 256 + payload[7];
      if (!type || !locale || !Number.isInteger(quest) || quest <= 0 || quest >= 1e7 ||
          signal < 1 || signal > READY_SIGNAL_SLOTS) return;
      prefetchNibbles.delete(slot);
      prefetchVoice(signal, quest, type, locale);
      return;
    }
    if (kind === 10) {
      const audioSlot = payload[0];
      signal = payload[1] * 256 + payload[2];
      if (audioSlot < 1 || audioSlot > GOSSIP_AUDIO_SLOTS || signal < 1 || signal > READY_SIGNAL_SLOTS) return;
      prefetchNibbles.delete(slot);
      prefetchGossip(signal, audioSlot);
      return;
    }
    const hash = payload.slice(0, 4).map((b) => b.toString(16).padStart(2, "0")).join("");
    const variantCode = payload[4];
    const variant = ["", "_m", "_f"][variantCode];
    signal = payload[5] * 256 + payload[6];
    if (variant === undefined || signal < 1 || signal > READY_SIGNAL_SLOTS) return;
    prefetchNibbles.delete(slot);
    prefetchBook(signal, hash, variant);
  };
  const markerFor = (path) => {
    const trace = /CatQuest335_ServerVoices\/trace\/(\d{1,3})\/(\d{1,2})\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (trace && +trace[1] >= 1 && +trace[1] <= READY_SIGNAL_SLOTS && +trace[2] >= 1 && +trace[2] <= CLIENT_TRACE_STAGES)
      return {clientTrace:{slot:+trace[1],stage:+trace[2]},
        block:trace[3] ? {start:+trace[4]*+trace[5]*1024,size:+trace[5]*1024} : null};
    const prefetch = /CatQuest335_ServerVoices\/prefetch\/(\d{1,3})\/(\d{1,2})\/([0-9a-f])\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (prefetch) {
      const slot = Number(prefetch[1]), pos = Number(prefetch[2]);
      return slot >= 1 && slot <= READY_SIGNAL_SLOTS && pos < PREFETCH_NIBBLES
        ? { prefetch: { slot, pos, value: parseInt(prefetch[3], 16) },
            block: prefetch[4] ? { start: Number(prefetch[5]) * Number(prefetch[6]) * 1024, size: Number(prefetch[6]) * 1024 } : null }
        : null;
    }
    const heard = /CatQuest335_ServerVoices\/heard\/gossip\/(\d{1,3})\.ogg$/i.exec(path);
    if (heard && +heard[1] > 0 && +heard[1] <= GOSSIP_AUDIO_SLOTS) return {gossipHeard: +heard[1]};
    const contact = /CatQuest335_ServerVoices\/contact\/(\d{1,2})\/(\d{1,3})\/([0-9a-f])\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (contact) {
      const slot = Number(contact[1]), pos = Number(contact[2]);
      return slot >= 1 && slot <= CONTACT_SLOTS && pos < GOSSIP_MARKER_NIBBLES
        ? { contactMarker: { slot, pos, value: parseInt(contact[3],16) },
            block: contact[4] ? { start: Number(contact[5])*Number(contact[6])*1024, size: Number(contact[6])*1024 } : null }
        : null;
    }
    const gossipMarker = gossipMarkerFor(path);
    if (gossipMarker) return gossipMarker;
    const pvpMsg = /CatQuest335_ServerVoices\/pvp-msg\/(\d{1,3})\/(\d{1,3})\/([0-9a-f])\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (pvpMsg) {
      const slot = Number(pvpMsg[1]), pos = Number(pvpMsg[2]);
      return slot >= 1 && slot <= PVP_MARKER_SLOTS && pos < PVP_MARKER_NIBBLES
        ? { pvpMsg: { slot, pos, value: parseInt(pvpMsg[3], 16) },
            block: pvpMsg[4] ? { start: Number(pvpMsg[5]) * Number(pvpMsg[6]) * 1024, size: Number(pvpMsg[6]) * 1024 } : null }
        : null;
    }
    const who = /CatQuest335_ServerVoices\/who\/(\d)\/(\d{1,3})\/([0-9a-f])\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (who) {
      const slot = Number(who[1]), pos = Number(who[2]);
      return slot >= 1 && slot <= WHO_SLOTS && pos < WHO_NIBBLES
        ? { who: { slot, pos, value: parseInt(who[3], 16) },
            block: who[4] ? { start: Number(who[5]) * Number(who[6]) * 1024, size: Number(who[6]) * 1024 } : null }
        : null;
    }
    const ui = /CatQuest335_ServerVoices\/ui\/([a-z]{4})\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (ui) {
      const locale = UI_LOCALES.find((l) => l.toLowerCase() === ui[1].toLowerCase());
      return locale
        ? { ui: locale, block: ui[2] ? { start: Number(ui[3]) * Number(ui[4]) * 1024, size: Number(ui[4]) * 1024 } : null }
        : null;
    }
    const reset = /CatQuest335_ServerVoices\/places\/reset\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (reset)
      return {
        reset: true,
        block: reset[1] ? { start: Number(reset[2]) * Number(reset[3]) * 1024, size: Number(reset[3]) * 1024 } : null,
      };
    const m = /CatQuest335_ServerVoices\/lang\/(set\/)?([a-z]{4})\.ogg(?:\/(\d+)-(\d+)-(\d+)k\.bin)?$/i.exec(path);
    if (!m) return null;
    const chosen = Boolean(m[1]);
    const locale =
      chosen && m[2].toLowerCase() === "auto"
        ? "auto"
        : VOICE_LOCALES.find((l) => l.toLowerCase() === m[2].toLowerCase());
    return locale
      ? { locale, chosen, block: m[3] ? { start: Number(m[4]) * Number(m[5]) * 1024, size: Number(m[5]) * 1024 } : null }
      : null;
  };
  const remoteCount = remoteLines.length;
  let entries = sharedManifest ? null : paths
    .map((p) => files[p].size + "\t" + p)
    .concat(Array.isArray(remoteLines) ? remoteLines : [])
    .join("\n");
  if (!sharedManifest && typeof SharedArrayBuffer === "function" && globalThis.crossOriginIsolated) {
    const encoded = new TextEncoder().encode(entries);
    const buffer = new SharedArrayBuffer(encoded.byteLength);
    new Uint8Array(buffer).set(encoded);
    sharedManifest = {buffer,remoteCount,readyFonts:readyFontLines};
    entries = null;
  }
  // Even without cross-origin isolation, build the directory only once on
  // the page. Structured cloning a string is much cheaper than rebuilding
  // hundreds of thousands of path strings in every pthread.
  if (!sharedManifest) {
    sharedManifest = {text: entries, remoteCount, readyFonts: readyFontLines};
    entries = null;
  }
  if (Array.isArray(remoteLines)) remoteLines.length = 0;
  const manifestText = () => sharedManifest
    // Chrome rejects a shared-backed view here even though Node accepts it.
    // Copy only for the actual manifest read, never once per idle pthread.
    ? (sharedManifest.text ?? new TextDecoder().decode(new Uint8Array(sharedManifest.buffer).slice())) : entries;

  // Keep the cached copy exactly as long as the manifest says.
  // A track voiced on demand is listed in the game with a fixed placeholder
  // size, so it must be served at exactly that size. Zeros after the OGG
  // make the game's sound engine refuse it; instead the Vorbis comment header
  // grows by a padding comment, which keeps a valid stream of the same sound.
  // Returns null if the bytes are not a plain Ogg Vorbis stream.
  const OGG_CRC = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let r = i << 24;
      for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
      table[i] = r >>> 0;
    }
    return (bytes) => {
      let crc = 0;
      for (let i = 0; i < bytes.length; i++) crc = ((crc << 8) ^ table[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
      return crc >>> 0;
    };
  })();
  const oggPages = (bytes) => {
    const pages = [];
    let at = 0;
    while (at < bytes.length) {
      if (at + 27 > bytes.length || bytes[at] !== 0x4f || bytes[at + 1] !== 0x67 || bytes[at + 2] !== 0x67 || bytes[at + 3] !== 0x53)
        return null;
      const segments = bytes[at + 26];
      if (at + 27 + segments > bytes.length) return null;
      const lacing = bytes.subarray(at + 27, at + 27 + segments);
      let bodySize = 0;
      for (const v of lacing) bodySize += v;
      const end = at + 27 + segments + bodySize;
      if (end > bytes.length) return null;
      pages.push({ header: bytes.subarray(at, at + 27), lacing, body: bytes.subarray(at + 27 + segments, end) });
      at = end;
    }
    return pages;
  };
  const oggPage = (template, flags, seq, lacing, body) => {
    const out = new Uint8Array(27 + lacing.length + body.length);
    out.set(template.subarray(0, 27));
    out[5] = flags;
    // A header page has granule 0 only when a packet finishes on it. Large
    // placeholder comments span many pages; an unfinished packet requires
    // the signed sentinel -1 (all bits set), per the Vorbis encapsulation
    // specification. Zero here produces invalid seek landmarks even though
    // permissive decoders can still play the resulting file.
    out.fill(lacing.some((n) => n < 255) ? 0 : 255, 6, 14);
    new DataView(out.buffer).setUint32(18, seq, true);
    out.fill(0, 22, 26);
    out[26] = lacing.length;
    out.set(lacing, 27);
    out.set(body, 27 + lacing.length);
    new DataView(out.buffer).setUint32(22, OGG_CRC(out), true);
    return out;
  };
  const oggPad = (bytes, size) => {
    const pages = oggPages(bytes);
    if (!pages || pages.length < 3) return null;
    const serial = new DataView(pages[0].header.buffer, pages[0].header.byteOffset).getUint32(14, true);
    // Header packets 1-3 (identification, comment, setup) and the pages they use.
    const packets = [];
    let current = [];
    let headerPages = 0;
    for (const page of pages) {
      if (new DataView(page.header.buffer, page.header.byteOffset).getUint32(14, true) !== serial) return null;
      headerPages++;
      let at = 0;
      for (const v of page.lacing) {
        current.push(page.body.subarray(at, at + v));
        at += v;
        if (v < 255) {
          const length = current.reduce((n, c) => n + c.length, 0);
          const packet = new Uint8Array(length);
          let o = 0;
          for (const c of current) { packet.set(c, o); o += c.length; }
          packets.push(packet);
          current = [];
        }
      }
      if (packets.length >= 3) break;
    }
    // Audio must start on a fresh page after the setup header.
    if (packets.length !== 3 || current.length || headerPages < 2) return null;
    const [ident, comment, setup] = packets;
    const isHeader = (p, type) =>
      p[0] === type && String.fromCharCode(...p.subarray(1, 7)) === "vorbis";
    if (!isHeader(ident, 1) || !isHeader(comment, 3) || !isHeader(setup, 5)) return null;
    if (comment[comment.length - 1] !== 1) return null;
    const view = new DataView(comment.buffer, comment.byteOffset, comment.byteLength);
    const vendorLength = view.getUint32(7, true);
    const countAt = 11 + vendorLength;
    if (countAt + 4 > comment.length - 1) return null;
    const count = view.getUint32(countAt, true);
    const audio = pages.slice(headerPages);
    const audioBytes = audio.reduce((n, p) => n + 27 + p.lacing.length + p.body.length, 0);
    const identPage = pages[0];
    if (identPage.lacing.length !== 1) return null;
    const identBytes = 27 + 1 + identPage.body.length;
    const template = pages[1].header;

    const build = (padding) => {
      const extra = new TextEncoder().encode("PADDING=" + " ".repeat(padding));
      const grown = new Uint8Array(comment.length + 4 + extra.length);
      grown.set(comment.subarray(0, comment.length - 1));
      new DataView(grown.buffer).setUint32(countAt, count + 1, true);
      new DataView(grown.buffer).setUint32(comment.length - 1, extra.length, true);
      grown.set(extra, comment.length + 3);
      grown[grown.length - 1] = 1;
      return grown;
    };
    // Lace comment + setup into pages of at most 255 segments.
    const paginate = (packetsToLace) => {
      const segments = [];
      for (const p of packetsToLace) {
        let left = p.length, at = 0;
        while (left >= 255) { segments.push(p.subarray(at, at + 255)); at += 255; left -= 255; }
        segments.push(p.subarray(at, at + left));
      }
      const out = [];
      for (let i = 0; i < segments.length; i += 255) {
        const chunk = segments.slice(i, i + 255);
        out.push({
          continued: i > 0 && segments[i - 1].length === 255,
          lacing: Uint8Array.from(chunk.map((c) => c.length)),
          body: chunk,
        });
      }
      return out;
    };
    const sizeOf = (padding) => {
      const commentLength = comment.length + 4 + 8 + padding;
      const segments = Math.floor(commentLength / 255) + 1 + Math.floor(setup.length / 255) + 1;
      return identBytes + 27 * Math.ceil(segments / 255) + segments + commentLength + setup.length + audioBytes;
    };
    if (sizeOf(0) > size) return null;
    // sizeOf grows by 1 per padding byte, plus a lacing byte every 255 and a
    // page header every 255 lacing bytes: search down from an upper bound.
    let padding = size - sizeOf(0);
    while (padding > 0 && sizeOf(padding) > size) padding--;
    let fill = null;
    for (let p = padding; p >= Math.max(0, padding - 70000); p--)
      if (sizeOf(p) === size) { fill = p; break; }
    if (fill === null) return null;

    const pagesOut = [bytes.subarray(0, identBytes)];
    let seq = 1;
    for (const page of paginate([build(fill), setup])) {
      const body = new Uint8Array(page.body.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of page.body) { body.set(c, o); o += c.length; }
      pagesOut.push(oggPage(template, page.continued ? 1 : 0, seq++, page.lacing, body));
    }
    for (const page of audio) {
      const raw = new Uint8Array(27 + page.lacing.length + page.body.length);
      raw.set(page.header);
      raw.set(page.lacing, 27);
      raw.set(page.body, 27 + page.lacing.length);
      new DataView(raw.buffer).setUint32(18, seq++, true);
      raw.fill(0, 22, 26);
      new DataView(raw.buffer).setUint32(22, OGG_CRC(raw), true);
      pagesOut.push(raw);
    }
    const out = new Uint8Array(size);
    let o = 0;
    for (const p of pagesOut) { out.set(p, o); o += p.length; }
    return o === size ? out : null;
  };

  function store(remote, bytes) {
    let out = bytes;
    if (remote.size && bytes.length !== remote.size) {
      // A placeholder is only a manifest reservation. Generated audio may be
      // longer than that reservation; never truncate it, because doing so can
      // remove the final OGG page and make the readiness duration decode as 0.
      if (!remote.placeholder || bytes.length > remote.size) probe({
        type: "size-mismatch",
        quest: remote.quest,
        kind: remote.type,
        locale: remote.locale,
        bytes: bytes.length,
        status: remote.size,
      });
      if (remote.placeholder) {
        out = bytes.length < remote.size ? (oggPad(bytes, remote.size) || bytes) : bytes;
      } else {
        out = new Uint8Array(remote.size);
        out.set(bytes.subarray(0, remote.size));
      }
    }
    audio.set(remote.key, out);
    while (audio.size > AUDIO_CACHE_LIMIT)
      audio.delete(audio.keys().next().value);
    limitBytes(audio, AUDIO_CACHE_BYTES);
    return out;
  }

  // Worker-only synchronous read straight from the voice API. Tracks in the
  // manifest are ready on the server, so wait=0 answers at once.
  const directRead = (remote) => {
    // This function used to issue synchronous XHR from the game worker. One
    // missing/generated track could therefore freeze the whole browser tab.
    // Readiness is now acknowledged only by the explicit click path/cache.
    return null;
    /*
    if (pageContext || !remote.size ||
        (directState === "blocked" && Date.now() < directRetryAt)) return null;
    // A track being generated answers 202. The game's worker never gets the
    // bridge's answer (its event loop does not run while the game does), so
    // this read is the only way a generated track reaches it: ask again every
    // 10 s for a quest voiced on demand, every 2 min for anything else.
    const gap = remote.placeholder ? 10000 : 120000;
    if (Date.now() - (directMissAt.get(remote.key) || 0) < gap) return null;
    const started = Date.now();
    // Never wait here: a read that takes 10-30 s makes the game drop the
    // sound. A quest voiced on demand reaches the game through poll.ogg.
    const wait = 0;
    try {
      const x = new Native();
      x.open("GET", remote.url.replace(/wait=\d+/, "wait=" + wait), false);
      x.responseType = "arraybuffer";
      x.send();
      const ok =
        x.status === 200 && isAudio(x.getResponseHeader("Content-Type"));
      probe({
        type: "direct",
        quest: remote.quest,
        kind: remote.type,
        locale: remote.locale,
        status: x.status,
        bytes: ok ? x.response.byteLength : 0,
        ms: Date.now() - started,
        ok,
      });
      if (!ok) {
        directMissAt.set(remote.key, Date.now());
        const retrySeconds = Number(x.getResponseHeader("Retry-After") || 0);
        if (x.status === 429 && Number.isFinite(retrySeconds) && retrySeconds > 0)
          directRetryAt = Date.now() + Math.min(3600, retrySeconds) * 1000;
        if (remote.placeholder && !waitingDemand.has(remote.key)) {
          remote.waitingSince = Date.now();
          waitingDemand.set(remote.key, remote);
        }
        if (remote.placeholder && !wait)
          probe({ type: x.status === 429 ? "limited" : "demand", quest: remote.quest, kind: remote.type, locale: remote.locale,
            status: x.status, retryAfter: retrySeconds || 0 });
        return null;
      }
      directState = "ok";
      directRetryAt = 0;
      directMissAt.delete(remote.key);
      waitingDemand.delete(remote.key);
      return store(remote, new Uint8Array(x.response));
    } catch (error) {
      // Never permanently disable the only transport the running worker can
      // consume. Keep the failed item available to fresh-name polls too.
      if (directState !== "ok") {
        directState = "blocked";
        directRetryAt = Date.now() + 10000;
      }
      directMissAt.set(remote.key, Date.now());
      if (remote.placeholder && !waitingDemand.has(remote.key)) {
        remote.waitingSince = Date.now();
        waitingDemand.set(remote.key, remote);
      }
      probe({ type: "direct", ok: false, error: String(error), ms: Date.now() - started });
      return null;
    }
    */
  };

  // Observe only this addon's native save; never await our upload in the game.
  const observePvpSave = async (input, init, isRequest) => {
    try {
      const url = new URL(isRequest ? input.url : String(input), base);
      if (url.origin !== new URL(base).origin ||
          (init?.method || (isRequest ? input.method : "GET")).toUpperCase() !== "PUT" ||
          !/^\/userdata\/(?:[^/]+\/)*SavedVariables\/(?:PvPMeter|WoWTransportTest)\.lua$/i.test(decodeURIComponent(url.pathname))) return;
      const headers = new Headers(init?.headers || (isRequest ? input.headers : undefined));
      const body = init?.body !== undefined ? init.body : isRequest ? input.clone().body : null;
      if (body == null) return;
      let stream = new Response(body).body;
      if (headers.get("X-Wow-Gzip") === "1") {
        if (typeof DecompressionStream !== "function") return;
        stream = stream.pipeThrough(new DecompressionStream("gzip"));
      }
      const reader = stream.getReader(), chunks = [];
      let length = 0;
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 2 * 1024 * 1024) { await reader.cancel(); return; }
        chunks.push(value);
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      const text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
      if (/\/WoWTransportTest\.lua$/i.test(decodeURIComponent(url.pathname))) {
        if (/(?:^|\n)WoWTransportTestOutbox\s*=\s*"WTT1:\d{1,12}:1971"/.test(text))
          post({kind:"wtt-file", observedAt:Date.now()});
        return;
      }
      const snapshot = parsePvpSavedOutbox(text);
      if (snapshot) post({kind:"pvp-file", snapshot});
    } catch {
      // Parsing failure must never interfere with native VFS saving.
    }
  };
  if (typeof NativeFetch === "function") {
    globalThis.fetch = function (input, init) {
      const isRequest = typeof Request !== "undefined" && input instanceof Request;
      if (pvpEnabled) void observePvpSave(input, init, isRequest);
      let remote = null,
        pathname = "";
      try {
        pathname = new URL(isRequest ? input.url : String(input), base).pathname;
        remote = remoteFor(pathname);
      } catch {
        remote = null;
      }
      // The page reads blocks of big addon files with fetch (files over
      // 64 KB: /blocks/<file>/<size>-<index>-64k.bin). Serve them from the
      // local copy exactly like the XHR path, never from the game server.
      let decoded = pathname;
      try {
        decoded = decodeURIComponent(pathname);
      } catch {
        // keep the raw path
      }
      const local = paths.find(
        (p) => decoded === "/game/" + p || decoded.startsWith("/blocks/" + p + "/"),
      );
      if (local) {
        const range =
          new Headers(init?.headers || (isRequest ? input.headers : undefined)).get("Range") || "";
        return NativeFetch.call(globalThis, files[local].url)
          .then((r) => r.blob())
          .then((blob) => {
            let start = 0,
              end = blob.size;
            const block = decoded.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/);
            if (block) {
              start = Number(block[2]) * Number(block[3]) * 1024;
              end = Math.min(blob.size, start + Number(block[3]) * 1024);
            }
            const m = range && /bytes=(\d+)-(\d*)/.exec(range);
            if (m) {
              start = Number(m[1]);
              end = m[2] ? Math.min(blob.size, Number(m[2]) + 1) : blob.size;
            }
            return new Response(blob.slice(start, end), { status: m ? 206 : 200 });
          });
      }
      if (
        /^\/blocks\/Interface\/AddOns\/[^/]+\/bundle-/.test(decoded) &&
        paths.some((p) => decoded.startsWith("/blocks/" + p.split("/").slice(0, 3).join("/") + "/"))
      )
        return Promise.resolve(new Response(null, { status: 404, statusText: "Not Found" }));
      const fontProbe = !remote && (readinessFor(decoded) || pvpFor(decoded));
      const trace = !remote && markerFor(decoded)?.clientTrace;
      if (trace) {
        if (trace.stage >= 34) browserControl(trace.slot,trace.stage);
        probeOnce(`client|${trace.slot}|${trace.stage}`,{type:"client-stage",slot:trace.slot,
          stage:traceStages[trace.stage] || "font-probe",attempt:trace.stage>16 && trace.stage<=32 ? trace.stage-16 : undefined});
        return Promise.resolve(new Response(SILENT_OGG,{status:200,headers:{"Content-Type":"audio/ogg"}}));
      }
      if (fontProbe) {
        if (fontProbe.pvp) {
          const font = pvpFontFor(fontProbe);
          if (!font) return Promise.resolve(new Response(null, { status: 404 }));
          const range = new Headers(init?.headers || (isRequest ? input.headers : undefined)).get("Range") || "";
          const part = slice(font, {key:"pvp-font", block:fontProbe.block}, range);
          const headers = {"Content-Type":"font/ttf"};
          if (part.range) headers["Content-Range"] = part.range;
          return Promise.resolve(new Response(part.bytes, {status:part.status,headers}));
        }
        if (fontProbe.signal) {
          const font = readyFontForDuration(pageReadySignals.get(fontProbe.signal) || readySignalDurations.get(fontProbe.signal)) || waitingFont();
          if (!font) return Promise.resolve(new Response(null, { status: 404 }));
          const range = new Headers(init?.headers || (isRequest ? input.headers : undefined)).get("Range") || "";
          const part = slice(font, {key:"readiness-font", block:fontProbe.block}, range);
          const headers = {"Content-Type":"font/ttf"};
          if (part.range) headers["Content-Range"] = part.range;
          return Promise.resolve(new Response(part.bytes, {status:part.status,headers}));
        }
        if (fontProbe.target) readyTarget = fontProbe.target;
        const target = readyTarget && remoteFor(readyTarget);
        if (!target) return Promise.resolve(new Response(null, { status: 404 }));
        return fetchAudio(target).then((bytes) => {
          const font = bytes && readyFontFor(bytes);
          if (!font) return new Response(null, { status: 404 });
          const range = new Headers(init?.headers || (isRequest ? input.headers : undefined)).get("Range") || "";
          const part = slice(font, {key:"readiness-font", block:fontProbe.block}, range);
          const headers = {"Content-Type":"font/ttf"};
          if (part.range) headers["Content-Range"] = part.range;
          return new Response(part.bytes, {status:part.status,headers});
        });
      }
      const poll = !remote && pollFor(decoded);
      if (poll) {
        // Only the play the worker just answered; later polls are new plays.
        const picked = pagePolls.get(poll.n) || null;
        if (!picked) return Promise.resolve(new Response(null, { status: 404, statusText: "Not Found" }));
        const range =
          new Headers(init?.headers || (isRequest ? input.headers : undefined)).get("Range") || "";
        return fetchAudio(picked).then((bytes) => {
          if (!bytes) return new Response(null, { status: 404, statusText: "Not Found" });
          const part = slice(bytes, poll, range);
          const headers = { "Content-Type": "audio/ogg" };
          if (part.range) headers["Content-Range"] = part.range;
          return new Response(part.bytes, { status: part.status, headers });
        });
      }
      if (!remote) {
        noteUnmatched("fetch", pathname);
        return NativeFetch.call(globalThis, input, init);
      }
      noteRead("fetch", remote, false);
      const range =
        new Headers(init?.headers || (isRequest ? input.headers : undefined)).get(
          "Range",
        ) || "";
      return fetchAudio(remote).then((bytes) => {
        if (!bytes) return new Response(null, { status: 404, statusText: "Not Found" });
        const part = slice(bytes, remote, range);
        const headers = { "Content-Type": "audio/ogg" };
        if (part.range) headers["Content-Range"] = part.range;
        return new Response(part.bytes, { status: part.status, headers });
      });
    };
  }

  const finishAsync = (xhr) => {
    for (const type of ["readystatechange", "load", "loadend"])
      xhr.dispatchEvent(new Event(type));
  };

  globalThis.XMLHttpRequest = class extends Native {
    // A bug here must not go unnoticed: it is reported (runtime-error) and
    // thrown on as before.
    open(method, url, ...args) {
      try {
        return this.openInner(method, url, ...args);
      } catch (error) {
        runtimeError("open", error, url);
        throw error;
      }
    }
    send(body) {
      try {
        return this.sendInner(body);
      } catch (error) {
        runtimeError("send", error, this.path);
        throw error;
      }
    }
    openInner(method, url, ...args) {
      this.answer = null;
      this.range = "";
      this.p = new URL(String(url), base);
      this.method = String(method).toUpperCase();
      this.isAsync = args.length === 0 || args[0] !== false;
      this.path = decodeURIComponent(this.p.pathname);
      this.local = paths.find(
        (p) =>
          this.path === "/game/" + p ||
          this.path.startsWith("/blocks/" + p + "/"),
      );
      this.bundle =
        /^\/blocks\/Interface\/AddOns\/[^/]+\/bundle-/.test(this.path) &&
        (paths.some((p) =>
          this.path.startsWith(
            "/blocks/" + p.split("/").slice(0, 3).join("/") + "/",
          ),
        ) ||
          (remoteCount > 0 &&
            this.path.startsWith("/blocks/" + REMOTE_FOLDER + "/")));
      this.remote = this.local ? null : remoteFor(this.path);
      this.marker = this.local || this.remote ? null : markerFor(this.path);
      this.poll = this.local || this.remote || this.marker ? null : pollFor(this.path);
      this.fontProbe = this.local || this.remote || this.marker || this.poll ? null : (readinessFor(this.path) || pvpFor(this.path));
      this.probeTex = this.local || this.remote || this.marker || this.poll || this.fontProbe ? null : probeFor(this.path);
      if (!this.local && !this.remote && !this.marker && !this.poll && !this.probeTex && !this.fontProbe) noteUnmatched("xhr", this.path);
      return super.open(
        method,
        this.local ? files[this.local].url : this.p.href,
        ...args,
      );
    }
    setRequestHeader(k, v) {
      if ((this.local || this.remote || this.poll || this.fontProbe) && k.toLowerCase() === "range") {
        this.range = v;
        return;
      }
      return super.setRequestHeader(k, v);
    }
    answerWith(bytes) {
      if (!bytes) {
        this.answer = { status: 404, text: "" };
        return;
      }
      const part = slice(bytes, this.remote, this.range);
      if (this.remote) probeOnce(`delivery|${this.remote.key}|${part.status}`, {
        type:"audio-delivered",quest:this.remote.quest,kind:this.remote.type,locale:this.remote.locale,
        bytes:part.bytes.length,status:part.status,path:this.remote.path,ok:true});
      this.answer = {
        status: part.status,
        bytes: part.bytes,
        type: this.responseType,
        range: part.range,
      };
    }
    sendInner(body) {
      if (this.bundle && this.method === "GET") {
        this.answer = { status: 404, text: "" };
        return;
      }
      if (this.fontProbe && this.method === "GET") {
        if (this.fontProbe.pvp) {
          const font = pvpFontFor(this.fontProbe);
          const part = font && slice(font, {key:"pvp-font", block:this.fontProbe.block}, this.range);
          this.answer = part ? { status: part.status, bytes: part.bytes, type: this.responseType,
            range: part.range, contentType: "font/ttf" } : { status: 404, text: "" };
          if (this.isAsync) setTimeout(() => finishAsync(this), 0);
          return;
        }
        const signalAudio = this.fontProbe.signal && (readySignals.get(this.fontProbe.signal) || readShared(this.fontProbe.signal));
        if (this.fontProbe.signal) probeOnce(`signal|${this.fontProbe.signal}|${!!signalAudio}`,
          {type:"signal",slot:this.fontProbe.signal,ok:!!signalAudio});
        const requested = sharedRequests.get(this.fontProbe.signal);
        if (!signalAudio && requested && Date.now() - (sharedProbeAt.get(this.fontProbe.signal) || 0) > 5000) {
          sharedProbeAt.set(this.fontProbe.signal, Date.now());
          post({kind:"prefetch-start",slot:this.fontProbe.signal,path:requested.path});
        }
        const font = this.fontProbe.signal
          ? (signalAudio && readyFontFor(signalAudio)) || waitingFont()
          : readinessRead(this.fontProbe);
        const part = font && slice(font, {key:"readiness-font", block:this.fontProbe.block}, this.range);
        this.answer = part ? { status: part.status, bytes: part.bytes, type: this.responseType, range: part.range, contentType: "font/ttf" }
          : { status: 404, text: "" };
        if (this.isAsync) setTimeout(() => finishAsync(this), 0);
        return;
      }
      if (this.probeTex && this.method === "GET") {
        probe({ type: "texture-probe", status: this.probeTex.yes ? 200 : 404, sync: !this.isAsync, path: this.path });
        this.answer = this.probeTex.yes
          ? { status: 200, bytes: PROBE_TGA, type: this.responseType }
          : { status: 404, text: "" };
        if (this.isAsync) setTimeout(() => finishAsync(this), 0);
        return;
      }
      if (this.poll && this.method === "GET") {
        const bytes = pollRead(this.poll);
        const part = bytes && slice(bytes, this.poll, this.range);
        this.answer = part
          ? { status: part.status, bytes: part.bytes, type: this.responseType, range: part.range }
          : { status: 404, text: "" };
        if (this.isAsync) setTimeout(() => finishAsync(this), 0);
        return;
      }
      if (this.marker && this.method === "GET") {
        const { locale, chosen, block, reset, ui, who, pvpMsg, gossipMarker, contactMarker, gossipHeard, prefetch, clientTrace } = this.marker;
        const key = (chosen ? "set/" : "") + locale;
        if (clientTrace) {
          if ((!block || block.start === 0) && clientTrace.stage >= 34) browserControl(clientTrace.slot,clientTrace.stage);
          if (!block || block.start === 0) probeOnce(`client|${clientTrace.slot}|${clientTrace.stage}`, {
            type:"client-stage",slot:clientTrace.slot,stage:traceStages[clientTrace.stage] || "font-probe",
            attempt:clientTrace.stage > 16 && clientTrace.stage<=32 ? clientTrace.stage-16 : undefined});
        } else if (prefetch) {
          if (!block || block.start === 0)
            recordPrefetchMarker(`prefetch:${prefetch.slot}`, prefetch.pos, prefetch.value);
        } else if (gossipHeard) {
          const heardKey = gossipHeardKeys.get(gossipHeard);
          if (heardKey) post({kind:"gossip-heard",key:heardKey});
        } else if (contactMarker) {
          if (!block || block.start === 0) recordContactMarker(contactMarker.slot, contactMarker.pos, contactMarker.value);
        } else if (gossipMarker) {
          recordGossipMarker(gossipMarker.slot, gossipMarker.pos, gossipMarker.value);
        } else if (pvpMsg) {
          if (!block || block.start === 0)
            post({ kind: "pvp", slot: pvpMsg.slot, pos: pvpMsg.pos, value: pvpMsg.value });
        } else if (who) {
          if (!block || block.start === 0)
            recordPrefetchMarker(who.slot, who.pos, who.value);
          post({ kind: "who", slot: who.slot, pos: who.pos, value: who.value });
        } else if (ui) {
          if (!block || block.start === 0) post({ kind: "ui-locale", locale: ui });
        } else if (reset) {
          if (!block || block.start === 0) {
            heardPosted.clear();
            post({ kind: "places-reset" });
          }
        // A choice is reported every time: the player may switch back and forth.
        } else if ((chosen && (!block || block.start === 0)) || !announced.has(key)) {
          announced.add(key);
          post({ kind: "voice-locale", locale, choice: chosen });
          probe({ type: "voice-locale", locale, choice: chosen });
        }
        const start = block ? Math.min(block.start, SILENT_OGG.length) : 0;
        const end = block ? Math.min(SILENT_OGG.length, start + block.size) : SILENT_OGG.length;
        this.answer = { status: 200, bytes: SILENT_OGG.slice(start, end), type: this.responseType };
        if (this.isAsync) setTimeout(() => finishAsync(this), 0);
        return;
      }
      if (this.local && this.method === "GET") {
        const type = this.responseType;
        this.responseType = "arraybuffer";
        super.send();
        let bytes = new Uint8Array(super.response);
        let start = 0,
          end = bytes.length;
        const block = this.path.match(/\/(\d+)-(\d+)-(\d+)k\.bin$/);
        if (block) {
          start = Number(block[2]) * Number(block[3]) * 1024;
          end = start + Number(block[3]) * 1024;
        }
        if (this.range) {
          const m = this.range.match(/bytes=(\d+)-(\d+)/);
          if (m) {
            start = +m[1];
            end = +m[2] + 1;
          }
        }
        bytes = bytes.slice(start, end);
        this.answer = { status: this.range ? 206 : 200, bytes, type };
        return;
      }
      if (this.remote && this.method === "GET") {
        noteRead("xhr", this.remote, !this.isAsync);
        const cached = cachedAudio(this.remote.key);
        if (!this.isAsync) {
          // Never perform a network-backed synchronous read. On 3.3.5 that
          // blocks the game thread for the full HTTP transfer (gossip files
          // were observed freezing the client for 3+ seconds). A cache miss
          // is a fast virtual-file miss; the async fetch fills the cache and
          // the addon retries the same item later.
          const bytes = cached || null;
          if (!bytes) {
            fetchAudio(this.remote);
          }
          this.answerWith(bytes || null);
          return;
        }
        fetchAudio(this.remote).then((bytes) => {
          this.answerWith(bytes);
          finishAsync(this);
        });
        return;
      }
      const r = super.send(body);
      // The addon's saved settings tell which voice language to prepare next time.
      if (/\/SavedVariables\/CatQuest\.lua$/i.test(this.path)) {
        const read = () => {
          const text = super.status === 200 ? super.responseText || "" : "";
          const m = /\["language"\]\s*=\s*"([A-Za-z]{2,5})"/.exec(text);
          if (m) post({ kind: "voice-locale", locale: m[1] });
          const settings = parseSavedAddonSettings(text);
          if (settings) post({ kind: "addon-settings", settings });
        };
        if (super.readyState === 4) read();
        else this.addEventListener("load", read);
      }
      if (/\/SavedVariables\/PvPMeter\.lua$/i.test(this.path)) {
        const read = () => {
          const text = super.status === 200 ? super.responseText || "" : "";
          const snapshot = parsePvpSavedOutbox(text);
          if (snapshot) post({ kind: "pvp-file", snapshot });
        };
        if (super.readyState === 4) read();
        else this.addEventListener("load", read);
      }
      if (this.path === "/game-manifest.txt" && super.status === 200)
        this.answer = {
          status: 200,
          text: super.responseText.trimEnd() + "\n" + manifestText() + "\n",
        };
      return r;
    }
    getResponseHeader(name) {
      if (!this.answer || !(this.remote || this.marker || this.poll || this.probeTex || this.fontProbe)) return super.getResponseHeader(name);
      const key = String(name).toLowerCase();
      if (key === "content-type") return this.answer.bytes ? this.answer.contentType || "audio/ogg" : null;
      if (key === "content-length")
        return this.answer.bytes ? String(this.answer.bytes.length) : "0";
      if (key === "content-range") return this.answer.range || null;
      return null;
    }
    get status() {
      return this.answer?.status ?? super.status;
    }
    get readyState() {
      return this.answer ? 4 : super.readyState;
    }
    get responseText() {
      return this.answer
        ? (this.answer.text ?? new TextDecoder().decode(this.answer.bytes))
        : super.responseText;
    }
    get response() {
      if (!this.answer) return super.response;
      if (!this.answer.bytes) return this.answer.text;
      if (this.answer.type === "arraybuffer") return this.answer.bytes.buffer;
      if (this.answer.type === "blob") return new Blob([this.answer.bytes]);
      return new TextDecoder().decode(this.answer.bytes);
    }
  };

  // Phase 0: which browser audio APIs fire right after a CatQuest read.
  const watchAudioApi = (name, proto, method) => {
    const original = proto?.[method];
    if (typeof original !== "function") return;
    proto[method] = function (...args) {
      if (Date.now() - lastCatQuestAt < 5000)
        probe({
          type: "audio-api",
          api: name,
          bytes: args[0]?.byteLength ?? 0,
        });
      return original.apply(this, args);
    };
  };
  if (typeof BaseAudioContext !== "undefined")
    watchAudioApi("decodeAudioData", BaseAudioContext.prototype, "decodeAudioData");
  if (typeof AudioBufferSourceNode !== "undefined")
    watchAudioApi("AudioBufferSourceNode.start", AudioBufferSourceNode.prototype, "start");
  if (typeof HTMLMediaElement !== "undefined")
    watchAudioApi("HTMLMediaElement.play", HTMLMediaElement.prototype, "play");

  probe({
    type: "install",
    files: paths.length,
    bytes: readyTrackCount,
    api: bookCount ? `${bookCount} book tracks` : "",
    status: placeholders.size,
    locale: placeholders.size ? demand.locale : "",
    detail:`readyFont=${readyFontEnabled} sharedHeader=${!!sharedHeader} sharedAudio=${sharedBytes?.byteLength || 0} sharedManifest=${sharedManifest?.buffer?.byteLength || 0}`,
  });
  setTimeout(
    () =>
      probe({
        type: "env",
        globals: [
          "FS",
          "IDBFS",
          "Module",
          "wasmImports",
          "WebVfsStoreIo",
          "HEAPU8",
          "SharedArrayBuffer",
        ]
          .filter((n) => typeof globalThis[n] !== "undefined")
          .join(","),
        isolated: !!globalThis.crossOriginIsolated,
      }),
    20000,
  );
  globalThis.LHAttachReadyFontFS = attachReadyFontFS;
  attachReadyFontFS();
  return {sharedManifest};
};
