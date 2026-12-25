(() => {
'use strict';

// ---------- tiny helpers ----------
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toLocaleString('en-US');
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } },
};

let ws = null, S = null, me = null, tab = 'table', session = store.get('pc_session');
let logPinned = true, logDirty = false;
let retry = 0, lastActSig = '', lastCfgSig = '', lastLogSig = '', customX = 0, sel = {}, armed = {};

// ---------- toast ----------
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- keep screen awake ----------
// Uses the Screen Wake Lock API (needs HTTPS or localhost). Falls back to a hidden looping
// video (the "NoSleep" trick) when the API is missing, e.g. plain http://192.168.x.x on a phone.
let wakeLock = null, awakeMode = 'off', fallbackVideo = null;
async function keepAwake() {
  if (awakeMode === 'wakelock' && wakeLock && !wakeLock.released) return;
  try {
    if (!('wakeLock' in navigator)) throw new Error('no wakeLock');
    wakeLock = await navigator.wakeLock.request('screen');
    awakeMode = 'wakelock';
    wakeLock.addEventListener('release', () => { if (awakeMode === 'wakelock') awakeMode = 'off'; updateAwakeUi(); });
  } catch (e) {
    try {
      if (!fallbackVideo) {
        const c = document.createElement('canvas');
        c.width = c.height = 16;
        const g = c.getContext('2d');
        g.fillStyle = '#000'; g.fillRect(0, 0, 16, 16);
        const v = document.createElement('video');
        v.setAttribute('playsinline', ''); v.muted = true; v.loop = true;
        v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:.01;pointer-events:none;left:0;top:0';
        v.srcObject = c.captureStream(5);
        document.body.appendChild(v);
        fallbackVideo = v;
        setInterval(() => { g.fillStyle = Math.random() < .5 ? '#000' : '#010101'; g.fillRect(0, 0, 16, 16); }, 1000);
      }
      await fallbackVideo.play();
      awakeMode = 'fallback';
    } catch (e2) { awakeMode = 'off'; }
  }
  updateAwakeUi();
}
function updateAwakeUi() {
  const el = $('#awake');
  if (el) el.textContent = { wakelock: 'On (wake lock)', fallback: 'On (fallback mode)', off: 'Off — tap to enable' }[awakeMode];
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (S && awakeMode !== 'off') { if (awakeMode === 'wakelock') { wakeLock = null; awakeMode = 'off'; } keepAwake(); }
  if (!ws || ws.readyState > 1) connect();
});
document.addEventListener('pointerdown', () => { if (S && awakeMode === 'off') keepAwake(); }, { passive: true });

// ---------- connection ----------
function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); else toast('Not connected…'); }

function connect() {
  if (ws && ws.readyState <= 1) return;
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  ws.onopen = () => {
    retry = 0;
    if (session) ws.send(JSON.stringify({ t: 'rejoin', code: session.code, pid: session.pid, token: session.token }));
    updateConn();
  };
  ws.onclose = () => { updateConn(); setTimeout(connect, Math.min(4000, 400 * 2 ** retry++)); };
  ws.onerror = () => {};
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'joined') {
      session = { code: m.code, pid: m.pid, token: m.token };
      store.set('pc_session', session);
      history.replaceState(null, '', `?room=${m.code}`);
    } else if (m.t === 'state') {
      me = m.you; S = m.s; S.connected = m.s.connected; render();
    } else if (m.t === 'error') {
      toast(m.msg); lastCfgSig = ''; lastActSig = ''; if (S && !m.fatal) render();
      if (m.fatal) { clearSession(); render(); }
    } else if (m.t === 'kicked') {
      clearSession(); toast('You were removed from the room'); render();
    }
  };
}
function clearSession() { session = null; S = null; me = null; store.set('pc_session', null); history.replaceState(null, '', location.pathname); }
function updateConn() {
  const d = $('#dot');
  if (d) d.classList.toggle('off', !(ws && ws.readyState === 1));
}

// ---------- derived state ----------
const pl = (id) => S.players.find((p) => p.id === id);
const isHost = () => S && S.hostId === me;
const online = (id) => (S.connected || []).includes(id);
const potTotal = () => (S.hand ? S.hand.order.reduce((s, id) => s + S.hand.committed[id], 0) : 0);
const eligibleCount = () => S.players.filter((p) => p.stack > 0 && !p.sittingOut).length;
const inHand = () => S.phase === 'playing' || S.phase === 'showdown';

