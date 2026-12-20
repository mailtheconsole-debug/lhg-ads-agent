// Applies supabase/migrations/*.sql in order, once each. Uses SUPABASE_DB_URL.
import { readdirSync, readFileSync } from "node:fs";
import postgres from "postgres";
import { loadDevVars, required } from "./devvars";

loadDevVars();
const sql = postgres(required("SUPABASE_DB_URL"), { ssl: "require", max: 1, onnotice: () => {} });

try {
  await sql`create table if not exists public._migrations (name text primary key, applied_at timestamptz not null default now())`;
  await sql`alter table public._migrations enable row level security`;
  await sql`revoke all on public._migrations from anon, authenticated`;
  const done = new Set((await sql<{ name: string }[]>`select name from public._migrations`).map((r) => r.name));

  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(".sql")).sort();
  for (const f of files) {
    if (done.has(f)) {
      console.log(`skip  ${f}`);
      continue;
    }
    const body = readFileSync(`supabase/migrations/${f}`, "utf8");
    await sql.begin(async (tx) => {
      await tx.unsafe(body);
      await tx`insert into public._migrations (name) values (${f})`;
    });
    console.log(`apply ${f}`);
  }
  console.log("Migrations up to date.");
} catch (e) {
  // postgres errors don't include the connection string.
  console.error(`Migration failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  await sql.end();
}
