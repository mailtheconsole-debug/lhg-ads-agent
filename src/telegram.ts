// Telegram Bot API: reports, decision messages with inline Approve / Reject
// buttons, and the edits and replies the webhook needs.

import type { FetchFn } from "./meta";
import { chunkMessage } from "./report";

export interface Button {
  text: string;
  data: string; // callback_data, max 64 bytes
}

export interface Notifier {
  send(chatId: string, html: string): Promise<void>;
  /** Sends one message with inline buttons; returns its message_id. */
  sendWithButtons(chatId: string, html: string, buttons: Button[][]): Promise<number>;
  /** Replaces a message's text and removes its buttons. */
  editMessage(chatId: string, messageId: number, html: string): Promise<void>;
  answerCallback(callbackQueryId: string, text: string): Promise<void>;
  /** Sends a message that opens a reply box; returns its message_id. */
  sendForceReply(chatId: string, html: string): Promise<number>;
}

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly botToken: string,
    // Wrapped, not `fetch` itself: Workers throw "Illegal invocation" when
    // fetch is called as a method of another object.
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {}

  private async call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await this.fetchFn(`https://api.telegram.org/bot${this.botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    if (!res.ok || json.ok === false) {
      // The URL contains the bot token, so never include it in errors.
      throw new Error(`Telegram ${method} failed: ${json.description ?? `HTTP ${res.status}`}`);
    }
    return json.result as T;
  }

  async send(chatId: string, html: string): Promise<void> {
    for (const chunk of chunkMessage(html)) {
      await this.call("sendMessage", { chat_id: chatId, text: chunk, parse_mode: "HTML", disable_web_page_preview: true });
    }
  }

  async sendWithButtons(chatId: string, html: string, buttons: Button[][]): Promise<number> {
    const msg = await this.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId,
      text: html.slice(0, 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) },
    });
    return msg.message_id;
  }

  async editMessage(chatId: string, messageId: number, html: string): Promise<void> {
    await this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text: html.slice(0, 4000),
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [] },
    });
  }

  async answerCallback(callbackQueryId: string, text: string): Promise<void> {
    await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text: text.slice(0, 200) });
  }

  async sendForceReply(chatId: string, html: string): Promise<number> {
    const msg = await this.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId,
      text: html,
      parse_mode: "HTML",
      reply_markup: { force_reply: true, input_field_placeholder: "Reason (optional)" },
    });
    return msg.message_id;
  }
}
