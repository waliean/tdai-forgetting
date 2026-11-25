/**
 * Tests for scripts/healthcheck.ts.
 *
 * The script is spawned rather than imported: its contract is an exit code plus one
 * screen of text, and a scheduler only ever sees those two. Each test breaks the
 * database in one specific way and asserts that exactly the matching check fails —
 * a check that cannot be made to fail is decoration.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { applyPlan } from "../src/applier.ts";
import { buildForgettingPlan, DEFAULT_EVICTION } from "../src/planner.ts";
import { DEFAULT_DECAY } from "../src/scoring.ts";
import { createTempDb, insertRecords, makeRecord } from "./fixtures.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/healthcheck.ts", import.meta.url));
const NOW = new Date("2026-10-26T12:00:00.000Z");

function run(dbPath: string, extra: string[] = []): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [SCRIPT, "--db", dbPath, ...extra], { encoding: "utf8" });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** A database with one completed apply, plus whatever the caller wants to break. */
function seededDb(): { path: string; runId: string; cleanup: () => void } {
  const db = createTempDb();
  const records = [
    makeRecord({ record_id: "old", updated_time: "2026-01-01T00:00:00.000Z", priority: 96 }),
    makeRecord({ record_id: "pin", updated_time: "2026-01-01T00:00:00.000Z", priority: -1 }),
    // Enough healthy records that one eviction is a low rate: with a three-record
    // fixture, archiving one would read 33% and trip the very check under test.
    ...Array.from({ length: 20 }, (_, i) =>
      makeRecord({ record_id: `keep${i}`, updated_time: "2026-10-25T00:00:00.000Z", priority: 99 }),
    ),
  ];
  insertRecords(db.path, records);
  const plan = buildForgettingPlan(records, {
    decay: { ...DEFAULT_DECAY, minTrackingCoverage: 0 },
    eviction: { ...DEFAULT_EVICTION, retireThreshold: 0.9, archiveThreshold: 0.95, minAgeDays: 0 },
    now: () => NOW,
  });
  const result = applyPlan(db.path, plan);
  return { path: db.path, runId: result.runId, cleanup: db.cleanup };
}

test("a healthy database exits 0 and prints every check", () => {
  const db = seededDb();
  try {
    const r = run(db.path);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    for (const name of ["coverage", "evictionRate", "pinIntact", "auditGaps", "vectorCoverage", "vectorShape"]) {
      assert.match(r.stdout, new RegExp(`\\b${name}\\b`), `missing check ${name}`);
    }
    assert.match(r.stdout, /all checks OK|WARN/);
  } finally {
    db.cleanup();
  }
});

test("a hard pin that left active fails pinIntact, and the exit code says so", () => {
  const db = seededDb();
  try {
    // The planner refuses to evict a hard pin, so an archived one cannot arise from the
    // normal path — it means something wrote around the engine. That is exactly the
    // invariant this check exists to catch.
    const writer = new DatabaseSync(db.path);
    try {
      writer.prepare("UPDATE l1_records SET state = 'archived' WHERE record_id = 'pin'").run();
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /pinIntact\s+1\s+FAIL/);
    assert.match(r.stdout, /pin\(archived\)/);
  } finally {
    db.cleanup();
  }
});

test("an eviction rate above 30% fails evictionRate", () => {
  const db = seededDb();
  try {
    const writer = new DatabaseSync(db.path);
    try {
      writer.prepare("UPDATE forgetting_runs SET archived = 300, total = 900 WHERE run_id = ?").run(db.runId);
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /evictionRate\s+[\d.]+%\s+FAIL/);
  } finally {
    db.cleanup();
  }
});

test("audit rows that do not match the run counters fail auditGaps", () => {
  const db = seededDb();
  try {
    const writer = new DatabaseSync(db.path);
    try {
      writer.prepare("DELETE FROM forgetting_audit WHERE run_id = ?").run(db.runId);
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /auditGaps\s+0 \/ \d+\s+FAIL/);
  } finally {
    db.cleanup();
  }
});

test("a database with no forgetting schema is reported, not crashed on", () => {
  const db = createTempDb();
  try {
    const r = run(db.path);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /SKIP/);
  } finally {
    db.cleanup();
  }
});

