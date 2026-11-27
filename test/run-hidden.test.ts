/**
 * Tests for `scripts/run-hidden.vbs` — the silent launcher that Task Scheduler calls.
 *
 * Why the real file is executed rather than reasoned about: two behaviours of this launcher were
 * invisible to reading and were found only by running it (both 2026-11-26).
 *
 *   1. `WScript.Echo` cannot be used. Under `wscript.exe` it opens a modal dialog and blocks
 *      until a human clicks it — measured: a one-line Echo made the script hang past an 8-second
 *      timeout and had to be killed. A "hidden" launcher that pops a dialog every hour is worse
 *      than the console window it exists to hide, so the responsiveness test below is the real
 *      regression guard for that.
 *   2. An argument containing a double quote does not survive the Node → wscript.exe boundary:
 *      `say "hi" now` arrives as `say \hi\ now`. The launcher therefore cannot check for quotes;
 *      it refuses the mangled wreckage instead (a lone backslash where a quote used to be), and
 *      the false-positive test below is what keeps that heuristic from rejecting real paths.
 *
 * The launcher also has to preserve the fold's exit-code contract end to end: `schedule-fold.ps1`
 * documents 0/2/3/5 as distinct outcomes, and `src/fold-schedule.ts` translates those codes for
 * the operator. A launcher that flattened them to 1 would silently break both.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const LAUNCHER = fileURLToPath(new URL("../scripts/run-hidden.vbs", import.meta.url));

/** wscript.exe is the whole point of this file: it is what hides the console window. */
const SKIP =
  process.platform === "win32" && existsSync(process.env.SystemRoot + "\\System32\\wscript.exe")
    ? false
    : "needs Windows (wscript.exe launcher for a Scheduled Task)";

/**
 * A tiny child that records the argv it actually received and exits with a chosen code.
 * Written into a temp dir rather than kept in the repo: it is scaffolding for this test only.
 */
function makeEchoChild(dir: string): string {
  const script = join(dir, "echo-child.mjs");
  writeFileSync(
    script,
    [
      'import { writeFileSync } from "node:fs";',
      "const [out, code, ...rest] = process.argv.slice(2);",
      'writeFileSync(out, [...rest].map((a, i) => `arg[${i}]=${a}`).join("\\n") + "\\n", "utf8");',
      "process.exit(Number(code));",
      "",
    ].join("\n"),
    "utf8",
  );
  return script;
}

interface LaunchResult {
  status: number | null;
  childRan: boolean;
  args: string[];
  ms: number;
}

/**
 * Run the committed launcher exactly as Task Scheduler would: `wscript.exe run-hidden.vbs
 * <workdir> <program> <args...>`, with the child asked to exit `childCode`.
 *
 * `childCode` is a separate parameter because attributing an exit code to the launcher requires
 * the child to want a *different* one. An earlier probe of the refusal path asked the child for
 * the same code the launcher uses to refuse, so it "passed" while the child had actually run with
 * a mangled argument. The absence of the child's output file is the independent second proof.
 */
function launch(dir: string, args: string[], childCode = 0): LaunchResult {
  const out = join(dir, `child-out-${Math.random().toString(36).slice(2)}.txt`);
  const program = process.execPath; // node.exe
  const t0 = Date.now();
  const r = spawnSync("wscript.exe", [LAUNCHER, REPO, program, makeEchoChild(dir), out, String(childCode), ...args], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const ms = Date.now() - t0;
  const childRan = existsSync(out);
  const received = childRan ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean) : [];
  if (existsSync(out)) rmSync(out, { force: true });
  return {
    status: r.status,
    childRan,
    args: received.map((l) => l.replace(/^arg\[\d+\]=/, "")),
    ms,
  };
}

