/**
 * Read-only health check.
 *
 * The worst failure mode of a forgetting policy is silence. Coverage falls back to zero
 * because the tracking wiring broke, the eviction rate jumps because a threshold was
 * mistyped, a pin stops being honoured because the pin rules changed — none of these
 * raise an error. They show up months later as "the memory has gotten worse".
 *
 * This script looks for those three shapes plus one bookkeeping check, prints one line
 * per metric, and exits non-zero if anything is out of bounds. It never writes: a check
 * that "fixes" things is a second incident waiting for an unattended night.
 *
 * The fifth check, `vectorCoverage`, exists because of a specific incident: changing the
 * embedding provider makes `VectorStore.init()` drop the vector tables and report
 * `needsReindex: true`, and **nothing in the product consumes that flag**. On 2026-11-07
 * the production store went from 556 vectors to 0 while `/health` kept reporting
 * `stores.vectorStore: true`; only a hand-run `scripts/reindex-vectors.ts` restored it.
 * The health endpoint cannot see this because the store is not degraded — it is empty.
 * A count against the record table is the only thing that can, so this script asks for it.
 *
 * Deliberately not a scheduler. Install it in cron or CI yourself; the guide at
 * docs/guides/体检判据-2026-11-06.md has the commands and the reasoning.
 *
 *   node scripts/healthcheck.ts --db data/work.db
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

import { loadRecords } from "../src/adapters/tdai-sqlite.ts";
import { applyPins } from "../src/pin.ts";
import { DEFAULT_EVICTION } from "../src/planner.ts";
import { DEFAULT_DECAY, hasAccessSignal, trackingCoverage } from "../src/scoring.ts";
import { judgeFoldSchedule, queryTaskInfo } from "../src/fold-schedule.ts";
import { judgeMemoryStack, probeStack } from "../src/memory-stack.ts";

type Status = "OK" | "WARN" | "FAIL" | "SKIP";

interface Check {
  name: string;
  status: Status;
  value: string;
  detail: string;
}

interface RunRow {
  run_id: string;
  started_at: string;
  total: number;
  archived: number;
  retired: number;
  pinned: number;
  status: string;
}

interface HealthOptions {
  dbPath: string | null;
  /**
   * Re-embed a sample of stored texts and compare against the stored vectors.
   *
   * Off by default and deliberately so: the default run is read-only and offline, which is
   * what a scheduler needs. Turning this on calls an embedding endpoint, so it is an operator
   * action with a provider attached, not a property of the database.
   */
  verifyVectors: boolean;
  sampleSize: number;
  baseUrl: string | null;
  model: string | null;
  dimensions: number | null;
  apiKey: string;
  /** Minimum cosine for a sampled vector to count as "made by this model". */
  minCosine: number;
  /**
   * The recall access log, or null when the caller did not name one.
   *
   * The log lives beside the database but is not part of it, so it cannot be found from
   * `--db` alone. Without this the health check cannot say the one thing that explains a
   * closed gate: the evidence exists on disk and has not been folded into the counters.
   */
  logPath: string | null;
  /**
   * The scheduled fold to ask about, or null when the caller did not name one.
   *
   * Not defaulted to `tdai-forgetting-fold`: this check runs against fixture databases in CI
   * and on machines that never registered a task, and a default would turn "this deployment
   * does not schedule a fold" into a FAIL on every one of them. Naming the task is the statement
   * that folding here is supposed to be scheduled.
   */
  foldTask: string | null;
  /**
   * Minutes between scheduled folds, used to judge whether a last run is stale.
   *
   * Taken from the operator rather than read from the task's own trigger XML: the honesty of
   * the judgement depends on the number the operator *intended*, and a trigger that was edited
   * to fire once a day would silently make every check pass.
   */
  foldIntervalMinutes: number;
  /**
   * The container whose liveness this deployment depends on, or null when the caller did not
   * name one.
   *
   * Not defaulted to `tdai-memory-core`, for the same reason `foldTask` is not defaulted: this
   * check runs against fixture databases in CI and on hosts with no Docker at all, and a default
   * would turn "no container here" into a FAIL on every one of them.
   */
  container: string | null;
}

function parseArgs(argv: string[]): HealthOptions {
  const opts: HealthOptions = {
    dbPath: null,
    verifyVectors: false,
    sampleSize: 5,
    baseUrl: null,
    model: null,
    dimensions: null,
    apiKey: "ollama",
    minCosine: 0.9,
    logPath: null,
    foldTask: null,
    foldIntervalMinutes: 60,
    container: null,
  };
  const take = (i: number): string => argv[i + 1] ?? "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const key = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : null;
    switch (key) {
      case "--db":
        opts.dbPath = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--verify-vectors":
        opts.verifyVectors = true;
        break;
      case "--sample":
        opts.sampleSize = Number(inline ?? take(i));
        if (inline === null) i++;
        break;
      case "--base-url":
        opts.baseUrl = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--model":
        opts.model = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--dimensions":
        opts.dimensions = Number(inline ?? take(i));
        if (inline === null) i++;
        break;
      case "--api-key":
        opts.apiKey = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--min-cosine":
        opts.minCosine = Number(inline ?? take(i));
        if (inline === null) i++;
        break;
      case "--log":
        opts.logPath = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--fold-task":
        opts.foldTask = inline ?? take(i);
        if (inline === null) i++;
        break;
      case "--fold-interval":
        opts.foldIntervalMinutes = Number(inline ?? take(i));
        if (inline === null) i++;
        break;
      case "--container":
        opts.container = inline ?? take(i);
        if (inline === null) i++;
        break;
      default:
        // Unknown options are a usage error, never ignored: a typo in a check that decides
        // "is this database healthy" must not silently run a different check.
        throw new Error(`unknown option ${arg}`);
    }
  }
  return opts;
}

