import { beforeEach, describe, expect, it } from "vitest";
import { sanitizeReviews, type CandidateForReview } from "../src/analyst";
import { SupabaseDb } from "../src/db";
import { toDecisionInputs } from "../src/run";
import { handleTelegramUpdate, type WebhookDeps } from "../src/webhook";
import { FakeNotifier, FakeSupabase } from "./fakes";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DA = "dddddddd-dddd-4ddd-8ddd-00000000000a";
const DB_ = "dddddddd-dddd-4ddd-8ddd-00000000000b";
const LEVI = 111;

let sb: FakeSupabase;
let notifier: FakeNotifier;
let deps: WebhookDeps;

const decision = (id: string, client: string, chat: string, msg: number, extra = {}) => ({
  id, client_id: client, account_id: `acc-${client[0]}`, level: "ad", object_id: "ad1", object_name: "Ad 1",
  rule_triggered: "low_ctr", action: "pause", original_action: "pause", reasoning: "CTR is low.", est_impact: null,
  copy_angles: null, status: "pending", telegram_chat_id: chat, telegram_message_id: msg, ...extra,
});

const click = (data: string, opts: { from?: number; chat?: string; msg?: number } = {}) => ({
  callback_query: {
    id: "cb1",
    from: { id: opts.from ?? LEVI, username: "levi" },
    data,
    message: { message_id: opts.msg ?? 10, chat: { id: Number(opts.chat ?? "500") } },
  },
});

beforeEach(() => {
  sb = new FakeSupabase({
    clients: [],
    accounts: [
      { id: "acc-a", client_id: A, currency: "NGN" },
      { id: "acc-b", client_id: B, currency: "USD" },
    ],
    decisions: [decision(DA, A, "500", 10), decision(DB_, B, "600", 20)],
  });
  notifier = new FakeNotifier();
  deps = { db: new SupabaseDb(sb as never), notifier: notifier as never, approverIds: new Set([String(LEVI)]) };
});

const row = (id: string) => sb.tables["decisions"]!.find((d) => d["id"] === id)!;

describe("approval webhook (dry run)", () => {
  it("Approve records the choice, who made it, and edits the message", async () => {
    await handleTelegramUpdate(click(`a:${DA}`), deps);
    expect(row(DA)).toMatchObject({ status: "approved", decided_by: "@levi (111)" });
    expect(notifier.edits[0]!.html).toMatch(/Approved.*nothing changed in Meta/);
    expect(row(DB_)["status"]).toBe("pending");
  });

  it("only allowed approvers can click", async () => {
    await handleTelegramUpdate(click(`a:${DA}`, { from: 999 }), deps);
    expect(row(DA)["status"]).toBe("pending");
    expect(notifier.answers[0]!.text).toMatch(/not allowed/);
  });

  it("a button only works on the exact message and chat it was sent to", async () => {
    // B's decision id clicked from A's chat/message: refused.
    await handleTelegramUpdate(click(`a:${DB_}`, { chat: "500", msg: 10 }), deps);
    expect(row(DB_)["status"]).toBe("pending");
    // Right chat, wrong message.
    await handleTelegramUpdate(click(`a:${DA}`, { chat: "500", msg: 11 }), deps);
    expect(row(DA)["status"]).toBe("pending");
  });

  it("a decision can only be decided once", async () => {
    await handleTelegramUpdate(click(`a:${DA}`), deps);
    await handleTelegramUpdate(click(`r:${DA}`), deps);
    expect(row(DA)["status"]).toBe("approved");
    expect(notifier.answers.at(-1)!.text).toMatch(/Already approved/);
  });

  it("expired decisions can't be approved", async () => {
    row(DA)["status"] = "expired";
    await handleTelegramUpdate(click(`a:${DA}`), deps);
    expect(row(DA)["status"]).toBe("expired");
  });

  it("Reject asks for a reason and saves the reply on that decision only", async () => {
    await handleTelegramUpdate(click(`r:${DA}`), deps);
    expect(row(DA)["status"]).toBe("rejected");
    const prompt = notifier.sent.find((m) => /Why not/.test(m.html))!;
    expect(row(DA)["reject_prompt_message_id"]).toBe(prompt.messageId);

    await handleTelegramUpdate({ message: { message_id: 77, chat: { id: 500 }, from: { id: LEVI }, text: "Ad is new, give it time", reply_to_message: { message_id: prompt.messageId } } }, deps);
    expect(row(DA)["reject_reason"]).toBe("Ad is new, give it time");
    expect(row(DB_)["reject_reason"]).toBeUndefined();
  });

  it("garbage callback data is ignored", async () => {
    await handleTelegramUpdate(click("a:not-a-uuid"), deps);
    await handleTelegramUpdate(click(`x:${DA}`), deps);
    expect(row(DA)["status"]).toBe("pending");
  });
});

describe("Claude can explain or downgrade, never decide", () => {
  const item = (index: number, action: "pause" | "budget_up" = "pause"): CandidateForReview => ({
    index,
    account: { id: "acc-a" } as never,
    candidate: { level: "ad", object_id: `ad${index}`, name: `Ad ${index}`, rule: "low_ctr", action, current_value: null, proposed_value: null, facts: {}, also_triggered: [], summary: "rule summary" },
  });

  it("watch verdict downgrades to a note; keep keeps the rule's action", () => {
    const rows = toDecisionInputs([item(0), item(1)], { briefing: null, reviews: [
      { index: 0, verdict: "watch", reasoning: "Purchases under-reported.", est_impact: "", copy_angles: [] },
      { index: 1, verdict: "keep", reasoning: "Clear loser.", est_impact: "Saves X", copy_angles: [] },
    ] }, "run1");
    expect(rows[0]).toMatchObject({ action: "watch", original_action: "pause", status: "noted" });
    expect(rows[1]).toMatchObject({ action: "pause", status: "pending", reasoning: "Clear loser." });
  });

  it("without Claude, the rule's own summary is used and the decision stands", () => {
    const rows = toDecisionInputs([item(0)], null, "run1");
    expect(rows[0]).toMatchObject({ action: "pause", status: "pending", reasoning: "rule summary" });
  });

  it("reviews for decisions that don't exist, duplicates, or junk are dropped", () => {
    const out = sanitizeReviews([
      { index: 5, verdict: "keep", reasoning: "invented decision" },
      { index: 0, verdict: "upgrade", reasoning: "ok" },
      { index: 0, verdict: "watch", reasoning: "dup" },
      { index: 1, verdict: "keep", reasoning: "" },
      "nonsense",
    ], 2);
    expect(out).toEqual([{ index: 0, verdict: "keep", reasoning: "ok", est_impact: "", copy_angles: [] }]);
  });
});
