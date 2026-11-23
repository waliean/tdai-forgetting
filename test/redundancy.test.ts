import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_CLUSTER_OPTIONS,
  blockCoverageOf,
  findRedundancyClusters,
  jaccard,
  normalizeForShingles,
  shingles,
  type ClusterOptions,
} from "../src/redundancy.ts";
import { longtextCorpus } from "../bench/corpus-long.ts";
import { applyPins } from "../src/pin.ts";
import type { MemoryRecord } from "../src/types.ts";

function record(id: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    record_id: id,
    content,
    type: "episodic",
    priority: 90,
    scene_name: "",
    team_id: "t",
    user_id: "u",
    agent_id: "a",
    created_time: "2026-10-01T00:00:00.000Z",
    updated_time: "2026-10-01T00:00:00.000Z",
    access_count: 0,
    metadata_json: "{}",
    ...overrides,
  };
}

test("normalisation erases whitespace, punctuation and case", () => {
  assert.equal(normalizeForShingles("A, B。C"), "abc");
  assert.equal(normalizeForShingles("  多  空格  "), "多空格");
});

test("jaccard is 1 for identical sets and 0 for disjoint ones", () => {
  const a = shingles("用户要求 AI 从今天起永久改名为 Jindřich");
  const b = shingles("用户要求 AI 从今天起永久改名为 Jindřich");
  assert.equal(jaccard(a, b), 1);
  assert.equal(jaccard(shingles("完全不同的内容在这里"), shingles("另一段没有共同点的话")), 0);
});

test("jaccard is symmetric", () => {
  const a = shingles("用户要求 AI 从 2026-08-29 起永久改名为 Jindřich");
  const b = shingles("用户要求 AI 从 2026-08-29 起将名字永久改为 Jindřich");
  assert.equal(jaccard(a, b), jaccard(b, a));
});

test("near-duplicates cluster and the higher-scoring copy leads", () => {
  const records = [
    record("a", "用户要求 AI 从 2026-08-29 起永久改名为 Jindřich（捷克语的亨利），不再使用旧名 Henry/亨利，旧称与新名指同一身份。"),
    record("b", "用户要求 AI 从 2026-08-29 起将名字永久改为 Jindřich（捷克语的亨利），不再使用旧名 Henry/亨利，旧称与新名指同一身份，需永久记住这一变更。"),
    record("c", "tdai 的记忆目录默认位于 D 盘 ZCodeData 下，容器挂载到 /data/tdai-memory。"),
  ];
  const scores = new Map([
    ["a", 0.4],
    ["b", 0.9],
    ["c", 0.5],
  ]);
  const clusters = findRedundancyClusters(records, { ...DEFAULT_CLUSTER_OPTIONS, threshold: 0.6, minLength: 20, sameTypeOnly: true }, scores);
  assert.equal(clusters.length, 1);
  assert.deepEqual(clusters[0].memberIds.sort(), ["a", "b"]);
  assert.equal(clusters[0].leadId, "b", "the best copy must survive");
});

test("single linkage chains transitively", () => {
  const shared = "这是一段用于测试单链接聚类行为的中文文本内容";
  const records = [
    record("a", shared + "甲甲乙乙丙丙丁丁"),
    record("b", shared + "甲甲乙乙丙丙戊戊"),
    record("c", shared + "甲甲乙乙丙丙戊戊己己"),
  ];
  const clusters = findRedundancyClusters(records, { ...DEFAULT_CLUSTER_OPTIONS, threshold: 0.5, minLength: 10, sameTypeOnly: true });
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].memberIds.length, 3);
});

test("different types are not clustered together by default", () => {
  const text = "用户要求 AI 从 2026-08-29 起永久改名为 Jindřich，不再使用旧名 Henry";
  const records = [
    record("a", text, { type: "instruction" }),
    record("b", text, { type: "episodic" }),
  ];
  assert.equal(findRedundancyClusters(records).length, 0);
  assert.equal(
    findRedundancyClusters(records, { ...DEFAULT_CLUSTER_OPTIONS, threshold: 0.6, minLength: 20, sameTypeOnly: false }).length,
    1,
  );
});

test("short records are skipped: their shingle sets are too noisy to compare", () => {
  const records = [record("a", "好的收到", {}), record("b", "好的收到", {})];
  assert.equal(
    findRedundancyClusters(records, { ...DEFAULT_CLUSTER_OPTIONS, threshold: 0.6, minLength: 40, sameTypeOnly: true }).length,
    0,
  );
});

