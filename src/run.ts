// One client's daily run. Everything here is scoped to a single client:
// its own ClientDb, its own decrypted Meta token, its own Telegram chat.
// Errors are caught per account and per client so nothing leaks across.

import type { Analyst, AnalystResult, CandidateForReview } from "./analyst";
import { decryptSecret } from "./crypto";
import type { ClientDb, Db } from "./db";
import { MetaClient, type MetaObject } from "./meta";
import { toSnapshot } from "./metrics";
import { decisionButtons, formatDecision, formatReport, formatWatchList, summarizeAccount, type AccountSummary } from "./report";
import { evaluateAccount, resolveRules, type RuleInput } from "./rules";
import type { Notifier } from "./telegram";
import type { AccountRow, ClientRow, DateRange, DecisionInput, DecisionRow, Level, SnapshotInput } from "./types";

export interface RunDeps {
  db: Db;
  makeMeta: (token: string) => MetaClient;
  analyst: Analyst | null;
  notifier: Notifier;
  encryptionKey: string;
  adminChatId?: string;
  now?: () => Date;
}

export interface RunResult {
  clientId: string;
  status: "skipped" | "ok" | "partial" | "failed";
  accounts: number;
  snapshots: number;
  decisions?: number;
  error?: string;
}

const LEVELS: Level[] = ["campaign", "adset", "ad"];
const RANGES: DateRange[] = ["yesterday", "last_3d", "last_7d"];
const RULE_LEVELS: ("ad" | "adset")[] = ["adset", "ad"];
const MAX_DECISION_MESSAGES = 20;

/** Yesterday's date in Africa/Lagos (UTC+1, no DST). */
export function lagosYesterday(now: Date): string {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);
  lagos.setUTCDate(lagos.getUTCDate() - 1);
  return lagos.toISOString().slice(0, 10);
}

function safeMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  // Belt and braces: scrub anything that looks like a token.
  return msg.replace(/(access_token=)[^&\s]+/gi, "$1[redacted]").replace(/bot\d+:[\w-]+/g, "bot[redacted]").slice(0, 500);
}

export interface Collected {
  snaps: SnapshotInput[];
  /** Ad and ad set rows, one per object per day, last 30 days. */
  daily: SnapshotInput[];
  objects: Record<Level, Map<string, MetaObject>>;
}

const idFor = (row: { ad_id?: string; adset_id?: string; campaign_id?: string }, level: Level) =>
  level === "ad" ? row.ad_id : level === "adset" ? row.adset_id : row.campaign_id;

export async function collectAccount(meta: MetaClient, account: AccountRow): Promise<Collected> {
  const snaps: SnapshotInput[] = [];
  const daily: SnapshotInput[] = [];
  const objects = {} as Collected["objects"];
  const opts = (level: Level, range: DateRange, object?: MetaObject) => ({
    accountId: account.id, level, range, objective: account.objective, currency: account.currency, object,
  });

  for (const level of LEVELS) {
    objects[level] = new Map((await meta.getObjects(account.meta_account_id, level)).map((o) => [o.id, o]));
    for (const range of RANGES) {
      for (const row of await meta.getInsights(account.meta_account_id, level, range)) {
        const id = idFor(row, level);
        const snap = toSnapshot(row, opts(level, range, id ? objects[level].get(id) : undefined));
        if (snap) snaps.push(snap);
      }
    }
  }
  for (const level of RULE_LEVELS) {
    for (const row of await meta.getDailyInsights(account.meta_account_id, level)) {
      const id = idFor(row, level);
      // Stored as 1-day windows ("yesterday" range) dated by their own day.
      const snap = toSnapshot(row, opts(level, "yesterday", id ? objects[level].get(id) : undefined));
      if (snap) daily.push(snap);
    }
  }
  return { snaps, daily, objects };
}

export function buildRuleInputs(c: Collected, changes: Map<string, Date>): RuleInput[] {
  const inputs: RuleInput[] = [];
  for (const level of RULE_LEVELS) {
    const w = (range: DateRange) => new Map(c.snaps.filter((s) => s.level === level && s.date_range === range).map((s) => [s.object_id, s]));
    const w7 = w("last_7d");
    const w3 = w("last_3d");
    for (const [id, obj] of c.objects[level]) {
      const s7 = w7.get(id);
      if (!s7) continue; // no delivery in 7 days: nothing to judge
      inputs.push({
        level,
        object_id: id,
        name: obj.name ?? s7.object_name ?? id,
        parent_id: level === "ad" ? obj.adset_id ?? null : null,
        status: obj.effective_status ?? null,
        budget: s7.budget,
        w7: s7,
        w3: w3.get(id),
        daily: c.daily.filter((d) => d.level === level && d.object_id === id).sort((a, b) => a.date.localeCompare(b.date)),
        last_changed_at: changes.get(id) ?? null,
      });
    }
  }
  return inputs;
}

/** Turns rule candidates + Claude's reviews into decision rows. Rules decide; Claude can only downgrade. */
export function toDecisionInputs(items: CandidateForReview[], analysis: AnalystResult | null, runId: string): DecisionInput[] {
  const reviews = new Map((analysis?.reviews ?? []).map((r) => [r.index, r]));
  return items.map((it) => {
    const c = it.candidate;
    const rv = reviews.get(it.index);
    const watch = rv?.verdict === "watch";
    return {
      account_id: it.account.id,
      run_id: runId,
      level: c.level,
      object_id: c.object_id,
      object_name: c.name,
      rule_triggered: c.rule,
      action: watch ? "watch" : c.action,
      original_action: c.action,
      current_value: c.current_value,
      proposed_value: c.proposed_value,
      facts: c.facts,
      also_triggered: c.also_triggered,
      reasoning: rv?.reasoning ?? c.summary,
      est_impact: rv?.est_impact || null,
      copy_angles: rv?.copy_angles.length ? rv.copy_angles : null,
      status: watch ? "noted" : "pending",
    };
  });
}