// ---------- landing ----------
function renderLanding() {
  const qRoom = (new URLSearchParams(location.search).get('room') || '').toUpperCase();
  $('#root').innerHTML = `
    <div class="screen landing">
      <h1>♠ Chip Tracker</h1>
      <p>Track chips and bets for your home poker game. Everyone uses their own phone.</p>
      <div><label>Your nickname</label><input id="name-in" type="text" maxlength="14" autocomplete="off" placeholder="e.g. Joonas" value="${esc(store.get('pc_name') || '')}"></div>
      <button class="primary" id="create">Host a new table</button>
      <div class="or">— or join with a code —</div>
      <div class="row"><input id="code-in" type="text" maxlength="4" autocomplete="off" autocapitalize="characters" placeholder="CODE" value="${esc(qRoom)}"><button id="join" style="flex:0 0 36%">Join</button></div>
    </div>`;
  const name = () => { const v = $('#name-in').value.trim(); if (!v) { toast('Enter a nickname first'); $('#name-in').focus(); return null; } store.set('pc_name', v); return v; };
  $('#create').onclick = () => { const n = name(); if (!n) return; keepAwake(); send({ t: 'create', name: n }); };
  const join = () => { const n = name(); if (!n) return; const c = $('#code-in').value.trim(); if (c.length !== 4) return toast('Enter the 4-letter room code'); keepAwake(); send({ t: 'join', code: c, name: n }); };
  $('#join').onclick = join;
  $('#code-in').onkeydown = (e) => { if (e.key === 'Enter') join(); };
  $('#name-in').onkeydown = (e) => { if (e.key === 'Enter') ($('#code-in').value ? join() : $('#create').click()); };
  if (qRoom && !$('#name-in').value) $('#name-in').focus();
}

// ---------- shell ----------
function ensureShell() {
  if ($('#shell')) return;
  $('#root').innerHTML = `
    <div class="screen" id="shell">
      <header id="hdr"></header>
      <div id="banner"></div>
      <section class="screen" id="v-table" style="flex:1;min-height:0;padding:0">
        <div class="players" id="players"></div>
        <div class="log" id="log"></div>
        <div class="actions" id="actions"></div>
      </section>
      <section class="config" id="v-config" hidden></section>
    </div>`;
  lastActSig = lastCfgSig = lastLogSig = '';
  const lg = $('#log');
  lg.addEventListener('scroll', () => { logPinned = lg.scrollTop + lg.clientHeight >= lg.scrollHeight - 60; }, { passive: true });
  // keep the newest line visible when the panel below changes height (keyboard, bigger/smaller buttons)
  if (window.ResizeObserver) new ResizeObserver(() => { if (logPinned) scrollLog(); }).observe(lg);
  $('#hdr').addEventListener('click', onHeaderClick);
  $('#actions').addEventListener('click', onActionClick);
  $('#actions').addEventListener('input', onActionInput);
  $('#v-config').addEventListener('click', onConfigClick);
  $('#v-config').addEventListener('change', onConfigChange);
}

function render() {
  if (!S) { renderLanding(); return; }
  ensureShell();
  renderHeader(); renderBanner();
  $('#v-table').hidden = tab !== 'table';
  $('#v-config').hidden = tab !== 'config';
  renderPlayers(); renderLog(); renderActions(); renderConfig();
  updateConn();
  if (tab === 'table' && (logDirty || logPinned)) { scrollLog(); requestAnimationFrame(scrollLog); }
  logDirty = false;
}

function renderHeader() {
  const h = S.hand;
  const street = h && S.phase !== 'between' ? h.street : '';
  $('#hdr').innerHTML = `
    <span class="dot" id="dot"></span>
    <button class="roomcode" data-h="share" title="Tap to share link">${esc(S.code)}</button>
    ${isHost() && S.canUndo ? '<button class="iconbtn" data-h="undo" title="Undo last step">↩</button>' : ''}
    <div class="tabs"><button data-h="tab-table" class="${tab === 'table' ? 'on' : ''}">Table</button><button data-h="tab-config" class="${tab === 'config' ? 'on' : ''}">⚙ Setup</button></div>
    <div class="potbox"><small>${esc(street || 'Pot')}</small><b>${fmt(potTotal())}</b></div>`;
}