/** What the vector store claims about itself, and what its bytes actually say. */
interface VectorShape {
  total: number;
  embedded: number;
  orphans: number;
  meta: { provider: string; model: string; dimensions: number } | null;
  /** Width declared in the vec0 table's own DDL — what inserts and queries must match. */
  declaredDimensions: number | null;
  /** Width derived from the chunk blob, independent of both the DDL and the metadata. */
  blobDimensions: number | null;
  blobError: string | null;
}

/**
 * Vector coverage, and whether the vectors are the ones the store thinks they are.
 *
 * Reads `l1_vec_rowids` rather than the vec0 virtual table: the latter needs the
 * sqlite-vec extension loaded, which this read-only script deliberately does not do
 * ("no such module: vec0"). The rowids table is ordinary SQLite and is written by the
 * same insert that writes the vectors, so counting it is counting the vectors.
 *
 * The width checks exist because a count alone cannot tell "859 vectors" from "859
 * vectors of the wrong shape". Two independent sources are compared against
 * `embedding_meta`:
 *
 *   - the vec0 DDL (`embedding float[1024] ...`), which is what inserts and queries are
 *     validated against;
 *   - the chunk blob, which is what is actually stored: vec0 keeps a dense float32 blob of
 *     `slots × dimensions × 4` bytes, so `dimensions = bytes / (chunk rows × slots × 4)`.
 *
 * Measured on production both read 1024, matching `embedding_meta`. A disagreement means
 * the metadata was rewritten without re-embedding, or the tables were rebuilt at one width
 * and filled at another — both leave a full count with unusable vectors.
 *
 * A store with a `l1_vec` table but no rows reports `embedded: 0` — "every vector is
 * gone" is exactly the state that has to be reportable, not a reason to skip. `null` is
 * reserved for a database with no vector store at all (keyword-only deployments).
 */