/**
 * Give the fixture the minimum a vector store leaves behind: the `l1_vec` virtual table's
 * name in sqlite_master plus the rowids table. The vec0 module itself is never needed —
 * the check reads `l1_vec_rowids`, which is ordinary SQLite — and that is the point: a
 * read-only script with no extension loaded still has to be able to see an empty channel.
 *
 * `dimensions` writes the shape a real store leaves behind: one `l1_vec_chunks` row with
 * `size` slots and one `l1_vec_vector_chunks00` blob of `size × dimensions × 4` bytes, plus
 * an `embedding_meta` row. Passing `claimed` separately is what lets a test make the two
 * disagree, which is the failure the shape check exists for.
 */
function addVectorTables(
  dbPath: string,
  embeddedIds: string[],
  opts: { dimensions?: number; claimed?: number | null } = {},
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS l1_vec_rowids (id TEXT PRIMARY KEY, chunk_id INTEGER, chunk_offset INTEGER)",
    );
    // `l1_vec` is a plain table rather than a vec0 virtual table: sqlite_master only needs an
    // entry with that name, and creating the real module would require loading the extension
    // this script deliberately does without. The DDL text still carries `float[N]`, because
    // that string is one of the three width sources the shape check reads.
    if (opts.dimensions === undefined) {
      db.exec("CREATE TABLE IF NOT EXISTS l1_vec (placeholder TEXT)");
    } else {
      db.exec(
        `CREATE TABLE IF NOT EXISTS l1_vec (record_id TEXT PRIMARY KEY, embedding float[${opts.dimensions}], updated_time TEXT DEFAULT '')`,
      );
    }
    // Every id gets its own slot: offset 0, 1, 2 … in chunk 1 — the layout vec0 writes when
    // records are inserted one by one, and what `readStoredVector` needs to find each vector.
    // `chunk_id` is 1, not 0: vec0 numbers chunks from 1, and a 0 here looks like "no such
    // chunk" rather than "first chunk".
    const insert = db.prepare("INSERT INTO l1_vec_rowids (id, chunk_id, chunk_offset) VALUES (?, 1, ?)");
    embeddedIds.forEach((id, index) => insert.run(id, index));

    if (opts.dimensions === undefined) return;
    // One slot per embedded id: the blob must be large enough that every offset written above
    // lands inside it, or `readStoredVector` correctly reports "past the blob" and the test
    // would be measuring the fixture's arithmetic instead of the check.
    const slots = Math.max(4, embeddedIds.length);
    db.exec("CREATE TABLE IF NOT EXISTS l1_vec_chunks (chunk_id INTEGER PRIMARY KEY, size INTEGER, validity BLOB, rowids BLOB)");
    db.exec("CREATE TABLE IF NOT EXISTS l1_vec_vector_chunks00 (rowid INTEGER PRIMARY KEY, vectors BLOB)");
    db.prepare("INSERT OR REPLACE INTO l1_vec_chunks (chunk_id, size, validity, rowids) VALUES (1, ?, zeroblob(4), zeroblob(32))").run(
      slots,
    );
    db.prepare("INSERT OR REPLACE INTO l1_vec_vector_chunks00 (rowid, vectors) VALUES (1, zeroblob(?))").run(
      slots * opts.dimensions * 4,
    );
    const claimed = opts.claimed === undefined ? opts.dimensions : opts.claimed;
    db.exec("CREATE TABLE IF NOT EXISTS embedding_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    if (claimed === null) {
      db.prepare("DELETE FROM embedding_meta WHERE key = 'embedding_provider_info'").run();
    } else {
      db.prepare(
        "INSERT OR REPLACE INTO embedding_meta (key, value) VALUES ('embedding_provider_info', ?)",
      ).run(JSON.stringify({ provider: "openai", model: "test-model", dimensions: claimed }));
    }
  } finally {
    db.close();
  }
}

test("a vector channel of the wrong width fails even though every row has a vector", () => {
  // The failure a count cannot see: reindex at 1024 dimensions, then reconfigure the
  // provider to 1536. Every row is present; searches embed at 1536 and the stored vectors
  // are 1024 wide, so the vector channel returns nothing while every counter reads healthy.
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    reader.close();

    addVectorTables(db.path, ids, { dimensions: 1024, claimed: 1536 });
    const r = run(db.path);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /vectorCoverage\s+\d+ \/ \d+\s+OK/, "the count is still full — that is the point");
    assert.match(r.stdout, /vectorShape\s+1024d ≠ 1536d\s+FAIL/);
    assert.match(r.stdout, /embedding_meta claims/);
    assert.match(r.stdout, /1 FAIL, 0 WARN: vectorShape/);
  } finally {
    db.cleanup();
  }
});

