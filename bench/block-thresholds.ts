/**
 * Sensitivity of the two block-level thresholds.
 *
 * `clusterThreshold` cannot reach any record at or above `blockMinLength`: past that
 * length `findRedundancyClusters` compares by block coverage and stops reading it. D5
 * shipped `blockSimilarity` and `blockCoverage` at 0.8 each without sweeping them, so
 * for every long record those two numbers are the whole policy and nobody had measured
 * what a nudge does.
 *
 * `bench/sweep.ts` now carries both in its grid, but a sweep row only reports
 * `evictedShare` plus ranking metrics, and ranking metrics do not move when clustering
 * does: archiving is a post-pass. The number that decides whether these thresholds are
 * safe is *which pairs get merged* — true duplicates caught versus unrelated pairs
 * merged anyway. That is what this script measures, on the corpus that has ground truth
 * (`bench/corpus-long.ts`: 60 fact groups, each a brief and its full restatement).
 *
 *   node bench/block-thresholds.ts
 *
 * Not a library and not a test: it prints tables, and `docs/experiments/长文本门槛-2026-11-07.md`
 * records the conclusion. The measurement passes through `findRedundancyClusters`
 * itself rather than re-deriving coverage, so what it reports is what ships.
 */

import { longtextCorpus } from "./corpus-long.ts";
import {
  DEFAULT_CLUSTER_OPTIONS,
  findRedundancyClusters,
  jaccard,
  shingles,
  type ClusterOptions,
} from "../src/redundancy.ts";
import { applyPins } from "../src/pin.ts";
import { DEFAULT_EVICTION, buildForgettingPlan } from "../src/planner.ts";
import { DEFAULT_DECAY } from "../src/scoring.ts";
import type { MemoryRecord } from "../src/types.ts";

const GRID = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] as const;

interface Tally {
  groups: number;
  /** Fact groups where both the brief and the full statement ended up in one cluster. */
  trueCaught: number;
  /** Clusters containing records from more than one fact group. */
  falseGroups: number;
  /** Unrelated record pairs that share a cluster. */
  falsePairs: number;
  totalUnrelatedPairs: number;
}

function factOf(recordId: string): string {
  return recordId.replace(/_(brief|full)$/, "");
}

/**
 * Score one option set.
 *
 * The corpus is built so the correct answer is known exactly: 60 groups of two, and any
 * cluster holding records from two different groups is a false merge. Counting at the
 * cluster level (rather than pair level) is deliberate — one bad union is one bad
 * decision by the detector, however many pairs it implies.
 */
function score(options: ClusterOptions): Tally {
  const records = applyPins(longtextCorpus());
  const clusters = findRedundancyClusters(records, options);
  const byId = new Map(records.map((r) => [r.record_id, r]));

  const factCount = new Set(records.map((r) => factOf(r.record_id))).size;
  const tally: Tally = {
    groups: clusters.length,
    trueCaught: 0,
    falseGroups: 0,
    falsePairs: 0,
    totalUnrelatedPairs: 0,
  };

  const inCluster = new Map<string, string>();
  for (const cluster of clusters) {
    for (const id of cluster.memberIds) inCluster.set(id, cluster.leadId);
  }

  for (let g = 0; g < factCount; g++) {
    const brief = `long_${g}_brief`;
    const full = `long_${g}_full`;
    const cluster = inCluster.get(brief);
    if (cluster && cluster === inCluster.get(full)) tally.trueCaught++;
  }

  for (const cluster of clusters) {
    const facts = new Set(cluster.memberIds.map(factOf));
    if (facts.size > 1) tally.falseGroups++;
  }

  // Pair-level false merges, counted over unrelated pairs only, so the rate is
  // comparable with the 7,080-pair figure D5 published.
  const unrelated: string[] = [];
  for (let i = 0; i < records.length; i++) {
    for (let j = i + 1; j < records.length; j++) {
      if (factOf(records[i].record_id) === factOf(records[j].record_id)) continue;
      unrelated.push(records[i].record_id + "|" + records[j].record_id);
    }
  }
  tally.totalUnrelatedPairs = unrelated.length;
  for (const pair of unrelated) {
    const [a, b] = pair.split("|");
    const cluster = inCluster.get(a);
    if (cluster && cluster === inCluster.get(b) && byId.has(a) && byId.has(b)) tally.falsePairs++;
  }
  return tally;
}

