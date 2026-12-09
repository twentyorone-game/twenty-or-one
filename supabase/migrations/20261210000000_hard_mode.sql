-- Normal mode allows parentheses; hard mode doesn't. Each play records which one it was, and the
-- two are scored on separate tables. Plays from before this existed had no parentheses, so the
-- default is hard. Run this before deploying the matching edge function.
alter table public.plays add column if not exists hard boolean not null default true;
