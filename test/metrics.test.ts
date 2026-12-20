import { describe, expect, it } from "vitest";
import { budgetToMajor, countConversions, toSnapshot } from "../src/metrics";
import type { MetaInsightRow } from "../src/meta";

const base: MetaInsightRow = { date_start: "2026-12-19", date_stop: "2026-12-19" };
const opts = { accountId: "acc", level: "ad" as const, range: "yesterday" as const, objective: "purchase", currency: "NGN" };

describe("toSnapshot", () => {
  it("computes hook and hold rate for video ads", () => {
    const s = toSnapshot(
      {
        ...base, ad_id: "1", spend: "100", impressions: "10000",
        actions: [{ action_type: "video_view", value: "2500" }],
        video_thruplay_watched_actions: [{ action_type: "video_view", value: "500" }],
      },
      opts,
    )!;
    expect(s.hook_rate).toBeCloseTo(0.25);
    expect(s.hold_rate).toBeCloseTo(0.2);
  });

  it("leaves hook/hold null for image ads so they never look like dead hooks", () => {
    const s = toSnapshot({ ...base, ad_id: "2", spend: "10", impressions: "5000", actions: [] }, opts)!;
    expect(s.hook_rate).toBeNull();
    expect(s.hold_rate).toBeNull();
    expect(s.video_3s_views).toBeNull();
  });

  it("uses link clicks/CTR/CPC and derives CPA", () => {
    const s = toSnapshot(
      { ...base, ad_id: "3", spend: "60", impressions: "4000", inline_link_clicks: "40", inline_link_click_ctr: "1.0", cost_per_inline_link_click: "1.5", actions: [{ action_type: "purchase", value: "3" }] },
      opts,
    )!;
    expect(s.clicks).toBe(40);
    expect(s.ctr).toBe(1);
    expect(s.cpc).toBe(1.5);
    expect(s.conversions).toBe(3);
    expect(s.cpa).toBe(20);
  });

  it("returns null when the object id is missing", () => {
    expect(toSnapshot({ ...base }, opts)).toBeNull();
  });

  it("falls back to action_values for ROAS", () => {
    const s = toSnapshot({ ...base, ad_id: "4", spend: "50", action_values: [{ action_type: "purchase", value: "200" }] }, opts)!;
    expect(s.roas).toBe(4);
  });
});

describe("countConversions", () => {
  it("does not double count purchases reported under several types", () => {
    const row = { ...base, actions: [
      { action_type: "omni_purchase", value: "5" },
      { action_type: "purchase", value: "5" },
      { action_type: "offsite_conversion.fb_pixel_purchase", value: "5" },
    ] };
    expect(countConversions(row, "purchase")).toBe(5);
  });

  it("counts leads for lead objectives and ignores purchases", () => {
    const row = { ...base, actions: [{ action_type: "lead", value: "7" }, { action_type: "purchase", value: "2" }] };
    expect(countConversions(row, "lead")).toBe(7);
  });
});

describe("budgetToMajor", () => {
  it("divides by 100 for normal currencies", () => expect(budgetToMajor("500000", "NGN")).toBe(5000));
  it("keeps zero-decimal currencies as is", () => expect(budgetToMajor("5000", "JPY")).toBe(5000));
  it("returns null for no budget", () => expect(budgetToMajor(undefined, "USD")).toBeNull());
});
