/**
 * Reproduction for the defect this round fixes, written first and run before the fix.
 *
 * Measured on production 2026-11-27 00:40: `fold --db … --log … --dry-run` FOLDED. It moved
 * five records' counters and renamed the log to an archive. Three separate places conspired:
 *
 *   - `src/cli.ts` registers `--dry-run` as a global boolean, so every command accepts it;
 *   - the `fold` branch never reads it (migrate does, at :306; apply does, at :379);
 *   - `scripts/write-in-container.ts` forwards PASS_FLAGS unconditionally.
 *
 * So the flag was accepted, echoed back nowhere, and meant nothing. That is worse than an
 * unknown option: an unknown option exits 2 and the operator learns immediately.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { migrate } from "../src/migrate.ts";
import { foldAccessLog } from "../src/recall.ts";
import { createTempDb, insertRecords, makeRecord } from "./fixtures.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function readAccess(dbPath: string, id: string): { access_count: number; last_access_time: string | null } {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT access_count, last_access_time FROM l1_records WHERE record_id = ?").get(id) as {
      access_count: number;
      last_access_time: string | null;
    };
  } finally {
    db.close();
  }
}

/** `key <value>` anywhere on the line. The keys contain spaces, so match leniently. */
function field(stdout: string, key: string): string {
  const m = new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[ ]+(.*)").exec(stdout);
  assert.ok(m, `output must contain "${key}", got:\n${stdout}`);
  return m[1].trim();
}

