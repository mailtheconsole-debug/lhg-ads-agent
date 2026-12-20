// Loads .dev.vars (git-ignored) into process.env for local scripts.
import { existsSync, readFileSync } from "node:fs";
import { parse } from "dotenv";

export function loadDevVars(path = ".dev.vars"): void {
  if (!existsSync(path)) return;
  const vars = parse(readFileSync(path));
  for (const [k, v] of Object.entries(vars)) {
    if (process.env[k] === undefined && v !== "") process.env[k] = v;
  }
}

export function required(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name}. Add it to .dev.vars.`);
    process.exit(1);
  }
  return v;
}

export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = "true";
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}
