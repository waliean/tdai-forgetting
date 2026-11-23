/**
 * Tests for the CLI half of the mass-eviction guard: the exit code, the "nothing was written"
 * promise, and the one combination that used to be silently ignored.
 *
 * `eviction-guard.test.ts` covers `applyPlan` directly. This file covers what an operator
 * actually runs, because three of the guard's promises are only true of the CLI:
 *
 *   exit 2 (not 1, and not a stack trace) when the guard refuses
 *   no run row, no audit row, no state change — read back from the file
 *   --allow-mass-eviction gets through when it was meant
 *
 * The fourth is a defect found on 2026-11-23: `apply --plan plan.json --max-evictions 5` wrote
 * all 83 retirements the file asked for. The cap is a planner option, and `--plan` skips the
 * planner entirely, so the flag had nothing to act on and nothing said so. It is now a usage
 * error rather than a silent no-op — the operator either wanted the cap (drop `--plan`) or did
 * not (drop the flag), and the tool can tell them which.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { migrate } from "../src/migrate.ts";
import { MAX_EVICTION_SHARE } from "../src/applier.ts";
import { DEFAULT_EVICTION, type ForgettingPlanReport } from "../src/planner.ts";
import { DEFAULT_DECAY } from "../src/scoring.ts";
import { createTempDb, insertRecords, makeRecord, readStates } from "./fixtures.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const NOW = "2026-10-26T12:00:00.000Z";

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[]): RunResult {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * A corpus big enough for the share guard to bind (>= minRetain) plus a plan file that moves
 * most of it — the shape `--plan <file>` exists to make possible, whether by a bad threshold
 * or by a plan generated against an older, larger corpus.
 */
function corpusWithMassPlan(moveShare: number): {
  dbPath: string;
  planPath: string;
  ids: string[];
  cleanup: () => void;
} {
  const db = createTempDb();
  migrate(db.path);
  const count = DEFAULT_EVICTION.minRetain + 100;
  const ids = Array.from({ length: count }, (_, i) => `m_${String(i).padStart(4, "0")}`);
  insertRecords(
    db.path,
    ids.map((id) => makeRecord({ record_id: id, priority: 90, updated_time: "2026-10-25T00:00:00.000Z" })),
  );

  const move = Math.floor(count * moveShare);
  const decisions = ids.map((id, i) => ({
    record: makeRecord({ record_id: id }),
    score: 0.1,
    decision: (i < move ? "archive" : "keep") as "archive" | "keep",
    reason: i < move ? "mass plan" : "kept",
  }));
  const plan = {
    generatedAt: NOW,
    total: count,
    pinned: 0,
    archived: move,
    retired: 0,
    kept: count - move,
    retireCut: 0.25,
    decisions,
    clusters: [],
    config: { decay: DEFAULT_DECAY, eviction: DEFAULT_EVICTION },
    scoreDistribution: { p10: 0.1, p50: 0.5, p90: 0.9 },
    evictionReasons: [],
    reviewCandidates: [],
    pinInvalidConflicts: [],
    invalidated: 0,
  } as unknown as ForgettingPlanReport;

  const planDir = mkdtempSync(join(tmpdir(), "tdai-plan-"));
  const planPath = join(planDir, "plan.json");
  writeFileSync(planPath, JSON.stringify(plan), "utf8");

  return {
    dbPath: db.path,
    planPath,
    ids,
    cleanup: () => {
      db.cleanup();
      rmSync(planDir, { recursive: true, force: true });
    },
  };
}

/** Rows in `forgetting_runs`, or 0 when a refusal never even created the table. */
function runRows(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE name = 'forgetting_runs'").get() as
      | { name: string }
      | undefined;
    if (!table) return 0;
    return (db.prepare("SELECT COUNT(*) AS c FROM forgetting_runs").get() as { c: number }).c;
  } finally {
    db.close();
  }
}

