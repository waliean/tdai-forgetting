/**
 * Re-embed every L1 and L0 text into the vector store.
 *
 * Why this exists: the container detects that its embedding provider changed — it drops
 * the vector tables and reports `needsReindex: true` — but nothing acts on that flag.
 * `reindexAll()` is defined on the store and has no caller anywhere in the product, so
 * after a provider switch the vector channel stays empty and recall silently falls back
 * to FTS. The only previous way to fill it was a one-off script from 2026-09-16 that
 * hardcodes bge-m3 and a volume layout that no longer exists.
 *
 * This tool is the missing caller. It loads the *shipped* `VectorStore` from the
 * application tree rather than reimplementing the schema, so the vec0 tables, the
 * provider-drift rule and `reindexAll()`'s per-row transactions are the ones the gateway
 * uses. Nothing here knows what a vector column looks like.
 *
 * The import is dynamic and the app root is a parameter because the tool lives outside
 * that tree: in the image the app is at `/app`, on a workstation it is a patched
 * worktree. A static import would hard-code one of those and rot.
 *
 * Stop the gateway first — the store opens the database for writing.
 *
 *   docker stop tdai-memory-core
 *   docker run --rm --add-host=host.docker.internal:host-gateway \
 *     -v "E:/dsh-data/tdai-data/core:/data/tdai-memory" \
 *     -v "E:/tdai-forgetting:/tools:ro" \
 *     agentmemory/memory-core:forgetting \
 *     node --import /app/node_modules/tsx/dist/loader.mjs /tools/scripts/reindex-vectors.ts \
 *       --db /data/tdai-memory/vectors.db --app-root /app \
 *       --base-url http://host.docker.internal:11434/v1 \
 *       --model mxbai-embed-large --dimensions 1024
 *   docker start tdai-memory-core
 *
 * Flags:
 *   --db <path>         vectors.db (required)
 *   --app-root <dir>    application tree with src/core/store (default /app)
 *   --base-url <url>    OpenAI-compatible embeddings endpoint (required)
 *   --model <name>      embedding model (required)
 *   --dimensions <n>    vector width; must match the model (required)
 *   --api-key <key>     default "ollama" (Ollama ignores it, OpenAI does not)
 *   --recreate          drop and re-create the vector tables first. Needed when the
 *                       dimensions changed — without it vec0 keeps the old width and
 *                       every insert fails. Harmful otherwise: it discards vectors
 *                       that still work.
 *   --dry-run           report only; opens read-only, writes nothing
 *
 * Exit codes: 0 ok, 1 usage, 2 database not usable, 3 embedding provider unreachable,
 * 4 every row failed, 5 partial (some rows skipped).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const EXIT_OK = 0;
const EXIT_USAGE = 1;
const EXIT_DB = 2;
const EXIT_PROVIDER = 3;
const EXIT_ALL_FAILED = 4;
const EXIT_PARTIAL = 5;

/** The slice of `VectorStore` this tool uses. Declared here so nothing is imported statically. */
interface ReindexableStore {
  init(providerInfo?: { provider: string; model: string }): Promise<{ needsReindex: boolean; reason?: string } | undefined>;
  isDegraded(): boolean;
  reindexAll(
    embedFn: (text: string) => Promise<Float32Array>,
    onProgress?: (done: number, total: number, layer: "L1" | "L0") => void,
  ): Promise<{ l1Count: number; l0Count: number }>;
}

interface StoreModule {
  VectorStore: new (dbPath: string, dimensions: number, logger?: unknown) => ReindexableStore;
}

interface EmbeddingModule {
  createEmbeddingService(config: Record<string, unknown>, logger?: unknown): {
    embed(text: string): Promise<Float32Array>;
  };
}

interface Options {
  dbPath: string;
  appRoot: string;
  baseUrl: string;
  model: string;
  dimensions: number;
  apiKey: string;
  dryRun: boolean;
  recreate: boolean;
}

function fail(code: number, message: string): number {
  console.error(`error: ${message}`);
  return code;
}

const STRING_FLAGS = new Set(["--db", "--app-root", "--base-url", "--model", "--dimensions", "--api-key"]);

