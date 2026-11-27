/**
 * Tests for `scripts/healthcheck-scheduled.ts` — the wrapper that puts the health check on a timer.
 *
 * The problem it closes, stated as the thing this file must prove: a scheduled check whose verdict
 * lives only in the task's `LastTaskResult` has the SAME blind spot as the fold it is watching,
 * because the scheduler keeps one result and overwrites it on the next tick. Measured 2026-11-27
 * 00:02: a 42-hour outage's only surviving trace was erased by a single `exit 0`.
 *
 * So the assertions are about the LOG: that a block is appended per run, that the verdict is in
 * the header, that a failing check keeps its exit code, and that the log cannot grow without
 * bound. Spawning a real healthcheck against a real database would make this test depend on the
 * production corpus, so the child is a fixture script that prints a chosen verdict and exits with
 * a chosen code.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_LOG_BYTES, main, rotate } from "../scripts/healthcheck-scheduled.ts";

test("--out is required: a scheduled check that keeps no record is the blind spot itself", () => {
  const code = main(["--db", "whatever.db"]);
  assert.equal(code, 2, "usage error, distinct from 1 (a FAIL) and 0 (healthy)");
});

/**
 * Run the wrapper's `main` against a fixture "healthcheck" so the assertions do not touch
 * production. The child path is a parameter rather than an environment variable: a hidden global
 * seam is how a test ends up exercising production by accident.
 */
function runAgainstFixture(dir: string, childBody: string, args: string[]): number {
  const child = join(dir, "fake-healthcheck.mjs");
  writeFileSync(child, childBody, "utf8");
  return main(args, child);
}

test("a healthy run appends one block, header says OK, exit stays 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-"));
  try {
    const out = join(dir, "healthcheck.log");
    const code = runAgainstFixture(
      dir,
      'process.stdout.write("healthcheck  x\\nrecords      3\\n\\nall checks OK\\n"); process.exit(0);\n',
      ["--out", out, "--db", "x.db"],
    );

    assert.equal(code, 0);
    assert.equal(existsSync(out), true, "the log is the record; without it the run left no trace");

    const log = readFileSync(out, "utf8");
    assert.match(log, /^=== \d{4}-\d{2}-\d{2}T[\d:.]+Z {2}OK {2}exit=0 ===$/m);
    assert.match(log, /all checks OK/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failing run keeps its exit code and its verdict is greppable in the header", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-fail-"));
  try {
    const out = join(dir, "healthcheck.log");
    // Mirrors the real shape: a FAIL line in the body and the summary line healthcheck prints.
    const code = runAgainstFixture(
      dir,
      'process.stdout.write("  foldSchedule  absent  FAIL  task is not registered\\n\\n1 FAIL, 0 WARN: foldSchedule\\n"); process.exit(1);\n',
      ["--out", out, "--db", "x.db"],
    );

    assert.equal(code, 1, "a FAIL must not be flattened to 0 by the wrapper");

    const log = readFileSync(out, "utf8");
    // The header carries the verdict so `grep FAIL healthcheck.log` finds the run, not just the
    // line inside it. That is what makes a log with weeks of history usable.
    assert.match(log, /=== .* {2}1 FAIL {2}exit=1 ===/);
    assert.match(log, /foldSchedule/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stderr is kept too, because a crash explains itself there", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-err-"));
  try {
    const out = join(dir, "healthcheck.log");
    runAgainstFixture(
      dir,
      'process.stderr.write("TypeError: boom\\n    at x\\n"); process.exit(1);\n',
      ["--out", out, "--db", "x.db"],
    );

    const log = readFileSync(out, "utf8");
    assert.match(log, /--- stderr ---/);
    assert.match(log, /TypeError: boom/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs accumulate newest-last, so the tail is the current state", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-acc-"));
  try {
    const out = join(dir, "healthcheck.log");
    const child = 'process.stdout.write("all checks OK\\n"); process.exit(0);\n';
    runAgainstFixture(dir, child, ["--out", out, "--db", "x.db"]);
    runAgainstFixture(dir, child, ["--out", out, "--db", "x.db"]);

    const headers = readFileSync(out, "utf8").match(/^=== /gm) ?? [];
    assert.equal(headers.length, 2, "each run keeps its own block; the previous one is not overwritten");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing directory is created rather than failing the check", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-mkdir-"));
  try {
    const out = join(dir, "nested", "deeper", "healthcheck.log");
    const code = runAgainstFixture(dir, 'process.stdout.write("all checks OK\\n"); process.exit(0);\n', [
      "--out",
      out,
      "--db",
      "x.db",
    ]);
    assert.equal(code, 0, "a first run on a clean machine must not need a manual mkdir");
    assert.equal(existsSync(out), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotation keeps the newest bytes and starts on a line boundary", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-rotate-"));
  try {
    const out = join(dir, "healthcheck.log");
    // Build a log well past the cap, with identifiable runs so the test can tell which survived.
    const block = (n: number) =>
      `=== run ${n} OK exit=0 ===\n` + `body line for run ${n}\n`.repeat(50) + "\n";
    let text = "";
    let n = 0;
    while (Buffer.byteLength(text, "utf8") <= MAX_LOG_BYTES * 1.5) text += block(n++);
    writeFileSync(out, text, "utf8");

    const before = Buffer.byteLength(readFileSync(out, "utf8"), "utf8");
    rotate(out);
    const after = readFileSync(out, "utf8");

    assert.ok(Buffer.byteLength(after, "utf8") < before, `rotation must shrink the log (${before} -> ${after.length})`);
    assert.ok(Buffer.byteLength(after, "utf8") <= MAX_LOG_BYTES + 200, "and land near the cap");
    assert.match(after, /log rotated/, "and say so, so an operator does not wonder where the history went");
    // The newest run must survive; the oldest must not.
    assert.match(after, new RegExp(`run ${n - 1} OK`), "the newest run is kept");
    assert.doesNotMatch(after, /run 0 OK/, "the oldest runs are dropped");
    // The first content line after the marker must be a block header, not a torn fragment.
    const afterMarker = after.slice(after.indexOf("\n") + 1);
    assert.match(afterMarker, /^=== run \d+ OK/, "the log must not begin mid-line");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unwritable log fails the run instead of reporting the check as fine", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-sched-unwritable-"));
  try {
    // A file where a directory is expected: mkdirSync cannot create the parent.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const out = join(blocker, "healthcheck.log");

    const code = runAgainstFixture(dir, 'process.stdout.write("all checks OK\\n"); process.exit(0);\n', [
      "--out",
      out,
      "--db",
      "x.db",
    ]);

    // 1, not 0: the check may have been healthy, but a scheduled check whose recorder is broken is
    // exactly the silent failure this repository keeps paying for. The task's LastTaskResult has to
    // read as "something is wrong", not "everything is fine".
    assert.equal(code, 1, "a lost record must not look like a healthy run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