function renderBanner() {
  const b = $('#banner');
  const hostOff = !online(S.hostId) && !isHost();
  b.innerHTML = hostOff ? `<div class="banner">Host is offline <button data-h="claim">Take over as host</button></div>` : '';
  b.onclick = (e) => { if (e.target.dataset.h === 'claim') send({ t: 'claimHost' }); };
}

function onHeaderClick(e) {
  const t = e.target.closest('[data-h]');
  if (!t) return;
  const a = t.dataset.h;
  if (a === 'tab-table') { tab = 'table'; render(); }
  else if (a === 'tab-config') { tab = 'config'; lastCfgSig = ''; render(); }
  else if (a === 'undo') send({ t: 'undo' });
  else if (a === 'share') {
    const url = `${location.origin}/?room=${S.code}`;
    if (navigator.share) navigator.share({ title: 'Join my poker table', text: `Room ${S.code}`, url }).catch(() => {});
    else if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(url).then(() => toast('Link copied'), () => toast(url));
    else toast(url);
  }
}

// ---------- players strip ----------
function renderPlayers() {
  const h = S.hand;
  const live = h && (S.phase === 'playing' || S.phase === 'showdown');
  const el = $('#players');
  el.innerHTML = S.players.map((p) => {
    const inH = h && h.order.includes(p.id);
    const tags = [];
    if (live && inH) {
      if (h.folded[p.id]) tags.push('folded');
      else if (h.allIn[p.id]) tags.push('all-in');
    } else if (p.sittingOut) tags.push('sitting out');
    else if (p.stack === 0) tags.push('busted');
    if (!online(p.id)) tags.push('offline');
    const badges = live && inH ? (p.id === h.dealerPid ? '<span class="badge">D</span>' : '') + (p.id === h.sbPid ? '<span class="badge sb">SB</span>' : '') + (p.id === h.bbPid ? '<span class="badge bb">BB</span>' : '') : '';
    const bet = live && inH && h.bets[p.id] > 0 ? `bet ${fmt(h.bets[p.id])}` : '';
    const out = (live && (!inH || h.folded[p.id])) || p.sittingOut || p.stack === 0;
    return `<div class="pl ${p.id === me ? 'me' : ''} ${live && h.toAct === p.id ? 'turn' : ''} ${out ? 'out' : ''}" data-id="${p.id}">
      <div class="nm">${esc(p.name)}</div><div class="st">${fmt(p.stack)}</div>
      <div class="bt">${badges}${bet}</div><div class="tag">${tags.join(' · ') || '&nbsp;'}</div></div>`;
  }).join('');
  const turn = el.querySelector('.turn');
  if (turn) el.scrollLeft = turn.offsetLeft - el.clientWidth / 2 + turn.clientWidth / 2;
}

// ---------- log ----------
function scrollLog() { const el = $('#log'); if (el) el.scrollTop = el.scrollHeight; }

function renderLog() {
  const el = $('#log');
  const last = S.log.length ? S.log[S.log.length - 1].id : 0;
  const sig = `${last}:${S.log.length}`;
  if (sig === lastLogSig) return;
  const first = lastLogSig === '';
  lastLogSig = sig;
  el.innerHTML = S.log.length ? S.log.map((l) => l.pot != null ? `<div class="${l.type} line"><span>${esc(l.text)}</span><span class="potv">${fmt(l.pot)}</span></div>` : `<div class="${l.type}">${esc(l.text)}</div>`).join('') : '<div class="sys">Waiting for players. Share the room code and deal when everyone is in.</div>';
  logDirty = true; logPinned = true; // new events always jump to the bottom
}

// ---------- action panel ----------
function actionSig() {
  const { log, connected, canUndo, ...rest } = S;
  const toAct = S.hand && S.hand.toAct;
  return JSON.stringify([rest, me, toAct ? online(toAct) : null, sel]);
}

