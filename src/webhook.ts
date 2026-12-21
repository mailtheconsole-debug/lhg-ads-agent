// Telegram webhook: Approve / Reject button clicks and reject reasons.
//
// Phase 2 is a dry run: a click only records the choice. This module has no
// Meta client, so it cannot change a campaign even by mistake.

import type { Db } from "./db";
import { escapeHtml, formatDecision } from "./report";
import type { Notifier } from "./telegram";

export interface WebhookDeps {
  db: Db;
  notifier: Notifier;
  /** Telegram user ids allowed to approve (Levi, in levi_approves mode). */
  approverIds: Set<string>;
}

interface TgUser { id: number; username?: string; first_name?: string }
interface TgMessage { message_id: number; chat: { id: number }; from?: TgUser; text?: string; reply_to_message?: { message_id: number } }
interface TgUpdate {
  callback_query?: { id: string; from: TgUser; data?: string; message?: TgMessage };
  message?: TgMessage;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const who = (u: TgUser) => (u.username ? `@${u.username}` : u.first_name ?? String(u.id));

export async function handleTelegramUpdate(update: TgUpdate, deps: WebhookDeps): Promise<void> {
  if (update.callback_query) return handleCallback(update.callback_query, deps);
  if (update.message?.reply_to_message && update.message.text) return handleReply(update.message, deps);
}

async function handleCallback(cb: NonNullable<TgUpdate["callback_query"]>, deps: WebhookDeps): Promise<void> {
  const answer = (text: string) => deps.notifier.answerCallback(cb.id, text).catch(() => {});
  const m = /^([ar]):([0-9a-f-]{36})$/i.exec(cb.data ?? "");
  if (!m || !cb.message) return answer("Unknown button.");
  const choice = m[1] === "a" ? "approved" : "rejected";
  const decisionId = m[2]!;
  const chatId = String(cb.message.chat.id);

  if (!deps.approverIds.has(String(cb.from.id))) return answer("You're not allowed to approve decisions.");

  const clientId = await deps.db.findDecisionClientId(decisionId);
  if (!clientId) return answer("Decision not found.");
  const cdb = deps.db.forClient(clientId);
  const decision = await cdb.getDecision(decisionId);
  // The button must be on the exact message we sent for this decision.
  if (!decision || decision.telegram_chat_id !== chatId || decision.telegram_message_id !== cb.message.message_id) {
    return answer("This button doesn't match a decision in this chat.");
  }

  if (decision.status !== "pending") {
    return answer(decision.status === "expired" ? "Expired: a newer report replaced this. Check today's." : `Already ${decision.status}.`);
  }

  const updated = await cdb.recordChoice(decisionId, choice, `${who(cb.from)} (${cb.from.id})`);
  if (!updated) return answer("Already handled.");

  const accounts = await cdb.getAccounts();
  const currency = accounts.find((a) => a.id === updated.account_id)?.currency ?? null;
  const isFlag = updated.action === "flag";
  const status =
    choice === "approved"
      ? isFlag ? `✅ <b>Agreed</b> by ${escapeHtml(who(cb.from))}` : `✅ <b>Approved</b> by ${escapeHtml(who(cb.from))}. Dry run: nothing changed in Meta.`
      : isFlag ? `❌ <b>Disagreed</b> by ${escapeHtml(who(cb.from))}` : `❌ <b>Rejected</b> by ${escapeHtml(who(cb.from))}`;
  await deps.notifier.editMessage(chatId, cb.message.message_id, formatDecision(updated, currency, status)).catch(() => {});

  if (choice === "rejected") {
    const promptId = await deps.notifier
      .sendForceReply(chatId, `Why not <b>${escapeHtml(updated.object_name ?? updated.object_id)}</b>? Reply to this message with a reason (optional). It helps tune the rules.`)
      .catch(() => null);
    if (promptId !== null) await cdb.setRejectPrompt(decisionId, promptId);
  }
  await answer(choice === "approved" ? (isFlag ? "Noted." : "Approved (dry run, nothing changed).") : "Rejected.");
}

async function handleReply(msg: TgMessage, deps: WebhookDeps): Promise<void> {
  if (!msg.from || !deps.approverIds.has(String(msg.from.id))) return;
  const chatId = String(msg.chat.id);
  const hit = await deps.db.findRejectPrompt(chatId, msg.reply_to_message!.message_id);
  if (!hit) return;
  await deps.db.forClient(hit.clientId).setRejectReason(hit.decisionId, msg.text!);
  await deps.notifier.send(chatId, "Thanks, reason saved.").catch(() => {});
}
