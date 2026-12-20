import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, generateKeyB64 } from "../src/crypto";
import { chunkMessage, escapeHtml, formatReport, summarizeAccount } from "../src/report";
import { lagosYesterday } from "../src/run";
import type { SnapshotInput } from "../src/types";

describe("token encryption", () => {
  it("round-trips and uses a fresh IV each time", async () => {
    const key = generateKeyB64();
    const a = await encryptSecret("secret-token", key);
    const b = await encryptSecret("secret-token", key);
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret-token");
    expect(await decryptSecret(a, key)).toBe("secret-token");
  });

  it("fails with the wrong key without leaking the payload", async () => {
    const enc = await encryptSecret("secret-token", generateKeyB64());
    await expect(decryptSecret(enc, generateKeyB64())).rejects.toThrow(/wrong ENCRYPTION_KEY/);
  });
});

function snap(p: Partial<SnapshotInput>): SnapshotInput {
  return {
    account_id: "acc", level: "ad", object_id: "x", object_name: "x", date_range: "last_7d", date_start: "2026-12-13", date: "2026-12-19",
    spend: 0, impressions: 0, reach: 0, frequency: null, clicks: 0, ctr: null, cpc: null, cpm: null, video_3s_views: null, thruplays: null,
    hook_rate: null, hold_rate: null, conversions: 0, cpa: null, roas: null, status: "ACTIVE", budget: null, ...p,
  };
}

describe("report", () => {
  const account = { id: "acc", meta_account_id: "act_1", name: "Main", currency: "NGN", objective: "purchase", target_cpa: null, target_cpc: null, target_ctr: null, target_hook_rate: null, target_roas: null };

  it("ranks winners and burners only with 1,000+ impressions and uses campaign totals", () => {
    const s = summarizeAccount(account, [
      snap({ level: "campaign", object_id: "c", date_range: "yesterday", spend: 50, impressions: 4000, clicks: 40, conversions: 2 }),
      snap({ object_id: "win", object_name: "Winner", impressions: 5000, spend: 100, ctr: 2, conversions: 5, cpa: 20 }),
      snap({ object_id: "burn", object_name: "Burner", impressions: 6000, spend: 300, ctr: 0.5, conversions: 0 }),
      snap({ object_id: "tiny", object_name: "Tiny", impressions: 200, spend: 500, conversions: 0 }),
    ]);
    expect(s.yesterday.spend).toBe(50);
    expect(s.yesterday.cpa).toBe(25);
    expect(s.winners.map((w) => w.object_id)).toEqual(["win"]);
    expect(s.burners.map((b) => b.object_id)).toEqual(["burn"]); // "tiny" has too little data
  });

  it("before conversions, ranks by CTR without listing an ad as both winner and burner", () => {
    const s = summarizeAccount(account, [
      snap({ object_id: "hi", impressions: 5000, spend: 50, ctr: 2 }),
      snap({ object_id: "lo", impressions: 5000, spend: 80, ctr: 0.3 }),
    ]);
    expect(s.winners.map((w) => w.object_id)).toEqual(["hi"]);
    expect(s.burners.map((b) => b.object_id)).toEqual(["lo"]);
  });

  it("escapes HTML in names and analysis", () => {
    const html = formatReport({ name: "A & <B>" }, "2026-12-19", [], "CTR <1% & falling");
    expect(html).toContain("A &amp; &lt;B&gt;");
    expect(html).toContain("CTR &lt;1% &amp; falling");
    expect(escapeHtml("<b>")).toBe("&lt;b&gt;");
  });

  it("chunks long messages under Telegram's limit", () => {
    const text = Array.from({ length: 500 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const chunks = chunkMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 4000)).toBe(true);
    expect(chunks.join("\n")).toBe(text);
  });

  it("computes yesterday in Lagos time", () => {
    expect(lagosYesterday(new Date("2026-12-20T06:00:00Z"))).toBe("2026-12-19");
    expect(lagosYesterday(new Date("2026-12-20T23:30:00Z"))).toBe("2026-12-20"); // already the 21st in Lagos
  });
});