test("REPRO: fold --dry-run must not write counters, must not archive, and must say so", () => {
  const db = createTempDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-dryrun-"));
  try {
    migrate(db.path);
    insertRecords(db.path, [makeRecord({ record_id: "a" }), makeRecord({ record_id: "b" })]);
    const logPath = join(logDir, "access.jsonl");
    writeFileSync(logPath, JSON.stringify({ at: "2026-10-26T12:00:00.000Z", hits: ["a", "b"] }) + "\n");

    const r = spawnSync(process.execPath, [CLI, "fold", "--db", db.path, "--log", logPath, "--dry-run"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `a dry run is not a failure\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);

    // The counters are the assertion that matters. A dry run that moves them is not a dry run,
    // whatever the exit code says.
    assert.deepEqual(
      { ...readAccess(db.path, "a") },
      { access_count: 0, last_access_time: null },
      "a dry run must not touch access_count",
    );
    assert.deepEqual({ ...readAccess(db.path, "b") }, { access_count: 0, last_access_time: null });

    // The log has to survive, or the "rehearsal" consumed the very thing it was reporting on.
    assert.equal(existsSync(logPath), true, "the log must still be there after a dry run");
    assert.deepEqual(readdirSync(logDir), ["access.jsonl"], "a dry run must create no archive");

    // And the output must not read like a completed fold. This is the half that stops the next
    // person from believing a dry run happened: the numbers are identical either way.
    assert.equal(field(r.stdout, "log lines"), "1");
    assert.equal(field(r.stdout, "records"), "2");
    assert.match(field(r.stdout, "rows updated"), /^2\b/, "it may predict the row count, but must mark it");
    assert.match(field(r.stdout, "archived to"), /dry run/i);
    assert.match(r.stdout, /warning: dry run/);
    assert.doesNotMatch(r.stdout, /rename failed/, "nothing failed; the rename never ran");
    assert.doesNotMatch(r.stdout, /counters committed/);
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("REPRO: a dry run followed by a real fold counts the accesses exactly once", () => {
  const db = createTempDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-dryrun-then-"));
  try {
    migrate(db.path);
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const logPath = join(logDir, "access.jsonl");
    writeFileSync(logPath, JSON.stringify({ at: "2026-10-26T12:00:00.000Z", hits: ["a"] }) + "\n");

    const dry = spawnSync(process.execPath, [CLI, "fold", "--db", db.path, "--log", logPath, "--dry-run"], {
      encoding: "utf8",
    });
    assert.equal(dry.status, 0, dry.stderr);

    // The state BETWEEN the two runs is what distinguishes the two implementations, and the
    // first version of this test omitted it. Before the fix the dry run consumed the log, so
    // the real fold met nothing and the final count still read 1 — the assertion passed for
    // exactly the wrong reason. Check the midpoint.
    assert.equal(readAccess(db.path, "a").access_count, 0, "the dry run must leave the counter alone");
    assert.equal(existsSync(logPath), true, "and must leave the log for the real fold to read");

    const real = spawnSync(process.execPath, [CLI, "fold", "--db", db.path, "--log", logPath], { encoding: "utf8" });
    assert.equal(real.status, 0, real.stderr);

    // 1, not 2. If the dry run had counted, this would be 2; if it had consumed the log, 0.
    assert.equal(readAccess(db.path, "a").access_count, 1, "one access folded once");
    assert.equal(readAccess(db.path, "a").last_access_time, "2026-10-26T12:00:00.000Z");
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("REPRO: --json marks a dry run, and omits the archive path a real fold reports", () => {
  const db = createTempDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-dryrun-json-"));
  try {
    migrate(db.path);
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const logPath = join(logDir, "access.jsonl");
    writeFileSync(logPath, JSON.stringify({ at: "2026-10-26T12:00:00.000Z", hits: ["a"] }) + "\n");

    const r = spawnSync(
      process.execPath,
      [CLI, "fold", "--db", db.path, "--log", logPath, "--dry-run", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    assert.equal(parsed.dryRun, true, "a machine caller must be able to tell the two apart");
    assert.equal(parsed.linesRead, 1);
    assert.equal(parsed.recordsTouched, 1);
    assert.equal(parsed.rowsUpdated, 1);
    assert.equal(parsed.archivePath, undefined, "nothing was archived, so there is no path to report");

    // A real fold keeps the exact shape it had before this change: `dryRun` must not start
    // appearing as `false` on every run, or every caller asserting the object breaks.
    const real = spawnSync(process.execPath, [CLI, "fold", "--db", db.path, "--log", logPath, "--json"], {
      encoding: "utf8",
    });
    assert.equal(real.status, 0, real.stderr);
    const realParsed = JSON.parse(real.stdout) as Record<string, unknown>;
    assert.equal("dryRun" in realParsed, false, "a real fold's JSON must not gain a field");
    assert.equal(typeof realParsed.archivePath, "string");
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("REPRO: foldAccessLog honours dryRun at the database layer, not only in the CLI", () => {
  const db = createTempDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-dryrun-lib-"));
  try {
    migrate(db.path);
    insertRecords(db.path, [makeRecord({ record_id: "a" }), makeRecord({ record_id: "ghost" })]);
    const logPath = join(logDir, "access.jsonl");
    writeFileSync(
      logPath,
      [
        JSON.stringify({ at: "2026-09-01T00:00:00.000Z", hits: ["a"] }),
        JSON.stringify({ at: "2026-09-02T00:00:00.000Z", hits: ["a"] }),
        JSON.stringify({ at: "2026-09-03T00:00:00.000Z", hits: ["ghost"] }),
        JSON.stringify({ at: "2026-09-04T00:00:00.000Z", hits: ["deleted-record"] }),
      ].join("\n") + "\n",
    );

    const result = foldAccessLog(db.path, logPath, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.linesRead, 4);
    assert.equal(result.recordsTouched, 3);
    // `rowsUpdated` is a prediction here, and it has to be the useful one: how many of the named
    // records still exist. "3" would overstate it — `deleted-record` is gone, so a real fold
    // would update two rows. A prediction that just echoes recordsTouched tells the operator
    // nothing about ids that have since vanished.
    assert.equal(result.rowsUpdated, 2, "predict the rows a real fold would actually update");
    assert.equal(result.archivePath, undefined);
    assert.equal(existsSync(logPath), true);
    assert.deepEqual(readdirSync(logDir), ["access.jsonl"]);
    assert.equal(readAccess(db.path, "a").access_count, 0);

    // Repeating it must report the same thing: a rehearsal is a read, so it is idempotent.
    const again = foldAccessLog(db.path, logPath, { dryRun: true });
    assert.equal(again.linesRead, 4);
    assert.equal(again.rowsUpdated, 2);
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("REPRO: a dry run of a missing log is still the documented no-op", () => {
  const db = createTempDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-dryrun-missing-"));
  try {
    migrate(db.path);
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const missing = join(logDir, "nope.jsonl");

    const r = spawnSync(process.execPath, [CLI, "fold", "--db", db.path, "--log", missing, "--dry-run"], {
      encoding: "utf8",
    });
    // "Nothing to fold" is not a failure, dry run or not — the scheduled task opens a missing
    // log on most ticks, and that contract predates this flag.
    assert.equal(r.status, 0, r.stderr);
    assert.equal(field(r.stdout, "log lines"), "0");
    assert.equal(field(r.stdout, "records"), "0");
    assert.match(field(r.stdout, "archived to"), /nothing to fold/);
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});
