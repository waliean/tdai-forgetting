/**
 * Tests for the fold lock.
 *
 * The property that matters cannot be shown by running two folds and hoping they overlap:
 * a passing test would then mean "they happened not to collide this time". These tests drive
 * the lock directly instead, so both outcomes are deterministic — one holder, one refusal —
 * and the CLI case spawns a real second process against a held lock.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { acquireFoldLock, releaseFoldLock, withFoldLock } from "../src/fold-lock.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function tempLog(): { dir: string; logPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tdai-foldlock-"));
  return { dir, logPath: join(dir, "recall-access.jsonl"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the second acquire is refused while the first holds the lock", () => {
  const t = tempLog();
  try {
    const first = acquireFoldLock(t.logPath, "test-a");
    assert.equal(first.acquired, true);
    const second = acquireFoldLock(t.logPath, "test-b");
    assert.equal(second.acquired, false, "two holders must not both succeed");
    if (second.acquired) return;
    assert.equal(second.heldBy?.actor, "test-a", "the loser must be told who is holding it");
    assert.equal(second.heldBy?.pid, process.pid);
  } finally {
    t.cleanup();
  }
});

test("releasing lets the next acquire through", () => {
  const t = tempLog();
  try {
    const first = acquireFoldLock(t.logPath, "test-a");
    assert.equal(first.acquired, true);
    if (!first.acquired) return;
    releaseFoldLock(first.path);
    assert.equal(existsSync(first.path), false, "release must remove the file");
    assert.equal(acquireFoldLock(t.logPath, "test-b").acquired, true);
  } finally {
    t.cleanup();
  }
});

test("the lock records the holder, so a stale one can be judged rather than guessed", () => {
  const t = tempLog();
  try {
    const now = new Date("2026-11-23T12:00:00.000Z");
    const held = acquireFoldLock(t.logPath, "scheduled task", now);
    assert.equal(held.acquired, true);
    if (!held.acquired) return;
    const recorded = JSON.parse(readFileSync(held.path, "utf8")) as { pid: number; startedAt: string; actor: string };
    assert.equal(recorded.pid, process.pid);
    assert.equal(recorded.startedAt, "2026-11-23T12:00:00.000Z");
    assert.equal(recorded.actor, "scheduled task");
  } finally {
    t.cleanup();
  }
});

test("an unreadable lock file is still a lock, and says the holder is unidentified", () => {
  // Deleting it automatically would be the stale-lock reclaim this design rejects: a killed
  // process would leave a file the next tick silently steals, which is the race again.
  const t = tempLog();
  try {
    writeFileSync(`${t.logPath}.fold.lock`, "not json", "utf8");
    const attempt = acquireFoldLock(t.logPath, "test");
    assert.equal(attempt.acquired, false);
    if (attempt.acquired) return;
    assert.equal(attempt.heldBy, null);
  } finally {
    t.cleanup();
  }
});

test("withFoldLock releases on a throwing body, so one bad fold does not wedge the schedule", () => {
  const t = tempLog();
  try {
    assert.throws(() =>
      withFoldLock(t.logPath, "test", () => {
        throw new Error("boom");
      }),
    );
    assert.equal(existsSync(`${t.logPath}.fold.lock`), false);
    assert.equal(acquireFoldLock(t.logPath, "after").acquired, true);
  } finally {
    t.cleanup();
  }
});

test("a second fold process exits non-zero and reads nothing while the lock is held", () => {
  // The real shape: a scheduler's previous tick is still running. Spawning the CLI is the
  // only way to prove the guard reaches the command rather than only the helper.
  const t = tempLog();
  try {
    writeFileSync(t.logPath, JSON.stringify({ at: "2026-11-23T12:00:00.000Z", hits: ["a"] }) + "\n", "utf8");
    const held = acquireFoldLock(t.logPath, "the other fold");
    assert.equal(held.acquired, true);

    // A minimal database is not needed: the lock is taken before the log is opened, so the
    // process must fail on the lock even with a path that is not a database at all.
    const r = spawnSync(process.execPath, [CLI, "fold", "--db", join(t.dir, "absent.db"), "--log", t.logPath], {
      encoding: "utf8",
    });
    assert.equal(r.status, 5, `expected the lock refusal code, got ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /another fold holds/);
    assert.match(r.stderr, /nothing was read and nothing was written/);
    // The log is untouched: the refusal happened before any read.
    assert.match(readFileSync(t.logPath, "utf8"), /"hits":\["a"\]/);
  } finally {
    t.cleanup();
  }
});
