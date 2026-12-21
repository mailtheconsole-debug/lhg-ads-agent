import { describe, expect, it } from "vitest";
import { DEFAULT_RULES, evaluate, evaluateAccount, resolveRules, type RuleInput, type Targets } from "../src/rules";
import type { SnapshotInput } from "../src/types";

const NOW = new Date("2026-12-21T06:00:00Z");
const CFG = resolveRules([], "acc");
const T: Targets = { target_cpa: 7000, target_cpc: 300, target_ctr: 1.5, target_hook_rate: 0.3, daily_budget_cap: null };

function snap(p: Partial<SnapshotInput> = {}): SnapshotInput {
  return {
    account_id: "acc", level: "ad", object_id: "x", object_name: "x", date_range: "last_7d", date_start: "2026-12-14", date: "2026-12-20",
    spend: 0, impressions: 0, reach: 0, frequency: 1.2, clicks: 0, ctr: null, cpc: null, cpm: null,
    video_3s_views: null, thruplays: null, hook_rate: null, hold_rate: null, conversions: 0, cpa: null, roas: null,
    status: "ACTIVE", budget: null, ...p,
  };
}

function ad(p: Partial<RuleInput> = {}): RuleInput {
  return { level: "ad", object_id: "ad1", name: "Ad 1", parent_id: "as1", status: "ACTIVE", budget: null, daily: [], last_changed_at: null, ...p };
}

// A healthy video ad that triggers nothing on its own.
const healthy = { impressions: 5000, clicks: 60, ctr: 1.2, cpc: 250, hook_rate: 0.28, hold_rate: 0.35, spend: 5000, conversions: 1 };

const rule = (i: RuleInput, t = T) => {
  const o = evaluate(i, t, CFG, NOW);
  return o.kind === "candidate" ? o.candidate : o.kind;
};

describe("early-signal rules", () => {
  it("dead hook: video with 1,000+ impressions and hook < 20% -> pause", () => {
    const c = rule(ad({ w7: snap({ ...healthy, conversions: 0, hook_rate: 0.12 }) }));
    expect(c).toMatchObject({ rule: "dead_hook", action: "pause" });
  });

  it("dead hook needs 1,000 impressions", () => {
    expect(rule(ad({ w7: snap({ ...healthy, conversions: 0, spend: 900, impressions: 900, hook_rate: 0.05 }) }))).not.toMatchObject({ rule: "dead_hook" });
  });

  it("image ads (no hook rate) are never dead hooks", () => {
    const c = rule(ad({ w7: snap({ ...healthy, conversions: 0, hook_rate: null, hold_rate: null }) }));
    expect(c).not.toMatchObject({ rule: "dead_hook" });
  });

  it("weak hold: hook OK, hold < 25% -> flag", () => {
    expect(rule(ad({ w7: snap({ ...healthy, hold_rate: 0.15 }) }))).toMatchObject({ rule: "weak_hold", action: "flag" });
  });

  it("low CTR: 1,000+ impressions and link CTR < 0.8% -> pause", () => {
    expect(rule(ad({ w7: snap({ ...healthy, conversions: 0, ctr: 0.5 }) }))).toMatchObject({ rule: "low_ctr", action: "pause" });
  });

  it("expensive click: 50+ clicks and CPC > 1.5x target -> pause", () => {
    expect(rule(ad({ w7: snap({ ...healthy, conversions: 0, cpc: 500 }) }))).toMatchObject({ rule: "expensive_click", action: "pause" });
  });

  it("expensive click is skipped without a target CPC", () => {
    expect(rule(ad({ w7: snap({ ...healthy, conversions: 0, cpc: 5000 }) }), { ...T, target_cpc: null })).not.toMatchObject({ rule: "expensive_click" });
  });

  it("early winner: beats hook, CTR and CPC targets -> flag and protected from early kills", () => {
    const c = rule(ad({ w7: snap({ ...healthy, conversions: 0, hook_rate: 0.35, ctr: 2, cpc: 200 }) }));
    expect(c).toMatchObject({ rule: "early_winner", action: "flag" });
  });

  it("early winner needs real targets, never guessed ones", () => {
    const c = rule(ad({ w7: snap({ ...healthy, conversions: 0, hook_rate: 0.5, ctr: 5, cpc: 50 }) }), { ...T, target_ctr: null, target_cpc: null, target_hook_rate: null });
    expect(typeof c).toBe("string"); // no decision of any kind
  });

  it("an ad converting within target CPA is protected from early-signal pauses", () => {
    // CTR is low, but 2 purchases at 3,000 each beats the 7,000 target.
    const c = rule(ad({ w7: snap({ ...healthy, ctr: 0.5, spend: 6000, conversions: 2 }) }));
    expect(c).toBe("ok");
  });
});

