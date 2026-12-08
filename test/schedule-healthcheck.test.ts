/**
 * Tests for `scripts/schedule-healthcheck.ps1` — the registration script for the health check task.
 *
 * The gap this closes was the last one in the 2026-11-25 story: `foldSchedule` could notice a dead
 * fold, but nothing ran the health check on a schedule, so the noticer itself was unnotified. The
 * assertion that matters is therefore not "a task exists" but "the task carries the arguments that
 * make the check actually look": `--fold-task` (without it `foldSchedule` is SKIP, which is not
 * health), `--out` (without it the verdict lives only in `LastTaskResult`, which the next tick
 * overwrites — measured 2026-11-27 00:02, a 42-hour outage's last trace erased by one `exit 0`).
 *
 * `-WhatIf` is mandatory throughout: registering is a production change.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/schedule-healthcheck.ps1", import.meta.url));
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

test("the action carries the two arguments that make the check actually look", { skip: SKIP }, () => {
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, `expected the script to parse and stop at -WhatIf\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /missing the terminator|\u7f3a\u5c11\u7ec8\u6b62\u7b26/, "UTF-8 BOM is required for 5.1");

  // `--fold-task`: without it the fold check reports SKIP, and SKIP is "did not look", not "healthy".
  assert.match(r.stdout, /--fold-task tdai-forgetting-fold/);
  // `--out`: without it the verdict exists only in LastTaskResult, which the next tick overwrites.
  assert.match(r.stdout, /--out "E:\/dsh-data\/tdai-data\/core\/healthcheck\.log"/);
  // `--log`: pendingAccessLog needs it or the age of a backlog is invisible.
  assert.match(r.stdout, /--log "E:\/dsh-data\/tdai-data\/core\/recall-access\.jsonl"/);
});

test("the action names the container, so the check can tell 'stack off' from 'schedule broken'", { skip: SKIP }, () => {
  // 2026-12-03: four consecutive ticks exited 2 and every line said only "exit 2 — usage or a
  // missing prerequisite". The containers had been stopped since the 16:46 reboot, and without
  // `--container` no check could say so. Passing it here is what makes `memoryStack` look at all.
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--container tdai-memory-core/);
  // Printed on its own line too, so a reader of a real registration run sees which container the
  // task will be watching without parsing the action string.
  assert.match(r.stdout, /^container tdai-memory-core$/m);

  // A drill has to be able to point the whole path at a different container, the same way
  // schedule-fold.ps1 does — otherwise the only way to test this is against production.
  const other = run(["-RepoRoot", REPO, "-Container", "tdai-fold-e2e", "-WhatIf"]);
  assert.equal(other.status, 0, other.stderr);
  assert.match(other.stdout, /--container tdai-fold-e2e/);
});

test("it launches through the hidden launcher, not node directly", { skip: SKIP }, () => {
  // Measured 2026-11-25 19:02:10: a task action naming node.exe pops a console window on the
  // interactive desktop every tick. The fold task was fixed for this; the health check has to
  // inherit the same launcher or it reintroduces the window once an hour.
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, r.stderr);

  // Assert on where the action BEGINS, not on whether node.exe appears at all: the launcher takes
  // the command as arguments, so node.exe is legitimately inside the line. An earlier version of
  // this test demanded `doesNotMatch(/action\s+.*node\.exe/)` and failed against a correct script —
  // the assertion was wrong, not the code.
  const actionLine = /^action\s+(.*)$/m.exec(r.stdout)?.[1] ?? "";
  assert.ok(actionLine.length > 0, `no action line in:\n${r.stdout}`);
  assert.match(actionLine, /^wscript\.exe\b/, "the action must start with wscript.exe");
  assert.match(actionLine, /run-hidden\.vbs/, "and go through the launcher that hides the window");
  assert.doesNotMatch(actionLine, /^node\.exe\b/, "node must never be the action itself");
});

test("battery may not silently skip this tick either", { skip: SKIP }, () => {
  // Root cause #2 of the outage. A check that costs ~3 seconds has no battery reason to be skipped,
  // and a skipped tick leaves no trace at all: no LastRunTime, no error, NumberOfMissedRuns 0.
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /battery\s+start=allowed\s+stop=allowed/);

  // And the outage shape stays reproducible on purpose.
  const refuses = run(["-RepoRoot", REPO, "-WhatIf", "-RefuseOnBatteries"]);
  assert.equal(refuses.status, 0, refuses.stderr);
  assert.match(refuses.stdout, /battery\s+start=refused\s+stop=refused/);
});

test("-WhatIf stops before registering, and -Remove -WhatIf stops before removing", { skip: SKIP }, () => {
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.match(r.stdout, /WhatIf: not registering/);

  const remove = run(["-RepoRoot", REPO, "-Remove", "-WhatIf"]);
  assert.equal(remove.status, 0, remove.stderr);
  assert.match(remove.stdout, /WhatIf: would unregister/);
});

test("a nonexistent repo root is refused by name rather than registering a broken action", { skip: SKIP }, () => {
  const r = run(["-RepoRoot", `${REPO}does-not-exist`, "-WhatIf"]);
  assert.notEqual(r.status, 0, "a missing repo root must not exit 0");
  assert.match(r.stdout + r.stderr, /does-not-exist|Cannot find|not found/);
});

test("the file keeps its UTF-8 BOM, which its own Chinese comments require", { skip: SKIP }, () => {
  // Windows PowerShell 5.1 — the only PowerShell on this host — decodes a BOM-less script as ANSI
  // (GBK here). Its comments contain Chinese, so without the BOM they become mojibake while the
  // script still parses and exits 0: a silent corruption, not a crash. Measured 2026-12-03 while
  // editing this very file, and the same trap is recorded in `recreate-memory-core.test.ts`.
  const bytes = readFileSync(SCRIPT);
  assert.deepEqual(
    [...bytes.subarray(0, 3)],
    [0xef, 0xbb, 0xbf],
    "the file must stay UTF-8 with BOM; an editor that rewrites it drops the BOM silently",
  );
});
