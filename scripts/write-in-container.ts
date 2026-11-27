/**
 * Run one of this repository's write commands with the container as the only writer.
 *
 * The problem this solves, measured on 2026-11-08 (`.agents/run/ledger-4.md` §X1): writing
 * to the mounted WAL database from the Windows host while `tdai-memory-core` holds it does
 * not merely leave a stale index — the two sides end up seeing *different databases* (865
 * active records on the host, 859 inside the container, `integrity_check` reporting four
 * "missing from index" rows), and the next `/v3/atomic/search` returns `500 disk I/O error`.
 * Two processes on opposite sides of a bind mount cannot share a WAL. Writing from inside
 * the container works, with no restart.
 *
 * This wrapper is therefore a thin, honest `docker exec`: it translates host paths to
 * container paths, refuses unknown options, and makes no attempt to be clever about mounts.
 * The prerequisites it checks are:
 *
 *   - the container mounts the database directory at `/data/tdai-memory`
 *   - the container has this repository at `/repo`, read-only
 *
 * "Mounts" is the operative word: `--db` must live in the directory the container actually
 * mounts, not merely be named `vectors.db`. Translating by file name sent a drill aimed at a
 * copy to the production database instead (see `translateDb`), and a tool that silently
 * reports on the wrong file is worse than one that refuses.
 *
 * The second prerequisite is not free: it is added by recreating `tdai-memory-core` with one
 * extra `-v <repo>:/repo:ro`. That costs one restart, once, and buys every future write the
 * ability to run without stopping the service.
 *
 *   node scripts/write-in-container.ts --cmd integrity --db <host db>
 *   node scripts/write-in-container.ts --cmd fold      --db <host db> --log <host log>
 *   node scripts/write-in-container.ts --cmd apply     --db <host db> --plan <host plan> --dry-run
 *   node scripts/write-in-container.ts --cmd rollback  --db <host db> --run <run_id> [--records a,b]
 *
 * Exit codes: 0 ok, 2 usage or missing prerequisite, and otherwise **the wrapped command's own
 * code**, passed through unchanged. That matters for exactly two values: `3` (the fold committed
 * its counters but could not archive the log — folding again would double-count) and `5`
 * (another fold holds the lock — nothing was read, retry later). The scheduler in
 * `scripts/schedule-fold.ps1` tells those apart to decide whether a human is needed, and the
 * runbook's table names them. Flattening every failure to `1` made both indistinguishable from
 * "the fold threw", which is the one case that needs a different response entirely.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const CONTAINER_DB_DIR = "/data/tdai-memory";
const CONTAINER_WORK = "/work";
const CONTAINER_REPO = "/repo";

const VALUE_FLAGS = new Set(["--cmd", "--db", "--log", "--plan", "--run", "--records", "--container"]);
/**
 * Boolean flags passed straight through to the wrapped command.
 *
 * Deliberately short, and each entry is scoped to the commands that actually understand it:
 * `--json`, `--out` and `--quota` belong to other commands, and `--out` would name a path inside
 * the container that the operator cannot read back — passing it through would look like it
 * worked. Unknown options are a usage error.
 *
 * `--allow-mass-eviction` is here because the runbook recommends this wrapper for `apply`, and
 * without it the documented escape hatch from the 30% refusal was unreachable through the
 * recommended tool: the guard's own error message says "re-run with --allow-mass-eviction",
 * and this wrapper answered "unknown option".
 *
 * `--dry-run` used to be forwarded unconditionally, under the blanket claim that "the four
 * wrapped commands understand" it. That claim was false in the direction that mattered: `fold`
 * accepted the flag and IGNORED it, so `--dry-run` through this wrapper folded production and
 * returned 0 (measured 2026-11-27 00:40 — five records' counters moved and the live log was
 * archived). `fold` now honours it (src/recall.ts, FoldOptions.dryRun), and the map below says
 * per command whether the flag means anything, so the next one added cannot inherit the mistake.
 */
const DRY_RUN_SUPPORTED: Record<string, boolean> = {
  // Yes. Migrate opens read-only and prints the column diff; apply refuses to write; fold now
  // computes the totals and predicts rows without opening a write transaction.
  fold: true,
  apply: true,
  // Yes — measured, after a first draft of this map said no. `rollback-forgetting.mjs` accepts
  // `--dry-run` (and `-n`) in its own flag parser (knownFlags at :76) and prints the fingerprint
  // match count without opening a write transaction. Reading the wrapper was not enough to know
  // this; the flag list belongs to the wrapped script.
  rollback: true,
  // No. `scripts/db-probe.mjs` takes a positional database path and reads nothing else from
  // argv, so a flag does not reach it as an option — forwarding it would be accepted and
  // ignored, which is the exact shape this map exists to prevent.
  integrity: false,
};
/**
 * Which boolean flags the wrapper forwards for which command.
 *
 * Split from a flat set so a flag can be forwarded where it is understood and refused where it
 * would be silently swallowed. That is the whole lesson of the 2026-11-27 fold incident: a flag
 * the tool accepts and then ignores is worse than an unknown option, because the unknown option
 * fails loudly on the spot.
 */
