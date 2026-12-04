-- =====================================================================
-- ZYRAX — Supabase schema (Track D: multiplayer backend prep)
-- ---------------------------------------------------------------------
-- HOW TO APPLY: Supabase dashboard → SQL Editor → New query → paste
-- this whole file → Run. Safe to run once on a fresh project. (The
-- statements are written for a fresh project; re-running will error on
-- existing tables — that's fine, nothing is dropped.)
--
-- SECURITY MODEL: the game ships ONLY the anon key. Every table has
-- Row Level Security enabled and the policies below are the whole
-- security story. The service_role key bypasses RLS and must NEVER
-- appear in the game, in chat, or in any client file — it is not used
-- anywhere in this design.
--
-- Tables mirror the local game's state shapes 1:1 (see store.js) so
-- cloud sync is a straight JSON move:
--   profiles          — one row per auth user (guest or email)
--   player_state      — the full local save (collection/decks/season…)
--   arena_decks       — the async Arena feed: one public deck per player
--   arena_results     — ledger of Arena games vs real players' decks
--   season_snapshots  — archived end-of-season standings per player
-- =====================================================================

-- gen_random_uuid() lives in pgcrypto (pre-installed on Supabase).
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- profiles
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id           uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default 'Wanderer',
  created_at   timestamptz not null default now()
);

alter table public.profiles enable row level security;

-- A player can read and update only their own profile row. (Other
-- players' names reach the Arena via the denormalized display_name on
-- arena_decks, so profiles never need to be world-readable.)
drop policy if exists "profiles: read own" on public.profiles;
create policy "profiles: read own"
  on public.profiles for select
  using (auth.uid() = id);
drop policy if exists "profiles: insert own" on public.profiles;
create policy "profiles: insert own"
  on public.profiles for insert
  with check (auth.uid() = id);
drop policy if exists "profiles: update own" on public.profiles;
create policy "profiles: update own"
  on public.profiles for update
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- ---------------------------------------------------------------------
-- player_state — one row per player; the JSONB columns hold the exact
-- local shapes from store.js:
--   collection = {counts:{cardId:n}, shards, packs, best}
--   decks      = {decks:[{id,name,cards:[ids]}], activeId, lastWinDate}
--   season     = {seasonId, player:{rating,wins,losses,games},
--                 rivals:{...}, lastDriftDate, lastSeasonSummary}
--   daily      = {date, used}          bonus_queue = ["free","ad",...]
-- rev is a monotone counter implementing "latest wins": every push
-- increments it; a client whose base rev is behind the server's keeps
-- the server's copy instead of overwriting it.
-- ---------------------------------------------------------------------
create table if not exists public.player_state (
  user_id          uuid primary key references public.profiles (id) on delete cascade,
  collection       jsonb not null default '{}'::jsonb,
  decks            jsonb not null default '{}'::jsonb,
  season           jsonb,
  daily            jsonb,
  bonus_packs      integer not null default 0,
  bonus_queue      jsonb not null default '[]'::jsonb,
  vip_points       integer not null default 0,
  pending_purchase jsonb,
  lang             text,
  starter_granted  boolean not null default false,
  rev              bigint not null default 0,
  updated_at       timestamptz not null default now()
);

alter table public.player_state enable row level security;

drop policy if exists "player_state: all own" on public.player_state;
create policy "player_state: all own"
  on public.player_state for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create index if not exists player_state_updated_idx on public.player_state (updated_at);

-- ---------------------------------------------------------------------
-- arena_decks — the async Arena feed. One active deck per player
-- (unique owner) so "post my deck" is a single upsert. House decks
-- (the 8 seeded rivals) have owner = null and is_house = true; they
-- can only be inserted from the SQL editor / service role (client
-- policies require auth.uid() = owner, and a client uid is never
-- null), which keeps the house roster tamper-proof.
-- deck holds the exact rival shape used by data.js:
--   [cardId x20]  (a JSON array of card ids)
-- rating is the owner's own current season rating, mirrored by their
-- client whenever it posts its deck / syncs.
-- ---------------------------------------------------------------------
create table if not exists public.arena_decks (
  id           uuid primary key default gen_random_uuid(),
  owner        uuid references public.profiles (id) on delete cascade,
  is_house     boolean not null default false,
  display_name text not null,
  deck         jsonb not null,
  rating       integer not null default 1000,
  skill        numeric not null default 0.7,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (owner)
);

alter table public.arena_decks enable row level security;