test("no duplicate ids leak between clusters", () => {
  const records = [
    record("a", "第一组内容非常相似的一段很长的中文文本用来触发聚类判断逻辑"),
    record("b", "第一组内容非常相似的一段很长的中文文本用来触发聚类判断逻辑"),
    record("c", "第二组完全不同的另一段内容同样足够长以便通过最小长度过滤"),
    record("d", "第二组完全不同的另一段内容同样足够长以便通过最小长度过滤"),
  ];
  const clusters = findRedundancyClusters(records, { ...DEFAULT_CLUSTER_OPTIONS, threshold: 0.6, minLength: 20, sameTypeOnly: true });
  assert.equal(clusters.length, 2);
  const seen = new Set<string>();
  for (const c of clusters) for (const id of c.memberIds) {
    assert.equal(seen.has(id), false, `duplicate id ${id}`);
    seen.add(id);
  }
});


/**
 * The block path was rewritten from "compare every pair, re-shingle both sides and every
 * block pair inside the comparison" to "shingle once, bucket blocks by shingle, prune with
 * the exact Jaccard bound, score the survivors". That is a 22× change on real data
 * (9.5 s → 0.34 s for 860 records) and it is only acceptable if it decides the same thing.
 *
 * This test is the equivalence proof: a reference implementation below calls
 * `blockCoverageOf` pair by pair, exactly as the shipped code used to, and the two cluster
 * listings must match for the same corpus and the same options.
 */
function referenceClusters(records: MemoryRecord[], opts: ClusterOptions): string[] {
  const candidates = records.filter((r) => r.content.length >= opts.minLength);
  const parent = new Map(candidates.map((r) => [r.record_id, r.record_id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    return root;
  };
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i];
      const b = candidates[j];
      if (opts.sameTypeOnly && a.type !== b.type) continue;
      const longEnough = opts.blockMinLength > 0 && (a.content.length >= opts.blockMinLength || b.content.length >= opts.blockMinLength);
      let merged: boolean;
      if (longEnough) {
        merged = blockCoverageOf(a.content, b.content, opts.blockSimilarity) >= opts.blockCoverage;
      } else {
        const ratio = Math.min(a.content.length, b.content.length) / Math.max(a.content.length, b.content.length);
        merged = ratio >= opts.threshold && jaccard(shingles(a.content), shingles(b.content)) >= opts.threshold;
      }
      if (!merged) continue;
      const ra = find(a.record_id);
      const rb = find(b.record_id);
      if (ra !== rb) parent.set(ra, rb);
    }
  }
  const groups = new Map<string, string[]>();
  for (const r of candidates) {
    const root = find(r.record_id);
    const list = groups.get(root) ?? [];
    list.push(r.record_id);
    groups.set(root, list);
  }
  return [...groups.values()]
    .filter((members) => members.length > 1)
    .map((members) => [...members].sort().join(","))
    .sort();
}

/**
 * A corpus whose long records really do restate each other, plus near misses.
 *
 * Every sentence carries a token unique to its group ("甲组" / "乙组" / …), so two
 * different groups share almost no shingles even though the surrounding boilerplate is
 * identical. Without that, all groups collapse into one giant cluster and the equivalence
 * test would compare two implementations on a degenerate case where almost everything
 * merges — which is the one input that cannot distinguish them.
 */
function mixedCorpus(): MemoryRecord[] {
  const tokens = ["甲组", "乙组", "丙组", "丁组", "戊组", "己组"];
  const template = (group: number, k: number): string =>
    `${tokens[group % tokens.length]}的第${k}项观测记录了当日窗口里一次可以复核的具体行为，` +
    `运维据此单独写下了一条结论并标注了复盘时间与责任人，没有和其它${tokens[group % tokens.length]}的条目混在一起。`;

  const records: MemoryRecord[] = [];
  for (let g = 0; g < tokens.length; g++) {
    // The brief is five sentences; the full statement is the same five, verbatim, plus two.
    const brief = [0, 1, 2, 3, 4].map((k) => template(g, k)).join("");
    const full = brief + [5, 6].map((k) => template(g, k)).join("");
    records.push(record(`${tokens[g]}_brief`, brief));
    records.push(record(`${tokens[g]}_full`, full));
  }

  // Shares one sentence's wording with 甲组 but is not a restatement of it. Block coverage
  // must leave it alone; if the pruned path merges it, the equivalence test sees it.
  records.push(
    record(
      "noise",
      template(0, 0) +
        "这条记录只是复用了同一句开头，后文谈的是完全不同的另一件事，与被复用开头的那组记录不构成同文，需要单独保留以便对照排查当时的误判。".repeat(2) +
        template(5, 7),
    ),
  );
  return records;
}