function vectorShape(db: DatabaseSync): VectorShape | null {
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'l1_vec'").get() as
    | { sql?: string }
    | undefined;
  if (!ddl) return null;
  const total = (db.prepare("SELECT COUNT(*) AS c FROM l1_records").get() as unknown as { c: number }).c;

  let embedded = 0;
  let orphans = 0;
  try {
    const row = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM l1_vec_rowids v
              WHERE EXISTS (SELECT 1 FROM l1_records r WHERE r.record_id = v.id)) AS embedded,
           (SELECT COUNT(*) FROM l1_vec_rowids v
              WHERE NOT EXISTS (SELECT 1 FROM l1_records r WHERE r.record_id = v.id)) AS orphans`,
      )
      .get() as unknown as { embedded: number; orphans: number };
    embedded = row.embedded;
    orphans = row.orphans;
  } catch {
    // No rowids table: a store that never held a vector. Report zero, not SKIP — that is
    // exactly the "provider changed and nobody reindexed" shape.
    embedded = 0;
  }

  let meta: VectorShape["meta"] = null;
  try {
    const row = db
      .prepare("SELECT value FROM embedding_meta WHERE key = 'embedding_provider_info'")
      .get() as unknown as { value: string } | undefined;
    if (row?.value) {
      const parsed = JSON.parse(row.value) as { provider?: string; model?: string; dimensions?: number };
      if (typeof parsed.dimensions === "number") {
        meta = { provider: parsed.provider ?? "", model: parsed.model ?? "", dimensions: parsed.dimensions };
      }
    }
  } catch {
    meta = null;
  }

  const declaredMatch = /\[\s*(\d+)\s*\]/.exec(ddl.sql ?? "");
  const declaredDimensions = declaredMatch ? Number(declaredMatch[1]) : null;

  let blobDimensions: number | null = null;
  let blobError: string | null = null;
  try {
    const chunks = db
      .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(vectors)), 0) AS bytes FROM l1_vec_vector_chunks00")
      .get() as unknown as { c: number; bytes: number };
    const slots = db.prepare("SELECT COALESCE(SUM(size), 0) AS s FROM l1_vec_chunks").get() as unknown as { s: number };
    if (chunks.c > 0 && slots.s > 0 && chunks.bytes > 0) {
      // float32 per component, 4 bytes; vec0 pads every chunk to `size` slots.
      const perChunk = chunks.bytes / chunks.c / slots.s / 4;
      blobDimensions = Math.round(perChunk) === perChunk ? perChunk : null;
      if (blobDimensions === null) blobError = `width is not a whole number (${perChunk.toFixed(3)})`;
    }
  } catch (err) {
    blobError = err instanceof Error ? err.message : String(err);
  }

  return { total, embedded, orphans, meta, declaredDimensions, blobDimensions, blobError };
}

/**
 * Read one stored vector back out of vec0's shadow tables, without the extension.
 *
 * The same trick `src/coverage.ts` uses: `l1_vec_vector_chunks00` is a dense float32 blob and
 * `l1_vec_rowids` gives each id's chunk and offset into it. `db-integrity.ts` and the probes
 * only ever need counts; this needs the actual numbers, because the question is whether a
 * stored vector resembles what the configured model produces today.
 *
 * Returns `null` when the id has no vector or the offset points past the blob, which is a
 * fact about the store rather than an error.
 */
function readStoredVector(db: DatabaseSync, recordId: string, dimensions: number): Float32Array | null {
  let row: { chunk_id: number; chunk_offset: number } | undefined;
  try {
    row = db
      .prepare("SELECT chunk_id, chunk_offset FROM l1_vec_rowids WHERE id = ?")
      .get(recordId) as unknown as { chunk_id: number; chunk_offset: number } | undefined;
  } catch {
    // A rowids table without `chunk_offset` is a layout this check does not understand. That is
    // a fact to report, not a reason to kill the whole health check with a stack trace — which
    // is exactly what happened the first time, on a fixture whose rowids table had no offset.
    return null;
  }
  if (!row) return null;
  const chunk = db
    .prepare("SELECT vectors FROM l1_vec_vector_chunks00 WHERE rowid = ?")
    .get(Number(row.chunk_id)) as unknown as { vectors: Uint8Array } | undefined;
  if (!chunk) return null;
  const bytesPerVector = dimensions * 4;
  const offset = Number(row.chunk_offset) * bytesPerVector;
  const blob = chunk.vectors;
  if (offset + bytesPerVector > blob.byteLength) return null;
  const copy = blob.buffer.slice(blob.byteOffset + offset, blob.byteOffset + offset + bytesPerVector);
  return new Float32Array(copy);
}

function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Call an OpenAI-compatible `/embeddings` endpoint. Throws with the provider's message. */
async function embedRemote(opts: HealthOptions, text: string): Promise<Float32Array> {
  const base = (opts.baseUrl as string).replace(/\/+$/, "");
  const response = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${opts.apiKey}` },
    body: JSON.stringify({ model: opts.model, input: text }),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${await response.text()}`);
  }
  const body = (await response.json()) as { data?: Array<{ embedding?: number[] }> };
  const embedding = body.data?.[0]?.embedding;
  if (!Array.isArray(embedding) || embedding.length === 0) {
    throw new Error("response had no embedding array");
  }
  return Float32Array.from(embedding);
}

/**
 * Sample stored vectors and check they are the ones the current model would produce.
 *
 * This is the check that answers the question `vectorShape` explicitly cannot: width says the
 * arithmetic will line up, not that the numbers came from this provider. A vector table filled
 * by a different model at the same width passes every structural check and returns nonsense.
 *
 * The threshold is a cosine floor, not equality: a re-embed of the same text through a live
 * service is deterministic for the model but the point of the check is to catch a *different*
 * model, and unrelated texts sit near 0 while the same model sits near 1. 0.9 is therefore a
 * wide margin on both sides rather than a tuned value.
 */
async function verifyVectorContent(
  db: DatabaseSync,
  opts: HealthOptions,
): Promise<{ status: Status; value: string; detail: string }> {
  if (!opts.verifyVectors) return { status: "SKIP", value: "n/a", detail: "not requested (--verify-vectors)" };
  if (!opts.baseUrl || !opts.model) {
    return {
      status: "WARN",
      value: "n/a",
      detail: "--verify-vectors needs --base-url and --model; nothing was compared",
    };
  }
  const dimensions =
    opts.dimensions ??
    ((): number | null => {
      const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'l1_vec'").get() as
        | { sql?: string }
        | undefined;
      const match = /\[\s*(\d+)\s*\]/.exec(ddl?.sql ?? "");
      return match ? Number(match[1]) : null;
    })();
  if (!dimensions) {
    return { status: "WARN", value: "n/a", detail: "cannot determine the vector width; pass --dimensions" };
  }

  const rows = db
    .prepare(
      `SELECT r.record_id, r.content FROM l1_records r
         JOIN l1_vec_rowids v ON v.id = r.record_id
        WHERE r.content IS NOT NULL AND LENGTH(r.content) > 0
        ORDER BY r.record_id
        LIMIT ?`,
    )
    .all(opts.sampleSize) as unknown as Array<{ record_id: string; content: string }>;
  if (rows.length === 0) return { status: "SKIP", value: "n/a", detail: "no records with vectors to sample" };

  const scores: number[] = [];
  const failures: string[] = [];
  for (const row of rows) {
    const stored = readStoredVector(db, row.record_id, dimensions);
    if (!stored) {
      failures.push(`${row.record_id}: vector not readable`);
      continue;
    }
    try {
      const fresh = await embedRemote(opts, row.content);
      if (fresh.length !== dimensions) {
        failures.push(`${row.record_id}: endpoint returned ${fresh.length}d, table is ${dimensions}d`);
        continue;
      }
      scores.push(cosine(stored, fresh));
    } catch (err) {
      return {
        status: "WARN",
        value: "n/a",
        detail: `embedding endpoint unreachable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (scores.length === 0) {
    return { status: "FAIL", value: "0 samples", detail: failures.join("; ") || "no comparable samples" };
  }
  const min = Math.min(...scores);
  const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length;
  const bad = scores.filter((value) => value < opts.minCosine).length;
  return {
    status: bad > 0 ? "FAIL" : "OK",
    value: `${scores.length} sample(s)`,
    detail:
      `cosine min ${min.toFixed(4)} mean ${mean.toFixed(4)} vs ${opts.model}/${dimensions}d ` +
      `(floor ${opts.minCosine}); ${bad} below the floor` +
      (failures.length > 0 ? `; ${failures.join("; ")}` : ""),
  };
}

