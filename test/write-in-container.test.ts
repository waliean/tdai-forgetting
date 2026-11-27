/**
 * Tests for scripts/write-in-container.ts.
 *
 * The tool's job is to make `docker exec` the only writer, and the failure worth testing is
 * not "docker is down" — it is the quiet one: translating a host path to the container by
 * file *name* sends a command aimed at a copy to the container's own database. Measured on
 * 2026-11-23: a deliberately diverged copy (926 active + 1 archived) reported the
 * production numbers (927 active), because `basename` was the whole translation.
 *
 * `translateDb` is therefore exported and pure, so the refusal can be asserted without a
 * container. The argument-parsing cases are spawned: an unknown option has to fail before
 * any `docker` call runs, and only the exit code and stderr prove that.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { exitCodeFor, forwardsFlag, missingFileTolerated, translateDb } from "../scripts/write-in-container.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/write-in-container.ts", import.meta.url));

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A throwaway directory on the same platform, to use as a mount source. */
function mountDir(): { path: string; cleanup: () => void } {
  const path = mkdtempSync(join(tmpdir(), "wic-mount-"));
  return { path, cleanup: () => rmSync(path, { recursive: true, force: true }) };
}

test("a database inside the mounted directory translates to the container path", () => {
  const mount = mountDir();
  try {
    const hostDb = join(mount.path, "vectors.db");
    const result = translateDb(hostDb, mount.path);
    assert.deepEqual(result, { ok: true, path: "/data/tdai-memory/vectors.db", source: mount.path });
  } finally {
    mount.cleanup();
  }
});

test("a database outside the mounted directory is refused instead of redirected", () => {
  const mount = mountDir();
  const elsewhere = mountDir();
  try {
    const hostDb = join(elsewhere.path, "vectors.db");
    const result = translateDb(hostDb, mount.path);
    assert.equal(result.ok, false, "a copy must not be silently mapped onto the container's database");
    if (result.ok) return;
    // The message has to name both directories: the operator needs to see which file they
    // asked for and which one the container can actually reach.
    assert.match(result.message, /given:/);
    assert.match(result.message, /container sees only:/);
    assert.match(result.message, new RegExp(elsewhere.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    mount.cleanup();
    elsewhere.cleanup();
  }
});

test("a nested database keeps its sub-path instead of collapsing onto the mount root", () => {
  // The mount is the directory, so a file one level down must land one level down. Dropping
  // the sub-path is exactly how `core/vectors.db` became the container's own `vectors.db`.
  const mount = mountDir();
  try {
    const nested = join(mount.path, "core");
    mkdirSync(nested);
    const result = translateDb(join(nested, "vectors.db"), mount.path);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.path, "/data/tdai-memory/core/vectors.db");
  } finally {
    mount.cleanup();
  }
});

test("a container with no mount at the database directory says so rather than guessing", () => {
  const result = translateDb(join(tmpdir(), "vectors.db"), null);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /no mount at \/data\/tdai-memory/);
});

test("a database that does not exist is reported by name, before any path translation", () => {
  const r = run(["--cmd", "integrity", "--db", join(tmpdir(), "definitely-absent", "vectors.db")]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /database not found/);
});

test("a file that is not named vectors.db is refused", () => {
  const dir = mountDir();
  try {
    const other = join(dir.path, "other.db");
    writeFileSync(other, "");
    const r = run(["--cmd", "integrity", "--db", other]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /must point at a file named vectors\.db/);
  } finally {
    dir.cleanup();
  }
});

test("--notes keeps a value containing spaces instead of reading it as an option", () => {
  // Parse happens before the database check, so a missing --db is the signal that parsing
  // got past `--notes`. With the old pass-through list the space split the value and the
  // error was "unknown option fix", which told the operator nothing true.
  const dir = mountDir();
  try {
    const r = run([
      "--cmd",
      "apply",
      "--db",
      join(dir.path, "vectors.db"),
      "--plan",
      join(dir.path, "plan.json"),
      "--notes",
      "fix the stale pin",
    ]);
    assert.match(r.stderr, /database not found/, r.stderr);
    assert.doesNotMatch(r.stderr, /unknown option/);
  } finally {
    dir.cleanup();
  }
});

