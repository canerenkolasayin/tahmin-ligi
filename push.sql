-- Tahmin Ligi: "Maç Öncesi Bildirimler" (pre-match reminders on players' phones).
-- Paste this whole file into Supabase > SQL Editor and click Run (after schema.sql and live-sync.sql).
-- Safe to run again.
--
-- How it works:
--   * A player turns notifications on in the app; the phone's push address is saved in push_subs
--     (push_subscribe, checked with the player's PIN). Turning them off deletes it (push_unsubscribe).
--   * Supabase Cron runs push_tick() every 5 minutes. When a match day (Süper Lig or Champions
--     League) locks within the next 2 hours, and a player with notifications on still has matches
--     on it without a prediction, push_tick() calls the Edge Function "push-reminders", which sends
--     the notification. Each player gets at most one reminder per match day.

create extension if not exists pg_net;
create extension if not exists pg_cron;

create table if not exists public.push_subs (
  endpoint    text primary key,                -- the phone's push address (from the browser)
  player_id   text not null references public.players(id) on delete cascade,
  p256dh      text not null,
  auth        text not null,
  created_at  timestamptz not null default now()
);

create table if not exists public.push_sent (
  player_id   text not null references public.players(id) on delete cascade,
  gkey        text not null,                   -- 'tsl:<week>' or 'ucl:<Istanbul date>'
  at          timestamptz not null default now(),
  primary key (player_id, gkey)
);

-- One-off messages (e.g. a test notification), sent on the next run and then deleted.
-- Queue one from the SQL Editor:  select public.push_send_test('can');
create table if not exists public.push_outbox (
  id          bigserial primary key,
  endpoint    text not null,
  p256dh      text not null,
  auth        text not null,
  title       text not null,
  body        text not null,
  url         text not null default '#predict',
  tag         text not null default 'test',
  created_at  timestamptz not null default now()
);
alter table public.push_outbox add column if not exists badge int;  -- number on the app icon

alter table public.push_subs enable row level security;
alter table public.push_sent enable row level security;
alter table public.push_outbox enable row level security;
revoke all on public.push_subs, public.push_sent, public.push_outbox from anon, authenticated;

-- ---------- called by the page ----------
-- Saves this phone's push address for the player (PIN checked). A phone belongs to one player:
-- if another player signs in on it and turns notifications on, the address moves to them.
create or replace function public.push_subscribe(p_player text, p_pin text, p_endpoint text, p_p256dh text, p_auth text)
returns json
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  -- (PostgreSQL regex repeat counts go up to 255 only, so the endpoint length is checked separately.)
  if coalesce(p_endpoint, '') !~ '^https://\S+$' or length(p_endpoint) not between 20 and 1000
     or coalesce(p_p256dh, '') !~ '^[A-Za-z0-9_=-]{40,200}$'
     or coalesce(p_auth, '') !~ '^[A-Za-z0-9_=-]{10,100}$' then
    return json_build_object('ok', false, 'error', 'bad_input');
  end if;
  if not _verify_pin(p_player, p_pin) then
    return json_build_object('ok', false, 'error', 'bad_pin');
  end if;
  insert into push_subs (endpoint, player_id, p256dh, auth, created_at)
  values (p_endpoint, p_player, p_p256dh, p_auth, now())
  on conflict (endpoint) do update
    set player_id = excluded.player_id, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
  -- At most 5 phones per player (the newest ones).
  delete from push_subs
   where player_id = p_player
     and endpoint not in (select endpoint from push_subs where player_id = p_player order by created_at desc limit 5);
  return json_build_object('ok', true);
end
$$;

-- Turns notifications off for one phone. The push address is a long random URL that only that
-- phone knows, so no PIN is needed (it also works after a PIN change).
create or replace function public.push_unsubscribe(p_endpoint text)
returns json
language sql
volatile
security definer
set search_path = public
as $$
  with d as (delete from push_subs where endpoint = p_endpoint returning 1)
  select json_build_object('ok', true, 'removed', (select count(*) from d));
$$;

-- ---------- internal ----------
-- Reminders due now: every lock group (one Istanbul match day of a Süper Lig week, or of the
-- Champions League) whose first
-- predicted kickoff is within the next 2 hours, for every player with notifications on who has not
-- had this reminder yet, with the number of that group's matches the player has not predicted.
create or replace function public._push_due()
returns table (player_id text, gkey text, comp text, week int, lock_at timestamptz, missing int)
language sql
stable
security definer
set search_path = public
as $$
  with g as (
    select m.id, m.comp, m.week, m.kickoff, m.state,
           case when m.comp = 'ucl' then 'ucl:' || ((m.kickoff at time zone 'Europe/Istanbul')::date)::text
                else 'tsl:' || m.week || ':' || ((m.kickoff at time zone 'Europe/Istanbul')::date)::text end as gkey
      from matches m
     where m.predictable and m.comp in ('tsl', 'ucl')
  ), locks as (
    select gkey, min(comp) as comp, min(week) as week, min(kickoff) as lock_at, bool_or(state <> 'pre') as started
      from g group by gkey
  )
  select p.id, l.gkey, l.comp, l.week, l.lock_at,
         (select count(*) from g
           where g.gkey = l.gkey
             and not exists (select 1 from picks k where k.player_id = p.id and k.match_id = g.id))::int
    from locks l
    cross join players p
   where l.lock_at > now() and l.lock_at <= now() + interval '2 hours' and not l.started
     and exists (select 1 from push_subs s where s.player_id = p.id)
     and not exists (select 1 from push_sent x where x.player_id = p.id and x.gkey = l.gkey);
$$;
revoke all on function public._push_due() from public, anon, authenticated;

-- How long until a lock, in words: "2 saat", "1,5 saat", "1 saat" or "25 dakika".
create or replace function public._push_in(p_at timestamptz)
returns text
language sql
stable
as $$
  select case when m >= 100 then '2 saat' when m >= 80 then '1,5 saat' when m >= 50 then '1 saat'
              else greatest(5, (round(m / 5) * 5)::int) || ' dakika' end
    from (select extract(epoch from p_at - now()) / 60 as m) x;
$$;

-- Called by the Edge Function: marks the due reminders as sent and returns one message per phone,
-- plus any one-off messages from push_outbox (which are removed as they are handed out).
-- Marking first means a reminder is never sent twice, even if two runs overlap.
create or replace function public.push_claim()
returns json
language sql
volatile
security definer
set search_path = public
as $$
  with due as (
    select * from _push_due() where missing > 0
  ), ins as (
    insert into push_sent (player_id, gkey)
    select player_id, gkey from due
    on conflict do nothing
    returning player_id, gkey
  ), outbox as (
    delete from push_outbox where true returning *  -- Supabase's API refuses a DELETE without WHERE
  ), msgs as (
    select json_build_object('endpoint', o.endpoint, 'p256dh', o.p256dh, 'auth', o.auth,
             'tag', o.tag, 'url', o.url, 'title', o.title, 'body', o.body, 'badge', o.badge) as m
      from outbox o
    union all
    -- "Tahmin zamanı / 14. haftanın bugünkü maçları 2 saat sonra kilitleniyor, 3 maçın eksik."
    -- url opens the right tab and week; badge is the number shown on the app icon.
    select json_build_object(
           'endpoint', s.endpoint, 'p256dh', s.p256dh, 'auth', s.auth,
           'tag', d.gkey,
           'url', case when d.comp = 'ucl' then '#ucl/' else '#predict/' end || d.week,
           'badge', d.missing,
           'title', 'Tahmin zamanı',
           'body', case when d.comp = 'ucl' then 'Bugünkü Şampiyonlar Ligi maçları ' else d.week || '. haftanın bugünkü maçları ' end
                   || _push_in(d.lock_at) || ' sonra kilitleniyor, ' || d.missing || ' maçın eksik.')
      from due d
      join ins i on i.player_id = d.player_id and i.gkey = d.gkey
      join push_subs s on s.player_id = d.player_id
  )
  select coalesce(json_agg(m), '[]'::json) from msgs;
$$;

-- Queues a test notification (same look as a real reminder) for every phone of one player and
-- sends it right away. Run from the SQL Editor; returns how many phones it went to.
create or replace function public.push_send_test(p_player text)
returns int
language plpgsql
security definer
set search_path = public, extensions
as $$
declare n int; w int;
begin
  -- The next Süper Lig week, so the tap opens a real week.
  select coalesce(min(week), 1) into w from matches where comp = 'tsl' and kickoff > now();
  insert into push_outbox (endpoint, p256dh, auth, title, body, url, tag, badge)
  select endpoint, p256dh, auth, 'Tahmin zamanı',
         'Deneme: ' || w || '. hafta 2 saat sonra kilitleniyor, 3 maçın eksik.', '#predict/' || w, 'test', 3
    from push_subs where player_id = p_player;
  get diagnostics n = row_count;
  if n > 0 then perform push_tick(); end if;
  return n;
end
$$;

-- Called by the Edge Function: forgets phones whose push address no longer works
-- (the app was removed or notifications were turned off in iPhone Settings).
create or replace function public.push_gone(p_endpoints text[])
returns void
language sql
volatile
security definer
set search_path = public
as $$
  delete from push_subs where endpoint = any (p_endpoints);
$$;

-- ---------- Weekly summary ----------
-- When every match of a Süper Lig week is over, each player with notifications on gets their result
-- ("13. hafta bitti · Birinci Mert (1250). Sen 2. oldun, 980 puan."). The Edge Function works out
-- the points (same scoring as the page); this only says which week is due, once.
create table if not exists public.push_summaries (
  week  int primary key,
  at    timestamptz not null default now()
);
alter table public.push_summaries enable row level security;
revoke all on public.push_summaries from anon, authenticated;
-- Weeks that were already over when this was set up get no summary.
insert into public.push_summaries (week)
select week from public.matches where comp = 'tsl' group by week having bool_and(state = 'post')
on conflict do nothing;

-- The earliest finished week (all its matches over, the last one within 3 days) without a summary yet.
create or replace function public._summary_due()
returns int
language sql
stable
security definer
set search_path = public
as $$
  select min(week) from (
    select week from matches where comp = 'tsl'
     group by week having bool_and(state = 'post') and max(kickoff) > now() - interval '3 days') w
   where week not in (select week from push_summaries)
     and exists (select 1 from push_subs);
$$;
revoke all on function public._summary_due() from public, anon, authenticated;

-- Called by the Edge Function: marks the due week as summarised and returns it with every phone.
create or replace function public.push_summary_claim()
returns json
language plpgsql
volatile
security definer
set search_path = public
as $$
declare w int;
begin
  w := _summary_due();
  if w is null then return null; end if;
  insert into push_summaries (week) values (w) on conflict do nothing;
  if not found then return null; end if;   -- another run got it first
  return json_build_object('week', w, 'subs',
    (select coalesce(json_agg(json_build_object('player', player_id, 'endpoint', endpoint, 'p256dh', p256dh, 'auth', auth)), '[]'::json)
       from push_subs));
end
$$;
revoke all on function public.push_summary_claim() from public, anon, authenticated;
grant execute on function public.push_summary_claim() to service_role;
-- The Edge Function reads the same data as the page to work out the points.
grant execute on function public.get_state() to service_role;

-- ---------- Injuries (team pages) and match pages (Bzzoiro) ----------
-- match_extras: one row per match with what the match page shows (data, written only by the Edge
-- Function): lineups with player ratings and market values, the model's prediction, odds, stats
-- and momentum. final = the match is over and its stats are in, so it is not fetched again.
create table if not exists public.match_extras (
  match_id   text primary key,
  data       jsonb not null default '{}'::jsonb,
  final      boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.match_extras enable row level security;  -- no policies: functions only

-- Every 6 hours a full refresh (every match in the next 10 days). On top of that, on every run
-- (every 5 minutes) while a match kicks off within 2 hours, is being played, or ended without its
-- final stats yet, a near refresh of just those matches: the official XI (out about an hour before
-- kickoff), then live stats and momentum. meta 'unavailable_at' = last refresh of any kind,
-- 'extras_full_at' = last full one.
create or replace function public._extras_near()
returns setof text
language sql
stable
security definer
set search_path = public
as $$
  select m.id from matches m
   where m.comp in ('tsl', 'ucl')
     and m.kickoff between now() - interval '5 hours' and now() + interval '2 hours'
     and (m.state <> 'post' or m.kickoff > now() - interval '4 hours')
     and not exists (select 1 from match_extras x where x.match_id = m.id and x.final);
$$;
revoke all on function public._extras_near() from public, anon, authenticated;

create or replace function public._extras_due()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select value::timestamptz from meta where key = 'unavailable_at'), '-infinity'::timestamptz)
         < now() - case when exists (select 1 from _extras_near())
                        then interval '4 minutes' else interval '5 hours 50 minutes' end;
$$;
revoke all on function public._extras_due() from public, anon, authenticated;

-- Called by the Edge Function: if a refresh is due, marks it as started (so overlapping runs don't
-- both do it) and returns { full, matches }: for a full refresh every match not finished-and-fetched
-- from 5 hours ago to 10 days ahead, otherwise only the near ones. Each match carries its state and
-- when its players' ratings were last fetched (pat). Returns null when nothing is due.
create or replace function public.team_extras_claim()
returns json
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_full boolean;
  v_now text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
begin
  perform 1 from meta where key = 'unavailable_at' for update;
  if not _extras_due() then return null; end if;
  v_full := coalesce((select value::timestamptz from meta where key = 'extras_full_at'), '-infinity'::timestamptz)
            < now() - interval '5 hours 50 minutes';
  insert into meta (key, value) values ('unavailable_at', v_now) on conflict (key) do update set value = excluded.value;
  if v_full then
    insert into meta (key, value) values ('extras_full_at', v_now) on conflict (key) do update set value = excluded.value;
  end if;
  return json_build_object('full', v_full, 'matches',
    (select coalesce(json_agg(json_build_object('id', m.id, 'home', m.home, 'away', m.away, 'kickoff', m.kickoff,
                                                'state', m.state, 'comp', m.comp, 'pat', x.data ->> 'pat')
                              order by m.kickoff, m.id), '[]'::json)
       from matches m left join match_extras x on x.match_id = m.id
      where m.comp in ('tsl', 'ucl') and not coalesce(x.final, false)
        and (m.id in (select _extras_near())
             or (v_full and m.state <> 'post' and m.kickoff > now() - interval '5 hours' and m.kickoff < now() + interval '10 days'))));
end
$$;

-- Called by the Edge Function with the new data.
--   p_unavailable: team -> injuries for its next match (a full refresh replaces the list, a near
--                  one updates only the teams it looked at);
--   p_matches: [{ id, data, final }]; data is merged into the stored row key by key, so a run that
--              didn't fetch something (odds once a match has started) keeps the earlier copy.
drop function if exists public.team_extras_save(jsonb, jsonb);
create or replace function public.team_extras_save(p_unavailable jsonb, p_matches jsonb, p_full boolean)
returns void
language plpgsql
volatile
security definer
set search_path = public
as $$
begin
  if jsonb_typeof(p_unavailable) <> 'object' or jsonb_typeof(p_matches) <> 'array' then
    raise exception 'bad input';
  end if;
  insert into meta (key, value)
  values ('unavailable', case when p_full then p_unavailable
                              else coalesce((select value::jsonb from meta where key = 'unavailable'), '{}'::jsonb) || p_unavailable end::text)
  on conflict (key) do update set value = excluded.value;
  insert into match_extras (match_id, data, final, updated_at)
  select x ->> 'id', coalesce(x -> 'data', '{}'::jsonb), coalesce((x ->> 'final')::boolean, false), now()
    from jsonb_array_elements(p_matches) x
   where x ->> 'id' in (select id from matches)
  on conflict (match_id) do update
     set data = match_extras.data || excluded.data,
         final = match_extras.final or excluded.final,
         updated_at = now();
end
$$;
revoke all on function public.team_extras_claim() from public, anon, authenticated;
revoke all on function public.team_extras_save(jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.team_extras_claim() to service_role;
grant execute on function public.team_extras_save(jsonb, jsonb, boolean) to service_role;

-- The match page: everything stored for one match.
create or replace function public.get_match_extra(p_match text)
returns json
language sql
stable
security definer
set search_path = public
as $$
  select json_build_object('data', data, 'final', final, 'at', updated_at) from match_extras where match_id = p_match;
$$;
revoke all on function public.get_match_extra(text) from public;
grant execute on function public.get_match_extra(text) to anon, authenticated;

-- Team pages no longer show a squad or lineup (the XI is on the match page).
drop function if exists public.get_team_extra(text);
delete from public.meta where key in ('lineups', 'squads', 'squads_at');

-- Supabase Cron: every 5 minutes. Calls the Edge Function only when a reminder, a summary or a
-- team-page refresh is due.
create or replace function public.push_tick()
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  delete from push_sent where at < now() - interval '60 days';
  delete from push_outbox where created_at < now() - interval '1 day';
  if exists (select 1 from push_outbox) or exists (select 1 from _push_due() where missing > 0)
     or _summary_due() is not null or _extras_due() then
    perform net.http_post(
      -- The Edge Function is named "push-reminders" in the dashboard, but Supabase gave it the
      -- address "quick-processor" (shown on its Overview page).
      url     := 'https://phmvejwbjqhbqzuaomgp.supabase.co/functions/v1/quick-processor',
      body    := '{}'::jsonb,
      headers := '{"Content-Type": "application/json"}'::jsonb);
  end if;
end
$$;

revoke all on function public.push_subscribe(text, text, text, text, text) from public;
revoke all on function public.push_unsubscribe(text) from public;
revoke all on function public.push_claim() from public, anon, authenticated;
revoke all on function public.push_gone(text[]) from public, anon, authenticated;
revoke all on function public.push_tick() from public, anon, authenticated;
revoke all on function public.push_send_test(text) from public, anon, authenticated;
revoke all on function public._push_in(timestamptz) from public, anon, authenticated;
grant execute on function public.push_subscribe(text, text, text, text, text) to anon, authenticated;
grant execute on function public.push_unsubscribe(text) to anon, authenticated;
grant execute on function public.push_claim() to service_role;
grant execute on function public.push_gone(text[]) to service_role;

-- Run every 5 minutes (re-running this file replaces the job).
select cron.unschedule(jobid) from cron.job where jobname = 'tahmin-push';
select cron.schedule('tahmin-push', '*/5 * * * *', 'select public.push_tick()');

-- Checks (run separately):
--   select player_id, left(endpoint, 40), created_at from push_subs;   -- who has notifications on
--   select * from push_sent order by at desc limit 10;                 -- reminders sent
--   select * from _push_due();                                         -- reminders due right now
--   select value from meta where key = 'unavailable_at';               -- last injury/match refresh
--   select match_id, final, updated_at from match_extras order by updated_at desc limit 10;