/**
 * How much evidence is sitting in the access log, unfolded, and how long the oldest of it has
 * been waiting.
 *
 * Reads the file rather than the database, because the whole point is the gap between the
 * two: the log grows on every search and only a `fold` moves it into `access_count`. Returns
 * `null` when the file cannot be read, which the caller reports as SKIP rather than as a
 * clean bill of health — "I could not look" and "there is nothing there" are different.
 *
 * `oldestAt` is the whole reason this returns more than a count. Measured 2026-11-25: a line
 * written at 01:03 was still unfolded at 17:25 — 16h22m of a schedule that runs hourly. The
 * check reported `1 lines WARN`, which is the same line it prints for a log written one second
 * ago. The count answers "is there work"; the age answers "is the worker running", and only
 * the second one can tell a healthy backlog from a dead schedule.
 */
function readPendingLog(logPath: string): { lines: number; recordIds: string[]; oldestAt: string | null } | null {
  let raw: string;
  try {
    raw = readFileSync(logPath, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split("\n").filter((l) => l.trim().length > 0);
  const ids = new Set<string>();
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as { hits?: string[]; at?: string };
      for (const id of parsed.hits ?? []) ids.add(id);
      // `at` is written by `appendRecall`; a line without one is a line this check cannot age,
      // which is not the same as a fresh line and must not be averaged in as one.
      if (typeof parsed.at === "string") {
        const ms = Date.parse(parsed.at);
        if (!Number.isNaN(ms) && ms < oldestMs) oldestMs = ms;
      }
    } catch {
      // A torn final line is expected when the process died mid-append, and a line this
      // check cannot parse is one `fold` would skip too. Counting it as a line but not as
      // a record keeps the two numbers honest about different things.
    }
  }
  return {
    lines: lines.length,
    recordIds: [...ids],
    oldestAt: Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null,
  };
}

/** "16h", "2d", "3m" — short enough for a value column that is right-aligned to 8 chars. */
function shortAge(fromIso: string, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - Date.parse(fromIso)) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

