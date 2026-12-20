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
import { MetaClient, type MetaAccountInfo } from "../src/meta";
import { CliError, loadDevVars, parseArgs, required, runCli } from "./devvars";

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    stdout.write(question);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = () => {
      stdin.setRawMode?.(false);
      stdin.pause();
      stdin.off("data", onData);
      stdout.write("\n");
    };
    const onData = (ch: string) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          done();
          resolve(value.trim());
          return;
        }
        if (c === "\u0003") {
          done();
          reject(new CliError("Cancelled."));
          return;
        }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on("data", onData);
  });
}

runCli(async () => {
  loadDevVars();
  const args = parseArgs(process.argv.slice(2));
  const fromEnvOrArg = (argName: string): string | undefined => {
    const envName = args[`${argName}-env`];
    return envName ? process.env[envName] : args[argName];
  };
  const optNum = (k: string): number | null => {
    if (args[k] === undefined) return null;
    const n = Number(args[k]);
    if (!Number.isFinite(n)) throw new CliError(`--${k} must be a number`);
    return n;
  };

  const name = args["name"];
  if (!name || name === "true") {
    throw new CliError('Missing --name. Example: npm run add_client -- --name "Acme Ltd" --accounts act_123 --telegram-chat-id 123');
  }
  const approvalMode = args["approval-mode"] ?? "levi_approves";
  if (!["levi_approves", "client_approves"].includes(approvalMode)) {
    throw new CliError("--approval-mode must be levi_approves or client_approves");
  }
  const accountIds = (fromEnvOrArg("accounts") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (accountIds.length === 0 || accountIds.some((a) => !/^act_\d+$/.test(a))) {
    throw new CliError("Provide --accounts (or --accounts-env) as comma-separated ids like act_123456");
  }
  const telegramChatId = fromEnvOrArg("telegram-chat-id") ?? null;

  const token = args["token-env"] ? process.env[args["token-env"]] : await promptHidden("Meta access token (hidden): ");
  if (!token) throw new CliError("No Meta token provided.");

  const encryptionKey = required("ENCRYPTION_KEY");
  const meta = new MetaClient(token, process.env["META_API_VERSION"] ?? "v26.0");

  console.log(`Client: ${name}`);
  console.log(`Checking ${accountIds.length} ad account(s) with Meta...`);
  const infos: { id: string; info: MetaAccountInfo }[] = [];
  for (const id of accountIds) {
    try {
      const info = await meta.getAccountInfo(id);
      console.log(`  ok  ${id}  ${info.name}  (${info.currency})`);
      infos.push({ id, info });
    } catch (e) {
      throw new CliError(`  FAIL ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (args["dry-run-check"]) {
    console.log("Validation passed. --dry-run-check set, nothing written.");
    return;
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
  if (cErr || !client) throw new CliError(`Could not create client: ${cErr?.message}`);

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
    throw new CliError(`Could not create accounts (client rolled back): ${aErr.message}`);
  }

  console.log(`\nAdded client "${name}" with ${infos.length} account(s).`);
  console.log(`client_id: ${client.id}`);
  console.log(`Test it: npm run run_once -- --client ${client.id}`);
});