function renderActions() {
  const sig = actionSig();
  if (sig === lastActSig) return;
  const prevToAct = lastActSig ? JSON.parse(lastActSig)[0].hand : null;
  lastActSig = sig;
  const h = S.hand;
  // reset the custom amount whenever the betting situation changes
  if (S.phase === 'playing' && h.toAct === me) {
    const p = pl(me);
    customX = Math.min(h.currentBet - h.bets[me] + h.lastRaise, p.stack);
  }
  if (S.phase !== 'showdown') sel = {};
  $('#actions').innerHTML = actionsHTML();
}

// Raise amounts are "extra chips on top of the current bet" (not "raise to").
function presetsFor(toCall, minX, stack) {
  const sb = S.config.smallBlind, bb = S.config.bigBlind;
  const out = [['SB', sb], ['BB', bb], ['2× BB', 2 * bb]].map(([label, x]) => ({
    label, x,
    // too small to call, or a raise smaller than the minimum raise, or more than you have
    off: x < toCall || (x > toCall && x < minX) || x >= stack,
  }));
  out.push({ label: 'All-in', x: stack, off: false });
  return out;
}

function actionsHTML() {
  const h = S.hand;
  const host = isHost();
  const mine = pl(me);
  if (!mine) return '';

  if (S.phase === 'lobby' || S.phase === 'between') {
    const sit = `<div class="row2"><button class="ghost" data-do="sitout">${mine.sittingOut ? 'Sit back in' : 'Sit out next hand'}</button></div>`;
    const n = eligibleCount();
    if (host) {
      return (n >= 2
        ? `<button class="primary dealbtn" data-do="start">Deal hand #${S.handNo + 1}</button>`
        : `<div class="hint">Need <b>2+ players with chips</b> to deal. Share code <b>${esc(S.code)}</b>.</div>`) + sit;
    }
    return `<div class="hint">Waiting for <b>${esc(pl(S.hostId).name)}</b> to deal${S.phase === 'lobby' ? ` · ${S.players.length} joined` : ''}…</div>${sit}`;
  }

  if (S.phase === 'showdown') {
    if (!host) return `<div class="hint">Showdown — <b>${esc(pl(S.hostId).name)}</b> picks the winner(s)…</div>`;
    const pots = h.pots.map((pot, i) => {
      const title = h.pots.length === 1 ? 'Pot' : i === 0 ? 'Main pot' : `Side pot ${i}`;
      if (pot.eligible.length === 1) return `<div class="pot"><h4>${title} <b>${fmt(pot.amount)}</b> → returned to ${esc(pl(pot.eligible[0]).name)}</h4></div>`;
      return `<div class="pot"><h4>${title} <b>${fmt(pot.amount)}</b> — who won?</h4><div class="chips">${pot.eligible.map((id) =>
        `<button data-do="win" data-pot="${i}" data-id="${id}" class="${(sel[i] || []).includes(id) ? 'sel' : ''}">${esc(pl(id).name)}</button>`).join('')}</div></div>`;
    }).join('');
    const ready = h.pots.every((pot, i) => pot.eligible.length === 1 || (sel[i] || []).length > 0);
    return `<div class="pots">${pots}</div><div class="info">Tap several players to split a pot</div><button class="primary dealbtn" data-do="settle" ${ready ? '' : 'disabled'}>Award pot${h.pots.length > 1 ? 's' : ''}</button>`;
  }

  // playing
  if (h.toAct !== me) {
    const who = h.toAct ? pl(h.toAct) : null;
    let status = '';
    if (!h.order.includes(me)) status = 'You are sitting this hand out.';
    else if (h.folded[me]) status = 'You folded.';
    else if (h.allIn[me]) status = 'You are all-in.';
    const foldFor = host && who && !online(who.id) ? `<div class="row2"><button class="danger" data-do="foldfor">Fold for ${esc(who.name)} (offline)</button></div>` : '';
    return `<div class="hint">Waiting for <b>${who ? esc(who.name) : '…'}</b>${status ? '<br>' + status : ''}</div>${foldFor}`;
  }

  const stack = mine.stack, myBet = h.bets[me];
  const toCall = h.currentBet - myBet, callAmt = Math.min(toCall, stack);
  const minX = Math.min(toCall + h.lastRaise, stack); // smallest legal raise, in chips you put in now
  const canRaise = stack > toCall;
  const pot = potTotal();
  let html = `<div class="info">Pot <b>${fmt(pot)}</b> · To call <b>${fmt(callAmt)}</b> · Your stack <b>${fmt(stack)}</b></div>`;
  html += `<div class="mainrow">${toCall > 0 ? '<button class="fold" data-do="fold">Fold</button>' : ''}
    <button class="primary" data-do="${toCall > 0 ? 'call' : 'check'}">${toCall > 0 ? `Call ${fmt(callAmt)}${callAmt === stack ? ' (all-in)' : ''}<small>to ${fmt(myBet + callAmt)} total</small>` : 'Check'}</button></div>`;
  if (canRaise) {
    const ps = presetsFor(toCall, minX, stack);
    html += `<div class="presets n4">${ps.map((p) => `<button data-do="put" ${p.off ? 'disabled' : ''} data-x="${p.x}" data-call="${toCall}" data-bet="${myBet}">${p.label === 'All-in' ? 'All-in' : 'Bet'}<b>${fmt(p.x)}</b></button>`).join('')}</div>`;
    const step = Math.max(1, S.config.smallBlind);
    html += `<div class="custom"><input type="range" id="rng" min="${minX}" max="${stack}" step="${step}" value="${customX}">
      <input type="number" id="num" inputmode="numeric" min="${minX}" max="${stack}" value="${customX}">
      <button class="primary" data-do="put" id="rbtn" data-x="custom" data-min="${minX}" data-max="${stack}" data-call="${toCall}" data-bet="${myBet}">${customLabel(stack)}</button></div>`;
  }
  return html;
}

