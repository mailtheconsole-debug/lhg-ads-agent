// Adds a client and their ad accounts. A config step, never a code change.
//
// Usage (token is never passed on the command line):
//   npm run add_client -- --name "Levi Henry Group" --business-type agency \
//     --telegram-chat-id 123456 --accounts act_1,act_2 --token-env META_ACCESS_TOKEN
//
// Options:
//   --name               required
//   --business-type      e.g. ecommerce, coaching, agency
//   --approval-mode      levi_approves (default) | client_approves
//   --telegram-chat-id   chat id, or --telegram-chat-id-env NAME to read from .dev.vars
//   --accounts           comma-separated act_ ids, or --accounts-env NAME
//   --token-env NAME     env/.dev.vars variable holding the Meta token;
//                        if omitted you are prompted (input hidden)
//   --objective          purchase | lead (applied to all accounts)
//   --target-cpa --target-cpc --target-ctr --target-hook-rate --target-roas --daily-budget-cap
//   --dry-run-check      validate only, write nothing

import { stdin, stdout } from "node:process";
import { decryptSecret, encryptSecret } from "../src/crypto";
import { makeSupabase } from "../src/db";
import { MetaClient } from "../src/meta";
import { loadDevVars, parseArgs, required } from "./devvars";

loadDevVars();
const args = parseArgs(process.argv.slice(2));

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    stdout.write(question);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          stdin.setRawMode?.(false);
          stdin.pause();
          stdin.off("data", onData);
          stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (c === "\u0003") process.exit(1);
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

const fromEnvOrArg = (argName: string): string | undefined => {
  const envName = args[`${argName}-env`];
  return envName ? process.env[envName] : args[argName];
};
const optNum = (k: string): number | null => (args[k] !== undefined ? Number(args[k]) : null);

const name = args["name"];
if (!name) {
  console.error('Missing --name. Example: npm run add_client -- --name "Acme Ltd" --accounts act_123 --telegram-chat-id 123');
  process.exit(1);
}
const approvalMode = args["approval-mode"] ?? "levi_approves";
if (!["levi_approves", "client_approves"].includes(approvalMode)) {
  console.error("--approval-mode must be levi_approves or client_approves");
  process.exit(1);
}
const accountIds = (fromEnvOrArg("accounts") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (accountIds.length === 0 || accountIds.some((a) => !/^act_\d+$/.test(a))) {
  console.error("Provide --accounts (or --accounts-env) as comma-separated ids like act_123456");
  process.exit(1);
}
const telegramChatId = fromEnvOrArg("telegram-chat-id") ?? null;

const token = args["token-env"] ? process.env[args["token-env"]] : await promptHidden("Meta access token (hidden): ");
if (!token) {
  console.error("No Meta token provided.");
  process.exit(1);
}

const encryptionKey = required("ENCRYPTION_KEY");
const meta = new MetaClient(token, process.env["META_API_VERSION"] ?? "v26.0");

console.log(`Checking ${accountIds.length} ad account(s) with Meta...`);
const infos = [];
for (const id of accountIds) {
  try {
    const info = await meta.getAccountInfo(id);
    console.log(`  ok  ${id}  ${info.name}  (${info.currency})`);
    infos.push({ id, info });
  } catch (e) {
    console.error(`  FAIL ${id}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

if (args["dry-run-check"]) {
  console.log("Validation passed. --dry-run-check set, nothing written.");
  process.exit(0);
}

const encrypted = await encryptSecret(token, encryptionKey);
if ((await decryptSecret(encrypted, encryptionKey)) !== token) throw new Error("Encryption round-trip failed");

const sb = makeSupabase(required("SUPABASE_URL"), required("SUPABASE_SERVICE_ROLE_KEY"));
const { data: client, error: cErr } = await sb
  .from("clients")
  .insert({
    name,
    business_type: args["business-type"] ?? null,
    approval_mode: approvalMode,
    telegram_chat_id: telegramChatId,
    meta_token_encrypted: encrypted,
    status: "active",
  })
  .select("id")
  .single();
if (cErr || !client) {
  console.error(`Could not create client: ${cErr?.message}`);
  process.exit(1);
}

const { error: aErr } = await sb.from("accounts").insert(
  infos.map(({ id, info }) => ({
    client_id: client.id,
    meta_account_id: id,
    name: info.name,
    currency: info.currency,
    objective: args["objective"] ?? null,
    target_cpa: optNum("target-cpa"),
    target_cpc: optNum("target-cpc"),
    target_ctr: optNum("target-ctr"),
    target_hook_rate: optNum("target-hook-rate"),
    target_roas: optNum("target-roas"),
    daily_budget_cap: optNum("daily-budget-cap"),
    dry_run: true,
  })),
);
if (aErr) {
  await sb.from("clients").delete().eq("id", client.id);
  console.error(`Could not create accounts (client rolled back): ${aErr.message}`);
  process.exit(1);
}

console.log(`\nAdded client "${name}" with ${infos.length} account(s).`);
console.log(`client_id: ${client.id}`);
console.log(`Test it: npm run run_once -- --client ${client.id}`);
