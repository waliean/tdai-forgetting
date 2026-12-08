/**
 * "Is the thing that folds the access log actually running?"
 *
 * The gap this closes, measured on 2026-11-25: `fold` had been scheduled hourly since
 * 2026-11-23, and over the following 42 hours it never folded a single line. Nothing said so.
 * The scheduler's own history is one `LastTaskResult` value, overwritten by the next tick; the
 * task-scheduler operational log is disabled by default; and `healthcheck` did not look at the
 * scheduler at all. The only surviving trace was a log line that had waited 16h22m, and reading
 * that number required subtracting two timestamps by hand.
 *
 * Two things had gone wrong, and both are silent:
 *
 *   - the containers were created with `--restart no`, so after a reboot Docker Desktop came
 *     up but `tdai-memory-core` did not, and every tick exited 2 on "container is not running";
 *   - the task defaults to `DisallowStartIfOnBatteries`, so on this laptop a tick is skipped
 *     outright — no `LastRunTime`, no error — whenever it is on battery.
 *
 * Neither is a bug in the fold. Both make the fold a no-op, which is exactly the failure shape
 * the rest of this health check exists to surface. So the check asks the scheduler directly.
 *
 * Why PowerShell rather than `schtasks /query`: `schtasks` output is **localised**. This host
 * happens to print `Last Result:`, and a Chinese Windows prints `上次结果:` — a parser keyed on
 * the English label would silently read nothing and report a clean bill of health on exactly the
 * machines most likely to need it. `Get-ScheduledTaskInfo` returns typed properties instead, and
 * `ConvertTo-Json` crosses the process boundary without a locale in sight.
 *
 * The parsing and the verdict are separate functions so both can be tested without registering
 * a task, which is a production change this repository does not make from a test.
 */

import { spawnSync } from "node:child_process";

import type { StackState } from "./memory-stack.ts";

/** What the scheduler says about one task. `found: false` means the name matched nothing. */
export interface TaskInfo {
  found: boolean;
  state: string | null;
  /** ISO timestamp, or null when the task has never run. */
  lastRunAt: string | null;
  lastResult: number | null;
  /** ISO timestamp, or null when the scheduler has no next run. */
  nextRunAt: string | null;
}

/**
 * Everything Windows reports before a task has ever run.
 *
 * `LastRunTime` is `1999-11-30 00:00:00` and `LastTaskResult` is `267011` (0x41303, "has not
 * yet run"). Treating the sentinel as a real timestamp would make a freshly registered task look
 * like it last ran 26 years ago.
 */
const NEVER_RUN_YEAR = 1999;

export type Runner = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

function defaultRunner(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * A task name safe to interpolate into a PowerShell command.
 *
 * An allowlist rather than escaping: this string reaches a shell, the operator is the only
 * source for it, and a name that fails this test is not a scheduled-task name under any
 * convention worth supporting.
 */
export function isSafeTaskName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,128}$/.test(name);
}

/**
 * The PowerShell that reports one task as JSON.
 *
 * `$runAt`/`$nextAt` are assigned before the hashtable is built: PowerShell 5.1 treats `if` as
 * a statement, and using one as a hashtable value is a parse error there. 5.1 is what Windows
 * ships and what this repository has actually exercised, so the script has to be valid for it.
 */
