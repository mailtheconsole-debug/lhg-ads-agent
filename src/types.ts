// Shared types. Row shapes mirror supabase/migrations/0001_init.sql.

export type ApprovalMode = "levi_approves" | "client_approves";
export type Level = "campaign" | "adset" | "ad";
export type DateRange = "yesterday" | "last_3d" | "last_7d";

export interface ClientRow {
  id: string;
  name: string;
  business_type: string | null;
  approval_mode: ApprovalMode;
  telegram_chat_id: string | null;
  meta_token_encrypted: string | null;
  token_expires_at: string | null;
  status: "active" | "paused";
  created_at: string;
}

export interface AccountRow {
  id: string;
  client_id: string;
  meta_account_id: string;
  name: string | null;
  currency: string | null;
  target_cpa: number | null;
  target_cpc: number | null;
  target_ctr: number | null;
  target_hook_rate: number | null;
  target_roas: number | null;
  objective: string | null;
  daily_budget_cap: number | null;
  dry_run: boolean;
  rules_profile: string;
  analyst_notes?: string | null;
}

export type DecisionAction = "pause" | "resume" | "budget_up" | "budget_down" | "flag" | "watch";
export type DecisionStatus = "pending" | "approved" | "rejected" | "executed" | "failed" | "noted" | "expired";

/** A decision before client_id is attached (the scoped DB attaches it). */
export interface DecisionInput {
  account_id: string;
  run_id: string | null;
  level: "campaign" | "adset" | "ad";
  object_id: string;
  object_name: string | null;
  rule_triggered: string;
  action: DecisionAction;
  original_action: string;
  current_value: number | null;
  proposed_value: number | null;
  facts: Record<string, unknown>;
  also_triggered: string[];
  reasoning: string;
  est_impact: string | null;
  copy_angles: string[] | null;
  status: DecisionStatus;
}

export interface DecisionRow extends DecisionInput {
  id: string;
  client_id: string;
  created_at: string;
  telegram_chat_id: string | null;
  telegram_message_id: number | null;
  decided_by: string | null;
  decided_at: string | null;
  reject_reason: string | null;
  reject_prompt_message_id: number | null;
}

/** A snapshot row before client_id is attached (the scoped DB attaches it). */
export interface SnapshotInput {
  account_id: string;
  level: Level;
  object_id: string;
  object_name: string | null;
  date_range: DateRange;
  date_start: string;
  date: string;
  spend: number;
  impressions: number;
  reach: number;
  frequency: number | null;
  clicks: number;
  ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  video_3s_views: number | null;
  thruplays: number | null;
  hook_rate: number | null;
  hold_rate: number | null;
  conversions: number;
  cpa: number | null;
  roas: number | null;
  status: string | null;
  budget: number | null;
}

export type RunStatus = "running" | "ok" | "partial" | "failed";

/** Worker bindings and secrets. */
export interface Env {
  ANTHROPIC_API_KEY: string;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_ADMIN_CHAT_ID?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_APPROVER_IDS?: string;
  ENCRYPTION_KEY: string;
  ADMIN_TOKEN?: string;
  META_API_VERSION?: string;
  CLAUDE_MODEL?: string;
  CLIENT_QUEUE: Queue<ClientJob>;
}

export interface ClientJob {
  clientId: string;
}
