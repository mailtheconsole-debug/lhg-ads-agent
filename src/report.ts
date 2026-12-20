// Deterministic report building: totals, rankings and Telegram formatting.
// No API calls. Rankings are sorts, not thresholds (rules arrive in Phase 2).

import type { AccountRow, ClientRow, DateRange, SnapshotInput } from "./types";

export interface Totals {
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  ctr: number | null; // percent
  cpc: number | null;
  cpa: number | null;
}

export interface AdLine {
  object_id: string;
  name: string;
  status: string | null;
  d7: SnapshotInput;
  d3?: SnapshotInput;
  d1?: SnapshotInput;
}

export interface AccountSummary {
  account: Pick<AccountRow, "id" | "meta_account_id" | "name" | "currency" | "objective" | "target_cpa" | "target_cpc" | "target_ctr" | "target_hook_rate" | "target_roas">;
  yesterday: Totals;
  last7d: Totals;
  winners: AdLine[];
  burners: AdLine[];
  ads: AdLine[];
  error?: string;
}

// Minimum data before an ad is ranked, matching the spec's early-signal floor.
const MIN_IMPRESSIONS_TO_RANK = 1000;

export function totals(rows: SnapshotInput[]): Totals {
  const t = rows.reduce(
    (a, r) => ({
      spend: a.spend + r.spend,
      impressions: a.impressions + r.impressions,
      clicks: a.clicks + r.clicks,
      conversions: a.conversions + r.conversions,
    }),
    { spend: 0, impressions: 0, clicks: 0, conversions: 0 },
  );
  return {
    ...t,
    ctr: t.impressions > 0 ? (t.clicks / t.impressions) * 100 : null,
    cpc: t.clicks > 0 ? t.spend / t.clicks : null,
    cpa: t.conversions > 0 ? t.spend / t.conversions : null,
  };
}

export function summarizeAccount(account: AccountSummary["account"], snaps: SnapshotInput[]): AccountSummary {
  // Account totals come from campaign level so spend is never double counted.
  const pick = (level: string, range: DateRange) => snaps.filter((s) => s.level === level && s.date_range === range);

  const byId = (range: DateRange) => new Map(pick("ad", range).map((s) => [s.object_id, s]));
  const d1 = byId("yesterday");
  const d3 = byId("last_3d");
  const ads: AdLine[] = pick("ad", "last_7d").map((s) => ({
    object_id: s.object_id,
    name: s.object_name ?? s.object_id,
    status: s.status,
    d7: s,
    d3: d3.get(s.object_id),
    d1: d1.get(s.object_id),
  }));

  const ranked = ads.filter((a) => a.d7.impressions >= MIN_IMPRESSIONS_TO_RANK);
  // Winners: ads that converted, cheapest CPA first. Before any conversions
  // exist, fall back to link CTR, but only from the better half of ads so
  // an ad is never both a "winner" and the worst performer.
  const converting = ranked.filter((a) => a.d7.conversions > 0);
  const winners =
    converting.length > 0
      ? [...converting].sort((a, b) => (a.d7.cpa ?? Infinity) - (b.d7.cpa ?? Infinity)).slice(0, 3)
      : [...ranked]
          .filter((a) => a.d7.ctr !== null)
          .sort((a, b) => (b.d7.ctr ?? 0) - (a.d7.ctr ?? 0))
          .slice(0, Math.min(3, Math.floor(ranked.length / 2)));
  const winnerIds = new Set(winners.map((w) => w.object_id));
  const burners = [...ranked]
    .filter((a) => a.d7.spend > 0 && !winnerIds.has(a.object_id))
    .sort((a, b) => {
      // Zero-conversion spend first, then highest CPA.
      const za = a.d7.conversions === 0 ? 1 : 0;
      const zb = b.d7.conversions === 0 ? 1 : 0;
      if (za !== zb) return zb - za;
      if (za === 1) return b.d7.spend - a.d7.spend;
      return (b.d7.cpa ?? 0) - (a.d7.cpa ?? 0);
    })
    .slice(0, 3);

  return {
    account,
    yesterday: totals(pick("campaign", "yesterday")),
    last7d: totals(pick("campaign", "last_7d")),
    winners,
    burners,
    ads,
  };
}

// ------------------------------------------------------------- formatting

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function money(v: number | null, currency: string | null): string {
  if (v === null || !Number.isFinite(v)) return "n/a";
  const n = v.toLocaleString("en-US", { maximumFractionDigits: v >= 100 ? 0 : 2 });
  return currency ? `${currency} ${n}` : n;
}

const pct = (v: number | null, isFraction = false) =>
  v === null || !Number.isFinite(v) ? "n/a" : `${(isFraction ? v * 100 : v).toFixed(2)}%`;

function totalsLine(label: string, t: Totals, cur: string | null): string {
  return `<b>${label}:</b> spend ${money(t.spend, cur)} · ${t.impressions.toLocaleString("en-US")} impr · CTR ${pct(t.ctr)} · CPC ${money(t.cpc, cur)} · ${t.conversions} conv · CPA ${money(t.cpa, cur)}`;
}

function adLine(a: AdLine, cur: string | null): string {
  const s = a.d7;
  const parts = [
    `spend ${money(s.spend, cur)}`,
    `CTR ${pct(s.ctr)}`,
    s.hook_rate !== null ? `hook ${pct(s.hook_rate, true)}` : null,
    `${s.conversions} conv`,
    s.cpa !== null ? `CPA ${money(s.cpa, cur)}` : null,
  ].filter(Boolean);
  return `• ${escapeHtml(a.name)} (7d): ${parts.join(" · ")}`;
}

export function formatReport(
  client: Pick<ClientRow, "name">,
  date: string,
  summaries: AccountSummary[],
  analysis: string | null,
): string {
  const out: string[] = [`<b>📊 Daily ads report: ${escapeHtml(client.name)}</b>`, `<i>${date} · read-only, no changes made</i>`, ""];

  for (const s of summaries) {
    const cur = s.account.currency;
    out.push(`<b>${escapeHtml(s.account.name ?? s.account.meta_account_id)}</b>`);
    if (s.error) {
      out.push(`⚠️ Could not load this account: ${escapeHtml(s.error)}`, "");
      continue;
    }
    out.push(totalsLine("Yesterday", s.yesterday, cur), totalsLine("Last 7 days", s.last7d, cur));
    if (s.winners.length) out.push("", "🏆 <b>Top performers</b>", ...s.winners.map((a) => adLine(a, cur)));
    if (s.burners.length) out.push("", "🔥 <b>Biggest spend for least return</b>", ...s.burners.map((a) => adLine(a, cur)));
    if (!s.winners.length && !s.burners.length) out.push("<i>Not enough data yet to rank ads (need 1,000+ impressions in 7 days).</i>");
    out.push("");
  }

  out.push("<b>🧠 Analysis</b>");
  out.push(analysis ? escapeHtml(analysis) : "<i>Analysis unavailable today; numbers above are complete.</i>");
  return out.join("\n");
}

/** Telegram caps messages at 4096 chars; split on line boundaries. */
export function chunkMessage(text: string, max = 4000): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const line of text.split("\n")) {
    const piece = line.length > max ? line.slice(0, max - 1) + "…" : line;
    if (cur.length + piece.length + 1 > max) {
      chunks.push(cur);
      cur = "";
    }
    cur = cur ? `${cur}\n${piece}` : piece;
  }
  if (cur) chunks.push(cur);
  return chunks;
}
