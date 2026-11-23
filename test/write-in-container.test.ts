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

import { translateDb } from "../scripts/write-in-container.ts";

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
