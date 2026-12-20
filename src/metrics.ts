// Pure functions: turn Meta insight rows into snapshot rows. No API calls.

import type { MetaAction, MetaInsightRow, MetaObject } from "./meta";
import type { DateRange, Level, SnapshotInput } from "./types";

// Action types are checked in priority order and only the first one present
// is counted, because Meta reports the same purchase under several types.
const PURCHASE_TYPES = ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"];
const LEAD_TYPES = ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead"];

// Currencies Meta stores without minor units (budget offset 1, not 100).
const ZERO_DECIMAL = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);

const num = (s: string | undefined): number => (s === undefined || s === "" ? 0 : Number(s));
const numOrNull = (s: string | undefined): number | null => (s === undefined || s === "" ? null : Number(s));

function firstAction(list: MetaAction[] | undefined, types: string[]): number | null {
  if (!list) return null;
  for (const t of types) {
    const hit = list.find((a) => a.action_type === t);
    if (hit) return Number(hit.value);
  }
  return null;
}

export function conversionTypes(objective: string | null): string[][] {
  const o = (objective ?? "").toLowerCase();
  if (o.includes("lead")) return [LEAD_TYPES];
  if (o.includes("purchase") || o.includes("sales")) return [PURCHASE_TYPES];
  return [PURCHASE_TYPES, LEAD_TYPES];
}

export function countConversions(row: MetaInsightRow, objective: string | null): number {
  for (const types of conversionTypes(objective)) {
    const v = firstAction(row.actions, types);
    if (v !== null) return v;
  }
  return 0;
}

export function budgetToMajor(minor: string | undefined, currency: string | null): number | null {
  if (minor === undefined || minor === "" || minor === "0") return null;
  const div = currency && ZERO_DECIMAL.has(currency.toUpperCase()) ? 1 : 100;
  return Number(minor) / div;
}

function objectId(row: MetaInsightRow, level: Level): string | undefined {
  return level === "ad" ? row.ad_id : level === "adset" ? row.adset_id : row.campaign_id;
}

function objectName(row: MetaInsightRow, level: Level): string | null {
  return (level === "ad" ? row.ad_name : level === "adset" ? row.adset_name : row.campaign_name) ?? null;
}

export function toSnapshot(
  row: MetaInsightRow,
  opts: {
    accountId: string;
    level: Level;
    range: DateRange;
    objective: string | null;
    currency: string | null;
    object?: MetaObject;
  },
): SnapshotInput | null {
  const id = objectId(row, opts.level);
  if (!id) return null;

  const spend = num(row.spend);
  const impressions = num(row.impressions);
  const conversions = countConversions(row, opts.objective);

  // 3-second video views are reported as the "video_view" action. If the
  // action is absent the ad is not a video: hook/hold rate stay null so an
  // image ad is never mistaken for a dead hook.
  const video3s = firstAction(row.actions, ["video_view"]);
  const thruplays = firstAction(row.video_thruplay_watched_actions, ["video_view"]);

  let roas = firstAction(row.purchase_roas, ["omni_purchase", "purchase"]);
  if (roas === null && spend > 0) {
    const value = firstAction(row.action_values, PURCHASE_TYPES);
    if (value !== null) roas = value / spend;
  }

  return {
    account_id: opts.accountId,
    level: opts.level,
    object_id: id,
    object_name: opts.object?.name ?? objectName(row, opts.level),
    date_range: opts.range,
    date_start: row.date_start,
    date: row.date_stop,
    spend,
    impressions,
    reach: num(row.reach),
    frequency: numOrNull(row.frequency),
    clicks: num(row.inline_link_clicks),
    ctr: numOrNull(row.inline_link_click_ctr),
    cpc: numOrNull(row.cost_per_inline_link_click),
    cpm: numOrNull(row.cpm),
    video_3s_views: video3s,
    thruplays: video3s === null ? null : (thruplays ?? 0),
    hook_rate: video3s !== null && impressions > 0 ? video3s / impressions : null,
    hold_rate: video3s !== null && video3s > 0 ? (thruplays ?? 0) / video3s : null,
    conversions,
    cpa: conversions > 0 ? spend / conversions : null,
    roas,
    status: opts.object?.effective_status ?? null,
    budget: budgetToMajor(opts.object?.daily_budget, opts.currency),
  };
}
