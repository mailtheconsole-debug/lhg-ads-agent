// Meta Marketing API (Graph API) via fetch. Read-only in Phase 1.
// The token is sent in the Authorization header, never in the URL, so it
// cannot leak through logged URLs or error messages.

import type { DateRange, Level } from "./types";

export type FetchFn = typeof fetch;

export interface MetaAction {
  action_type: string;
  value: string;
}

export interface MetaInsightRow {
  campaign_id?: string;
  campaign_name?: string;
  adset_id?: string;
  adset_name?: string;
  ad_id?: string;
  ad_name?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  frequency?: string;
  inline_link_clicks?: string;
  inline_link_click_ctr?: string;
  cost_per_inline_link_click?: string;
  cpm?: string;
  actions?: MetaAction[];
  action_values?: MetaAction[];
  purchase_roas?: MetaAction[];
  video_thruplay_watched_actions?: MetaAction[];
  date_start: string;
  date_stop: string;
}

export interface MetaObject {
  id: string;
  name?: string;
  adset_id?: string;
  effective_status?: string;
  daily_budget?: string;
  lifetime_budget?: string;
}

export interface MetaAccountInfo {
  id: string;
  name: string;
  currency: string;
  timezone_name?: string;
  account_status?: number;
}

export class MetaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
  }
  get isRateLimit(): boolean {
    return this.code === 4 || this.code === 17 || this.code === 32 || this.code === 613 || this.code === 80004;
  }
  get isAuth(): boolean {
    return this.code === 190 || this.status === 401;
  }
}

const INSIGHT_FIELDS = [
  "campaign_id", "campaign_name", "adset_id", "adset_name", "ad_id", "ad_name",
  "spend", "impressions", "reach", "frequency",
  "inline_link_clicks", "inline_link_click_ctr", "cost_per_inline_link_click", "cpm",
  "actions", "action_values", "purchase_roas", "video_thruplay_watched_actions",
].join(",");

/** Remove any access_token Meta may echo back into paging URLs. */
function stripToken(url: string): string {
  const u = new URL(url);
  u.searchParams.delete("access_token");
  return u.toString();
}

export class MetaClient {
  private readonly base: string;

  constructor(
    private readonly token: string,
    apiVersion = "v26.0",
    // Wrapped, not `fetch` itself: Workers throw "Illegal invocation" when
    // fetch is called as a method (this.fetchFn(...)) of another object.
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {
    this.base = `https://graph.facebook.com/${apiVersion}`;
  }

  private async get<T>(url: string): Promise<T> {
    const res = await this.fetchFn(stripToken(url), {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const body = (await res.json().catch(() => ({}))) as {
      error?: { message?: string; code?: number };
    } & T;
    if (!res.ok || body.error) {
      const msg = body.error?.message ?? `HTTP ${res.status}`;
      throw new MetaApiError(`Meta API: ${msg}`, res.status, body.error?.code);
    }
    return body;
  }

  private async getAll<T>(path: string, params: Record<string, string>): Promise<T[]> {
    const url = new URL(`${this.base}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("limit", "500");
    const out: T[] = [];
    let next: string | undefined = url.toString();
    let pages = 0;
    while (next && pages < 50) {
      const page: { data: T[]; paging?: { next?: string } } = await this.get(next);
      out.push(...(page.data ?? []));
      next = page.paging?.next;
      pages++;
    }
    return out;
  }

  getAccountInfo(metaAccountId: string): Promise<MetaAccountInfo> {
    return this.get(`${this.base}/${metaAccountId}?fields=id,name,currency,timezone_name,account_status`);
  }

  getInsights(metaAccountId: string, level: Level, range: DateRange): Promise<MetaInsightRow[]> {
    return this.getAll(`${metaAccountId}/insights`, {
      level,
      date_preset: range, // Meta presets use the ad account's own timezone
      fields: INSIGHT_FIELDS,
    });
  }

  /** One row per object per day for the last 30 days (for streak and fatigue rules). */
  getDailyInsights(metaAccountId: string, level: Level): Promise<MetaInsightRow[]> {
    return this.getAll(`${metaAccountId}/insights`, {
      level,
      date_preset: "last_30d",
      time_increment: "1",
      fields: INSIGHT_FIELDS,
    });
  }

  getObjects(metaAccountId: string, level: Level): Promise<MetaObject[]> {
    const edge = level === "ad" ? "ads" : level === "adset" ? "adsets" : "campaigns";
    const fields = level === "ad" ? "id,name,effective_status,adset_id" : "id,name,effective_status,daily_budget,lifetime_budget";
    return this.getAll(`${metaAccountId}/${edge}`, { fields });
  }
}
