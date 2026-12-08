/**
 * Tests for `src/memory-stack.ts` — "is the container that serves and folds memory running?"
 *
 * The gap this closes, measured 2026-12-03: `tdai-forgetting-fold` exited 2 on four consecutive
 * ticks (17:16, 18:16, 19:16, 20:16 local) and the health check could only echo the code back.
 * Exit 2 is shared between a usage error, a missing mount and a stopped container, so the line was
 * true and useless. Finding the actual cause took comparing `Kernel-General` boot events against
 * `LastRunTime` — not something an hourly log can ask of its reader.
 *
 * The split is the same one `fold-schedule.ts` uses: `probeStack` talks to Docker, `judgeMemoryStack`
 * turns the answer into a line. The verdict and the probe are tested with an injected runner, so
 * "engine down" and "container absent" are reproducible without stopping anything.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isSafeContainerName, judgeMemoryStack, probeStack } from "../src/memory-stack.ts";
import type { Runner } from "../src/memory-stack.ts";
import { createTempDb, insertRecords, makeRecord } from "./fixtures.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/healthcheck.ts", import.meta.url));

/** A runner that answers the two commands `probeStack` can issue, from a table. */
function runner(answers: Record<string, { status: number; stdout?: string; stderr?: string }>): Runner {
  return (cmd, args) => {
    const key = `${cmd} ${args[0]}`;
    const hit = answers[key];
    if (!hit) return { status: 1, stdout: "", stderr: `unexpected: ${key}` };
    return { status: hit.status, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

// ── the probe ─────────────────────────────────────────────────────────────────

test("a running container is one inspect and no follow-up call", () => {
  // The healthy path is what runs every hour, so it must not pay for the diagnostic. Asserted by
  // making the follow-up command unavailable: the probe must never ask for it.
  const probe = probeStack(
    "tdai-memory-core",
    runner({ "docker inspect": { status: 0, stdout: "true\n" } }),
  );
  assert.ok(probe);
  assert.equal(probe.state, "running");
  assert.match(probe.detail, /tdai-memory-core is running/);
});

test("a stopped container is distinguished from an absent one", () => {
  // Both make `inspect` disagree with a healthy answer, but only the engine can say which. The
  // fixes differ — `docker start` versus recreating the container — so the states must not merge.
  const stopped = probeStack(
    "tdai-memory-core",
    runner({ "docker inspect": { status: 0, stdout: "false\n" } }),
  );
  assert.ok(stopped);
  assert.equal(stopped.state, "stopped");

  const absent = probeStack(
    "tdai-memory-core",
    runner({
      "docker inspect": { status: 1, stderr: "error: no such object: tdai-memory-core" },
      "docker info": { status: 0, stdout: "29.9.2\n" },
    }),
  );
  assert.ok(absent);
  assert.equal(absent.state, "absent");
  assert.match(absent.detail, /no container named/);
});

test("an engine that answers nothing is reported as the engine, not as a missing container", () => {
  // The 2026-12-03 production shape: Docker Desktop had never started, so every docker command
  // failed. Saying "no such container" there would send the operator to recreate a container that
  // exists and is fine.
  const probe = probeStack(
    "tdai-memory-core",
    runner({
      "docker inspect": { status: 1, stderr: "error during connect: open //./pipe/docker_engine" },
      "docker info": { status: 1, stderr: "error during connect: open //./pipe/docker_engine" },
    }),
  );
  assert.ok(probe);
  assert.equal(probe.state, "engine-down");
  assert.match(probe.detail, /engine is not reachable/);
  assert.match(probe.detail, /docker_engine/, "Docker's own words are the evidence; keep them");
});

test("a name that is not a container name is refused instead of handed to docker", () => {
  // The name reaches a subprocess as argv. An allowlist rather than escaping, the same rule
  // `isSafeTaskName` uses for the scheduler.
  for (const bad of ["", "-x", "a b", "a;rm -rf /", "x".repeat(200)]) {
    assert.equal(isSafeContainerName(bad), false, `${JSON.stringify(bad)} must be refused`);
    assert.equal(probeStack(bad, runner({})), null, "and the probe must not run at all");
  }
  for (const good of ["tdai-memory-core", "tdai-forgetting-fold", "A_1.2-3"]) {
    assert.equal(isSafeContainerName(good), true, `${good} must be accepted`);
  }
});

// ── the verdict ───────────────────────────────────────────────────────────────

test("running is OK and carries Docker's own sentence", () => {
  const v = judgeMemoryStack({ container: "c", state: "running", detail: "c is running" }, { container: "c" });
  assert.equal(v.status, "OK");
  assert.equal(v.value, "running");
  assert.equal(v.detail, "c is running");
});

test("every not-running state is a FAIL, with no WARN tier", () => {
  // With the container down, /v3 serves nothing and the fold cannot run. That is the service being
  // off, not a signal to glance at later, so there is deliberately no middle severity.
  for (const state of ["stopped", "absent", "engine-down"] as const) {
    const v = judgeMemoryStack({ container: "c", state, detail: `c is ${state}` }, { container: "c" });
    assert.equal(v.status, "FAIL", `${state} must be a FAIL`);
  }
});

test("the stopped message names the actual host cause and the one command that fixes it", () => {
  // Docker Desktop's logon autostart is off on this host (`StartupApproved\Run\Docker Desktop`
  // first byte 03, `settings-store.json` `AutoStart=false`). A reader who does not know that will
  // start the container, reboot next week, and land back here.
  const v = judgeMemoryStack(
    { container: "tdai-memory-core", state: "stopped", detail: "x" },
    { container: "tdai-memory-core" },
  );
  assert.match(v.detail, /docker start tdai-memory-core/);
  assert.match(v.detail, /autostart is off/);
});

test("a probe that could not ask is SKIP, never OK", () => {
  // Same rule as `foldSchedule`: a check that could not look must not certify.
  const v = judgeMemoryStack(null, { container: "c", unavailable: "no docker" });
  assert.equal(v.status, "SKIP");
  assert.match(v.detail, /no docker/);
});

// ── the wiring into healthcheck ───────────────────────────────────────────────

/** A one-record fixture database; `healthcheck` needs a real file and a real schema. */
function fixture(): { path: string; cleanup: () => void } {
  const db = createTempDb();
  insertRecords(db.path, [makeRecord({ record_id: "a" })]);
  return { path: db.path, cleanup: db.cleanup };
}

test("without --container the line is still printed, as SKIP", () => {
  // An absent line has to be interpreted; a SKIP line explains itself. Same rule as foldSchedule,
  // and a fixture database is exactly the case that must not FAIL for having no Docker.
  const db = fixture();
  try {
    const r = spawnSync(process.execPath, [SCRIPT, "--db", db.path], { encoding: "utf8" });
    assert.equal(r.status ?? -1, 0, r.stdout + r.stderr);
    assert.match(r.stdout ?? "", /memoryStack\s+n\/a\s+SKIP\s+not requested \(--container/);
  } finally {
    db.cleanup();
  }
});

test("--container is accepted and an absent container is a FAIL naming the fix", () => {
  // The name cannot exist, so this is a real round trip through `probeStack` into `docker` and the
  // expected answer is the "absent" branch. It proves the flag is wired rather than dropped. On a
  // host with no Docker at all the probe says "engine down" instead, which is also a FAIL with a
  // fix in it — so accept either, but never OK.
  const db = fixture();
  try {
    const r = spawnSync(
      process.execPath,
      [SCRIPT, "--db", db.path, "--container", "tdai-forgetting-does-not-exist-9f3a"],
      { encoding: "utf8" },
    );
    const out = r.stdout ?? "";
    assert.doesNotMatch(out, /not requested \(--container/, "the flag must have been taken");
    assert.match(out, /memoryStack\s+(absent|engine down)\s+FAIL/, `the line must name the state:\n${out}`);
    assert.match(out, /recreate-memory-core\.ps1|--container|Docker Desktop is not running/);
    assert.equal(r.status ?? -1, 1, "a FAIL must reach the exit code");
  } finally {
    db.cleanup();
  }
});
