# Ads Agent: Build Spec

An AI agent that watches Meta ad accounts, makes ad decisions using fixed operator rules, explains each decision in plain English, and only changes live campaigns after the owner approves.

Owner: Levi Henry (Levi Henry Group). Built with Claude Code. Built multi-client from day one. Levi is client #1; other clients are onboarded once it runs reliably on his own accounts. Future goal: sell as SaaS to clients and bootcamp students.

## Multi-client design (applies to every phase)

- Every table row belongs to a client. No query runs without a `client_id` filter.
- Each client has their own Meta token, ad accounts, rules, targets, and Telegram chat.
- Tokens are stored encrypted in the database (key in `ENCRYPTION_KEY` env var). Levi's own token can start in `.env` for Phase 1, then move to the database before client #2.
- Approval modes per client: `levi_approves` (managed service, Levi approves everything) or `client_approves` (client gets the buttons, Levi gets a copy).
- One client's data, errors, or rate limits must never affect another client's run. Each client is processed in its own loop with its own error handling.
- Adding a client is a config step (a new row + token), never a code change.

## Core principles

1. **Rules decide, Claude explains.** Kill, scale, and fatigue thresholds live in code as deterministic rules. Claude reads the numbers, applies context, writes the reasoning, and drafts new copy angles. Claude never invents a threshold.
2. **Read freely, write with approval.** Every change to a live campaign goes into an approval queue first. Nothing executes without an explicit "approve" from the owner.
3. **The agent never creates or launches new ads.** It can pause, resume, and adjust budgets on approval. New ads are built by hand in Ads Manager.
4. **Everything is logged.** Every snapshot, decision, approval, and executed action is stored with a timestamp and reason.
5. **Hard safety caps in code:** max budget increase per action (default 20%), max total daily spend change per account, no edits during the 72-hour learning window after a change, dry-run mode on by default.

## Stack

- Language: TypeScript (runs natively on Cloudflare Workers)
- Agent: Anthropic TypeScript SDK (`@anthropic-ai/sdk`) using the Messages API with tool use. No Claude Agent SDK (it needs a Node process and does not run on Workers).
- Ads data: Meta Marketing API (Graph API, latest stable version) called directly with `fetch`. No Meta SDK.
- Deploy: Wrangler CLI (`wrangler deploy`)
- Database: Supabase (Postgres)
- Scheduler: Cloudflare Workers cron trigger (free), daily 7:00 Africa/Lagos (06:00 UTC). GitHub Actions scheduled workflow is the fallback.
- Notifications + approvals: Telegram bot (free, inline Approve / Reject buttons). Approval button clicks hit a Telegram webhook on a Cloudflare Worker.
- Dashboard (phase 5): Next.js on Cloudflare Pages or Vercel free tier, reading from Supabase
- Secrets in environment variables only, never in code or git

### No paid third-party tools

The only paid service is the Anthropic API (Claude). Everything else must run on free tiers: Meta Marketing API, Telegram Bot API, Supabase free tier, Cloudflare free tier, GitHub. Do not add Windsor, Adspirer, Zapier, Make, or any paid SaaS. If a feature seems to need a paid tool, stop and ask Levi first.

Supabase project settings: RLS is on by default for new tables and tables are NOT auto-exposed to the Data API. Every migration that creates a table must enable RLS and explicitly grant access to the `service_role` only. Never grant table access to `anon` or `authenticated` until the Phase 5 dashboard, and then only with RLS policies scoped by client.

Free tier notes:
- Supabase free projects pause after 7 days with no activity. The daily run keeps it active.
- Cloudflare Workers have short CPU limits per request. Process one client per invocation (fan out with a queue of client IDs or one cron call per client) so long runs never time out. If this becomes a problem, move the daily job to GitHub Actions.

## Meta access setup (owner does this once)

1. Create an app at developers.facebook.com (type: Business)
2. In Business Manager, create a System User with Admin role
3. Assign the ad account(s) to the System User
4. Generate a System User token with `ads_read` and `ads_management` permissions
5. Store as `META_ACCESS_TOKEN`, plus `META_AD_ACCOUNT_IDS` (comma separated, with `act_` prefix)

## Data model (Supabase)

- `clients`: id, name, business_type, approval_mode, telegram_chat_id, meta_token_encrypted, token_expires_at, status (active/paused), created_at
- `accounts`: id, client_id, meta_account_id, name, currency, target_cpa, target_cpc, target_ctr, target_hook_rate, target_roas, objective, daily_budget_cap, dry_run (default true), rules_profile
- `rules_overrides`: client_id, account_id (nullable), rule_name, params (json)
- `snapshots`: client_id, account_id, level (campaign/adset/ad), object_id, date, spend, impressions, reach, frequency, clicks, ctr, cpc, cpm, video_3s_views, thruplays, hook_rate (3s views / impressions), hold_rate (thruplays / 3s views), conversions, cpa, roas, status, budget
- `decisions`: id, client_id, account_id, object_id, rule_triggered, action (pause/resume/budget_up/budget_down/flag), proposed_value, reasoning, est_impact, status (pending/approved/rejected/executed/failed), created_at
- `actions_log`: client_id, decision_id, approved_by, executed_at, api_response, before_value, after_value
- `changes_history`: client_id, object_id, changed_at (used for the 72-hour learning window)