function customLabel(maxX) {
  return customX >= maxX ? 'All-in' : `Bet ${fmt(customX || 0)}`;
}

function onActionInput(e) {
  const rng = $('#rng'), num = $('#num');
  if (!rng || !num) return;
  if (e.target === rng) { customX = Number(rng.value); num.value = customX; }
  else if (e.target === num) { customX = Number(num.value) || 0; rng.value = Math.max(Number(rng.min), Math.min(Number(rng.max), customX)); }
  const b = $('#rbtn');
  if (b) b.textContent = customLabel(Number(b.dataset.max));
}

function onActionClick(e) {
  const t = e.target.closest('[data-do]');
  if (!t || t.disabled) return;
  const d = t.dataset.do;
  if (d === 'fold' || d === 'call' || d === 'check') send({ t: 'act', a: d });
  else if (d === 'put') {
    const call = Number(t.dataset.call), bet = Number(t.dataset.bet), max = Number(t.dataset.max || Infinity);
    let x = t.dataset.x === 'custom' ? Math.floor(Number(customX)) : Number(t.dataset.x);
    const min = Number(t.dataset.min || 0);
    if (t.dataset.x === 'custom') {
      if (!(x >= call)) return toast(`You need at least ${fmt(call)} to stay in`);
      if (x > call && x < min) return toast(`Minimum raise is ${fmt(min)}`);
      x = Math.min(x, max);
    }
    if (x === call && call > 0) send({ t: 'act', a: 'call' });
    else send({ t: 'act', a: 'raise', amount: bet + x });
  }
  else if (d === 'start') { keepAwake(); send({ t: 'start' }); }
  else if (d === 'sitout') send({ t: 'sitout', value: !pl(me).sittingOut });
  else if (d === 'foldfor') send({ t: 'foldFor' });
  else if (d === 'win') {
    const i = Number(t.dataset.pot), id = t.dataset.id;
    const cur = new Set(sel[i] || []);
    cur.has(id) ? cur.delete(id) : cur.add(id);
    sel = { ...sel, [i]: [...cur] };
    render();
  }
  else if (d === 'settle') { send({ t: 'settle', assign: sel }); }
}

