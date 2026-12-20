-- Phase 1: full multi-client schema.
-- Every row belongs to a client. RLS is enabled on every table and only
-- service_role gets access. anon/authenticated get nothing until Phase 5.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- clients
create table public.clients (
  id                   uuid primary key default gen_random_uuid(),
  name                 text not null,
  business_type        text,
  approval_mode        text not null default 'levi_approves'
                         check (approval_mode in ('levi_approves', 'client_approves')),
  telegram_chat_id     text,
  meta_token_encrypted text,          -- AES-GCM, key in ENCRYPTION_KEY env var
  token_expires_at     timestamptz,
  status               text not null default 'active'
                         check (status in ('active', 'paused')),
  created_at           timestamptz not null default now()
);

-- --------------------------------------------------------------- accounts
create table public.accounts (
  id               uuid primary key default gen_random_uuid(),
  client_id        uuid not null references public.clients(id) on delete cascade,
  meta_account_id  text not null check (meta_account_id like 'act\_%'),
  name             text,
  currency         text,
  target_cpa       numeric,
  target_cpc       numeric,
  target_ctr       numeric,   -- percent, e.g. 1.2 = 1.2%
  target_hook_rate numeric,   -- fraction, e.g. 0.25 = 25%
  target_roas      numeric,
  objective        text,      -- 'purchase' | 'lead' | other
  daily_budget_cap numeric,
  dry_run          boolean not null default true,
  rules_profile    text not null default 'default',
  created_at       timestamptz not null default now(),
  unique (client_id, meta_account_id),
  unique (id, client_id)      -- lets child tables enforce account/client pairing
);

-- -------------------------------------------------------- rules_overrides
create table public.rules_overrides (
  id         uuid primary key default gen_random_uuid(),
  client_id  uuid not null references public.clients(id) on delete cascade,
  account_id uuid,
  rule_name  text not null,
  params     jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  foreign key (account_id, client_id) references public.accounts(id, client_id) on delete cascade
);

-- -------------------------------------------------------------- snapshots
create table public.snapshots (
  id             bigint generated always as identity primary key,
  client_id      uuid not null references public.clients(id) on delete cascade,
  account_id     uuid not null,
  level          text not null check (level in ('campaign', 'adset', 'ad')),
  object_id      text not null,
  object_name    text,
  date_range     text not null check (date_range in ('yesterday', 'last_3d', 'last_7d')),
  date_start     date not null,
  date           date not null,      -- last day of the window (Meta date_stop)
  spend          numeric,
  impressions    bigint,
  reach          bigint,
  frequency      numeric,
  clicks         bigint,             -- link clicks
  ctr            numeric,            -- link CTR, percent
  cpc            numeric,            -- cost per link click
  cpm            numeric,
  video_3s_views bigint,
  thruplays      bigint,
  hook_rate      numeric,            -- 3s views / impressions
  hold_rate      numeric,            -- thruplays / 3s views
  conversions    numeric,
  cpa            numeric,
  roas           numeric,
  status         text,
  budget         numeric,            -- daily budget, major currency units
  created_at     timestamptz not null default now(),
  foreign key (account_id, client_id) references public.accounts(id, client_id) on delete cascade,
  unique (client_id, account_id, level, object_id, date_range, date)
);
create index snapshots_client_date_idx on public.snapshots (client_id, date desc);

-- -------------------------------------------------------------- decisions
create table public.decisions (
  id             uuid primary key default gen_random_uuid(),
  client_id      uuid not null references public.clients(id) on delete cascade,
  account_id     uuid not null,
  object_id      text not null,
  rule_triggered text not null,
  action         text not null check (action in ('pause', 'resume', 'budget_up', 'budget_down', 'flag', 'watch')),
  proposed_value numeric,
  reasoning      text,
  est_impact     text,
  status         text not null default 'pending'
                   check (status in ('pending', 'approved', 'rejected', 'executed', 'failed')),
  created_at     timestamptz not null default now(),
  unique (id, client_id),
  foreign key (account_id, client_id) references public.accounts(id, client_id) on delete cascade
);
create index decisions_client_status_idx on public.decisions (client_id, status);

-- ------------------------------------------------------------ actions_log
create table public.actions_log (
  id           bigint generated always as identity primary key,
  client_id    uuid not null references public.clients(id) on delete cascade,
  decision_id  uuid not null,
  approved_by  text,
  executed_at  timestamptz,
  api_response jsonb,
  before_value jsonb,
  after_value  jsonb,
  created_at   timestamptz not null default now(),
  foreign key (decision_id, client_id) references public.decisions(id, client_id) on delete cascade
);

-- -------------------------------------------------------- changes_history
create table public.changes_history (
  id         bigint generated always as identity primary key,
  client_id  uuid not null references public.clients(id) on delete cascade,
  object_id  text not null,
  changed_at timestamptz not null default now()
);
create index changes_history_client_obj_idx on public.changes_history (client_id, object_id, changed_at desc);

-- ------------------------------------------------------------------- runs
-- One row per client per daily run, so every run is logged with outcome.
create table public.runs (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid not null references public.clients(id) on delete cascade,
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  status      text not null default 'running' check (status in ('running', 'ok', 'partial', 'failed')),
  error       text,
  summary     jsonb
);
create index runs_client_started_idx on public.runs (client_id, started_at desc);

-- ------------------------------------------------ RLS + service_role only
do $$
declare t text;
begin
  foreach t in array array['clients','accounts','rules_overrides','snapshots',
                           'decisions','actions_log','changes_history','runs']
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

grant usage on schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