async function sendDecisions(
  cdb: ClientDb,
  notifier: Notifier,
  chatId: string,
  decisions: DecisionRow[],
  accounts: AccountRow[],
  learning: number,
  lowData: number,
): Promise<void> {
  const currency = (accountId: string) => accounts.find((a) => a.id === accountId)?.currency ?? null;
  const pending = decisions.filter((d) => d.status === "pending");
  const shown = pending.slice(0, MAX_DECISION_MESSAGES);
  for (const d of shown) {
    const messageId = await notifier.sendWithButtons(chatId, formatDecision(d, currency(d.account_id)), decisionButtons(d));
    await cdb.setDecisionMessage(d.id, chatId, messageId);
  }
  const watch = formatWatchList(decisions.filter((d) => d.status === "noted"), learning, lowData, pending.length - shown.length);
  if (watch) await notifier.send(chatId, watch);
}

export async function runClient(deps: RunDeps, clientId: string): Promise<RunResult> {
  const cdb = deps.db.forClient(clientId);
  const client: ClientRow | null = await cdb.getClient();
  if (!client || client.status !== "active") {
    return { clientId, status: "skipped", accounts: 0, snapshots: 0 };
  }

  const runId = await cdb.startRun();
  const now = (deps.now ?? (() => new Date()))();
  const date = lagosYesterday(now);
  let snapshotCount = 0;

  try {
    if (!client.meta_token_encrypted) throw new Error("Client has no Meta token stored");
    const token = await decryptSecret(client.meta_token_encrypted, deps.encryptionKey);
    const meta = deps.makeMeta(token);
    const accounts = await cdb.getAccounts();
    const overrides = await cdb.getRuleOverrides();
    const changes = await cdb.getRecentChanges(7);

    const summaries: AccountSummary[] = [];
    const review: CandidateForReview[] = [];
    let learning = 0;
    let lowData = 0;

    for (const account of accounts) {
      try {
        const collected = await collectAccount(meta, account);
        await cdb.upsertSnapshots([...collected.snaps, ...collected.daily]);
        snapshotCount += collected.snaps.length + collected.daily.length;
        const summary = summarizeAccount(account, collected.snaps);
        summaries.push(summary);

        const cfg = resolveRules(overrides, account.id);
        const res = evaluateAccount(buildRuleInputs(collected, changes), account, cfg, now);
        learning += res.learning;
        lowData += res.lowData;
        const byId = (range: DateRange) => new Map(collected.snaps.filter((s) => s.date_range === range).map((s) => [`${s.level}:${s.object_id}`, s]));
        const [s7, s3, s1] = [byId("last_7d"), byId("last_3d"), byId("yesterday")];
        for (const c of res.candidates) {
          const k = `${c.level}:${c.object_id}`;
          review.push({ index: review.length, account, candidate: c, w7: s7.get(k), w3: s3.get(k), d1: s1.get(k) });
        }
      } catch (e) {
        console.error(`client ${clientId} account ${account.meta_account_id}: ${safeMessage(e)}`);
        summaries.push({
          account,
          yesterday: { spend: 0, impressions: 0, clicks: 0, conversions: 0, ctr: null, cpc: null, cpa: null },
          last7d: { spend: 0, impressions: 0, clicks: 0, conversions: 0, ctr: null, cpc: null, cpa: null },
          winners: [], burners: [], ads: [],
          error: safeMessage(e),
        });
      }
    }

    let analysis: AnalystResult | null = null;
    if (deps.analyst) {
      try {
        analysis = await deps.analyst.analyze({ clientName: client.name, businessType: client.business_type, date, accounts: summaries, candidates: review });
      } catch (e) {
        console.error(`client ${clientId} analysis failed: ${safeMessage(e)}`);
      }
    }

    // Today's decisions replace yesterday's unanswered ones.
    await cdb.expirePendingDecisions();
    const decisions = await cdb.insertDecisions(toDecisionInputs(review, analysis, runId));

    const chatId = client.telegram_chat_id ?? deps.adminChatId;
    if (chatId) {
      await deps.notifier.send(chatId, formatReport(client, date, summaries, analysis?.briefing ?? null));
      await sendDecisions(cdb, deps.notifier, chatId, decisions, accounts, learning, lowData);
    }

    const failed = summaries.filter((s) => s.error).length;
    const status = accounts.length > 0 && failed === accounts.length ? "failed" : failed > 0 ? "partial" : "ok";
    await cdb.finishRun(runId, status, null, {
      date, accounts: accounts.length, failed, snapshots: snapshotCount,
      analysis: analysis !== null, decisions: decisions.length,
      pending: decisions.filter((d) => d.status === "pending").length, learning, low_data: lowData,
    });
    return { clientId, status, accounts: accounts.length, snapshots: snapshotCount, decisions: decisions.length };
  } catch (e) {
    const msg = safeMessage(e);
    console.error(`client ${clientId} run failed: ${msg}`);
    await cdb.finishRun(runId, "failed", msg, { date, snapshots: snapshotCount }).catch(() => {});
    if (deps.adminChatId) {
      await deps.notifier
        .send(deps.adminChatId, `⚠️ Daily run failed for <b>${client.name.replace(/[<>&]/g, "")}</b>: ${msg.replace(/[<>&]/g, "")}`)
        .catch(() => {});
    }
    return { clientId, status: "failed", accounts: 0, snapshots: snapshotCount, error: msg };
  }
}
