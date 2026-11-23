/**
 * "Is this database path the production one, or a copy?"
 *
 * The fold prints a warning when it thinks it is folding a copy, because the counters land in
 * the copy and the archived log is no longer on the operator's live path. That warning is only
 * useful while it is rare; a warning that fires on production teaches the operator to skim past
 * the one line that means "you are folding the wrong file".
 *
 * It used to fire on production, every run, and the cause was a one-character coincidence: the
 * second clause was "the path contains a `data` segment", and inside the container the
 * production database is `/data/tdai-memory/vectors.db`. Measured on the first real production
 * fold, 2026-11-23 21:53 — the output said "folding a copy only moves counters in the copy"
 * twice, about the live database.
 *
 * This lives in its own file rather than in `cli.ts` for one concrete reason: `cli.ts` calls
 * `main(process.argv.slice(2))` at import time, so nothing in it can be imported by a test.
 * `fold-lock.ts` was split out for the same kind of reason, and the rule itself is the whole
 * substance here — a host-side test cannot create `/data/tdai-memory/vectors.db` to watch the
 * CLI behave, so the predicate has to be reachable directly.
 */

/**
 * True for the in-container production database path.
 *
 * `/data/tdai-memory` is the mount point `scripts/write-in-container.ts` translates `--db` into,
 * so this is the shape the CLI actually sees when the wrapper runs it — the one case where a
 * `data` segment in the path means "this IS production" rather than "this is a copy".
 */
export function isContainerProductionDb(dbPath: string): boolean {
  return /^\/data\/tdai-memory\//.test(dbPath);
}

/**
 * Warn when `--db` looks like a copy the operator should not expect to keep.
 *
 * Two shapes count as a copy, and neither is "the path mentions data":
 *
 *   - the file name the snapshot tooling uses (`snapshot-<something>.db`)
 *   - a path under this repository's own `data/` directory, which `.gitignore` excludes
 *     precisely because it holds copies
 *
 * The container's mount point is explicitly not a copy, for the reason above.
 */
export function isSelfOrWritableSnapshot(dbPath: string): boolean {
  if (isContainerProductionDb(dbPath)) return false;
  if (/(^|[\\/])snapshot-[^\\/]*\.db$/i.test(dbPath)) return true;
  return /(^|[\\/])data[\\/]/i.test(dbPath);
}