test("apply --plan refuses a mass eviction with exit 2, and writes nothing", () => {
  const t = corpusWithMassPlan(MAX_EVICTION_SHARE + 0.15);
  try {
    const r = runCli(["apply", "--db", t.dbPath, "--plan", t.planPath]);
    assert.equal(r.status, 2, `a refusal is a usage answer, not a crash\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /refusing to apply/);
    assert.match(r.stderr, /--allow-mass-eviction/);
    assert.doesNotMatch(r.stdout, /^run /m, "no run id may be printed for a plan that was refused");

    // The promise is "nothing was written", and the audit trail counts as a write: a run row
    // for a refusal would make the history claim a decision that was never executed.
    assert.equal(runRows(t.dbPath), 0, "a refused plan must not leave a run row behind");
    const states = readStates(t.dbPath);
    for (const id of t.ids) assert.equal(states[id], "active");
  } finally {
    t.cleanup();
  }
});

test("--allow-mass-eviction is the documented way through, and it writes", () => {
  const t = corpusWithMassPlan(MAX_EVICTION_SHARE + 0.15);
  try {
    const r = runCli(["apply", "--db", t.dbPath, "--plan", t.planPath, "--allow-mass-eviction"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /archived/);
    assert.equal(runRows(t.dbPath), 1);
    const states = readStates(t.dbPath);
    assert.equal(states[t.ids[0]], "archived", "the plan was meant, so it was applied");
  } finally {
    t.cleanup();
  }
});

test("a dry run of a refused plan is refused too, so the rehearsal is a rehearsal", () => {
  const t = corpusWithMassPlan(MAX_EVICTION_SHARE + 0.15);
  try {
    const r = runCli(["apply", "--db", t.dbPath, "--plan", t.planPath, "--dry-run"]);
    assert.equal(r.status, 2, "finding out after the real run is the wrong moment\n" + r.stderr);
    assert.match(r.stderr, /refusing to apply/);
    assert.equal(runRows(t.dbPath), 0);
  } finally {
    t.cleanup();
  }
});

test("--max-evictions is refused together with --plan instead of being silently ignored", () => {
  // Measured before the fix: `apply --plan plan.json --max-evictions 5` retired all 83 records
  // the file named. The cap is a planner option; `--plan` bypasses the planner; nothing said so.
  const t = corpusWithMassPlan(MAX_EVICTION_SHARE + 0.15);
  try {
    const r = runCli(["apply", "--db", t.dbPath, "--plan", t.planPath, "--dry-run", "--max-evictions", "5"]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--max-evictions cannot be combined with --plan/);
    // The message has to name both ways out, or the operator is stuck with a flag they cannot use.
    assert.match(r.stderr, /drop --plan/);
    assert.match(r.stderr, /drop --max-evictions/);
  } finally {
    t.cleanup();
  }
});

test("--max-evictions still caps a plan the planner builds", () => {
  // The refusal above must not have disabled the flag where it does work.
  const db = createTempDb();
  try {
    migrate(db.path);
    const ids = Array.from({ length: 140 }, (_, i) => `m_${String(i).padStart(4, "0")}`);
    insertRecords(
      db.path,
      ids.map((id, i) =>
        makeRecord({
          record_id: id,
          priority: i < 20 ? 99 : 10,
          // Old, untracked records: exactly the profile both retire passes like.
          updated_time: i < 20 ? "2026-10-25T00:00:00.000Z" : "2024-01-01T00:00:00.000Z",
        }),
      ),
    );
    const capped = runCli(["plan", "--db", db.path, "--max-evictions", "3", "--json"]);
    assert.equal(capped.status, 0, capped.stdout + capped.stderr);
    const plan = JSON.parse(capped.stdout) as ForgettingPlanReport;
    const moved = plan.archived + plan.retired;
    assert.ok(moved <= 3, `the cap must bind, got ${moved} demotions`);
    assert.ok(moved > 0, "the fixture has to produce something to cap, or this proves nothing");
  } finally {
    db.cleanup();
  }
});

test("the plan file is read, not regenerated: what it says is what gets applied", () => {
  // `apply --plan` exists so a reviewed plan is the thing that runs. A test that only checked
  // "something happened" would pass against an implementation that silently re-planned.
  const db = createTempDb();
  const planDir = mkdtempSync(join(tmpdir(), "tdai-plan-"));
  try {
    migrate(db.path);
    const ids = Array.from({ length: 130 }, (_, i) => `m_${String(i).padStart(4, "0")}`);
    insertRecords(db.path, ids.map((id) => makeRecord({ record_id: id })));
    const one = {
      generatedAt: NOW,
      total: ids.length,
      pinned: 0,
      archived: 1,
      retired: 0,
      kept: ids.length - 1,
      retireCut: 0.25,
      decisions: ids.map((id, i) => ({
        record: makeRecord({ record_id: id }),
        score: 0.1,
        decision: (i === 7 ? "archive" : "keep") as "archive" | "keep",
        reason: i === 7 ? "picked by hand" : "kept by hand",
      })),
      clusters: [],
      config: { decay: DEFAULT_DECAY, eviction: DEFAULT_EVICTION },
      scoreDistribution: { p10: 0.1, p50: 0.5, p90: 0.9 },
      evictionReasons: [],
      reviewCandidates: [],
      pinInvalidConflicts: [],
      invalidated: 0,
    } as unknown as ForgettingPlanReport;
    const planPath = join(planDir, "plan.json");
    writeFileSync(planPath, JSON.stringify(one), "utf8");

    const r = runCli(["apply", "--db", db.path, "--plan", planPath]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const states = readStates(db.path);
    assert.equal(states[ids[7]], "archived", "the record the file named");
    for (const id of ids.filter((_, i) => i !== 7)) assert.equal(states[id], "active");
    assert.match(readFileSync(planPath, "utf8"), /picked by hand/, "the plan file is an input, not an output");
  } finally {
    db.cleanup();
    rmSync(planDir, { recursive: true, force: true });
  }
});
