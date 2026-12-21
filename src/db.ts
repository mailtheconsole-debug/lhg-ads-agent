// Database access. The only way to touch client data is through ClientDb,
// which is bound to one client_id at construction and applies it to every
// read filter and every write. Callers cannot pass a different client_id.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { RuleOverride } from "./rules";
import type { AccountRow, ClientRow, DecisionInput, DecisionRow, RunStatus, SnapshotInput } from "./types";

export interface ClientDb {
  readonly clientId: string;
  getClient(): Promise<ClientRow | null>;
  getAccounts(): Promise<AccountRow[]>;
  upsertSnapshots(rows: SnapshotInput[]): Promise<void>;
  startRun(): Promise<string>;
  finishRun(runId: string, status: RunStatus, error: string | null, summary: unknown): Promise<void>;
  // Phase 2
  getRuleOverrides(): Promise<RuleOverride[]>;
  /** Latest change time per object within the last `days` days. */
  getRecentChanges(days: number): Promise<Map<string, Date>>;
  /** Marks yesterday's unanswered decisions as expired. Returns how many. */
  expirePendingDecisions(): Promise<number>;
  insertDecisions(rows: DecisionInput[]): Promise<DecisionRow[]>;
  setDecisionMessage(id: string, chatId: string, messageId: number): Promise<void>;
  getDecision(id: string): Promise<DecisionRow | null>;
  /** Records approve/reject only if the decision is still pending. Returns the updated row, or null. */
  recordChoice(id: string, status: "approved" | "rejected", by: string): Promise<DecisionRow | null>;
  setRejectPrompt(id: string, messageId: number): Promise<void>;
  setRejectReason(id: string, reason: string): Promise<void>;
}

export interface Db {
  /** System-level: the only cross-client queries. They return ids only. */
  listActiveClientIds(): Promise<string[]>;
  findDecisionClientId(decisionId: string): Promise<string | null>;
  findRejectPrompt(chatId: string, messageId: number): Promise<{ clientId: string; decisionId: string } | null>;
  forClient(clientId: string): ClientDb;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function check<T>(res: { data: T; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`DB ${what} failed: ${res.error.message}`);
  return res.data;
}

export class SupabaseClientDb implements ClientDb {
  constructor(private readonly sb: SupabaseClient, readonly clientId: string) {
    if (!UUID_RE.test(clientId)) throw new Error("Invalid client id");
  }

  private mine<T extends { client_id?: string }>(rows: T[] | null): T[] {
    // Defence in depth: drop anything that is not ours.
    return (rows ?? []).filter((r) => r.client_id === this.clientId);
  }

  async getClient(): Promise<ClientRow | null> {
    const res = await this.sb.from("clients").select("*").eq("id", this.clientId).maybeSingle();
    return check(res, "getClient") as ClientRow | null;
  }

  async getAccounts(): Promise<AccountRow[]> {
    const res = await this.sb.from("accounts").select("*").eq("client_id", this.clientId);
    return this.mine(check(res, "getAccounts") as AccountRow[]);
  }

  async upsertSnapshots(rows: SnapshotInput[]): Promise<void> {
    if (rows.length === 0) return;
    // client_id is always set here, after spreading, so it cannot be overridden.
    // Dedupe on the conflict key: Postgres rejects an upsert batch that
    // touches the same row twice (yesterday's row is also in the daily history).
    const byKey = new Map<string, SnapshotInput & { client_id: string }>();
    for (const r of rows) byKey.set([r.account_id, r.level, r.object_id, r.date_range, r.date].join("|"), { ...r, client_id: this.clientId });
    const scoped = [...byKey.values()];
    for (let i = 0; i < scoped.length; i += 500) {
      const res = await this.sb
        .from("snapshots")
        .upsert(scoped.slice(i, i + 500), { onConflict: "client_id,account_id,level,object_id,date_range,date" });
      check(res, "upsertSnapshots");
    }
  }

  async startRun(): Promise<string> {
    const res = await this.sb.from("runs").insert({ client_id: this.clientId }).select("id").single();
    return (check(res, "startRun") as { id: string }).id;
  }

  async finishRun(runId: string, status: RunStatus, error: string | null, summary: unknown): Promise<void> {
    const res = await this.sb
      .from("runs")
      .update({ status, error, summary, finished_at: new Date().toISOString() })
      .eq("id", runId)
      .eq("client_id", this.clientId);
    check(res, "finishRun");
  }