test("the indexed block path decides exactly what the pairwise reference decides", () => {
  const records = mixedCorpus();
  // The fixture is only meaningful if it is long enough to take the block path at all.
  assert.ok(
    records.filter((r) => r.content.length >= DEFAULT_CLUSTER_OPTIONS.blockMinLength).length >= 6,
    "the fixture must exercise the block path, not just the Jaccard path",
  );
  for (const opts of [
    DEFAULT_CLUSTER_OPTIONS,
    { ...DEFAULT_CLUSTER_OPTIONS, blockSimilarity: 0.6 },
    { ...DEFAULT_CLUSTER_OPTIONS, blockSimilarity: 0.4 },
    { ...DEFAULT_CLUSTER_OPTIONS, blockCoverage: 0.5 },
    { ...DEFAULT_CLUSTER_OPTIONS, blockCoverage: 1 },
    { ...DEFAULT_CLUSTER_OPTIONS, blockMinLength: 0 },
    { ...DEFAULT_CLUSTER_OPTIONS, sameTypeOnly: false },
  ]) {
    const actual = findRedundancyClusters(records, opts)
      .map((c) => [...c.memberIds].sort().join(","))
      .sort();
    const expected = referenceClusters(records, opts);
    assert.deepEqual(
      actual,
      expected,
      `cluster lists diverged for ${JSON.stringify({
        blockSimilarity: opts.blockSimilarity,
        blockCoverage: opts.blockCoverage,
        blockMinLength: opts.blockMinLength,
        sameTypeOnly: opts.sameTypeOnly,
      })}`,
    );
  }
});

test("the equivalence also holds where every group is a real duplicate pair", () => {
  // The shipped long-text corpus: 60 fact groups, a brief and a full per group. This is the
  // input the block path was written for, so a divergence here would be the one that matters.
  const records = applyPins(longtextCorpus());
  const actual = findRedundancyClusters(records, DEFAULT_CLUSTER_OPTIONS)
    .map((c) => [...c.memberIds].sort().join(","))
    .sort();
  assert.deepEqual(actual, referenceClusters(records, DEFAULT_CLUSTER_OPTIONS));
  assert.equal(actual.length, 60, "one cluster per fact group, so the comparison has real content");
});

test("the equivalence holds when types differ and sameTypeOnly is on", () => {
  const records = mixedCorpus().map((r, i) => ({ ...r, type: i % 3 === 0 ? "instruction" : "episodic" }));
  for (const opts of [DEFAULT_CLUSTER_OPTIONS, { ...DEFAULT_CLUSTER_OPTIONS, sameTypeOnly: false }]) {
    const actual = findRedundancyClusters(records, opts)
      .map((c) => [...c.memberIds].sort().join(","))
      .sort();
    assert.deepEqual(actual, referenceClusters(records, opts));
  }
});

test("the indexed path is much cheaper than the pairwise one on a production-shaped corpus", () => {
  // Not a benchmark: a guard. The refactor exists because 860 production records took 9.5 s
  // against 0.42 s with the block path off (docs/experiments/长文本门槛-2026-11-07.md §8).
  //
  // Shape matters more than size here. Every record carries a token of its own ("G<k>标记"),
  // so unrelated records share almost no shingles — which is what the live corpus looks like,
  // and what makes the inverted index pay off. A fixture where every record reuses the same
  // boilerplate would measure tree traversal instead, and at small n the index loses: building
  // postings for 40 records costs more than 780 pair comparisons. Measured on this shape:
  // 40 → 2.9×, 80 → 21.9×, 160 → 35.2×, 320 → 42.7×.
  //
  // The margin is 5× rather than 35× so a loaded machine cannot fail it; the equivalence tests
  // above are what actually guarantee correctness if this ever does go red.
  const records: MemoryRecord[] = [];
  for (let g = 0; g < 160; g++) {
    const body = Array.from(
      { length: 8 },
      (_, k) => `G${g}标记的第${k}项观测记录了一次可以复核的具体行为并标注了复盘时间与责任人。`,
    ).join("");
    records.push(record(`p${g}`, body));
  }

  const fastest = (fn: () => void): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 2; attempt++) {
      const start = performance.now();
      fn();
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };

  const indexed = fastest(() => findRedundancyClusters(records, DEFAULT_CLUSTER_OPTIONS));
  const pairwise = fastest(() => referenceClusters(records, DEFAULT_CLUSTER_OPTIONS));
  assert.ok(
    indexed * 5 < pairwise,
    `the indexed path should be at least 5× faster, got indexed=${indexed.toFixed(1)}ms pairwise=${pairwise.toFixed(1)}ms`,
  );
});
