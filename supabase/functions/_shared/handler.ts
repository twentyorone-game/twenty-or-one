// Request handling for the daily game. Storage is passed in, so this file has no Supabase or
// Deno dependencies and can be tested with an in-memory store.
import {
  bestPossible, bots, dayNumber, deal, type Hand, scoreTokens, type Side, sideSummary, standing,
  TARGET,
} from "./game.ts";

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