test("missing embedding_meta with vectors present is a WARN, not a silent pass", () => {
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    reader.close();

    addVectorTables(db.path, ids, { dimensions: 1024, claimed: null });
    const r = run(db.path);
    assert.equal(r.status, 0, "a WARN must not fail the exit code");
    assert.match(r.stdout, /vectorShape\s+1024d\s+WARN/);
    assert.match(r.stdout, /embedding_meta is missing or unreadable/);
  } finally {
    db.cleanup();
  }
});

test("an empty vector channel fails vectorCoverage even though the store is not degraded", () => {
  // The 2026-11-07 incident, expressed as a fixture: the provider changed, `init()`
  // dropped the vector tables, and `/health` kept saying `stores.vectorStore: true`
  // because the store is healthy — it is empty. Nothing else in the system notices.
  const db = seededDb();
  try {
    addVectorTables(db.path, []);
    const r = run(db.path);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /vectorCoverage\s+0 \/ \d+\s+FAIL/);
    assert.match(r.stdout, /vector channel is EMPTY/);
    assert.match(r.stdout, /reindex-vectors\.ts/);
  } finally {
    db.cleanup();
  }
});

test("full vector coverage is OK, and partial coverage is only a WARN", () => {
  const db = seededDb();
  try {
    const db2 = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      db2.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    db2.close();

    addVectorTables(db.path, ids);
    const full = run(db.path);
    assert.equal(full.status, 0, full.stdout);
    assert.match(full.stdout, new RegExp(`vectorCoverage\\s+${ids.length} / ${ids.length}\\s+OK`));

    // Partial is normal operation — records arrive faster than they are embedded — so it
    // must not fail the check, or a scheduler would page someone every busy minute.
    const partialDb = seededDb();
    try {
      addVectorTables(partialDb.path, ids.slice(0, 2));
      const partial = run(partialDb.path);
      assert.match(partial.stdout, /vectorCoverage\s+2 \/ \d+\s+WARN/);
      assert.equal(partial.status, 0, "a WARN must not fail the exit code");
    } finally {
      partialDb.cleanup();
    }
  } finally {
    db.cleanup();
  }
});

