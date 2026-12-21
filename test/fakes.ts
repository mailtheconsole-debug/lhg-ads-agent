// Test doubles: an in-memory Supabase query builder that logs every query,
// and a fake Meta Graph API.

type Row = Record<string, unknown>;

export interface QueryLog {
  table: string;
  op: "select" | "insert" | "upsert" | "update" | "delete";
  filters: [string, unknown][];
  rows?: Row[];
}

export class FakeSupabase {
  readonly log: QueryLog[] = [];
  constructor(readonly tables: Record<string, Row[]>) {}
  from(table: string) {
    return new FakeQuery(this, table);
  }
}

let idSeq = 0;

class FakeQuery {
  private op: QueryLog["op"] = "select";
  private filters: [string, unknown][] = [];
  private payload: Row[] | Row | undefined;
  private mode: "many" | "single" | "maybe" = "many";

  constructor(private readonly sb: FakeSupabase, private readonly table: string) {}

  select() { return this; }
  eq(k: string, v: unknown) { this.filters.push([k, v]); return this; }
  gte(k: string, v: unknown) { this.filters.push([`${k}>=`, v]); return this; }
  insert(rows: Row | Row[]) { this.op = "insert"; this.payload = rows; return this; }
  upsert(rows: Row[]) { this.op = "upsert"; this.payload = rows; return this; }
  update(v: Row) { this.op = "update"; this.payload = v; return this; }
  delete() { this.op = "delete"; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }

  private matches(r: Row) {
    return this.filters.every(([k, v]) => (k.endsWith(">=") ? String(r[k.slice(0, -2)]) >= String(v) : r[k] === v));
  }

  private exec(): { data: unknown; error: null } {
    const t = (this.sb.tables[this.table] ??= []);
    const rows = Array.isArray(this.payload) ? this.payload : this.payload ? [this.payload] : undefined;
    this.sb.log.push({ table: this.table, op: this.op, filters: [...this.filters], rows: this.op === "update" ? undefined : rows });

    let data: Row[] = [];
    if (this.op === "select") data = t.filter((r) => this.matches(r));
    if (this.op === "insert" || this.op === "upsert") {
      data = rows!.map((r) => ({ id: r["id"] ?? `gen-${++idSeq}`, ...r }));
      t.push(...data);
    }
    if (this.op === "update") {
      data = t.filter((r) => this.matches(r));
      for (const r of data) Object.assign(r, this.payload);
    }
    if (this.op === "delete") {
      this.sb.tables[this.table] = t.filter((r) => !this.matches(r));
    }
    if (this.mode === "many") return { data, error: null };
    return { data: data[0] ?? null, error: null };
  }

  then<A, B>(onOk?: ((v: { data: unknown; error: null }) => A) | null, onErr?: ((e: unknown) => B) | null) {
    return Promise.resolve().then(() => this.exec()).then(onOk, onErr);
  }
}

export interface MetaCall {
  token: string | null;
  path: string;
  url: string;
}

/** Fake Graph API: one active video ad and one image ad per account. */
export function fakeMetaFetch(calls: MetaCall[], failAccounts: Set<string> = new Set()): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ token: auth?.replace(/^Bearer /, "") ?? null, path: url.pathname, url: url.toString() });

    const parts = url.pathname.split("/").filter(Boolean); // [v26.0, act_x, edge]
    const act = parts[1] ?? "";
    const edge = parts[2];
    if (failAccounts.has(act)) {
      return Response.json({ error: { message: "User request limit reached", code: 17 } }, { status: 400 });
    }
    if (edge === "insights") {
      const level = url.searchParams.get("level");
      const base = { date_start: "2026-12-13", date_stop: "2026-12-19" };
      const rows =
        level === "campaign"
          ? [{ ...base, campaign_id: `${act}-c1`, campaign_name: `${act} campaign`, spend: "120.00", impressions: "20000", inline_link_clicks: "300", actions: [{ action_type: "purchase", value: "4" }] }]
          : level === "adset"
            ? [{ ...base, adset_id: `${act}-as1`, adset_name: `${act} adset`, spend: "120.00", impressions: "20000", inline_link_clicks: "300" }]
            : [
                { ...base, ad_id: `${act}-video`, ad_name: `${act} video ad`, spend: "80.00", impressions: "15000", inline_link_clicks: "250", inline_link_click_ctr: "1.67", cost_per_inline_link_click: "0.32",
                  actions: [{ action_type: "video_view", value: "4500" }, { action_type: "omni_purchase", value: "4" }, { action_type: "purchase", value: "4" }],
                  video_thruplay_watched_actions: [{ action_type: "video_view", value: "900" }] },
                { ...base, ad_id: `${act}-image`, ad_name: `${act} image ad`, spend: "40.00", impressions: "5000", inline_link_clicks: "20", inline_link_click_ctr: "0.40", cost_per_inline_link_click: "2.00", actions: [] },
              ];
      return Response.json({ data: rows });
    }
    if (edge === "ads") return Response.json({ data: [{ id: `${act}-video`, name: `${act} video ad`, effective_status: "ACTIVE" }, { id: `${act}-image`, name: `${act} image ad`, effective_status: "ACTIVE" }] });
    if (edge === "adsets") return Response.json({ data: [{ id: `${act}-as1`, name: `${act} adset`, effective_status: "ACTIVE", daily_budget: "500000" }] });
    if (edge === "campaigns") return Response.json({ data: [{ id: `${act}-c1`, name: `${act} campaign`, effective_status: "ACTIVE" }] });
    return Response.json({ error: { message: "unknown path" } }, { status: 404 });
  }) as typeof fetch;
}

export interface SentMessage {
  chatId: string;
  html: string;
  buttons?: { text: string; data: string }[][];
  messageId: number;
}

/** Records every Telegram call instead of sending it. */
export class FakeNotifier {
  sent: SentMessage[] = [];
  edits: { chatId: string; messageId: number; html: string }[] = [];
  answers: { id: string; text: string }[] = [];
  private nextId = 1000;

  async send(chatId: string, html: string) {
    this.sent.push({ chatId, html, messageId: this.nextId++ });
  }
  async sendWithButtons(chatId: string, html: string, buttons: { text: string; data: string }[][]) {
    const messageId = this.nextId++;
    this.sent.push({ chatId, html, buttons, messageId });
    return messageId;
  }
  async editMessage(chatId: string, messageId: number, html: string) {
    this.edits.push({ chatId, messageId, html });
  }
  async answerCallback(id: string, text: string) {
    this.answers.push({ id, text });
  }
  async sendForceReply(chatId: string, html: string) {
    const messageId = this.nextId++;
    this.sent.push({ chatId, html, messageId });
    return messageId;
  }
}
