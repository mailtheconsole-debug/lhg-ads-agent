// One client's daily run. Everything here is scoped to a single client:
// its own ClientDb, its own decrypted Meta token, its own Telegram chat.
// Errors are caught per account and per client so nothing leaks across.

import type { Analyst } from "./analyst";
import { decryptSecret } from "./crypto";
import type { Db } from "./db";
import { MetaClient } from "./meta";
import { toSnapshot } from "./metrics";
import { formatReport, summarizeAccount, type AccountSummary } from "./report";
import type { Notifier } from "./telegram";
import type { AccountRow, DateRange, Level, SnapshotInput } from "./types";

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
  error?: string;
}

const LEVELS: Level[] = ["campaign", "adset", "ad"];
const RANGES: DateRange[] = ["yesterday", "last_3d", "last_7d"];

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

export async function collectAccount(meta: MetaClient, account: AccountRow): Promise<SnapshotInput[]> {
  const out: SnapshotInput[] = [];
  for (const level of LEVELS) {
    const objects = new Map((await meta.getObjects(account.meta_account_id, level)).map((o) => [o.id, o]));
    for (const range of RANGES) {
      const rows = await meta.getInsights(account.meta_account_id, level, range);
      for (const row of rows) {
        const id = level === "ad" ? row.ad_id : level === "adset" ? row.adset_id : row.campaign_id;
        const snap = toSnapshot(row, {
          accountId: account.id,
          level,
          range,
          objective: account.objective,
          currency: account.currency,
          object: id ? objects.get(id) : undefined,
        });
        if (snap) out.push(snap);
      }
    }
  }
  return out;
}

export async function runClient(deps: RunDeps, clientId: string): Promise<RunResult> {
  const cdb = deps.db.forClient(clientId);
  const client = await cdb.getClient();
  if (!client || client.status !== "active") {
    return { clientId, status: "skipped", accounts: 0, snapshots: 0 };
  }

  const runId = await cdb.startRun();
  const date = lagosYesterday((deps.now ?? (() => new Date()))());
  let snapshotCount = 0;

  try {
    if (!client.meta_token_encrypted) throw new Error("Client has no Meta token stored");
    const token = await decryptSecret(client.meta_token_encrypted, deps.encryptionKey);
    const meta = deps.makeMeta(token);
    const accounts = await cdb.getAccounts();

    const summaries: AccountSummary[] = [];
    for (const account of accounts) {
      try {
        const snaps = await collectAccount(meta, account);
        await cdb.upsertSnapshots(snaps);
        snapshotCount += snaps.length;
        summaries.push(summarizeAccount(account, snaps));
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

    let analysis: string | null = null;
    if (deps.analyst) {
      try {
        analysis = await deps.analyst.analyze({ clientName: client.name, businessType: client.business_type, date, accounts: summaries });
      } catch (e) {
        console.error(`client ${clientId} analysis failed: ${safeMessage(e)}`);
      }
    }

    const chatId = client.telegram_chat_id ?? deps.adminChatId;
    if (chatId) await deps.notifier.send(chatId, formatReport(client, date, summaries, analysis));

    const failed = summaries.filter((s) => s.error).length;
    const status = accounts.length > 0 && failed === accounts.length ? "failed" : failed > 0 ? "partial" : "ok";
    await cdb.finishRun(runId, status, null, { date, accounts: accounts.length, failed, snapshots: snapshotCount, analysis: analysis !== null });
    return { clientId, status, accounts: accounts.length, snapshots: snapshotCount };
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
