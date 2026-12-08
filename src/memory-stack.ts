/**
 * "Is the container that serves and folds memory actually running?"
 *
 * The gap this closes, measured 2026-12-03: `tdai-forgetting-fold` had been exiting 2 for four
 * consecutive ticks (17:16 / 18:16 / 19:16 / 20:16 local) and `healthcheck` was right to call each
 * one a FAIL — but nothing in the check could say *why*, and nothing could tell the difference
 * between "the schedule is broken" and "the service it drains is not up". Both looked like
 * `foldSchedule exit 2`. Diagnosing it took a boot-time comparison against
 * `Get-WinEvent Kernel-General`, which is not something an hourly log can ask a reader to do.
 *
 * The root cause is a configuration, not a bug: Docker Desktop's logon autostart is switched off
 * (`StartupApproved\Run\Docker Desktop` first byte 03, `settings-store.json` `AutoStart=false`),
 * so after every reboot the containers exist but are stopped until something starts them. The fold
 * then correctly reports "container is not running" — the report was true, and the check had no
 * vocabulary for it.
 *
 * Why a separate probe rather than deriving it from the fold's exit code: exit 2 is a shared code
 * (usage error, missing mount, container down). Only Docker can say which one happened, and a
 * check that guesses is the shape this repository keeps paying for.
 *
 * `probeStack` is separate from `judgeMemoryStack` so the verdict is testable without Docker, the
 * same split `fold-schedule.ts` uses for the scheduler.
 */

import { spawnSync } from "node:child_process";

/** What Docker says about the named container. */
export type StackState = "running" | "stopped" | "absent" | "engine-down";

export interface StackProbe {
  container: string;
  state: StackState;
  /** One line of Docker's own words, kept so the check prints evidence rather than a category. */
  detail: string;
}

export type Runner = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

function defaultRunner(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", windowsHide: true });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * A container name safe to hand to `docker` as one argv element.
 *
 * Docker's own rule is `[a-zA-Z0-9][a-zA-Z0-9_.-]+`. Narrower than escaping on purpose: a name
 * that fails this is not a container name, and this value reaches a subprocess.
 */
export function isSafeContainerName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name);
}

/**
 * Ask Docker whether `container` is running.
 *
 * One `docker inspect` on the healthy path (~65 ms measured on this host). Only when that fails
 * does a second call distinguish the two ways it can fail: an engine that is down answers every
 * command with an error, while an absent container leaves the engine answering fine. Without the
 * second call, "Docker Desktop was never started" and "somebody removed the container" would be
 * the same finding, and they need different fixes.
 *
 * Returns `null` for "could not ask at all" — Docker not on PATH, no output, a refused name. That
 * is a blind spot, not a finding; the caller must not report it as either healthy or broken.
 */
export function probeStack(container: string, run: Runner = defaultRunner): StackProbe | null {
  if (!isSafeContainerName(container)) return null;

  const inspect = run("docker", ["inspect", "-f", "{{.State.Running}}", container]);
  const said = inspect.stdout.trim();
  if (inspect.status === 0 && said === "true") {
    return { container, state: "running", detail: `${container} is running` };
  }
  if (inspect.status === 0 && said === "false") {
    return { container, state: "stopped", detail: `${container} exists but is stopped` };
  }

  // The inspect failed. Either the engine is down or the container is not there; only a command
  // that does not name a container can tell those apart.
  const engine = run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  if (engine.status === 0) {
    return {
      container,
      state: "absent",
      detail: `no container named ${container} (the engine answers, so nothing is there to run)`,
    };
  }
  const why = (engine.stderr || engine.stdout || "").trim().split("\n")[0] ?? "";
  return {
    container,
    state: "engine-down",
    detail: `the Docker engine is not reachable${why ? `: ${why}` : ""}`,
  };
}

export interface StackVerdict {
  status: "OK" | "FAIL" | "SKIP";
  value: string;
  detail: string;
}

/**
 * Turn a probe into a check line.
 *
 * Every state except `running` is a FAIL, and there is no WARN tier: with the container down,
 * `/v3` serves nothing, `fold` cannot run, and any memory written meanwhile is invisible to the
 * forgetting policy. That is not a signal to look at — it is the service being off.
 *
 * `null` stays SKIP, never OK: a probe that could not ask must not certify health.
 */
export function judgeMemoryStack(
  probe: StackProbe | null,
  opts: { container: string; unavailable?: string },
): StackVerdict {
  if (probe === null) {
    return {
      status: "SKIP",
      value: "n/a",
      detail: opts.unavailable ?? `could not ask Docker about ${opts.container}`,
    };
  }
  switch (probe.state) {
    case "running":
      return { status: "OK", value: "running", detail: probe.detail };
    case "stopped":
      return {
        status: "FAIL",
        value: "stopped",
        detail:
          `${probe.detail}. Nothing serves /v3 and every fold tick will exit 2 until it starts. ` +
          `Docker Desktop's logon autostart is off on this host, so a reboot leaves it this way: ` +
          `docker start ${probe.container}`,
      };
    case "absent":
      return {
        status: "FAIL",
        value: "absent",
        detail:
          `${probe.detail}. Recreate it with scripts/recreate-memory-core.ps1, or point this check ` +
          `at the right container with --container`,
      };
    case "engine-down":
      return {
        status: "FAIL",
        value: "engine down",
        detail:
          `${probe.detail}. Docker Desktop is not running; start it, and note that its logon ` +
          `autostart is off on this host so it does not come back by itself after a reboot`,
      };
  }
}