describe("conversion rules", () => {
  it("kill: spend >= 2.5x target CPA with 0 purchases -> pause", () => {
    const c = rule(ad({ w7: snap({ ...healthy, spend: 17500, conversions: 0 }) }));
    expect(c).toMatchObject({ rule: "kill", action: "pause" });
  });

  it("kill outranks early-signal rules, which are kept as also_triggered", () => {
    const c = rule(ad({ w7: snap({ ...healthy, spend: 20000, conversions: 0, ctr: 0.4 }) }));
    expect(c).toMatchObject({ rule: "kill", also_triggered: expect.arrayContaining(["low_ctr"]) });
  });

  it("low data: spend under 1x target CPA with no purchases -> no conversion decision", () => {
    expect(rule(ad({ w7: snap({ ...healthy, spend: 5000, conversions: 0 }) }))).toBe("low_data");
  });

  it("bleeder on an ad: 3-day CPA > 1.5x target and spend >= 2x target -> pause", () => {
    const c = rule(ad({ w7: snap({ ...healthy, spend: 30000, conversions: 2 }), w3: snap({ date_range: "last_3d", spend: 22000, conversions: 1 }) }));
    expect(c).toMatchObject({ rule: "bleeder", action: "pause" });
  });

  it("bleeder on an ad set with its own budget -> cut budget 30%", () => {
    const c = rule({
      ...ad({ level: "adset", object_id: "as1", parent_id: null, budget: 10000 }),
      w7: snap({ level: "adset", spend: 30000, conversions: 2, impressions: 20000 }),
      w3: snap({ level: "adset", date_range: "last_3d", spend: 22000, conversions: 1 }),
    });
    expect(c).toMatchObject({ rule: "bleeder", action: "budget_down", current_value: 10000, proposed_value: 7000 });
  });

  const goodDays = [1, 2, 3].map((i) => snap({ date_range: "yesterday", date: `2026-12-${17 + i}`, spend: 5000, conversions: 1 }));

  it("scale on an ad set: CPA <= 0.8x target for 3 straight days, >= 3 purchases -> budget +20%", () => {
    const c = rule({
      ...ad({ level: "adset", object_id: "as1", parent_id: null, budget: 10000 }),
      w7: snap({ level: "adset", spend: 15000, conversions: 3, impressions: 9000 }),
      daily: goodDays,
    });
    expect(c).toMatchObject({ rule: "scale", action: "budget_up", proposed_value: 12000 });
  });

  it("scale respects the account daily budget cap", () => {
    const c = rule(
      { ...ad({ level: "adset", object_id: "as1", parent_id: null, budget: 10000 }), w7: snap({ level: "adset", spend: 15000, conversions: 3 }), daily: goodDays },
      { ...T, daily_budget_cap: 11000 },
    );
    expect(c).toMatchObject({ action: "budget_up", proposed_value: 11000 });
  });

  it("scale is a flag on an ad (ads have no budget)", () => {
    const c = rule(ad({ w7: snap({ ...healthy, spend: 15000, conversions: 3 }), daily: goodDays }));
    expect(c).toMatchObject({ rule: "scale", action: "flag" });
  });

  it("scale needs every one of the 3 days under target", () => {
    const days = [...goodDays.slice(0, 2), snap({ date: "2026-12-20", spend: 9000, conversions: 1 })];
    const c = rule({ ...ad({ level: "adset", object_id: "as1", parent_id: null, budget: 10000 }), w7: snap({ level: "adset", spend: 19000, conversions: 3 }), daily: days });
    expect(c).toBe("ok");
  });

  it("fatigue: frequency > 3 and CTR down 30%+ vs first 3 days -> flag", () => {
    const daily = [
      ...[1, 2, 3].map((d) => snap({ date: `2026-12-0${d}`, impressions: 1000, clicks: 20 })), // 2.0%
      ...[4, 5, 6].map((d) => snap({ date: `2026-12-0${d}`, impressions: 1000, clicks: 12 })),
    ];
    const c = rule(ad({ w7: snap({ ...healthy, frequency: 3.4 }), w3: snap({ date_range: "last_3d", impressions: 3000, clicks: 36 }), daily }));
    expect(c).toMatchObject({ rule: "fatigue", action: "flag" });
  });

  it("conversion rules are skipped without a target CPA", () => {
    expect(rule(ad({ w7: snap({ ...healthy, spend: 999999, conversions: 0 }) }), { ...T, target_cpa: null })).not.toMatchObject({ rule: "kill" });
  });
});