test("--out is a usage error: it names a path inside the container nobody can read back", () => {
  const r = run(["--cmd", "apply", "--db", join(tmpdir(), "vectors.db"), "--plan", "p.json", "--out", "x.json"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /unknown option --out/);
});

test("--allow-mass-eviction and --max-evictions are accepted instead of being unknown options", () => {
  // The runbook recommends this wrapper for `apply`, and the mass-eviction refusal's own
  // message says "Re-run with --allow-mass-eviction". Until 2026-11-23 the wrapper answered
  // "unknown option --allow-mass-eviction", so the documented escape hatch from the 30% guard
  // was unreachable through the recommended tool. Parse runs before any docker call, so
  // reaching "database not found" is the evidence that both flags were accepted.
  const dir = mountDir();
  try {
    const r = run([
      "--cmd",
      "apply",
      "--db",
      join(dir.path, "vectors.db"),
      "--plan",
      join(dir.path, "plan.json"),
      "--allow-mass-eviction",
      "--max-evictions",
      "50",
    ]);
    assert.doesNotMatch(r.stderr, /unknown option/, r.stderr);
    assert.match(r.stderr, /database not found/, r.stderr);
  } finally {
    dir.cleanup();
  }
});

test("apply without --plan is accepted: the plan is built first, in the container", () => {
  // The runbook's dry-run is exactly this shape (no plan file). The wrapper used to refuse it
  // with "--cmd apply requires --plan", which also made --max-evictions unreachable: the cap
  // only acts on a plan the planner builds, and the CLI now rejects the cap together with
  // --plan. A flag the wrapper accepts but can never pass usefully is worse than no flag.
  const r = run(["--cmd", "apply", "--db", join(tmpdir(), "definitely-absent", "vectors.db"), "--dry-run"]);
  assert.doesNotMatch(r.stderr, /requires --plan/, r.stderr);
  assert.match(r.stderr, /database not found/, r.stderr);
});

test("--max-evictions travels with an apply that has no --plan", () => {
  const r = run([
    "--cmd",
    "apply",
    "--db",
    join(tmpdir(), "definitely-absent", "vectors.db"),
    "--max-evictions",
    "50",
  ]);
  assert.doesNotMatch(r.stderr, /unknown option/, r.stderr);
  assert.doesNotMatch(r.stderr, /requires --plan/, r.stderr);
  assert.match(r.stderr, /database not found/, r.stderr);
});

test("a missing access log is tolerated on fold and nothing else", () => {
  // The log is absent for most of a scheduled deployment's life: the fold renames it aside and
  // nothing recreates it until the next search. `foldAccessLog` treats that as a no-op and exits
  // 0, and the wrapper has to agree — it used to exit 2 with "--log file not found", which the
  // hourly task would have logged as a failure. Measured on production right after the first
  // real fold, 2026-11-23 21:53.
  assert.equal(missingFileTolerated("--log", "fold", true), true);

  // Everything else still has to exist. `apply --plan` with no plan has nothing to apply, and a
  // log the container cannot see cannot be folded at all — folding a different path than the
  // one named is the file-name bug `translateDb` exists to prevent.
  assert.equal(missingFileTolerated("--plan", "apply", true), false);
  assert.equal(missingFileTolerated("--log", "fold", false), false, "an untranslatable log is still a refusal");
  assert.equal(missingFileTolerated("--log", "apply", true), false);
});

// ── --dry-run is forwarded only where it means something ──
//
// The 2026-11-27 incident: `--dry-run` was forwarded to every command on the blanket claim that
// all four understood it. `fold` accepted it and ignored it, so a rehearsal through this wrapper
// folded production and returned 0. The fix has two halves that must both hold:
//   - where the command implements it, the flag must actually reach the command line;
//   - where it does not, the wrapper must refuse (exit 2) rather than pass a flag that will be
//     swallowed. Silence is what made the original defect invisible.

test("--dry-run is forwarded for exactly the commands that implement it", () => {
  // The rule, tested directly rather than through the assembled command line. Reaching the
  // command line requires `docker inspect` to succeed, so an end-to-end assertion would either
  // need Docker or would have to point at the live database — the second is exactly the fold
  // this change exists to prevent. The forwarding rule is pure; the wiring is one call away and
  // the 2026-11-26 drill exercised it against a real container.
  //
  // The point of the map is that "understood" is per command, not global. `fold` used to be on
  // the wrong side of it: the flag was forwarded, `fold` accepted it, and then folded.
  assert.equal(forwardsFlag("--dry-run", "fold"), true);
  assert.equal(forwardsFlag("--dry-run", "apply"), true);
  assert.equal(forwardsFlag("--dry-run", "rollback"), true, "rollback-forgetting.mjs has its own --dry-run");
  assert.equal(forwardsFlag("--dry-run", "integrity"), false, "db-probe.mjs never sees argv flags");
});

test("--allow-mass-eviction is apply-only", () => {
  // Its meaning is "lift THIS command's 30% guard". On any other command it would be a no-op, and
  // a no-op that looks like it took effect is the defect class above.
  assert.equal(forwardsFlag("--allow-mass-eviction", "apply"), true);
  assert.equal(forwardsFlag("--allow-mass-eviction", "fold"), false);
  assert.equal(forwardsFlag("--allow-mass-eviction", "integrity"), false);
  assert.equal(forwardsFlag("--allow-mass-eviction", "rollback"), false);
});

test("a withheld flag exits 2 and explains itself, rather than being swallowed", () => {
  // The loud half. Before this change the wrapper forwarded `--dry-run` to every command and the
  // flag vanished into a `fold`. An exit code and a reason are what make the next case visible.
  const mount = mountDir();
  try {
    const r = run(["--cmd", "integrity", "--db", join(mount.path, "vectors.db"), "--dry-run"]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--dry-run is not forwarded for --cmd integrity/);
    assert.match(r.stderr, /look like it took effect/, "say WHY, not just that it is refused");
  } finally {
    mount.cleanup();
  }
});

test("a fold --dry-run parses through the wrapper without being refused", () => {
  // The other direction: the flag must not be refused for the command that now implements it.
  // Reaching "database not found" proves parsing accepted the flag and the fold was never run.
  const mount = mountDir();
  try {
    const r = run([
      "--cmd",
      "fold",
      "--db",
      join(mount.path, "vectors.db"),
      "--log",
      join(mount.path, "a.jsonl"),
      "--dry-run",
    ]);
    assert.doesNotMatch(r.stderr, /not forwarded/, r.stderr);
    assert.match(r.stderr, /database not found/, "started, then stopped at the missing database");
  } finally {
    mount.cleanup();
  }
});

test("a negative status is a plain failure, not a truncated 255", () => {
  // A negative status means spawn itself failed (docker missing, killed). Assigning it to
  // process.exitCode truncates to 255 on POSIX and to an unrelated code on Windows, so the
  // caller would see an error that has nothing to do with what happened.
  assert.equal(exitCodeFor(0), 0);
  assert.equal(exitCodeFor(3), 3, "3 = counters committed, log not archived; must survive");
  assert.equal(exitCodeFor(5), 5, "5 = another fold holds the lock; must survive");
  assert.equal(exitCodeFor(1), 1);
  assert.equal(exitCodeFor(-1), 1);
  assert.equal(exitCodeFor(-2), 1);
});

test(
  "the wrapped command's exit code is forwarded, not flattened to 1",
  // A fake `docker` on PATH is the only way to reach the forwarding line without a container.
  // POSIX only: Node's spawn resolves `docker` through CreateProcess on Windows, which does not
  // consult PATHEXT, so a `docker.cmd` shim there is never executed — the test would pass by
  // not running. The Windows path is covered by the drill in .agents/run/ledger-6.md instead
  // (real container, exit 3 and exit 5 both observed), which is a weaker claim and is recorded
  // as such.
  { skip: process.platform === "win32" ? "needs a POSIX shell to shim `docker`" : false },
  () => {
    // `fold` has three distinct non-zero codes and the scheduler tells them apart: 3 means the
    // counters were committed but the log was not archived (do NOT fold again), 5 means another
    // fold holds the lock (nothing was read). Returning 1 for both made the runbook's table —
    // and schedule-fold.ps1's comment — describe codes the tool never emitted.
    const shim = mkdtempSync(join(tmpdir(), "wic-shim-"));
    const mount = mountDir();
    try {
      writeFileSync(join(mount.path, "vectors.db"), "");
      writeFileSync(join(mount.path, "recall-access.jsonl"), "");
      // Answer the two probes the wrapper makes (inspect for State.Running and for the mount),
      // then return the code under test from the `docker exec` that runs the wrapped command.
      writeFileSync(
        join(shim, "docker"),
        [
          "#!/bin/sh",
          'case "$1" in',
          '  inspect)',
          '    case "$*" in',
          "      *State.Running*) echo true ;;",
          '      *) printf \'/data/tdai-memory=%s\\n\' "$WIC_MOUNT" ;;',
          "    esac",
          "    exit 0 ;;",
          '  exec) exit "$WIC_CODE" ;;',
          "esac",
          "exit 0",
        ].join("\n") + "\n",
        { mode: 0o755 },
      );
      for (const code of [3, 5]) {
        const r = spawnSync(
          process.execPath,
          [
            SCRIPT,
            "--cmd",
            "fold",
            "--db",
            join(mount.path, "vectors.db"),
            "--log",
            join(mount.path, "recall-access.jsonl"),
          ],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${shim}:${process.env.PATH ?? ""}`,
              WIC_MOUNT: mount.path,
              WIC_CODE: String(code),
            },
          },
        );
        assert.equal(r.status, code, `expected ${code} to come back through the wrapper\n${r.stdout}${r.stderr}`);
      }
    } finally {
      mount.cleanup();
      rmSync(shim, { recursive: true, force: true });
    }
  },
);
