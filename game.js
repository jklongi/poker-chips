'use strict';
// Pure game logic for a Texas Hold'em chip/bet tracker (no cards, just chips).
// All state is plain JSON so it can be snapshotted for undo.

const crypto = require('crypto');
const STREETS = ['preflop', 'flop', 'turn', 'river'];
const MAX_PLAYERS = 12;
const DEAL_TEXT = {
  flop: '🃏 Deal the FLOP: 3 community cards',
  turn: '🃏 Deal the TURN: 1 more card',
  river: '🃏 Deal the RIVER: 1 final card',
};

const clone = (o) => (o === undefined ? undefined : JSON.parse(JSON.stringify(o)));
const rid = (n) => crypto.randomBytes(n).toString('hex');
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function newRoom(code) {
  return {
    code,
    config: { startingStack: 1000, smallBlind: 5, bigBlind: 10 },
    players: [], // {id, token, name, stack, sittingOut}
    hostId: null,
    phase: 'lobby', // lobby | playing | showdown | between
    hand: null,
    handNo: 0,
    dealerPid: null,
    dealerIdx: -1,
    log: [],
    logSeq: 0,
    snapshots: [],
    lastActive: Date.now(),
  };
}

function addLog(room, type, text, pot) {
  room.log.push({ id: ++room.logSeq, type, text, pot });
  if (room.log.length > 400) room.log.splice(0, room.log.length - 400);
}

const player = (room, id) => room.players.find((p) => p.id === id);
const nameOf = (room, id) => (player(room, id) || { name: '?' }).name;

function addPlayer(room, name) {
  if (room.players.length >= MAX_PLAYERS) return { error: 'Room is full' };
  const p = { id: rid(4), token: rid(12), name, stack: room.config.startingStack, sittingOut: false };
  room.players.push(p);
  if (!room.hostId) room.hostId = p.id;
  addLog(room, 'sys', `${name} joined`);
  return { player: p };
}

// ---------- undo ----------
function snapshot(room) {
  room.snapshots.push({
    stacks: Object.fromEntries(room.players.map((p) => [p.id, p.stack])),
    hand: clone(room.hand),
    phase: room.phase,
    dealerPid: room.dealerPid,
    dealerIdx: room.dealerIdx,
    handNo: room.handNo,
    lastLogId: room.logSeq,
  });
  if (room.snapshots.length > 100) room.snapshots.shift();
}

function undo(room) {
  const s = room.snapshots.pop();
  if (!s) return { error: 'Nothing to undo' };
  room.players.forEach((p) => {
    if (s.stacks[p.id] !== undefined) p.stack = s.stacks[p.id];
  });
  room.hand = s.hand;
  room.phase = s.phase;
  room.dealerPid = s.dealerPid;
  room.dealerIdx = s.dealerIdx;
  room.handNo = s.handNo;
  room.log = room.log.filter((l) => l.id <= s.lastLogId);
  addLog(room, 'sys', '↩ Last step undone');
  return { ok: true };
}

// ---------- helpers ----------
function pay(room, pid, amount) {
  const h = room.hand;
  const p = player(room, pid);
  const a = Math.max(0, Math.min(amount, p.stack));
  p.stack -= a;
  h.bets[pid] += a;
  h.committed[pid] += a;
  if (p.stack === 0) h.allIn[pid] = true;
  return a;
}

// Next player (exclusive of `from`) who can still act. Loops fully around, so may return `from` itself.
function nextActor(h, from) {
  const n = h.order.length;
  const start = h.order.indexOf(from);
  for (let k = 1; k <= n; k++) {
    const id = h.order[(start + k + n * 2) % n];
    if (!h.folded[id] && !h.allIn[id]) return id;
  }
  return null;
}

function totalPot(h) {
  return h.order.reduce((s, id) => s + h.committed[id], 0);
}

