/**
 * Shared types for the forgetting engine.
 *
 * The engine is deliberately storage-agnostic: it never touches sqlite directly.
 * Callers hand it plain records (read from l1_records) and it hands back decisions
 * (which records to demote, which to retire). This keeps the scoring logic
 * testable without a database and lets the same engine run against the live tdai
 * schema, a snapshot, or a fixture.
 */

/** Lifecycle state of a memory record. Mirrors a column added by the migration. */
export type MemoryState = "active" | "archived" | "retired" | "deleted";

/**
 * How firmly a record is protected.
 *
 * "hard"     - exempt from every decay and eviction path.
 * "extended" - decays, but against a stretched half-life. For records where the
 *              user asked for durability without literally asking for forever.
 */
export type PinKind = "hard" | "extended";

/**
 * A memory record as the engine sees it.
 *
 * Field names follow tdai's l1_records column names on purpose: the adapter that
 * reads the table maps 1:1, and a reviewer can diff this against the real schema
 * without a translation table in their head.
 */
export interface MemoryRecord {
  record_id: string;
  content: string;
  type: string;
  /** tdai convention: -1 marks a global instruction that must never be forgotten. */
  priority: number;
  scene_name: string;
  team_id: string;
  user_id: string;
  agent_id: string;
  /** ISO timestamp of first capture. */
  created_time: string;
  /** ISO timestamp of last dedup merge or update. Not a proxy for access. */
  updated_time: string;
  /** ISO timestamp of the last retrieval that returned this record. */
  last_access_time?: string | null;
  /** Number of retrievals that returned this record. */
  access_count?: number;
  state?: MemoryState;
  /**
   * ISO timestamp of the moment this record was contradicted by a newer one, or
   * by a decision that it no longer holds. NULL means "not invalidated".
   *
   * Deliberately not the same claim as `state`: an invalidated record is still
   * active — nothing evicted it — it just must not be recalled. Keeping the two
   * separate is what makes "undo the invalidation" a one-column update.
   */
  invalid_at?: string | null;
  /** record_id of the record that replaced this one. NULL = invalid with no successor. */
  superseded_by?: string | null;
  /** Set by the pin resolver. */
  pinned?: boolean;
  pin_kind?: PinKind;
  /** Reason the pin resolver fired, for audit output. */
  pin_reason?: string;
  /** Stretch factor applied to the half-life when pin_kind is "extended". */
  pin_half_life_multiplier?: number;
  /**
   * Importance in [0, 1], derived from tdai's integer priority (0-100).
   * Separate from priority so the score formula reads in one unit.
   */
  importance?: number;
  metadata_json?: string;
}

export interface DecayConfig {
  /** Days after which an untouched memory keeps half its decay weight. */
  halfLifeDays: number;
  /**
   * Floor applied to the decay term. mem0 uses 0.3; the point is that a
   * stale-but-relevant record can still be retrieved, only ranked lower.
   */
  floor: number;
  /** Weight of decay in the retention mean. */
  decayWeight: number;
  /** Weight of the usage term. */
  usageWeight: number;
  /** Access count that earns roughly 63% of the usage bonus. */
  usageSaturation: number;
  /** Weight of the importance term. */
  importanceWeight: number;
  /**
   * Minimum share of the corpus carrying access history before decay is allowed to
   * reorder results. 0 disables the gate (decay always on).
   */
  minTrackingCoverage: number;
}

export interface EvictionConfig {
  /** Soft cap on active L1 records. 0 disables quota-driven eviction. */
  quota: number;
  /**
   * Floor used by the **quota pass only**: quota-driven eviction never takes the live count
   * below this, whatever `quota` says. Mirrors tdai's MIN_RETAIN gate.
   *
   * It is not a global survivor floor, and the old wording ("never evicted below this count,
   * whatever the quota says") read as one. The threshold passes and the redundancy pass do
   * not consult it. Keeping it quota-only was a deliberate decision on 2026-11-23 rather than
   * an oversight: as a global floor it would silently cap the percentile retirement pass,
   * whose whole point is to cut at the corpus's own bottom decile, and a small corpus would
   * never retire anything. `MAX_EVICTION_SHARE` in `applier.ts` is the guard that covers the
   * "a bad config moves too much in one run" case instead.
   */
  minRetain: number;
  /** Records scoring below this move to the archive tier. */
  archiveThreshold: number;
  /** Records scoring below this, and older than minAgeDays, are retired. */
  retireThreshold: number;
  /**
   * When > 0, retirement cuts at this percentile of the corpus's own score
   * distribution instead of using `retireThreshold` — **but only while the decay gate is
   * open**.
   *
   * Why a percentile: an absolute cutoff silently stops working when the score
   * distribution moves under it. Measured after floor 0.3 -> 0.2 dropped the score floor
   * from 0.471 to 0.401, `retireThreshold` 0.25 was below every record in all three
   * corpora and never fired. A percentile cannot fall off the distribution that way.
   *
   * Why gated on decay: on a corpus with no access data the score is importance alone,
   * so "bottom 10%" means "least important tenth" rather than "least useful" — retiring
   * there would evict records on a signal nobody collected. With the gate shut the
   * absolute fallback applies, which on such a corpus evicts nothing.
   */
  retirePercentile: number;
  /** Age gate for retire, in days: a burst of new low-score records should not be retired on day one. */
  minAgeDays: number;
}

export interface ForgettingConfig {
  decay: DecayConfig;
  eviction: EvictionConfig;
  /** Optional clock injection for tests. */
  now?: () => Date;
}

export interface ScoredRecord {
  record: MemoryRecord;
  baseScore: number;
  decayFactor: number;
  usageFactor: number;
  importanceFactor: number;
  finalScore: number;
  ageDays: number;
}

export type Decision = "keep" | "archive" | "retire";

export interface EvictionDecision {
  record: MemoryRecord;
  score: number;
  decision: Decision;
  reason: string;
}

export interface ForgettingPlan {
  generatedAt: string;
  total: number;
  pinned: number;
  kept: number;
  archived: number;
  retired: number;
  decisions: EvictionDecision[];
  /** Records that survived every rule. */
  survivors: string[];
}