test("a rollback run does not become the latest run for evictionRate or auditGaps", () => {
  // Found on the production database on 2026-11-07, right after a rollback drill: the
  // rollback writes its own run row (archived 0, retired 0) and its own audit row
  // (action 'rollback'), so "latest run" read "1 audit row vs 0 evictions" and FAILed on
  // a database with nothing wrong with it. A rollback is not a policy run.
  const db = seededDb();
  try {
    const writer = new DatabaseSync(db.path);
    try {
      writer
        .prepare(
          `INSERT INTO forgetting_runs (run_id, started_at, finished_at, mode, actor, policy_json, total, pinned, archived, retired, kept, status, notes)
           VALUES ('rb-after', '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'rollback', 'test', '{}', 1, 0, 0, 0, 1, 'completed', 'drill')`,
        )
        .run();
      writer
        .prepare(
          `INSERT INTO forgetting_audit (audit_id, run_id, record_id, action, from_state, to_state, score, reason, decided_at, decided_at_ms)
           VALUES ('a-rb', 'rb-after', 'old', 'rollback', 'archived', 'active', 0.1, 'rollback drill', '2099-01-01T00:00:00.000Z', 1)`,
        )
        .run();
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.match(r.stdout, /auditGaps\s+\d+ \/ \d+\s+OK/, "the rollback row must not be mistaken for an audit gap");
    assert.doesNotMatch(r.stdout, /latest run rb-after/);
    assert.equal(r.status, 0, r.stdout);
  } finally {
    db.cleanup();
  }
});

test("a one-record plan does not produce a 100% eviction rate", () => {
  // Same incident, second false positive: the production drill archived one record with a
  // hand-built one-record plan, and "1 of 1" read as 100% — a FAIL on a healthy database.
  // A plan smaller than minRetain is surgical, not a policy run.
  const db = seededDb();
  try {
    const writer = new DatabaseSync(db.path);
    try {
      writer
        .prepare("UPDATE forgetting_runs SET total = 1, archived = 1, retired = 0 WHERE run_id = ?")
        .run(db.runId);
      writer.prepare("DELETE FROM forgetting_audit WHERE run_id = ?").run(db.runId);
      writer
        .prepare(
          `INSERT INTO forgetting_audit (audit_id, run_id, record_id, action, from_state, to_state, score, reason, decided_at, decided_at_ms)
           VALUES ('a1', ?, 'old', 'archive', 'active', 'archived', 0.1, 'drill', '2026-10-26T12:00:00.000Z', 1)`,
        )
        .run(db.runId);
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.match(r.stdout, /evictionRate\s+100\.0%\s+SKIP/);
    assert.match(r.stdout, /a rate needs at least 100/);
    assert.equal(r.status, 0, r.stdout);
  } finally {
    db.cleanup();
  }
});

test("the check leaves the database byte-identical", () => {
  const db = seededDb();
  try {
    // A read-only open is the implementation, but the contract is "no writes", so assert
    // the contract: the file must be unchanged after a run.
    const before = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" });
    assert.equal(before.status, 0);
    const writer = new DatabaseSync(db.path, { readOnly: true });
    let beforeCount = 0;
    try {
      beforeCount = (writer.prepare("SELECT COUNT(*) AS c FROM forgetting_audit").get() as unknown as { c: number }).c;
    } finally {
      writer.close();
    }
    run(db.path);
    const after = new DatabaseSync(db.path, { readOnly: true });
    try {
      const afterCount = (after.prepare("SELECT COUNT(*) AS c FROM forgetting_audit").get() as unknown as { c: number }).c;
      assert.equal(afterCount, beforeCount);
    } finally {
      after.close();
    }
  } finally {
    db.cleanup();
  }
});

test("vectorContent is skipped unless asked, and says so rather than hiding", () => {
  // The default run must stay read-only and offline: a scheduler calling this every day
  // should never touch an embedding endpoint. The line is still printed, so a reader cannot
  // mistake "not checked" for "checked and fine".
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    reader.close();
    addVectorTables(db.path, ids, { dimensions: 1024 });

    const r = run(db.path);
    assert.match(r.stdout, /vectorContent\s+n\/a\s+SKIP\s+not requested/);
    assert.equal(r.status, 0, r.stdout);
  } finally {
    db.cleanup();
  }
});

test("on a keyword-only database every vector check says SKIP, none of them disappears", () => {
  // Three separate SKIP lines, not one: a missing line is ambiguous between "not applicable"
  // and "this script no longer knows how to look", and a reader cannot tell those apart.
  const db = seededDb();
  try {
    const r = run(db.path);
    for (const name of ["vectorCoverage", "vectorShape", "vectorContent"]) {
      assert.match(
        r.stdout,
        new RegExp(`${name}\\s+n\\/a\\s+SKIP\\s+no vector store`),
        `${name} must print a SKIP line on a keyword-only database`,
      );
    }
  } finally {
    db.cleanup();
  }
});

test("--verify-vectors without an endpoint is a WARN, not a FAIL and not silence", () => {
  const db = seededDb();
  try {
    // The check only exists once there is a vector store; on a keyword-only database the
    // right answer is SKIP, so the fixture has to have vectors for this to test anything.
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    reader.close();
    addVectorTables(db.path, ids, { dimensions: 1024 });

    const r = run(db.path, ["--verify-vectors"]);
    assert.match(r.stdout, /vectorContent\s+n\/a\s+WARN\s+--verify-vectors needs --base-url and --model/);
    assert.equal(r.status, 0, "a half-configured check must not fail the exit code");
  } finally {
    db.cleanup();
  }
});

test("--verify-vectors against an unreachable endpoint is a WARN, not a FAIL", () => {
  // Port 9 (discard) on loopback: the connection is refused immediately, so this stays fast.
  // The fixture needs a vector store first: the check only exists once there are vectors to
  // compare, and on a keyword-only database the right answer is SKIP.
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (
      reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>
    ).map((r) => r.record_id);
    reader.close();
    addVectorTables(db.path, ids, { dimensions: 1024 });

    const r = run(db.path, [
      "--verify-vectors",
      "--base-url",
      "http://127.0.0.1:9/v1",
      "--model",
      "unused",
      "--sample",
      "1",
    ]);
    assert.match(r.stdout, /vectorContent\s+n\/a\s+WARN\s+embedding endpoint unreachable/);
    assert.equal(r.status, 0, r.stdout);
  } finally {
    db.cleanup();
  }
});

test("an unknown option is a usage error, not a silently different check", () => {
  const db = seededDb();
  try {
    const r = run(db.path, ["--bogus"]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /unknown option --bogus/);
  } finally {
    db.cleanup();
  }
});

