// Run with: node --experimental-strip-types --test supabase/tests/handler.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHandler, type PlayRow, type Store } from "../functions/_shared/handler.ts";
import { allEquations, deal, scoreTokens, type Hand } from "../functions/_shared/game.ts";

function memoryStore(): Store & { rows: PlayRow[] } {
  const rows: PlayRow[] = [];
  let id = 0;
  return {
    rows,
    async getPlay(day, ph) { return rows.find((r) => r.day === day && r.player_hash === ph) ?? null; },
    async insertStart(r) {
      const ex = rows.find((x) => x.day === r.day && x.player_hash === r.player_hash);
      if (ex) return ex;
      const row: PlayRow = { id: ++id, ...r, submitted_at: null, side: null, expr: null, result: null, dist: null, timed_out: false };
      rows.push(row);
      return row;
    },
    async countStartsByIp(day, ip) { return rows.filter((r) => r.day === day && r.ip_hash === ip).length; },
    async finishPlay(id, f) {
      const r = rows.find((x) => x.id === id);
      if (!r || r.submitted_at) return false;
      Object.assign(r, f);
      return true;
    },
    async listTable(day) {
      return rows.filter((r) => r.day === day && r.submitted_at && !r.timed_out)
        .map((r) => ({ player_hash: r.player_hash, side: r.side!, dist: r.dist! }));
    },
  };
}

const cfg = { gameSecret: "test-secret", pepper: "test-pepper", maxStartsPerIp: 3, padTo: 50 };
const player = (n: number) => n.toString(16).padStart(64, "0");
const T0 = new Date("2026-12-09T15:00:00Z");
const at = (s: number) => new Date(T0.getTime() + s * 1000);

// Finds a valid token list for a hand (first equation that doesn't divide by zero).
function validTokens(hand: Hand) {
  const perms = (a: number[]): number[][] => a.length < 2 ? [a] : a.flatMap((x, i) => perms(a.filter((_, j) => j !== i)).map((p) => [x, ...p]));
  for (const p of perms([0, 1, 2, 3])) for (const o of perms([0, 1, 2])) {
    const t = [{ k: "n", i: p[0] }, { k: "o", i: o[0] }, { k: "n", i: p[1] }, { k: "o", i: o[1] }, { k: "n", i: p[2] }, { k: "o", i: o[2] }, { k: "n", i: p[3] }];
    if (scoreTokens(hand, t).ok) return t;
  }
  throw new Error("no valid equation");
}

