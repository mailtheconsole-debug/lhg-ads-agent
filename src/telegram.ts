// Telegram Bot API. Phase 1 only sends messages; no approval buttons yet.

import type { FetchFn } from "./meta";
import { chunkMessage } from "./report";

export interface Notifier {
  send(chatId: string, html: string): Promise<void>;
}

export class TelegramNotifier implements Notifier {
  constructor(
    private readonly botToken: string,
    // Wrapped, not `fetch` itself: Workers throw "Illegal invocation" when
    // fetch is called as a method of another object.
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {}

  async send(chatId: string, html: string): Promise<void> {
    for (const chunk of chunkMessage(html)) {
      const res = await this.fetchFn(`https://api.telegram.org/bot${this.botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: chunk, parse_mode: "HTML", disable_web_page_preview: true }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { description?: string };
        // The URL contains the bot token, so never include it in errors.
        throw new Error(`Telegram send failed: ${body.description ?? `HTTP ${res.status}`}`);
      }
    }
  }
}
