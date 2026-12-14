// Single-file build of supabase/functions/game (from _shared/game.ts, _shared/handler.ts, game/index.ts).

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

// Pure game logic shared by the server. No I/O here, so it can be unit-tested anywhere.

export type Card = { r: number; s: number };
export type Hand = { nums: Card[]; ops: string[]; special: "J" | "Q" | null };
// A number token can carry opening (lp) and closing (rp) parentheses in normal mode.
export type Token = { k: "n" | "o"; i: number; sq?: boolean; lp?: number; rp?: number };
export type Side = "HI" | "LO";

// Normal mode allows parentheses. Hard mode doesn't, so × and ÷ always go first.
// There's no time limit: the time taken is recorded and shown, but it never ends a hand.
export const MAX_PARENS = 3;
export const EPS = 1e-9;
export const TARGET: Record<Side, number> = { HI: 20, LO: 1 };

export const val = (r: number) => (r === 13 ? 0 : r);

export function rng(seed: number) {
  let s = (seed >>> 0) || 1;
  return () => {
    s |= 0;
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Same dealing rules as the handout: J/Q only become a symbol card on face-up draws 2-3,
// at most one per player, everything else is redrawn.
export function deal(seed: number): Hand {
  const R = rng(seed);
  const deck: Card[] = [];
  for (let r = 1; r <= 13; r++) for (let s = 0; s < 4; s++) deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(R() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  let special: Hand["special"] = null;
  const nums: Card[] = [];
  for (let k = 0; k < 4; k++) {
    while (true) {
      const c = deck.pop()!;
      if (c.r === 11 || c.r === 12) {
        if ((k === 1 || k === 2) && !special) special = c.r === 11 ? "J" : "Q";
        continue;
      }
      nums.push(c);
      break;
    }
  }
  return { nums, ops: special === "Q" ? ["+", "*", "/"] : ["+", "-", "/"], special };
}

// Evaluates an infix list of numbers, operators and "(" / ")" with standard precedence.
// Returns null on division by zero or a malformed list.
export function evalInfix(items: (number | string)[]): number | null {
  let p = 0, bad = false;
  const prim = (): number => {
    const t = items[p++];
    if (t === "(") {
      const v = sum();
      if (items[p++] !== ")") bad = true;
      return v;
    }
    if (typeof t === "number") return t;
    bad = true;
    return NaN;
  };
  const prod = (): number => {
    let v = prim();
    while (items[p] === "*" || items[p] === "/") {
      const o = items[p++], x = prim();
      if (o === "*") v *= x;
      else {
        if (Math.abs(x) < 1e-12) bad = true;
        v /= x;
      }
    }
    return v;
  };
  const sum = (): number => {
    let v = prod();
    while (items[p] === "+" || items[p] === "-") {
      const o = items[p++], x = prod();
      v = o === "+" ? v + x : v - x;
    }
    return v;
  };
  const v = sum();
  if (bad || p !== items.length || !Number.isFinite(v)) return null;
  return v;
}

// ns[i] op[i] ns[i+1] ..., with lp[i] "(" before and rp[i] ")" after number i.
export function evaluate(ns: number[], os: string[], lp: number[] = [], rp: number[] = []): number | null {
  const items: (number | string)[] = [];
  ns.forEach((n, i) => {
    for (let k = 0; k < (lp[i] ?? 0); k++) items.push("(");
    items.push(n);
    for (let k = 0; k < (rp[i] ?? 0); k++) items.push(")");
    if (i < os.length) items.push(os[i]);
  });
  return evalInfix(items);
}

const OPS: Record<string, string> = { "+": "+", "-": "−", "*": "×", "/": "÷" };

// Validates an untrusted token list against the hand. Returns the value and a display string,
// or an error code. Every number and every operator must be used exactly once, alternating.
// Parentheses are only accepted when hard is false; they must balance, and a single number
// can't be wrapped on its own.
export function scoreTokens(hand: Hand, tokens: unknown, hard = true):
  { ok: true; r: number; expr: string } | { ok: false; err: string } {
  if (!Array.isArray(tokens) || tokens.length !== 7) return { ok: false, err: "bad_length" };
  const usedN = new Set<number>(), usedO = new Set<number>();
  let sqCount = 0, depth = 0, opened = 0;
  const ns: number[] = [], os: string[] = [], parts: string[] = [], lps: number[] = [], rps: number[] = [];
  for (let j = 0; j < 7; j++) {
    const t = tokens[j] as Token;
    if (!t || typeof t !== "object") return { ok: false, err: "bad_token" };
    const wantN = j % 2 === 0;
    if (t.k !== (wantN ? "n" : "o")) return { ok: false, err: "bad_order" };
    if (!Number.isInteger(t.i)) return { ok: false, err: "bad_index" };
    if (wantN) {
      if (t.i < 0 || t.i > 3 || usedN.has(t.i)) return { ok: false, err: "bad_number" };
      usedN.add(t.i);
      const sq = t.sq === true;
      if (t.sq !== undefined && typeof t.sq !== "boolean") return { ok: false, err: "bad_sqrt" };
      if (sq) {
        if (hand.special !== "J" || ++sqCount > 1) return { ok: false, err: "bad_sqrt" };
      }
      const lp = t.lp ?? 0, rp = t.rp ?? 0;
      if (!Number.isInteger(lp) || !Number.isInteger(rp) || lp < 0 || rp < 0 || lp > MAX_PARENS || rp > MAX_PARENS)
        return { ok: false, err: "bad_parens" };
      if ((lp || rp) && hard) return { ok: false, err: "bad_parens" };
      if (lp && rp) return { ok: false, err: "bad_parens" };
      opened += lp;
      depth += lp - rp;
      if (depth < 0 || opened > MAX_PARENS) return { ok: false, err: "bad_parens" };
      lps.push(lp);
      rps.push(rp);
      const v = val(hand.nums[t.i].r);
      ns.push(sq ? Math.sqrt(v) : v);
      parts.push("(".repeat(lp) + (sq ? "√" : "") + v + ")".repeat(rp));
    } else {
      if (t.i < 0 || t.i > 2 || usedO.has(t.i)) return { ok: false, err: "bad_operator" };
      usedO.add(t.i);
      os.push(hand.ops[t.i]);
      parts.push(OPS[hand.ops[t.i]]);
    }
  }
  if (depth !== 0) return { ok: false, err: "bad_parens" };
  const r = evaluate(ns, os, lps, rps);
  if (r === null || !Number.isFinite(r)) return { ok: false, err: "div_zero" };
  return { ok: true, r, expr: parts.join(" ") };
}

function perms<T>(a: T[]): T[][] {
  if (a.length < 2) return [a];
  const out: T[][] = [];
  a.forEach((x, i) => perms(a.slice(0, i).concat(a.slice(i + 1))).forEach((p) => out.push([x, ...p])));
  return out;
}

type Node = { v: number; s: string; p: number };
const PREC: Record<string, number> = { "+": 1, "-": 1, "*": 2, "/": 2 };
// Joins two sub-expressions, adding only the parentheses the result needs.
function join(a: Node, o: string, b: Node): Node | null {
  let v: number;
  if (o === "+") v = a.v + b.v;
  else if (o === "-") v = a.v - b.v;
  else if (o === "*") v = a.v * b.v;
  else {
    if (Math.abs(b.v) < 1e-12) return null;
    v = a.v / b.v;
  }
  const p = PREC[o];
  const l = a.p < p ? `(${a.s})` : a.s;
  const r = b.p < p || (b.p === p && (o === "-" || o === "/")) ? `(${b.s})` : b.s;
  return { v, s: `${l} ${OPS[o]} ${r}`, p };
}
// The five ways to group four numbers with three operators.
function groupings(n: Node[], o: string[]): (Node | null)[] {
  const J = (a: Node | null, op: string, b: Node | null) => (a && b ? join(a, op, b) : null);
  return [
    J(J(J(n[0], o[0], n[1]), o[1], n[2]), o[2], n[3]),
    J(J(n[0], o[0], J(n[1], o[1], n[2])), o[2], n[3]),
    J(J(n[0], o[0], n[1]), o[1], J(n[2], o[2], n[3])),
    J(n[0], o[0], J(J(n[1], o[1], n[2]), o[2], n[3])),
    J(n[0], o[0], J(n[1], o[1], J(n[2], o[2], n[3]))),
  ];
}

// Every equation the hand allows. With parens, every grouping is included too.
export function allEquations(h: Hand, parens = false) {
  const vs = h.nums.map((c) => val(c.r));
  const out: { r: number; str: string }[] = [];
  const sqOpts = h.special === "J" ? [-1, 0, 1, 2, 3] : [-1];
  for (const p of perms([0, 1, 2, 3]))
    for (const o of perms(h.ops))
      for (const si of sqOpts) {
        const nv = p.map((i) => vs[i]);
        if (!parens) {
          const r = evaluate(nv.map((v, i) => (i === si ? Math.sqrt(v) : v)), o);
          if (r === null) continue;
          out.push({ r, str: nv.map((v, i) => (i === si ? "√" : "") + v + (i < 3 ? " " + OPS[o[i]] + " " : "")).join("") });
          continue;
        }
        const leaves = nv.map((v, i) => ({ v: i === si ? Math.sqrt(v) : v, s: (i === si ? "√" : "") + v, p: 3 }));
        for (const g of groupings(leaves, o)) if (g && Number.isFinite(g.v)) out.push({ r: g.v, str: g.s });
      }
  return out;
}

export function bestPossible(h: Hand, parens = false) {
  const eqs = allEquations(h, parens);
  const best = (t: number) => eqs.reduce((a, e) => (Math.abs(e.r - t) < Math.abs(a.r - t) - EPS ? e : a));
  const hi = best(20), lo = best(1);
  return { HI: { str: hi.str, r: hi.r, d: Math.abs(hi.r - 20) }, LO: { str: lo.str, r: lo.r, d: Math.abs(lo.r - 1) } };
}

// Simulated players used only to pad the table early in the day.
export function bots(h: Hand, seed: number, n: number, parens = false): { side: Side; d: number }[] {
  const eqs = allEquations(h, parens);
  const R = rng(seed ^ 0x5bd1e995);
  const out: { side: Side; d: number }[] = [];
  for (let i = 0; i < n; i++) {
    const sk = R(), m = Math.floor(4 + sk * sk * 140);
    let hd = Infinity, ld = Infinity;
    for (let k = 0; k < m; k++) {
      const e = eqs[Math.floor(R() * eqs.length)];
      hd = Math.min(hd, Math.abs(e.r - 20));
      ld = Math.min(ld, Math.abs(e.r - 1));
    }
    let side: Side = hd < ld - EPS ? "HI" : "LO";
    if (R() < 0.12) side = side === "HI" ? "LO" : "HI";
    out.push({ side, d: side === "HI" ? hd : ld });
  }
  return out;
}

export const BUCKETS = [0, 0.25, 0.5, 1, 2, 5, Infinity];
export const bucketOf = (d: number) => BUCKETS.findIndex((b) => d <= b + EPS);

// Scores one player against everyone else on the table (excluding themselves).
// Score = (70% accuracy vs the best possible answer + 30% share of your side beaten) x crowd bonus.
// Accuracy is 1 at the best possible answer and falls off as 1 / (1 + 2 * extra distance).
export function score(d: number, par: number, pctBeat: number, mult: number) {
  const acc = 1 / (1 + 2 * Math.max(0, d - par));
  return Math.max(1, Math.round(100 * (0.7 * acc + 0.3 * pctBeat) * mult));
}

export function standing(me: { side: Side; d: number }, others: { side: Side; d: number }[], par = 0) {
  const same = others.filter((p) => p.side === me.side);
  let beat = 0, better = 0;
  for (const p of same) {
    if (p.d > me.d + EPS) beat++;
    else if (Math.abs(p.d - me.d) <= EPS) beat += 0.5;
    else better++;
  }
  const total = others.length + 1;
  const pctBeat = same.length ? beat / same.length : 1;
  const share = (same.length + 1) / total;
  const mult = Math.min(5, Math.max(0.4, 0.5 / share));
  return { pctBeat, rank: better + 1, sideN: same.length + 1, share, mult, pts: score(me.d, par, pctBeat, mult) };
}

export function sideSummary(players: { side: Side; d: number }[]) {
  const f = (s: Side) => {
    const ds = players.filter((p) => p.side === s && Number.isFinite(p.d)).map((p) => p.d).sort((a, b) => a - b);
    const counts = BUCKETS.map(() => 0);
    ds.forEach((d) => counts[bucketOf(d)]++);
    const m = ds.length >> 1;
    return { n: players.filter((p) => p.side === s).length, exact: ds.filter((d) => d < EPS).length,
      med: ds.length ? (ds.length % 2 ? ds[m] : (ds[m - 1] + ds[m]) / 2) : null, counts };
  };
  return { HI: f("HI"), LO: f("LO") };
}

// Day number in a fixed time zone so everyone flips to the new hand at the same moment.
export function dayNumber(now: Date, tz = "America/New_York"): number {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const [y, m, d] = parts.split("-").map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(2026, 11, 1)) / 864e5) + 1;
}

// Request handling for the daily game. Storage is passed in, so this file has no Supabase or
// Deno dependencies and can be tested with an in-memory store.

export type PlayRow = {
  id: number;
  day: number;
  player_hash: string;
  ip_hash: string;
  started_at: string;
  submitted_at: string | null;
  side: Side | null;
  expr: string | null;
  result: number | null;
  dist: number | null;
  timed_out: boolean;
  hard?: boolean;       // hard mode = no parentheses. Missing means hard (rows from before modes existed).
};

export interface Store {
  getPlay(day: number, playerHash: string): Promise<PlayRow | null>;
  // Inserts a new start. If (day, player_hash) already exists, returns the existing row.
  insertStart(row: { day: number; player_hash: string; ip_hash: string; started_at: string; hard: boolean }): Promise<PlayRow>;
  countStartsByIp(day: number, ipHash: string): Promise<number>;
  // Must only update a row whose submitted_at is still null; returns false otherwise.
  finishPlay(id: number, fields: Partial<PlayRow>): Promise<boolean>;
  // All finished, non-timed-out plays for the day.
  listTable(day: number): Promise<{ player_hash: string; side: Side; dist: number; hard?: boolean }[]>;
}

export type Config = {
  gameSecret: string;   // keeps future hands secret
  pepper: string;       // salts stored player and IP hashes
  maxStartsPerIp: number;
  padTo: number;        // pad the table with simulated players up to this many
};

type Ctx = { ip: string; now: Date };
type Out = { status: number; body: Record<string, unknown> };

const enc = new TextEncoder();
async function hmac(key: string, msg: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const u32 = (b: Uint8Array) => ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;

const PLAYER_RE = /^[0-9a-f]{64}$/;
const err = (status: number, code: string): Out => ({ status, body: { error: code } });
const isHard = (row: { hard?: boolean | null }) => row.hard !== false;

// The caller's network, for the per-network cap. The first X-Forwarded-For entry is whatever the
// client sent, so it can't be trusted: use the address the platform's proxy saw (cf-connecting-ip,
// else the last X-Forwarded-For entry, which the proxy appends). IPv6 users usually get a whole /64,
// so they're grouped by /64; otherwise one person could rotate through billions of addresses.
export function networkKey(headers: { get(name: string): string | null }): string {
  const xff = (headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const ip = (headers.get("cf-connecting-ip") ?? "").trim() || xff[xff.length - 1] || "unknown";
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const groups = tail === undefined ? h : h.concat(Array(Math.max(0, 8 - h.length - tail.split(":").length)).fill("0"));
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export function createHandler(store: Store, cfg: Config) {
  const handFor = async (day: number): Promise<Hand> => deal(u32(await hmac(cfg.gameSecret, `hand:${day}`)));
  const botSeed = async (day: number) => u32(await hmac(cfg.gameSecret, `bots:${day}`));

  async function resultFor(row: PlayRow, hand: Hand) {
    // Normal and hard players are scored on separate tables, since parentheses allow better answers.
    const hard = isHard(row);
    const real = (await store.listTable(row.day)).filter((p) => isHard(p) === hard);
    const others = real.filter((p) => p.player_hash !== row.player_hash).map((p) => ({ side: p.side, d: p.dist }));
    const pad = Math.max(0, cfg.padTo - (others.length + 1));
    const table = others.concat(pad ? bots(hand, (await botSeed(row.day)) ^ (hard ? 0 : 0x9e3779b9), pad, !hard) : []);
    const secs = row.submitted_at
      ? Math.round((Date.parse(row.submitted_at) - Date.parse(row.started_at)) / 1000) : null;
    const base = {
      day: row.day, hard, side: row.side, expr: row.expr, r: row.result, d: row.dist, secs,
      par: bestPossible(hand, !hard), simulated: pad,
      // Counted from `others` plus this player, since the table may be a few seconds old.
      players: others.length + (row.submitted_at && !row.timed_out && row.dist !== null ? 1 : 0),
    };
    const everyone = row.timed_out || row.dist === null ? table : table.concat([{ side: row.side!, d: row.dist }]);
    const summary = sideSummary(everyone);
    if (row.timed_out || row.dist === null || !row.side) {
      return { ...base, ok: false, timeout: true, pts: 0, table: summary };
    }
    const s = standing({ side: row.side, d: row.dist }, table, base.par[row.side].d);
    return { ...base, ok: true, timeout: false, ...s, hitPar: row.dist <= base.par[row.side].d + 1e-9, table: summary };
  }

  return async function handle(body: unknown, ctx: Ctx): Promise<Out> {
    if (!body || typeof body !== "object") return err(400, "bad_request");
    const { action, player, tokens, side, mode } = body as Record<string, unknown>;
    if (typeof player !== "string" || !PLAYER_RE.test(player)) return err(400, "bad_player");

    const day = dayNumber(ctx.now);
    const playerHash = hex(await hmac(cfg.pepper, `player:${player}`));
    const hand = await handFor(day);
    const publicHand = { nums: hand.nums, ops: hand.ops, special: hand.special };
    const started = (r: PlayRow) => ({ status: 200, body: { day, state: "started", hand: publicHand, hard: isHard(r),
      startedAt: r.started_at, serverNow: ctx.now.toISOString() } });

    if (action === "status") {
      // Tells the client whether today's hand was already played, without revealing it.
      const row = await store.getPlay(day, playerHash);
      if (!row) return { status: 200, body: { day, state: "new" } };
      const r = row;
      if (r.submitted_at) return { status: 200, body: { day, state: "done", result: await resultFor(r, hand), hand: publicHand } };
      return started(r);
    }

    if (action === "start") {
      let row = await store.getPlay(day, playerHash);
      if (!row) {
        // Old clients send no mode; they only know the no-parentheses rules, so they play hard.
        if (mode !== undefined && mode !== "normal" && mode !== "hard") return err(400, "bad_mode");
        const hard = mode !== "normal";
        const ipHash = hex(await hmac(cfg.pepper, `ip:${day}:${ctx.ip}`));
        if ((await store.countStartsByIp(day, ipHash)) >= cfg.maxStartsPerIp) return err(429, "too_many_players_on_network");
        row = await store.insertStart({ day, player_hash: playerHash, ip_hash: ipHash, started_at: ctx.now.toISOString(), hard });
      }
      if (row.submitted_at) return { status: 200, body: { day, state: "done", result: await resultFor(row, hand), hand: publicHand } };
      // The clock and the mode are the server's: restarting or reloading does not reset them.
      return started(row);
    }

    if (action === "submit") {
      let row = await store.getPlay(day, playerHash);
      if (!row) return err(409, "not_started");
      if (row.submitted_at) return { status: 200, body: { day, state: "done", result: await resultFor(row, hand) } };
      if (side !== "HI" && side !== "LO") return err(400, "bad_side");
      const scored = scoreTokens(hand, tokens, isHard(row));
      if (!scored.ok) return err(400, scored.err);
      const fields = {
        submitted_at: ctx.now.toISOString(), side: side as Side, expr: scored.expr, result: scored.r,
        dist: Math.abs(scored.r - TARGET[side as Side]), timed_out: false,
      };
      if (!(await store.finishPlay(row.id, fields))) {
        // Lost a race with another submit from the same player: report whatever was stored first.
        row = (await store.getPlay(day, playerHash))!;
      } else row = { ...row, ...fields };
      return { status: 200, body: { day, state: "done", result: await resultFor(row, hand) } };
    }

    return err(400, "bad_action");
  };
}

// Supabase Edge Function: the only way the game reads or writes the database.
// Deploy with:  supabase functions deploy game --no-verify-jwt

const env = (k: string) => {
  const v = Deno.env.get(k);
  if (!v) throw new Error(`Missing env ${k}`);
  return v;
};

// Newer Supabase projects expose secret keys under different names; take whichever exists.
function serverKey(): string {
  const direct = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY");
  if (direct) return direct;
  const many = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (many) {
    try {
      const parsed = JSON.parse(many);
      const first = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
      if (typeof first === "string") return first;
    } catch { /* fall through */ }
  }
  throw new Error("Missing server key");
}
const SERVER_KEY = serverKey();

const db = createClient(env("SUPABASE_URL"), SERVER_KEY, {
  auth: { persistSession: false },
});

type TableRow = { player_hash: string; side: "HI" | "LO"; dist: number; hard: boolean };
const TABLE_TTL_MS = 15_000;
const tableCache = new Map<number, { at: number; rows: TableRow[] }>();

const store: Store = {
  async getPlay(day, player_hash) {
    const { data, error } = await db.from("plays").select("*").eq("day", day).eq("player_hash", player_hash).maybeSingle();
    if (error) throw error;
    return data as PlayRow | null;
  },
  async insertStart(row) {
    const { error } = await db.from("plays").upsert(row, { onConflict: "day,player_hash", ignoreDuplicates: true });
    if (error) throw error;
    return (await store.getPlay(row.day, row.player_hash))!;
  },
  async countStartsByIp(day, ip_hash) {
    const { count, error } = await db.from("plays").select("id", { count: "exact", head: true }).eq("day", day).eq("ip_hash", ip_hash);
    if (error) throw error;
    return count ?? 0;
  },
  async finishPlay(id, fields) {
    const { data, error } = await db.from("plays").update(fields).eq("id", id).is("submitted_at", null).select("id");
    if (error) throw error;
    return (data?.length ?? 0) > 0;
  },
  async listTable(day) {
    // Every result reads the whole day's table, so reuse it for a few seconds. Under load this
    // turns one full read per request into one per few seconds per function instance, which keeps
    // database egress on the free plan from growing with players².
    const hit = tableCache.get(day);
    if (hit && Date.now() - hit.at < TABLE_TTL_MS) return hit.rows;
    const out: TableRow[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from("plays").select("player_hash,side,dist,hard")
        .eq("day", day).eq("timed_out", false).not("submitted_at", "is", null)
        .order("id").range(from, from + 999);
      if (error) throw error;
      out.push(...(data as typeof out));
      if (!data || data.length < 1000) break;
    }
    tableCache.clear();
    tableCache.set(day, { at: Date.now(), rows: out });
    return out;
  },
};

// GAME_SECRET and HASH_PEPPER are optional. If they aren't set, they're derived from the
// service role key, which only the server has, so no secret needs to be set by hand.
async function derive(label: string): Promise<string> {
  const set = Deno.env.get(label);
  if (set) return set;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SERVER_KEY),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`twenty-or-one:${label}`)));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const handle = createHandler(store, {
  gameSecret: await derive("GAME_SECRET"),
  pepper: await derive("HASH_PEPPER"),
  maxStartsPerIp: Number(Deno.env.get("MAX_STARTS_PER_IP") ?? "30"),
  padTo: Number(Deno.env.get("PAD_TABLE_TO") ?? "50"),
});

const allowed = (Deno.env.get("ALLOWED_ORIGINS") ??
  "https://twentyorone-game.github.io").split(",").map((s) => s.trim()).filter(Boolean);

function cors(origin: string | null): Record<string, string> {
  const ok = origin && allowed.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin! : allowed[0] ?? "null",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const headers = { ...cors(origin), "Content-Type": "application/json", "Cache-Control": "no-store" };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (allowed.length && (!origin || !allowed.includes(origin))) return json(403, { error: "origin_not_allowed" });

  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > 4096) return json(413, { error: "too_large" });
  let body: unknown;
  try {
    const text = await req.text();
    if (text.length > 4096) return json(413, { error: "too_large" });
    body = JSON.parse(text);
  } catch {
    return json(400, { error: "bad_json" });
  }

  const ip = networkKey(req.headers);
  try {
    const out = await handle(body, { ip, now: new Date() });
    return json(out.status, out.body);
  } catch (e) {
    console.error(e);
    return json(500, { error: "server_error" });
  }
});