// ---------- starting a hand ----------
function startHand(room) {
  if (room.phase === 'playing' || room.phase === 'showdown') return { error: 'A hand is in progress' };
  const eligible = room.players.filter((p) => p.stack > 0 && !p.sittingOut).map((p) => p.id);
  if (eligible.length < 2) return { error: 'Need at least 2 players with chips' };
  snapshot(room);

  let prev = room.players.findIndex((p) => p.id === room.dealerPid);
  if (prev < 0) prev = room.dealerIdx;
  let d = -1;
  for (let k = 1; k <= room.players.length; k++) {
    const i = (prev + k + room.players.length * 2) % room.players.length;
    if (eligible.includes(room.players[i].id)) { d = i; break; }
  }
  room.dealerIdx = d;
  room.dealerPid = room.players[d].id;

  const order = room.players.filter((p) => eligible.includes(p.id)).map((p) => p.id);
  const n = order.length;
  const di = order.indexOf(room.dealerPid);
  const headsUp = n === 2;
  const sbPid = headsUp ? order[di] : order[(di + 1) % n];
  const bbPid = headsUp ? order[(di + 1) % n] : order[(di + 2) % n];
  const cfg = room.config;

  room.handNo += 1;
  room.hand = {
    street: 'preflop',
    order,
    dealerPid: room.dealerPid,
    sbPid,
    bbPid,
    bets: Object.fromEntries(order.map((id) => [id, 0])),
    committed: Object.fromEntries(order.map((id) => [id, 0])),
    folded: {},
    allIn: {},
    acted: {},
    currentBet: 0,
    lastRaise: cfg.smallBlind, // house rule: min bet / min raise is always the small blind
    toAct: null,
    pots: null,
    result: null,
  };
  const h = room.hand;
  room.phase = 'playing';
  addLog(room, 'hand', `Hand #${room.handNo} · Dealer: ${nameOf(room, room.dealerPid)} · deal 2 cards to each player`);
  const sb = pay(room, sbPid, cfg.smallBlind);
  addLog(room, 'blind', `${nameOf(room, sbPid)} posts small blind ${sb}${h.allIn[sbPid] ? ' (all-in)' : ''}`, totalPot(room.hand));
  const bb = pay(room, bbPid, cfg.bigBlind);
  addLog(room, 'blind', `${nameOf(room, bbPid)} posts big blind ${bb}${h.allIn[bbPid] ? ' (all-in)' : ''}`, totalPot(room.hand));
  h.currentBet = Math.max(h.bets[sbPid], h.bets[bbPid]);

  const firstIdx = headsUp ? di : (di + 3) % n;
  h.toAct = nextActor(h, order[(firstIdx - 1 + n) % n]);
  progress(room);
  return { ok: true };
}

// ---------- betting ----------
function minRaiseTo(h) {
  return h.currentBet + h.lastRaise;
}

function act(room, pid, type, amount) {
  if (room.phase !== 'playing') return { error: 'No hand in progress' };
  const h = room.hand;
  if (h.toAct !== pid) return { error: "It's not your turn" };
  const p = player(room, pid);
  const name = p.name;
  const myBet = h.bets[pid];
  const toCall = h.currentBet - myBet;

  if (type === 'fold') {
    snapshot(room);
    h.folded[pid] = true;
    addLog(room, 'act', `${name} folds`, totalPot(room.hand));
  } else if (type === 'check') {
    if (toCall > 0) return { error: `You must call ${toCall} or fold` };
    snapshot(room);
    h.acted[pid] = true;
    addLog(room, 'act', `${name} checks`, totalPot(room.hand));
  } else if (type === 'call') {
    if (toCall <= 0) return { error: 'Nothing to call' };
    snapshot(room);
    const paid = pay(room, pid, toCall);
    h.acted[pid] = true;
    addLog(room, 'act', `${name} calls ${paid}${h.allIn[pid] ? ' (all-in)' : ''}`, totalPot(room.hand));
  } else if (type === 'raise') {
    const maxTo = myBet + p.stack;
    let to = Math.floor(Number(amount));
    if (!Number.isFinite(to)) return { error: 'Invalid amount' };
    to = Math.min(to, maxTo);
    if (to <= h.currentBet) {
      // Only possible as an all-in that doesn't even cover the call -> treat as call
      if (to < maxTo || toCall <= 0) return { error: `Minimum raise is ${h.currentBet + h.lastRaise - myBet}` };
      return act(room, pid, 'call');
    }
    if (to < minRaiseTo(h) && to < maxTo) return { error: `Minimum raise is ${h.currentBet + h.lastRaise - myBet}` };
    snapshot(room);
    const prevBet = h.currentBet;
    pay(room, pid, to - myBet);
    const size = to - prevBet;
    h.currentBet = to;
    h.order.forEach((id) => { if (id !== pid) h.acted[id] = false; });
    h.acted[pid] = true;
        addLog(room, 'act', `${name} ${prevBet === 0 ? 'bets' : 'raises'} ${to - myBet}` + `${h.allIn[pid] ? ' (all-in)' : ''}`, totalPot(room.hand));
  } else {
    return { error: 'Unknown action' };
  }

  h.toAct = nextActor(h, pid);
  progress(room);
  return { ok: true };
}

