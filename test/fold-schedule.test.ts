/**
 * Tests for the `foldSchedule` health check and the age of the pending log.
 *
 * Both exist because of one incident, measured 2026-11-25: `fold` ran hourly for 42 hours and
 * folded nothing, and `healthcheck` reported `all checks OK` throughout. Two independent holes
 * made that possible, so there are two independent sets of tests:
 *
 *   1. `foldSchedule` — nothing asked the scheduler whether the task was running, and the one
 *      value it exposes (`LastTaskResult`) is overwritten by the next tick. Verified against
 *      production: at 17:02 it read `2` (the container was down); at 18:02 the container was up
 *      and it read `0`, erasing the only trace in the space of one minute.
 *   2. `pendingAccessLog` — it counted lines but not their age, so a log written one second ago
 *      and one that had waited 16h22m printed identically (`1 lines WARN`).
 *
 * The judgement functions are tested directly, because a test that registered a real scheduled
 * task would be a production change. `queryTaskInfo` is tested against a fake runner for the
 * shapes it has to survive: missing task, never-run sentinel, localised output, garbage.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { isSafeTaskName, judgeFoldSchedule, parseTaskInfo, queryTaskInfo } from "../src/fold-schedule.ts";
import type { Runner, TaskInfo } from "../src/fold-schedule.ts";
import { createTempDb, insertRecords, makeRecord } from "./fixtures.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/healthcheck.ts", import.meta.url));
const NOW = new Date("2026-11-25T10:00:00.000Z");

function info(overrides: Partial<TaskInfo> = {}): TaskInfo {
  return {
    found: true,
    state: "Ready",
    lastRunAt: "2026-11-25T09:02:11.000Z",
    lastResult: 0,
    nextRunAt: "2026-11-25T10:02:10.000Z",
    ...overrides,
  };
}

function judge(overrides: Partial<TaskInfo> = {}, everyMinutes = 60) {
  return judgeFoldSchedule(info(overrides), { now: NOW, everyMinutes, taskName: "tdai-forgetting-fold" });
}

// ── the judgement ─────────────────────────────────────────────────────────────

test("a task that ran recently and exited 0 is OK", () => {
  const v = judge();
  assert.equal(v.status, "OK", v.detail);
  assert.match(v.detail, /exited 0/);
});

test("a non-zero last result is a FAIL, and the detail names the code's meaning", () => {
  // The exact production state at 2026-11-25 17:02: LastTaskResult 2, container down.
  const v = judge({ lastResult: 2 });
  assert.equal(v.status, "FAIL", "a tick that ran and failed is the fail worth failing on");
  assert.equal(v.value, "exit 2");
  assert.match(v.detail, /container is not running/, "2 must be explained, not just printed");
});

test("each documented schedule-fold exit code is explained rather than printed bare", () => {
  const meanings: Array<[number, RegExp]> = [
    [1, /wrapped command failed/],
    [2, /container is not running/],
    [3, /do NOT fold again/],
    [5, /another fold held the lock/],
  ];
  for (const [code, pattern] of meanings) {
    assert.match(judge({ lastResult: code }).detail, pattern, `exit ${code} needs its own sentence`);
  }
});

test("an unregistered task is a FAIL, because nothing is folding at all", () => {
  const v = judge({ found: false });
  assert.equal(v.status, "FAIL");
  assert.equal(v.value, "absent");
  assert.match(v.detail, /not registered/);
  assert.match(v.detail, /schedule-fold\.ps1/, "the detail must say how to fix it");
});

test("a registered task that never ran is a WARN, not a FAIL", () => {
  // Freshly registered is a legitimate state; the 2026-11-23 drill proved it does not fire on
  // registration any more. WARN is the right severity: it has not run yet, it is not broken.
  const v = judge({ lastRunAt: null, lastResult: 267011, nextRunAt: "2026-11-25T10:02:10.000Z" });
  assert.equal(v.status, "WARN");
  assert.equal(v.value, "never run");
});

test("a last run older than three intervals is a WARN that counts the missed ticks", () => {
  // The 42-hour incident in its own numbers: the log line was written 2026-11-24T17:03:09Z and
  // the fold that finally drained it ran 2026-11-25T09:25:07Z — 16h22m on an hourly schedule.
  const v = judgeFoldSchedule(
    info({ lastRunAt: "2026-11-24T17:03:09.000Z", nextRunAt: null }),
    { now: new Date("2026-11-25T09:25:07.000Z"), everyMinutes: 60, taskName: "tdai-forgetting-fold" },
  );
  assert.equal(v.status, "WARN");
  assert.match(v.detail, /16 hours ago/);
  assert.match(v.detail, /tick\(s\) were missed/);
  assert.match(v.detail, /Machine asleep or off/);
});

test("one missed tick is not a fault: the grace window is three intervals", () => {
  // 90 minutes stale on an hourly schedule = one skipped tick.
  assert.equal(judge({ lastRunAt: "2026-11-25T08:30:00.000Z" }).status, "OK");
  // 3h01m stale = more than three, so it speaks.
  assert.equal(judge({ lastRunAt: "2026-11-25T06:59:00.000Z" }).status, "WARN");
});

test("the same code works for a minute-by-minute drill", () => {
  // The rule is in units of the schedule's own interval, so a 1-minute drill is judged at 3 min.
  const twoMinAgo = { lastRunAt: "2026-11-25T09:58:00.000Z", nextRunAt: "2026-11-25T10:01:00.000Z" };
  assert.equal(judge(twoMinAgo, 1).status, "OK");
  assert.equal(judge({ lastRunAt: "2026-11-25T09:50:00.000Z", nextRunAt: null }, 1).status, "WARN");
});

test("a next run long past its time is a WARN even when the last run was fine", () => {
  // A trigger that was edited off, or a scheduler that has stopped scheduling: `LastRunTime`
  // stays frozen at the last success, so only `NextRunTime` can show it.
  const v = judge({ lastRunAt: "2026-11-25T09:59:00.000Z", nextRunAt: "2026-11-25T05:00:00.000Z" });
  assert.equal(v.status, "WARN");
  assert.equal(v.value, "overdue");
});

test("a check that could not look is SKIP, never OK", () => {
  const v = judgeFoldSchedule(null, { now: NOW, everyMinutes: 60, taskName: "x" });
  assert.equal(v.status, "SKIP", "not looking must not certify health");
  assert.notEqual(v.status, "OK");
});

test("null and found:false are different answers and are reported differently", () => {
  // This distinction is the whole point: "I could not ask" is a blind spot, "no such task" is
  // a finding. Conflating them hides the failure this check was written for.
  const blind = judgeFoldSchedule(null, { now: NOW, everyMinutes: 60, taskName: "x" });
  const absent = judgeFoldSchedule({ found: false, state: null, lastRunAt: null, lastResult: null, nextRunAt: null }, {
    now: NOW,
    everyMinutes: 60,
    taskName: "x",
  });
  assert.equal(blind.status, "SKIP");
  assert.equal(absent.status, "FAIL");
});

// ── exit 2 while the container is provably down ───────────────────────────────
//
// The 2026-12-03 shape: four consecutive ticks exited 2 between 16:46 and 21:06 because Docker
// Desktop's logon autostart is off and nothing had started the containers. `foldSchedule` was
// right to fail, but it could not say why, and `memoryStack` would have said the same cause a
// second time. One cause, one FAIL: this line defers when — and only when — the stack is
// provably down.

function judgeWithStack(stack: "running" | "stopped" | "absent" | "engine-down", lastResult = 2) {
  return judgeFoldSchedule(info({ lastResult }), {
    now: NOW,
    everyMinutes: 60,
    taskName: "tdai-forgetting-fold",
    stack,
  });
}

test("exit 2 with the container stopped is a WARN: memoryStack owns the FAIL", () => {
  const v = judgeWithStack("stopped");
  assert.equal(v.status, "WARN", "two FAILs for one cause is what this exists to avoid");
  assert.match(v.detail, /nothing to fold/);
  assert.match(v.detail, /memoryStack/, "the detail must point at the line that carries the fix");
});

test("the downgrade covers all three not-running states", () => {
  for (const stack of ["stopped", "absent", "engine-down"] as const) {
    assert.equal(judgeWithStack(stack).status, "WARN", `${stack} must downgrade exit 2`);
  }
});

test("the downgrade needs exit 2: another code with the stack down stays a FAIL", () => {
  // 3 means the counters were committed and the log was not archived — a real fold failure that
  // must not be mistaken for "there was nothing to do". A stopped container cannot produce it, so
  // if it appears the stack being down is not the explanation.
  for (const code of [1, 3, 5]) {
    const v = judgeWithStack("stopped", code);
    assert.equal(v.status, "FAIL", `exit ${code} must keep failing`);
    assert.match(v.detail, new RegExp(`exit ${code}`));
  }
});

test("a running container leaves exit 2 a plain FAIL", () => {
  const v = judgeWithStack("running");
  assert.equal(v.status, "FAIL");
  assert.match(v.detail, /container is not running/, "the code's own meaning is the right one here");
});

test("a probe that could not ask does not soften the judgement", () => {
  // `undefined` = the caller named no container; `null` = the probe could not run. Neither is
  // evidence that the stack is down, and a blind spot must never turn a FAIL into a WARN.
  for (const stack of [undefined, null] as const) {
    const v = judgeFoldSchedule(info({ lastResult: 2 }), {
      now: NOW,
      everyMinutes: 60,
      taskName: "tdai-forgetting-fold",
      stack,
    });
    assert.equal(v.status, "FAIL", `stack=${String(stack)} must not downgrade`);
  }
});

// ── parsing what the scheduler returns ────────────────────────────────────────

test("the never-run sentinel is not reported as a run 26 years ago", () => {
  // Windows answers a fresh task with LastRunTime 1999-11-30 and result 267011.
  const parsed = parseTaskInfo('{"found":true,"state":"Ready","lastRunAt":null,"lastResult":267011,"nextRunAt":null}');
  assert.ok(parsed);
  assert.equal(parsed.lastRunAt, null);
  assert.equal(parsed.lastResult, 267011);
});

test("localised scheduler output is not mistaken for data", () => {
  // `schtasks /query` on a Chinese Windows prints 上次结果 rather than Last Result. This is why
  // the check uses Get-ScheduledTaskInfo and JSON instead of parsing that text -- but if the
  // JSON ever fails to parse, the result has to be "could not look", not "healthy".
  assert.equal(parseTaskInfo("Last Result: 0\nStatus: Ready"), null);
  assert.equal(parseTaskInfo(""), null);
  assert.equal(parseTaskInfo("not json at all"), null);
  assert.equal(parseTaskInfo('{"found":'), null);
});

test("a real PowerShell round trip reports the shapes this test cannot invent", { skip: process.platform !== "win32" }, () => {
  // One real call, because the fixture above proves the parser and not the query. A task name
  // that cannot exist must come back as found:false rather than as null -- null is reserved for
  // "the query itself failed", and confusing the two would make an absent task look like a
  // blind spot.
  const absent = queryTaskInfo("tdai-forgetting-does-not-exist");
  assert.ok(absent, "PowerShell must be reachable for this check to be worth anything");
  assert.equal(absent.found, false);
});

test("a task name that is not a plain name is refused rather than interpolated", () => {
  // The name reaches a PowerShell command line, so it is an allowlist rather than escaping.
  for (const bad of ["a'; Remove-Item -Recurse /; '", "a b", "a\nb", "", "x".repeat(200)]) {
    assert.equal(isSafeTaskName(bad), false, `${JSON.stringify(bad)} must be refused`);
  }
  for (const good of ["tdai-forgetting-fold", "tdai-fold-e2e-drill", "Fold_1.2-3"]) {
    assert.equal(isSafeTaskName(good), true, `${good} must be accepted`);
  }
  assert.equal(queryTaskInfo("a b"), null, "a refused name is 'could not look', not 'absent'");
});

test("a fake runner that cannot find PowerShell yields null, not a clean bill of health", () => {
  const failing: Runner = () => ({ status: 1, stdout: "", stderr: "no" });
  assert.equal(queryTaskInfo("tdai-forgetting-fold", failing), null);
});

// ── the CLI line, end to end ──────────────────────────────────────────────────

test("foldSchedule is printed even when no task was named", () => {
  const db = createTempDb();
  try {
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const r = spawnSync(process.execPath, [SCRIPT, "--db", db.path], { encoding: "utf8" });
    assert.equal(r.status ?? -1, 0, r.stdout + r.stderr);
    assert.match(r.stdout ?? "", /foldSchedule\s+n\/a\s+SKIP\s+not requested \(--fold-task/);
  } finally {
    db.cleanup();
  }
});

test("pendingAccessLog reports the age of the oldest line, not just the count", () => {
  // The whole point: two logs with the same line count must read differently when one has been
  // waiting. Written with a fixed `at` in the past so the age is deterministic.
  const db = createTempDb();
  const dir = mkdtempSync(join(tmpdir(), "hc-age-"));
  try {
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const logPath = join(dir, "recall-access.jsonl");
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000).toISOString();
    writeFileSync(logPath, JSON.stringify({ at: fiveHoursAgo, hits: ["a"] }) + "\n", "utf8");

    const r = spawnSync(process.execPath, [SCRIPT, "--db", db.path, "--log", logPath], { encoding: "utf8" });
    const out = r.stdout ?? "";
    assert.match(out, /pendingAccessLog\s+5h\s+WARN/, `the value column must show the age:\n${out}`);
    assert.match(out, /oldest line has waited 300 minute\(s\)/, out);
    assert.match(out, /the fold is not keeping up/, "a 5h backlog against an hourly schedule is a finding");
  } finally {
    db.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh log is WARN-within-budget rather than 'not keeping up'", () => {
  const db = createTempDb();
  const dir = mkdtempSync(join(tmpdir(), "hc-fresh-"));
  try {
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const logPath = join(dir, "recall-access.jsonl");
    writeFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), hits: ["a"] }) + "\n", "utf8");
    const r = spawnSync(process.execPath, [SCRIPT, "--db", db.path, "--log", logPath], { encoding: "utf8" });
    const out = r.stdout ?? "";
    assert.match(out, /pendingAccessLog\s+0m\s+WARN/, out);
    assert.match(out, /within the 180-minute budget/, out);
    assert.doesNotMatch(out, /not keeping up/, "a just-written line is a fold due, not a dead schedule");
  } finally {
    db.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a log with no `at` on any line says the backlog cannot be aged instead of guessing", () => {
  const db = createTempDb();
  const dir = mkdtempSync(join(tmpdir(), "hc-noat-"));
  try {
    insertRecords(db.path, [makeRecord({ record_id: "a" })]);
    const logPath = join(dir, "recall-access.jsonl");
    writeFileSync(logPath, JSON.stringify({ hits: ["a"] }) + "\n", "utf8");
    const r = spawnSync(process.execPath, [SCRIPT, "--db", db.path, "--log", logPath], { encoding: "utf8" });
    const out = r.stdout ?? "";
    assert.match(out, /pendingAccessLog\s+1 lines\s+WARN/, out);
    assert.match(out, /cannot be aged/, out);
  } finally {
    db.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
