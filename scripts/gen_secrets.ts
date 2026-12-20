// Creates .dev.vars from the example if missing, and fills ENCRYPTION_KEY and
// ADMIN_TOKEN with fresh random values if they are empty. Prints no values.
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
writeFileSync(path, text);
console.log(filled.length ? `Generated: ${filled.join(", ")} (values written to .dev.vars, not shown)` : "Nothing to generate; values already set.");