// Advances the hand after any action: ends it, moves to next street, or sets who acts next.
function progress(room) {
  const h = room.hand;
  for (;;) {
    const alive = h.order.filter((id) => !h.folded[id]);
    if (alive.length === 1) return awardUncontested(room, alive[0]);
    const canAct = alive.filter((id) => !h.allIn[id]);
    const done =
      canAct.length === 0 ||
      (canAct.length === 1 && h.bets[canAct[0]] >= h.currentBet) ||
      canAct.every((id) => h.acted[id] && h.bets[id] === h.currentBet);
    if (!done) {
      if (!h.toAct || h.folded[h.toAct] || h.allIn[h.toAct]) h.toAct = nextActor(h, h.toAct || h.dealerPid);
      return;
    }
    // Betting round over
    h.order.forEach((id) => { h.bets[id] = 0; });
    h.acted = {};
    h.currentBet = 0;
    h.lastRaise = room.config.smallBlind;
    const next = STREETS.indexOf(h.street) + 1;
    if (next >= STREETS.length) return goShowdown(room);
    h.street = STREETS[next];
    addLog(room, 'street', DEAL_TEXT[h.street]);
    if (canAct.length <= 1) continue; // nobody left to bet against: run it out
    h.toAct = nextActor(h, h.dealerPid);
    return;
  }
}

