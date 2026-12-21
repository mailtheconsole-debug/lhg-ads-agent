# LHG Ads Agent

Watches Meta ad accounts for multiple clients and sends each client a daily plain-English Telegram report. See [CLAUDE.md](CLAUDE.md) for the full spec.

**Current phase: 2, rules + recommendations (dry run).** The rules engine proposes decisions and you approve or reject them in Telegram, but approving only records your choice. No write tools exist yet, so nothing can change a live campaign.

## How it works

1. Cron fires daily at 07:00 Lagos (06:00 UTC) and puts one job per active client on a Cloudflare Queue.
2. Each job runs one client in its own Worker invocation: decrypts that client's Meta token, pulls yesterday / last 3 days / last 7 days at campaign, ad set and ad level, and saves snapshots.
3. The rules engine (`src/rules.ts`, pure, no API calls) checks every active ad and ad set against fixed thresholds: early-signal rules (dead hook, weak hold, low CTR, expensive click, early winner) and conversion rules (kill, bleeder, scale, fatigue). Objects changed in the last 72h and objects with too little spend are skipped.
4. Claude writes the briefing and explains each decision. It can downgrade a decision to "watch" with a reason and drafts 3 copy angles for dead hooks and fatigue. It cannot add a decision, make one stronger, or set a threshold.
5. The report goes to that client's Telegram chat, followed by one message per pending decision with Approve / Reject buttons. Rejecting asks for an optional reason. Unanswered decisions expire when the next day's report arrives. Failures alert `TELEGRAM_ADMIN_CHAT_ID`.

### Tuning the rules

Defaults are in `DEFAULT_RULES` in `src/rules.ts`. Override per client (`account_id` null) or per account by adding a row to `rules_overrides`, for example `rule_name = 'kill'`, `params = {"spend_multiple": 3}` or `{"enabled": false}`. Budget increases are capped at 20% in code, whatever the override says. Targets (`target_cpa`, `target_cpc`, `target_ctr` in percent, `target_hook_rate` as a fraction, `daily_budget_cap`) live on `accounts`; rules that need a missing target are skipped. `accounts.analyst_notes` gives Claude context the numbers can't show.

Every database query goes through `ClientDb`, which is bound to one `client_id`. `test/isolation.test.ts` proves client A's run never touches client B.

## Setup

```powershell
npm install
npm run gen_secrets      # creates .dev.vars, generates ENCRYPTION_KEY + ADMIN_TOKEN
```

Fill in the rest of `.dev.vars` (git-ignored). Then:

```powershell
npm run migrate          # creates tables in Supabase (RLS on, service_role only)
npm run add_client -- --name "Levi Henry Group" --business-type agency --telegram-chat-id-env TELEGRAM_ADMIN_CHAT_ID --accounts-env META_AD_ACCOUNT_IDS --token-env META_ACCESS_TOKEN
npm run run_once -- --client <client_id> --no-telegram   # preview the report in the terminal
npm run run_once -- --client <client_id>                 # send it for real
```

## Adding a client

A config step, no code change. The token is read from `.dev.vars` or a hidden prompt, never from the command line:

```powershell
npm run add_client -- --name "Acme Ltd" --business-type ecommerce --telegram-chat-id 123456789 --accounts act_111,act_222 --objective purchase --target-cpa 5000
```

Add `--dry-run-check` to validate the token and accounts without writing anything.

## Deploy

```powershell
npx wrangler login
npx wrangler queues create ads-agent-clients
npx wrangler secret put ANTHROPIC_API_KEY     # repeat for each secret below
npx wrangler deploy
```

Secrets the Worker needs: `ANTHROPIC_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ADMIN_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `ENCRYPTION_KEY`, `ADMIN_TOKEN` (optional: `TELEGRAM_APPROVER_IDS`, comma-separated Telegram user ids allowed to approve; defaults to the admin chat id).

After the first deploy, point the bot's button clicks at the Worker: `npm run set_webhook -- --url https://<worker>.workers.dev`. (Meta tokens live encrypted in the database, not in Worker secrets.)

Manual trigger after deploy: `POST /run` (all clients) or `POST /run?client_id=<uuid>`, with header `Authorization: Bearer <ADMIN_TOKEN>`.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Vitest suite (rules, isolation, webhook, metrics, crypto, report) |
| `npm run typecheck` | TypeScript check |
| `npm run dev` | `wrangler dev` with a test cron endpoint at `/__scheduled` |
| `npm run migrate` | Apply `supabase/migrations/*.sql` once each |
| `npm run add_client` | Add a client + ad accounts |
| `npm run run_once` | Run the daily report locally |
| `npm run set_webhook` | Register the Telegram webhook for Approve / Reject buttons |