/** Evicted share at the shipped eviction thresholds, so a threshold change is priced. */
function evictedShare(options: ClusterOptions): number {
  const records = applyPins(longtextCorpus());
  const plan = buildForgettingPlan(
    records,
    { decay: DEFAULT_DECAY, eviction: DEFAULT_EVICTION, now: () => new Date("2026-11-07T00:00:00.000Z") },
    { cluster: options },
  );
  return plan.total > 0 ? (plan.archived + plan.retired) / plan.total : 0;
}

function row(label: string, options: ClusterOptions): void {
  const tally = score(options);
  const recall = tally.trueCaught / 60;
  const falseMerge = tally.totalUnrelatedPairs > 0 ? tally.falsePairs / tally.totalUnrelatedPairs : 0;
  console.log(
    `| ${label} | ${tally.groups} | ${tally.trueCaught}/60 = ${recall.toFixed(3)} | ` +
      `${tally.falsePairs}/${tally.totalUnrelatedPairs} = ${falseMerge.toFixed(4)} | ` +
      `${tally.falseGroups} | ${evictedShare(options).toFixed(4)} |`,
  );
}

function table(title: string, vary: "blockSimilarity" | "blockCoverage"): void {
  console.log("");
  console.log(`## ${title}`);
  console.log("");
  console.log("| value | clusters | true-duplicate recall | false merges | polluted clusters | evictedShare |");
  console.log("|---|---|---|---|---|---|");
  for (const value of GRID) {
    row(String(value), { ...DEFAULT_CLUSTER_OPTIONS, [vary]: value } as ClusterOptions);
  }
}

console.log("# Block-level threshold sensitivity (longtext corpus: 120 records, 60 fact groups)");
console.log("");
console.log(`Other parameters held at their shipped values: blockMinLength ${DEFAULT_CLUSTER_OPTIONS.blockMinLength}, ` +
  `blockSimilarity ${DEFAULT_CLUSTER_OPTIONS.blockSimilarity}, blockCoverage ${DEFAULT_CLUSTER_OPTIONS.blockCoverage}, ` +
  `clusterThreshold ${DEFAULT_CLUSTER_OPTIONS.threshold}.`);
table("blockSimilarity (two blocks count as the same sentence)", "blockSimilarity");
table("blockCoverage (share of the shorter document's blocks that must match)", "blockCoverage");

console.log("");
console.log("## Both thresholds together, around the shipped point");
console.log("");
console.log("| blockSimilarity | blockCoverage | true-duplicate recall | false merges | polluted clusters | evictedShare |");
console.log("|---|---|---|---|---|---|");
for (const similarity of [0.6, 0.7, 0.8, 0.9]) {
  for (const coverage of [0.6, 0.7, 0.8, 0.9]) {
    const options = { ...DEFAULT_CLUSTER_OPTIONS, blockSimilarity: similarity, blockCoverage: coverage };
    const tally = score(options);
    const falseMerge = tally.falsePairs / tally.totalUnrelatedPairs;
    console.log(
      `| ${similarity} | ${coverage} | ${tally.trueCaught}/60 = ${(tally.trueCaught / 60).toFixed(3)} | ` +
        `${tally.falsePairs}/${tally.totalUnrelatedPairs} = ${falseMerge.toFixed(4)} | ${tally.falseGroups} | ` +
        `${evictedShare(options).toFixed(4)} |`,
    );
  }
}

// ── Where the plateau ends when the copy is reworded ──
//
// The table above cannot place the safe band's edge, and that is a property of the
// corpus, not of the thresholds: a fact's `full` text *starts with* its `brief` text,
// so every block of the brief reappears verbatim and `blockSimilarity = 1` still finds
// all 60. A "duplicate" that is a verbatim copy cannot tell 0.6 from 1.0.
//
// Real long-text duplicates are restatements: same sentences, edited. This section
// corrupts a share of each block's characters and re-measures, so the number that
// matters — how much rewording the shipped pair of 0.8s tolerates — has an answer.

