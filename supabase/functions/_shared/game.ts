// Pure game logic shared by the server. No I/O here, so it can be unit-tested anywhere.

export type Card = { r: number; s: number };
export type Hand = { nums: Card[]; ops: string[]; special: "J" | "Q" | null };
export type Token = { k: "n" | "o"; i: number; sq?: boolean };
export type Side = "HI" | "LO";

export const TIME_LIMIT_S = 90;
export const GRACE_S = 5;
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

// Standard precedence, no parentheses. Returns null on division by zero.
export function evaluate(ns: number[], os: string[]): number | null {
  const terms = [ns[0]];
  const signs: string[] = [];
  for (let i = 0; i < os.length; i++) {
    const o = os[i], x = ns[i + 1];
    if (o === "*") terms[terms.length - 1] *= x;
    else if (o === "/") {
      if (x === 0) return null;
      terms[terms.length - 1] /= x;
    } else {
      signs.push(o);
      terms.push(x);
    }
  }
  let t = terms[0];
  signs.forEach((s, i) => (t = s === "+" ? t + terms[i + 1] : t - terms[i + 1]));
  return t;
}

const OPS: Record<string, string> = { "+": "+", "-": "−", "*": "×", "/": "÷" };

// Validates an untrusted token list against the hand. Returns the value and a display string,
// or an error code. Every number and every operator must be used exactly once, alternating.
export function scoreTokens(hand: Hand, tokens: unknown):
  { ok: true; r: number; expr: string } | { ok: false; err: string } {
  if (!Array.isArray(tokens) || tokens.length !== 7) return { ok: false, err: "bad_length" };
  const usedN = new Set<number>(), usedO = new Set<number>();
  let sqCount = 0;
  const ns: number[] = [], os: string[] = [], parts: string[] = [];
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
      const v = val(hand.nums[t.i].r);
      ns.push(sq ? Math.sqrt(v) : v);
      parts.push((sq ? "√" : "") + v);
    } else {
      if (t.i < 0 || t.i > 2 || usedO.has(t.i)) return { ok: false, err: "bad_operator" };
      usedO.add(t.i);
      os.push(hand.ops[t.i]);
      parts.push(OPS[hand.ops[t.i]]);
    }
  }
  const r = evaluate(ns, os);
  if (r === null || !Number.isFinite(r)) return { ok: false, err: "div_zero" };
  return { ok: true, r, expr: parts.join(" ") };
}

function perms<T>(a: T[]): T[][] {
  if (a.length < 2) return [a];
  const out: T[][] = [];
  a.forEach((x, i) => perms(a.slice(0, i).concat(a.slice(i + 1))).forEach((p) => out.push([x, ...p])));
  return out;
}

export function allEquations(h: Hand) {
  const vs = h.nums.map((c) => val(c.r));
  const out: { r: number; str: string }[] = [];
  const sqOpts = h.special === "J" ? [-1, 0, 1, 2, 3] : [-1];
  for (const p of perms([0, 1, 2, 3]))
    for (const o of perms(h.ops))
      for (const si of sqOpts) {
        const nv = p.map((i) => vs[i]);
        const r = evaluate(nv.map((v, i) => (i === si ? Math.sqrt(v) : v)), o);
        if (r === null) continue;
        out.push({ r, str: nv.map((v, i) => (i === si ? "√" : "") + v + (i < 3 ? " " + OPS[o[i]] + " " : "")).join("") });
      }
  return out;
}

export function bestPossible(h: Hand) {
  const eqs = allEquations(h);
  const best = (t: number) => eqs.reduce((a, e) => (Math.abs(e.r - t) < Math.abs(a.r - t) - EPS ? e : a));
  const hi = best(20), lo = best(1);
  return { HI: { str: hi.str, r: hi.r, d: Math.abs(hi.r - 20) }, LO: { str: lo.str, r: lo.r, d: Math.abs(lo.r - 1) } };
}

// Simulated players used only to pad the table early in the day.
export function bots(h: Hand, seed: number, n: number): { side: Side; d: number }[] {
  const eqs = allEquations(h);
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
