// Rules engine. Deterministic, no API calls, no I/O.
// Rules decide; Claude only explains (and may downgrade to "watch").
//
// Thresholds are the spec's defaults (placeholders until Levi confirms his own)
// and can be overridden per client or per account via rules_overrides.

import type { SnapshotInput } from "./types";

// ------------------------------------------------------------ thresholds

export const DEFAULT_RULES = {
  // Early-signal rules (ads only)
  dead_hook: { enabled: true, min_impressions: 1000, max_hook_rate: 0.2 },
  weak_hold: { enabled: true, min_impressions: 1000, min_hook_rate: 0.2, max_hold_rate: 0.25 },
  low_ctr: { enabled: true, min_impressions: 1000, max_ctr: 0.8 }, // link CTR, percent
  expensive_click: { enabled: true, min_clicks: 50, cpc_multiple: 1.5 }, // vs target_cpc
  early_winner: { enabled: true, min_impressions: 1000 },
  // Conversion rules (ads and ad sets; need target_cpa)
  kill: { enabled: true, spend_multiple: 2.5 },
  bleeder: { enabled: true, cpa_multiple: 1.5, spend_multiple: 2, budget_cut: 0.3 },
  scale: { enabled: true, cpa_multiple: 0.8, days: 3, min_conversions: 3, budget_increase: 0.2 },
  fatigue: { enabled: true, min_frequency: 3, ctr_drop: 0.3, min_days: 6 },
  learning: { enabled: true, hours: 72 },
  low_data: { enabled: true, spend_multiple: 1 },
};

export type RuleName = keyof typeof DEFAULT_RULES;
export type RulesConfig = { [K in RuleName]: (typeof DEFAULT_RULES)[K] };

/** Hard safety caps. Overrides can never exceed these. */
export const SAFETY = {
  MAX_BUDGET_INCREASE: 0.2,
  MAX_BUDGET_CUT: 0.5,
};

export interface RuleOverride {
  account_id: string | null;
  rule_name: string;
  params: Record<string, unknown>;
}

/** Defaults <- client-wide overrides <- account-specific overrides. Unknown keys are ignored. */
export function resolveRules(overrides: RuleOverride[], accountId: string): RulesConfig {
  const cfg = structuredClone(DEFAULT_RULES) as RulesConfig;
  const ordered = [...overrides.filter((o) => o.account_id === null), ...overrides.filter((o) => o.account_id === accountId)];
  for (const o of ordered) {
    if (!(o.rule_name in cfg)) continue;
    const target = cfg[o.rule_name as RuleName] as Record<string, unknown>;
    for (const [k, v] of Object.entries(o.params ?? {})) {
      if (k in target && typeof v === typeof target[k]) target[k] = v;
    }
  }
  cfg.scale.budget_increase = Math.min(Math.max(cfg.scale.budget_increase, 0), SAFETY.MAX_BUDGET_INCREASE);
  cfg.bleeder.budget_cut = Math.min(Math.max(cfg.bleeder.budget_cut, 0), SAFETY.MAX_BUDGET_CUT);
  return cfg;
}

// ------------------------------------------------------------ inputs

export interface Targets {
  target_cpa: number | null;
  target_cpc: number | null;
  target_ctr: number | null; // percent
  target_hook_rate: number | null; // fraction
  daily_budget_cap: number | null;
}

export interface RuleInput {
  level: "ad" | "adset";
  object_id: string;
  name: string;
  parent_id: string | null; // ad -> adset
  status: string | null;
  budget: number | null; // daily budget (ad sets with their own budget)
  w7?: SnapshotInput;
  w3?: SnapshotInput;
  /** One row per day, oldest first, most recent day last. */
  daily: SnapshotInput[];
  last_changed_at: Date | null;
}

export type Action = "pause" | "budget_up" | "budget_down" | "flag";

export interface Candidate {
  level: "ad" | "adset";
  object_id: string;
  name: string;
  rule: RuleName;
  action: Action;
  current_value: number | null;
  proposed_value: number | null;
  /** The exact numbers the rule used, for Claude and for the audit log. */
  facts: Record<string, number | string | null>;
  also_triggered: RuleName[];
  /** Plain-English line from the rule itself, used if Claude is unavailable. */
  summary: string;
}

