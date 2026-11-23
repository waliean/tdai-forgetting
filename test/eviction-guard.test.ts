/**
 * Tests for the mass-eviction guard in `applyPlan`.
 *
 * Two things are being pinned here, and they are different:
 *
 *   1. A plan that moves most of a corpus is refused before anything is written. This is the
 *      only guard that sees `apply --plan <file>`, which loads a plan from disk and never
 *      calls the planner — so a test that built its plan through `buildForgettingPlan` would
 *      not be testing the path that matters.
 *   2. A small corpus is exempt, because "2 of 3 archived" is 67% and describes a fixture.
 *      The floor is `minRetain`, the same number `evictionRate` uses to decide a rate is
 *      readable at all.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import { applyPlan, MAX_EVICTION_SHARE, MassEvictionRefused } from "../src/applier.ts";
import { buildForgettingPlan, DEFAULT_EVICTION } from "../src/planner.ts";
import { DEFAULT_DECAY } from "../src/scoring.ts";
import { createTempDb, insertRecords, makeRecord, readStates } from "./fixtures.ts";
import type { ForgettingPlanReport } from "../src/planner.ts";

const NOW = new Date("2026-10-26T12:00:00.000Z");

/** A plan built through the planner, kept for the "small corpus is exempt" case. */
function realPlan(records: Parameters<typeof buildForgettingPlan>[0]) {
  return buildForgettingPlan(records, {
    decay: { ...DEFAULT_DECAY, minTrackingCoverage: 0 },
    eviction: { ...DEFAULT_EVICTION, retireThreshold: 0.9, archiveThreshold: 0.95, retirePercentile: 0, minAgeDays: 0 },
    now: () => NOW,
  });
}

/**
 * A hand-built plan shaped like one read back from `--plan <file>`.
 *
 * Deliberately NOT produced by the planner: `apply --plan` parses JSON and hands it straight
 * to `applyPlan`, so anything the planner would have refused on the way in is still live
 * here. Building this through `buildForgettingPlan` would quietly test the safe path.
 */
function handBuiltPlan(ids: string[], move: number): ForgettingPlanReport {
  const decisions = ids.map((id, i) => ({
    record: makeRecord({ record_id: id }),
    score: 0.1,
    decision: (i < move ? "archive" : "keep") as "archive" | "keep",
    reason: i < move ? "hand-built mass eviction" : "kept",
  }));
  return {
    generatedAt: NOW.toISOString(),
    total: ids.length,
    pinned: 0,
    archived: move,
    retired: 0,
    kept: ids.length - move,
    retireCut: 0.25,
    decisions,
    clusters: [],
    config: { decay: DEFAULT_DECAY, eviction: DEFAULT_EVICTION },
    scoreDistribution: { p10: 0.1, p50: 0.5, p90: 0.9 },
    evictionReasons: [],
    reviewCandidates: [],
    pinInvalidConflicts: [],
  } as unknown as ForgettingPlanReport;
}

function corpusOf(n: number): { ids: string[] } {
  return { ids: Array.from({ length: n }, (_, i) => `m_${String(i).padStart(4, "0")}`) };
}

