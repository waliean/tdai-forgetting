/**
 * Tests for `scripts/recreate-memory-core.ps1`.
 *
 * This script is the single copy of the `docker run` flags that create the production
 * memory-core container — and it was missing `--restart`, which is the flag whose absence
 * caused the 42-hour outage of 2026-11-23..25. A one-off `docker update --restart
 * unless-stopped` fixes the live container but not the next recreation, so the policy has to
 * be pinned in the file and proved here.
 *
 * `-WhatIf` is mandatory throughout: this test must never recreate the production container.
 * Recreating it drops the WAL-backed database out from under a running gateway, and the script
 * itself removes and recreates the container when not in `-WhatIf`. Registration and
 * recreation are both production changes; `-WhatIf` is what makes this file safe to run.
 *
 * The script is spawned through Windows PowerShell rather than reasoned about, for the reason
 * `schedule-fold.test.ts` records in full: PowerShell 5.1 — the only PowerShell on this host —
 * decodes a BOM-less script as ANSI, so a non-ASCII character in a comment becomes mojibake and
 * the parse fails with an error pointing at a line that looks fine. The assertions below are
 * therefore on the spawned stdout, not on the file text.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../scripts/recreate-memory-core.ps1", import.meta.url));
const REPO = fileURLToPath(new URL("..", import.meta.url));

/** The PowerShell to run, or null when the test cannot run here. Windows-only, as above. */
function powershell(): string | null {
  if (process.platform !== "win32") return null;
  for (const candidate of ["pwsh", "powershell"]) {
    const probe = spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const PS = powershell();
const SKIP = PS === null ? "needs Windows PowerShell (Windows container-recreation script)" : false;

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(PS as string, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 100_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

test("the script parses and prints an action that pins the restart policy", { skip: SKIP, timeout: 120_000 }, () => {
  assert.ok(existsSync(SCRIPT));
  const r = run(["-RepoRoot", REPO, "-WhatIf"]);
  assert.equal(r.status, 0, `expected the script to parse and stop at -WhatIf\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  assert.doesNotMatch(
    r.stderr,
    /missing the terminator|\u7f3a\u5c11\u7ec8\u6b62\u7b26/,
    "the file must stay printable by PowerShell 5.1",
  );

  // The finding this test exists for: without this flag the container comes back as
  // `restart=no`, so a reboot leaves memory-core down and every fold tick exits 2 in silence.
  assert.match(r.stdout, /--restart unless-stopped/, "the action must pin the restart policy");

  // The flags that were deliberately kept must stay kept — this script is their only copy.
  assert.match(r.stdout, /--network-alias memory-core/);
  assert.match(r.stdout, /-v E:\/dsh-data\/tdai-data\/core:\/data\/tdai-memory/);
  assert.match(r.stdout, /-v .*:\/repo:ro/);

  // `-WhatIf` must stop before running docker. The message is the contract.
  assert.match(r.stdout, /WhatIf: not running/);
});

test("the outage shape can be reproduced on purpose, not only by hand-editing the file", { skip: SKIP, timeout: 120_000 }, () => {
  // Studying the outage means recreating the condition that caused it. Making that an argument
  // rather than a source edit means the reproduction is reviewable and cannot be left behind.
  const r = run(["-RepoRoot", REPO, "-RestartPolicy", "no", "-WhatIf"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--restart no/);
  assert.doesNotMatch(r.stdout, /--restart unless-stopped/);
});

test("a nonexistent repo root is refused rather than pinning a broken mount", { skip: SKIP, timeout: 120_000 }, () => {
  // The repo root becomes the `:/repo:ro` mount, which is what lets the wrapper run a fold
  // inside the container. A typo here produces a container that starts healthy and then fails
  // every fold at 03:00 with "cannot find module".
  const r = run(["-RepoRoot", `${REPO}does-not-exist`, "-WhatIf"]);
  assert.notEqual(r.status, 0, "a missing repo root must not exit 0");
  assert.match(r.stdout + r.stderr, /does-not-exist|Cannot find|not found/);
});

test("the file keeps the UTF-8 BOM its non-ASCII comments require", { skip: SKIP, timeout: 120_000 }, () => {
  // Measured 2026-11-26: this file was saved BOM-less, and PowerShell 5.1 — the only PowerShell
  // on this host — decodes a BOM-less script as ANSI (GBK here), so an em dash came back as
  // `鈥?` and a Chinese path in a comment became mojibake. The sibling `schedule-fold.ps1` carries
  // a BOM for exactly this reason and its test asserts the parse; this one asserted nothing,
  // which is how the file drifted. Assert the bytes, because the parse can succeed while the
  // comments silently rot — `# docs/experiments/…` pointing at a filename nobody can read is the
  // failure mode, and it does not throw.
  assert.ok(existsSync(SCRIPT));
  const raw = readFileSync(SCRIPT);
  const hasBom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  const hasNonAscii = [...raw.toString("utf8")].some((c) => c.charCodeAt(0) > 127);
  if (hasNonAscii) {
    assert.ok(hasBom, "a script with non-ASCII characters must be UTF-8 with BOM for PowerShell 5.1");
  }

  // And the round trip has to be real, not just a byte prefix: read it back through PowerShell
  // and require the em dash to survive as itself.
  const probe = spawnSync(
    PS as string,
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `(Get-Content -LiteralPath '${SCRIPT.replace(/'/g, "''")}' -Raw) -match '\\u2014'`,
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout.trim(), /True/, "an em dash in a comment must not decode as mojibake");
});