-- The feed is the point of the Arena: anyone (even a not-yet-signed-in
-- visitor holding only the anon key) may READ decks.
drop policy if exists "arena_decks: public read" on public.arena_decks;
create policy "arena_decks: public read"
  on public.arena_decks for select
  using (true);
-- …but only the owner can write their own row.
drop policy if exists "arena_decks: insert own" on public.arena_decks;
create policy "arena_decks: insert own"
  on public.arena_decks for insert
  with check (auth.uid() = owner);
drop policy if exists "arena_decks: update own" on public.arena_decks;
create policy "arena_decks: update own"
  on public.arena_decks for update
  using (auth.uid() = owner)
  with check (auth.uid() = owner);
drop policy if exists "arena_decks: delete own" on public.arena_decks;
create policy "arena_decks: delete own"
  on public.arena_decks for delete
  using (auth.uid() = owner);

create index if not exists arena_decks_rating_idx   on public.arena_decks (rating);
create index if not exists arena_decks_updated_idx  on public.arena_decks (updated_at desc);

-- ---------------------------------------------------------------------
-- arena_results — one row per finished Arena game against a REAL
-- player's deck. The attacker computes both Elo deltas client-side
-- with the game's existing season.js math and writes the row. The
-- defender's client later "ingests" rows where defender_owner = them
-- (sums defender_delta into their own rating, stamps applied_at).
-- A row can only be created by its attacker; the only update anyone
-- can make is the defender stamping applied_at (RLS cannot restrict
-- columns — a determined cheater could edit their own incoming
-- deltas. Accepted risk for a casual free-tier game; the phase-2
-- hardening is a SECURITY DEFINER RPC that validates + applies
-- results server-side. See TRACK-D-REPORT.md.)
-- ---------------------------------------------------------------------
create table if not exists public.arena_results (
  id              bigint generated always as identity primary key,
  attacker        uuid not null references public.profiles (id) on delete cascade,
  defender_owner  uuid not null references public.profiles (id) on delete cascade,
  defender_deck   uuid references public.arena_decks (id) on delete set null,
  won             boolean not null,
  attacker_delta  integer not null,
  defender_delta  integer not null,
  attacker_rating integer not null,  -- attacker's rating AFTER the game
  defender_rating integer not null,  -- defender's rating BEFORE the game (as seen by attacker)
  applied_at      timestamptz,       -- stamped by the defender on ingest
  created_at      timestamptz not null default now()
);

alter table public.arena_results enable row level security;

drop policy if exists "arena_results: insert as attacker" on public.arena_results;
create policy "arena_results: insert as attacker"
  on public.arena_results for insert
  with check (auth.uid() = attacker);
drop policy if exists "arena_results: read mine" on public.arena_results;
create policy "arena_results: read mine"
  on public.arena_results for select
  using (auth.uid() = attacker or auth.uid() = defender_owner);
drop policy if exists "arena_results: defender stamps applied" on public.arena_results;
create policy "arena_results: defender stamps applied"
  on public.arena_results for update
  using (auth.uid() = defender_owner)
  with check (auth.uid() = defender_owner);

create index if not exists arena_results_attacker_idx on public.arena_results (attacker, created_at desc);
create index if not exists arena_results_defender_idx on public.arena_results (defender_owner, created_at desc)
  where applied_at is null;

-- ---------------------------------------------------------------------
-- season_snapshots — end-of-season archive, one row per player per
-- season, written by the player's own client at rollover.
-- ---------------------------------------------------------------------
create table if not exists public.season_snapshots (
  season_id     text not null,
  user_id       uuid not null references public.profiles (id) on delete cascade,
  rating        integer not null,
  wins          integer not null default 0,
  losses        integer not null default 0,
  rank          integer,
  band          text,
  reward_shards integer not null default 0,
  created_at    timestamptz not null default now(),
  primary key (season_id, user_id)
);

alter table public.season_snapshots enable row level security;

drop policy if exists "season_snapshots: all own" on public.season_snapshots;
create policy "season_snapshots: all own"
  on public.season_snapshots for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- ---------------------------------------------------------------------
-- Helpers: keep updated_at honest on arena_decks / player_state.
-- ---------------------------------------------------------------------
create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists arena_decks_touch on public.arena_decks;
create trigger arena_decks_touch
  before update on public.arena_decks
  for each row execute function public.touch_updated_at();
drop trigger if exists player_state_touch on public.player_state;
create trigger player_state_touch
  before update on public.player_state
  for each row execute function public.touch_updated_at();