function corrupt(text: string, share: number, seed: number): string {
  // Deterministic: a fixed LCG, so two runs of this script report the same numbers.
  let state = seed >>> 0;
  const rand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const chars = [...text];
  const edits = Math.round(chars.length * share);
  for (let n = 0; n < edits; n++) {
    const at = Math.floor(rand() * chars.length);
    const roll = rand();
    if (roll < 0.34) chars[at] = ""; // delete
    else if (roll < 0.67) chars[at] = chars[at] + chars[Math.floor(rand() * chars.length)]; // duplicate a char
    else chars[at] = "某"; // substitute
  }
  return chars.join("");
}

function rewording(share: number): { recall: number; falseMerges: number } {
  const records = longtextCorpus();
  // Reword the LONG copy of every fact. The brief stays pristine, so the pair is still
  // "one fact stated twice, one version edited" — the case a duplicate detector meets.
  const edited: MemoryRecord[] = records.map((r) =>
    r.record_id.endsWith("_full") ? { ...r, content: corrupt(r.content, share, 7 + Number(r.record_id.split("_")[1])) } : r,
  );
  const pinned = applyPins(edited);
  const clusters = findRedundancyClusters(pinned, DEFAULT_CLUSTER_OPTIONS);
  const inCluster = new Map<string, string>();
  for (const cluster of clusters) for (const id of cluster.memberIds) inCluster.set(id, cluster.leadId);

  let caught = 0;
  for (let g = 0; g < 60; g++) {
    const cluster = inCluster.get(`long_${g}_brief`);
    if (cluster && cluster === inCluster.get(`long_${g}_full`)) caught++;
  }
  const count = clusters.reduce((sum, c) => sum + c.memberIds.length, 0);
  return { recall: caught / 60, falseMerges: Math.max(0, count - caught * 2) };
}

console.log("");
console.log("## Shipped thresholds (0.8 / 0.8) against rewording of the long copy");
console.log("");
console.log("| corrupted share of characters | true-duplicate recall | records in clusters beyond the expected 2 per fact |");
console.log("|---|---|---|");
for (const share of [0, 0.02, 0.05, 0.1, 0.15, 0.2, 0.3]) {
  const result = rewording(share);
  console.log(
    `| ${(share * 100).toFixed(0)}% | ${(result.recall * 100).toFixed(1)}% | ${result.falseMerges} |`,
  );
}

// And the same corruption, swept over blockSimilarity, so the shipped 0.8 has something
// to be compared against rather than just "it works".
console.log("");
console.log("## blockSimilarity x rewording (blockCoverage 0.8)");
console.log("");
console.log("| blockSimilarity | 0% | 5% | 10% | 20% |");
console.log("|---|---|---|---|---|");
for (const similarity of GRID) {
  const cells: string[] = [];
  for (const share of [0, 0.05, 0.1, 0.2]) {
    const records = longtextCorpus();
    const edited = records.map((r) =>
      r.record_id.endsWith("_full") ? { ...r, content: corrupt(r.content, share, 7 + Number(r.record_id.split("_")[1])) } : r,
    );
    const pinned = applyPins(edited);
    const clusters = findRedundancyClusters(pinned, { ...DEFAULT_CLUSTER_OPTIONS, blockSimilarity: similarity });
    const inCluster = new Map<string, string>();
    for (const cluster of clusters) for (const id of cluster.memberIds) inCluster.set(id, cluster.leadId);
    let caught = 0;
    for (let g = 0; g < 60; g++) {
      const cluster = inCluster.get(`long_${g}_brief`);
      if (cluster && cluster === inCluster.get(`long_${g}_full`)) caught++;
    }
    cells.push((caught / 60).toFixed(3));
  }
  console.log(`| ${similarity} | ${cells.join(" | ")} |`);
}

// A sanity note the report needs: with the shipped pair, how similar is an edited block
// to its original? If the answer is far above 0.8, the shipped value is not doing the
// work and the plateau is an artifact of how easy the corruption is.
const pristine = longtextCorpus().find((r) => r.record_id === "long_0_full")!;
for (const share of [0.05, 0.1, 0.2]) {
  const edited = corrupt(pristine.content, share, 7);
  console.log("");
  console.log(
    `whole-text Jaccard, 0% vs ${(share * 100).toFixed(0)}% corrupted: ` +
      `${jaccard(shingles(pristine.content), shingles(edited)).toFixed(3)}`,
  );
}