// ---------- config tab ----------
function renderConfig() {
  if (tab !== 'config') return;
  const el = $('#v-config');
  const sig = JSON.stringify([S.config, S.players, S.hostId, S.phase, me, S.connected, awakeMode]);
  if (sig === lastCfgSig) return;
  if (document.activeElement && el.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // don't clobber typing
  lastCfgSig = sig;
  const host = isHost();
  const locked = inHand();
  const c = S.config;
  const dis = host ? '' : 'disabled';
  el.innerHTML = `
    <div class="card"><h3>Table ${host ? '' : '(host only)'}</h3>
      <div class="cfgrid">
        <div><label>Starting chips</label><input type="number" inputmode="numeric" id="c-stack" value="${c.startingStack}" ${dis}></div>
        <div><label>Small blind</label><input type="number" inputmode="numeric" id="c-sb" value="${c.smallBlind}" ${dis}></div>
        <div><label>Big blind</label><input type="number" inputmode="numeric" id="c-bb" value="${c.bigBlind}" ${dis}></div>
      </div>
      <p class="note">Blinds apply from the next hand and are posted automatically. Starting chips are for new players and "New game".</p>
    </div>
    <div class="card"><h3>Players — seat order</h3>
      ${S.players.map((p, i) => `<div class="prow" data-id="${p.id}">
        <div class="who">${esc(p.name)}${p.id === S.hostId ? ' <small>host</small>' : ''}${p.id === me ? ' <small>you</small>' : ''}${online(p.id) ? '' : ' <small>offline</small>'}</div>
        ${host ? `<input type="number" inputmode="numeric" data-stack="${p.id}" value="${p.stack}" ${locked ? 'disabled' : ''}>
          <button data-c="up" data-id="${p.id}" ${locked || i === 0 ? 'disabled' : ''}>▲</button>
          <button data-c="down" data-id="${p.id}" ${locked || i === S.players.length - 1 ? 'disabled' : ''}>▼</button>` : `<b>${fmt(p.stack)}</b>`}
        ${host || p.id === me ? `<button data-c="sit" data-id="${p.id}" class="${p.sittingOut ? 'primary' : ''}">${p.sittingOut ? 'Out' : 'In'}</button>` : ''}
        ${host && p.id !== me ? `<button class="danger" data-c="kick" data-id="${p.id}" ${locked ? 'disabled' : ''}>✕</button>` : ''}
      </div>`).join('')}
      ${host ? `<p class="note">${locked ? 'Stacks and seats can be edited between hands.' : 'Edit a stack to add a rebuy or fix a mistake. ▲▼ change the seat order.'}</p>` : ''}
    </div>
    <div class="card"><h3>Game</h3>
      <div class="row2" style="flex-wrap:wrap">
        ${host ? `<button class="danger" data-c="newgame" ${locked ? 'disabled' : ''}>${armed.newgame ? 'Tap again to confirm' : 'New game (reset stacks)'}</button>` : ''}
        <button data-c="awake">Screen awake: <span id="awake"></span></button>
        <button class="ghost" data-c="leave">${armed.leave ? 'Tap again to confirm' : 'Leave room'}</button>
      </div>
      <p class="note">Room <b>${esc(S.code)}</b> · invite link: ${esc(location.origin)}/?room=${esc(S.code)}</p>
    </div>`;
  updateAwakeUi();
}

function arm(key, fn) {
  if (armed[key]) { armed = {}; fn(); return; }
  armed = { [key]: true };
  lastCfgSig = ''; render();
  setTimeout(() => { if (armed[key]) { armed = {}; lastCfgSig = ''; render(); } }, 3000);
}

function onConfigClick(e) {
  const t = e.target.closest('[data-c]');
  if (!t || t.disabled) return;
  const c = t.dataset.c, id = t.dataset.id;
  if (c === 'up' || c === 'down') send({ t: 'move', pid: id, dir: c === 'up' ? -1 : 1 });
  else if (c === 'kick') send({ t: 'kick', pid: id });
  else if (c === 'sit') send({ t: 'sitout', pid: id, value: !pl(id).sittingOut });
  else if (c === 'awake') { awakeMode = 'off'; keepAwake(); }
  else if (c === 'newgame') arm('newgame', () => send({ t: 'newGame' }));
  else if (c === 'leave') arm('leave', () => { clearSession(); if (ws) ws.close(); render(); });
}

function onConfigChange(e) {
  const i = e.target;
  if (i.id && i.id.startsWith('c-')) {
    send({ t: 'config', config: { startingStack: $('#c-stack').value, smallBlind: $('#c-sb').value, bigBlind: $('#c-bb').value } });
    lastCfgSig = '';
  } else if (i.dataset.stack) {
    send({ t: 'setStack', pid: i.dataset.stack, stack: i.value });
    lastCfgSig = '';
  }
}

// ---------- boot ----------
render();
connect();
})();