## Decision rules (defaults, editable per account)

Levi makes fast calls from early signals. Early-signal rules run first and can act within 24 to 48 hours, before purchases or leads come in. Conversion rules confirm or override them once enough conversions exist.

### Early-signal rules (run first)

Default thresholds below are placeholders until Levi confirms his own numbers.

| Rule | Trigger | Proposed action |
|---|---|---|
| Dead hook | Video ad with 1,000+ impressions and hook rate < 20% | Pause ad, flag for new hook |
| Weak hold | Hook rate OK but hold rate < 25% | Flag: hook works, body loses people |
| Low CTR | 1,000+ impressions and link CTR < 0.8% | Pause ad |
| Expensive click | 50+ link clicks and CPC > 1.5x account target CPC | Pause ad or flag targeting |
| Early winner | Hook rate, CTR and CPC all better than target after 1,000+ impressions | Mark as winner, protect from early-signal kills |

### Conversion rules

| Rule | Trigger | Proposed action |
|---|---|---|
| Kill | Spend >= 2.5x target CPA with 0 conversions | Pause ad set or ad |
| Bleeder | CPA > 1.5x target over last 3 days, spend >= 2x target CPA | Pause or cut budget 30% |
| Scale | CPA <= 0.8x target for 3 straight days, >= 3 conversions | Raise budget 20% |
| Fatigue | Frequency > 3 and CTR down 30%+ vs first 3 days | Flag for new creative, draft 3 copy angles |
| Learning | Object changed in last 72 hours | No action, note only |
| Low data | Spend < 1x target CPA | No action, keep watching |

All rules skip objects in the learning window and respect the safety caps.

## Agent tools

Read tools (no approval needed):
- `get_accounts()`
- `get_insights(account_id, level, date_range)`
- `get_object_status(object_id)`
- `get_decision_history(object_id)`

Write tools (only callable by the executor after approval, never directly by the model during analysis):
- `pause_object(object_id)`
- `resume_object(object_id)`
- `set_daily_budget(object_id, amount)`

## Daily flow

1. Cron fires at 7:00 Lagos time
2. Loop through each active client, then each of their accounts. Pull insights for yesterday, last 3 days, last 7 days
3. Save snapshots
4. Run rules engine, producing candidate decisions
5. Claude agent reviews candidates with full context, writes reasoning and estimated impact, can downgrade a decision to "watch" with a reason, drafts copy angles for fatigued creatives
6. Save decisions as pending
7. Send each client's Telegram report to the right chat (based on approval_mode): summary, top winners, money burners, each pending decision with Approve / Reject buttons
8. On Approve: executor re-checks the rule against fresh data, runs the write tool, logs before/after, confirms in Telegram
9. On Reject: log it with optional reason (feeds future tuning)

## Build phases

- **Phase 1: Read-only reporter (multi-client schema).** Full multi-client schema, Levi seeded as client #1, Meta connection, snapshots, daily Telegram report with plain-English analysis. No write tools exist yet. Include a CLI command `add_client` so a second client can be added without code changes.
- **Phase 2: Rules + recommendations.** Rules engine with per-client overrides, decisions table, Claude reasoning, approval buttons that only record the choice (dry run).
- **Phase 3: Execution.** Executor with safety caps, re-check before acting, full logging including who approved. Dry-run flag turned off per account.
- **Phase 4: Onboard client #2.** Move tokens into encrypted database storage, token expiry alerts, client-facing report wording, `client_approves` mode. Run Levi + one real client side by side for 2+ weeks.
- **Phase 5: Dashboard.** Next.js dashboard: Levi sees all clients, each client sees only their own. TikTok via TikTok Marketing API.
- **Phase 6: SaaS.** Auth, self-serve onboarding with Meta login (Facebook Login for Business, requires Meta App Review), billing through a Nigerian/international payment provider Levi already uses, optional WhatsApp Cloud API notifications (Meta charges per conversation, so keep Telegram as the free default).

## Coding rules for Claude Code

- Build one phase at a time. Do not start the next phase until the current one runs end to end.
- Write tests for the rules engine with fake snapshot data before connecting it to live accounts.
- Every write path checks `DRY_RUN` first.
- Never print or log access tokens.
- Keep the rules engine in its own module (`src/rules.ts`) with no API calls inside it. Test it with Vitest.
- Local development: `wrangler dev`, with secrets in `.dev.vars` (git-ignored). Production secrets set with `wrangler secret put`.
- Write a test that proves client A's run never reads or writes client B's data.