function parseArgs(argv: string[]): Options | number {
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--dry-run" || arg === "--recreate") {
      flags.add(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) {
      const key = arg.slice(0, eq);
      if (!STRING_FLAGS.has(key)) return fail(EXIT_USAGE, `unknown option ${key}`);
      values.set(key, arg.slice(eq + 1));
      continue;
    }
    // Unknown options are a usage error, never ignored: a typo in a destructive tool
    // must not silently change what it operates on.
    if (!STRING_FLAGS.has(arg)) return fail(EXIT_USAGE, `unknown option ${arg}`);
    const next = argv[i + 1];
    if (next === undefined) return fail(EXIT_USAGE, `${arg} needs a value`);
    values.set(arg, next);
    i++;
  }

  const dbPath = values.get("--db");
  const baseUrl = values.get("--base-url");
  const model = values.get("--model");
  const dimsRaw = values.get("--dimensions");
  if (!dbPath || !baseUrl || !model || !dimsRaw) {
    return fail(EXIT_USAGE, "--db, --base-url, --model and --dimensions are required");
  }
  const dimensions = Number(dimsRaw);
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    return fail(EXIT_USAGE, `--dimensions must be a positive integer, got ${dimsRaw}`);
  }

  return {
    dbPath,
    appRoot: values.get("--app-root") ?? "/app",
    baseUrl,
    model,
    dimensions,
    apiKey: values.get("--api-key") ?? "ollama",
    dryRun: flags.has("--dry-run"),
    recreate: flags.has("--recreate"),
  };
}

interface Snapshot {
  meta: { provider?: string; model?: string; dimensions?: number } | null;
  l1: number;
  l0: number;
  vectors: number;
}