async function main(): Promise<void> {
  let opts: HealthOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
  const dbPath = opts.dbPath;
  if (!dbPath) {
    process.stderr.write(
      "usage: node scripts/healthcheck.ts --db <path> [--log <access log>] " +
        "[--fold-task <name>] [--container <name>] " +
        "[--verify-vectors --base-url <url> --model <name>]\n",
    );
    process.exit(2);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const migrated = !!db
      .prepare("SELECT name FROM sqlite_master WHERE name = 'forgetting_runs'")
      .get();

    // "Persistent" is judged from the run history, not from one snapshot: a fresh
    // deployment legitimately has zero coverage for a while, and warning on that is how
    // a metric gets muted on day one and never looked at again.
    //
    // Rollback runs are excluded from all three uses of this list. A rollback writes its
    // own `forgetting_runs` row with `archived = 0, retired = 0` plus a `forgetting_audit`
    // row with `action = 'rollback'`; counting them made the latest run read "1 audit row
    // for 0 evictions" and FAIL — a false positive found on the production database on
    // 2026-11-07 right after a rollback was drilled. All three uses are about the policy
    // being applied (eviction rate, audit backing the counters, "three runs is a trend"),
    // and a rollback is none of those.
    const runs = migrated
      ? (db
          .prepare(
            "SELECT run_id, started_at, total, archived, retired, pinned, status FROM forgetting_runs WHERE mode = 'apply' ORDER BY started_at DESC LIMIT 10",
          )
          .all() as unknown as RunRow[])
      : [];
    const latest = runs[0];

    const records = loadRecords(dbPath);
    const checks: Check[] = [];

    // 1. Coverage: the share of records carrying any access evidence. Below the gate the
    //    decay term is inert, which is a legitimate cold start — but only for a while.
    //
    //    This used to be SKIPped until three apply runs existed, on the theory that coverage
    //    is only meaningful as a trend. That was wrong and it hid the whole problem: on
    //    2026-11-23 production reported `coverage 0.2% SKIP` with a single historical run,
    //    while that same 0.2% was the reason the planner could not evict anything. A trend
    //    needs history; the current value does not.
    //
    //    The status stays OK even when the gate is shut, and that is deliberate: a corpus
    //    nobody has searched yet has 0% coverage and is not broken. Making this a WARN would
    //    fire on every fresh deployment and teach operators to ignore the line. What IS a
    //    fault is having the evidence on disk and not folded into the counters, and that is
    //    `pendingAccessLog` below — one WARN naming one fixable cause beats two that overlap.
    const coverage = trackingCoverage(records);
    const gateOpen = coverage >= DEFAULT_DECAY.minTrackingCoverage;
    checks.push({
      name: "coverage",
      status: "OK",
      value: `${(coverage * 100).toFixed(1)}%`,
      detail:
        `threshold ${(DEFAULT_DECAY.minTrackingCoverage * 100).toFixed(0)}%; ` +
        (gateOpen
          ? "the decay gate is open"
          : "gate SHUT — eviction scores ignore age, so the floor sits at importance alone"),
    });

    // 1b. Gate headroom: the distance to the line, in records rather than percent.
    //
    //     A percentage answers "is the gate open"; it does not answer "for how much longer".
    //     On 2026-11-23 production sat at 2 tracked of 927 — "0.2%" reads as nowhere near,
    //     when folding the outstanding log would put it at 10.2% and open the gate. The
    //     number that decides a fold-or-not decision is the count, not the ratio.
    //
    //     Also OK by design: with the full-corpus gate kept (the decision in
    //     docs/guides/衰减与淘汰的门-2026-11-23.md) an inert policy on a cold corpus is the
    //     intended behaviour. The line exists so the state is visible, not so it pages anyone.
    const trackedCount = records.filter(hasAccessSignal).length;
    const opensAt = Math.ceil(DEFAULT_DECAY.minTrackingCoverage * records.length);
    const closesAt =
      DEFAULT_DECAY.minTrackingCoverage > 0 ? Math.floor(trackedCount / DEFAULT_DECAY.minTrackingCoverage) : null;
    // The value column carries whichever number is actionable from where the gate is now:
    // while shut, how many more tracked records it takes to open; while open, how many more
    // records the corpus can absorb before it shuts again. Reporting both at once would make
    // the column read "0 left" on a corpus that is 91 records from flipping.
    checks.push({
      name: "gateHeadroom",
      status: "OK",
      value:
        records.length === 0
          ? "n/a"
          : gateOpen
            ? closesAt === null
              ? "n/a"
              : `${Math.max(0, closesAt - records.length)} left`
            : `needs ${Math.max(0, opensAt - trackedCount)}`,
      detail:
        records.length === 0
          ? "no records"
          : gateOpen
            ? `${trackedCount} tracked / ${records.length}; the gate re-closes once the corpus passes ${closesAt} record(s)`
            : `${trackedCount} tracked / ${records.length}; ${Math.max(0, opensAt - trackedCount)} more tracked record(s) would open it`,
    });

    // 1c. Pending access log: evidence that exists on disk and has not reached the counters.
    //
    //     This is the check that names the actual production state: the log grows, nothing
    //     folds it, so `coverage` stays flat no matter how many searches happen. Optional
    //     because the log is not part of the database and cannot be found from `--db` alone;
    //     the line is printed either way so a missing line never has to be interpreted.
    if (!opts.logPath) {
      checks.push({
        name: "pendingAccessLog",
        status: "SKIP",
        value: "n/a",
        detail: "not requested (--log <path>)",
      });
    } else {
      const pending = readPendingLog(opts.logPath);
      if (!pending) {
        checks.push({
          name: "pendingAccessLog",
          status: "SKIP",
          value: "n/a",
          detail: `no readable access log at ${opts.logPath}`,
        });
      } else if (pending.lines === 0) {
        checks.push({
          name: "pendingAccessLog",
          status: "OK",
          value: "0 lines",
          detail: "the log is empty; nothing is waiting for a fold",
        });
      } else {
        const tracked = new Set(records.filter(hasAccessSignal).map((r) => r.record_id));
        const known = new Set(records.map((r) => r.record_id));
        const fresh = pending.recordIds.filter((id) => known.has(id) && !tracked.has(id)).length;
        const after = records.length > 0 ? (tracked.size + fresh) / records.length : 0;
        // The age of the oldest line is what separates "a fold is due" from "the folder is
        // dead". `--fold-interval` is the intent; three intervals of grace means one missed
        // tick is not a fault, and a schedule that has not drained anything for three is.
        const staleAfterMinutes = 3 * opts.foldIntervalMinutes;
        const ageMinutes =
          pending.oldestAt === null ? null : Math.round((Date.now() - Date.parse(pending.oldestAt)) / 60_000);
        const stale = ageMinutes !== null && ageMinutes > staleAfterMinutes;
        checks.push({
          name: "pendingAccessLog",
          status: "WARN",
          value: pending.oldestAt === null ? `${pending.lines} lines` : shortAge(pending.oldestAt, new Date()),
          detail:
            `${pending.lines} line(s), ${pending.recordIds.length} distinct record(s), ` +
            `${fresh} of them still untracked; folding would move coverage to ${(after * 100).toFixed(1)}% ` +
            (after >= DEFAULT_DECAY.minTrackingCoverage ? "(gate would open)" : "(gate would stay shut)") +
            (pending.oldestAt === null
              ? "; no line carries an `at`, so the backlog cannot be aged"
              : stale
                ? `; the oldest line has waited ${ageMinutes} minute(s) against a ` +
                  `${opts.foldIntervalMinutes}-minute fold schedule — the fold is not keeping up`
                : `; oldest line is ${ageMinutes} minute(s) old, within the ${staleAfterMinutes}-minute budget`),
        });
      }
    }

    // 1d. The container everything above depends on: is it running at all?
    //
    //     `foldSchedule` below can only say "the tick exited 2". Exit 2 is a shared code — usage
    //     error, missing mount, container down — so a reader of that line cannot tell a broken
    //     schedule from a service that is simply off. Measured 2026-12-03: four consecutive ticks
    //     (17:16–20:16) exited 2 and every one of them was the second case; the containers had
    //     been stopped since the 16:46 reboot because Docker Desktop's logon autostart is off
    //     (`StartupApproved\Run\Docker Desktop` first byte 03, `settings-store.json`
    //     `AutoStart=false`). Finding that took comparing boot events against `LastRunTime`.
    //
    //     Optional (`--container`), for the same reason `--fold-task` is: a fixture database and a
    //     host with no Docker are legitimate states, and a default here would turn "this
    //     deployment has no container" into a FAIL everywhere the check is run. Naming the
    //     container is the statement that its liveness is part of this deployment's health.
    const stackProbe = opts.container ? probeStack(opts.container) : null;
    if (!opts.container) {
      checks.push({
        name: "memoryStack",
        status: "SKIP",
        value: "n/a",
        detail: "not requested (--container <name>)",
      });
    } else {
      const stackVerdict = judgeMemoryStack(stackProbe, {
        container: opts.container,
        unavailable: `could not ask Docker about ${opts.container} (docker not on PATH, or the name is not a container name)`,
      });
      checks.push({ name: "memoryStack", ...stackVerdict });
    }

    // 1e. The scheduled fold: is the thing that drains 1c actually running?
    //
    //     This is the check the 2026-11-25 incident earned. `fold` had been scheduled hourly
    //     for 42 hours and folded nothing: the containers were created with `--restart no` so a
    //     reboot left `tdai-memory-core` down, and every tick exited 2 on "container is not
    //     running". Nothing said so -- the scheduler keeps one `LastTaskResult`, the next tick
    //     overwrote it with 0 the moment the container came back, and the operational log is off
    //     by default. A shadow of it survived only as a log line that had waited 16h22m, and
    //     reading that required subtracting two timestamps by hand.
    //
    //     Optional (`--fold-task`), for the reason given on the option: on a fixture database or
    //     a host that never scheduled a fold, "no task" is the correct state, not a failure.
    //     The line is printed either way so its absence never has to be interpreted.
    if (!opts.foldTask) {
      checks.push({
        name: "foldSchedule",
        status: "SKIP",
        value: "n/a",
        detail: "not requested (--fold-task <name>)",
      });
    } else {
      const info = queryTaskInfo(opts.foldTask);
      const verdict = judgeFoldSchedule(info, {
        now: new Date(),
        everyMinutes: opts.foldIntervalMinutes,
        taskName: opts.foldTask,
        // The probe's answer, not a second probe: two `docker inspect` calls can disagree when the
        // container starts between them, and one cause must not produce two FAILs. `null` when the
        // caller named no container — a blind spot, which must not soften this judgement.
        stack: stackProbe ? stackProbe.state : undefined,
        unavailable:
          process.platform === "win32"
            ? `could not query task ${opts.foldTask} (PowerShell unavailable, or the name is not a plain task name)`
            : `scheduled tasks are only queried on Windows; run this check there`,
      });
      checks.push({ name: "foldSchedule", ...verdict });
    }

    // 2. Eviction rate of the most recent run. One spike is a WARN; a third of the live
    //    corpus in one pass is a misconfigured threshold, not a busy week.
    //
    //    A plan that only saw a handful of records cannot produce a rate worth reading:
    //    "1 of 1 archived" is 100% and means nothing. The floor is `minRetain`, the shipped
    //    constant the quota pass already uses for "this many records must survive" — a plan
    //    smaller than that is a surgical, hand-built plan (a drill, a single-record fix),
    //    not a policy run. Found the hard way: the 2026-11-07 production drill wrote a
    //    one-record plan and this check reported 100% FAIL on a healthy database.
    const EVICTION_RATE_MIN_PLAN = DEFAULT_EVICTION.minRetain;
    const evictionRate =
      latest && latest.total > 0 ? (latest.archived + latest.retired) / latest.total : 0;
    checks.push({
      name: "evictionRate",
      status: !latest
        ? "SKIP"
        : latest.total < EVICTION_RATE_MIN_PLAN
          ? "SKIP"
          : evictionRate > 0.3
            ? "FAIL"
            : evictionRate > 0.1
              ? "WARN"
              : "OK",
      value: latest ? `${(evictionRate * 100).toFixed(1)}%` : "n/a",
      detail: !latest
        ? "no runs recorded"
        : latest.total < EVICTION_RATE_MIN_PLAN
          ? `latest run ${latest.run_id} covered only ${latest.total} record(s); a rate needs at least ${EVICTION_RATE_MIN_PLAN} (minRetain)`
          : `latest run ${latest.run_id}: ${latest.archived} archived + ${latest.retired} retired of ${latest.total}; warn >10%, fail >30%`,
    });

    // 3. Pin integrity: a hard pin outside `active` is a hard invariant violation. There
    //    is no threshold here — the count must be zero.
    const hardPins = applyPins(records).filter((r) => r.pinned && r.pin_kind === "hard");
    const brokenPins = hardPins.filter((r) => (r.state ?? "active") !== "active");
    checks.push({
      name: "pinIntact",
      status: brokenPins.length > 0 ? "FAIL" : "OK",
      value: String(brokenPins.length),
      detail:
        brokenPins.length > 0
          ? `hard pins outside active: ${brokenPins
              .slice(0, 5)
              .map((r) => `${r.record_id}(${r.state})`)
              .join(", ")}${brokenPins.length > 5 ? " ..." : ""}`
          : `${hardPins.length} hard pin(s), all active`,
    });

    // 4. Audit completeness: the run row claims a count, the audit table must back it up.
    //    A gap means the audit trail is no longer a complete record, and the audit is this
    //    project's only correction mechanism.
    let auditRows = 0;
    if (latest) {
      try {
        const row = db
          .prepare("SELECT COUNT(*) AS c FROM forgetting_audit WHERE run_id = ?")
          .get(latest.run_id) as unknown as { c: number } | undefined;
        auditRows = row?.c ?? 0;
      } catch {
        auditRows = -1;
      }
    }
    const expected = latest ? latest.archived + latest.retired : 0;
    checks.push({
      name: "auditGaps",
      status: !latest ? "SKIP" : auditRows !== expected ? "FAIL" : "OK",
      value: latest ? `${auditRows} / ${expected}` : "n/a",
      detail: latest
        ? auditRows === -1
          ? "forgetting_audit table missing"
          : `audit rows for ${latest.run_id} vs archived+retired in forgetting_runs`
        : "no runs recorded",
    });

    // 5. Vector coverage: records that actually have a vector, against the record count.
    //    This is the check that would have caught the 2026-11-07 incident on its own: the
    //    provider changed, `init()` dropped the tables, `/health` stayed green, and the
    //    vector channel answered nothing (`[hybrid-vec] Vector search returned 0
    //    candidates`) while FTS kept serving. Only a count against the corpus sees it.
    //
    //    FAIL, not WARN, when nothing is embedded: an empty vector channel is not a
    //    degraded mode the product reports, it is a silent loss of half the retrieval
    //    substrate. Partial coverage is a WARN — records arrive faster than they are
    //    embedded in normal operation, and that is not an incident.
    const vec = vectorShape(db);
    if (vec === null) {
      checks.push({
        name: "vectorCoverage",
        status: "SKIP",
        value: "n/a",
        detail: "no vector store in this database (keyword-only deployment)",
      });
      // Printed even when it cannot be judged, so the check list has the same shape on every
      // database. A missing line is ambiguous: it could mean "not applicable" or "the script
      // no longer knows how to look", and a reader cannot tell those apart.
      checks.push({
        name: "vectorShape",
        status: "SKIP",
        value: "n/a",
        detail: "no vector store in this database (keyword-only deployment)",
      });
      // Same reason as the two lines above: every database prints the same set of check names,
      // so "this line is missing" never has to be interpreted.
      checks.push({
        name: "vectorContent",
        status: "SKIP",
        value: "n/a",
        detail: "no vector store in this database (keyword-only deployment)",
      });
    } else {
      const share = vec.total > 0 ? vec.embedded / vec.total : 0;
      const status: Status =
        vec.total === 0 ? "SKIP" : vec.embedded === 0 ? "FAIL" : share < 0.9 ? "WARN" : "OK";
      checks.push({
        name: "vectorCoverage",
        status,
        value: `${vec.embedded} / ${vec.total}`,
        detail:
          vec.total === 0
            ? "no records, nothing to embed"
            : vec.embedded === 0
              ? `vector channel is EMPTY while ${vec.total} record(s) exist — run scripts/reindex-vectors.ts` +
                (vec.orphans > 0 ? `; ${vec.orphans} orphan rowid(s)` : "")
              : `${(share * 100).toFixed(1)}% embedded (${vec.orphans} orphan rowid(s) ignored); under 90% is a WARN`,
      });

      // 6. Vector shape: two independent sources against what the store claims. A full count
      //    with the wrong width is the failure a count cannot see: reindex at one dimension,
      //    reconfigure to another, and every row is present while every search misses. The
      //    vec0 DDL is what inserts and queries are validated against; the chunk blob is what
      //    is actually stored; `embedding_meta` is what the gateway believes. All three have
      //    to say the same number. Layout is documented on `vectorShape`.
      const blobWidth = vec.blobDimensions;
      const declaredWidth = vec.declaredDimensions;
      const claimed = vec.meta?.dimensions ?? null;
      const label = vec.meta ? `${vec.meta.provider}/${vec.meta.model}/${vec.meta.dimensions}d` : "no metadata";
      let shapeStatus: Status;
      let shapeValue: string;
      let shapeDetail: string;
      if (vec.embedded === 0) {
        shapeStatus = "SKIP";
        shapeValue = "n/a";
        shapeDetail = "no vectors to check";
      } else if (declaredWidth !== null && blobWidth !== null && declaredWidth !== blobWidth) {
        // The table declares one width and the stored bytes are another: the table was
        // rebuilt after the vectors were written, so the vectors are now garbage of the
        // wrong length. No configuration change fixes this; it needs a reindex.
        shapeStatus = "FAIL";
        shapeValue = `${declaredWidth}d ≠ ${blobWidth}d`;
        shapeDetail =
          `the vec0 table declares ${declaredWidth}d but the stored blob is ${blobWidth} wide — ` +
          `reconfigured without re-embedding`;
      } else if (blobWidth === null) {
        shapeStatus = "WARN";
        shapeValue = declaredWidth === null ? "unknown" : `${declaredWidth}d`;
        shapeDetail = `cannot derive vector width from the chunk blob${vec.blobError ? `: ${vec.blobError}` : ""}`;
      } else if (claimed === null) {
        shapeStatus = "WARN";
        shapeValue = `${blobWidth}d`;
        shapeDetail = `the stored vectors are ${blobWidth}d but embedding_meta is missing or unreadable`;
      } else if (claimed !== blobWidth) {
        shapeStatus = "FAIL";
        shapeValue = `${blobWidth}d ≠ ${claimed}d`;
        shapeDetail =
          `embedding_meta claims ${label} but the stored vectors are ${blobWidth}d wide — ` +
          `vector search will not match queries embedded at ${claimed}d`;
      } else {
        shapeStatus = "OK";
        shapeValue = `${blobWidth}d`;
        shapeDetail = `DDL, stored vectors and embedding_meta all agree: ${label}`;
      }
      checks.push({ name: "vectorShape", status: shapeStatus, value: shapeValue, detail: shapeDetail });

      // 7. Vector content: are the stored numbers the ones this model produces? `vectorShape`
      //    deliberately stops at width. This step re-embeds a sample and compares, so it only
      //    runs when asked — it needs a provider and it is not offline. See
      //    `verifyVectorContent` for why the floor is a cosine and not an equality check.
      const content = await verifyVectorContent(db, opts);
      checks.push({ name: "vectorContent", status: content.status, value: content.value, detail: content.detail });
    }

    // ── Render ──
    const lines = [`healthcheck  ${dbPath}`, `records      ${records.length}`, ""];
    const width = Math.max(...checks.map((c) => c.name.length));
    for (const check of checks) {
      lines.push(`  ${check.name.padEnd(width)}  ${check.value.padStart(8)}  ${check.status.padEnd(4)}  ${check.detail}`);
    }

    const fails = checks.filter((c) => c.status === "FAIL");
    const warns = checks.filter((c) => c.status === "WARN");
    lines.push("");
    if (fails.length > 0) {
      lines.push(`${fails.length} FAIL, ${warns.length} WARN: ${fails.map((c) => c.name).join(", ")}`);
    } else if (warns.length > 0) {
      lines.push(`0 FAIL, ${warns.length} WARN: ${warns.map((c) => c.name).join(", ")}`);
    } else {
      lines.push("all checks OK");
    }
    process.stdout.write(lines.join("\n") + "\n");

    // 0 = healthy (warnings included: a warning is a signal to look, not a failure of the
    // check itself), 1 = at least one FAIL. A scheduler only needs the exit code.
    //
    // `exitCode` rather than `exit()`: with `--verify-vectors` this function has awaited
    // `fetch`, and on Windows calling `process.exit()` with a keep-alive socket still open
    // trips a libuv assertion (`!(handle->flags & UV_HANDLE_CLOSING)`) and the process dies
    // with a nonsense exit code instead of 1. Setting the code and letting the event loop
    // drain avoids touching the handle at all.
    process.exitCode = fails.length > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

void main();