export type Outcome =
  | { kind: "candidate"; candidate: Candidate }
  | { kind: "learning" | "low_data" | "inactive" | "ok"; object_id: string; name: string };

// ------------------------------------------------------------ helpers

const r2 = (v: number | null | undefined, dp = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

interface Hit {
  rule: RuleName;
  action: Action;
  proposed_value: number | null;
  facts: Record<string, number | string | null>;
  summary: string;
}

// Highest first. One decision per object; the rest go into also_triggered.
const PRIORITY: RuleName[] = ["kill", "bleeder", "dead_hook", "low_ctr", "expensive_click", "scale", "fatigue", "weak_hold", "early_winner"];

function roundBudget(v: number): number {
  return v >= 1000 ? Math.round(v / 10) * 10 : Math.round(v * 100) / 100;
}

// ------------------------------------------------------------ evaluation

export function evaluate(input: RuleInput, t: Targets, cfg: RulesConfig, now: Date): Outcome {
  const base = { object_id: input.object_id, name: input.name };

  if (input.status !== "ACTIVE") return { kind: "inactive", ...base };

  if (cfg.learning.enabled && input.last_changed_at && now.getTime() - input.last_changed_at.getTime() < cfg.learning.hours * 3600_000) {
    return { kind: "learning", ...base };
  }

  const w7 = input.w7;
  const w3 = input.w3;
  if (!w7) return { kind: "ok", ...base };

  const hits: Hit[] = [];
  const isAd = input.level === "ad";
  const cpa = t.target_cpa;
  const hasBudget = input.level === "adset" && input.budget !== null && input.budget > 0;

  // ---- conversion rules (need a target CPA)
  let lowData = false;
  let convertingWell = false;
  if (cpa !== null && cpa > 0) {
    convertingWell = w7.conversions > 0 && w7.spend / w7.conversions <= cpa;
    lowData = cfg.low_data.enabled && w7.spend < cfg.low_data.spend_multiple * cpa && w7.conversions === 0;

    if (!lowData) {
      if (cfg.kill.enabled && w7.conversions === 0 && w7.spend >= cfg.kill.spend_multiple * cpa) {
        hits.push({
          rule: "kill",
          action: "pause",
          proposed_value: null,
          facts: { spend_7d: r2(w7.spend), conversions_7d: 0, target_cpa: cpa, threshold_spend: cfg.kill.spend_multiple * cpa },
          summary: `Spent ${r2(w7.spend)} in 7 days with no purchases (limit ${cfg.kill.spend_multiple}x target CPA = ${cfg.kill.spend_multiple * cpa}).`,
        });
      }

      if (cfg.bleeder.enabled && w3) {
        const cpa3 = w3.conversions > 0 ? w3.spend / w3.conversions : Infinity;
        if (cpa3 > cfg.bleeder.cpa_multiple * cpa && w3.spend >= cfg.bleeder.spend_multiple * cpa) {
          const cut = hasBudget;
          hits.push({
            rule: "bleeder",
            action: cut ? "budget_down" : "pause",
            proposed_value: cut ? roundBudget(input.budget! * (1 - cfg.bleeder.budget_cut)) : null,
            facts: { spend_3d: r2(w3.spend), conversions_3d: w3.conversions, cpa_3d: Number.isFinite(cpa3) ? r2(cpa3) : "no purchases", target_cpa: cpa, limit_cpa: cfg.bleeder.cpa_multiple * cpa },
            summary: `3-day CPA ${Number.isFinite(cpa3) ? r2(cpa3) : "n/a (0 purchases)"} vs limit ${cfg.bleeder.cpa_multiple * cpa} on ${r2(w3.spend)} spend.`,
          });
        }
      }

      if (cfg.scale.enabled) {
        const days = input.daily.slice(-cfg.scale.days);
        const okDays = days.length === cfg.scale.days && days.every((d) => d.conversions > 0 && d.spend / d.conversions <= cfg.scale.cpa_multiple * cpa);
        const conv = days.reduce((a, d) => a + d.conversions, 0);
        if (okDays && conv >= cfg.scale.min_conversions) {
          let proposed: number | null = null;
          if (hasBudget) {
            proposed = roundBudget(input.budget! * (1 + cfg.scale.budget_increase));
            if (t.daily_budget_cap !== null) proposed = Math.min(proposed, t.daily_budget_cap);
            if (proposed <= input.budget!) proposed = null; // already at the account cap
          }
          hits.push({
            rule: "scale",
            action: proposed !== null ? "budget_up" : "flag",
            proposed_value: proposed,
            facts: {
              daily_cpa: days.map((d) => r2(d.spend / d.conversions)).join(", "),
              conversions: conv,
              target_cpa: cpa,
              limit_cpa: cfg.scale.cpa_multiple * cpa,
              budget_cap: t.daily_budget_cap,
            },
            summary: `CPA under ${cfg.scale.cpa_multiple * cpa} for ${cfg.scale.days} straight days, ${conv} purchases.`,
          });
        }
      }
    }
  }

  // ---- early-signal rules (ads only)
  if (isAd) {
    const imp = w7.impressions;
    const isVideo = w7.hook_rate !== null;

    // Early winner needs real targets: "better than target" can't be judged without them.
    let winner = false;
    if (cfg.early_winner.enabled && imp >= cfg.early_winner.min_impressions && t.target_ctr !== null && t.target_cpc !== null && w7.ctr !== null && w7.cpc !== null) {
      const hookOk = !isVideo || (t.target_hook_rate !== null && w7.hook_rate! >= t.target_hook_rate);
      winner = hookOk && w7.ctr >= t.target_ctr && w7.cpc <= t.target_cpc;
      if (winner) {
        hits.push({
          rule: "early_winner",
          action: "flag",
          proposed_value: null,
          facts: { hook_rate: r2(w7.hook_rate, 3), ctr: r2(w7.ctr), cpc: r2(w7.cpc), target_ctr: t.target_ctr, target_cpc: t.target_cpc, target_hook_rate: t.target_hook_rate },
          summary: `Beating targets on hook, CTR and CPC after ${imp} impressions.`,
        });
      }
    }

    // Winners and ads already converting within target are protected from early kills.
    const protectedAd = winner || convertingWell;

    if (!protectedAd) {
      if (cfg.dead_hook.enabled && isVideo && imp >= cfg.dead_hook.min_impressions && w7.hook_rate! < cfg.dead_hook.max_hook_rate) {
        hits.push({
          rule: "dead_hook",
          action: "pause",
          proposed_value: null,
          facts: { hook_rate: r2(w7.hook_rate, 3), threshold: cfg.dead_hook.max_hook_rate, impressions: imp },
          summary: `Hook rate ${pct(w7.hook_rate!)} is under ${pct(cfg.dead_hook.max_hook_rate)} after ${imp} impressions. Needs a new hook.`,
        });
      }
      if (cfg.low_ctr.enabled && imp >= cfg.low_ctr.min_impressions && w7.ctr !== null && w7.ctr < cfg.low_ctr.max_ctr) {
        hits.push({
          rule: "low_ctr",
          action: "pause",
          proposed_value: null,
          facts: { ctr: r2(w7.ctr), threshold: cfg.low_ctr.max_ctr, impressions: imp },
          summary: `Link CTR ${r2(w7.ctr)}% is under ${cfg.low_ctr.max_ctr}% after ${imp} impressions.`,
        });
      }
      if (cfg.expensive_click.enabled && t.target_cpc !== null && w7.clicks >= cfg.expensive_click.min_clicks && w7.cpc !== null && w7.cpc > cfg.expensive_click.cpc_multiple * t.target_cpc) {
        hits.push({
          rule: "expensive_click",
          action: "pause",
          proposed_value: null,
          facts: { cpc: r2(w7.cpc), target_cpc: t.target_cpc, limit: cfg.expensive_click.cpc_multiple * t.target_cpc, clicks: w7.clicks },
          summary: `CPC ${r2(w7.cpc)} is over ${cfg.expensive_click.cpc_multiple}x target (${cfg.expensive_click.cpc_multiple * t.target_cpc}) on ${w7.clicks} clicks.`,
        });
      }
    }

    if (cfg.weak_hold.enabled && isVideo && imp >= cfg.weak_hold.min_impressions && w7.hook_rate! >= cfg.weak_hold.min_hook_rate && w7.hold_rate !== null && w7.hold_rate < cfg.weak_hold.max_hold_rate) {
      hits.push({
        rule: "weak_hold",
        action: "flag",
        proposed_value: null,
        facts: { hook_rate: r2(w7.hook_rate, 3), hold_rate: r2(w7.hold_rate, 3), threshold: cfg.weak_hold.max_hold_rate },
        summary: `Hook works (${pct(w7.hook_rate!)}) but only ${pct(w7.hold_rate)} keep watching. The body loses people.`,
      });
    }

    if (cfg.fatigue.enabled && w3 && w7.frequency !== null && w7.frequency > cfg.fatigue.min_frequency) {
      const active = input.daily.filter((d) => d.impressions > 0);
      if (active.length >= cfg.fatigue.min_days) {
        const first = active.slice(0, 3);
        const fImp = first.reduce((a, d) => a + d.impressions, 0);
        const fClk = first.reduce((a, d) => a + d.clicks, 0);
        const firstCtr = fImp > 0 ? (fClk / fImp) * 100 : null;
        const recentCtr = w3.impressions > 0 ? (w3.clicks / w3.impressions) * 100 : null;
        if (firstCtr !== null && recentCtr !== null && firstCtr > 0 && recentCtr <= firstCtr * (1 - cfg.fatigue.ctr_drop)) {
          hits.push({
            rule: "fatigue",
            action: "flag",
            proposed_value: null,
            facts: { frequency_7d: r2(w7.frequency), ctr_first_3_days: r2(firstCtr), ctr_last_3_days: r2(recentCtr), drop: r2(1 - recentCtr / firstCtr, 3) },
            summary: `Frequency ${r2(w7.frequency)} and CTR down from ${r2(firstCtr)}% to ${r2(recentCtr)}%. Creative is wearing out.`,
          });
        }
      }
    }
  }

  if (hits.length === 0) return lowData ? { kind: "low_data", ...base } : { kind: "ok", ...base };

  hits.sort((a, b) => PRIORITY.indexOf(a.rule) - PRIORITY.indexOf(b.rule));
  const [top, ...rest] = hits as [Hit, ...Hit[]];
  return {
    kind: "candidate",
    candidate: {
      level: input.level,
      object_id: input.object_id,
      name: input.name,
      rule: top.rule,
      action: top.action,
      current_value: top.action === "budget_up" || top.action === "budget_down" ? input.budget : null,
      proposed_value: top.proposed_value,
      facts: top.facts,
      also_triggered: rest.map((h) => h.rule),
      summary: top.summary,
    },
  };
}

/**
 * Evaluates every object in an account. When an ad set gets a pause decision,
 * decisions for its own ads are dropped (pausing the ad set covers them).
 */
export function evaluateAccount(inputs: RuleInput[], t: Targets, cfg: RulesConfig, now: Date) {
  const outcomes = inputs.map((i) => ({ input: i, outcome: evaluate(i, t, cfg, now) }));
  const pausedAdsets = new Set(
    outcomes.filter((o) => o.outcome.kind === "candidate" && o.input.level === "adset" && o.outcome.candidate.action === "pause").map((o) => o.input.object_id),
  );
  const candidates: Candidate[] = [];
  let learning = 0;
  let lowData = 0;
  for (const { input, outcome } of outcomes) {
    if (outcome.kind === "learning") learning++;
    if (outcome.kind === "low_data") lowData++;
    if (outcome.kind !== "candidate") continue;
    if (input.level === "ad" && input.parent_id && pausedAdsets.has(input.parent_id)) continue;
    candidates.push(outcome.candidate);
  }
  return { candidates, learning, lowData };
}
