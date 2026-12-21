// Runs the daily report locally for one client (or all), using .dev.vars.
//   npm run run_once -- --client <uuid>
//   npm run run_once -- --all
//   add --no-telegram to skip sending, --no-claude to skip the analysis
import { ClaudeAnalyst } from "../src/analyst";
import { makeSupabase, SupabaseDb } from "../src/db";
import { MetaClient } from "../src/meta";
import { runClient } from "../src/run";
import { TelegramNotifier, type Notifier } from "../src/telegram";
import { CliError, loadDevVars, parseArgs, required, runCli } from "./devvars";

/** Prints what would be sent to Telegram instead of sending it. */
function printNotifier(): Notifier {
  let id = 1;
  const show = (label: string, html: string) => console.log(`\n--- ${label} (not sent) ---\n${html}\n`);
  return {
    send: async (_chat, html) => show("message", html),
    sendWithButtons: async (_chat, html, buttons) => {
      show(`decision [${buttons.flat().map((b) => b.text).join(" | ")}]`, html);
      return id++;
    },
    editMessage: async (_chat, _id, html) => show("edit", html),
    answerCallback: async () => {},
    sendForceReply: async (_chat, html) => (show("reply prompt", html), id++),
  };
}

runCli(async () => {
  loadDevVars();
  const args = parseArgs(process.argv.slice(2));

  const db = new SupabaseDb(makeSupabase(required("SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY")));
  const notifier: Notifier = args["no-telegram"]
    ? printNotifier()
    : new TelegramNotifier(required("TELEGRAM_BOT_TOKEN"));

  const deps = {
    db,
    makeMeta: (token: string) => new MetaClient(token, process.env["META_API_VERSION"] ?? "v26.0"),
    analyst: args["no-claude"] ? null : new ClaudeAnalyst(required("ANTHROPIC_API_KEY"), process.env["CLAUDE_MODEL"] ?? "claude-opus-5-5"),
    notifier,
    encryptionKey: required("ENCRYPTION_KEY"),
    adminChatId: process.env["TELEGRAM_ADMIN_CHAT_ID"],
  };

  const ids = args["all"] ? await db.listActiveClientIds() : args["client"] && args["client"] !== "true" ? [args["client"]] : [];
  if (ids.length === 0) throw new CliError("Pass --client <uuid> or --all");

  let failed = false;
  for (const id of ids) {
    const r = await runClient(deps, id);
    console.log(`client ${id}: ${r.status} · ${r.accounts} account(s) · ${r.snapshots} snapshots · ${r.decisions ?? 0} decision(s)${r.error ? ` · ${r.error}` : ""}`);
    if (r.status === "failed") failed = true;
  }
  if (failed) process.exitCode = 1;
});