const PASS_FLAGS = new Set(["--allow-mass-eviction"]);

/**
 * True when `flag` is a pass-through flag AND the given command understands it.
 *
 * `--allow-mass-eviction` is apply-only by nature (it lifts that command's own guard), so it is
 * scoped the same way rather than riding along on every command.
 *
 * Exported because it is the whole rule this file got wrong, and the end-to-end shape cannot be
 * asserted without a running container: reaching the assembled command line requires
 * `docker inspect` to succeed first, so a test that tried it would either depend on Docker or
 * quietly re-introduce the fold this change exists to prevent. The pure rule is testable; the
 * wiring is the same call the drill exercises.
 */
export function forwardsFlag(flag: string, cmd: string): boolean {
  if (flag === "--dry-run") return DRY_RUN_SUPPORTED[cmd] === true;
  if (flag === "--allow-mass-eviction") return cmd === "apply";
  return PASS_FLAGS.has(flag);
}
/**
 * Value-bearing pass-through flags. Forwarded as a pair, never path-translated.
 *
 * `--max-evictions` caps how many records one plan may demote. It only bites when the *planner*
 * builds the plan, which is why `apply` must be allowed without `--plan` here: with a plan file
 * the CLI refuses the combination outright (exit 2), and the wrapper used to make that the only
 * possible shape by requiring `--plan` for `apply`.
 */
const PASS_VALUE_FLAGS = new Set(["--notes", "--max-evictions"]);

function fail(code: number, message: string): number {
  console.error(`error: ${message}`);
  return code;
}

function usage(): string {
  return [
    "usage: node scripts/write-in-container.ts --cmd <integrity|fold|apply|rollback> --db <path> [options]",
    "",
    "  --container <name>  default tdai-memory-core",
    "  --cmd integrity     read-only self-check (index vs full scan vs view)",
    "  --cmd fold          requires --log <path>",
    "  --cmd apply         --plan <path> optional; without it the plan is built first, in the",
    "                      container, from the live corpus (that is the shape the runbook's",
    "                      dry-run uses, and the only shape where --max-evictions can bind)",
    "  --cmd rollback      requires --run <run_id>; optional --records id1,id2",
    "  --dry-run           passed through where the wrapped command implements it (fold, apply,",
    "                      migrate, rollback); refused elsewhere rather than silently ignored",
    "  --notes <text>      passed through to apply (stored on the run row)",
    "  --max-evictions <n> passed through to plan/apply (cap on demotions per plan)",
    "  --allow-mass-eviction  passed through to apply (write a plan that moves >30% of the corpus)",
    "",
    "Exit codes: 0 ok, 2 usage or missing prerequisite, otherwise the wrapped command's own code",
    "(fold: 3 = counters committed but the log was not archived, 5 = another fold holds the lock).",
    "",
    "Prerequisites inside the container: the database directory at " + CONTAINER_DB_DIR,
    "and this repository read-only at " + CONTAINER_REPO + ". Both are checked before running.",
  ].join("\n");
}

interface Parsed {
  container: string;
  cmd: string;
  db: string;
  values: Map<string, string>;
  pass: string[];
}

