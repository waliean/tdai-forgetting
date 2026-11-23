/**
 * Index integrity probe for `l1_records`.
 *
 * Why this exists: `docs/design/补丁落地验证-2026-10-26.md` §8.7 recorded a failure where
 * writing to the mounted WAL database from the Windows host while the container held it
 * left `idx_l1_state` stale. `UPDATE` returned `changes: 1`, a point lookup by primary key
 * returned the new value, and every query that used the index returned the old one. The
 * archive looked like it had not happened. `quick_check` said ok; only `integrity_check`
 * mentioned the index at all.
 *
 * The point of this script is that it does not trust any single answer. It asks the same
 * question three ways — through the index, with `NOT INDEXED`, and through the view — and
 * prints whether they agree. Run it after any write.
 *
 *   node scripts/db-integrity.ts --db <path> [--table l1_records]
 *
 * Exit codes: 0 consistent, 1 inconsistent or corrupt, 2 usage/database error.
 *
 * Read-only: opens the connection read-only and never writes.
 */
import { DatabaseSync } from "node:sqlite";

function fail(code: number, message: string): number {
  console.error(`error: ${message}`);
  return code;
}

function main(argv: string[]): number {
  let dbPath: string | null = null;
  let table = "l1_records";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db") dbPath = argv[++i] ?? null;
    else if (arg.startsWith("--db=")) dbPath = arg.slice(5);
    else if (arg === "--table") table = argv[++i] ?? table;
    else if (arg.startsWith("--table=")) table = arg.slice(8);
    else return fail(2, `unknown option ${arg}`);
  }
  if (!dbPath) return fail(2, "usage: node scripts/db-integrity.ts --db <path> [--table l1_records]");

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // 1. SQLite's own verdict. `quick_check` is not enough: §8.7 measured quick_check ok
    //    while integrity_check reported a missing index row.
    const integrity = db.prepare("PRAGMA integrity_check").all() as unknown as Array<Record<string, unknown>>;
    const integrityRow = String(Object.values(integrity[0] ?? {})[0] ?? "");
    const quick = db.prepare("PRAGMA quick_check").all() as unknown as Array<Record<string, unknown>>;
    const quickRow = String(Object.values(quick[0] ?? {})[0] ?? "");

    // 2. Does the index agree with a full scan? This is the check that catches the failure
    //    mode §8.7 described, and it works whether or not integrity_check noticed.
    const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>).map(
      (c) => c.name,
    );
    const hasState = cols.includes("state");
    const tabs: Array<{ source: string; sql: string }> = [];
    if (hasState) {
      tabs.push({ source: "indexed", sql: `SELECT state, COUNT(*) AS c FROM ${table} GROUP BY state` });
      tabs.push({
        source: "full scan",
        sql: `SELECT state, COUNT(*) AS c FROM ${table} NOT INDEXED GROUP BY state`,
      });
    } else {
      tabs.push({ source: "indexed", sql: `SELECT COUNT(*) AS c FROM ${table}` });
    }

    const read = (sql: string): Record<string, number> => {
      const rows = db.prepare(sql).all() as unknown as Array<Record<string, unknown>>;
      const out: Record<string, number> = {};
      for (const row of rows) {
        const key = hasState ? String(row.state) : "rows";
        out[key] = Number(row.c);
      }
      return out;
    };

    const values = tabs.map((t) => ({ source: t.source, counts: read(t.sql) }));

    // 3. The view the recall path actually reads, when the migration created it.
    let viewCount: number | null = null;
    let viewError: string | null = null;
    if (hasState) {
      try {
        const row = db.prepare("SELECT COUNT(*) AS c FROM l1_recallable").get() as unknown as { c: number };
        viewCount = row.c;
      } catch (err) {
        viewError = err instanceof Error ? err.message : String(err);
      }
    }

    const indexedActive = values[0].counts.active ?? 0;
    const scannedActive = (values[1]?.counts.active ?? values[0].counts.active) ?? 0;
    const consistent = values.every((v) => JSON.stringify(v.counts) === JSON.stringify(values[0].counts));
    const viewAgrees = viewCount === null || viewCount === indexedActive;

    console.log(`db-integrity  ${dbPath}`);
    console.log(`  integrity_check   ${integrityRow}`);
    console.log(`  quick_check       ${quickRow}`);
    for (const v of values) {
      console.log(`  ${v.source.padEnd(17)} ${JSON.stringify(v.counts)}`);
    }
    if (viewCount !== null) console.log(`  l1_recallable     ${viewCount}`);
    if (viewError) console.log(`  l1_recallable     ERROR ${viewError}`);
    console.log("");
    console.log(`  INDEX_CONSISTENT  ${consistent}`);
    console.log(`  INTEGRITY_OK      ${integrityRow === "ok"}`);
    console.log(`  VIEW_AGREES       ${viewAgrees}`);
    if (hasState && !consistent) {
      console.log("");
      console.log(`  active by index ${indexedActive} vs full scan ${scannedActive}` +
        ` — the index is stale, so every query that uses it returns the old state.`);
    }

    return consistent && integrityRow === "ok" && viewAgrees ? 0 : 1;
  } finally {
    db.close();
  }
}

process.exitCode = main(process.argv.slice(2));
