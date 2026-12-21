// Claude writes the daily briefing and explains each rule decision.
// Rules decide. Claude never sets thresholds, never adds decisions, never
// upgrades one, and has no tools that touch campaigns. It may only downgrade
// a decision to "watch" with a reason, and drafts copy angles for creatives.

import Anthropic from "@anthropic-ai/sdk";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import type { AccountSummary, AdLine } from "./report";
import type { Candidate } from "./rules";

export interface CandidateForReview {
  index: number;
  account: AccountSummary["account"];
  candidate: Candidate;
  w7?: AdLine["d7"];
  w3?: AdLine["d7"];
  d1?: AdLine["d7"];
}

export interface Review {
  index: number;
  verdict: "keep" | "watch";
  reasoning: string;
  est_impact: string;
  copy_angles: string[];
}

export interface AnalystInput {
  clientName: string;
  businessType: string | null;
  date: string;
  accounts: AccountSummary[];
  candidates: CandidateForReview[];
}

export interface AnalystResult {
  briefing: string | null;
  reviews: Review[];
}

export interface Analyst {
  analyze(input: AnalystInput): Promise<AnalystResult | null>;
}

const SYSTEM_PROMPT = `You are the analyst inside a Meta ads tool run by a performance marketing agency. Each morning you get yesterday, last-3-day and last-7-day numbers for one client's ad accounts, plus the decisions a fixed rules engine proposed. You write two things: a short briefing the owner reads on their phone in Telegram, and an explanation for each proposed decision.

The owner makes fast calls from early signals (hook rate, link CTR, CPC) before purchases come in, so explain what those signals say, then what conversions confirm or contradict.

Ground rules:
- Use only the numbers provided. Never invent figures, thresholds or industry benchmarks. Judge against the account targets when given; when a target is missing, describe direction and size of change without calling it good or bad.
- hook_rate and hold_rate are fractions (0.25 = 25%); ctr is already a percent. Video metrics are null for image ads: say nothing about hooks for those.
- Read each account's analyst_notes. They carry facts the numbers can't show, such as purchases Meta fails to attribute.
- Nothing changes in the ad account unless the owner approves. Never say you will change anything.

Briefing: plain text only, no Markdown, no asterisks, no tables. Short paragraphs or lines starting with "- ". Money in the account's currency code. Under 200 words per account; lead with what matters most. Don't repeat each decision in full, since each one is sent as its own message.

Decisions: the rules engine decided each one; you explain it. For every decision return:
- verdict: "keep", or "watch" only when the provided data clearly argues against acting now (for example, the analyst_notes say purchases are under-reported and the ad's other signals are strong, or the latest day contradicts the 7-day trend). A "watch" must say exactly why. You cannot add decisions or make one stronger.
- reasoning: 2-4 plain sentences on why the rule fired and what the numbers show. Mention also_triggered rules if they matter.
- est_impact: one short sentence with a concrete estimate from the numbers (for example "Saves about NGN 2,500/day of spend with no purchases so far").
- copy_angles: for dead_hook and fatigue only, three distinct new hook or copy angles in one line each, written for this product and audience. Otherwise an empty list.`;

const OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["briefing", "decisions"],
  properties: {
    briefing: { type: "string" },
    decisions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["index", "verdict", "reasoning", "est_impact", "copy_angles"],
        properties: {
          index: { type: "integer" },
          verdict: { type: "string", enum: ["keep", "watch"] },
          reasoning: { type: "string" },
          est_impact: { type: "string" },
          copy_angles: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
} as const;

function round(v: number | null | undefined, dp = 2): number | null {
  return v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp;
}

function slimMetrics(s: AdLine["d7"] | undefined) {
  return (
    s && {
      spend: round(s.spend), impressions: s.impressions, frequency: round(s.frequency),
      link_clicks: s.clicks, ctr: round(s.ctr), cpc: round(s.cpc),
      hook_rate: round(s.hook_rate, 3), hold_rate: round(s.hold_rate, 3),
      conversions: s.conversions, cpa: round(s.cpa), roas: round(s.roas),
    }
  );
}

function slimAd(a: AdLine) {
  return { name: a.name, status: a.status, yesterday: slimMetrics(a.d1), last_3d: slimMetrics(a.d3), last_7d: slimMetrics(a.d7) };
}

export function buildAnalystInput(input: AnalystInput): string {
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
        analyst_notes: s.account.analyst_notes ?? null,
        targets: {
          cpa: s.account.target_cpa, cpc: s.account.target_cpc, ctr_percent: s.account.target_ctr,
          hook_rate: s.account.target_hook_rate, roas: s.account.target_roas,
        },
        totals_yesterday: s.yesterday,
        totals_last_7d: s.last7d,
        // Cap the ad list to the 40 biggest spenders to keep the prompt small.
        ads: [...s.ads].sort((a, b) => b.d7.spend - a.d7.spend).slice(0, 40).map(slimAd),
      })),
    proposed_decisions: input.candidates.map((c) => ({
      index: c.index,
      account: c.account.name ?? c.account.meta_account_id,
      level: c.candidate.level,
      object_name: c.candidate.name,
      rule: c.candidate.rule,
      action: c.candidate.action,
      current_value: c.candidate.current_value,
      proposed_value: c.candidate.proposed_value,
      rule_facts: c.candidate.facts,
      also_triggered: c.candidate.also_triggered,
      yesterday: slimMetrics(c.d1),
      last_3d: slimMetrics(c.w3),
      last_7d: slimMetrics(c.w7),
    })),
  };
  return `Here is today's data as JSON. Write the briefing and review every proposed decision.\n\n${JSON.stringify(payload)}`;
}

/** Keeps only well-formed reviews for real candidate indexes. */
export function sanitizeReviews(raw: unknown, candidateCount: number): Review[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: Review[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    const index = r?.["index"];
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= candidateCount || seen.has(index)) continue;
    const verdict = r["verdict"] === "watch" ? "watch" : "keep";
    const reasoning = typeof r["reasoning"] === "string" ? r["reasoning"].trim().slice(0, 1500) : "";
    if (!reasoning) continue;
    seen.add(index);
    out.push({
      index,
      verdict,
      reasoning,
      est_impact: typeof r["est_impact"] === "string" ? r["est_impact"].trim().slice(0, 300) : "",
      copy_angles: Array.isArray(r["copy_angles"]) ? (r["copy_angles"] as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 3).map((x) => x.slice(0, 300)) : [],
    });
  }
  return out;
}

export class ClaudeAnalyst implements Analyst {
  private readonly client: Anthropic;

  constructor(apiKey: string, private readonly model = "claude-opus-5-5") {
    this.client = new Anthropic({ apiKey });
  }

  async analyze(input: AnalystInput): Promise<AnalystResult | null> {
    const hasData = input.accounts.some((a) => !a.error && a.ads.length > 0);
    if (!hasData && input.candidates.length === 0) return null;

    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      output_config: { effort: "medium", format: betaJSONSchemaOutputFormat(OUTPUT_SCHEMA) },
      // If a safety classifier declines, the API retries on a fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildAnalystInput(input) }],
    });

    if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") return null;
    const out = response.parsed_output as { briefing?: unknown; decisions?: unknown } | null;
    if (!out) return null;
    const briefing = typeof out.briefing === "string" && out.briefing.trim() ? out.briefing.trim() : null;
    return { briefing, reviews: sanitizeReviews(out.decisions, input.candidates.length) };
  }
}