/** Read what the database says about itself, in plain SQL — no store, no writes. */
function describe(dbPath: string): Snapshot | null {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return null;
  }
  try {
    let meta: Snapshot["meta"] = null;
    try {
      const row = db.prepare("SELECT value FROM embedding_meta WHERE key = 'embedding_provider_info'").get() as
        | { value: string }
        | undefined;
      if (row) meta = JSON.parse(row.value) as Snapshot["meta"];
    } catch {
      meta = null;
    }
    const count = (table: string): number => {
      try {
        return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
      } catch {
        return 0;
      }
    };
    let vectors = 0;
    try {
      vectors = (db.prepare("SELECT COUNT(*) AS c FROM l1_vec_rowids").get() as { c: number }).c;
    } catch {
      vectors = 0;
    }
    return { meta, l1: count("l1_records"), l0: count("l0_conversations"), vectors };
  } finally {
    db.close();
  }
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (typeof parsed === "number") return parsed;
  const opts = parsed;

  if (!existsSync(opts.dbPath)) return fail(EXIT_DB, `no such database: ${opts.dbPath}`);
  const storeEntry = join(opts.appRoot, "src", "core", "store", "sqlite", "memory-store.ts");
  const embeddingEntry = join(opts.appRoot, "src", "core", "store", "embedding.ts");
  const appTreePresent = existsSync(storeEntry) && existsSync(embeddingEntry);

  const before = describe(opts.dbPath);
  if (!before) return fail(EXIT_DB, `${opts.dbPath} is not a readable tdai database`);
  if (before.l1 === 0 && before.l0 === 0) return fail(EXIT_DB, `${opts.dbPath} has no L1 or L0 rows`);

  const dimsChanged = before.meta?.dimensions !== undefined && before.meta.dimensions !== opts.dimensions;
  const metaChanged = !before.meta || before.meta.model !== opts.model || dimsChanged;

  console.log(`db            ${opts.dbPath}`);
  console.log(`app           ${opts.appRoot}${appTreePresent ? "" : "  [NO APPLICATION TREE HERE]"}`);
  console.log(`rows          L1 ${before.l1}, L0 ${before.l0}`);
  console.log(`vectors now   ${before.vectors}`);
  console.log(
    `saved meta    ${before.meta ? `${before.meta.provider}/${before.meta.model}/${before.meta.dimensions}d` : "(none)"}`,
  );
  console.log(`target        ${opts.model}/${opts.dimensions}d at ${opts.baseUrl}`);
  console.log(`recreate      ${opts.recreate ? "yes (--recreate)" : dimsChanged ? "REQUIRED (dimensions differ)" : metaChanged ? "advisable (model differs)" : "not needed"}`);

  if (dimsChanged && !opts.recreate) {
    // vec0 fixes the width when the table is created; inserting a differently-sized
    // vector does not resize it, it fails per row. Saying so beats 859 identical warnings.
    return fail(
      EXIT_USAGE,
      `dimensions changed (${before.meta?.dimensions}d -> ${opts.dimensions}d): pass --recreate, ` +
        `or every insert keeps failing against tables built for the old width`,
    );
  }

  if (opts.dryRun) {
    console.log("");
    // The app tree is only needed to actually embed; a dry run over a database copy is
    // useful without it, so a missing tree is a warning here and a failure after.
    if (!appTreePresent) console.log(`warning: no application tree at ${opts.appRoot} (looked for ${storeEntry})`);
    console.log("dry run: nothing written");
    return EXIT_OK;
  }

  if (!appTreePresent) {
    return fail(EXIT_DB, `no application tree at ${opts.appRoot} (looked for ${storeEntry})`);
  }

  // Load the shipped code. tsx (already in the image) strips the types; the specifier
  // has to be a file URL because the app root is absolute and outside this package.
  const { VectorStore } = (await import(pathToFileURL(storeEntry).href)) as StoreModule;
  const { createEmbeddingService } = (await import(pathToFileURL(embeddingEntry).href)) as EmbeddingModule;

  const embedding = createEmbeddingService({
    provider: "openai",
    baseUrl: opts.baseUrl,
    apiKey: opts.apiKey,
    model: opts.model,
    dimensions: opts.dimensions,
    sendDimensions: true,
    timeoutMs: 60_000,
  });

  // Probe before touching the database: an unreachable endpoint should cost nothing.
  try {
    const probe = await embedding.embed("probe");
    if (probe.length !== opts.dimensions) {
      return fail(EXIT_PROVIDER, `provider returned ${probe.length} dimensions, expected ${opts.dimensions}`);
    }
    console.log(`probe         ok (${probe.length} dims)`);
  } catch (err) {
    return fail(EXIT_PROVIDER, `embedding provider unreachable: ${err instanceof Error ? err.message : String(err)}`);
  }

  // The store runs the same initSchema the gateway runs — which is how a missing
  // invalidation column would surface here, before a restart, rather than as a silently
  // degraded gateway later.
  //
  // --recreate is implemented by clearing the saved provider metadata: init() then sees
  // "no meta but existing rows" and drops the vector tables for safety, which is the
  // shipped rule rather than a second copy of it. Without this the flag would print
  // "yes" and do nothing whenever the model name had not changed.
  if (opts.recreate) {
    const writer = new DatabaseSync(opts.dbPath);
    try {
      writer.prepare("DELETE FROM embedding_meta WHERE key = 'embedding_provider_info'").run();
    } finally {
      writer.close();
    }
    console.log("recreate      cleared saved provider metadata so init() rebuilds the tables");
  }

  const store = new VectorStore(opts.dbPath, opts.dimensions, undefined);
  const init = await store.init({ provider: "openai", model: opts.model });
  if (store.isDegraded()) {
    return fail(EXIT_DB, `store entered degraded mode during init: ${init?.reason ?? "(no reason given)"}`);
  }
  console.log(
    `init          ok${init?.needsReindex ? ` (store asked for a reindex: ${init.reason ?? ""})` : ""}`,
  );

  let lastReport = 0;
  const started = Date.now();
  const result = await store.reindexAll(
    (text) => embedding.embed(text),
    (done, total, layer) => {
      const now = Date.now();
      if (now - lastReport < 1000 && done !== total) return;
      lastReport = now;
      const pct = total > 0 ? Math.round((done / total) * 100) : 100;
      console.log(`  ${layer} ${done}/${total} (${pct}%)`);
    },
  );

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const after = describe(opts.dbPath);
  const expected = before.l1 + before.l0;
  const embedded = result.l1Count + result.l0Count;

  console.log("");
  console.log(`reindexed     L1 ${result.l1Count}/${before.l1}, L0 ${result.l0Count}/${before.l0} in ${elapsed}s`);
  console.log(`vectors now   ${after?.vectors ?? "?"}`);
  console.log(
    `meta now      ${after?.meta ? `${after.meta.provider}/${after.meta.model}/${after.meta.dimensions}d` : "(none)"}`,
  );

  if (embedded === 0) return fail(EXIT_ALL_FAILED, "no row embedded; see the store warnings above");
  if (embedded < expected) {
    return fail(EXIT_PARTIAL, `${expected - embedded} row(s) skipped; see the store warnings above`);
  }
  return EXIT_OK;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    process.exitCode = 1;
  });