function taskReportScript(taskName: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $t = Get-ScheduledTask -TaskName '${taskName}'`,
    `  $i = Get-ScheduledTaskInfo -TaskName '${taskName}'`,
    "  $runAt = $null",
    `  if ($null -ne $i.LastRunTime -and $i.LastRunTime.Year -gt ${NEVER_RUN_YEAR}) { $runAt = $i.LastRunTime.ToString('o') }`,
    "  $nextAt = $null",
    `  if ($null -ne $i.NextRunTime -and $i.NextRunTime.Year -gt ${NEVER_RUN_YEAR}) { $nextAt = $i.NextRunTime.ToString('o') }`,
    "  $o = [ordered]@{ found = $true; state = [string]$t.State; lastRunAt = $runAt; lastResult = [int]$i.LastTaskResult; nextRunAt = $nextAt }",
    "} catch {",
    "  $o = [ordered]@{ found = $false; state = $null; lastRunAt = $null; lastResult = $null; nextRunAt = $null }",
    "}",
    "ConvertTo-Json -Compress -InputObject $o",
  ].join("\n");
}

/**
 * Ask the scheduler about `taskName`, or return null when it cannot be asked.
 *
 * Null is reserved for "I could not look" — no PowerShell, a non-Windows host, output that is
 * not the JSON asked for. A task that is genuinely absent comes back as `{ found: false }`,
 * which is a finding, not a blind spot. The caller must keep those two apart; conflating them
 * is how a check reports health it never verified.
 */
export function queryTaskInfo(taskName: string, run: Runner = defaultRunner): TaskInfo | null {
  if (process.platform !== "win32") return null;
  if (!isSafeTaskName(taskName)) return null;
  const powershell = ["powershell", "pwsh"].find((exe) => {
    const probe = run(exe, ["-NoProfile", "-Command", "exit 0"]);
    return probe.status === 0;
  });
  if (!powershell) return null;

  const r = run(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", taskReportScript(taskName)]);
  if (r.status !== 0) return null;
  return parseTaskInfo(r.stdout);
}

/** Parse the JSON `taskReportScript` emits. Returns null when the shape is not what we asked for. */
export function parseTaskInfo(raw: string): TaskInfo | null {
  const text = raw.trim();
  if (!text.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  const iso = (v: unknown): string | null =>
    typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null;
  const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    found: o.found === true,
    state: typeof o.state === "string" ? o.state : null,
    lastRunAt: iso(o.lastRunAt),
    lastResult: int(o.lastResult),
    nextRunAt: iso(o.nextRunAt),
  };
}

export interface FoldScheduleVerdict {
  status: "OK" | "WARN" | "FAIL" | "SKIP";
  value: string;
  detail: string;
}

/**
 * What the exit codes from `scripts/schedule-fold.ps1` mean, in the words an operator needs.
 *
 * Kept here rather than only in the runbook because the check prints them: a `LastTaskResult`
 * of 2 next to the word "failed" is not actionable, and the whole point of this line is to be
 * actionable without opening a document.
 */
const RESULT_MEANINGS: Record<number, string> = {
  1: "the wrapped command failed",
  2: "usage or a missing prerequisite — usually the container is not running",
  3: "counters committed but the log was not archived; do NOT fold again until it is moved",
  4: "supersede was rejected by the database (not a fold code)",
  5: "another fold held the lock; nothing was read",
  267009: "the task is still running",
  267011: "the task has not run yet",
};

function describeResult(code: number): string {
  const known = RESULT_MEANINGS[code];
  return known ? `exit ${code} — ${known}` : `exit ${code}`;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function ageText(fromMs: number, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - fromMs) / 60_000));
  if (mins < 60) return plural(mins, "minute");
  const hours = Math.round(mins / 60);
  if (hours < 48) return plural(hours, "hour");
  return plural(Math.round(hours / 24), "day");
}

/**
 * Turn a scheduler report into a check line.
 *
 * `info === null` is SKIP, never OK: a check that could not look must not certify. Every other
 * outcome is a judgement on something that was actually read.
 *
 * Thresholds are multiples of the schedule's own interval rather than absolute times, so the
 * same code works for a minute-by-minute drill and an hourly production tick. `graceFactor` 3
 * leaves room for one skipped tick (a reboot mid-hour, a laptop on battery for a while) before
 * saying the schedule is not keeping up, because a single missed tick is not a fault.
 */
export function judgeFoldSchedule(
  info: TaskInfo | null,
  opts: {
    now: Date;
    everyMinutes: number;
    taskName: string;
    unavailable?: string;
    graceFactor?: number;
    /**
     * What the Docker probe said about the container this fold drains, or `undefined` when the
     * caller did not ask. Only one combination changes the answer: exit 2 while the stack is
     * provably down. See the comment on that branch.
     *
     * Type-only import: `memory-stack.ts` owns the vocabulary, so the two checks cannot drift
     * apart into "stopped" in one file and "not running" in the other.
     */
    stack?: StackState | null;
  },
): FoldScheduleVerdict {
  if (info === null) {
    return {
      status: "SKIP",
      value: "n/a",
      detail: opts.unavailable ?? `could not query scheduled task ${opts.taskName}`,
    };
  }
  if (!info.found) {
    return {
      status: "FAIL",
      value: "absent",
      detail:
        `scheduled task ${opts.taskName} is not registered. Nothing is folding the access log, ` +
        `so coverage can only fall as the corpus grows. Re-register it with ` +
        `scripts/schedule-fold.ps1`,
    };
  }

  const grace = (opts.graceFactor ?? 3) * opts.everyMinutes;

  if (info.lastRunAt === null) {
    return {
      status: "WARN",
      value: "never run",
      detail:
        `task ${opts.taskName} has never run (state ${info.state ?? "unknown"}). ` +
        `Registered but not firing — check the trigger, and whether the machine was up at the scheduled minute`,
    };
  }

  const lastMs = Date.parse(info.lastRunAt);
  const since = ageText(lastMs, opts.now);

  // A non-zero result is the fail worth failing on: it means the tick happened and the fold
  // did not. Ordered before the staleness test because "it ran and failed" is more specific
  // than "it has not run recently", and both can be true.
  if (info.lastResult !== null && info.lastResult !== 0) {
    // One cause, one FAIL. `exit 2` means "usage or a missing prerequisite" and the commonest
    // prerequisite by far is the container: measured on production every tick between 2026-12-03
    // 16:46 and 21:06 (four of them) exited 2 with the containers stopped, because Docker
    // Desktop's logon autostart is off and nothing had started them yet. Reporting that as two
    // FAILs — this line plus `memoryStack` — points a reader at two fixes for one cause, and the
    // repository already paid for that once (see `pendingAccessLog`'s note about overlapping
    // WARNs). So when the stack is provably down AND the code is the one that means "prerequisite
    // missing", this line defers: WARN here, FAIL on `memoryStack`, whose message names the fix.
    //
    // Deliberately narrow. The downgrade needs all three of: this is exit 2, the probe ran and
    // said the stack is not running, and the probe is not `null` (a probe that could not ask is a
    // blind spot, and a blind spot must never soften a finding).
    if (info.lastResult === 2 && opts.stack !== undefined && opts.stack !== null && opts.stack !== "running") {
      return {
        status: "WARN",
        value: `exit 2`,
        detail:
          `task ${opts.taskName} last ran ${since} ago and exited 2 — the container it drains is ` +
          `not running (${opts.stack}), so there was nothing to fold. The fold did not fail; the ` +
          `service was off. memoryStack carries the fix`,
      };
    }
    return {
      status: "FAIL",
      value: `exit ${info.lastResult}`,
      detail:
        `task ${opts.taskName} last ran ${since} ago and ${describeResult(info.lastResult)}` +
        (info.state ? ` (state ${info.state})` : ""),
    };
  }

  if (isStale(lastMs, opts.now, grace)) {
    return {
      status: "WARN",
      value: `ran ${since} ago`,
      detail:
        `task ${opts.taskName} last ran ${since} ago on a ${opts.everyMinutes}-minute schedule, ` +
        `so at least ${Math.max(1, Math.floor((opts.now.getTime() - lastMs) / 60_000 / opts.everyMinutes) - 1)} ` +
        `tick(s) were missed. Machine asleep or off, the task disabled, or the trigger lost`,
    };
  }

  if (info.nextRunAt !== null && opts.now.getTime() - Date.parse(info.nextRunAt) > grace * 60_000) {
    return {
      status: "WARN",
      value: "overdue",
      detail: `task ${opts.taskName} reports a next run ${ageText(Date.parse(info.nextRunAt), opts.now)} in the past`,
    };
  }

  return {
    status: "OK",
    value: `ran ${since} ago`,
    detail:
      `task ${opts.taskName} exited 0 on its last run, ${since} ago` +
      (info.nextRunAt ? `; next ${info.nextRunAt}` : ""),
  };
}

/** True when the last run is older than the grace window, in milliseconds. */
function isStale(lastRunMs: number, now: Date, graceMinutes: number): boolean {
  return now.getTime() - lastRunMs > graceMinutes * 60_000;
}
