// Supabase Edge Function: the only way the game reads or writes the database.
// Deploy with:  supabase functions deploy game --no-verify-jwt
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { createHandler, networkKey, type PlayRow, type Store } from "../_shared/handler.ts";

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
