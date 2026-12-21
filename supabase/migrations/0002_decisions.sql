-- Phase 2: decisions with Claude reasoning and recorded approvals (dry run).

-- 'noted'   = Claude downgraded the rule's action to watch-only (no buttons)
-- 'expired' = superseded by the next day's run before anyone answered
alter table public.decisions drop constraint if exists decisions_status_check;
alter table public.decisions add constraint decisions_status_check
  check (status in ('pending', 'approved', 'rejected', 'executed', 'failed', 'noted', 'expired'));

alter table public.decisions
  add column if not exists run_id                   uuid references public.runs(id) on delete set null,
  add column if not exists level                    text check (level in ('campaign', 'adset', 'ad')),
  add column if not exists object_name              text,
  add column if not exists original_action          text,    -- what the rule proposed before any downgrade
  add column if not exists current_value            numeric, -- e.g. budget before a budget change
  add column if not exists facts                    jsonb,   -- exact numbers the rule used
  add column if not exists also_triggered           text[],
  add column if not exists copy_angles              jsonb,
  add column if not exists telegram_chat_id         text,
  add column if not exists telegram_message_id      bigint,
  add column if not exists decided_by               text,
  add column if not exists decided_at               timestamptz,
  add column if not exists reject_reason            text,
  add column if not exists reject_prompt_message_id bigint;

create index if not exists decisions_reject_prompt_idx
  on public.decisions (telegram_chat_id, reject_prompt_message_id)
  where reject_prompt_message_id is not null;

-- Free-text context for Claude about an account (e.g. tracking caveats).
alter table public.accounts add column if not exists analyst_notes text;

-- RLS is already on for these tables; grants are unchanged (service_role only).