test("a plan that moves more than the share line is refused, and nothing is written", () => {
  const db = createTempDb();
  try {
    const { ids } = corpusOf(DEFAULT_EVICTION.minRetain + 50);
    insertRecords(db.path, ids.map((id) => makeRecord({ record_id: id })));
    const move = Math.floor(ids.length * (MAX_EVICTION_SHARE + 0.15));
    const plan = handBuiltPlan(ids, move);

    assert.throws(
      () => applyPlan(db.path, plan),
      (err: unknown) => {
        assert.ok(err instanceof MassEvictionRefused, `expected MassEvictionRefused, got ${String(err)}`);
        assert.equal(err.planned, move);
        assert.equal(err.total, ids.length);
        assert.match(String(err.message), /nothing was written/);
        assert.match(String(err.message), /--allow-mass-eviction/);
        return true;
      },
    );

    // The whole point of refusing before the transaction: the database is untouched, audit
    // trail included. A run row written before the refusal would be a lie in the history.
    //
    // `migrate()` has not run either, so `forgetting_runs` may not exist at all — which is a
    // stronger statement than "it has no rows", and the reason this checks sqlite_master
    // rather than counting.
    const states = readStates(db.path);
    for (const id of ids) assert.equal(states[id], "active");
    const reader = new DatabaseSync(db.path, { readOnly: true });
    let runs: number;
    try {
      const table = reader
        .prepare("SELECT name FROM sqlite_master WHERE name = 'forgetting_runs'")
        .get() as { name: string } | undefined;
      runs = table
        ? (reader.prepare("SELECT COUNT(*) AS c FROM forgetting_runs").get() as { c: number }).c
        : 0;
    } finally {
      reader.close();
    }
    assert.equal(runs, 0, "a refused plan must not leave a run row behind");
  } finally {
    db.cleanup();
  }
});

test("the refusal happens on a dry run too, so a rehearsal cannot pass where the real run fails", () => {
  const db = createTempDb();
  try {
    const { ids } = corpusOf(DEFAULT_EVICTION.minRetain + 50);
    insertRecords(db.path, ids.map((id) => makeRecord({ record_id: id })));
    const plan = handBuiltPlan(ids, Math.floor(ids.length * 0.9));
    assert.throws(() => applyPlan(db.path, plan, { dryRun: true }), MassEvictionRefused);
  } finally {
    db.cleanup();
  }
});

test("--allow-mass-eviction lets the same plan through", () => {
  const db = createTempDb();
  try {
    const { ids } = corpusOf(DEFAULT_EVICTION.minRetain + 50);
    insertRecords(db.path, ids.map((id) => makeRecord({ record_id: id })));
    const move = Math.floor(ids.length * (MAX_EVICTION_SHARE + 0.15));
    const plan = handBuiltPlan(ids, move);

    const result = applyPlan(db.path, plan, { allowMassEviction: true, notes: "guard test" });
    assert.equal(result.archived, move);

    const states = readStates(db.path);
    assert.equal(states[ids[0]], "archived");
    assert.equal(states[ids[move]], "active", "the keep side stays active");
  } finally {
    db.cleanup();
  }
});

test("a corpus below minRetain is exempt, because a rate on a handful of records means nothing", () => {
  // Same shape as the planner test that produces both archival and retirement: three records,
  // two of them demoted. That is 67%, well over the line, and it is a unit fixture.
  const db = createTempDb();
  try {
    const records = [
      makeRecord({ record_id: "a", updated_time: "2026-01-01T00:00:00.000Z", priority: 95 }),
      makeRecord({ record_id: "b", updated_time: "2026-01-01T00:00:00.000Z", priority: 96 }),
      makeRecord({ record_id: "keep", updated_time: "2026-10-25T00:00:00.000Z", priority: 99 }),
    ];
    insertRecords(db.path, records);
    const plan = realPlan(records);
    const moved = plan.archived + plan.retired;
    assert.ok(moved > 0);
    assert.ok(moved / plan.total > MAX_EVICTION_SHARE, "the fixture must actually exceed the line");

    const result = applyPlan(db.path, plan);
    assert.equal(result.archived + result.retired, moved, "below minRetain the guard must not bind");
  } finally {
    db.cleanup();
  }
});

test("a plan exactly at the line is allowed; only above it is refused", () => {
  const db = createTempDb();
  try {
    const { ids } = corpusOf(DEFAULT_EVICTION.minRetain + 100);
    insertRecords(db.path, ids.map((id) => makeRecord({ record_id: id })));
    // floor(0.3 * total) is at most the line, never above it.
    const atLine = Math.floor(ids.length * MAX_EVICTION_SHARE);
    const plan = handBuiltPlan(ids, atLine);
    const result = applyPlan(db.path, plan, { dryRun: true });
    assert.equal(result.archived, atLine);
  } finally {
    db.cleanup();
  }
});
