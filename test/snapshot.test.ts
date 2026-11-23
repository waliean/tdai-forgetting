/**
 * Tests for the "is this a copy?" rule the fold uses to decide whether to warn.
 *
 * The rule matters because the warning is only worth anything while it is rare. It fired on
 * production, on every real fold, from 2026-08 until 2026-11-23, and the cause was a
 * one-character coincidence: the copy test was "the path contains a `data` segment", and the
 * production database inside the container is `/data/tdai-memory/vectors.db`. Measured on the
 * first real production fold at 21:53: the output said "folding a copy only moves counters in
 * the copy" twice, about the live database. A warning that is wrong about production teaches
 * the operator to skip the line that is supposed to stop them folding the wrong file.
 *
 * `cli.ts` cannot be imported — it calls `main(process.argv.slice(2))` at import time — so the
 * predicate lives in `snapshot.ts`, the same split as `fold-lock.ts`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { isContainerProductionDb, isSelfOrWritableSnapshot } from "../src/snapshot.ts";

test("the in-container production path is not a copy, even though it contains a data segment", () => {
  // This is the bug, stated as an assertion. Everything else here is context for it.
  assert.equal(isContainerProductionDb("/data/tdai-memory/vectors.db"), true);
  assert.equal(
    isSelfOrWritableSnapshot("/data/tdai-memory/vectors.db"),
    false,
    "the live database must not be announced as a copy",
  );
});

test("a nested file under the mount point is still production", () => {
  // `translateDb` keeps sub-paths, so a container path can be one level deeper than the mount.
  assert.equal(isSelfOrWritableSnapshot("/data/tdai-memory/core/vectors.db"), false);
});

test("the snapshot naming convention is still a copy", () => {
  for (const p of [
    "/tmp/snapshot-2026-11-07.db",
    "E:\\tdai-forgetting\\.scratch\\snapshot-drill.db",
    "snapshot-warm.db",
    "data/snapshot-20261123.db",
  ]) {
    assert.equal(isSelfOrWritableSnapshot(p), true, `${p} should be recognised as a copy`);
  }
});

test("a path under the repository's own data/ directory is still a copy", () => {
  // .gitignore excludes data/ precisely because it holds copies, so the rule survives there.
  for (const p of [
    "E:\\tdai-forgetting\\data\\snapshot.db",
    "./data/vectors.db",
    "/home/agent/tdai-forgetting/data/x/vectors.db",
  ]) {
    assert.equal(isSelfOrWritableSnapshot(p), true, `${p} should be recognised as a copy`);
  }
});

test("an ordinary database path elsewhere on the host is not a copy", () => {
  // The point of the third clause: production on a bind mount is E:/dsh-data/..., which has no
  // `data` segment of the repository kind and must not be warned about either.
  for (const p of ["E:/dsh-data/tdai-data/core/vectors.db", "/var/lib/tdai/vectors.db", "vectors.db"]) {
    assert.equal(isSelfOrWritableSnapshot(p), false, `${p} should not be reported as a copy`);
  }
});
