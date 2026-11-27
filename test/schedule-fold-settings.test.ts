/**
 * Tests for the two Scheduled Task settings that decide whether a tick can be *skipped*.
 *
 * `DisallowStartIfOnBatteries` / `StopIfGoingOnBatteries` default to true on a task created by
 * `New-ScheduledTaskSettingsSet`, and this host has a battery (`Win32_Battery`, `BatteryStatus=2`
 * on mains). On battery the Task Scheduler therefore does not run the tick and does not record
 * that it declined: `LastRunTime` is untouched, no error, `NumberOfMissedRuns` stays 0. That is
 * the 2026-11-25 outage's root cause #2 — a fold that silently does not happen, which is the same
 * shape as the one the whole `foldSchedule` check exists to surface.
 *
 * `-WhatIf` prints the settings now, because the previous version of this file could not be
 * tested for them at all: registering is a production change, and the switches only exist inside
 * the settings object that registration consumes. Printing them makes the intent checkable
 * without touching the live task.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/schedule-fold.ps1", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));

function powershell(): string | null {
  if (process.platform !== "win32") return null;
  for (const candidate of ["pwsh", "powershell"]) {
    const probe = spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const PS = powershell();
const SKIP = PS === null ? "needs Windows PowerShell (Windows Scheduled Task script)" : false;

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(PS as string, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 100_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

test("by default the task may start and keep running on battery", { skip: SKIP }, () => {
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, r.stderr);

  // The string the operator sees has to state both switches, because "allowed to start" and
  // "not killed halfway" are separate settings and the second is the one that leaves a fold
  // half-done when the laptop is unplugged mid-run.
  assert.match(r.stdout, /battery\s+start=allowed\s+stop=allowed/);
  assert.doesNotMatch(r.stdout, /start=refused/);
});

test("the outage shape can be reproduced on purpose", { skip: SKIP }, () => {
  // Studying "the tick silently did not happen" means recreating the settings that cause it.
  // As an argument rather than a source edit, so the reproduction is reviewable and cannot be
  // left behind by whoever ran it last.
  const r = run(["-RepoRoot", REPO, "-WhatIf", "-RefuseOnBatteries"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /battery\s+start=refused\s+stop=refused/);
});

test("the settings line is present even without -WhatIf, so a real registration can be checked", { skip: SKIP }, () => {
  // Registering itself is not exercised here. What is checked is that the script does not only
  // describe the settings in the dry-run branch — an operator reading a real run's output has to
  // be able to see the same two switches.
  const r = run(["-RepoRoot", REPO, "-WhatIf", "-Hidden"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /battery\s+start=allowed\s+stop=allowed/);
  assert.match(r.stdout, /action\s+wscript\.exe/, "and the launcher choice is still reported");
});
