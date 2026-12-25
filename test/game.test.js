'use strict';
const assert = require('assert');
const G = require('../game');

function mk(n, stacks) {
  const room = G.newRoom('TEST');
  const ps = [];
  for (let i = 0; i < n; i++) {
    const { player } = G.addPlayer(room, 'P' + i);
    if (stacks) player.stack = stacks[i];
    ps.push(player.id);
  }
  return { room, ps };
}
const ok = (r) => assert.ok(r.ok, r.error);
const sum = (room) => room.players.reduce((s, p) => s + p.stack, 0) + (room.hand && (room.phase === 'playing' || room.phase === 'showdown') ? G.totalPot(room.hand) : 0);

// 1. 3 players: blinds, call, raise, fold, flop, check-down, settle
{
  const { room, ps } = mk(3);
  ok(G.startHand(room));
  const h = room.hand;
  assert.strictEqual(h.dealerPid, ps[0]);
  assert.strictEqual(h.sbPid, ps[1]);
  assert.strictEqual(h.bbPid, ps[2]);
  assert.strictEqual(h.toAct, ps[0]); // UTG = dealer in 3-handed
  assert.strictEqual(h.currentBet, 10);
  ok(G.act(room, ps[0], 'raise', 30));
  assert.strictEqual(h.toAct, ps[1]);
  assert.ok(G.act(room, ps[1], 'raise', 32).error, 'min raise is +5 (to 35)');
  ok(G.act(room, ps[1], 'call'));
  ok(G.act(room, ps[2], 'call'));
  assert.strictEqual(h.street, 'flop');
  assert.strictEqual(G.totalPot(h), 90);
  assert.strictEqual(h.toAct, ps[1]); // first left of dealer
  ok(G.act(room, ps[1], 'check'));
  ok(G.act(room, ps[2], 'raise', 50));
  ok(G.act(room, ps[0], 'fold'));
  ok(G.act(room, ps[1], 'call'));
  assert.strictEqual(h.street, 'turn');
  ok(G.act(room, ps[1], 'check'));
  ok(G.act(room, ps[2], 'check'));
  assert.strictEqual(h.street, 'river');
  ok(G.act(room, ps[1], 'check'));
  ok(G.act(room, ps[2], 'check'));
  assert.strictEqual(room.phase, 'showdown');
  assert.strictEqual(h.pots.length, 1);
  assert.strictEqual(h.pots[0].amount, 190);
  assert.ok(G.settle(room, {}).error);
  ok(G.settle(room, { 0: [ps[1], ps[2]] }));
  assert.strictEqual(sum(room), 3000);
  assert.strictEqual(room.phase, 'between');
  // undo settle
  ok(G.undo(room));
  assert.strictEqual(room.phase, 'showdown');
  // next hand rotates dealer
  ok(G.settle(room, { 0: [ps[2]] }));
  ok(G.startHand(room));
  assert.strictEqual(room.hand.dealerPid, ps[1]);
}

// 2. everyone folds to BB
{
  const { room, ps } = mk(3);
  G.startHand(room);
  ok(G.act(room, ps[0], 'fold'));
  ok(G.act(room, ps[1], 'fold'));
  assert.strictEqual(room.phase, 'between');
  assert.strictEqual(room.players[2].stack, 1005);
  assert.strictEqual(sum(room), 3000);
}

// 3. heads-up: dealer is SB and acts first preflop, BB option
{
  const { room, ps } = mk(2);
  G.startHand(room);
  const h = room.hand;
  assert.strictEqual(h.sbPid, h.dealerPid);
  assert.strictEqual(h.toAct, h.dealerPid);
  ok(G.act(room, h.dealerPid, 'call'));
  assert.strictEqual(h.street, 'preflop', 'BB still has the option');
  ok(G.act(room, h.bbPid, 'check'));
  assert.strictEqual(h.street, 'flop');
  assert.strictEqual(h.toAct, h.bbPid, 'postflop BB acts first heads-up');
}

// 4. side pots: short stack all-in, others continue
{
  const { room, ps } = mk(3, [100, 1000, 1000]);
  G.startHand(room);
  const h = room.hand;
  ok(G.act(room, ps[0], 'raise', 100)); // all-in
  ok(G.act(room, ps[1], 'call'));
  ok(G.act(room, ps[2], 'raise', 300));
  ok(G.act(room, ps[1], 'call'));
  // P0 all-in; P1,P2 flop betting
  assert.strictEqual(room.hand.street, 'flop');
  ok(G.act(room, ps[1], 'raise', 200));
  ok(G.act(room, ps[2], 'call'));
  assert.strictEqual(room.hand.street, 'turn');
  for (let i = 0; i < 4; i++) ok(G.act(room, room.hand.toAct, 'check'));
  assert.strictEqual(room.phase, 'showdown');
  assert.deepStrictEqual(room.hand.pots.map((p) => p.amount), [300, 800]);
  assert.deepStrictEqual(room.hand.pots[1].eligible, [ps[1], ps[2]]);
  ok(G.settle(room, { 0: [ps[0]], 1: [ps[2]] }));
  assert.strictEqual(room.players[0].stack, 300);
  assert.strictEqual(room.players[2].stack, 500 + 800);
  assert.strictEqual(sum(room), 2100);
}

// 5. all-in preflop: runs out to showdown; uncalled excess becomes its own pot
{
  const { room, ps } = mk(3, [500, 200, 1000]);
  G.startHand(room);
  ok(G.act(room, ps[0], 'raise', 500));
  ok(G.act(room, ps[1], 'call'));
  ok(G.act(room, ps[2], 'call'));
  assert.strictEqual(room.phase, 'showdown');
  assert.deepStrictEqual(room.hand.pots.map((p) => p.amount), [600, 600]);
  ok(G.settle(room, { 0: [ps[1]], 1: [ps[0]] }));
  assert.strictEqual(sum(room), 1700);
}

// 6. undo a mid-hand action
{
  const { room, ps } = mk(3);
  G.startHand(room);
  G.act(room, ps[0], 'raise', 40);
  ok(G.undo(room));
  assert.strictEqual(room.hand.toAct, ps[0]);
  assert.strictEqual(room.players[0].stack, 1000);
  assert.strictEqual(room.hand.currentBet, 10);
}

console.log('all game tests passed');
