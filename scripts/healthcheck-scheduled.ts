/**
 * Run `healthcheck` on a schedule and keep its output where it survives.
 *
 * Why this file exists — the last hole in the 2026-11-25 outage story. `foldSchedule` was added
 * so the health check would *notice* a fold that had stopped, but nothing ran the health check on
 * a schedule: it only spoke when a human typed it. That is the same failure one level up.
 *
 * Why the output goes to a file rather than relying on the task's own record: the Task Scheduler
 * keeps exactly ONE `LastTaskResult` per task and overwrites it on the next tick. Measured
 * 2026-11-27 00:02: a 42-hour outage's only trace lived for one tick before an `exit 0` erased it.
 * A scheduled check whose verdict lives only in `LastTaskResult` therefore has the same blind spot
 * as the fold it is watching. The file is the record; the exit code is the convenience.
 *
 * Why a wrapper instead of `cmd /c node ... >> log`: the launcher (`scripts/run-hidden.vbs`) hides
 * the console window but cannot redirect stdio, and a Task Scheduler action naming either
 * `powershell.exe` or `node.exe` directly pops a console window on every tick (measured
 * 2026-11-25 on the fold). Keeping the command inside node means the launcher stays generic and
 * this file owns the redirection.
 *
 * Usage (what `scripts/schedule-healthcheck.ps1 -Hidden` registers):
 *
 *   node scripts/healthcheck-scheduled.ts \
 *     --db  "E:/dsh-data/tdai-data/core/vectors.db" \
 *     --log "E:/dsh-data/tdai-data/core/recall-access.jsonl" \
 *     --fold-task tdai-forgetting-fold \
 *     --out  "E:/dsh-data/tdai-data/core/healthcheck.log"
 *
 * Exit code: healthcheck's own (0 healthy, 1 at least one FAIL, 2 usage). Nothing is swallowed —
 * a scheduled task whose result is always 0 is the pattern this repository keeps paying for.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * How much history to keep. An hourly check writes ~20 lines, so half a megabyte is weeks of
 * history and small enough to read. Rotation keeps the TAIL: the newest runs are the ones that
 * explain the current state, and an unbounded log on a scheduler is its own slow failure.
 */
const MAX_LOG_BYTES = 512 * 1024;

interface Args {
  out: string;
  /** Everything that is not `--out`, forwarded to healthcheck verbatim. */
  pass: string[];
}

function usage(): string {
  return [
    "usage: node scripts/healthcheck-scheduled.ts --out <log path> [healthcheck options...]",
    "",
    "Runs scripts/healthcheck.ts with the given options, appends a timestamped block to the log,",
    "and exits with healthcheck's own exit code. `--out` is required: a scheduled check that",
    "keeps no history is the blind spot this wrapper exists to close.",
  ].join("\n");
}

function parse(argv: string[]): Args | number {
  let out: string | null = null;
  const pass: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--out") {
      out = argv[++i] ?? null;
      continue;
    }
    if (arg.startsWith("--out=")) {
      out = arg.slice(6);
      continue;
    }
    pass.push(arg);
  }
  if (!out) {
    process.stderr.write(`error: --out is required\n\n${usage()}\n`);
    return 2;
  }
  return { out, pass };
}

/**
 * Trim the log to its newest `MAX_LOG_BYTES`, cutting at a block boundary.
 *
 * Cutting at the nearest newline is not enough: that leaves the file starting in the middle of a
 * result body, so the first thing a reader sees is fragmentary lines from a run whose header and
 * verdict are already gone. A block header (`=== <instant>  <verdict>  exit=<code> ===`) is the
 * only place where a log can be resumed without losing the meaning of what follows.
 *
 * Measured while writing this: the newline version failed the test that asserts the log begins with
 * a header, and the failure output was a wall of `body line for run 237` — which is exactly what an
 * operator would have seen.
 */
function rotate(path: string): void {
  if (!existsSync(path)) return;
  const size = statSync(path).size;
  if (size <= MAX_LOG_BYTES) return;
  const text = readFileSync(path, "utf8");
  const keep = text.slice(Math.max(0, text.length - MAX_LOG_BYTES));

  // Find the first block header at or after the trim point. If none is found the log is one huge
  // block (nothing this wrapper writes, but a hand-appended file could be), and a line-boundary cut
  // is the best available answer.
  const headerAt = keep.search(/^=== /m);
  const trimmed =
    headerAt === -1
      ? (() => {
          const firstNewline = keep.indexOf("\n");
          return firstNewline === -1 ? keep : keep.slice(firstNewline + 1);
        })()
      : keep.slice(headerAt);

  writeFileSync(path, `[log rotated: kept the newest ${MAX_LOG_BYTES} bytes]\n` + trimmed, "utf8");
}

/**
 * Run the health check and record the result.
 *
 * `childPath` exists so a test can substitute a fixture for `healthcheck.ts`. Without it the only
 * way to test this wrapper is to run the real check against a real database, which makes the test
 * depend on the production corpus — and the interesting cases (a FAIL, a crash, an unwritable log)
 * would be unreproducible. Not an environment variable: a hidden global seam is how a test ends up
 * exercising production by accident.
 */
function main(argv: string[], childPath?: string): number {
  const parsed = parse(argv);
  if (typeof parsed === "number") return parsed;

  const healthcheck = childPath ?? fileURLToPath(new URL("./healthcheck.ts", import.meta.url));
  const startedAt = new Date();
  const result = spawnSync(process.execPath, [healthcheck, ...parsed.pass], {
    encoding: "utf8",
    // Healthcheck's own timeout is whatever the task's ExecutionTimeLimit allows; a hard limit
    // here would turn "the check is slow" into "the check reported nothing", which is worse.
    maxBuffer: 16 * 1024 * 1024,
  });

  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const code = result.status ?? 1;

  // One block per run, newest last, with the verdict in the header so `grep -c FAIL` works and a
  // reader scanning the tail does not have to parse every body.
  const summary = /all checks OK/.test(stdout)
    ? "OK"
    : (/(\d+) FAIL/.exec(stdout)?.[0] ?? (code === 0 ? "OK" : `exit ${code}`));
  const header =
    `=== ${startedAt.toISOString()}  ${summary}  exit=${code}` +
    `${result.error ? `  spawn-error=${result.error.message}` : ""} ===`;

  const block = [header, stdout.trimEnd(), stderr.trim() ? `--- stderr ---\n${stderr.trimEnd()}` : "", ""]
    .filter((part) => part.length > 0)
    .join("\n") + "\n";

  try {
    mkdirSync(dirname(parsed.out), { recursive: true });
    rotate(parsed.out);
    appendFileSync(parsed.out, block, "utf8");
  } catch (err) {
    // The check itself may have succeeded, but a scheduled check that cannot keep its record is
    // broken in the way this wrapper exists to prevent. Say so on stderr and fail: the task's
    // LastTaskResult then reads as "the recorder failed", not as "everything is fine".
    process.stderr.write(`error: could not write ${parsed.out}: ${(err as Error).message}\n`);
    process.stderr.write(block);
    return code === 0 ? 1 : code;
  }

  // Also echo, so a human running this by hand is not left staring at a silent prompt. A scheduled
  // run discards it (the launcher hides the window).
  process.stdout.write(block);
  return code;
}

// Only run when invoked as a script: the parsing and rotation are importable so a test can exercise
// them without spawning a second healthcheck against a fixture database. Same guard the other
// scripts in this directory use, so a missing/relative argv[1] cannot be mistaken for "main".
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

export { main, MAX_LOG_BYTES, rotate };