function computePots(h) {
  const ids = h.order;
  const levels = [...new Set(ids.map((id) => h.committed[id]).filter((x) => x > 0))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  let carry = 0;
  for (const L of levels) {
    let amt = 0;
    ids.forEach((id) => { amt += Math.max(0, Math.min(h.committed[id], L) - prev); });
    const eligible = ids.filter((id) => !h.folded[id] && h.committed[id] >= L);
    prev = L;
    if (eligible.length === 0) { carry += amt; continue; }
    amt += carry;
    carry = 0;
    const last = pots[pots.length - 1];
    if (last && last.eligible.length === eligible.length && last.eligible.every((x, i) => x === eligible[i])) last.amount += amt;
    else pots.push({ amount: amt, eligible });
  }
  if (carry && pots.length) pots[pots.length - 1].amount += carry;
  return pots;
}

function goShowdown(room) {
  const h = room.hand;
  h.street = 'showdown';
  h.toAct = null;
  h.pots = computePots(h);
  room.phase = 'showdown';
  addLog(room, 'street', 'Showdown: players show their cards');
}

function awardUncontested(room, pid) {
  const h = room.hand;
  const total = totalPot(h);
  player(room, pid).stack += total;
  h.street = 'done';
  h.toAct = null;
  h.bets = Object.fromEntries(h.order.map((id) => [id, 0]));
  h.result = [{ pid, amount: total }];
  room.phase = 'between';
  addLog(room, 'win', `🏆 ${nameOf(room, pid)} wins ${total}`);
}

// assign: { [potIndex]: [pid, ...] }
function settle(room, assign) {
  if (room.phase !== 'showdown') return { error: 'Not at showdown' };
  const h = room.hand;
  const winnersFor = [];
  for (let i = 0; i < h.pots.length; i++) {
    const pot = h.pots[i];
    const w = pot.eligible.length === 1 ? pot.eligible.slice() : ((assign && assign[i]) || []).filter((id) => pot.eligible.includes(id));
    if (!w.length) return { error: `Pick a winner for ${i === 0 ? 'the main pot' : 'side pot ' + i}` };
    winnersFor.push(w);
  }
  snapshot(room);
  const n = h.order.length;
  const di = h.order.indexOf(h.dealerPid);
  const won = {};
  h.pots.forEach((pot, i) => {
    const w = winnersFor[i].slice().sort((a, b) => ((h.order.indexOf(a) - di - 1 + n * 2) % n) - ((h.order.indexOf(b) - di - 1 + n * 2) % n));
    const base = Math.floor(pot.amount / w.length);
    let rem = pot.amount - base * w.length;
    w.forEach((id) => {
      const share = base + (rem > 0 ? 1 : 0);
      if (rem > 0) rem--;
      player(room, id).stack += share;
      won[id] = (won[id] || 0) + share;
    });
    const label = h.pots.length === 1 ? '' : i === 0 ? ' (main pot)' : ` (side pot ${i})`;
    if (pot.eligible.length === 1 && h.pots.length > 1) addLog(room, 'win', `↩ ${nameOf(room, w[0])} gets ${pot.amount} back${label}`);
    else addLog(room, 'win', `🏆 ${w.map((id) => nameOf(room, id)).join(' & ')} ${w.length > 1 ? 'split' : 'wins'} ${pot.amount}${label}`);
  });
  h.result = Object.entries(won).map(([pid, amount]) => ({ pid, amount }));
  h.street = 'done';
  room.phase = 'between';
  return { ok: true };
}

// ---------- config / admin ----------
function setConfig(room, c) {
  const num = (v) => Math.floor(Number(v));
  const startingStack = num(c.startingStack);
  const smallBlind = num(c.smallBlind);
  const bigBlind = num(c.bigBlind);
  if (![startingStack, smallBlind, bigBlind].every((x) => Number.isFinite(x) && x >= 1 && x <= 10000000)) return { error: 'Values must be whole numbers ≥ 1' };
  if (bigBlind < smallBlind) return { error: 'Big blind must be ≥ small blind' };
  room.config = { startingStack, smallBlind, bigBlind };
  addLog(room, 'sys', `Config: stack ${startingStack}, blinds ${smallBlind}/${bigBlind} (applies next hand)`);
  return { ok: true };
}

const idle = (room) => room.phase !== 'playing' && room.phase !== 'showdown';

function setStack(room, pid, stack) {
  if (!idle(room)) return { error: 'Wait until the hand is finished' };
  const p = player(room, pid);
  const v = Math.floor(Number(stack));
  if (!p || !Number.isFinite(v) || v < 0 || v > 100000000) return { error: 'Invalid stack' };
  p.stack = v;
  room.snapshots = [];
  addLog(room, 'sys', `${p.name}'s stack set to ${v}`);
  return { ok: true };
}

function kick(room, pid) {
  if (!idle(room)) return { error: 'Wait until the hand is finished' };
  const i = room.players.findIndex((p) => p.id === pid);
  if (i < 0) return { error: 'No such player' };
  const [p] = room.players.splice(i, 1);
  if (room.dealerIdx >= i) room.dealerIdx -= 1;
  room.snapshots = [];
  addLog(room, 'sys', `${p.name} was removed`);
  return { ok: true, removed: p };
}

function move(room, pid, dir) {
  if (!idle(room)) return { error: 'Wait until the hand is finished' };
  const i = room.players.findIndex((p) => p.id === pid);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= room.players.length) return { error: 'Cannot move' };
  [room.players[i], room.players[j]] = [room.players[j], room.players[i]];
  return { ok: true };
}

function newGame(room) {
  if (!idle(room)) return { error: 'Wait until the hand is finished' };
  room.players.forEach((p) => { p.stack = room.config.startingStack; p.sittingOut = false; });
  room.snapshots = [];
  room.hand = null;
  room.phase = 'lobby';
  room.handNo = 0;
  room.dealerPid = null;
  room.dealerIdx = -1;
  addLog(room, 'sys', 'New game — all stacks reset');
  return { ok: true };
}

function publicView(room) {
  const h = room.hand;
  return {
    code: room.code,
    config: room.config,
    hostId: room.hostId,
    phase: room.phase,
    handNo: room.handNo,
    players: room.players.map((p) => ({ id: p.id, name: p.name, stack: p.stack, sittingOut: p.sittingOut })),
    hand: h && {
      street: h.street, order: h.order, dealerPid: h.dealerPid, sbPid: h.sbPid, bbPid: h.bbPid,
      bets: h.bets, committed: h.committed, folded: h.folded, allIn: h.allIn,
      currentBet: h.currentBet, lastRaise: h.lastRaise, toAct: h.toAct, pots: h.pots, result: h.result,
    },
    log: room.log.slice(-250),
    canUndo: room.snapshots.length > 0,
  };
}

module.exports = {
  newRoom, addPlayer, startHand, act, settle, undo, setConfig, setStack, kick, move, newGame,
  publicView, computePots, totalPot, player, addLog, MAX_PLAYERS,
};
