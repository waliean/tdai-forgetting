/**
 * One fold at a time.
 *
 * `foldAccessLog` reads the log, commits counters, then renames the log aside. Two folds
 * running at once therefore do not merely contend — the second one can read the same lines
 * the first is about to rename, and both add them to `access_count`. The counters are the
 * only evidence the decay policy has; double-counting them silently changes what gets
 * evicted, months later, with nothing in any log to explain it.
 *
 * This matters now rather than in theory: `fold` is meant to run from a scheduler, and a
 * scheduler whose previous tick is still running (slow I/O, a stuck rename) will start a
 * second one. A lock file created with `wx` is the smallest thing that makes the race
 * impossible: the create is atomic, and the loser gets EEXIST before it opens the log.
 *
 * Deliberately *not* an age-based stale lock reclaim. A lock left behind by a killed process
 * would then be silently stolen by the next tick, which is the race this exists to prevent,
 * only rarer and harder to see. Instead the holder is named in the file and the age is
 * reported, so "the previous run is dead" is a claim an operator can check before deleting it.
 */

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";

/** What the lock file records, so the next run can say who is holding it. */
export interface FoldLockInfo {
  pid: number;
  startedAt: string;
  /** Free text from the caller, e.g. "cli fold" or "scheduled task". */
  actor: string;
}

export type AcquireResult =
  | { acquired: true; path: string }
  | { acquired: false; path: string; heldBy: FoldLockInfo | null; ageSeconds: number };

function lockPathFor(logPath: string): string {
  return `${logPath}.fold.lock`;
}

/**
 * Take the fold lock, or report who has it.
 *
 * Never throws for the contended case: "somebody else is folding" is an ordinary answer the
 * caller reports and exits non-zero on, not an exception.
 */
export function acquireFoldLock(logPath: string, actor: string, now: Date = new Date()): AcquireResult {
  const path = lockPathFor(logPath);
  let fd: number;
  try {
    // `wx` = O_CREAT | O_EXCL | O_WRONLY. The exclusivity is the whole mechanism: two
    // processes cannot both succeed, whatever the filesystem does underneath.
    fd = openSync(path, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    let heldBy: FoldLockInfo | null = null;
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<FoldLockInfo>;
      if (typeof parsed.pid === "number" && typeof parsed.startedAt === "string") {
        heldBy = { pid: parsed.pid, startedAt: parsed.startedAt, actor: String(parsed.actor ?? "unknown") };
      }
    } catch {
      // A lock file whose contents are unreadable is still a lock. Refusing is the safe
      // reading; the message says the holder could not be identified.
      heldBy = null;
    }
    let ageSeconds = 0;
    try {
      ageSeconds = Math.max(0, Math.round((now.getTime() - statSync(path).mtimeMs) / 1000));
    } catch {
      // The holder released it between the failed create and this read. Age stays 0 and the
      // caller still refuses this run: retrying once by hand is cheaper than a retry loop
      // here that could spin against a live fold.
    }
    return { acquired: false, path, heldBy, ageSeconds };
  }

  const info: FoldLockInfo = { pid: process.pid, startedAt: now.toISOString(), actor };
  try {
    writeSync(fd, JSON.stringify(info));
  } finally {
    closeSync(fd);
  }
  return { acquired: true, path };
}

/** Release the lock. Safe to call when it is already gone. */
export function releaseFoldLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already released, or a filesystem that drops it on close. Nothing to do either way:
    // this is called from a `finally`, and throwing here would mask the fold's own error.
  }
}

/** Run `fn` holding the fold lock for `logPath`, releasing it on every exit path. */
export function withFoldLock<T>(
  logPath: string,
  actor: string,
  fn: () => T,
  now: Date = new Date(),
): { locked: false; contention: Extract<AcquireResult, { acquired: false }> } | { locked: true; value: T } {
  const acquired = acquireFoldLock(logPath, actor, now);
  if (!acquired.acquired) return { locked: false, contention: acquired };
  try {
    return { locked: true, value: fn() };
  } finally {
    releaseFoldLock(acquired.path);
  }
}