-- Auto-create a profile row for every new auth user (anonymous guests
-- included), with a generated guest name. The client may rename it via
-- the profiles update policy.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, 'Wanderer-' || upper(substr(md5(new.id::text), 1, 4)))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- =====================================================================
-- SEED: the 8 house rivals (same decks/ratings/skill as data.js RIVALS)
-- owner = null + is_house = true. Inserted here (SQL editor runs with
-- full privileges, bypassing RLS); clients can read but never modify
-- them (their policies require auth.uid() = owner).
-- =====================================================================
delete from public.arena_decks where is_house;
insert into public.arena_decks (owner, is_house, display_name, rating, skill, deck) values
(null, true, 'Sera Ashblade', 1000, 0.55,
 '["ember-cub","ember-cub","cinder-bat","cinder-bat","ash-rat","ash-rat","blade-recruit","blade-recruit","ember-monk","ember-monk","emberblade","emberblade","cinder-mage","cinder-mage","infernal-drake","infernal-drake","nightmare-steed","nightmare-steed","arcane-barrage","arcane-barrage"]'::jsonb),
(null, true, 'Brother Fenwick', 1080, 0.65,
 '["mire-toad","mire-toad","grave-moth","grave-moth","hollow-hound","hollow-hound","plague-crow","plague-crow","shield-bearer","shield-bearer","graveyard-banshee","graveyard-banshee","soul-rend","soul-rend","rift","rift","warden","warden","bone-nova","meteor-strike"]'::jsonb),
(null, true, 'Kael Thornwood', 1150, 0.70,
 '["thorn-wolf","thorn-wolf","frost-hare","frost-hare","thornwood-archer","thornwood-archer","iron-stag","iron-stag","stone-boar","stone-boar","frostfang","frostfang","banner-of-the-fallen","gravediggers-lantern","deepcoil-serpent","deepcoil-serpent","thorncolossus","mire-hydra","meteor-strike","bone-nova"]'::jsonb),
(null, true, 'Captain Marrow', 1180, 0.72,
 '["ember-cub","ember-cub","cinder-bat","cinder-bat","dusk-serpent","dusk-serpent","stone-boar","stone-boar","infernal-drake","abyssal-leviathan","abyssal-leviathan","nightmare-steed","stormtalon","stormtalon","dragonheart-pendant","heart-of-the-pit","rimebound-horror","rimebound-horror","deepcoil-serpent","crag-demon"]'::jsonb),
(null, true, 'Zara Stormwing', 1220, 0.78,
 '["ash-rat","ash-rat","blade-recruit","blade-recruit","rune-acolyte","rune-acolyte","squire","squire","gravebow-elf","gravebow-elf","stormtalon","stormtalon","crimson-duelist","crimson-duelist","oathbound-knight","oathbound-knight","arcane-barrage","arcane-barrage","fate-dealer","ashen-phoenix"]'::jsonb),
(null, true, 'Mistress Vey', 1280, 0.82,
 '["hollow-hound","hollow-hound","shield-bearer","shield-bearer","wolfcloak-ranger","wolfcloak-ranger","rift","rift","soul-rend","voidmaw","voidmaw","broken-king","obsidian-throne","crown-of-the-hollow-king","pale-rider","void-queen","meteor-strike","bone-nova","mana-siphon","mana-siphon"]'::jsonb),
(null, true, 'The Pale Herald', 1360, 0.88,
 '["squire","squire","rune-acolyte","rune-acolyte","dawn-priestess","dawn-priestess","oathbound-knight","oathbound-knight","warden","warden","fate-dealer","fate-dealer","banner-of-the-fallen","dragonheart-pendant","crown-of-the-hollow-king","pale-rider","void-queen","hollow-king","meteor-strike","arcane-barrage"]'::jsonb),
(null, true, 'ZYRAX Prime', 1450, 0.95,
 '["mana-siphon","mana-siphon","frostfang","frostfang","gravebow-elf","gravebow-elf","stormtalon","infernal-drake","infernal-drake","warden","warden","fate-dealer","cosmic-forge","time-lock","meteor-strike","bone-nova","crown-of-the-hollow-king","ashen-phoenix","void-queen","hollow-king"]'::jsonb);

-- ---------------------------------------------------------------------
-- API privileges (required on projects where "Grant API access to new
-- tables automatically" is OFF): RLS policies decide WHICH rows, these
-- grants decide whether the API roles may touch the tables at all.
-- ---------------------------------------------------------------------
grant select on public.arena_decks to anon;
grant select, insert, update, delete on public.arena_decks to authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select, insert, update on public.player_state to authenticated;
grant select, insert, update on public.arena_results to authenticated;
grant select, insert, update on public.season_snapshots to authenticated;