test("hand is hidden until start, then the same for everyone", async () => {
  const h = createHandler(memoryStore(), cfg);
  const s = await h({ action: "status", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  assert.equal(s.body.state, "new");
  assert.equal(s.body.hand, undefined);
  const a = await h({ action: "start", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  const b = await h({ action: "start", player: player(2) }, { ip: "2.2.2.2", now: T0 });
  assert.deepEqual(a.body.hand, b.body.hand);
});

test("submit scores server-side and can't be repeated", async () => {
  const store = memoryStore();
  const h = createHandler(store, cfg);
  const st = await h({ action: "start", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  const hand = st.body.hand as Hand;
  const tokens = validTokens(hand);
  const r1 = await h({ action: "submit", player: player(1), tokens, side: "LO" }, { ip: "1.1.1.1", now: at(30) });
  assert.equal(r1.status, 200);
  const res = r1.body.result as Record<string, unknown>;
  assert.equal(res.ok, true);
  assert.equal(res.secs, 30);
  assert.equal(res.simulated, 49);
  // a second submit with a different equation doesn't change the stored answer
  const r2 = await h({ action: "submit", player: player(1), tokens, side: "HI" }, { ip: "1.1.1.1", now: at(31) });
  assert.equal((r2.body.result as Record<string, unknown>).side, "LO");
  assert.equal(store.rows.length, 1);
});

test("restarting doesn't reset the clock, and late answers time out", async () => {
  const h = createHandler(memoryStore(), cfg);
  const a = await h({ action: "start", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  const b = await h({ action: "start", player: player(1) }, { ip: "1.1.1.1", now: at(60) });
  assert.equal(a.body.startedAt, b.body.startedAt);
  const tokens = validTokens(a.body.hand as Hand);
  const late = await h({ action: "submit", player: player(1), tokens, side: "HI" }, { ip: "1.1.1.1", now: at(120) });
  const res = late.body.result as Record<string, unknown>;
  assert.equal(res.ok, false);
  assert.equal(res.timeout, true);
  assert.equal(res.pts, 0);
});

test("rejects forged equations", async () => {
  const h = createHandler(memoryStore(), cfg);
  const st = await h({ action: "start", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  const hand = st.body.hand as Hand;
  const good = validTokens(hand);
  const cases: [string, unknown][] = [
    ["reused number", [good[0], good[1], good[0], good[3], good[4], good[5], good[6]]],
    ["reused operator", [good[0], good[1], good[2], good[1], good[4], good[5], good[6]]],
    ["too short", good.slice(0, 5)],
    ["number out of range", [{ k: "n", i: 7 }, ...good.slice(1)]],
    ["operator in number slot", [good[1], good[0], ...good.slice(2)]],
    ["fake sqrt", hand.special === "J" ? null : [{ ...good[0], sq: true }, ...good.slice(1)]],
    ["not an array", "3+1-0/5"],
  ];
  for (const [name, tokens] of cases) {
    if (tokens === null) continue;
    const r = await h({ action: "submit", player: player(1), tokens, side: "HI" }, { ip: "1.1.1.1", now: at(10) });
    assert.equal(r.status, 400, name);
  }
  const bad = await h({ action: "submit", player: player(1), tokens: good, side: "MID" }, { ip: "1.1.1.1", now: at(10) });
  assert.equal(bad.status, 400);
});

test("bad player tokens and unknown actions are refused", async () => {
  const h = createHandler(memoryStore(), cfg);
  for (const p of ["abc", player(1).toUpperCase() + "0", 123, null]) {
    const r = await h({ action: "start", player: p }, { ip: "1.1.1.1", now: T0 });
    assert.equal(r.status, 400);
  }
  const r = await h({ action: "delete_everything", player: player(1) }, { ip: "1.1.1.1", now: T0 });
  assert.equal(r.status, 400);
});

test("limits how many new players one network can create per day", async () => {
  const h = createHandler(memoryStore(), cfg);
  for (let i = 1; i <= 3; i++) assert.equal((await h({ action: "start", player: player(i) }, { ip: "9.9.9.9", now: T0 })).status, 200);
  assert.equal((await h({ action: "start", player: player(4) }, { ip: "9.9.9.9", now: T0 })).status, 429);
  // an existing player can still come back
  assert.equal((await h({ action: "start", player: player(1) }, { ip: "9.9.9.9", now: T0 })).status, 200);
});

test("real players replace simulated ones as the table fills", async () => {
  const h = createHandler(memoryStore(), { ...cfg, maxStartsPerIp: 1000 });
  let last: Record<string, unknown> = {};
  for (let i = 1; i <= 60; i++) {
    const st = await h({ action: "start", player: player(i) }, { ip: `10.0.0.${i}`, now: T0 });
    const tokens = validTokens(st.body.hand as Hand);
    last = (await h({ action: "submit", player: player(i), tokens, side: i % 3 ? "LO" : "HI" }, { ip: `10.0.0.${i}`, now: at(20) })).body.result as Record<string, unknown>;
  }
  assert.equal(last.players, 60);
  assert.equal(last.simulated, 0);
  const t = last.table as { HI: { n: number }; LO: { n: number } };
  assert.equal(t.HI.n + t.LO.n, 60);
});

test("the same day always deals the same hand; equations are enumerated", () => {
  assert.deepEqual(deal(42), deal(42));
  assert.ok(allEquations(deal(42)).length > 0);
});