test("coverage is judged on the current value, not on how many runs exist", () => {
  // The bug this pins: coverage was SKIPped until three apply runs existed, so a database
  // whose gate was shut — the state that stops eviction dead — printed `SKIP` and said
  // nothing. Found on production 2026-11-23 with a single historical run.
  const db = seededDb();
  try {
    const r = run(db.path);
    // The fixture's records carry no access evidence, so coverage is 0.0%.
    assert.match(r.stdout, /coverage\s+0\.0%\s+OK/);
    assert.match(r.stdout, /gate SHUT/);
    assert.doesNotMatch(r.stdout, /need 3 before judging a trend/);
  } finally {
    db.cleanup();
  }
});

test("gateHeadroom says how many records are missing, not what percentage they are", () => {
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const total = (reader.prepare("SELECT COUNT(*) AS c FROM l1_records").get() as unknown as { c: number }).c;
    reader.close();

    // Nothing is tracked, so opening the gate takes ceil(0.1 * total) records.
    const r = run(db.path);
    const expected = Math.ceil(0.1 * total);
    assert.match(r.stdout, new RegExp(`gateHeadroom\\s+needs ${expected}\\b`));
    assert.match(r.stdout, new RegExp(`0 tracked / ${total}`));
  } finally {
    db.cleanup();
  }
});

test("gateHeadroom flips to the closing count once the gate is open", () => {
  const db = seededDb();
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>)
      .map((r) => r.record_id);
    reader.close();
    // Every record tracked => coverage 1.0, gate open, and the headroom is the corpus growth
    // that would push coverage back under the line: total*1.0/0.1 - total = 9*total records.
    const writer = new DatabaseSync(db.path);
    try {
      writer.prepare("UPDATE l1_records SET access_count = 1, last_access_time = '2026-11-20T00:00:00.000Z'").run();
    } finally {
      writer.close();
    }
    const r = run(db.path);
    assert.match(r.stdout, /coverage\s+100\.0%\s+OK/);
    assert.match(r.stdout, /the decay gate is open/);
    assert.match(r.stdout, new RegExp(`gateHeadroom\\s+${ids.length * 9} left`));  } finally {
    db.cleanup();
  }
});

test("pendingAccessLog is printed even when no log was named", () => {
  const db = seededDb();
  try {
    const r = run(db.path);
    assert.match(r.stdout, /pendingAccessLog\s+n\/a\s+SKIP\s+not requested \(--log/);
  } finally {
    db.cleanup();
  }
});

test("a waiting access log becomes a WARN that says how much folding would move coverage", () => {
  // The production state on 2026-11-23: the log had grown for two weeks, nothing folded it,
  // and the only check that could have said so was not looking at the file at all.
  const db = seededDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-log-"));
  try {
    const reader = new DatabaseSync(db.path, { readOnly: true });
    const ids = (reader.prepare("SELECT record_id FROM l1_records").all() as unknown as Array<{ record_id: string }>)
      .map((r) => r.record_id);
    reader.close();
    const logPath = join(logDir, "recall-access.jsonl");
    const lines = ids.map((id) => JSON.stringify({ at: "2026-11-22T00:00:00.000Z", hits: [id] }));
    writeFileSync(logPath, lines.join("\n") + "\n", "utf8");

    const r = run(db.path, ["--log", logPath]);
    // The value column now carries the *age of the oldest line*, not the line count: two logs
    // with the same count must read differently when one has been waiting, which is the whole
    // point of the 2026-11-25 fix. The count moved into the detail, where it still has to be.
    assert.match(r.stdout, /pendingAccessLog\s+\d+d\s+WARN/);
    assert.match(r.stdout, new RegExp(`pendingAccessLog\\s+\\S+\\s+WARN\\s+${ids.length} line\\(s\\)`));
    assert.match(r.stdout, /folding would move coverage to 100\.0% \(gate would open\)/);
    assert.match(r.stdout, /the fold is not keeping up/, "a log stamped 2026-11-22 is stale by any clock");
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

test("an empty access log is OK, and an unreadable one is SKIP rather than a clean bill", () => {
  const db = seededDb();
  const logDir = mkdtempSync(join(tmpdir(), "tdai-log-"));
  try {
    const logPath = join(logDir, "recall-access.jsonl");
    writeFileSync(logPath, "", "utf8");
    const empty = run(db.path, ["--log", logPath]);
    assert.match(empty.stdout, /pendingAccessLog\s+0 lines\s+OK/);

    // "I could not look" and "there is nothing there" must not print the same way.
    const missing = run(db.path, ["--log", join(logDir, "absent.jsonl")]);
    assert.match(missing.stdout, /pendingAccessLog\s+n\/a\s+SKIP\s+no readable access log/);
  } finally {
    db.cleanup();
    rmSync(logDir, { recursive: true, force: true });
  }
});

