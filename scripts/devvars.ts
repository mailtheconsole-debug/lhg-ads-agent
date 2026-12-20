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
  if (!v) throw new CliError(`Missing ${name}. Add it to .dev.vars.`);
  return v;
}

/**
 * Parses --flag value pairs. Words after a flag up to the next --flag are
 * joined with spaces, because PowerShell's npm wrapper strips quotes and
 * splits "Levi Henry Group" into three arguments.
 */
export function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  let key: string | null = null;
  for (const a of argv) {
    if (a.startsWith("--")) {
      key = a.slice(2);
      out[key] = "true";
    } else if (key) {
      out[key] = out[key] === "true" ? a : `${out[key]} ${a}`;
    }
  }
  return out;
}

/** Thrown for user-facing errors; the script prints the message and exits 1. */
export class CliError extends Error {}

/** Runs a script body and sets the exit code without calling process.exit,
 *  which crashes Node on Windows while network handles are closing. */
export function runCli(main: () => Promise<void>): void {
  main().catch((e) => {
    console.error(e instanceof CliError ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