function parse(argv: string[]): Parsed | number {
  const values = new Map<string, string>();
  // Boolean flags are collected first and judged after `--cmd` is known: whether `--dry-run`
  // means anything depends on the command, and the flags may appear before it on the line.
  const boolFlags: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const eq = arg.indexOf("=");
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    if (PASS_FLAGS.has(key) || key === "--dry-run") {
      boolFlags.push(key);
      continue;
    }
    if (PASS_VALUE_FLAGS.has(key)) {
      // `--notes fix the stale pin` has to survive as one value. Pushing the bare flag
      // would leave the next word to be read as another option, which used to fail with
      // "unknown option fix" — a usage error the operator could not act on.
      const value = eq > 0 ? arg.slice(eq + 1) : (argv[++i] ?? "");
      values.set(`__pass__${key}`, value);
      continue;
    }
    if (!VALUE_FLAGS.has(key)) {
      // Unknown options are a usage error, never silently ignored: this wrapper runs
      // destructive commands and a typo must not widen what they touch.
      return fail(EXIT_USAGE, `unknown option ${arg}\n\n${usage()}`);
    }
    const value = eq > 0 ? arg.slice(eq + 1) : (argv[++i] ?? "");
    values.set(key, value);
  }

  const cmd = values.get("--cmd") ?? "";
  const db = values.get("--db") ?? "";
  if (!cmd) return fail(EXIT_USAGE, `--cmd is required\n\n${usage()}`);
  if (!db) return fail(EXIT_USAGE, `--db is required\n\n${usage()}`);
  if (!["integrity", "fold", "apply", "rollback"].includes(cmd)) {
    return fail(EXIT_USAGE, `unknown --cmd ${cmd}\n\n${usage()}`);
  }
  if (cmd === "fold" && !values.get("--log")) return fail(EXIT_USAGE, "--cmd fold requires --log <path>");
  // `apply` without `--plan` is a documented CLI mode: the plan is built first, from the live
  // corpus. Requiring `--plan` here made the wrapper unusable for it, which mattered as soon as
  // `--max-evictions` was passable — that cap only ever acts on a plan the planner builds.
  if (cmd === "rollback" && !values.get("--run")) return fail(EXIT_USAGE, "--cmd rollback requires --run <run_id>");

  // Now that the command is known, forward only the flags it understands. A flag that would be
  // swallowed is a usage error here, not a silent no-op: "accepted and ignored" is how
  // `fold --dry-run` came to fold production.
  const pass: string[] = [];
  for (const key of boolFlags) {
    if (!forwardsFlag(key, cmd)) {
      return fail(
        EXIT_USAGE,
        `${key} is not forwarded for --cmd ${cmd}: the wrapped command does not implement it, ` +
          `so passing it would look like it took effect.\n\n${usage()}`,
      );
    }
    pass.push(key);
  }
  for (const key of PASS_VALUE_FLAGS) {
    const value = values.get(`__pass__${key}`);
    if (value !== undefined) {
      values.delete(`__pass__${key}`);
      pass.push(key, value);
    }
  }

  return {
    container: values.get("--container") || "tdai-memory-core",
    cmd,
    db: resolve(db),
    values,
    pass,
  };
}

function docker(args: string[], inherit = false): { status: number; stdout: string } {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    stdio: inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "" };
}

/** Check the two mounts this wrapper depends on, and say precisely which one is missing. */
function checkPrerequisites(container: string): string | null {
  const running = docker(["inspect", "-f", "{{.State.Running}}", container]);
  if (running.status !== 0 || running.stdout.trim() !== "true") {
    return `container ${container} is not running`;
  }
  const repo = docker(["exec", container, "test", "-f", `${CONTAINER_REPO}/src/cli.ts`]);
  if (repo.status !== 0) {
    return (
      `the repository is not mounted at ${CONTAINER_REPO} inside ${container}. ` +
      `Recreate the container with -v "<repo>:${CONTAINER_REPO}:ro" (one restart, ` +
      `see docs/guides/不停服改库-2026-11-08.md)`
    );
  }
  return null;
}

/**
 * The host directory the container sees at `/data/tdai-memory`, or `null` if it has none.
 *
 * `docker inspect` is the only source for this: the container's view of the host filesystem
 * is not derivable from the host side, and assuming "the file named vectors.db is the
 * production one" is precisely the mistake `translateDb` exists to prevent.
 */
function containerDbSource(container: string): string | null {
  const result = docker(["inspect", "-f", `{{range .Mounts}}{{.Destination}}={{.Source}}\n{{end}}`, container]);
  if (result.status !== 0) return null;
  for (const line of result.stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at < 0) continue;
    if (line.slice(0, at).replace(/\\/g, "/") !== CONTAINER_DB_DIR) continue;
    return line.slice(at + 1);
  }
  return null;
}

/**
 * Map a host path into the container's `/data/tdai-memory` tree, or `null` if it is not
 * under the mounted directory.
 *
 * The sub-path carries over, so `E:/x/core/vectors.db` under a mount of `E:/x` becomes
 * `/data/tdai-memory/core/vectors.db` — not `/data/tdai-memory/vectors.db`. Dropping the
 * sub-path is what made the original version redirect any file named `vectors.db` to the
 * container's own database. `path.relative` on Windows compares case-insensitively, so a
 * drive letter written in either case is not a false mismatch.
 */
