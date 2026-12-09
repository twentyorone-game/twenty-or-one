-- One row per player per day. Only the `game` edge function (service role) touches this table.
create table public.plays (
  id            bigint generated always as identity primary key,
  day           integer     not null check (day > 0),
  player_hash   text        not null check (length(player_hash) = 64),
  ip_hash       text        not null check (length(ip_hash) = 64),
  started_at    timestamptz not null default now(),
  submitted_at  timestamptz,
  side          text        check (side in ('HI', 'LO')),
  expr          text        check (length(expr) <= 64),
  result        double precision,
  dist          double precision check (dist >= 0),
  timed_out     boolean     not null default false,
  unique (day, player_hash)
);

create index plays_day_ip on public.plays (day, ip_hash);
create index plays_day_finished on public.plays (day, id) where submitted_at is not null and not timed_out;

-- Lock the table down. RLS on with no policies means the public anon key can't read or write it;
-- the service role used by the edge function bypasses RLS.
alter table public.plays enable row level security;
revoke all on table public.plays from anon, authenticated;
-- The edge function's service role needs explicit grants when new tables aren't exposed automatically.
grant select, insert, update on table public.plays to service_role;
