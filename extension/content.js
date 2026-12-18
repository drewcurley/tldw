// On-page modal for the TL;DW summary. Injected on toolbar click; talks to the
// background worker via runtime messages. Renders inside a shadow root so YouTube's
// styles can't leak in (and ours can't leak out). All model text is escaped.

(() => {
  // === true, not truthiness: a page element with id="__tldwInit" is visible here
  // through named access, and would otherwise switch TL;DW off on that page.
  if (window.__tldwInit === true) return;
  window.__tldwInit = true;

  const api = globalThis.browser ?? globalThis.chrome;  // Firefox/Chrome shim
  // Automatic summaries' shared helpers (channels.js, injected first). Missing or
  // broken means every auto feature is off and everything else works as before.
  const CH = (() => {
    const ch = globalThis.TLDW_CHANNELS;
    return ch && typeof ch.channelKey === "function" ? ch : null;
  })();

  // --- automatic summaries: state --------------------------------------------------
  let autoRun = false;          // the owner's option (and the permission it needs)
  let autoChannels = [];        // sanitized; written only by the worker
  const autoHandled = new Set();  // videos already auto-checked on this page
  let autoRunVid = null;        // the video an *automatic* run in flight is for
  let autoTimer = null;         // the one pending auto-check step; clearing it retires the check
  let currentRun = null;        // { url, videoId, auto, sent, port } of the live run
  const drains = new Map();     // port -> { ping, cap, url }: runs left behind
  const autoLogged = new Set(); // "video|decision", so each is logged once
  let pausedShown = false;      // the budget notice, once per page
  let lastCached = false;       // whether lastPayload came from a cache
  let liveToast = null;         // { el, kind, dismiss } of our notice on screen -- ours to
                                // trust; the element's id is the page's to fake
  let autoDead = false;         // this page can't reach the extension any more
  let buildSettled = false;     // the worker's build is known, or never will be
  let staleWanted = false;      // the worker is out of date and nobody's been told
  let staleShown = false;       // ...they have now: once per page
  let badgeVid = null;          // the video whose automatic summary the badge announces
  const autoResults = new Set(); // videos with an automatic summary not yet opened here

  let host = null;
  let root = null;
  let lastFocused = null;
  let stageTimer = null;
  let port = null;
  let safetyTimer = null;
  let pingTimer = null;
  let creepTimer = null;
  let progressPct = 0;
  let requestActive = false;
  const CREEP_CEILING = 96;  // never park at 99; result snaps it to done

  // Audio (text-to-speech) + segment-skip state. `busy` guards either operation.
  let audioPort = null, audioPing = null, audioSafety = null;
  let segPort = null, segPing = null, segSafety = null;
  let busy = false;
  let lastPayload = null;
  let lastAudio = null;       // { videoId, dataUrl } — restore the player on re-open
  // Streaming TTS: mp3 blocks are appended to a MediaSource so playback starts on the
  // first block instead of waiting for the whole script. Firefox's MSE has no
  // audio/mpeg, so `stream` stays null there and the buffered dataUrl path is used.
  let stream = null;          // { ms, buf, url, audio, pending, ended }
  // Follow-up Q&A. History is [{role, content}] and lives for the page session, so
  // re-opening the panel (or jumping to a cited moment) doesn't lose the thread.
  let chat = null;            // { videoId, history } once a conversation has started
  let askPort = null, askPing = null, askSafety = null, asking = false;
  // What closing the panel should do to work that's still running. Read once and
  // kept in sync, because close() has to decide synchronously.
  const SPONSOR_URL = "https://github.com/sponsors/drewcurley";
  const SPONSOR_AFTER_VIDEOS = 25;     // ask only once there's real value to point at
  const SPONSOR_MAX_SHOWS = 3;         // then stop on its own, dismissed or not
  let closeAction = "continue";          // "continue" | "abort"
  let backgrounded = false;              // panel closed while a summary was running
  let currentVideoId = null;
  let lastProgress = null;               // last progress event of the running summary
  let partialState = null;               // {meta, points, paragraphs} while it streams
  api.storage.local.get({ closeAction: "continue" })
    .then((s) => { closeAction = s.closeAction === "abort" ? "abort" : "continue"; })
    .catch(() => {});
  if (api.storage.onChanged) {
    api.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.closeAction) {
        closeAction = changes.closeAction.newValue === "abort" ? "abort" : "continue";
      }
    });
  }

  // The one decision close() makes, kept pure so it can be tested directly.
  function closePolicy(opts, pref) {
    return {
      keepSeg: !!(opts && opts.keepSeg === true),
      background: pref !== "abort",
    };
  }
  // { url } while the server is transcribing this video's audio. The panel can't
  // work this out for itself: on the "always" setting it never asked to transcribe,
  // and after a close/re-open it has no memory of having done so. The server says.
  let txLive = null;
  // An offer that arrived while the panel was closed, shown when they come back.
  let pendingOffer = null;
  let askLive = null;         // { text, bubble } while an answer is streaming
  let lastSegments = null;    // { videoId, segments } — re-skip without re-fetching
  // Skip-playback engine state.
  let skipVideo = null, skipSegs = null, skipIdx = 0, skipHandler = null;
  let segsComplete = false;  // true once all segments are known (segments or segmentsDone)
  let skipPaused = false;    // true when paused at end of known clips, waiting for more
  // Curated voices (kept in sync with server audio.VOICES; server validates anyway).
  const VOICE_OPTIONS = [
    { id: "amy", label: "Amy — female (US)" },
    { id: "lessac", label: "Lessac — female (US)" },
    { id: "kristin", label: "Kristin — female (US)" },
    { id: "ljspeech", label: "LJSpeech — female (US)" },
    { id: "ryan", label: "Ryan — male (US)" },
    { id: "joe", label: "Joe — male (US)" },
    { id: "john", label: "John — male (US)" },
    { id: "norman", label: "Norman — male (US)" },
    { id: "cori", label: "Cori — female (UK)" },
    { id: "jenny", label: "Jenny — female (UK)" },
    { id: "alba", label: "Alba — female (UK, Scottish)" },
    { id: "alan", label: "Alan — male (UK)" },
    { id: "northern", label: "Northern — male (UK)" },
  ];

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Safe minimal markdown: escape first, then **bold**, *italic*, "- " bullet lists
  // and blank-line paragraphs. Answers lean on emphasis and bullets, so both render.
  const inlineMd = (t) => t
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")          // bold first
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");         // then italic

  function renderSummary(md) {
    return esc(md)
      .split(/\n{2,}/)
      .filter((b) => b.trim())
      .map((block) => {
        const lines = block.split("\n").filter((l) => l.trim());
        // Section headings: the summary has always been written with them, and they
        // rendered as a literal "## Title" because nothing handled them here.
        const h = /^(#{1,4})\s+(.+)$/.exec(block.trim());
        if (h && lines.length === 1) {
          const level = Math.min(h[1].length + 2, 6);     // # -> h3, ## -> h4
          return `<h${level} class="shead">${inlineMd(h[2])}</h${level}>`;
        }
        if (lines.length && lines.every((l) => /^\s*[-*]\s+/.test(l))) {
          return "<ul>" + lines
            .map((l) => "<li>" + inlineMd(l.replace(/^\s*[-*]\s+/, "")) + "</li>")
            .join("") + "</ul>";
        }
        return "<p>" + inlineMd(block).replace(/\n/g, "<br>") + "</p>";
      })
      .join("");
  }

  function mount() {
    // unmount(), NOT close(): close() decides what to do with in-flight work, and
    // re-mounting is not a decision about that. It used to call close(), so
    // re-opening the panel mid-run immediately re-flagged the run as backgrounded
    // and the result was stashed instead of rendered into the modal you just opened.
    unmount();
    lastFocused = document.activeElement;
    host = document.createElement("div");
    host.id = "tldw-host";
    root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .backdrop { position: fixed; inset: 0; z-index: 2147483647;
          background: rgba(0,0,0,.55); display: flex; align-items: center;
          justify-content: center; font-family: system-ui, -apple-system, sans-serif; }
        .panel { background: #fff; color: #111; width: min(680px, 92vw);
          max-height: 86vh; overflow: auto; border-radius: 14px; padding: 22px 26px;
          box-shadow: 0 20px 60px rgba(0,0,0,.4); line-height: 1.5; }
        @media (prefers-color-scheme: dark) {
          .panel { background: #1e1f24; color: #e9e9ea; }
          .meta, .rationale { color: #a8a8ad; }
          .points li::marker { color: #8ab4f8; }
          a { color: #8ab4f8; }
        }
        h1 { font-size: 19px; margin: 0 6px 2px 0; }
        .meta { font-size: 13px; color: #666; margin-bottom: 14px; }
        .autorow { font-size: 13px; color: #666; margin: -6px 0 14px;
          overflow-wrap: anywhere; }
        .autorow button { font: inherit; background: none; border: 0; padding: 0;
          color: #065fd4; cursor: pointer; text-decoration: underline; }
        .autorow button[disabled] { opacity: .6; cursor: default; }
        .autostatus { display: block; }
        @media (prefers-color-scheme: dark) {
          .autorow { color: #a8a8ad; }
          .autorow button { color: #8ab4f8; }
        }
        h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .04em;
          opacity: .8; margin: 18px 0 8px; }
        .points { margin: 0; padding-left: 20px; }
        .points li { margin: 5px 0; }
        .body p { margin: 0 0 12px; }
        .rationale { font-size: 12px; font-style: italic; color: #777;
          border-top: 1px solid rgba(128,128,128,.25); padding-top: 10px; margin-top: 14px; }
        .row { display: flex; align-items: center; justify-content: space-between;
          gap: 12px; margin-bottom: 6px; }
        .btns { display: flex; gap: 8px; }
        button { font: inherit; font-size: 13px; cursor: pointer; border-radius: 8px;
          border: 1px solid rgba(128,128,128,.4); background: transparent;
          color: inherit; padding: 5px 12px; }
        button.primary { background: #c00; color: #fff; border-color: #c00; }
        .spinner { width: 18px; height: 18px; border: 2px solid rgba(128,128,128,.3);
          border-top-color: #c00; border-radius: 50%; animation: spin 1s linear infinite;
          display: inline-block; vertical-align: middle; margin-right: 8px; }
        @keyframes spin { to { transform: rotate(360deg); } }
        .status { font-size: 15px; padding: 26px 4px; }
        .bar { height: 7px; background: rgba(128,128,128,.2); border-radius: 4px;
          overflow: hidden; margin-top: 18px; }
        .bar .fill { height: 100%; width: 0%; background: #c00; border-radius: 4px;
          transition: width .5s ease; }
        .pct { font-size: 12px; color: #888; margin-top: 6px; text-align: right; }
        .err { color: #c0392b; } .err code { background: rgba(128,128,128,.15);
          padding: 1px 6px; border-radius: 5px; }
        /* The install command is the one thing on that screen to act on, so it
           reads as a command rather than as more of the red error text. */
        .installhint { color: #e9e9ea; background: rgba(128,128,128,.18);
          padding: 8px 10px; border-radius: 6px; margin: 6px 0;
          font: 12px ui-monospace, SFMono-Regular, Menlo, monospace;
          white-space: pre-wrap; word-break: break-word; user-select: all; }
        .hint { font-size: 12px; color: #888; margin: 4px 0; }
        .txsrc { color: #888; }
        .audiorow { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
          margin: 4px 0 6px; }
        .audiorow select { font: inherit; font-size: 13px; padding: 4px 6px;
          border-radius: 7px; border: 1px solid rgba(128,128,128,.4);
          background: transparent; color: inherit; }
        .audioprogress { display: flex; align-items: center; gap: 8px; margin: 0 0 10px;
          min-height: 14px; }
        .audiostatus { font-size: 12px; color: #888; }
        .audiostatus.audioerr { color: #c0392b; }
        .playerrow { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
        .playerrow audio { flex: 1; min-width: 0; }
        .dl { flex: 0 0 auto; padding: 6px 10px; font-size: 15px; line-height: 1.2; }
        .stopping { border-color: #c00; color: #c00; }
        .askwrap { margin-top: 20px; border-top: 1px solid rgba(128,128,128,.25);
          padding-top: 14px; }
        .asktoggle { font-size: 13px; }
        .asklog { display: flex; flex-direction: column; gap: 10px; margin: 12px 0; }
        .asklog:empty { margin: 0; }
        .msg { max-width: 92%; padding: 8px 12px; border-radius: 12px; font-size: 14px; }
        .msg p { margin: 0 0 8px; } .msg p:last-child { margin: 0; }
        .msg ul, .body ul { margin: 6px 0; padding-left: 20px; }
        .msg li, .body li { margin: 2px 0; }
        .msg.you { align-self: flex-end; background: rgba(128,128,128,.16);
          border-bottom-right-radius: 4px; }
        .msg.bot { align-self: flex-start; background: rgba(128,128,128,.08);
          border-bottom-left-radius: 4px; }
        .msg.bot.pending::after { content: "▋"; opacity: .5; }
        .ts { color: #c00; cursor: pointer; font-variant-numeric: tabular-nums;
          text-decoration: underline dotted; text-underline-offset: 2px; }
        @media (prefers-color-scheme: dark) { .ts { color: #ff7b72; } }
        .askrow { display: flex; gap: 8px; align-items: flex-end; }
        .askinput { flex: 1; min-width: 0; font: inherit; font-size: 14px;
          padding: 8px 10px; border-radius: 9px; resize: none; max-height: 140px;
          border: 1px solid rgba(128,128,128,.4); background: transparent;
          color: inherit; }
        .askstatus { font-size: 12px; color: #888; min-height: 14px; margin-top: 6px; }
        .shead { font-size: 14px; font-weight: 600; margin: 16px 0 6px;
          text-transform: none; letter-spacing: 0; opacity: 1; }
        .writing { font-size: 13px; color: #888; margin: 10px 0 4px; }
        .sponsor { margin-top: 18px; padding: 12px 14px; border-radius: 10px;
          background: rgba(128,128,128,.1); font-size: 13px; line-height: 1.5; }
        .sponsor .srow { display: flex; gap: 10px; align-items: center;
          margin-top: 10px; flex-wrap: wrap; }
        .sponsor a.sbtn { text-decoration: none; padding: 5px 12px; border-radius: 7px;
          border: 1px solid rgba(128,128,128,.4); color: inherit; font-size: 13px; }
        .sponsor button { font-size: 12px; padding: 4px 8px; }
        .askstatus.askerr { color: #c0392b; }
        .vpreview { padding: 4px 9px; font-size: 13px; line-height: 1.2; }
        .vpreview[disabled] { opacity: .55; cursor: default; }
        .circ { flex: 0 0 auto; display: none; }
        .circ.on { display: inline-block; }
        .circ.indet { animation: circspin 0.9s linear infinite; }
        .circ-bg { fill: none; stroke: rgba(128,128,128,.25); stroke-width: 4; }
        .circ-fg { fill: none; stroke: #c00; stroke-width: 4; stroke-linecap: round;
          transform: rotate(-90deg); transform-origin: 50% 50%;
          stroke-dasharray: 97.4; stroke-dashoffset: 97.4;
          transition: stroke-dashoffset .4s ease; }
        .circ.indet .circ-fg { stroke-dasharray: 24 74; stroke-dashoffset: 0; transition: none; }
        @keyframes circspin { to { transform: rotate(360deg); } }
      </style>
      <div class="backdrop" part="backdrop">
        <div class="panel" role="dialog" aria-modal="true" aria-labelledby="tldw-h" tabindex="-1">
          <div class="row">
            <h1 id="tldw-h">TL;DW</h1>
            <div class="btns">
              <button class="regen" hidden title="Summarize again, ignoring the cached summary (keeps the transcript)">↻</button>
              <button class="copy" hidden>Copy</button>
              <button class="close" aria-label="Close">✕</button>
            </div>
          </div>
          <div class="content"></div>
        </div>
      </div>`;
    (document.fullscreenElement || document.body).appendChild(host);

    // The shadow root is open, so the page's own scripts can reach our buttons and
    // .click() them -- adding a channel, accepting minutes of transcription. Only a
    // real click gets past this. (This file never .click()s its own controls.)
    root.addEventListener("click", (e) => {
      if (!e.isTrusted) e.stopImmediatePropagation();
    }, true);
    root.querySelector(".close").addEventListener("click", close);
    root.querySelector(".backdrop").addEventListener("mousedown", (e) => {
      if (e.target === e.currentTarget) close();
    });
    root.querySelector(".panel").focus();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keyup", shieldKey, true);
    window.addEventListener("keypress", shieldKey, true);
    return root.querySelector(".content");
  }

  // Is this key event coming from inside our modal? Events crossing a shadow
  // boundary are retargeted, so the page sees our host <div> as the target — which
  // is precisely why YouTube's "is the user typing?" check doesn't recognize our
  // textarea and applies its shortcuts to it.
  function fromModal(e) {
    const path = e.composedPath ? e.composedPath() : [];
    return path.length ? path.indexOf(host) !== -1 : !!(host && host.contains(e.target));
  }

  // Swallow every key typed inside the modal before the page can act on it.
  //
  // This has to run on `window` in the capture phase. YouTube binds space and the
  // arrows as capture-phase listeners on `document` (they're scroll keys, so it
  // grabs them early), which run BEFORE the event reaches our input — a
  // stopPropagation() from the input's own handler is too late, so every space you
  // type pauses the video. Letter shortcuts like `m` bubble, so those were already
  // being stopped; the two together are why the behaviour looked inconsistent.
  // Capture order is window -> document, so this is the one place ahead of both.
  function shieldKey(e) {
    if (host && fromModal(e)) e.stopPropagation();
  }

  function onKey(e) {
    // Real keys only. This listens on `window`, so the page's own scripts could
    // otherwise type into the (open) shadow root and press Enter -- sending a
    // question, an unbudgeted model call, without the user.
    if (!host || !e.isTrusted) return;
    const mine = fromModal(e);
    if (mine) e.stopPropagation();
    if (e.key === "Escape") { e.stopPropagation(); close(); return; }

    // The chat box's own keydown handler can't run any more (this shield stops the
    // event before it gets there), so Enter-to-send lives here.
    const target = (e.composedPath && e.composedPath()[0]) || e.target;
    const typing = mine && target &&
      (target.tagName === "TEXTAREA" || target.tagName === "INPUT");
    if (typing) {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submitQuestion(); }
      return;                          // never trap Tab away from a text box
    }
    if (e.key === "Tab") {
      const f = root.querySelectorAll(
        "button:not([hidden]):not([disabled]), select:not([disabled]), " +
        "textarea:not([disabled]), audio");
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && root.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && root.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  function close(opts) {
    const policy = closePolicy(opts, closeAction);
    if (stageTimer) { clearTimeout(stageTimer); stageTimer = null; }
    // creepTimer is deliberately NOT cleared on the background path below: it only
    // advances progressPct and calls applyWidth(), which is a no-op while unmounted,
    // so the bar goes on tracking real elapsed time instead of freezing at the
    // moment you closed the panel. clearTimers() still retires it on completion.
    if (!policy.background && creepTimer) { clearInterval(creepTimer); creepTimer = null; }

    if (policy.background) {
      // Leave every in-flight port — and its keepalive ping — connected. That ping
      // is the ONLY thing keeping the MV3 worker alive; drop it and Chrome suspends
      // the worker mid-fetch, which is exactly what used to kill a summary when you
      // clicked away. The result lands in the worker's cache either way.
      if (requestActive) backgrounded = true;
      resetStream();                  // drop the MediaSource; the finished clip is
                                      // still cached for an instant re-Listen
      unmount();
      return;
    }

    // Abort: stop the work, explicitly where a bare disconnect wouldn't (speak and
    // ask both keep going through a plain disconnect by design).
    if (busy && audioPort) { try { audioPort.postMessage({ type: "stopSpeak" }); } catch (_) {} }
    if (asking && askPort) { try { askPort.postMessage({ type: "stopAsk" }); } catch (_) {} }
    // A transcription is the longest-running thing here, so "Stop and discard"
    // has to reach it too. A bare disconnect would leave it saturating the CPU
    // for minutes after the user asked for it to stop.
    if (txLive) { stopTranscribe(txLive.url); txLive = null; }
    clearTimers();
    teardownAudio();
    teardownAsk();
    // ...and any in-flight segment fetch (NOT the skip engine, which runs after the
    // modal closes). keepSeg is the exception: streaming skip playback closes the
    // modal on the FIRST clip and still needs the port — and its keepalive ping —
    // for the clips Claude hasn't found yet.
    if (!policy.keepSeg) teardownSeg();
    backgrounded = false;
    requestActive = false;            // suppress late port errors after a manual close
    if (port) { try { port.disconnect(); } catch (_) {} port = null; }
    unmount();
  }

  function unmount() {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", shieldKey, true);
    window.removeEventListener("keypress", shieldKey, true);
    if (host && host.parentNode) host.parentNode.removeChild(host);
    host = root = null;
    if (askLive) askLive.bubble = null;   // don't render deltas into a detached node
    if (lastFocused && lastFocused.focus) { try { lastFocused.focus(); } catch (_) {} }
  }

  // --- What the server would otherwise ask YouTube for ---------------------------
  //
  // YouTube no longer serves captions to anything that isn't the player. The
  // timedtext endpoint answers 429 to yt-dlp and to curl, and 200-with-an-empty-body
  // to a fetch made from this page -- it wants a proof-of-origin token we can't mint.
  // Measured, for all of json3/vtt/raw, which is why the previous version of this
  // function could only ever report "captions-empty".
  //
  // The one copy of the captions still within reach is the transcript *panel*: the
  // page loads that for itself, through its own session. So we open the panel, read
  // what it rendered, and put it back the way we found it.
  //
  // Doing this in the content script rather than the worker keeps it inside the
  // page's own origin and session -- no host permission and no MAIN-world injection
  // (the first attempt at this, which the activeTab grant doesn't cover).

  const CLOCK = /^\d{1,2}(?::\d{2}){1,2}$/;
  const SEGMENT_ROWS = "transcript-segment-view-model, ytd-transcript-segment-renderer";
  const PANEL = "ytd-engagement-panel-section-list-renderer";
  const TRANSCRIPT_BUTTON = "ytd-video-description-transcript-section-renderer button";
  // A panel that is going to fill starts doing so in well under a second (measured
  // at ~300ms against a real page). This ceiling is therefore not about patience but
  // about giving up: every second spent here on a video whose panel will never fill
  // is a second added to the summary, because the server's fallback can't start
  // until we've answered.
  const PANEL_WAIT_MS = 8000;      // for the panel's first row to appear
  const PANEL_SETTLE_MS = 5000;    // ...and for the last one, once they're arriving
  const PANEL_POLL_MS = 200;
  // YouTube is a single-page app. Clicking from video A to B leaves A's metadata
  // tags in <head> for good, and A's transcript rows in the DOM for ~2.3s, until
  // ytd-watch-metadata's own video-id flips to B -- at which instant its title and
  // owner are already B's and the old rows are gone (measured live, 3/3). So nothing
  // is read until that flip; this is how long to wait for it before letting the
  // server fetch instead.
  const PAGE_SYNC_MS = 5000;
  // Sent with every page object, so the server can tell this extension from one
  // that predates the sync check (whose metadata after a navigation is stale).
  const PAGE_V = 2;
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function clockToMs(text) {
    const parts = String(text).trim().split(":");
    if (parts.length < 2 || parts.length > 3) return null;
    let secs = 0;
    for (const part of parts) {
      if (!/^\d+$/.test(part)) return null;
      secs = secs * 60 + Number(part);
    }
    return secs * 1000;
  }

  function isoDurationMs(iso) {
    const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(iso || "").trim());
    if (!m) return null;
    const ms = ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000;
    return ms > 0 ? ms : null;
  }

  // A panel row is read structurally, not by class name: YouTube's generated class
  // names churn, but "the timestamp is the child that reads like a clock, the words
  // are what's left" has held across both the old renderer and the current one. The
  // row also carries a screen-reader twin of the timestamp ("5 seconds") which is
  // English-only, so it's dropped by class rather than by matching its text.
  function rowStartMs(row) {
    const stamp = row.querySelector(".segment-timestamp");
    if (stamp) return clockToMs(stamp.textContent || "");
    for (const el of row.querySelectorAll("*")) {
      if (el.children.length) continue;
      const text = (el.textContent || "").trim();
      if (CLOCK.test(text)) return clockToMs(text);
    }
    return null;
  }

  function rowText(row) {
    const direct = row.querySelector(".segment-text");
    if (direct) return (direct.textContent || "").trim();
    const parts = [];
    for (const el of row.children) {
      const text = (el.textContent || "").trim();
      if (!text || CLOCK.test(text)) continue;
      if (/a11y/i.test(String(el.className || ""))) continue;
      parts.push(text);
    }
    return parts.join(" ").trim();
  }

  function readTranscriptRows(doc) {
    const cues = [];
    for (const row of (doc || document).querySelectorAll(SEGMENT_ROWS)) {
      const start = rowStartMs(row);
      const text = rowText(row);
      if (start !== null && text) cues.push({ start_ms: start, text });
    }
    return cues;
  }

  // The panel that holds the transcript. Finding it by its rows alone would miss
  // the case this whole thing has to handle -- a panel that opened and never
  // filled -- and we would leave it open on a page we were only supposed to read.
  function transcriptPanel(doc) {
    const panels = Array.prototype.slice.call(
      (doc || document).querySelectorAll(PANEL));
    const named = (p) => /transcript/i.test(p.getAttribute("target-id") || "");
    const open = (p) => (p.getAttribute("visibility") || "").includes("EXPANDED");
    return panels.find((p) => p.querySelector(SEGMENT_ROWS))
      || panels.find((p) => named(p) && open(p))
      || panels.find(named)
      || null;
  }

  // The live metadata block for this video, or null. An attribute comparison, never
  // a selector built from the id, and every block is considered -- not just the
  // first, which may be a stale one.
  function watchMetadataFor(videoId, doc) {
    if (typeof videoId !== "string" || !VIDEO_ID.test(videoId)) return null;
    const blocks = (doc || document).querySelectorAll("ytd-watch-metadata");
    for (const el of blocks) {
      if (el.getAttribute("video-id") === videoId) return el;
    }
    return null;
  }

  // Are the page's <head> tags about this video? They're written once per full
  // load, so after an in-page navigation they describe the first video.
  function tagsAreFor(videoId, doc) {
    const el = (doc || document).querySelector('meta[itemprop="identifier"]');
    return !!el && VIDEO_ID.test(videoId || "")
      && (el.getAttribute("content") || "").trim() === videoId;
  }

  // "synced": the live block is this video's. "fresh-load": a layout with no
  // video-id'd block at all, on a full page load of this video -- read as before,
  // without waiting. "waiting": anything else, including a missing or bad id.
  function pageSync(videoId, doc) {
    const d = doc || document;
    if (watchMetadataFor(videoId, d)) return "synced";
    const anyBlock = Array.prototype.some.call(
      d.querySelectorAll("ytd-watch-metadata"),
      (el) => el.getAttribute("video-id") !== null);
    if (!anyBlock && tagsAreFor(videoId, d)) return "fresh-load";
    return "waiting";
  }

  // Title, channel and duration. From the page's own metadata tags when they are
  // about this video (no request, and the duration matters: the last cue's
  // timestamp is where the final sentence *starts*). Otherwise from the live block
  // for this video, with no duration -- the player's own clock reads the ad's
  // length during an ad, and a missing duration only makes the server end the last
  // cue a little early, never wrongly.
  function pageMeta(doc, videoId) {
    const d = doc || document;
    if (tagsAreFor(videoId, d)) {
      const attr = (sel, name) => {
        const el = d.querySelector(sel);
        return el ? (el.getAttribute(name) || "").trim() : "";
      };
      const text = (sel) => {
        const el = d.querySelector(sel);
        return el ? (el.textContent || "").trim() : "";
      };
      const out = {
        title: attr('meta[name="title"]', "content")
          || text("#above-the-fold h1, ytd-watch-metadata h1"),
        channel: attr('span[itemprop="author"] link[itemprop="name"]', "content")
          || text("#owner #channel-name a, ytd-channel-name a"),
      };
      const ms = isoDurationMs(attr('meta[itemprop="duration"]', "content"));
      if (ms) out.duration_ms = ms;
      return out;
    }
    const block = watchMetadataFor(videoId, d);
    if (!block) return {};
    const inner = (sel) => {
      const el = block.querySelector(sel);
      return el ? (el.textContent || "").trim() : "";
    };
    return { title: inner("#title h1"), channel: inner("#owner ytd-channel-name a") };
  }

  // Wait for the row count to stop growing: the panel streams its segments in, so
  // the first row appearing does not mean the last one has.
  async function settledRows(deadlineMs) {
    let previous = -1;
    let count = readTranscriptRows().length;
    const until = Date.now() + deadlineMs;
    while (count !== previous && Date.now() < until) {
      previous = count;
      await sleep(PANEL_POLL_MS);
      count = readTranscriptRows().length;
    }
    return count;
  }

  // Always resolves. A failure here just means the server fetches instead, and the
  // status says which failure it was -- silence made the first version undiagnosable.
  // Every result carries page_v, failures included: a current extension's failure
  // must not be logged as an out-of-date one.
  //
  // `isCurrent` says whether the run that asked is still wanted; a cancelled run
  // must not open YouTube's panel on its way out.
  async function collectPageTranscript(videoId, isCurrent) {
    const stillWanted = () => typeof isCurrent !== "function" || isCurrent();
    try {
      // Nothing is read -- not the metadata, not "is the panel already open?" --
      // until the page is about this video. The first check costs no wait.
      const started = Date.now();
      let sync = pageSync(videoId);
      while (sync === "waiting") {
        if (!stillWanted()) return { page_v: PAGE_V, status: "cancelled" };
        if (Date.now() - started >= PAGE_SYNC_MS) {
          return { page_v: PAGE_V, status: "page-not-synced" };
        }
        await sleep(PANEL_POLL_MS);
        sync = pageSync(videoId);
      }
      const syncedMs = Date.now() - started;
      const meta = { ...pageMeta(document, videoId), page_v: PAGE_V };
      const already = readTranscriptRows().length > 0;
      if (!already) {
        const button = document.querySelector(TRANSCRIPT_BUTTON);
        if (!button) return { ...meta, status: "no-transcript-button" };
        if (!stillWanted()) return { page_v: PAGE_V, status: "cancelled" };
        // The button lives in the collapsed description; it doesn't need to be
        // on screen to be clicked, but the panel it opens takes a moment to fill.
        button.click();
        const until = Date.now() + PANEL_WAIT_MS;
        while (Date.now() < until && !readTranscriptRows().length) {
          await sleep(PANEL_POLL_MS);
        }
      }
      const count = await settledRows(PANEL_SETTLE_MS);
      const cues = readTranscriptRows();
      if (!already) restoreTranscriptPanel();
      if (!count || !cues.length) {
        // The panel opened but never filled: YouTube refused its own get_transcript
        // call. Seen on videos whose captions aren't auto-generated.
        return { ...meta, status: "panel-empty" };
      }
      return { ...meta, cues, status: "ok-panel (" + cues.length + " cues, synced "
        + syncedMs + "ms)" };
    } catch (e) {
      return { page_v: PAGE_V, status: "error-" + ((e && e.name) || "unknown") };
    }
  }

  // Put the panel back. We opened it to read it; leaving it open would rearrange the
  // page around someone who only asked for a summary.
  function restoreTranscriptPanel() {
    try {
      const panel = transcriptPanel();
      const close = panel && panel.querySelector("#visibility-button button");
      if (close) close.click();
    } catch (_) {}
  }

  // What the cache probe's answer means. A hit is a finished summary, delivered
  // exactly as a streamed one would be. Anything else -- a miss, a 404 from an
  // older server, an error -- means "do what we always did".
  function probeOutcome(m) {
    return m && m.hit && m.payload
      ? { type: "result", payload: m.payload, cached: true }
      : null;
  }

  // `opts.auto`: started by the page, not a click -- no panel, a quiet run whose
  // only sign is a notice when it's done, counted against the worker's budget.
  function startSummarize(url, videoId, refresh, transcribe, opts) {
    const auto = !!(opts && opts.auto === true);
    // Before any state changes: in a tab from before an extension reload this
    // throws, and a half-started run would leave requestActive set for good.
    let fresh;
    try { fresh = api.runtime.connect({ name: "tldw" }); } catch (_) {
      clearTimers();
      cancelAutoCheck();
      port = null;
      currentRun = null;
      autoRunVid = null;
      requestActive = false;
      backgrounded = false;
      if (!autoDead) console.info("[TL;DW auto] refresh this tab: the extension was reloaded");
      autoDead = true;
      if (!auto) showError("TL;DW was reloaded since you opened this tab. "
        + "Refresh the page, then try again.");
      return;
    }
    // A new run abandons whatever the last one left connected (mount() no longer
    // does this, and it must not — see the comment there).
    clearTimers();
    if (port) { try { port.disconnect(); } catch (_) {} port = null; }
    lastProgress = null;
    partialState = null;
    txLive = null;
    pendingOffer = null;      // an old offer must not answer this run's notice
    progressPct = 0;          // only showLoading reset it, and a quiet run skips that
    if (!auto) showLoading();
    requestActive = true;
    currentVideoId = videoId;
    backgrounded = false;
    if (auto) backgrounded = true;
    autoRunVid = auto ? videoId : null;
    const myPort = port = fresh;
    const run = currentRun = { url, videoId, auto, sent: false, port: myPort };
    // The automatic wording, only while this is still an automatic run: clicking
    // the toolbar mid-run makes it the user's own.
    const autoWording = () => auto && run.auto && autoRunVid === videoId;
    // Read the page's transcript, then ask for a summary: the flow as it has
    // always been, and what every miss falls back to.
    // This run's own video and liveness -- never currentVideoId, which a newer run
    // for another video may already have replaced.
    const isCurrent = () => requestActive && port === myPort;
    const summarizeFromPage = () => collectPageTranscript(videoId, isCurrent).then((page) => {
      // Cancelled -- or superseded by a newer run, for another video -- while we
      // were reading. Checking requestActive alone isn't enough: a newer run sets
      // it again, and this video's transcript would go out on that run's request.
      if (!requestActive || port !== myPort) return;
      run.sent = true;
      const msg = { type: "summarize", url, videoId, refresh: !!refresh,
                    page, transcribe: !!transcribe };
      // run.auto, not auto: a toolbar click before this point made the run the
      // user's, and the user's runs are never counted against the budget.
      if (run.auto) { msg.auto = true; run.sentAuto = true; }
      myPort.postMessage(msg);
    });
    const finished = () => {
      if (currentRun === run) currentRun = null;
      if (autoRunVid === videoId) autoRunVid = null;
    };
    myPort.onMessage.addListener((m) => {
      // A port that is no longer the live one is either draining (see
      // leaveAutoRun) or abandoned. Either way it never touches this panel.
      if (port !== myPort) { onDrainMessage(myPort, m); return; }
      if (!requestActive) return;
      if (m.type === "autoPaused") {
        requestActive = false;
        clearTimers();
        try { myPort.disconnect(); } catch (_) {}
        port = null;
        const watching = !backgrounded && host;
        backgrounded = false;
        finished();
        // Re-attached in the moment between the send and the refusal: the open
        // panel must not sit on "Starting…".
        if (watching) showError("Automatic summaries are paused for now. "
          + "Click TL;DW again to summarize this video.");
        else showPausedNotice(m.limit);
        return;
      }
      if (m.type === "probe") {
        const hit = probeOutcome(m);
        if (!hit) { summarizeFromPage(); return; }
        m = hit;          // falls through to the ordinary result handling below
      }
      if (m.type === "progress") {
        lastProgress = m;          // replayed if the panel is re-opened mid-run
        // Once the summary is on screen the loading bar is gone; don't redraw it.
        if (!partialState) updateProgress(m.message, m.percent, m.creep);
        return;
      }
      if (m.type === "meta" || m.type === "partial") { onPartial(m); return; }
      if (m.type === "transcribing") {
        txLive = { url };
        if (!partialState) addStopControl(url);
        // The ordinary ceiling is sized for a model call and would declare failure
        // part-way through a wait that is behaving exactly as promised.
        if (safetyTimer) clearTimeout(safetyTimer);
        safetyTimer = setTimeout(() => {
          if (!requestActive) return;
          requestActive = false;
          const automatic = autoWording();
          finished();
          const msg = "Transcribing is taking longer than expected. It may still "
            + "finish on the server — try again in a few minutes.";
          if (backgrounded) {
            endBackground((automatic ? "Automatic summary failed: " : "") + msg, "error");
          } else showError(msg);
        }, 2460000);
        return;
      }
      if (m.type === "needsTranscription") {
        requestActive = false;
        partialState = null;
        txLive = null;
        finished();
        pendingOffer = { offer: m.offer, url, videoId };
        if (backgrounded) {
          // The panel was closed deliberately. Say there's something to decide and
          // let them come back to it, rather than reopening over the video.
          endBackground("TL;DW needs your answer about this video — click to see it",
                        "offer");
          return;
        }
        showTranscribeOffer(m.offer, url, videoId);
        return;
      }
      requestActive = false;
      partialState = null;
      txLive = null;
      const automatic = autoWording();
      finished();
      if (m.type === "result") {
        // Went out as automatic (logged so by the server), whatever it is now -- a
        // click after the send makes it the user's, and showing it is the read.
        if (run.sentAuto) autoResults.add(videoId);
        if (backgrounded) {
          lastPayload = m.payload;
          lastCached = !!m.cached;
          if (automatic) {
            badgeVid = videoId;
            sendBadge("badge:set");
            logAuto(videoId, "badge");
          }
          endBackground(automatic
            ? "TL;DW summarized this video for you — click to read"
            : "TL;DW summary ready — click to read", "ready");
        } else showResult(m.payload, m.cached);
      } else if (m.type === "error") {
        if (backgrounded) {
          endBackground((automatic ? "Automatic summary failed: " : "") + m.error, "error");
        } else showError(m.error);
      }
    });
    myPort.onDisconnect.addListener(() => {
      if (port !== myPort) { endDrain(myPort); return; }
      if (!requestActive) return;
      requestActive = false;
      const automatic = autoWording();
      finished();
      const msg = "Lost connection to the extension worker. Click TL;DW to try again.";
      if (backgrounded) endBackground((automatic ? "Automatic summary failed: " : "") + msg,
                                      "error");
      else showError(msg);
    });
    // Ask whether a summary already exists before reading the page. Reading it
    // opens YouTube's transcript panel -- 0.5 to 13 seconds and a request to
    // YouTube -- and used to happen even for a summary already in the cache. A
    // refresh or an accepted transcription wants new work, so those go straight
    // to the page as before.
    if (refresh || transcribe) summarizeFromPage();
    else {
      myPort.postMessage({ type: "probeCache", url, videoId,
                           ...(run.auto ? { auto: true } : {}) });
      if (run.auto) run.sentAuto = true;
    }
    // Heartbeat: the page never suspends, so pinging every 20s keeps the MV3 service
    // worker alive through a long (60s+) summarize that would otherwise be killed.
    pingTimer = setInterval(() => {
      try { myPort.postMessage({ type: "ping" }); } catch (_) {}
    }, 20000);
    // Transcribing audio legitimately runs for many minutes; the ordinary ceiling
    // would fire part-way through a wait the user has already agreed to.
    safetyTimer = setTimeout(() => {
      if (!requestActive || port !== myPort) return;
      requestActive = false;
      const automatic = autoWording();
      finished();
      const msg = "This is taking too long. Make sure `tldw serve` is running, then try again.";
      if (backgrounded) endBackground((automatic ? "Automatic summary failed: " : "") + msg,
                                      "error");
      else showError(msg);
    }, transcribe ? 2460000 : 160000);
  }

  // --- leaving a video while its automatic run is still going ----------------------
  //
  // Dropping the port would let the MV3 worker be suspended mid-fetch (the ping is
  // the only thing keeping it alive), and a summary already paid for would never be
  // cached. So a run whose summarize has gone out is *drained*: its port keeps its
  // own ping until it finishes, and nothing is shown. One that hasn't sent yet is
  // just dropped. One that is transcribing is stopped -- that is up to 40 minutes
  // of CPU for a video the user left, with no Stop button anywhere.
  const DRAIN_CAP_MS = 160000;
  const DRAIN_TERMINAL = ["result", "error", "needsTranscription", "autoPaused"];

  function leaveAutoRun() {
    const run = currentRun;
    autoRunVid = null;
    if (!run || !run.auto || port !== run.port) return;
    // The old run's timers first: its ping and safety timer act on `port`/
    // `requestActive`, which are about to belong to the next run.
    clearTimers();
    requestActive = false;
    backgrounded = false;
    partialState = null;
    lastProgress = null;
    port = null;
    currentRun = null;
    if (txLive) {
      stopTranscribe(txLive.url, run.port);
      txLive = null;
      try { run.port.disconnect(); } catch (_) {}
      logAuto(run.videoId, "stopped transcription");
      return;
    }
    if (!run.sent) {
      try { run.port.disconnect(); } catch (_) {}
      logAuto(run.videoId, "dropped");
      // Nothing was sent or counted, so coming back may start it again (and log it).
      autoHandled.delete(run.videoId);
      for (const k of Array.from(autoLogged)) {
        if (k.startsWith(run.videoId + "|")) autoLogged.delete(k);
      }
      return;
    }
    startDrain(run.port, run.url);
    logAuto(run.videoId, "drained");
  }

  function startDrain(p, url) {
    const ping = setInterval(() => {
      try { p.postMessage({ type: "ping" }); } catch (_) {}
    }, 20000);
    const cap = setTimeout(() => endDrain(p), DRAIN_CAP_MS);
    drains.set(p, { ping, cap, url });
  }

  function onDrainMessage(p, m) {
    const d = drains.get(p);
    if (!d || !m) return;
    if (m.type === "transcribing") {
      stopTranscribe(d.url, p);
      endDrain(p);
    } else if (DRAIN_TERMINAL.includes(m.type)) {
      endDrain(p);
    }
  }

  function endDrain(p) {
    const d = drains.get(p);
    if (!d) return;
    clearInterval(d.ping);
    clearTimeout(d.cap);
    drains.delete(p);
    try { p.disconnect(); } catch (_) {}
  }

  function showLoading() {
    const c = mount();
    progressPct = 0;
    c.innerHTML = `
      <div class="status">
        <div><span class="spinner"></span><span class="msg">Starting…</span></div>
        <div class="bar"><div class="fill"></div></div>
        <div class="pct">0%</div>
      </div>`;
  }

  // Only for transcription: everything else here finishes in under a minute, so a
  // stop button would be noise. An eight-minute job without one is a trap.
  function addStopControl(url) {
    const status = root && root.querySelector(".status");
    if (!status) return;
    const row = document.createElement("div");
    row.className = "audiorow";
    const btn = document.createElement("button");
    btn.className = "stoptx";
    btn.textContent = "⏹ Stop transcribing";
    btn.setAttribute("aria-label", "Stop transcribing this video's audio");
    btn.addEventListener("click", () => {
      btn.disabled = true;
      btn.textContent = "Stopping…";
      stopTranscribe(url);
    });
    row.appendChild(btn);
    status.appendChild(row);
  }

  function updateProgress(msg, pct, creep) {
    const el = root && root.querySelector(".status .msg");
    if (el) el.textContent = msg;
    if (typeof pct === "number") setProgress(pct, !!creep);
  }

  function setProgress(target, creep) {
    progressPct = Math.max(progressPct, target);
    applyWidth();
    // Only the long step (Claude) eases forward; quick early steps just jump.
    if (creep) startCreep();
  }

  function applyWidth() {
    if (!root) return;
    const fill = root.querySelector(".bar .fill");
    const pct = root.querySelector(".pct");
    if (fill) fill.style.width = progressPct.toFixed(1) + "%";
    if (pct) pct.textContent = Math.round(progressPct) + "%";
  }

  function startCreep() {
    if (creepTimer) return;
    // Linear ~1%/s (no front-loading -> no false optimism); only the last sliver
    // eases. If Claude finishes early the result snaps ahead (pleasant surprise).
    creepTimer = setInterval(() => {
      if (progressPct < 88) progressPct += 0.6;
      else if (progressPct < CREEP_CEILING) progressPct += (CREEP_CEILING - progressPct) * 0.05;
      applyWidth();
    }, 600);
  }

  function clearTimers() {
    if (stageTimer) { clearTimeout(stageTimer); stageTimer = null; }
    if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (creepTimer) { clearInterval(creepTimer); creepTimer = null; }
  }

  // A summary that finished while the panel was closed. Don't yank the modal back
  // open over whatever they're watching — stash it, say so, and let them choose.
  function endBackground(message, kind) {
    clearTimers();
    if (port) { try { port.disconnect(); } catch (_) {} port = null; }
    backgrounded = false;
    requestActive = false;
    toast(message, kind);
  }

  // The toolbar badge, for the automatic summary waiting in this tab. Sends never
  // throw: after an extension reload sendMessage throws outright, and with no reply
  // its promise rejects.
  function sendRuntime(msg) {
    try { Promise.resolve(api.runtime.sendMessage(msg)).catch(() => {}); } catch (_) {}
  }

  function sendBadge(type) { sendRuntime({ type }); }

  // A summary is on screen: if it's one an automatic run produced, it's been read,
  // and only now does it count towards "videos TL;DW'd". Once per video per page.
  function servedShown(p) {
    if (p && autoResults.has(p.video_id)) {
      autoResults.delete(p.video_id);
      sendRuntime({ type: "usage:served", video_id: p.video_id });
    }
  }

  // A summary is on screen: if it's the one the badge was announcing, it's read.
  function badgeShown(p) {
    if (badgeVid && p && p.video_id === badgeVid) {
      badgeVid = null;
      sendBadge("badge:clear");
    }
  }

  // kind: "ready" (opens the summary), "offer" (opens the transcription question),
  // "error", or "notice" (just information: no click action). Mounted where the
  // panel and the pill go, so it shows in fullscreen too.
  function toast(message, kind) {
    if (liveToast) liveToast.dismiss(true);
    const old = document.getElementById("tldw-toast");
    if (old && old.parentNode) old.parentNode.removeChild(old);
    const el = document.createElement("div");
    el.id = "tldw-toast";
    el.setAttribute("role", "status");
    const isError = kind === "error";
    const opens = kind === "ready" || kind === "offer";
    el.style.cssText =
      "position:fixed;z-index:2147483647;bottom:84px;right:24px;max-width:320px;" +
      "background:" + (isError ? "#4a1f1f" : "#1e1f24") + ";color:#e9e9ea;" +
      "font:14px system-ui,-apple-system,sans-serif;padding:10px 14px;border-radius:10px;" +
      "box-shadow:0 6px 24px rgba(0,0,0,.45);line-height:1.4;" +
      "cursor:" + (opens || isError ? "pointer" : "default") + ";";
    el.textContent = message;
    const dismiss = (replaced) => {
      if (el.parentNode) el.parentNode.removeChild(el);
      if (!liveToast || liveToast.el !== el) return;
      liveToast = null;
      if (!replaced) showStaleNotice();     // it may have been waiting for this one
    };
    liveToast = { el, kind, dismiss };
    // It lives in the page's own DOM, so the page could click it: only a real
    // click opens anything.
    el.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      if (kind === "offer" || kind === "ready") {
        dismiss(true);
        if (kind === "ready") {
          if (lastPayload) showResult(lastPayload, lastCached);
        } else if (pendingOffer) {
          const p = pendingOffer;
          showTranscribeOffer(p.offer, p.url, p.videoId);
        }
        showStaleNotice();     // after the panel, so it lands on top of it, not behind
      } else if (isError) {
        dismiss();
      }
    });
    (document.fullscreenElement || document.body).appendChild(el);
    setTimeout(() => dismiss(), isError ? 12000 : 20000);
  }

  // Is there a notice an automatic run would spoil? Clicking "ready" or "offer"
  // opens something a new run replaces, and the out-of-date one must be seen.
  function noticeHolds() {
    return !!liveToast && ["ready", "offer", "stale"].includes(liveToast.kind);
  }

  // The background worker is running an older build than this page. Once per page,
  // only where it can be seen, and never over a summary's own notice.
  function showStaleNotice() {
    if (!staleWanted || staleShown || document.visibilityState !== "visible") return;
    if (noticeHolds()) return;
    staleShown = true;
    let firefox = false;
    try { firefox = api.runtime.getURL("").startsWith("moz-extension:"); } catch (_) {}
    toast("TL;DW was updated, but its background worker is still running the old "
      + "version, so some features may not work. To fix it, open "
      + (firefox ? "about:debugging" : "chrome://extensions")
      + ", click reload on TL;DW, then refresh your YouTube tabs.", "stale");
  }

  const BUILD_WAIT_MS = 2000;

  // Ask the worker which build it's running. Anything but a build string within 2s,
  // twice, is no answer -- whether the promise came back empty, rejected or never
  // settled, which browsers differ on -- and workers from before 1.7.0 never answer.
  // Always settles, so it can't hold automatic runs for good.
  function checkBuild() {
    let told = false;
    const stale = (build) => {
      if (told || buildSettled) return;
      told = true;
      buildSettled = true;
      if (!api.runtime || !api.runtime.id) return;    // this page is the old side
      console.info("[TL;DW] worker build " + (build || "(no answer)") + ", page build " + CH.BUILD);
      staleWanted = true;
      showStaleNotice();
    };
    const ask = (left) => {
      if (buildSettled) return;
      let reply;
      try {
        if (!api.runtime.id) throw new Error("gone");
        reply = api.runtime.sendMessage({ type: "build:check" });
      } catch (_) { buildSettled = true; return; }    // reloaded under us: not stale
      Promise.resolve(reply).then((r) => {
        const build = r && typeof r.build === "string" ? r.build : null;
        if (build === CH.BUILD) {
          buildSettled = true;
          staleWanted = false;                        // even if we'd already said so
          if (liveToast && liveToast.kind === "stale") liveToast.dismiss();
        } else if (build) stale(build);
      }).catch(() => {});
      setTimeout(() => {
        if (buildSettled) return;
        if (left > 0) ask(left - 1);
        else stale(null);
      }, BUILD_WAIT_MS);
    };
    ask(1);
  }

  // The worker refused an automatic run: the hourly or daily cap. Once per page.
  function showPausedNotice(limit) {
    if (pausedShown) return;
    pausedShown = true;
    const day = limit === "day";
    const n = CH ? (day ? CH.DAY_LIMIT : CH.HOUR_LIMIT) : (day ? 40 : 10);
    logAuto(currentVideoId || "", "paused (" + (day ? "day" : "hour") + ")");
    toast("TL;DW paused automatic summaries: " + n + " already "
      + (day ? "today" : "this hour") + ". Click the TL;DW button to summarize this one.",
      "notice");
  }

  // "" means the server couldn't size this video, which is different from "quick".
  // Quoting the smallest possible figure for a video of unknown length would be a
  // promise we have no basis for.
  function fmtEstimate(seconds) {
    const secs = Number(seconds) || 0;
    if (secs <= 0) return "";
    // Rounding first would make 30 seconds "about a minute", since JS rounds .5 up.
    if (secs < 60) return "under a minute";
    const mins = Math.round(secs / 60);
    return mins === 1 ? "about a minute" : `about ${mins} minutes`;
  }

  // A video with no captions. The audio can still be transcribed locally, but that
  // costs minutes of CPU, so it is offered rather than simply done.
  function showTranscribeOffer(offer, url, videoId) {
    if (!host) mount();
    clearTimers();
    pendingOffer = null;
    const c = root.querySelector(".content");
    if (!offer || offer.installed === false) {
      const hint = (offer && offer.install_hint) || "pipx inject youtube-tldw faster-whisper";
      c.innerHTML = `
        <div class="status err" role="status" aria-live="polite">
          <p>This video has no subtitles or auto-captions. TL;DW can transcribe the
          audio locally instead, but that needs Whisper, which isn't installed yet.</p>
          <p>Install it, then restart <code>tldw serve</code> and click TL;DW again:</p>
          <pre class="installhint">${esc(hint)}</pre>
          <p>If you installed tldw with pip rather than pipx, use
          <code>pip install faster-whisper</code> instead.</p>
        </div>`;
      return;
    }
    const estimate = fmtEstimate(offer.estimate_s);
    const howLong = estimate
      ? `that takes roughly <strong>${esc(estimate)}</strong>`
      : "its length isn't known, so this could take a while";
    c.innerHTML = `
      <div class="status" role="status" aria-live="polite">
        <p>This video has no subtitles or auto-captions.</p>
        <p>TL;DW can transcribe the audio on your own machine instead. For this
        video ${howLong}, and it will keep a CPU busy while it runs. The
        transcript is kept, so it only happens once.</p>
        <p class="hint">The first transcription also downloads a one-off
        ${esc(offer.model || "speech")} model (a few hundred MB).</p>
        <div class="audiorow">
          <button class="transcribe" aria-label="Transcribe this video's audio locally">Transcribe the audio</button>
        </div>
      </div>`;
    const btn = c.querySelector(".transcribe");
    if (btn) {
      btn.addEventListener("click", () => {
        startSummarize(url, videoId, false, true);
      });
    }
  }

  // Stop a transcription that is already running. Unlike closing the panel -- which
  // deliberately leaves work going -- this is an explicit cancel, and it travels
  // over the live port the worker is already listening on.
  function stopTranscribe(url, via) {
    const p = via || port;
    try { if (p) p.postMessage({ type: "stopTranscribe", url }); } catch (_) {}
  }

  function showError(msg) {
    if (!host) mount();
    clearTimers();
    const c = root.querySelector(".content");
    c.innerHTML = `<div class="status err">${esc(msg).replace(/`([^`]+)`/g, "<code>$1</code>")}</div>`;
  }

  // The action row, shared by the finished view and the one that fills in while
  // the summary is still being written. Same markup in both, so nothing below it
  // shifts when the result lands on top of whatever you're already reading.
  function audioRowHtml(pending) {
    const off = pending ? ' disabled title="Available once the summary is finished"' : "";
    return `
      <div class="audiorow">
        <button class="playkey"${off} aria-label="Play just the key moments in the YouTube player">⏭ Play key moments</button>
        <button class="listen"${off} aria-label="Generate spoken audio of this summary">🔊 Listen to summary</button>
        <select class="voice"${off} aria-label="Voice"></select>
        <button class="vpreview"${off} title="Hear a sample of this voice"
          aria-label="Preview the selected voice">▶ Preview</button>
      </div>
      <div class="audioprogress">
        <svg class="circ" viewBox="0 0 36 36" width="20" height="20" aria-hidden="true">
          <circle class="circ-bg" cx="18" cy="18" r="15.5"></circle>
          <circle class="circ-fg" cx="18" cy="18" r="15.5"></circle>
        </svg>
        <span class="audiostatus" aria-live="polite"></span>
      </div>
      <div class="audioslot"></div>`;
  }

  // --- The summary as it's written ----------------------------------------------
  //
  // The model spends ~35s generating after the first token arrives; the server now
  // forwards each key point and paragraph as it's finished, so reading can start
  // within seconds instead of waiting on the whole thing.
  function showPartial() {
    const st = partialState;
    if (!st || !st.meta) return;
    if (!host) mount();
    // The loading view's animation timers only; the keepalive ping and the safety
    // timeout belong to the request, which is still running.
    if (stageTimer) { clearTimeout(stageTimer); stageTimer = null; }
    if (creepTimer) { clearInterval(creepTimer); creepTimer = null; }
    const m = st.meta;
    root.querySelector(".content").innerHTML = `
      <div class="meta">${esc(m.channel)} · ${esc(m.original_length)} · writing…</div>
      <h1 style="margin-bottom:10px">${esc(m.title)}</h1>
      ${audioRowHtml(true)}
      <h2>Key points</h2><ul class="points">${st.points.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>
      <h2>Summary</h2><div class="body">${st.paragraphs.map(renderSummary).join("")}</div>
      <div class="writing"><span class="spinner"></span>Writing the summary…</div>`;
  }

  // Append rather than re-render, so the page doesn't flicker or lose a selection
  // on every new paragraph.
  function appendPartial(kind, text) {
    if (kind === "key_point") {
      const ul = root.querySelector(".points");
      if (ul) ul.insertAdjacentHTML("beforeend", `<li>${esc(text)}</li>`);
    } else if (kind === "paragraph") {
      const body = root.querySelector(".body");
      if (body) body.insertAdjacentHTML("beforeend", renderSummary(text));
    }
  }

  function onPartial(m) {
    if (m.type === "meta") {
      partialState = { meta: m.meta, points: [], paragraphs: [] };
    } else if (partialState) {
      const list = m.kind === "key_point" ? partialState.points
        : m.kind === "paragraph" ? partialState.paragraphs : null;
      if (!list) return;
      list.push(m.text);
    } else {
      return;
    }
    if (backgrounded) return;                    // panel closed: keep state, draw later
    if (m.type === "partial" && root && root.querySelector(".writing")) {
      appendPartial(m.kind, m.text);
    } else {
      showPartial();
    }
  }

  function showResult(p, cached) {
    badgeShown(p);
    servedShown(p);
    if (!host) mount();
    clearTimers();
    lastPayload = p;
    lastCached = !!cached;
    root.querySelector("#tldw-h").textContent = "TL;DW" + (cached ? " (cached)" : "");
    const c = root.querySelector(".content");
    const points = (p.key_points || []).map((k) => `<li>${esc(k)}</li>`).join("");
    c.innerHTML = `
      <div class="meta">${esc(p.channel)} · ${esc(p.original_length)} → ~${esc(p.length_label)} read${esc(trimmedNote())} ·
        <a href="${esc(p.source_url)}" target="_blank" rel="noopener noreferrer">original</a>${
          transcribedNote(p) ? ` · <span class="txsrc">${esc(transcribedNote(p))}</span>` : ""}</div>
      <div class="autorow" hidden></div>
      <h1 style="margin-bottom:10px">${esc(p.title)}</h1>
      ${audioRowHtml(false)}
      ${points ? `<h2>Key points</h2><ul class="points">${points}</ul>` : ""}
      <h2>Summary</h2><div class="body">${renderSummary(p.summary_md || "")}</div>
      ${p.rationale ? `<div class="rationale">${esc(p.rationale)}</div>` : ""}
      <div class="sponsor" hidden></div>
      <div class="askwrap">
        <button class="asktoggle" aria-expanded="false">💬 Ask about this video</button>
        <div class="askpanel" hidden>
          <div class="asklog" role="log" aria-live="polite" aria-label="Conversation"></div>
          <div class="askrow">
            <textarea class="askinput" rows="1" aria-label="Ask a question about this video"
              placeholder="Ask a question about this video…"></textarea>
            <button class="asksend">Send</button>
          </div>
          <div class="askstatus" aria-live="polite"></div>
        </div>
      </div>`;
    const again = root.querySelector(".regen");
    if (again) {
      again.hidden = false;
      again.onclick = () => {
        if (busy || requestActive || !lastPayload) return;
        // Deliberately keeps the cached transcript: this re-runs the model, it
        // doesn't re-download the video.
        startSummarize(lastPayload.source_url, lastPayload.video_id, true);
      };
    }
    const copy = root.querySelector(".copy");
    copy.hidden = false;
    copy.onclick = () => {
      navigator.clipboard.writeText(toMarkdown(p)).then(() => {
        copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500);
      });
    };
    setupVoiceSelect();
    root.querySelector(".listen").onclick = requestAudio;
    root.querySelector(".vpreview").onclick = previewVoice;
    setupAsk(p);
    maybeThank(p.stats);
    // Audio or key-moment work may still be running from before the panel was
    // closed. `busy` blocks a fresh request, so reflect that instead of rendering
    // buttons that silently do nothing when clicked.
    if (busy) {
      const play = root.querySelector(".playkey");
      const sel = root.querySelector(".voice");
      const prev = root.querySelector(".vpreview");
      if (play) play.disabled = true;
      if (sel) sel.disabled = true;
      if (prev) prev.disabled = true;
      if (audioPort) {
        setListenState("generating");          // still synthesizing — Stop works
        updateAudioStatus("Still generating audio…");
      } else {
        const listen = root.querySelector(".listen");
        if (listen) listen.disabled = true;
        updateAudioStatus("Still finding key moments…");
      }
    }
    root.querySelector(".playkey").onclick = requestSegments;
    settingsReady.then(renderAutoRow);
    // Restore a previously generated clip for this video this session.
    if (lastAudio && lastAudio.videoId === p.video_id && lastAudio.dataUrl) {
      renderAudio(lastAudio.dataUrl, true);
    }
  }

  function setupVoiceSelect() {
    const sel = root.querySelector(".voice");
    sel.innerHTML = VOICE_OPTIONS.map(
      (v) => `<option value="${esc(v.id)}">${esc(v.label)}</option>`).join("");
    // Promise form works in both Firefox (browser.*) and Chrome MV3 (chrome.*).
    api.storage.local.get({ voice: "amy" }).then((s) => {
      if (sel && [...sel.options].some((o) => o.value === s.voice)) sel.value = s.voice;
    }).catch(() => {});
  }

  // The Listen button has three states: idle, generating (a live Stop), and done
  // (Regenerate). One function owns label/handler/styling so nothing else clobbers
  // it mid-flight — renderAudio used to overwrite the label from under it.
  function setListenState(state) {
    const btn = root && root.querySelector(".listen");
    if (!btn) return;
    const stopping = state === "generating";
    btn.textContent = stopping ? "⏹ Stop"
      : state === "done" ? "🔊 Regenerate" : "🔊 Listen to summary";
    btn.setAttribute("aria-label", stopping
      ? "Stop generating audio and choose a different voice"
      : "Generate spoken audio of this summary");
    btn.classList.toggle("stopping", stopping);
    btn.disabled = false;
    btn.onclick = stopping ? abortAudio : requestAudio;
  }

  function listenIdleState() {
    // "Regenerate" only makes sense once a clip is actually sitting in the slot.
    return root && root.querySelector(".audioslot audio") ? "done" : "idle";
  }

  function requestAudio() {
    if (busy || !lastPayload) return;            // re-entrancy guard
    busy = true;
    const sel = root.querySelector(".voice");
    const status = root.querySelector(".audiostatus");
    const prev = root.querySelector(".vpreview");
    status.classList.remove("audioerr");
    setListenState("generating");
    if (sel) sel.disabled = true;
    if (prev) prev.disabled = true;
    status.textContent = "Starting…";
    setCircle(null);                                    // indeterminate until first %
    audioPort = api.runtime.connect({ name: "tldw" });
    audioPing = setInterval(() => { try { audioPort.postMessage({ type: "ping" }); } catch (_) {} }, 20000);
    audioPort.onMessage.addListener((m) => {
      if (!busy) return;
      bumpAudioSafety();                       // any traffic means we're not stuck
      if (m.type === "speakProgress") { updateAudioStatus(m.message, m.percent); return; }
      if (m.type === "audioChunk") { pushAudioChunk(m.b64, m.first); return; }
      if (m.type === "audioEnd") {
        teardownAudio(); finishAudioUI();
        lastAudio = { videoId: lastPayload && lastPayload.video_id, dataUrl: m.dataUrl };
        if (stream) endAudioStream();          // already playing — just close the buffer
        else renderAudio(m.dataUrl);           // no MSE here; play the finished clip
        enableDownload(m.dataUrl);             // the mp3 is complete now
      } else if (m.type === "audio") {
        teardownAudio(); finishAudioUI(); renderAudio(m.dataUrl);
      } else if (m.type === "speakError") {
        teardownAudio(); discardStream(); finishAudioUI(); showAudioError(m.error);
      }
    });
    audioPort.onDisconnect.addListener(() => {
      if (!busy) return;
      teardownAudio(); finishAudioUI();
      showAudioError("Lost connection to the worker. Try again.");
    });
    resetStream();
    bumpAudioSafety();
    audioPort.postMessage({
      type: "speak", videoId: lastPayload.video_id,
      voice: sel ? sel.value : "amy", payload: lastPayload,
      stream: mseSupported(),        // no MSE (Firefox) -> ask for one buffered clip
    });
  }

  // Stop: drop the request, the partial clip, and the lock on the voice picker, so
  // a wrong-sounding voice can be swapped without waiting the synthesis out.
  function abortAudio() {
    if (!busy) return;
    // Say so explicitly — the worker deliberately keeps synthesizing through a bare
    // disconnect (closing the panel), so only this message cancels the request.
    try { audioPort.postMessage({ type: "stopSpeak" }); } catch (_) {}
    teardownAudio();
    discardStream();
    finishAudioUI();
    const status = root && root.querySelector(".audiostatus");
    if (status) status.textContent = "Stopped. Pick another voice and try again.";
  }

  // Throw away whatever streamed in, and put back the last finished clip (if this
  // was a Regenerate that got stopped) rather than leaving an empty slot.
  function discardStream() {
    if (stream && stream.audio) { try { stream.audio.pause(); } catch (_) {} }
    resetStream();
    const slot = root && root.querySelector(".audioslot");
    if (slot) slot.innerHTML = "";
    if (lastAudio && lastPayload && lastAudio.videoId === lastPayload.video_id) {
      renderAudio(lastAudio.dataUrl, true);
    }
  }

  // Idle watchdog: re-armed on every message, so a long-but-progressing stream is
  // never cut off while genuine silence still ends the request.
  function bumpAudioSafety() {
    if (audioSafety) clearTimeout(audioSafety);
    audioSafety = setTimeout(() => {
      if (!busy) return;
      teardownAudio(); finishAudioUI(); resetStream();
      showAudioError("Audio is taking too long. Make sure `tldw serve` is running.");
    }, 185000);
  }

  // --- Streaming playback (MediaSource) ---------------------------------------

  function mseSupported() {
    return typeof MediaSource !== "undefined" &&
      typeof MediaSource.isTypeSupported === "function" &&
      MediaSource.isTypeSupported("audio/mpeg");
  }

  function resetStream() {
    if (stream && stream.url) URL.revokeObjectURL(stream.url);
    stream = null;
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  function pushAudioChunk(b64, first) {
    if (first) {
      resetStream();
      if (!mseSupported()) return;             // Firefox: wait for the finished mp3
      const ms = new MediaSource();
      const url = URL.createObjectURL(ms);
      stream = { ms, buf: null, url, audio: renderAudio(url), pending: [],
                 ended: false, started: false };
      ms.addEventListener("sourceopen", () => {
        if (!stream || stream.ms !== ms) return;
        try {
          stream.buf = ms.addSourceBuffer("audio/mpeg");
        } catch (_) {                          // codec refused after all — fall back
          resetStream();
          return;
        }
        stream.buf.addEventListener("updateend", pumpStream);
        pumpStream();
      }, { once: true });
    }
    if (!stream) return;
    stream.pending.push(b64ToBytes(b64));
    pumpStream();
  }

  function pumpStream() {
    if (!stream || !stream.buf || stream.buf.updating) return;
    if (stream.pending.length) {
      try {
        stream.buf.appendBuffer(stream.pending.shift());
      } catch (_) { return; }                  // quota/closed — leave what we have
      // The Listen click is the user gesture this playback belongs to.
      if (stream.audio && stream.audio.paused && !stream.started) {
        stream.started = true;
        stream.audio.play().catch(() => {});   // blocked autoplay: controls are there
      }
      return;
    }
    if (stream.ended && stream.ms.readyState === "open") {
      try { stream.ms.endOfStream(); } catch (_) {}
    }
  }

  function endAudioStream() {
    if (!stream) return;
    stream.ended = true;
    pumpStream();
  }

  // --- One thank-you, at a milestone that means something ------------------------
  //
  // Deliberately not a nag: it needs real mileage behind it, it's dismissible for
  // good, and it retires itself after a few showings even if never dismissed. This
  // is a tool people use daily — interrupting that repeatedly would cost more
  // goodwill than the ask could ever be worth.
  function maybeThank(stats) {
    const box = root && root.querySelector(".sponsor");
    if (!box || !stats || (stats.videos || 0) < SPONSOR_AFTER_VIDEOS) return;
    api.storage.local.get({ sponsorDismissed: false, sponsorShown: 0 }).then((s) => {
      if (s.sponsorDismissed || s.sponsorShown >= SPONSOR_MAX_SHOWS) return;
      const hours = Number(stats.saved_hours || 0);
      const hoursText = hours >= 1
        ? `about ${hours % 1 === 0 ? hours : hours.toFixed(1)} hours`
        : "a good chunk of time";
      box.innerHTML = `
        <div>You've TL;DW'd <strong>${esc(String(stats.videos))} videos</strong> —
          ${esc(hoursText)} you didn't have to watch.</div>
        <div class="srow">
          <a class="sbtn" href="${esc(SPONSOR_URL)}" target="_blank"
             rel="noopener noreferrer">💛 Sponsor on GitHub</a>
          <button class="sdismiss">No thanks — don't ask again</button>
        </div>`;
      box.hidden = false;
      box.querySelector(".sdismiss").onclick = () => {
        box.hidden = true;
        api.storage.local.set({ sponsorDismissed: true }).catch(() => {});
      };
      // Following the link is as good as dismissing it.
      box.querySelector(".sbtn").onclick = () => {
        api.storage.local.set({ sponsorDismissed: true }).catch(() => {});
      };
      api.storage.local.set({ sponsorShown: (s.sponsorShown || 0) + 1 }).catch(() => {});
    }).catch(() => {});
  }

  // --- Follow-up Q&A ------------------------------------------------------------

  function setupAsk(p) {
    const toggle = root.querySelector(".asktoggle");
    const panel = root.querySelector(".askpanel");
    const input = root.querySelector(".askinput");
    const send = root.querySelector(".asksend");
    const log = root.querySelector(".asklog");

    if (!chat || chat.videoId !== p.video_id) chat = { videoId: p.video_id, history: [] };
    if (chat.history.length || asking) {              // re-opened mid-conversation
      chat.history.forEach((m) => addMessage(m.role === "user" ? "you" : "bot", m.content));
      if (asking && askLive) {
        // An answer kept streaming while the panel was closed — re-attach it.
        askLive.bubble = addMessage("bot", askLive.text);
        askLive.bubble.classList.add("pending");
        setAskState("answering");
      }
      openAsk();
    }

    toggle.onclick = () => (panel.hidden ? openAsk(true) : closeAsk());
    send.onclick = () => (asking ? stopAsk() : submitQuestion());
    input.addEventListener("input", () => {          // grow with the question
      input.style.height = "auto";
      input.style.height = Math.min(input.scrollHeight, 140) + "px";
    });
    log.addEventListener("click", (e) => {
      const ts = e.target.closest && e.target.closest(".ts");
      if (ts) seekTo(Number(ts.dataset.t));
    });

    function openAsk(focus) {
      panel.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      toggle.textContent = "💬 Hide questions";
      if (focus) input.focus();
    }
    function closeAsk() {
      panel.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      toggle.textContent = "💬 Ask about this video";
    }
  }

  function addMessage(who, text) {
    const log = root && root.querySelector(".asklog");
    if (!log) return null;
    const el = document.createElement("div");
    el.className = "msg " + who;
    el.innerHTML = who === "bot" ? renderAnswer(text) : renderSummary(text);
    log.appendChild(el);
    el.scrollIntoView({ block: "nearest" });
    return el;
  }

  // Markdown, then turn [12:34] citations into seek links. renderSummary escapes
  // first and only emits <p>/<strong>/<br>, but split on tags anyway so a future
  // renderer that emits attributes can't have one rewritten from inside.
  function renderAnswer(text) {
    return renderSummary(text)
      .split(/(<[^>]*>)/)
      .map((part, i) => (i % 2 ? part : part.replace(
        /\[(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\]/g,
        (m, a, b, c) => {
          const secs = c ? (+a) * 3600 + (+b) * 60 + (+c) : (+a) * 60 + (+b);
          const label = c ? `${a}:${b}:${c}` : `${a}:${b}`;
          return `<a class="ts" data-t="${secs}" title="Jump to ${label} in the video"` +
                 ` role="button" tabindex="0">${label}</a>`;
        })))
      .join("");
  }

  function seekTo(seconds) {
    const video = document.querySelector("video.html5-main-video")
      || document.querySelector("video");
    if (!video || !isFinite(seconds)) return;
    close();                            // get the modal out of the way to watch
    try { video.currentTime = seconds; video.play(); } catch (_) {}
  }

  function submitQuestion() {
    if (asking || busy || !lastPayload) return;
    const input = root.querySelector(".askinput");
    const question = input.value.trim();
    if (!question) return;
    input.value = "";
    input.style.height = "auto";
    addMessage("you", question);
    chat.history.push({ role: "user", content: question });

    asking = true;
    setAskState("answering");
    const bubble = addMessage("bot", "");
    bubble.classList.add("pending");
    askLive = { text: "", bubble };

    askPort = api.runtime.connect({ name: "tldw" });
    askPing = setInterval(() => { try { askPort.postMessage({ type: "ping" }); } catch (_) {} }, 20000);
    askPort.onMessage.addListener((m) => {
      if (!asking) return;
      bumpAskSafety();
      if (m.type === "askProgress") { setAskStatus(m.message); return; }
      if (m.type === "askDelta") {
        askLive.text += m.text;
        if (askLive.bubble) {            // null while the panel is closed
          askLive.bubble.innerHTML = renderAnswer(askLive.text);
          askLive.bubble.scrollIntoView({ block: "nearest" });
        }
        return;
      }
      if (m.type === "askDone") {
        finishBubble();
        chat.history.push({ role: "assistant", content: askLive.text });
        askLive = null;
        teardownAsk(); setAskState("idle"); setAskStatus("");
      } else if (m.type === "askError") {
        // Keep a partial answer if one streamed in; drop an empty bubble.
        if (askLive.text) chat.history.push({ role: "assistant", content: askLive.text });
        else if (askLive.bubble) askLive.bubble.remove();
        finishBubble();
        askLive = null;
        teardownAsk(); setAskState("idle"); setAskStatus(m.error, true);
      }
    });
    askPort.onDisconnect.addListener(() => {
      if (!asking) return;
      finishBubble();
      askLive = null;
      teardownAsk(); setAskState("idle");
      setAskStatus("Lost connection to the worker. Try again.", true);
    });
    bumpAskSafety();
    askPort.postMessage({
      type: "ask", url: lastPayload.source_url,
      question, history: chat.history.slice(0, -1),   // the new question travels alone
    });
  }

  function finishBubble() {
    const b = askLive && askLive.bubble;
    if (b) b.classList.remove("pending");
  }

  function stopAsk() {
    if (!asking) return;
    try { askPort.postMessage({ type: "stopAsk" }); } catch (_) {}
    if (askLive) {
      finishBubble();
      // Keep a partial answer, drop an empty bubble.
      if (askLive.text) chat.history.push({ role: "assistant", content: askLive.text });
      else if (askLive.bubble) askLive.bubble.remove();
      askLive = null;
    }
    teardownAsk(); setAskState("idle"); setAskStatus("Stopped.");
  }

  function teardownAsk() {
    asking = false;
    if (askPing) { clearInterval(askPing); askPing = null; }
    if (askSafety) { clearTimeout(askSafety); askSafety = null; }
    if (askPort) { try { askPort.disconnect(); } catch (_) {} askPort = null; }
  }

  function bumpAskSafety() {
    if (askSafety) clearTimeout(askSafety);
    askSafety = setTimeout(() => {
      if (!asking) return;
      teardownAsk(); setAskState("idle");
      setAskStatus("That question is taking too long. Is `tldw serve` running?", true);
    }, 300000);
  }

  function setAskState(state) {
    const send = root && root.querySelector(".asksend");
    const input = root && root.querySelector(".askinput");
    if (!send) return;
    const answering = state === "answering";
    send.textContent = answering ? "⏹ Stop" : "Send";
    send.classList.toggle("stopping", answering);
    if (input) input.disabled = answering;
  }

  function setAskStatus(msg, isError) {
    const el = root && root.querySelector(".askstatus");
    if (!el) return;
    el.textContent = msg || "";
    el.classList.toggle("askerr", !!isError);
  }

  // --- Voice preview ------------------------------------------------------------

  function previewVoice() {
    const btn = root && root.querySelector(".vpreview");
    const sel = root && root.querySelector(".voice");
    if (!btn || !sel || btn.disabled) return;
    const voice = sel.value;
    btn.disabled = true;
    btn.textContent = "…";
    const port = api.runtime.connect({ name: "tldw" });
    const done = (label) => {
      try { port.disconnect(); } catch (_) {}
      btn.disabled = false;
      btn.textContent = label;
    };
    port.onMessage.addListener((m) => {
      if (m.type === "preview" && m.voice === voice) {
        done("▶ Preview");
        const a = new Audio(m.dataUrl);
        a.play().catch(() => {});
      } else if (m.type === "previewError") {
        done("▶ Preview");
        showAudioError(m.error);
      }
    });
    port.onDisconnect.addListener(() => { if (btn.disabled) done("▶ Preview"); });
    port.postMessage({ type: "preview", voice });
  }

  function teardownAudio() {
    busy = false;
    if (audioPing) { clearInterval(audioPing); audioPing = null; }
    if (audioSafety) { clearTimeout(audioSafety); audioSafety = null; }
    if (audioPort) { try { audioPort.disconnect(); } catch (_) {} audioPort = null; }
  }

  function updateAudioStatus(msg, percent) {
    const status = root && root.querySelector(".audiostatus");
    if (status) { status.classList.remove("audioerr"); status.textContent = msg; }
    setCircle(typeof percent === "number" ? percent : null);
  }

  function finishAudioUI() {
    const play = root && root.querySelector(".playkey");
    const sel = root && root.querySelector(".voice");
    const prev = root && root.querySelector(".vpreview");
    const status = root && root.querySelector(".audiostatus");
    setListenState(listenIdleState());
    if (play) play.disabled = false;
    if (sel) sel.disabled = false;
    if (prev) { prev.disabled = false; prev.textContent = "▶ Preview"; }
    if (status) status.textContent = "";
    hideCircle();
  }

  // --- Play key moments: fetch segment timestamps, then skip the YouTube player ---

  function requestSegments() {
    if (busy) return;
    const vid = lastPayload && lastPayload.video_id;
    if (lastSegments && lastSegments.videoId === vid && lastSegments.segments.length) {
      startSkip(lastSegments.segments);   // cached this session — skip the round-trip
      return;
    }
    busy = true;
    const listen = root.querySelector(".listen");
    const play = root.querySelector(".playkey");
    const sel = root.querySelector(".voice");
    const status = root.querySelector(".audiostatus");
    status.classList.remove("audioerr");
    const prev = root.querySelector(".vpreview");
    if (listen) listen.disabled = true;
    if (play) play.disabled = true;
    if (sel) sel.disabled = true;
    if (prev) prev.disabled = true;
    status.textContent = "Finding key moments…";
    setCircle(null);
    segPort = api.runtime.connect({ name: "tldw" });
    segPing = setInterval(() => { try { segPort.postMessage({ type: "ping" }); } catch (_) {} }, 20000);
    segPort.onMessage.addListener((m) => {
      if (!segPort) return;        // torn down — a late message from a dead request.
                                   // (Not `busy`: streaming skip playback releases the
                                   // panel's UI lock while clips are still arriving.)
      if (m.type === "segProgress") { updateAudioStatus(m.message, m.percent); return; }
      if (m.type === "segmentAdded") {
        if (!skipSegs) {
          startSkipStreaming(m.segment);  // start immediately on first clip
        } else {
          addSegmentToSkip(m.segment);   // append dynamically while playing
        }
        return;
      }
      if (m.type === "segmentsDone") {
        segsComplete = true;
        refreshTrimmedNote();
        teardownSeg(); finishAudioUI();
        const allSegs = skipSegs ? skipSegs.slice() : [];
        if (!skipSegs) {
          showAudioError("No key moments found.");
        } else if (skipPaused) {
          // Caught up to end of stream with no more clips — finish
          try { skipVideo && skipVideo.pause(); } catch (_) {}
          finishSkip();
        }
        lastSegments = { videoId: lastPayload && lastPayload.video_id, segments: allSegs };
        return;
      }
      if (m.type === "segments") {
        // Prefetch/cache/batch path: all clips arrive at once
        lastSegments = { videoId: lastPayload && lastPayload.video_id, segments: m.segments };
        teardownSeg(); finishAudioUI(); startSkip(m.segments);
      } else if (m.type === "segError") { teardownSeg(); finishAudioUI(); showAudioError(m.error); }
    });
    segPort.onDisconnect.addListener(() => {
      if (!segPort) return;        // our own teardown, not a worker that went away
      teardownSeg(); finishAudioUI();
      showAudioError("Lost connection to the worker. Try again.");
    });
    segSafety = setTimeout(() => {
      if (!busy) return;
      teardownSeg(); finishAudioUI();
      showAudioError("Finding key moments is taking too long. Is `tldw serve` running?");
    }, 320000);
    segPort.postMessage({
      type: "getSegments",
      url: (lastPayload && lastPayload.source_url) || location.href,
    });
  }

  function teardownSeg() {
    busy = false;
    if (segPing) { clearInterval(segPing); segPing = null; }
    if (segSafety) { clearTimeout(segSafety); segSafety = null; }
    if (segPort) { try { segPort.disconnect(); } catch (_) {} segPort = null; }
  }

  function startSkip(segments) {
    const video = document.querySelector("video.html5-main-video")
      || document.querySelector("video");
    if (!video || !segments || !segments.length) {
      showAudioError("Couldn't find the YouTube player to control.");
      return;
    }
    stopSkip();                                   // clear any prior session
    skipVideo = video;
    skipSegs = segments.slice().sort((a, b) => a.start - b.start);
    skipIdx = 0;
    segsComplete = true;      // the whole list is in hand (cache/prefetch/batch path),
                              // so the last clip must finish rather than wait for more
    close();                                       // close the modal so you can watch
    skipHandler = onSkipTick;
    video.addEventListener("timeupdate", skipHandler);
    showPill();
    try { video.currentTime = skipSegs[0].start; video.play(); } catch (_) {}
    updatePill();
  }

  // Start playback immediately with the first streaming segment, without closing segPort.
  function startSkipStreaming(firstSeg) {
    const video = document.querySelector("video.html5-main-video")
      || document.querySelector("video");
    if (!video) { showAudioError("Couldn't find the YouTube player to control."); return; }
    // Clear any prior skip session without touching segPort (still needed for more segments)
    if (skipVideo && skipHandler) skipVideo.removeEventListener("timeupdate", skipHandler);
    skipVideo = video;
    skipSegs = [firstSeg];
    skipIdx = 0;
    segsComplete = false;
    skipPaused = false;
    removePill();
    close({ keepSeg: true });
    busy = false;                  // modal is gone; don't leave the panel's UI locked
    skipHandler = onSkipTick;
    video.addEventListener("timeupdate", skipHandler);
    showPill();
    try { video.currentTime = skipSegs[0].start; video.play(); } catch (_) {}
    updatePill();
  }

  // Insert a new segment in sorted order and resume if paused waiting for the next clip.
  function addSegmentToSkip(seg) {
    if (!skipSegs) return;
    const insertAt = skipSegs.findIndex(s => s.start > seg.start);
    if (insertAt === -1) {
      skipSegs.push(seg);
    } else {
      skipSegs.splice(insertAt, 0, seg);
      if (insertAt <= skipIdx) skipIdx++;  // preserve current position
    }
    updatePill();
    if (skipPaused) {
      const nextIdx = skipIdx + 1;
      if (nextIdx < skipSegs.length) {
        skipPaused = false;
        skipIdx = nextIdx;
        try { skipVideo.currentTime = skipSegs[skipIdx].start; skipVideo.play(); } catch (_) {}
        updatePill();
      }
    }
  }

  function onSkipTick() {
    if (!skipVideo || !skipSegs) return;
    const seg = skipSegs[skipIdx];
    if (!seg) return;
    if (skipVideo.currentTime >= seg.end - 0.05) {  // reached this segment's end
      if (skipIdx + 1 < skipSegs.length) {
        skipIdx += 1;
        try { skipVideo.currentTime = skipSegs[skipIdx].start; } catch (_) {}
        updatePill();
      } else if (!segsComplete) {
        // More clips are still streaming — pause and wait for the next one
        skipPaused = true;
        try { skipVideo.pause(); } catch (_) {}
        updatePill();
      } else {
        try { skipVideo.pause(); } catch (_) {}
        finishSkip();
      }
    }
  }

  function stopSkip() {
    if (skipVideo && skipHandler) skipVideo.removeEventListener("timeupdate", skipHandler);
    skipHandler = skipVideo = skipSegs = null;
    skipIdx = 0;
    segsComplete = false;
    skipPaused = false;
    removePill();
    if (segPort) { teardownSeg(); }  // stop any in-flight streaming segment fetch
  }

  function finishSkip() {
    if (skipVideo && skipHandler) skipVideo.removeEventListener("timeupdate", skipHandler);
    skipHandler = skipVideo = skipSegs = null;
    skipIdx = 0;
    segsComplete = false;
    skipPaused = false;
    const pill = document.getElementById("tldw-pill");
    if (pill) {
      const label = pill.querySelector(".pill-label");
      if (label) label.textContent = "✓ Key moments done";
      setTimeout(removePill, 4000);
    }
  }

  // " · 8m30s trimmed video (35%)" for the summary header, once the key moments for
  // this video are known. Empty until then — they're picked in the background.
  // The header is already on screen when the clips finish arriving; patch the one
  // line rather than re-rendering the summary under the reader.
  function refreshTrimmedNote() {
    const el = root && root.querySelector(".meta");
    if (!el || !lastPayload) return;
    const note = trimmedNote();
    if (note && !el.textContent.includes("trimmed video")) {
      const link = el.querySelector("a");
      el.insertBefore(document.createTextNode(note + " "), link ? link.previousSibling : null);
    }
  }

  function trimmedNote() {
    const vid = lastPayload && lastPayload.video_id;
    if (!lastSegments || lastSegments.videoId !== vid ||
        !(lastSegments.segments || []).length) return "";
    const v = document.querySelector("video.html5-main-video")
      || document.querySelector("video");
    const src = v && isFinite(v.duration) ? v.duration : 0;
    const { kept, pct } = clipTotals(lastSegments.segments, src);
    return ` · ${fmtDur(kept)} trimmed video` + (pct === null ? "" : ` (${pct}%)`);
  }

  // Total playtime of a set of clips, and how that compares to the whole video.
  function clipTotals(segments, sourceSeconds) {
    const kept = (segments || []).reduce(
      (t, sg) => t + Math.max(0, (sg.end || 0) - (sg.start || 0)), 0);
    const pct = sourceSeconds > 0 ? Math.round((kept / sourceSeconds) * 100) : null;
    return { kept, pct };
  }

  // "8m30s" — compact, for sitting inline next to other text.
  function fmtDur(s) {
    const t = Math.max(0, Math.round(s));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
    if (m > 0) return sec ? `${m}m${String(sec).padStart(2, "0")}s` : `${m}m`;
    return `${sec}s`;
  }

  function fmtTime(s) {
    const t = Math.floor(s);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const sec = t % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    return `${m}:${String(sec).padStart(2, "0")}`;
  }

  function skipPrev() {
    if (!skipSegs || skipIdx <= 0) return;
    skipIdx -= 1;
    try { skipVideo.currentTime = skipSegs[skipIdx].start; skipVideo.play(); } catch (_) {}
    updatePill();
  }

  function skipNext() {
    if (!skipSegs || skipIdx >= skipSegs.length - 1) return;
    skipIdx += 1;
    try { skipVideo.currentTime = skipSegs[skipIdx].start; skipVideo.play(); } catch (_) {}
    updatePill();
  }

  function showPill() {
    removePill();
    const pill = document.createElement("div");
    pill.id = "tldw-pill";
    pill.style.cssText =
      "position:fixed;z-index:2147483647;bottom:84px;left:50%;transform:translateX(-50%);" +
      "background:#1e1f24;color:#e9e9ea;font:14px system-ui,-apple-system,sans-serif;" +
      "padding:8px 14px;border-radius:999px;box-shadow:0 6px 24px rgba(0,0,0,.45);" +
      "display:flex;align-items:center;gap:10px;";

    function navBtn(text, ariaLabel, fn) {
      const btn = document.createElement("button");
      btn.textContent = text;
      btn.setAttribute("aria-label", ariaLabel);
      btn.style.cssText =
        "all:unset;cursor:pointer;padding:0 4px;color:#e9e9ea;font-size:18px;line-height:1;";
      btn.onclick = fn;
      return btn;
    }

    const prev = navBtn("‹", "Previous key moment", skipPrev);
    prev.id = "tldw-pill-prev";
    const label = document.createElement("span");
    label.className = "pill-label";
    label.style.cssText = "white-space:nowrap;";
    const next = navBtn("›", "Next key moment", skipNext);
    next.id = "tldw-pill-next";
    const stop = navBtn("✕", "Stop skipping", stopSkip);
    stop.style.cssText += "font-size:14px;margin-left:2px;";

    pill.appendChild(prev);
    pill.appendChild(label);
    pill.appendChild(next);
    pill.appendChild(stop);
    (document.fullscreenElement || document.body).appendChild(pill);
  }

  function updatePill() {
    const pill = document.getElementById("tldw-pill");
    if (!pill || !skipSegs) return;
    const label = pill.querySelector(".pill-label");
    if (label) {
      if (skipPaused) {
        label.textContent = `⏳ Loading next clip... (${skipIdx + 1}/${skipSegs.length}+)`;
      } else {
        const seg = skipSegs[skipIdx];
        const total = `${skipSegs.length}${segsComplete ? "" : "+"}`;
        const src = skipVideo && isFinite(skipVideo.duration) ? skipVideo.duration : 0;
        const { kept, pct } = clipTotals(skipSegs, src);
        // While clips are still arriving the totals are a running tally, not the
        // final answer — say so rather than showing a figure that keeps changing.
        const tally = src
          ? ` · ${segsComplete ? "" : "so far "}${fmtDur(kept)} of ${fmtDur(src)}` +
            (pct === null ? "" : ` (${pct}%)`)
          : "";
        label.textContent =
          `⏭ Clip ${skipIdx + 1}/${total} · ${fmtTime(seg.start)}–${fmtTime(seg.end)}${tally}`;
      }
    }
    const prev = document.getElementById("tldw-pill-prev");
    if (prev) prev.style.opacity = skipIdx <= 0 ? "0.3" : "1";
    const next = document.getElementById("tldw-pill-next");
    if (next) next.style.opacity = skipIdx >= skipSegs.length - 1 ? "0.3" : "1";
  }

  function removePill() {
    const pill = document.getElementById("tldw-pill");
    if (pill && pill.parentNode) pill.parentNode.removeChild(pill);
  }

  function setCircle(percent) {
    const svg = root && root.querySelector(".circ");
    const fg = root && root.querySelector(".circ-fg");
    if (!svg || !fg) return;
    svg.classList.add("on");                            // shown only during a request
    if (typeof percent === "number") {
      svg.classList.remove("indet");
      const C = 97.4;  // 2π·15.5
      const p = Math.max(0, Math.min(100, percent));
      fg.style.strokeDashoffset = (C * (1 - p / 100)).toFixed(1);
    } else {
      svg.classList.add("indet");  // spin while we have no real percentage
    }
  }

  function hideCircle() {
    const svg = root && root.querySelector(".circ");
    if (svg) svg.classList.remove("on", "indet");       // hidden until next request
  }

  // Mirrors naming.sanitize_field on the server: drop control and filesystem-illegal
  // characters, protect the " - " joiner the template uses, collapse whitespace,
  // and never end up with a leading/trailing dot or space.
  function sanitizeField(value, maxLen) {
    let out = String(value || "")
      .replace(/[\x00-\x1f<>:"/\\|?*]/g, " ")
      .replace(/ - /g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (out.length > maxLen) out = out.slice(0, maxLen).trim();
    out = out.replace(/^[. ]+/, "").replace(/[. ]+$/, "");
    return out || "untitled";
  }

  function audioFileName(title, channel) {
    return sanitizeField(title, 120) + " - " + sanitizeField(channel, 60) +
      " - tldw version.mp3";
  }

  // Only offered once a COMPLETE mp3 exists — mid-stream the player is backed by a
  // MediaSource, which isn't a file you can hand to the user.
  function enableDownload(dataUrl) {
    const dl = root && root.querySelector(".audioslot .dl");
    if (!dl || !lastPayload || !dataUrl) return;
    const name = audioFileName(lastPayload.title, lastPayload.channel);
    dl.hidden = false;
    dl.title = "Download “" + name + "”";
    dl.onclick = () => {
      // Go through a Blob rather than handing the anchor the data: URL — browsers
      // are far more willing to download blob:, and it can be released after.
      const bytes = b64ToBytes(dataUrl.slice(dataUrl.indexOf(",") + 1));
      const url = URL.createObjectURL(new Blob([bytes], { type: "audio/mpeg" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    };
  }

  function renderAudio(src, restore) {
    const slot = root && root.querySelector(".audioslot");
    if (!slot) return null;
    slot.innerHTML = "";                                 // replace, never stack
    const row = document.createElement("div");
    row.className = "playerrow";
    const a = document.createElement("audio");
    a.controls = true; a.src = src;
    a.setAttribute("aria-label", "Spoken summary");
    // Native <audio controls> renders its own shadow UI, so this can't live inside
    // the control bar next to the volume icon — it sits alongside the player.
    const dl = document.createElement("button");
    dl.className = "dl";
    dl.hidden = true;
    dl.textContent = "⬇";
    dl.setAttribute("aria-label", "Download this summary as an mp3");
    row.appendChild(a);
    row.appendChild(dl);
    slot.appendChild(row);
    if (!busy) setListenState("done");        // mid-stream the button is still Stop
    if (src.startsWith("data:")) enableDownload(src);   // a finished clip
    if (!restore) {
      // A blob: URL is a live MediaSource, not a clip worth restoring later.
      if (src.startsWith("data:")) {
        lastAudio = { videoId: lastPayload && lastPayload.video_id, dataUrl: src };
      }
      a.focus();                                         // don't steal focus on re-open
    }
    return a;
  }

  function showAudioError(msg) {
    const status = root && root.querySelector(".audiostatus");
    if (status) { status.textContent = msg; status.classList.add("audioerr"); }
  }

  // A summary written from a machine transcription of the audio is not the same
  // artifact as one written from the video's own captions -- different accuracy,
  // different failure modes. Whoever reads this later should be told which it was.
  function transcribedNote(p) {
    const source = p && p.transcript_source;
    if (typeof source !== "string" || !source.startsWith("audio:")) return "";
    return "transcribed from audio by Whisper (" + source.slice(6) + ")";
  }

  function toMarkdown(p) {
    const kp = (p.key_points || []).map((k) => "- " + k).join("\n");
    const note = transcribedNote(p);
    return `# ${p.title}\n${p.channel} · ${p.original_length} → ~${p.length_label} read\n` +
      (note ? `_${note}_\n` : "") +
      `Source: ${p.source_url}\n\n## Key points\n${kp}\n\n## Summary\n${p.summary_md}\n`;
  }

  // --- automatic summaries ----------------------------------------------------------

  // Settings the first check and the panel row wait for: before they arrive,
  // autoRun reads false, and a full page load would never auto-run.
  const settingsReady = CH
    ? Promise.resolve(api.storage.local.get({ autoRun: false, autoChannels: [] }))
        .then((s) => {
          autoRun = s.autoRun === true;
          autoChannels = CH.sanitizeChannels(s.autoChannels);
        }).catch(() => {})
    : Promise.resolve();
  if (CH && api.storage.onChanged) {
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !(changes.autoRun || changes.autoChannels)) return;
      if (changes.autoRun) autoRun = changes.autoRun.newValue === true;
      if (changes.autoChannels) autoChannels = CH.sanitizeChannels(changes.autoChannels.newValue);
      if (root) renderAutoRow();
    });
  }

  const AUTO_POLL_MS = 250;
  const AUTO_POLL_LIMIT_MS = 15000;
  const AUTO_DWELL_MS = 3000;
  const AUTO_RETRY_MS = 2000;

  function urlVideoId() {
    try {
      const u = new URL(location.href);
      return u.pathname === "/watch" ? (u.searchParams.get("v") || "") : "";
    } catch (_) { return ""; }
  }

  // One line per video per decision, never per poll tick.
  function logAuto(videoId, what) {
    const k = videoId + "|" + what;
    if (autoLogged.has(k)) return;
    autoLogged.add(k);
    console.info("[TL;DW auto]", what, videoId);
  }

  // The channel of the video the page is *currently* about, or null. Only from
  // the metadata block whose own video-id is this video (it lags the URL by up to
  // a second after an in-page navigation), and only a single owner: a video with
  // several channels has no one channel to match.
  function channelFromPage(videoId, doc) {
    if (!CH) return null;
    const block = watchMetadataFor(videoId, doc);
    if (!block) return null;
    const links = Array.from(block.querySelectorAll("#owner ytd-channel-name a"));
    const hrefs = Array.from(new Set(links.map((a) => a.getAttribute("href"))));
    if (hrefs.length !== 1) return null;
    const key = CH.channelKey(hrefs[0]);
    const name = (links[0].textContent || "").trim().slice(0, CH.MAX_NAME);
    // Only a key the worker will accept: otherwise the panel would offer an add
    // that can only fail.
    return key && CH.isValidKey(key) && name ? { key, name, href: hrefs[0] } : null;
  }

  function cancelAutoCheck() {
    if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
  }

  // Callback steps through one timer, so clearing it retires the whole check:
  // wait for the page to be about this video, for the tab to be visible, then for
  // 3s on it, then decide. A new navigation, a hidden tab or a click cancels
  // whatever is pending. The steps must stay synchronous: if one ever awaits,
  // clearing the timer no longer stops it, and it needs a generation token.
  function scheduleAutoCheck() {
    cancelAutoCheck();
    if (!CH || autoDead || !autoRun || !autoChannels.length) return;
    const v = urlVideoId();
    if (!VIDEO_ID.test(v)) return;
    const started = Date.now();
    const later = (fn, ms) => {
      autoTimer = setTimeout(() => {
        autoTimer = null;
        fn();
      }, ms);
    };
    const poll = () => {
      if (urlVideoId() !== v) return;
      const channel = channelFromPage(v);
      if (channel) { dwell(channel); return; }
      if (Date.now() - started >= AUTO_POLL_LIMIT_MS) { logAuto(v, "timeout"); return; }
      later(poll, AUTO_POLL_MS);
    };
    // Hidden: stop here. onVisibility starts a fresh check -- and so a fresh 3s --
    // when the tab is shown.
    const dwell = (channel) => {
      if (document.visibilityState !== "visible") return;
      later(() => decide(channel), AUTO_DWELL_MS);
    };
    const decide = (channel) => {
      if (urlVideoId() !== v || document.visibilityState !== "visible") return;
      // Re-read every time: a wait can outlast the owner switching this off.
      if (!autoRun) { logAuto(v, "skip:off"); return; }
      const verdict = CH.autoRunDecision({
        channel, channels: autoChannels, handled: autoHandled.has(v),
        checkingBuild: !buildSettled, requestActive, panelOpen: !!host,
        noticeUp: noticeHolds(),
        haveSummary: !!(lastPayload && lastPayload.video_id === v),
      });
      logAuto(v, verdict);
      // Something in the way that will clear: look again, through the same timer.
      if (verdict.startsWith("wait:")) { later(() => decide(channel), AUTO_RETRY_MS); return; }
      if (verdict !== "run") return;
      autoHandled.add(v);
      startSummarize("https://www.youtube.com/watch?v=" + v, v, false, false,
                     { auto: true });
    };
    poll();
  }

  function onNavigated() {
    const v = urlVideoId();
    // The URL, never the event's detail: that may not cross into this world.
    if (autoRunVid && v !== autoRunVid) leaveAutoRun();
    // Not this video any more (another video, or a page that isn't one): the
    // badge's summary is no longer the one this tab is showing.
    if (badgeVid && v !== badgeVid) {
      badgeVid = null;
      sendBadge("badge:clear");
    }
    if (pendingOffer && pendingOffer.videoId !== v) {
      pendingOffer = null;
      // Its notice has nothing left to open.
      if (liveToast && liveToast.kind === "offer") liveToast.dismiss();
    }
    scheduleAutoCheck();
  }

  function onVisibility() {
    if (document.visibilityState === "visible") { showStaleNotice(); scheduleAutoCheck(); }
    else cancelAutoCheck();
  }

  // Leaving the page: Chrome resets a tab's badge only when the tab closes, and on
  // another site this script never runs to clear it. Best effort -- the message
  // may not arrive during unload -- and badgeVid is kept for a back/forward-cache
  // restore, which sets it again. Real events only: the page can fire these too.
  function onPageHide(e) {
    if (!e.isTrusted || !badgeVid) return;
    sendBadge("badge:clear");
  }

  function onPageShow(e) {
    if (!e.isTrusted || !e.persisted || !badgeVid) return;
    sendBadge("badge:set");
  }

  function initAutoRun() {
    if (!CH) return;
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    // A fresh page has no summary waiting: drop any badge a lost pagehide left.
    sendBadge("badge:clear");
    checkBuild();
    document.addEventListener("yt-navigate-finish", onNavigated);
    document.addEventListener("visibilitychange", onVisibility);
    settingsReady.then(() => scheduleAutoCheck());
  }

  // The "⚡ Always summarize" row under a result: built with createElement and
  // textContent (a channel name is page data), and its live status node is created
  // once and never replaced, so what it announces is actually read out.
  function renderAutoRow() {
    const slot = root && root.querySelector(".autorow");
    if (!slot) return;
    const p = lastPayload;
    const channel = CH && autoRun && p ? channelFromPage(p.video_id) : null;
    if (!channel) { slot.hidden = true; return; }
    slot.hidden = false;
    let status = slot.querySelector(".autostatus");
    if (!status) {
      status = document.createElement("span");
      status.className = "autostatus";
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      slot.appendChild(status);
    }
    const listed = autoChannels.some((c) => c.key === channel.key);
    const old = slot.querySelector(".autoctl");
    // The worker's write arrives here as a storage change, sometimes after the add
    // has already moved focus to Manage: rebuilding the same row would drop that
    // focus out of the modal. Same row, same nodes; a changed row keeps focus.
    const state = channel.key + "|" + (listed ? "listed" : "not-listed");
    if (old && old.getAttribute("data-state") === state) return;
    const hadFocus = !!(old && root.activeElement && old.contains(root.activeElement));
    if (old) slot.removeChild(old);
    const ctl = document.createElement("span");
    ctl.className = "autoctl";
    ctl.setAttribute("data-state", state);
    const words = CH.autoRowText({ listed, name: channel.name });
    if (listed) {
      const label = document.createElement("span");
      label.textContent = words.label + " · ";
      label.setAttribute("title", channel.name);
      const manage = document.createElement("button");
      manage.className = "automanage";
      manage.textContent = words.manage;
      manage.addEventListener("click", () => {
        Promise.resolve(api.runtime.sendMessage({ type: "openOptions" })).catch(() => {});
      });
      ctl.appendChild(label);
      ctl.appendChild(manage);
    } else {
      const add = document.createElement("button");
      add.className = "autoadd";
      add.textContent = words.label;
      add.setAttribute("title", words.title);
      add.addEventListener("click", () => addAutoChannel(channel, add, status));
      ctl.appendChild(add);
    }
    slot.insertBefore(ctl, status);
    if (hadFocus) {
      const target = ctl.querySelector("button");
      if (target) target.focus();
    }
  }

  function addAutoChannel(channel, button, status) {
    button.disabled = true;
    const failed = () => {
      button.disabled = false;
      button.focus();
      status.textContent = "Couldn't add " + channel.name + ". Try again.";
    };
    let reply;
    try {
      reply = api.runtime.sendMessage({ type: "channels:add", key: channel.key,
                                        name: channel.name, href: channel.href });
    } catch (_) { failed(); return; }
    Promise.resolve(reply).then((r) => {
      if (r && r.ok && (r.result === "ok" || r.result === "exists")) {
        if (!autoChannels.some((c) => c.key === channel.key)) {
          autoChannels = [...autoChannels, { key: channel.key, name: channel.name }];
        }
        renderAutoRow();
        const manage = root && root.querySelector(".automanage");
        if (manage) manage.focus();
        status.textContent = r.result === "ok"
          ? "Added. " + channel.name + "'s videos will be summarized when you open them."
          : channel.name + " is already on your list.";
      } else if (r && r.ok && r.result === "full") {
        button.disabled = false;
        button.focus();
        status.textContent = "Your list is full (500 channels). Remove some in Settings.";
      } else {
        failed();
      }
    }, failed);
  }

  initAutoRun();

  api.runtime.onMessage.addListener((msg) => {
    if (msg.type === "TLDW_INVOKE") {
      // A click decides for this video: no automatic run on top of it, now or
      // after a later navigation back to it.
      cancelAutoCheck();
      if (msg.videoId) autoHandled.add(msg.videoId);
      // Re-open instantly if we already summarized this video this page-session.
      if (lastPayload && lastPayload.video_id === msg.videoId) showResult(lastPayload, lastCached);
      else if (requestActive && currentVideoId === msg.videoId) {
        // The user has chosen this run: it is theirs now, not an automatic one, so
        // leaving the video won't silently drop it and its notices read as theirs.
        autoRunVid = null;
        if (currentRun) currentRun.auto = false;
        // Re-attach to the run already in flight. Restore where it had got to:
        // the long Claude step sends ONE progress event and then goes quiet for a
        // minute, so without this the bar sits at "Starting… 0%" until the result.
        backgrounded = false;
        if (partialState && partialState.meta) {
          showPartial();               // everything written while the panel was shut
          return;
        }
        // showLoading() resets progressPct, and replaying lastProgress would only
        // restore the server's last reported figure (15% for the Claude step) —
        // rewinding whatever the creep had reached since. Carry it across.
        const carried = progressPct;
        showLoading();
        progressPct = carried;
        if (lastProgress) {
          updateProgress(lastProgress.message, lastProgress.percent, lastProgress.creep);
        }
        // showLoading() rebuilt .content from scratch; without this an eight-minute
        // job becomes uncancellable simply because the panel was closed once.
        if (txLive) addStopControl(txLive.url);
        applyWidth();
      } else startSummarize(msg.url, msg.videoId);
    } else if (msg.type === "TLDW_ERROR") showError(msg.error);
  });
})();
