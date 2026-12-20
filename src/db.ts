// Database access. The only way to touch client data is through ClientDb,
// which is bound to one client_id at construction and applies it to every
// read filter and every write. Callers cannot pass a different client_id.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { AccountRow, ClientRow, RunStatus, SnapshotInput } from "./types";

export interface ClientDb {
  readonly clientId: string;
  getClient(): Promise<ClientRow | null>;
  getAccounts(): Promise<AccountRow[]>;
  upsertSnapshots(rows: SnapshotInput[]): Promise<void>;
  startRun(): Promise<string>;
  finishRun(runId: string, status: RunStatus, error: string | null, summary: unknown): Promise<void>;
}

export interface Db {
  /** System-level: the only cross-client query, returns ids only. */
  listActiveClientIds(): Promise<string[]>;
  forClient(clientId: string): ClientDb;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function check<T>(res: { data: T; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`DB ${what} failed: ${res.error.message}`);
  return res.data;
}

export class SupabaseClientDb implements ClientDb {
  constructor(private readonly sb: SupabaseClient, readonly clientId: string) {
    if (!UUID_RE.test(clientId)) throw new Error("Invalid client id");
  }

  async getClient(): Promise<ClientRow | null> {
    const res = await this.sb.from("clients").select("*").eq("id", this.clientId).maybeSingle();
    return check(res, "getClient") as ClientRow | null;
  }

  async getAccounts(): Promise<AccountRow[]> {
    const res = await this.sb.from("accounts").select("*").eq("client_id", this.clientId);
    const rows = (check(res, "getAccounts") ?? []) as AccountRow[];
    // Defence in depth: drop anything that is not ours.
    return rows.filter((r) => r.client_id === this.clientId);
  }

  async upsertSnapshots(rows: SnapshotInput[]): Promise<void> {
    if (rows.length === 0) return;
    // client_id is always set here, after spreading, so it cannot be overridden.
    const scoped = rows.map((r) => ({ ...r, client_id: this.clientId }));
    for (let i = 0; i < scoped.length; i += 500) {
      const res = await this.sb
        .from("snapshots")
        .upsert(scoped.slice(i, i + 500), {
          onConflict: "client_id,account_id,level,object_id,date_range,date",
        });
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
}

export class SupabaseDb implements Db {
  constructor(private readonly sb: SupabaseClient) {}

  async listActiveClientIds(): Promise<string[]> {
    const res = await this.sb.from("clients").select("id").eq("status", "active");
    return ((check(res, "listActiveClientIds") ?? []) as { id: string }[]).map((r) => r.id);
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