function translateUnder(hostPath: string, mountSource: string): string | null {
  const sub = relative(mountSource, dirname(hostPath)).replace(/\\/g, "/");
  if (sub === ".." || sub.startsWith("../")) return null;
  return [CONTAINER_DB_DIR, sub, basename(hostPath)]
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

/**
 * Where the named host database lives inside the container, or why it cannot be translated.
 *
 * Exported and pure so the refusal can be tested without Docker: the rule is "the file must
 * sit under the directory the container mounts, and the sub-path carries over", and that
 * rule is the whole point of the function. Everything else here is `docker inspect` plumbing.
 *
 * Translating by `basename` alone (the original version) silently redirected *any* host file
 * called `vectors.db` to the container's own database. Measured on 2026-11-23: a copy at
 * `.scratch/copy-test/vectors.db`, deliberately diverged to 926 active + 1 archived, was
 * reported by the wrapper as production's 927 active — the tool read a different file than
 * the one it was given and printed the result as success. A drill container whose mount *is*
 * the database's parent directory happened to work, which is why the drill never caught it.
 */
export function translateDb(
  hostDb: string,
  mountSource: string | null,
): { ok: true; path: string; source: string } | { ok: false; message: string } {
  if (!mountSource) {
    return { ok: false, message: `the container has no mount at ${CONTAINER_DB_DIR}, so no path can be translated` };
  }
  const path = translateUnder(hostDb, mountSource);
  if (!path) {
    return {
      ok: false,
      message:
        `--db is not inside the directory the container mounts at ${CONTAINER_DB_DIR}.\n` +
        `  given:               ${dirname(hostDb)}\n` +
        `  container sees only: ${mountSource}\n` +
        `Refusing because file-name translation would run this command against the ` +
        `container's own database instead of the file you named. To work on a copy, run it in ` +
        `a container that mounts that copy (see docs/guides/不停服改库-2026-11-08.md).`,
    };
  }
  return { ok: true, path, source: mountSource };
}

/**
 * The exit code this wrapper should report for a finished `docker exec`.
 *
 * Extracted and exported so the rule can be asserted on any platform: the Windows-only drill
 * proves it against a real container, but a drill is not a regression test, and a shim on
 * PATH cannot be built on Windows because Node's spawn goes through CreateProcess, which does
 * not consult PATHEXT.
 *
 * Forwarding rather than flattening is the whole point: `fold` distinguishes 3 (the counters
 * were committed but the log was not archived — folding again would double-count) from 5
 * (another fold holds the lock — nothing was read), and the scheduler, the runbook and this
 * script's own header all treat them differently. A negative status means the spawn itself
 * failed (docker not on PATH, killed) rather than the container reporting a code; the OS
 * truncates a negative exit code to 255, which would read as an unrelated error.
 */
export function exitCodeFor(status: number): number {
  return status >= 0 ? status : EXIT_FAILED;
}

/**
 * Whether a pass-through file is allowed to be missing on disk.
 *
 * A missing `--plan` is a usage error: `apply` would have nothing to apply. A missing `--log`
 * on `fold` is the opposite, and the asymmetry is the point. `foldAccessLog` returns early when
 * the log is absent and the CLI exits 0 — "folding a missing log is a no-op" is the documented
 * contract. On a scheduled deployment that is not an edge case, it is the normal state: the
 * fold renames the log aside, and nothing recreates it until the next search arrives. Measured
 * on production immediately after the first real fold (2026-11-23 21:53): the wrapper refused
 * with "--log file not found" and exit 2, which the scheduler would have reported as a failure
 * on most hourly ticks.
 *
 * The file still has to be *translatable*: a log outside the mounted directory cannot be copied
 * in, and folding a different path than the one named is exactly the file-name bug `translateDb`
 * exists to prevent. `translatable` is false in that case, so the refusal stands.
 *
 * Pure, so the asymmetry can be asserted without Docker.
 */
export function missingFileTolerated(flag: string, cmd: string, translatable: boolean): boolean {
  return flag === "--log" && cmd === "fold" && translatable;
}

function main(argv: string[]): number {
  const parsed = parse(argv);
  if (typeof parsed === "number") return parsed;

  if (!existsSync(parsed.db)) return fail(EXIT_USAGE, `database not found: ${parsed.db}`);
  if (basename(parsed.db) !== "vectors.db") {
    return fail(EXIT_USAGE, `--db must point at a file named vectors.db, got ${parsed.db}`);
  }
  const prerequisite = checkPrerequisites(parsed.container);
  if (prerequisite) return fail(EXIT_USAGE, prerequisite);

  // Refuse a database the container does not actually see. Only the directory the
  // container mounts at CONTAINER_DB_DIR can be translated; anything else would be mapped
  // to that mount's path by name and quietly operate on a different file.
  const source = containerDbSource(parsed.container);
  const translated = translateDb(parsed.db, source);
  if (!translated.ok) return fail(EXIT_USAGE, translated.message);
  const dbInContainer = translated.path;
  const rehosted = new Map<string, string>();
  for (const flag of ["--log", "--plan"]) {
    const hostPath = parsed.values.get(flag);
    if (!hostPath) continue;
    const absolute = resolve(hostPath);
    const visible = translateUnder(absolute, translated.source);
    // A missing `--plan` is a usage error: `apply` would have nothing to apply. A missing
    // `--log` on `fold` is the opposite — `foldAccessLog` returns early and the CLI exits 0,
    // documented as "folding a missing log is a no-op". It matters because the log is absent
    // most of the time on a scheduled deployment: the fold renames it aside and nothing
    // recreates it until the next search. Requiring it to exist turned "nothing to do" into
    // exit 2 on most hourly ticks; measured on production right after the first real fold,
    // 2026-11-23 21:53. The file still has to be *translatable*: a missing log outside the
    // mounted directory cannot be copied in, and silently folding a different path would be
    // the file-name bug this function exists to prevent.
    const mayBeAbsent = missingFileTolerated(flag, parsed.cmd, visible !== null);
    if (!existsSync(absolute) && !mayBeAbsent) {
      return fail(
        EXIT_USAGE,
        visible === null
          ? `${flag} file not found: ${absolute}\n` +
            `  and it is not inside the directory the container mounts at ${CONTAINER_DB_DIR}, ` +
            `so it cannot be brought in. Place it beside the database.`
          : `${flag} file not found: ${absolute}`,
      );
    }
    // The access log normally lives beside the database on the same volume, so it is already
    // visible. Anything else has to be brought in: `docker exec` cannot add a mount, so the
    // file is copied. Copying (rather than refusing) keeps the wrapper usable from any
    // directory instead of demanding the operator place files in one specific spot.
    if (visible) {
      rehosted.set(flag, visible);
      continue;
    }
    const target = flag === "--plan" ? `${CONTAINER_WORK}/plan.json` : `${CONTAINER_WORK}/${basename(absolute)}`;
    // `/work` does not exist in the image; `docker cp` will not create a missing parent.
    docker(["exec", parsed.container, "mkdir", "-p", CONTAINER_WORK]);
    // A folded log is renamed after a successful fold, so a stale copy inside the container
    // must be removed first or the next fold would fold the same lines twice.
    docker(["exec", parsed.container, "rm", "-f", target]);
    const copy = docker(["cp", absolute, `${parsed.container}:${target}`]);
    if (copy.status !== 0) return fail(EXIT_FAILED, `could not copy ${flag} into the container`);
    rehosted.set(flag, target);
  }

  const args: string[] = [];
  switch (parsed.cmd) {
    case "integrity":
      args.push("node", `${CONTAINER_REPO}/scripts/db-probe.mjs`, dbInContainer);
      break;
    case "fold":
      args.push(
        "node",
        "--import",
        "tsx",
        `${CONTAINER_REPO}/src/cli.ts`,
        "fold",
        "--db",
        dbInContainer,
        "--log",
        rehosted.get("--log") as string,
      );
      break;
    case "apply": {
      args.push("node", "--import", "tsx", `${CONTAINER_REPO}/src/cli.ts`, "apply", "--db", dbInContainer);
      // Absent is a mode, not an omission: the CLI plans first, inside the container, against
      // the live corpus. Emitting `--plan undefined` here was the other way to break it.
      const planInContainer = rehosted.get("--plan");
      if (planInContainer) args.push("--plan", planInContainer);
      break;
    }
    case "rollback": {
      const runId = parsed.values.get("--run") as string;
      args.push("node", `${CONTAINER_REPO}/scripts/rollback-forgetting.mjs`, runId, dbInContainer);
      const records = parsed.values.get("--records");
      if (records) args.push("--records", records);
      break;
    }
    default:
      return fail(EXIT_USAGE, `unknown command ${parsed.cmd}`);
  }
  args.push(...parsed.pass);

  console.log(`docker exec ${parsed.container} ${args.join(" ")}`);
  const result = docker(["exec", parsed.container, ...args], true);
  return exitCodeFor(result.status);
}

// Only run when invoked as a script. The pure translation rule is exported so a test can
// exercise the refusal without Docker in the way; a top-level `main` call would make
// importing the module run the tool.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}