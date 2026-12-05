-- =====================================================================
-- ZYRAX — Migration v2 (build14 identity + build15 social/payments)
-- ONE paste into the Supabase SQL editor. Idempotent: safe to re-run.
--   * build14: arena_decks.profile + player_state.profile payloads,
--     profiles avatar columns, the public `avatars` Storage bucket.
--   * build15: friendships + trades tables (friends & card trading)
--     and the payments ledger written by the verify-payment Edge
--     Function (service role only; players can read their own rows).
-- =====================================================================

-- ---------- build14: identity payloads on existing tables ----------
alter table public.arena_decks  add column if not exists profile jsonb;
alter table public.player_state add column if not exists profile jsonb;

alter table public.profiles add column if not exists avatar_card_id   text;
alter table public.profiles add column if not exists frame_id         text;
alter table public.profiles add column if not exists title_id         text;
alter table public.profiles add column if not exists showcase_card_id text;
alter table public.profiles add column if not exists hero_element     text;
alter table public.profiles add column if not exists hero_level       integer not null default 0;

-- ---------- build14: avatars Storage bucket (VIP photo uploads) ----
insert into storage.buckets (id, name, public)
values ('avatars', 'avatars', true)
on conflict (id) do nothing;

drop policy if exists "avatars public read"   on storage.objects;
drop policy if exists "avatars owner insert"  on storage.objects;
drop policy if exists "avatars owner update"  on storage.objects;
drop policy if exists "avatars owner delete"  on storage.objects;

create policy "avatars public read" on storage.objects
  for select using (bucket_id = 'avatars');
create policy "avatars owner insert" on storage.objects
  for insert with check (bucket_id = 'avatars' and owner = auth.uid());
create policy "avatars owner update" on storage.objects
  for update using (bucket_id = 'avatars' and owner = auth.uid());
create policy "avatars owner delete" on storage.objects
  for delete using (bucket_id = 'avatars' and owner = auth.uid());

-- ---------- build15: friendships ------------------------------------
create table if not exists public.friendships (
  id         uuid primary key default gen_random_uuid(),
  requester  uuid not null,
  addressee  uuid not null,
  status     text not null default 'pending'
             check (status in ('pending','accepted','declined','removed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (requester, addressee)
);
alter table public.friendships enable row level security;

drop policy if exists "friendships read own"   on public.friendships;
drop policy if exists "friendships insert own" on public.friendships;
drop policy if exists "friendships update own" on public.friendships;

-- Both parties can read their rows; a player can only create a
-- request FROM themselves and only update rows they are part of.
create policy "friendships read own" on public.friendships
  for select using (requester = auth.uid() or addressee = auth.uid());
create policy "friendships insert own" on public.friendships
  for insert with check (requester = auth.uid());
create policy "friendships update own" on public.friendships
  for update using (requester = auth.uid() or addressee = auth.uid());

grant select, insert, update on public.friendships to authenticated;

-- ---------- build15: trades -----------------------------------------
-- give = the cards the PROPOSER sends; want = the cards the proposer
-- asks for (the partner sends those). Status flow:
--   proposed -> accepted -> done   (happy path)
--   proposed -> declined | cancelled | failed (clean abort)
-- `applied` records which side's client has executed its half
-- ({"proposer": true, "partner": true}); execution is idempotent via
-- each client's local ledger — see social.js / the build15 report.
create table if not exists public.trades (
  id         uuid primary key default gen_random_uuid(),
  proposer   uuid not null,
  partner    uuid not null,
  give       jsonb not null default '{}'::jsonb,
  want       jsonb not null default '{}'::jsonb,
  status     text not null default 'proposed'
             check (status in ('proposed','accepted','done','declined','cancelled','failed')),
  applied    jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.trades enable row level security;

drop policy if exists "trades read own"   on public.trades;
drop policy if exists "trades insert own" on public.trades;
drop policy if exists "trades update own" on public.trades;

create policy "trades read own" on public.trades
  for select using (proposer = auth.uid() or partner = auth.uid());
create policy "trades insert own" on public.trades
  for insert with check (proposer = auth.uid());
create policy "trades update own" on public.trades
  for update using (proposer = auth.uid() or partner = auth.uid());

grant select, insert, update on public.trades to authenticated;

-- ---------- build15: payments ledger --------------------------------
-- Written ONLY by the verify-payment Edge Function (service role,
-- which bypasses RLS). Players may read their own rows; no client
-- insert/update policies exist on purpose.
create table if not exists public.payments (
  order_id   text primary key,
  user_id    uuid not null,
  provider   text not null,
  product_id text not null,
  amount     numeric not null,
  currency   text not null default 'AED',
  status     text not null default 'pending'
             check (status in ('pending','verified')),
  created_at timestamptz not null default now()
);
alter table public.payments enable row level security;

drop policy if exists "payments read own" on public.payments;
create policy "payments read own" on public.payments
  for select using (user_id = auth.uid());

grant select on public.payments to authenticated;
