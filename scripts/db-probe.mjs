/**
 * Read the database from inside a container, and say whether index and full scan agree.
 *
 * Runs inside the container (`docker exec` or `docker run`) so it exercises the container's
 * view of the file, which is the view that matters: a host process that wrote while the
 * container held the WAL may have left the container's connection pointing at stale pages.
 *
 * Plain JavaScript on purpose — the image has no TypeScript loader on PATH for `node file.ts`,
 * and these probes must run before anything from the repo is mounted.
 *
 *   docker exec <container> node /tmp/probe.mjs /data/tdai-memory/vectors.db
 */
import { DatabaseSync } from "node:sqlite";

const dbPath = process.argv[2] ?? "/data/tdai-memory/vectors.db";
const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  const indexed = db.prepare("SELECT state, COUNT(*) AS c FROM l1_records GROUP BY state").all();
  const scan = db.prepare("SELECT state, COUNT(*) AS c FROM l1_records NOT INDEXED GROUP BY state").all();
  const integrity = db.prepare("PRAGMA integrity_check").all();
  const quick = db.prepare("PRAGMA quick_check").all();
  let view = null;
  let viewError = null;
  try {
    view = db.prepare("SELECT COUNT(*) AS c FROM l1_recallable").get();
  } catch (err) {
    viewError = err instanceof Error ? err.message : String(err);
  }
  console.log("indexed   ", JSON.stringify(indexed));
  console.log("full scan ", JSON.stringify(scan));
  console.log("integrity ", JSON.stringify(integrity));
  console.log("quick     ", JSON.stringify(quick));
  console.log("view      ", viewError ? `ERROR ${viewError}` : JSON.stringify(view));
  const agree = JSON.stringify(indexed) === JSON.stringify(scan);
  const ok = integrity.length === 1 && integrity[0].integrity_check === "ok";
  console.log("agree     ", agree);
  console.log("integrity_ok", ok);
  process.exitCode = agree && ok ? 0 : 1;
} finally {
  db.close();
}
