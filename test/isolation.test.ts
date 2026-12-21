// Proves client A's run never reads or writes client B's data, never uses
// B's Meta token or accounts, and never reports into B's Telegram chat.

import { beforeEach, describe, expect, it } from "vitest";
import type { Analyst } from "../src/analyst";
import { encryptSecret, generateKeyB64 } from "../src/crypto";
import { SupabaseClientDb, SupabaseDb } from "../src/db";
import { MetaClient } from "../src/meta";
import { runClient, type RunDeps } from "../src/run";
import type { SnapshotInput } from "../src/types";
import { FakeNotifier, FakeSupabase, fakeMetaFetch, type MetaCall } from "./fakes";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY = generateKeyB64();

let sb: FakeSupabase;
let metaCalls: MetaCall[];
let sent: { chatId: string; html: string }[];
let notifier: FakeNotifier;
let analystInputs: string[];

async function setup(failAccounts = new Set<string>()): Promise<RunDeps> {
  sb = new FakeSupabase({
    clients: [
      { id: A, name: "Client A", business_type: "ecommerce", approval_mode: "levi_approves", telegram_chat_id: "chat-A", meta_token_encrypted: await encryptSecret("TOKEN-A", KEY), status: "active" },
      { id: B, name: "Client B", business_type: "coaching", approval_mode: "client_approves", telegram_chat_id: "chat-B", meta_token_encrypted: await encryptSecret("TOKEN-B", KEY), status: "active" },
    ],
    accounts: [
      { id: "acc-A1", client_id: A, meta_account_id: "act_111", name: "A main", currency: "NGN", objective: "purchase", dry_run: true, rules_profile: "default" },
      { id: "acc-B1", client_id: B, meta_account_id: "act_222", name: "B main", currency: "USD", objective: "lead", dry_run: true, rules_profile: "default" },
    ],
    snapshots: [{ id: 1, client_id: B, account_id: "acc-B1", level: "ad", object_id: "b-old", date_range: "last_7d", date: "2026-12-18", spend: 99 }],
    runs: [],
  });
  metaCalls = [];
  notifier = new FakeNotifier();
  sent = notifier.sent;
  analystInputs = [];
  const analyst: Analyst = {
    analyze: async (input) => {
      analystInputs.push(JSON.stringify(input));
      return { briefing: "Plain-English analysis.", reviews: [] };
    },
  };
  return {
    db: new SupabaseDb(sb as never),
    makeMeta: (token) => new MetaClient(token, "v26.0", fakeMetaFetch(metaCalls, failAccounts)),
    analyst,
    notifier,
    encryptionKey: KEY,
    now: () => new Date("2026-12-20T06:00:00Z"),
  };
}

describe("client isolation", () => {
  let deps: RunDeps;
  beforeEach(async () => {
    deps = await setup();
  });

  it("A's run only queries A's rows", async () => {
    const result = await runClient(deps, A);
    expect(result.status).toBe("ok");

    for (const q of sb.log) {
      if (q.table === "clients") {
        expect(q.filters).toContainEqual(["id", A]);
        continue;
      }
      // Every read/update must filter by A; every insert/upsert row must carry A.
      if (q.op === "select" || q.op === "update" || q.op === "delete") {
        expect(q.filters, `${q.op} on ${q.table}`).toContainEqual(["client_id", A]);
      }
      for (const row of q.rows ?? []) expect(row["client_id"], `${q.op} on ${q.table}`).toBe(A);
    }
  });

  it("A's run leaves B's data untouched", async () => {
    const before = JSON.stringify(sb.tables["snapshots"]!.filter((r) => r["client_id"] === B));
    await runClient(deps, A);
    expect(JSON.stringify(sb.tables["snapshots"]!.filter((r) => r["client_id"] === B))).toBe(before);
    expect(sb.tables["runs"]!.every((r) => r["client_id"] === A)).toBe(true);
    expect(sb.tables["snapshots"]!.filter((r) => r["client_id"] === A).length).toBeGreaterThan(0);
  });

  it("A's run uses only A's Meta token and ad accounts", async () => {
    await runClient(deps, A);
    expect(metaCalls.length).toBeGreaterThan(0);
    expect(new Set(metaCalls.map((c) => c.token))).toEqual(new Set(["TOKEN-A"]));
    expect(metaCalls.every((c) => c.path.includes("act_111"))).toBe(true);
    expect(metaCalls.some((c) => c.url.includes("TOKEN"))).toBe(false); // token never in URL
  });

  it("A's report goes only to A's chat and contains nothing of B", async () => {
    await runClient(deps, A);
    expect(sent.length).toBeGreaterThan(1); // report + decision messages
    expect(new Set(sent.map((s) => s.chatId))).toEqual(new Set(["chat-A"]));
    for (const m of sent) expect(m.html).not.toMatch(/Client B|B main|act_222/);
    // A's decisions are stored under A, point at A's objects, and none exist for B.
    const decisions = sb.tables["decisions"] ?? [];
    expect(decisions.length).toBeGreaterThan(0);
    for (const d of decisions) {
      expect(d["client_id"]).toBe(A);
      expect(String(d["object_id"])).toMatch(/^act_111-/);
    }
    expect(analystInputs.join()).not.toMatch(/Client B|B main|act_222/);
  });

  it("A failing (rate limit) does not affect B's run", async () => {
    deps = await setup(new Set(["act_111"]));
    const a = await runClient(deps, A);
    const b = await runClient(deps, B);
    expect(a.status).toBe("failed");
    expect(b.status).toBe("ok");
    expect(sent.find((s) => s.chatId === "chat-B")!.html).toContain("B main");
    expect(metaCalls.filter((c) => c.token === "TOKEN-B").every((c) => c.path.includes("act_222"))).toBe(true);
  });

  it("ClientDb overwrites a smuggled client_id on writes", async () => {
    const cdb = new SupabaseClientDb(sb as never, A);
    const evil = { client_id: B, account_id: "acc-A1", level: "ad", object_id: "x", date_range: "yesterday", date: "2026-12-19" } as unknown as SnapshotInput;
    await cdb.upsertSnapshots([evil]);
    const written = sb.tables["snapshots"]!.find((r) => r["object_id"] === "x")!;
    expect(written["client_id"]).toBe(A);
  });

  it("ClientDb drops rows belonging to another client even if returned", async () => {
    const cdb = new SupabaseClientDb(sb as never, A);
    // Simulate a buggy backend that ignores the filter.
    const leaky = { from: () => ({ select: () => ({ eq: async () => ({ data: sb.tables["accounts"], error: null }) }) }) };
    const accounts = await new SupabaseClientDb(leaky as never, A).getAccounts();
    expect(accounts.map((a) => a.client_id)).toEqual([A]);
    expect(cdb.clientId).toBe(A);
  });

  it("rejects a malformed client id", () => {
    expect(() => new SupabaseClientDb(sb as never, "' or 1=1 --")).toThrow();
  });
});
