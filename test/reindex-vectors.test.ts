/**
 * Tests for scripts/reindex-vectors.ts.
 *
 * The tool is spawned, not imported: it is a command, and its contract is the exit code
 * plus what it printed. Every case here is decided before the tool ever touches a
 * vector, because those are the paths an operator hits on the way in — a typo in a flag,
 * a database that is not what they think, a dimension they copied from somewhere else.
 *
 * The paths that DO embed cannot be tested without an application tree and a live
 * embedding provider, so they are covered by the drill in
 * docs/experiments/重嵌入工具-2026-11-07.md instead. Pretending otherwise here would be
 * a test that only proves the mock works.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const TOOL = fileURLToPath(new URL("../scripts/reindex-vectors.ts", import.meta.url));

function run(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf8" });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** A database with L1 rows, an embedding_meta row, and a vector table — enough to be read. */
function seededDb(meta: { provider: string; model: string; dimensions: number } | null): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tdai-reindex-"));
  const path = join(dir, "vectors.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, content TEXT, updated_time TEXT)");
    db.exec("CREATE TABLE l0_conversations (record_id TEXT PRIMARY KEY, message_text TEXT, recorded_at TEXT)");
    db.exec("CREATE TABLE embedding_meta (key TEXT PRIMARY KEY, value TEXT)");
    db.exec("CREATE TABLE l1_vec_rowids (rowid INTEGER PRIMARY KEY, id TEXT)");
    db.exec("INSERT INTO l1_records VALUES ('a', 'first', '2026-01-01'), ('b', 'second', '2026-01-02')");
    db.exec("INSERT INTO l0_conversations VALUES ('c', 'hello', '2026-01-03')");
    db.exec("INSERT INTO l1_vec_rowids VALUES (1, 'a')");
    if (meta) {
      db.prepare("INSERT INTO embedding_meta VALUES ('embedding_provider_info', ?)").run(JSON.stringify(meta));
    }
  } finally {
    db.close();
  }
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const BASE = ["--base-url", "http://127.0.0.1:9/v1", "--model", "test-model", "--dimensions", "1024"];

test("missing required flags are a usage error, not a guess", () => {
  const r = run([]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--db, --base-url, --model and --dimensions are required/);
});

test("an unknown option is rejected instead of ignored", () => {
  // This tool deletes vector tables. A flag it does not understand must stop it, because
  // the operator clearly meant something by typing it.
  const db = seededDb(null);
  try {
    const r = run(["--db", db.path, ...BASE, "--recreate-nope"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unknown option --recreate-nope/);
  } finally {
    db.cleanup();
  }
});

test("a non-numeric dimension is rejected before any file is opened", () => {
  const r = run(["--db", "/does/not/exist", "--base-url", "http://x/v1", "--model", "m", "--dimensions", "abc"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--dimensions must be a positive integer/);
});

test("a missing database is reported, not created", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-reindex-missing-"));
  const path = join(dir, "nope.db");
  try {
    const r = run(["--db", path, ...BASE, "--dry-run"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no such database/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a database with no memory rows is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-reindex-empty-"));
  const path = join(dir, "vectors.db");
  try {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, content TEXT)");
    db.close();
    const r = run(["--db", path, ...BASE, "--dry-run"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no L1 or L0 rows/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--dry-run reports the drift and writes nothing", () => {
  const db = seededDb({ provider: "openai", model: "bge-m3", dimensions: 1024 });
  try {
    const r = run(["--db", db.path, ...BASE, "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /saved meta\s+openai\/bge-m3\/1024d/);
    assert.match(r.stdout, /target\s+test-model\/1024d/);
    assert.match(r.stdout, /recreate\s+advisable/);
    assert.match(r.stdout, /dry run: nothing written/);

    // Still what it was: no metadata rewritten, no rows touched.
    const check = new DatabaseSync(db.path, { readOnly: true });
    try {
      const meta = (check.prepare("SELECT value FROM embedding_meta").get() as { value: string }).value;
      assert.match(meta, /bge-m3/, "the dry run must not rewrite embedding_meta");
      assert.equal((check.prepare("SELECT COUNT(*) c FROM l1_vec_rowids").get() as { c: number }).c, 1);
    } finally {
      check.close();
    }
  } finally {
    db.cleanup();
  }
});

test("a changed dimension without --recreate is refused, with the reason", () => {
  // Not a style preference: vec0 fixes the width when the table is created, so the run
  // would emit one failed insert per row and leave the store unchanged.
  const db = seededDb({ provider: "openai", model: "bge-m3", dimensions: 768 });
  try {
    const r = run(["--db", db.path, ...BASE]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /dimensions changed \(768d -> 1024d\)/);
    assert.match(r.stderr, /--recreate/);
  } finally {
    db.cleanup();
  }
});

test("--dry-run works without an application tree but says so", () => {
  // A dry run over a copy is useful before the image exists; the tree is only needed to
  // actually embed. Saying "nothing written" while silently ignoring the tree would be
  // fine — the warning is there so the operator knows the real run needs more.
  const db = seededDb({ provider: "openai", model: "bge-m3", dimensions: 1024 });
  try {
    const r = run(["--db", db.path, "--app-root", "/nonexistent-app", ...BASE, "--dry-run"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /NO APPLICATION TREE HERE/);
    assert.match(r.stdout, /dry run: nothing written/);
  } finally {
    db.cleanup();
  }
});

test("a real run without an application tree fails before embedding", () => {
  const db = seededDb({ provider: "openai", model: "bge-m3", dimensions: 1024 });
  try {
    const r = run(["--db", db.path, "--app-root", "/nonexistent-app", ...BASE]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no application tree/);
  } finally {
    db.cleanup();
  }
});
