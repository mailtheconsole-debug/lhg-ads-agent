# LHG Ads Agent

Watches Meta ad accounts for multiple clients and sends each client a daily plain-English Telegram report. See [CLAUDE.md](CLAUDE.md) for the full spec.

**Current phase: 1, read-only reporter.** No write tools exist. Nothing can change a live campaign.

## How it works

1. Cron fires daily at 07:00 Lagos (06:00 UTC) and puts one job per active client on a Cloudflare Queue.
2. Each job runs one client in its own Worker invocation: decrypts that client's Meta token, pulls yesterday / last 3 days / last 7 days at campaign, ad set and ad level, and saves snapshots.
3. Claude writes a plain-English analysis from the numbers (it never sets thresholds).
4. The report goes to that client's Telegram chat. Failures alert `TELEGRAM_ADMIN_CHAT_ID`.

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

Secrets the Worker needs: `ANTHROPIC_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ADMIN_CHAT_ID`, `ENCRYPTION_KEY`, `ADMIN_TOKEN`. (Meta tokens live encrypted in the database, not in Worker secrets.)

Manual trigger after deploy: `POST /run` (all clients) or `POST /run?client_id=<uuid>`, with header `Authorization: Bearer <ADMIN_TOKEN>`.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Vitest suite (isolation, metrics, crypto, report) |
| `npm run typecheck` | TypeScript check |
| `npm run dev` | `wrangler dev` with a test cron endpoint at `/__scheduled` |
| `npm run migrate` | Apply `supabase/migrations/*.sql` once each |
| `npm run add_client` | Add a client + ad accounts |
| `npm run run_once` | Run the daily report locally |
