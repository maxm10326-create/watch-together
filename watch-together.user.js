// ==UserScript==
// @name         Watch Together
// @namespace    watch-together
// @version      1.1.0
// @description  Share a room, playback, and live chat on supported streaming sites.
// @match        *://*.max.com/*
// @match        *://*.hbomax.com/*
// @match        *://*.netflix.com/*
// @match        *://*.disneyplus.com/*
// @match        *://*.youtube.com/*
// @match        https://maxm10326-create.github.io/watch-together/*
// @updateURL    https://maxm10326-create.github.io/watch-together/watch-together.user.js
// @downloadURL  https://maxm10326-create.github.io/watch-together/watch-together.user.js
// @run-at       document-start
// @noframes
// @inject-into  content
// @sandbox      DOM
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM.setValue
// @grant        GM.getValue
// @grant        window.onurlchange
// @require      https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2
// ==/UserScript==

const SUPABASE_URL = 'https://nyzjxmnnzwgxfkziewuv.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_QlIkOEsBU3T36ZMdQmqK6A_QgWobLgH';

(() => {
  'use strict';

  if (window.top !== window.self) return;

  // Use the project URL and a public anon or publishable key. Enable public Realtime channels.
  const configured = /^https:\/\//i.test(SUPABASE_URL) && /^(?:sb_publishable_|eyJ)/.test(SUPABASE_ANON_KEY);
  const sdk = typeof supabase === 'undefined' ? globalThis.supabase : supabase;
  const sessionKey = 'watch-together.session.v1';
  const redirectKey = 'watch-together.redirect.v1';
  const roomCode = /^[0-9]{4}$/;
  const services = { max: 'max', hbomax: 'max', netflix: 'netflix', disneyplus: 'disney', youtube: 'youtube' };
  const loginPath = /\/(?:log[-_]?in(?:help)?|log[-_]?out|sign[-_]?(?:in|up|out)|register|oauth2?|auth(?:enticate|entication|orize|orization)?|identity|sso|account(?:s|settings)?|youraccount|select[-_]?profile|manage[-_]?profiles|profiles?|activate|subscribe|subscription|purchase|payment|callback|verify|forgot[-_]?password|reset[-_]?password|tvprovider|provider[-_]?login)(?:[/.;_-]|$)/i;
  const privateParam = /^(?:code|state|[a-z_-]*token|password|session(?:id)?|ticket|samlresponse|samlrequest|relaystate|assertion)$/i;
  const sessionFields = ['wt_room', 'wt_role', 'wt_name'];
  const modernStorage = typeof GM === 'undefined' ? null : GM;
  const getValue = typeof GM_getValue === 'function' ? GM_getValue : modernStorage?.getValue?.bind(modernStorage);
  const setValue = typeof GM_setValue === 'function' ? GM_setValue : modernStorage?.setValue?.bind(modernStorage);
  if (location.origin === 'https://maxm10326-create.github.io' && location.pathname.startsWith('/watch-together/')) {
    serveLobby();
    return;
  }

  const clientId = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(16).padStart(8, '0')).join('');
  const service = serviceOf(location.hostname);
  if (!service) return;
  const replaceHistory = history.replaceState.bind(history);
  let session;
  let sessionRevision = 0;
  let lastLocation = location.href;
  let holdPlaybackUntil = 0;
  let connection;
  let connectTimer;
  let selectedHost;
  let lastState;
  let forceUntil = 0;
  let video;
  let videoListeners;
  let isRemoteAction = false;
  let playAttempt;
  let autoplayBlocked = false;
  let mediaFrame = 0;
  let ui;
  let connectionLabel = 'Choose a room to connect.';
  let hint = '';

  function serviceOf(hostname) {
    const domain = hostname.toLowerCase().match(/(?:^|\.)(max|hbomax|netflix|disneyplus|youtube)\.com$/);
    return domain ? services[domain[1]] : null;
  }

  function serveLobby() {
    const reply = (type, id) => {
      document.dispatchEvent(new CustomEvent('wt:lobby:response', { detail: JSON.stringify({ type, id }) }));
    };
    document.addEventListener('wt:lobby:request', async (event) => {
      let request;
      try { request = JSON.parse(event.detail); } catch { return; }
      if (request?.type === 'ping') {
        reply(setValue && getValue ? 'ready' : 'storage-unavailable', request.id);
        return;
      }

      const { id, room, role, name, provider } = request || {};
      if (request?.type !== 'prepare' || typeof id !== 'string' || typeof room !== 'string' ||
          !roomCode.test(room) || !['host', 'guest'].includes(role) ||
          !Object.values(services).includes(provider) || typeof name !== 'string') return;

      const record = JSON.stringify({ wt_room: room, wt_role: role, wt_name: name.trim().slice(0, 32),
        service: provider, savedAt: Date.now() });
      try {
        if (!setValue || !getValue) throw new Error('Userscript storage is unavailable');
        await setValue(sessionKey, record);
        if (await getValue(sessionKey, null) !== record) throw new Error('Room storage verification failed');
        reply('prepared', id);
      } catch {
        reply('storage-unavailable', id);
      }
    });
  }

  function readStorage(storage, key) {
    try { return JSON.parse(window[storage].getItem(key)); } catch { return null; }
  }

  function writeStorage(storage, key, record) {
    try { window[storage].setItem(key, JSON.stringify(record)); } catch { /* Storage can be disabled. */ }
  }

  async function restoreSession() {
    let shared;
    try { shared = JSON.parse(await getValue?.(sessionKey, 'null')); } catch { /* Use local storage. */ }
    const local = readStorage('localStorage', sessionKey);
    return (local?.savedAt || 0) > (shared?.savedAt || 0) ? local : shared || local;
  }

  function routeWithoutRoom(url) {
    if (!url.hash) return url.href;
    const prefix = url.href.split('#', 1)[0];
    const fragment = url.hash.slice(1).split('&').filter((part) => {
      return !sessionFields.some((key) => part.startsWith(key + '='));
    }).join('&');
    return fragment ? prefix + '#' + fragment : prefix;
  }

  function readRoomFromHash() {
    const params = new URLSearchParams(location.hash.slice(1));
    const room = params.get('wt_room');
    const role = params.get('wt_role');
    if (!roomCode.test(room || '') || (role !== 'host' && role !== 'guest')) return false;

    const name = (params.get('wt_name') || '').trim().slice(0, 32);
    const destination = routeWithoutRoom(new URL(location.href));
    setSession({ wt_room: room, wt_role: role, wt_name: name, service }, true);
    lastLocation = destination;
    try { replaceHistory(history.state, '', destination); } catch { lastLocation = location.href; }
    return true;
  }

  function setSession(next, persist) {
    sessionRevision += 1;
    if (persist) {
      const record = { ...next, savedAt: Date.now() };
      writeStorage('localStorage', sessionKey, record);
      try { void Promise.resolve(setValue?.(sessionKey, JSON.stringify(record))).catch(() => {}); } catch { /* Local copy is ready. */ }
    }

    const valid = next?.service === service && roomCode.test(next?.wt_room || '') &&
      (next.wt_role === 'host' || next.wt_role === 'guest');
    session = valid ? next : null;
    if (session) video?.setAttribute('playsinline', '');
    selectedHost = lastState = null;
    forceUntil = 0;
    clearAutoplayBlock();
    hint = '';
    if (ui) {
      ui.messages.replaceChildren();
      ui.room.value = session?.wt_room || '';
      ui.chat.value = '';
    }
    connect();
  }

  function isSignIn(url) {
    return loginPath.test(url.pathname) ||
      /^(?:accounts?|auth|id|identity|login|secure|sso)\./i.test(url.hostname) ||
      Array.from(url.searchParams.keys()).some((key) => privateParam.test(key)) ||
      Array.from(new URLSearchParams(url.hash.slice(1)).keys()).some((key) => privateParam.test(key));
  }

  function isLocalSignIn() {
    if (isSignIn(new URL(location.href))) return true;
    const gates = document.querySelectorAll('input[type="password"], #appMountPoint .profiles-gate-container');
    return Array.from(gates).some((gate) => gate.getClientRects().length && getComputedStyle(gate).visibility === 'visible');
  }

  function shareableUrl(value) {
    if (typeof value !== 'string' || value.length > 8192) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          serviceOf(url.hostname) !== service || isSignIn(url)) return null;
      return routeWithoutRoom(url);
    } catch { return null; }
  }

  function connect() {
    clearTimeout(connectTimer);
    const old = connection;
    connection = null;
    if (old) void old.client.removeChannel(old.channel).catch(() => {});
    if (!session) return setConnectionLabel('Choose a room to connect.');
    if (!configured) return setConnectionLabel('Set the Supabase project URL and public key in the userscript.');
    if (typeof sdk?.createClient !== 'function') return setConnectionLabel('Supabase did not load. Reload this page to retry.');

    setConnectionLabel('Connecting…');
    try {
      const client = sdk.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
      });
      const topic = ['watch-together-v1', service, session.wt_room].join(':');
      const channel = client.channel(topic, { config: { private: false, broadcast: { self: false } } });
      const current = connection = { client, channel, ready: false };
      channel.on('broadcast', { event: 'wt' }, ({ payload }) => {
        if (connection === current && current.ready) receive(payload);
      }).subscribe((status) => {
        if (connection !== current) return;
        current.ready = status === 'SUBSCRIBED';
        setConnectionLabel(current.ready ? (session.wt_role === 'host' ? 'Hosting' : 'Joined as guest') : 'Reconnecting…');
        if (current.ready) syncNow();
        if (status === 'CLOSED') connectTimer = setTimeout(connect, 2500);
      });
    } catch {
      setConnectionLabel('Could not start Realtime. Check the Supabase settings.');
    }
  }

  async function send(kind, fields = {}) {
    const current = connection;
    if (!current?.ready || !session) return false;
    try {
      const result = await current.channel.send({
        type: 'broadcast', event: 'wt',
        payload: { ...fields, kind, from: clientId, role: session.wt_role }
      });
      return connection === current && result === 'ok';
    } catch { return false; }
  }

  function publishLocation(to) {
    if (session?.wt_role !== 'host' || isLocalSignIn()) return;
    const url = shareableUrl(location.href);
    if (url) void send('location', { url, to });
  }

  function publishPlayback(action, to) {
    if (session?.wt_role !== 'host' || isRemoteAction || !usableVideo() ||
        video.seeking || video.readyState < 1 || isLocalSignIn()) return;
    if (action !== 'loadedmetadata' && performance.now() < holdPlaybackUntil) return;
    const url = shareableUrl(location.href);
    if (!url || !Number.isFinite(video.currentTime)) return;
    void send('playback', { url, to, action, paused: video.paused || video.ended,
      time: video.currentTime, rate: video.playbackRate });
  }

  function syncNow(force = false) {
    if (session?.wt_role === 'host') {
      publishLocation();
      publishPlayback(force ? 'snapshot' : 'heartbeat');
    } else if (session?.wt_role === 'guest') {
      if (force) forceUntil = performance.now() + 10000;
      void send('request', { force });
    }
  }

  function receive(message) {
    if (!message || typeof message.from !== 'string' || !/^[a-f0-9]{32}$/.test(message.from) ||
        message.from === clientId || (message.to && message.to !== clientId) ||
        !['host', 'guest'].includes(message.role)) return;

    if (message.kind === 'chat') {
      if (typeof message.text === 'string' && message.text.trim()) {
        addChat(cleanName(message.name, message.role), message.text.trim().slice(0, 300));
      }
      return;
    }

    if (session?.wt_role === 'host') {
      if (message.kind === 'request' && message.role === 'guest') {
        publishLocation(message.from);
        publishPlayback(message.force === true ? 'snapshot' : 'heartbeat', message.from);
      }
      return;
    }

    if (message.role !== 'host' || !['location', 'playback'].includes(message.kind)) return;
    const url = shareableUrl(message.url);
    if (!url) return;
    const now = performance.now();
    if (selectedHost && selectedHost.id !== message.from && now - selectedHost.seenAt < 12000) return;
    selectedHost = { id: message.from, seenAt: now };
    if (!followLocation(url)) return;
    if (message.kind !== 'playback' || typeof message.paused !== 'boolean' ||
        !Number.isFinite(message.time) || message.time < 0) return;

    const force = forceUntil > now || message.action === 'snapshot';
    const rate = Number.isFinite(message.rate) ? Math.min(4, Math.max(0.25, message.rate)) : 1;
    lastState = { url, time: message.time, paused: message.paused, rate, receivedAt: now, force };
    forceUntil = 0;
    if (hint === 'Waiting for the host…') setHint('');
    applyPlayback();
  }

  function followLocation(url) {
    if (isLocalSignIn()) return false;
    if (url === shareableUrl(location.href)) return true;

    // Slow down retries if the provider keeps bouncing back to a landing or profile page.
    const now = Date.now();
    const previous = readStorage('sessionStorage', redirectKey);
    if (previous?.url === url && now - previous.at < 15000) return false;
    writeStorage('sessionStorage', redirectKey, { url, at: now });
    location.replace(url);
    return false;
  }

  function usableVideo() {
    return video?.isConnected && !video.closest('.ad-showing, .ad-interrupting');
  }

  function applyPlayback() {
    if (session?.wt_role !== 'guest' || isRemoteAction || !usableVideo() || !lastState ||
        video.readyState < 1 || video.seeking || isLocalSignIn()) return;
    const state = lastState;
    const elapsed = (performance.now() - state.receivedAt) / 1000;
    if (elapsed > 12 || state.url !== shareableUrl(location.href)) return;

    isRemoteAction = true;
    try {
      const expected = state.time + (state.paused ? 0 : elapsed * state.rate);
      const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
      const target = Math.min(expected, duration);
      if (Math.abs(video.currentTime - target) > (state.force ? 0.25 : 2)) {
        try { video.currentTime = target; } catch { /* Retry when the media becomes seekable. */ }
      }
      state.force = false;
      if (state.paused) {
        clearAutoplayBlock();
        if (!video.paused) video.pause();
      } else if (video.paused && !autoplayBlocked) {
        tryPlay();
      }
    } finally { isRemoteAction = false; }
  }

  function tryPlay() {
    const player = video;
    if (!player || playAttempt?.player === player) return;
    const attempt = playAttempt = { player };
    const failed = (error) => {
      if (playAttempt === attempt && video === player && lastState && !lastState.paused &&
          error?.name === 'NotAllowedError') {
        autoplayBlocked = true;
        if (ui) ui.tapPlay.hidden = false;
        setHint('Tap to allow playback on this device.');
      }
    };
    try {
      void Promise.resolve(player.play()).catch(failed).finally(() => {
        if (playAttempt === attempt) playAttempt = null;
      });
    } catch (error) {
      failed(error);
      playAttempt = null;
    }
  }

  function clearAutoplayBlock() {
    autoplayBlocked = false;
    if (ui) ui.tapPlay.hidden = true;
    if (hint === 'Tap to allow playback on this device.') setHint('');
  }

  function scanVideos() {
    mediaFrame = 0;
    const full = fullscreenElement();
    const candidates = full ? (full.matches('video') ? [full] : full.querySelectorAll('video')) : document.querySelectorAll('video');
    let best;
    let bestScore = 0;
    for (const candidate of candidates) {
      if (candidate.closest('.ad-showing, .ad-interrupting')) continue;
      const box = candidate.getBoundingClientRect();
      const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
      const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
      if (width <= 0 || height <= 0 || getComputedStyle(candidate).visibility !== 'visible') continue;
      const score = width * height + (candidate.readyState >= 1 ? 1 : 0);
      if (score > bestScore || (score === bestScore && candidate === video)) {
        best = candidate;
        bestScore = score;
      }
    }
    if (video === best) return;

    videoListeners?.abort();
    video = best;
    playAttempt = null;
    clearAutoplayBlock();
    if (ui) ui.fullButton.hidden = !video;
    if (!video) return;

    if (session) video.setAttribute('playsinline', '');
    videoListeners = new AbortController();
    const options = { signal: videoListeners.signal };
    for (const event of ['play', 'pause', 'seeked', 'ended', 'loadedmetadata']) {
      video.addEventListener(event, () => {
        if (event === 'play') clearAutoplayBlock();
        if (session?.wt_role === 'host') publishPlayback(event);
        if (session?.wt_role === 'guest' && event === 'loadedmetadata') applyPlayback();
      }, options);
    }
    video.addEventListener('canplay', applyPlayback, options);
    video.addEventListener('webkitbeginfullscreen', () => {
      setHint('Exit system video fullscreen to use chat.');
    }, options);
    video.addEventListener('webkitendfullscreen', () => {
      if (hint === 'Exit system video fullscreen to use chat.') setHint('');
      fullscreenChanged();
    }, options);
    if (session?.wt_role === 'host') publishPlayback('heartbeat');
    else applyPlayback();
  }

  function queueVideoScan() {
    if (!mediaFrame) mediaFrame = requestAnimationFrame(scanVideos);
  }

  function locationChanged() {
    if (lastLocation === location.href) return;
    lastLocation = location.href;
    lastState = null;
    clearAutoplayBlock();
    if (!readRoomFromHash()) {
      if (session?.wt_role === 'host') {
        holdPlaybackUntil = performance.now() + 1000;
        publishLocation();
      } else {
        syncNow();
      }
    }
    queueVideoScan();
  }

  for (const method of ['pushState', 'replaceState']) {
    const native = history[method];
    try {
      history[method] = function (...args) {
        const result = Reflect.apply(native, this, args);
        queueMicrotask(locationChanged);
        return result;
      };
    } catch { /* The Navigation API, URL events, and polling cover isolated worlds. */ }
  }
  for (const event of ['popstate', 'hashchange', 'urlchange']) window.addEventListener(event, locationChanged);
  window.navigation?.addEventListener('currententrychange', locationChanged);

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.webkitCurrentFullScreenElement;
  }

  function mountOverlay() {
    if (!ui) return;
    const full = fullscreenElement();
    const parent = full || document.body;
    if (!parent || ui.host.parentNode === parent) return;
    parent.append(ui.host);

    // A popover renders in the top layer even when the fullscreen element is a replaced <video>.
    // The iOS system player is outside the document, so web overlays require inline or DOM fullscreen.
    if (full && typeof ui.host.showPopover === 'function') {
      ui.host.setAttribute('popover', 'manual');
      try { ui.host.showPopover(); } catch { ui.host.removeAttribute('popover'); }
    } else {
      ui.host.removeAttribute('popover');
    }
  }

  function fullscreenChanged() {
    mountOverlay();
    queueVideoScan();
    if (ui) ui.fullButton.textContent = fullscreenElement() ? 'Exit fullscreen' : 'Fullscreen with chat';
  }

  async function toggleFullscreen() {
    if (!video) return;
    try {
      if (fullscreenElement()) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) await exit.call(document);
        return;
      }
      const wrapper = video.closest('#movie_player, .watch-video, [data-testid="player-container"]') || video.parentElement;
      const enter = wrapper?.requestFullscreen || wrapper?.webkitRequestFullscreen;
      if (enter) await enter.call(wrapper);
      else setHint('Stay in the web player to keep chat visible.');
    } catch { setHint('Fullscreen with chat is unavailable on this page.'); }
  }

  function cleanName(value, role) {
    return (typeof value === 'string' && value.trim().slice(0, 32)) || (role === 'host' ? 'Host' : 'Guest');
  }

  function addChat(name, text) {
    if (!ui) return;
    const entry = document.createElement('li');
    const label = document.createElement('strong');
    label.textContent = name;
    entry.append(label, document.createTextNode(text));
    ui.messages.append(entry);
    if (ui.messages.childElementCount > 80) ui.messages.firstElementChild.remove();
    ui.messages.scrollTop = ui.messages.scrollHeight;
  }

  function setConnectionLabel(value) {
    connectionLabel = value;
    updateOverlay();
  }

  function setHint(value) {
    hint = value;
    updateOverlay();
  }

  function updateOverlay() {
    if (!ui) return;
    ui.pill.textContent = session ? 'WT • ' + session.wt_room : 'WT';
    ui.pill.setAttribute('aria-label', session ? 'Watch Together room ' + session.wt_room : 'Watch Together');
    ui.status.textContent = connectionLabel;
    ui.hint.textContent = hint;
    ui.hint.hidden = !hint;
    ui.force.disabled = !connection?.ready;
    ui.send.disabled = ui.chat.disabled = !connection?.ready;
    ui.leave.hidden = !session;
  }

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function createOverlay() {
    if (ui || !document.body) return;
    const host = document.createElement('wt-room-ui');
    const shadow = host.attachShadow({ mode: 'open' });
    const css = `
      :host {
        all: initial !important;
        color-scheme: dark !important;
        display: block !important;
        position: fixed !important;
        inset: max(10px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) auto auto !important;
        z-index: 2147483647 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: 0 !important;
        width: max-content !important;
        max-width: calc(100vw - 20px - env(safe-area-inset-left) - env(safe-area-inset-right)) !important;
        background: transparent !important;
        overflow: visible !important;
        font: 14px/1.4 system-ui, sans-serif !important;
        color: #faf7ff !important;
      }
      *, *::before, *::after { box-sizing: border-box; }
      [hidden] { display: none !important; }
      :host::backdrop { display: none; }
      button, input { min-width: 0; min-height: 44px; border-radius: 10px; font: inherit; }
      button { padding: .5rem .72rem; color: #f0dcff; background: #2b2332; border: 1px solid #5b456c; cursor: pointer; }
      button:disabled { opacity: .48; cursor: default; }
      input { width: 100%; padding: .48rem .6rem; color: #faf7ff; background: #171319; border: 1px solid #5b456c; font-size: 16px; }
      button:focus-visible, input:focus-visible { outline: 2px solid #d5afff; outline-offset: 2px; }
      #pill { display: block; margin-inline-start: auto; min-height: 40px; padding: 0 12px; border-radius: 999px;
        font-weight: 750; background: #1e1726; color: #ebd7ff; box-shadow: 0 4px 16px #0007; white-space: nowrap; }
      #drawer {
        display: grid; gap: 9px; width: min(335px, 100%); margin: 7px 0 0 auto; padding: 12px;
        max-height: calc(100vh - 70px); max-height: calc(100dvh - 70px - env(safe-area-inset-bottom));
        overflow: auto; overscroll-behavior: contain; border: 1px solid #634c77; border-radius: 16px;
        background: rgba(18, 18, 18, 0.88); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
        box-shadow: 0 12px 40px #000a;
      }
      h2, p { margin: 0; }
      h2 { font-size: 17px; }
      #status, #hint { color: #d3c7db; overflow-wrap: anywhere; }
      #messages { min-height: 66px; max-height: min(125px, 22vh); overflow: auto; overscroll-behavior: contain;
        margin: 0; padding: 7px 9px; list-style: none; border: 1px solid #43374c; border-radius: 10px; background: #0e0a13; }
      li { overflow-wrap: anywhere; padding-block: 4px; white-space: pre-wrap; }
      li strong { display: block; color: #d4a9ff; }
      form, .actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
      form input { flex: 1 1 120px; }
      #send { background: #bb86fc; border-color: #bb86fc; color: #1d1029; font-weight: 700; }
    `;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const style = document.createElement('style');
      style.textContent = css;
      shadow.append(style);
    }
    const pill = element('button', { id: 'pill', type: 'button', 'aria-controls': 'drawer', 'aria-expanded': 'false' }, 'WT');
    const status = element('p', { id: 'status', role: 'status' });
    const notice = element('p', { id: 'hint', role: 'status', hidden: '' });
    const messages = element('ul', { id: 'messages', role: 'log', 'aria-label': 'Messages' });
    const chat = element('input', { 'aria-label': 'Message', maxlength: '300', required: '', placeholder: 'Message' });
    const sendButton = element('button', { id: 'send', type: 'submit' }, 'Send');
    const chatForm = element('form', { autocomplete: 'off' }, chat, sendButton);
    const force = element('button', { type: 'button' }, 'Force Sync');
    const tapPlay = element('button', { type: 'button', hidden: '' }, 'Tap to Play');
    const fullButton = element('button', { type: 'button', hidden: '' }, 'Fullscreen with chat');
    const actions = element('div', { class: 'actions' }, force, tapPlay, fullButton);
    const room = element('input', { 'aria-label': 'Room code', type: 'text', inputmode: 'numeric',
      pattern: '[0-9]{4}', maxlength: '4', required: '', placeholder: 'Room code' });
    const leave = element('button', { type: 'button', hidden: '' }, 'Leave');
    const roomForm = element('form', { autocomplete: 'off' }, room, element('button', { type: 'submit' }, 'Set Room'), leave);
    const drawer = element('section', { id: 'drawer', 'aria-label': 'Watch Together', hidden: '' },
      element('h2', {}, 'Live Chat'), status, notice, messages, chatForm, actions, roomForm);
    shadow.append(pill, drawer);
    ui = { host, pill, drawer, status, hint: notice, messages, chat, send: sendButton, force, tapPlay, fullButton, room, leave };
    ui.room.value = session?.wt_room || '';
    ui.tapPlay.hidden = !autoplayBlocked;
    ui.fullButton.hidden = !video;

    ui.pill.addEventListener('click', () => {
      ui.drawer.hidden = !ui.drawer.hidden;
      ui.pill.setAttribute('aria-expanded', String(!ui.drawer.hidden));
      ui.messages.scrollTop = ui.messages.scrollHeight;
    });
    ui.force.addEventListener('click', () => {
      if (session?.wt_role === 'guest' && !autoplayBlocked) setHint('Waiting for the host…');
      syncNow(true);
    });
    ui.tapPlay.addEventListener('click', () => {
      clearAutoplayBlock();
      if (lastState && !lastState.paused) tryPlay();
      syncNow();
    });
    ui.fullButton.addEventListener('click', toggleFullscreen);
    ui.leave.addEventListener('click', () => setSession(null, true));
    ui.room.addEventListener('input', () => {
      ui.room.value = ui.room.value.replace(/\D/g, '').slice(0, 4);
    });
    roomForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const room = ui.room.value;
      if (roomCode.test(room) && room !== session?.wt_room) {
        setSession({ wt_room: room, wt_role: session?.wt_role || 'guest', wt_name: session?.wt_name || '', service }, true);
      }
    });
    chatForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const text = ui.chat.value.trim().slice(0, 300);
      if (!connection?.ready || !text || !session) return;
      const name = cleanName(session.wt_name, session.wt_role);
      const revision = sessionRevision;
      ui.chat.value = '';
      if (await send('chat', { name, text })) {
        addChat(name, text);
      } else if (sessionRevision === revision) {
        if (!ui.chat.value) ui.chat.value = text;
        setHint('Message could not be sent. Try again when connected.');
      }
    });
    for (const event of ['keydown', 'keyup', 'pointerdown', 'pointerup', 'click', 'dblclick']) {
      shadow.addEventListener(event, (message) => message.stopPropagation());
    }
    updateOverlay();
    fullscreenChanged();
  }

  if (!readRoomFromHash()) {
    const revision = sessionRevision;
    void restoreSession().then((saved) => {
      if (sessionRevision === revision) setSession(saved, false);
    });
  }

  function setupPage() {
    createOverlay();
    mountOverlay();
    queueVideoScan();
  }

  const observer = new MutationObserver(() => {
    locationChanged();
    setupPage();
  });
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'src'] });
  for (const event of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(event, fullscreenChanged);
  window.addEventListener('resize', queueVideoScan);
  window.addEventListener('pageshow', () => { setupPage(); locationChanged(); syncNow(); });
  window.addEventListener('online', () => { if (!connection && session) connect(); else syncNow(); });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { locationChanged(); queueVideoScan(); syncNow(); }
  });
  setInterval(locationChanged, 500);
  setInterval(publishLocation, 3000);
  setInterval(() => publishPlayback('heartbeat'), 5000);
  setupPage();
})();