  async getRuleOverrides(): Promise<RuleOverride[]> {
    const res = await this.sb.from("rules_overrides").select("client_id,account_id,rule_name,params").eq("client_id", this.clientId);
    return this.mine(check(res, "getRuleOverrides") as (RuleOverride & { client_id: string })[]);
  }

  async getRecentChanges(days: number): Promise<Map<string, Date>> {
    const since = new Date(Date.now() - days * 86400_000).toISOString();
    const res = await this.sb.from("changes_history").select("client_id,object_id,changed_at").eq("client_id", this.clientId).gte("changed_at", since);
    const out = new Map<string, Date>();
    for (const r of this.mine(check(res, "getRecentChanges") as { client_id: string; object_id: string; changed_at: string }[])) {
      const d = new Date(r.changed_at);
      const prev = out.get(r.object_id);
      if (!prev || d > prev) out.set(r.object_id, d);
    }
    return out;
  }

  async expirePendingDecisions(): Promise<number> {
    const res = await this.sb.from("decisions").update({ status: "expired" }).eq("client_id", this.clientId).eq("status", "pending").select("id");
    return ((check(res, "expirePendingDecisions") as unknown[]) ?? []).length;
  }

  async insertDecisions(rows: DecisionInput[]): Promise<DecisionRow[]> {
    if (rows.length === 0) return [];
    const scoped = rows.map((r) => ({ ...r, client_id: this.clientId }));
    const res = await this.sb.from("decisions").insert(scoped).select("*");
    return this.mine(check(res, "insertDecisions") as DecisionRow[]);
  }

  async setDecisionMessage(id: string, chatId: string, messageId: number): Promise<void> {
    const res = await this.sb.from("decisions").update({ telegram_chat_id: chatId, telegram_message_id: messageId }).eq("id", id).eq("client_id", this.clientId);
    check(res, "setDecisionMessage");
  }

  async getDecision(id: string): Promise<DecisionRow | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.sb.from("decisions").select("*").eq("id", id).eq("client_id", this.clientId).maybeSingle();
    const row = check(res, "getDecision") as DecisionRow | null;
    return row && row.client_id === this.clientId ? row : null;
  }

  async recordChoice(id: string, status: "approved" | "rejected", by: string): Promise<DecisionRow | null> {
    if (!UUID_RE.test(id)) return null;
    const res = await this.sb
      .from("decisions")
      .update({ status, decided_by: by, decided_at: new Date().toISOString() })
      .eq("id", id)
      .eq("client_id", this.clientId)
      .eq("status", "pending") // only once, only while pending
      .select("*")
      .maybeSingle();
    return check(res, "recordChoice") as DecisionRow | null;
  }

  async setRejectPrompt(id: string, messageId: number): Promise<void> {
    const res = await this.sb.from("decisions").update({ reject_prompt_message_id: messageId }).eq("id", id).eq("client_id", this.clientId);
    check(res, "setRejectPrompt");
  }

  async setRejectReason(id: string, reason: string): Promise<void> {
    const res = await this.sb
      .from("decisions")
      .update({ reject_reason: reason.slice(0, 1000) })
      .eq("id", id)
      .eq("client_id", this.clientId)
      .eq("status", "rejected");
    check(res, "setRejectReason");
  }
}

export class SupabaseDb implements Db {
  constructor(private readonly sb: SupabaseClient) {}

  async listActiveClientIds(): Promise<string[]> {
    const res = await this.sb.from("clients").select("id").eq("status", "active");
    return ((check(res, "listActiveClientIds") ?? []) as { id: string }[]).map((r) => r.id);
  }

  async findDecisionClientId(decisionId: string): Promise<string | null> {
    if (!UUID_RE.test(decisionId)) return null;
    const res = await this.sb.from("decisions").select("client_id").eq("id", decisionId).maybeSingle();
    return (check(res, "findDecisionClientId") as { client_id: string } | null)?.client_id ?? null;
  }

  async findRejectPrompt(chatId: string, messageId: number): Promise<{ clientId: string; decisionId: string } | null> {
    const res = await this.sb
      .from("decisions")
      .select("id,client_id")
      .eq("telegram_chat_id", chatId)
      .eq("reject_prompt_message_id", messageId)
      .maybeSingle();
    const row = check(res, "findRejectPrompt") as { id: string; client_id: string } | null;
    return row ? { clientId: row.client_id, decisionId: row.id } : null;
  }

  forClient(clientId: string): ClientDb {
    return new SupabaseClientDb(this.sb, clientId);
  }
}

export function makeSupabase(url: string, serviceRoleKey: string): SupabaseClient {
  return createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
