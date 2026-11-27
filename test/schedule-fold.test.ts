/**
 * Tests for `scripts/schedule-fold.ps1`.
 *
 * The script is spawned through Windows PowerShell rather than reasoned about, because two of
 * the defects found on 2026-11-23 were invisible to reading:
 *
 *   1. The file had to be saved as UTF-8 *with a BOM*. Windows PowerShell 5.1 — the only
 *      PowerShell on this host, and the one a `powershell -File` invocation gets — decodes a
 *      BOM-less script as ANSI, so a section sign or a Chinese path inside a comment becomes
 *      mojibake and the parse fails with "the string is missing the terminator" pointing at a
 *      line that looks fine. The committed version happened to be ASCII-only, which armed the
 *      trap the moment a comment gained one non-ASCII character.
 *   2. The trigger must not be anchored in the past, or registering runs the task immediately
 *      (measured: a task registered at 20:55 whose trigger said 00:05 fired within five
 *      seconds). `-WhatIf` prints the action but not the trigger, so this file cannot prove the
 *      timing; the drill recorded in `.agents/run/ledger-6.md` covers it, and this file proves
 *      the part that is visible without registering anything.
 *
 * `-WhatIf` is mandatory throughout: this test must never register a scheduled task.
 * Registration is a production change, and the whole point of `-WhatIf` is that it stops first.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/schedule-fold.ps1", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));

/**
 * The PowerShell to run, or null when the test cannot run here.
 *
 * Windows only, for two independent reasons: the script registers a Windows Scheduled Task (on
 * Linux it has no job to do), and its defaults plus its `scripts\write-in-container.ts` join
 * are Windows paths, so a Linux `pwsh` would be testing a translation layer rather than the
 * script. Prefers `pwsh` (the shebang's interpreter) and falls back to `powershell`, because
 * the encoding trap is specific to the older parser — testing only on `pwsh` 7 would miss
 * exactly the failure that was found.
 */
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