describe("skips and safety", () => {
  it("objects changed in the last 72 hours are in the learning window: no action", () => {
    const changed = new Date(NOW.getTime() - 24 * 3600_000);
    expect(rule(ad({ last_changed_at: changed, w7: snap({ ...healthy, spend: 50000, conversions: 0 }) }))).toBe("learning");
  });

  it("learning window ends after 72 hours", () => {
    const changed = new Date(NOW.getTime() - 73 * 3600_000);
    expect(rule(ad({ last_changed_at: changed, w7: snap({ ...healthy, spend: 50000, conversions: 0 }) }))).toMatchObject({ rule: "kill" });
  });

  it("paused objects are not evaluated", () => {
    expect(rule(ad({ status: "PAUSED", w7: snap({ ...healthy, spend: 50000, conversions: 0 }) }))).toBe("inactive");
  });

  it("budget increase can never exceed the 20% cap, even via override", () => {
    const cfg = resolveRules([{ account_id: null, rule_name: "scale", params: { budget_increase: 0.9 } }], "acc");
    expect(cfg.scale.budget_increase).toBe(0.2);
  });

  it("account overrides beat client overrides, which beat defaults; junk is ignored", () => {
    const cfg = resolveRules(
      [
        { account_id: null, rule_name: "low_ctr", params: { max_ctr: 1.0 } },
        { account_id: "acc", rule_name: "low_ctr", params: { max_ctr: 0.6, bogus: 5 } },
        { account_id: "other", rule_name: "low_ctr", params: { max_ctr: 9 } },
        { account_id: null, rule_name: "dead_hook", params: { max_hook_rate: "high" } },
        { account_id: null, rule_name: "nope", params: { x: 1 } },
      ],
      "acc",
    );
    expect(cfg.low_ctr.max_ctr).toBe(0.6);
    expect(cfg.dead_hook.max_hook_rate).toBe(DEFAULT_RULES.dead_hook.max_hook_rate);
    expect(DEFAULT_RULES.low_ctr.max_ctr).toBe(0.8); // defaults not mutated
  });

  it("a rule can be disabled per account", () => {
    const cfg = resolveRules([{ account_id: "acc", rule_name: "low_ctr", params: { enabled: false } }], "acc");
    expect(evaluate(ad({ w7: snap({ ...healthy, conversions: 0, ctr: 0.3 }) }), T, cfg, NOW).kind).not.toBe("candidate");
  });

  it("an ad set pause drops the decisions for its own ads", () => {
    const res = evaluateAccount(
      [
        { ...ad({ level: "adset", object_id: "as1", parent_id: null }), w7: snap({ level: "adset", spend: 20000, conversions: 0 }) },
        ad({ object_id: "ad1", parent_id: "as1", w7: snap({ ...healthy, conversions: 0, ctr: 0.3 }) }),
        ad({ object_id: "ad2", parent_id: "as2", w7: snap({ ...healthy, conversions: 0, ctr: 0.3 }) }),
      ],
      T, CFG, NOW,
    );
    expect(res.candidates.map((c) => c.object_id)).toEqual(["as1", "ad2"]);
  });
});