test("a real fold path is forwarded byte-identically, and the exit code survives", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    // The two values the task actually passes. Both contain backslashes; the first is the
    // trailing-backslash case that would swallow its own closing quote if not doubled.
    const db = "E:\\dsh-data\\tdai-data\\core\\vectors.db";
    const log = "E:\\dsh-data\\tdai-data\\core\\recall-access.jsonl";

    const r = launch(dir, ["--cmd", "fold", "--db", db, "--log", log]);
    assert.equal(r.childRan, true, "the launcher must start the child");
    assert.deepEqual(r.args, ["--cmd", "fold", "--db", db, "--log", log]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a value with spaces stays one argument, and a trailing backslash is not swallowed", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    const spaced = "C:\\Program Files\\some path";
    const trailing = "E:\\dsh-data\\";
    const r = launch(dir, [spaced, trailing]);
    assert.equal(r.childRan, true);
    assert.deepEqual(r.args, [spaced, trailing]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each fold exit code reaches the caller instead of being flattened to 1", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    // 3 and 5 are the two the runbook tells the operator to handle differently, and they are
    // only distinguishable because nothing in this chain collapses them.
    for (const code of [0, 2, 3, 5, 255]) {
      const r = launch(dir, ["--cmd", "fold"], code);
      assert.equal(r.status, code, `exit ${code} must survive the launcher`);
      assert.equal(r.childRan, true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the launcher returns promptly for a fast child, so a hidden tick cannot hang", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    // This is the WScript.Echo guard. Echo blocks on a modal dialog under wscript.exe (measured),
    // and a blocked launcher would hold the fold's lock and then be killed by ExecutionTimeLimit
    // thirty minutes later. A generous bound is deliberate: the point is "did not block", not
    // "was fast", so a slow CI box must not fail it.
    const r = launch(dir, ["--cmd", "fold"], 0);
    assert.equal(r.status, 0);
    assert.ok(r.ms < 20_000, `the launcher must not block on a dialog; took ${r.ms}ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no real path is mistaken for a mangled quote", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    // The refusal heuristic keys on a lone backslash. These are the shapes Windows legitimately
    // produces, including the UNC prefix that the first version of the heuristic wrongly refused.
    const real = [
      "E:\\tdai-forgetting",
      "E:\\tdai-forgetting\\scripts\\write-in-container.ts",
      "E:\\dsh-data\\tdai-data\\core\\vectors.db",
      "\\\\server\\share\\file.db",
      "--db",
      "tdai-memory-core",
    ];
    for (const value of real) {
      const r = launch(dir, [value]);
      assert.equal(r.childRan, true, `must not refuse the real path ${value}`);
      assert.deepEqual(r.args, [value], `must forward ${value} unchanged`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("too few arguments is refused before anything is started", { skip: SKIP }, () => {
  const dir = mkdtempSync(join(tmpdir(), "run-hidden-"));
  try {
    // No workdir/program: there is nothing to run. Refusing is the only safe outcome — starting
    // an arbitrary command from a half-specified action is worse than doing nothing.
    const r = spawnSync("wscript.exe", [LAUNCHER, REPO], { encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 64, "a malformed invocation must exit 64");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the file is UTF-8 without a BOM, and its non-ASCII stays out of executable code", { skip: SKIP }, () => {
  // Measured 2026-11-26, and this is the opposite rule from the .ps1 files beside it:
  //   - UTF-8 WITH a BOM breaks the launcher completely (6/6 behavioural tests failed, one
  //     hanging for its full 60-second timeout);
  //   - UTF-8 WITHOUT a BOM runs correctly.
  // The cost of the BOM-less form is that the Windows Script Host decodes non-ASCII as ANSI
  // (GBK here), so a comment containing an em dash comes back as mojibake — measured: codepoint
  // 37413 instead of 8212. That is invisible and harmless *only while* the non-ASCII stays in
  // comments. This test pins both halves, because the failure it prevents — a mojibake string
  // literal compared against a real value, in a script that still exits 0 — is exactly the shape
  // this repository keeps paying for.
  const raw = readFileSync(LAUNCHER);
  assert.ok(
    !(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf),
    "a UTF-8 BOM stops this launcher from running at all",
  );

  const lines = raw.toString("utf8").split(/\r?\n/);
  const offenders: string[] = [];
  lines.forEach((line, idx) => {
    if (![...line].some((c) => c.charCodeAt(0) > 127)) return;
    if (!line.trimStart().startsWith("'")) offenders.push(`line ${idx + 1}: ${line.trim().slice(0, 60)}`);
  });
  assert.deepEqual(
    offenders,
    [],
    "non-ASCII that reaches executable code is silently corrupted by the ANSI decoding — keep it in comments",
  );
});