test("the script parses and prints the documented task action", { skip: SKIP, timeout: 120_000 }, () => {
  assert.ok(existsSync(SCRIPT));
  const r = spawnSync(
    PS as string,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-RepoRoot", REPO, "-WhatIf"],
    { encoding: "utf8", timeout: 100_000 },
  );
  // A parse error exits 1 with the message on stderr and no stdout at all, which is what a
  // missing BOM looks like. Assert both together: either alone can pass for the wrong reason.
  assert.equal(r.status, 0, `expected the script to parse and stop at -WhatIf\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.doesNotMatch(
    r.stderr,
    /missing the terminator|\u7f3a\u5c11\u7ec8\u6b62\u7b26/,
    "the file must be UTF-8 with BOM for PowerShell 5.1",
  );

  // The action has to be the wrapper, not a bare `docker exec`: that is what makes the path
  // translation and the mount checks the same code a manual run uses.
  assert.match(r.stdout, /action\s+.*write-in-container\.ts/);
  assert.match(r.stdout, /--cmd fold/);
  assert.match(r.stdout, /--db\s+"E:\/dsh-data\/tdai-data\/core\/vectors\.db"/);
  assert.match(r.stdout, /--log\s+"E:\/dsh-data\/tdai-data\/core\/recall-access\.jsonl"/);

  // `-WhatIf` must stop before registering. The message is the contract.
  assert.match(r.stdout, /WhatIf: not registering/);
});

test("-WhatIf with -Remove says it would unregister instead of removing", { skip: SKIP, timeout: 120_000 }, () => {
  const r = spawnSync(
    PS as string,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-RepoRoot", REPO, "-Remove", "-WhatIf"],
    { encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /WhatIf: would unregister/);
});

test("-Container is appended to the action, so a drill can point at a copy", { skip: SKIP, timeout: 120_000 }, () => {
  // The drill that proved the scheduled path end to end needs this: task -> wrapper -> fold, all
  // aimed at a container mounting a copy, so "does the schedule work" is answerable without
  // folding production to find out.
  const r = spawnSync(
    PS as string,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-RepoRoot",
      REPO,
      "-Container",
      "tdai-fold-e2e",
      "-WhatIf",
    ],
    { encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--container "tdai-fold-e2e"/);
});

test(
  "a nonexistent repo root is refused by name rather than registering a broken action",
  { skip: SKIP, timeout: 120_000 },
  () => {
    // Worth a test because the failure mode is a task that registers fine and fails at 03:00
    // with "cannot find module": the wrapper path is built from this argument.
    const r = spawnSync(
      PS as string,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-RepoRoot", `${REPO}does-not-exist`, "-WhatIf"],
      { encoding: "utf8", timeout: 100_000 },
    );
    assert.notEqual(r.status, 0, "a missing repo root must not exit 0");
    assert.match(r.stdout + r.stderr, /does-not-exist|Cannot find|not found/);
  },
);

test("-Hidden registers wscript.exe and the launcher, and nothing else changes", { skip: SKIP, timeout: 120_000 }, () => {
  // The drift this closes: the registration script always wrote `node`, while the real task on
  // this host ran a hand-written vbs that nothing in the repository tracked or referenced. Two
  // sources of truth — and re-running the script would have silently reverted the fix that hid
  // the console window. `-Hidden` is now the single switch that distinguishes the two actions.
  const r = spawnSync(
    PS as string,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-RepoRoot", REPO, "-Hidden", "-WhatIf"],
    { encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /action\s+wscript\.exe/, "the action must be wscript.exe, not node");
  assert.match(r.stdout, /run-hidden\.vbs/);
  // The fold command itself is unchanged — same wrapper, same paths. Only the launcher differs.
  assert.match(r.stdout, /write-in-container\.ts/);
  assert.match(r.stdout, /--cmd fold/);
  assert.match(r.stdout, /--db\s+"E:\/dsh-data\/tdai-data\/core\/vectors\.db"/);
  assert.match(r.stdout, /--log\s+"E:\/dsh-data\/tdai-data\/core\/recall-access\.jsonl"/);
});

test("without -Hidden the action stays the bare node command, so the old form still exists", { skip: SKIP, timeout: 120_000 }, () => {
  // Both forms have to be registerable. Making `-Hidden` mandatory would strand any host that
  // has not been given the launcher, and the drill in the runbook reaches for the direct form.
  const r = spawnSync(
    PS as string,
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-RepoRoot", REPO, "-WhatIf"],
    { encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /action\s+.*node\.exe/);
  assert.doesNotMatch(r.stdout, /wscript/, "the default must not silently switch launchers");
});

test("-Hidden carries the drill arguments too, so the scheduled path can be proved on a copy", { skip: SKIP, timeout: 120_000 }, () => {
  // The drill is what proved this end to end: task -> wscript -> run-hidden.vbs -> node ->
  // wrapper -> fold, aimed at a container mounting a copy, so "does the scheduled path work" is
  // answerable without folding production to find out.
  const r = spawnSync(
    PS as string,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SCRIPT,
      "-RepoRoot",
      REPO,
      "-Hidden",
      "-Container",
      "tdai-fold-e2e",
      "-DbPath",
      "E:/scratch/e2e/vectors.db",
      "-LogPath",
      "E:/scratch/e2e/recall-access.jsonl",
      "-WhatIf",
    ],
    { encoding: "utf8", timeout: 100_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /action\s+wscript\.exe/);
  assert.match(r.stdout, /--container "tdai-fold-e2e"/);
  assert.match(r.stdout, /E:\/scratch\/e2e\/vectors\.db/);
});

test("the usage block names an interpreter that exists on this host", { skip: SKIP, timeout: 120_000 }, () => {
  // The header told the operator to run `pwsh -File`, and `pwsh` is not installed on this host:
  // the documented first command failed with "command not found". A usage block that no reader
  // can paste is worse than none. Whichever interpreter a `#!` line names, the block has to
  // mention the one Windows actually ships.
  const text = readFileSync(SCRIPT, "utf8");
  const block = /<#([\s\S]*?)#>/.exec(text)?.[1] ?? "";
  assert.ok(block.length > 0, "the script must keep its help block");
  // Match the interpreter at the start of a runnable line rather than immediately before
  // `-File`: the verified form is `powershell -NoProfile -ExecutionPolicy Bypass -File ...`, and
  // an earlier version of this assertion demanded the adjacent spelling and failed on it.
  const documented = [...block.matchAll(/^\s*(pwsh|powershell)\b/gm)].map((m) => m[1]);
  assert.ok(documented.length > 0, "the block must show how to run the script");
  assert.ok(
    documented.includes("powershell"),
    "the block must show the Windows PowerShell form, since pwsh is not installed on this host",
  );

  // And the claim has to be true: if `pwsh` is genuinely absent here, every `pwsh -File` line
  // in the block would be a command the reader cannot run. Rather than fail on that (a host
  // with pwsh 7 is fine), require the block to say which interpreter was exercised.
  const probe = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
  if (probe.status !== 0) {
    assert.match(block, /pwsh.{0,80}not installed|not installed.{0,80}pwsh/is, "state plainly that pwsh is not installed here");
  }
});
