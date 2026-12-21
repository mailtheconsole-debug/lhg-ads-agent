// Points the Telegram bot's button clicks at the deployed Worker.
//   npm run set_webhook -- --url https://<worker>.workers.dev
// Uses TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from .dev.vars. Prints no secrets.
import { CliError, loadDevVars, parseArgs, required, runCli } from "./devvars";

runCli(async () => {
  loadDevVars();
  const args = parseArgs(process.argv.slice(2));
  const base = args["url"];
  if (!base || base === "true" || !/^https:\/\//.test(base)) throw new CliError("Pass --url https://<your-worker>.workers.dev");
  const token = required("TELEGRAM_BOT_TOKEN");
  const call = async (method: string, body: unknown) => {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as { ok: boolean; description?: string; result?: Record<string, unknown> };
  };
  const set = await call("setWebhook", {
    url: `${base.replace(/\/$/, "")}/telegram`,
    secret_token: required("TELEGRAM_WEBHOOK_SECRET"),
    allowed_updates: ["callback_query", "message"],
    drop_pending_updates: true,
  });
  if (!set.ok) throw new CliError(`setWebhook failed: ${set.description ?? "unknown error"}`);
  const info = await call("getWebhookInfo", {});
  const r = info.result ?? {};
  console.log(`Webhook set: ${String(r["url"])} · pending ${String(r["pending_update_count"] ?? 0)}${r["last_error_message"] ? ` · last error: ${String(r["last_error_message"])}` : ""}`);
});
