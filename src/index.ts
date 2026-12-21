// Cloudflare Worker entry.
// - scheduled: daily cron enqueues one job per active client
// - queue: processes exactly one client per invocation
// - fetch: health check, admin-only manual trigger, Telegram button webhook

import { ClaudeAnalyst } from "./analyst";
import { makeSupabase, SupabaseDb } from "./db";
import { MetaClient } from "./meta";
import { runClient, type RunDeps } from "./run";
import { TelegramNotifier } from "./telegram";
import type { ClientJob, Env } from "./types";
import { handleTelegramUpdate, timingSafeEqual } from "./webhook";

function makeDeps(env: Env): RunDeps {
  return {
    db: new SupabaseDb(makeSupabase(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY)),
    makeMeta: (token) => new MetaClient(token, env.META_API_VERSION ?? "v26.0"),
    analyst: env.ANTHROPIC_API_KEY ? new ClaudeAnalyst(env.ANTHROPIC_API_KEY, env.CLAUDE_MODEL ?? "claude-opus-5-5") : null,
    notifier: new TelegramNotifier(env.TELEGRAM_BOT_TOKEN),
    encryptionKey: env.ENCRYPTION_KEY,
    adminChatId: env.TELEGRAM_ADMIN_CHAT_ID,
  };
}

async function enqueueAll(env: Env): Promise<number> {
  const db = new SupabaseDb(makeSupabase(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY));
  const ids = await db.listActiveClientIds();
  for (let i = 0; i < ids.length; i += 100) {
    await env.CLIENT_QUEUE.sendBatch(ids.slice(i, i + 100).map((clientId) => ({ body: { clientId } })));
  }
  return ids.length;
}

/** Telegram user ids allowed to press Approve/Reject. Defaults to the admin chat (a private chat's id is the user's id). */
function approverIds(env: Env): Set<string> {
  const raw = env.TELEGRAM_APPROVER_IDS ?? env.TELEGRAM_ADMIN_CHAT_ID ?? "";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

export default {
  async scheduled(_controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const n = await enqueueAll(env);
    console.log(`cron: enqueued ${n} client(s)`);
  },

  async queue(batch: MessageBatch<ClientJob>, env: Env): Promise<void> {
    const deps = makeDeps(env);
    for (const msg of batch.messages) {
      try {
        const result = await runClient(deps, msg.body.clientId);
        console.log(`client ${result.clientId}: ${result.status}, ${result.snapshots} snapshots`);
        msg.ack(); // runClient handles and reports its own failures; don't resend reports
      } catch (e) {
        // Only infrastructure errors (e.g. DB unreachable before the run started) land here.
        console.error(`client ${msg.body.clientId}: unexpected error: ${e instanceof Error ? e.message : String(e)}`);
        msg.retry();
      }
    }
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");

    if (url.pathname === "/run" && req.method === "POST") {
      const auth = req.headers.get("authorization") ?? "";
      if (!env.ADMIN_TOKEN || !timingSafeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) {
        return new Response("unauthorized", { status: 401 });
      }
      const clientId = url.searchParams.get("client_id");
      if (clientId) {
        await env.CLIENT_QUEUE.send({ clientId });
        return Response.json({ enqueued: 1 });
      }
      return Response.json({ enqueued: await enqueueAll(env) });
    }

    if (url.pathname === "/telegram" && req.method === "POST") {
      const secret = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
      if (!env.TELEGRAM_WEBHOOK_SECRET || !timingSafeEqual(secret, env.TELEGRAM_WEBHOOK_SECRET)) {
        return new Response("unauthorized", { status: 401 });
      }
      try {
        const update = await req.json();
        const deps = makeDeps(env);
        await handleTelegramUpdate(update as Parameters<typeof handleTelegramUpdate>[0], {
          db: deps.db,
          notifier: deps.notifier,
          approverIds: approverIds(env),
        });
      } catch (e) {
        console.error(`telegram webhook: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Always 200 so Telegram does not retry the same update forever.
      return new Response("ok");
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env, ClientJob>;
