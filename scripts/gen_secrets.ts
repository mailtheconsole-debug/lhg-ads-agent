// Creates .dev.vars from the example if missing, and fills ENCRYPTION_KEY and
// ADMIN_TOKEN (and TELEGRAM_WEBHOOK_SECRET) with fresh random values if they
// are empty or missing. Prints no values.
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyB64 } from "../src/crypto";

const path = ".dev.vars";
if (!existsSync(path)) copyFileSync(".dev.vars.example", path);

let text = readFileSync(path, "utf8");
const filled: string[] = [];
for (const name of ["ENCRYPTION_KEY", "ADMIN_TOKEN"]) {
  const re = new RegExp(`^${name}=\\s*$`, "m");
  if (re.test(text)) {
    text = text.replace(re, `${name}=${generateKeyB64()}`);
    filled.push(name);
  }
}
// Telegram allows only A-Z a-z 0-9 _ - in a webhook secret, so use hex.
const hex = () => randomBytes(32).toString("hex");
if (/^TELEGRAM_WEBHOOK_SECRET=\s*$/m.test(text)) {
  text = text.replace(/^TELEGRAM_WEBHOOK_SECRET=\s*$/m, `TELEGRAM_WEBHOOK_SECRET=${hex()}`);
  filled.push("TELEGRAM_WEBHOOK_SECRET");
} else if (!/^TELEGRAM_WEBHOOK_SECRET=/m.test(text)) {
  text = `${text.replace(/\s*$/, "")}\nTELEGRAM_WEBHOOK_SECRET=${hex()}\n`;
  filled.push("TELEGRAM_WEBHOOK_SECRET");
}
writeFileSync(path, text);
console.log(filled.length ? `Generated: ${filled.join(", ")} (values written to .dev.vars, not shown)` : "Nothing to generate; values already set.");
