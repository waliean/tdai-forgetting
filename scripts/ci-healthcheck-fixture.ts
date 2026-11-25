/**
 * Build a small fixture corpus for the CI health-check smoke steps.
 *
 * Lives in the repo rather than inline in `ci.yml`: the inline version needed nested quoting
 * that bash and PowerShell disagreed about, and a fixture that cannot be run locally is one
 * nobody will fix when it breaks.
 *
 * Two modes, so the smoke step can prove both directions of the exit code:
 *
 *   build  a healthy database with one record waiting in the access log
 *   break  the same corpus plus a run row claiming one archived record with no audit row,
 *          which is the `auditGaps` invariant and makes the check exit 1
 *
 * The schema and the migration both come from the repository, not from a copy pasted here:
 * `TDAI_L1_DDL` is what the fixtures use, and `migrate()` creates `forgetting_*`. A CI
 * fixture that hand-rolled the schema would stop matching production the first time a column
 * was added and keep passing.
 *
 *   node scripts/ci-healthcheck-fixture.ts /tmp/hc build
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { migrate } from "../src/migrate.ts";
import { TDAI_L1_DDL } from "../test/fixtures.ts";

const dir = process.argv[2] ?? "/tmp/hc";
const mode = process.argv[3] ?? "build";
if (mode !== "build" && mode !== "break") {
  process.stderr.write(`unknown mode ${mode}; expected build or break\n`);
  process.exit(2);
}

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const dbPath = join(dir, "vectors.db");
const logPath = join(dir, "recall-access.jsonl");

const db = new DatabaseSync(dbPath);
try {
  db.exec(TDAI_L1_DDL);
  const insert = db.prepare(
    "INSERT INTO l1_records (record_id, content, type, priority, created_time, updated_time) VALUES (?,?,?,?,?,?)",
  );
  for (let i = 0; i < 12; i++) {
    insert.run(`m_${i}`, `record ${i}`, "episodic", 50, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
  }
} finally {
  db.close();
}
migrate(dbPath);

if (mode === "break") {
  // The run row says one record was archived; `forgetting_audit` has no row for it. That is
  // the `auditGaps` invariant, and it is the cheapest way to make exactly one check FAIL —
  // a smoke step that broke several things at once would not prove which exit code came from
  // where.
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec("UPDATE l1_records SET state = 'archived' WHERE record_id = 'm_0'");
    writer
      .prepare(
        `INSERT INTO forgetting_runs
           (run_id, started_at, finished_at, mode, actor, policy_json, total, pinned, archived, retired, kept, status)
         VALUES ('r1','2026-11-22T00:00:00.000Z','2026-11-22T00:00:00.000Z','apply','ci','{}',12,0,1,0,11,'completed')`,
      )
      .run();
  } finally {
    writer.close();
  }
}

// One line naming a record nothing has counted yet, so `pendingAccessLog` reports a WARN in
// both modes. Written last so a failure above leaves no half-built fixture behind.
//
// Stamped `now` rather than a fixed past date: since 2026-11-25 the check also reports how long
// the oldest line has waited, and a hardcoded 2026-11-22 made every CI run print "the fold is
// not keeping up" about a fixture nobody ever scheduled a fold for. The smoke step is about the
// line being a WARN, not about a backlog that fixture invented.
writeFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), hits: ["m_0"] }) + "\n", "utf8");

process.stdout.write(`built ${dbPath} (${mode}) and ${logPath}\n`);
