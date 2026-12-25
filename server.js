'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer } = require('ws');
const G = require('./game');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC = path.join(__dirname, 'public');
// Room cleanup (all in memory, so nothing may grow forever). Override with env vars.
const MIN = 60 * 1000;
const EMPTY_ROOM_MS = (Number(process.env.EMPTY_ROOM_MINUTES) || 90) * MIN;      // nobody connected, no activity
const IDLE_ROOM_MS = (Number(process.env.IDLE_ROOM_HOURS) || 12) * 60 * MIN;     // people connected but nothing happened
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 300;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') { res.writeHead(200); return res.end('ok'); }
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ---------- rooms (memory only) ----------
const rooms = new Map(); // code -> { room, sockets: Map<pid, Set<ws>> }
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O to avoid confusion

function genCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 14);
const isConnected = (entry, pid) => !!(entry.sockets.get(pid) && entry.sockets.get(pid).size);
const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

function broadcast(entry) {
  const view = G.publicView(entry.room);
  view.connected = entry.room.players.filter((p) => isConnected(entry, p.id)).map((p) => p.id);
  entry.room.lastActive = Date.now();
  for (const [pid, set] of entry.sockets) {
    for (const ws of set) send(ws, { t: 'state', you: pid, s: view });
  }
}

function attach(ws, entry, pid) {
  ws.ctx = { entry, pid };
  if (!entry.sockets.has(pid)) entry.sockets.set(pid, new Set());
  entry.sockets.get(pid).add(ws);
}

function detach(ws) {
  const c = ws.ctx;
  if (!c) return;
  const set = c.entry.sockets.get(c.pid);
  if (set) { set.delete(ws); if (!set.size) c.entry.sockets.delete(c.pid); }
  ws.ctx = null;
  broadcast(c.entry);
}

function handle(ws, m) {
  const fail = (msg) => send(ws, { t: 'error', msg });
  if (!m || typeof m.t !== 'string') return;

  if (m.t === 'create') {
    if (rooms.size >= MAX_ROOMS) return fail('Server is full, try again later');
    const name = cleanName(m.name);
    if (!name) return fail('Enter a nickname');
    const code = genCode();
    const room = G.newRoom(code);
    const entry = { room, sockets: new Map() };
    rooms.set(code, entry);
    const { player } = G.addPlayer(room, name);
    attach(ws, entry, player.id);
    send(ws, { t: 'joined', code, pid: player.id, token: player.token });
    return broadcast(entry);
  }

  if (m.t === 'join' || m.t === 'rejoin') {
    const entry = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!entry) return send(ws, { t: 'error', msg: 'Room not found', fatal: m.t === 'rejoin' });
    const room = entry.room;
    let p;
    if (m.t === 'rejoin') {
      p = G.player(room, m.pid);
      if (!p || p.token !== m.token) return send(ws, { t: 'error', msg: 'Session expired', fatal: true });
    } else {
      const name = cleanName(m.name);
      if (!name) return fail('Enter a nickname');
      const existing = room.players.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        if (isConnected(entry, existing.id)) return fail('That nickname is taken in this room');
        p = existing; // reclaim a seat whose owner is offline
      } else {
        const r = G.addPlayer(room, name);
        if (r.error) return fail(r.error);
        p = r.player;
      }
    }
    detach(ws);
    attach(ws, entry, p.id);
    send(ws, { t: 'joined', code: room.code, pid: p.id, token: p.token });
    return broadcast(entry);
  }

  const c = ws.ctx;
  if (!c) return fail('Not in a room');
  const { entry, pid } = c;
  const room = entry.room;
  const isHost = room.hostId === pid;
  const hostOnly = () => { if (!isHost) { fail('Only the host can do that'); return false; } return true; };
  let r;

  switch (m.t) {
    case 'act': r = G.act(room, pid, String(m.a), m.amount); break;
    case 'foldFor': // host folds for whoever's turn it is (e.g. disconnected player)
      if (!hostOnly()) return;
      if (!room.hand || !room.hand.toAct) return fail('Nobody to act');
      r = G.act(room, room.hand.toAct, 'fold');
      break;
    case 'start': if (!hostOnly()) return; r = G.startHand(room); break;
    case 'settle': if (!hostOnly()) return; r = G.settle(room, m.assign || {}); break;
    case 'undo': if (!hostOnly()) return; r = G.undo(room); break;
    case 'config': if (!hostOnly()) return; r = G.setConfig(room, m.config || {}); break;
    case 'setStack': if (!hostOnly()) return; r = G.setStack(room, m.pid, m.stack); break;
    case 'move': if (!hostOnly()) return; r = G.move(room, m.pid, m.dir); break;
    case 'newGame': if (!hostOnly()) return; r = G.newGame(room); break;
    case 'kick':
      if (!hostOnly()) return;
      if (m.pid === pid) return fail("You can't remove yourself");
      r = G.kick(room, m.pid);
      if (r.ok) {
        const set = entry.sockets.get(m.pid);
        if (set) { for (const s of set) { send(s, { t: 'kicked' }); s.ctx = null; } entry.sockets.delete(m.pid); }
      }
      break;
    case 'sitout': {
      const target = m.pid || pid;
      if (target !== pid && !isHost) return fail('Only the host can do that');
      const p = G.player(room, target);
      if (!p) return fail('No such player');
      p.sittingOut = !!m.value;
      r = { ok: true };
      break;
    }
    case 'claimHost':
      if (isConnected(entry, room.hostId)) return fail('The host is still connected');
      room.hostId = pid;
      G.addLog(room, 'sys', `${G.player(room, pid).name} is now the host`);
      r = { ok: true };
      break;
    default: return;
  }
  if (r && r.error) return fail(r.error);
  broadcast(entry);
}

const wss = new WebSocketServer({ server, maxPayload: 8 * 1024 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    try { handle(ws, m); } catch (e) { console.error(e); send(ws, { t: 'error', msg: 'Server error' }); }
  });
  ws.on('close', () => detach(ws));
  ws.on('error', () => {});
});

function sweepRooms() {
  const now = Date.now();
  for (const [code, e] of rooms) {
    const age = now - e.room.lastActive;
    const empty = e.sockets.size === 0;
    if ((empty && age > EMPTY_ROOM_MS) || age > IDLE_ROOM_MS) {
      for (const set of e.sockets.values()) for (const ws of set) { send(ws, { t: 'error', msg: 'Room closed after being idle', fatal: true }); ws.ctx = null; }
      rooms.delete(code);
      console.log(`closed idle room ${code} (${rooms.size} left)`);
    }
  }
}

// keepalive (also stops proxies from closing idle sockets) + room cleanup
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
  sweepRooms();
}, 30000);

setInterval(() => console.log(`[${new Date().toISOString()}] rooms=${rooms.size} sockets=${wss.clients.size} heap=${Math.round(process.memoryUsage().heapUsed / 1048576)}MB`), 10 * MIN).unref();

server.listen(PORT, HOST, () => {
  console.log(`Poker chips running on http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  Object.values(nets).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).forEach((n) =>
    console.log(`  on your network (phones): http://${n.address}:${PORT}`));
});
