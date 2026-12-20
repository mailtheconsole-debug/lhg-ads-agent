// Claude writes the plain-English analysis. It only reads numbers we give it;
// it never sets thresholds and has no tools that touch campaigns.

import Anthropic from "@anthropic-ai/sdk";
import type { AccountSummary, AdLine } from "./report";

export interface Analyst {
  analyze(input: { clientName: string; businessType: string | null; date: string; accounts: AccountSummary[] }): Promise<string | null>;
}

const SYSTEM_PROMPT = `You are the analyst inside a Meta ads reporting tool run by a performance marketing agency. Each morning you get yesterday, last-3-day and last-7-day numbers for one client's ad accounts, and you write the briefing the account owner reads on their phone in Telegram before deciding what to do.

The owner makes fast calls from early signals (hook rate, link CTR, CPC) before purchases or leads come in, so explain what those signals say, then what conversions confirm or contradict.

How to write it:
- Use only the numbers provided. Never invent figures.
- Never invent thresholds or industry benchmarks. Judge against the account targets when they are given. When a target is missing, describe direction and size of change (for example "CTR fell from 1.4% to 0.9% over the week") without calling it good or bad.
- hook_rate and hold_rate are fractions (0.25 = 25%); ctr is already a percent. Video metrics are null for image ads: say nothing about hooks for those.
- This report is read-only. Do not say you will change anything. You may name the ads that look worth a closer look and why.
- Plain text only: no Markdown, no asterisks, no tables. Short paragraphs or lines starting with "- ". Put money in the account's currency code. Keep it under 250 words per account, and lead with what matters most.`;

function slimAd(a: AdLine) {
  const pick = (s: AdLine["d7"] | undefined) =>
    s && {
      spend: round(s.spend), impressions: s.impressions, frequency: round(s.frequency),
      link_clicks: s.clicks, ctr: round(s.ctr), cpc: round(s.cpc),
      hook_rate: round(s.hook_rate, 3), hold_rate: round(s.hold_rate, 3),
      conversions: s.conversions, cpa: round(s.cpa), roas: round(s.roas),
    };
  return { name: a.name, status: a.status, yesterday: pick(a.d1), last_3d: pick(a.d3), last_7d: pick(a.d7) };
}

function round(v: number | null, dp = 2): number | null {
  return v === null || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp;
}

export function buildAnalystInput(input: Parameters<Analyst["analyze"]>[0]): string {
  const payload = {
    client: input.clientName,
    business_type: input.businessType,
    report_date: input.date,
    accounts: input.accounts
      .filter((s) => !s.error)
      .map((s) => ({
        name: s.account.name ?? s.account.meta_account_id,
        currency: s.account.currency,
        objective: s.account.objective,
        targets: {
          cpa: s.account.target_cpa, cpc: s.account.target_cpc, ctr_percent: s.account.target_ctr,
          hook_rate: s.account.target_hook_rate, roas: s.account.target_roas,
        },
        totals_yesterday: s.yesterday,
        totals_last_7d: s.last7d,
        // Cap the ad list to the 40 biggest spenders to keep the prompt small.
        ads: [...s.ads].sort((a, b) => b.d7.spend - a.d7.spend).slice(0, 40).map(slimAd),
      })),
  };
  return `Here is today's data as JSON. Write the briefing.\n\n${JSON.stringify(payload)}`;
}

export class ClaudeAnalyst implements Analyst {
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model = "claude-opus-5-5") {
    this.client = new Anthropic({ apiKey });
  }

  async analyze(input: Parameters<Analyst["analyze"]>[0]): Promise<string | null> {
    if (!input.accounts.some((a) => !a.error && a.ads.length > 0)) return null;

    const response = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: 16000,
      output_config: { effort: "medium" },
      // If a safety classifier declines, the API retries on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildAnalystInput(input) }],
    });

    if (response.stop_reason === "refusal") return null;
    const text = response.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n")
      .trim();
    return text || null;
  }
}
