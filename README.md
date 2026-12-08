# tdai-forgetting

[![CI](https://github.com/waliean/tdai-forgetting/actions/workflows/ci.yml/badge.svg)](https://github.com/waliean/tdai-forgetting/actions/workflows/ci.yml)
![tests](https://img.shields.io/badge/tests-400%20pass-brightgreen) ![node](https://img.shields.io/badge/node-%E2%89%A5%2022.18-blue) [![license](https://img.shields.io/badge/license-MIT-lightgrey)](LICENSE)

给 [TencentDB Agent Memory](https://github.com/TencentCloud/TencentDB-Agent-Memory)（tdai）补一套按价值淘汰的遗忘机制：检索层时间衰减、pin 豁免、冗余合并、配额驱动的软删除，全部带审计。

现在不叫"遗忘"，叫"只增不减"。L1 原子记忆一旦写入就不会离开可召回集：唯一的清理器默认关闭，打开也是按 `updated_time` 一刀切——而 dedup 每次合并都会刷新这个字段，所以活得越久的记忆反而越删不掉。

> English summary: policy-based forgetting for tdai — bounded recency/usage re-ranking on the recall path, explicit pin semantics for "remember this forever" memories, duplicate-aware eviction, soft delete with a full audit trail. Numbers are measured, including the cases where the policy loses.

## 为什么这件事值得单开一个仓库

改动落在三处：存储 schema（加列）、检索排序（改打分）、清理策略（新增）。三处都有回滚成本，而 tdai 上游把"基于策略的批量遗忘"明确列为 out of scope。所以先进独立仓库，出补丁、跑数据、拿对照结果，再决定回灌。

代码不复制 upstream，只做两件事：一是给出可以合并进去的补丁（`patches/`，可用的是 **0101–0106**），二是把补丁里那个纯函数原样放在 `src/l1-decay.ts`（访问日志模块同理放在 `src/recall.ts`，0104 里带的是这两份的逐一对应副本），跑测试的就是将来上线的那个文件。

补丁的验证基线要写清楚：旧的 0001–0004 四份补丁在本地检出 `5299c00` 上依次 `git apply` 成功、`build:plugin` 通过、容器内冒烟通过。但那份树已经不是上游现状——在新的上游基线 `084bed45` 上逐份 `git apply --check`，只有纯新增的 0002 能过，0001/0003/0004 全部失败（上游把 `store/sqlite.ts` 重构成了 `store/sqlite/` 目录）。按新布局重做的六份（0101–0106）已在 `084bed45` 上依序 `git apply` 全部通过，**并已构建成 `agentmemory/memory-core:forgetting` 部署到生产**（2026-11-07）。基线的选定依据见 [基线锁定](docs/design/基线锁定-2026-10-27.md)，部署与验证的现场记录见 [生产切换](docs/experiments/生产切换-2026-11-07.md)。

补丁验证过程里发现了一个真缺陷：归档只改 `l1_records.state`，`l1_fts` 里的行还在，所以记录归档后仍能被召回。视图挡不住——两条检索路径根本不读视图。修法与实测见 [补丁落地验证](docs/design/补丁落地验证-2026-10-26.md)。

## 快速开始

需要 Node ≥ 22.18（内置 `node:sqlite` 加无标志的 TypeScript 支持；不装任何数据库驱动，也不装构建工具）。22.18 之前的 22.x 会直接报 `ERR_UNKNOWN_FILE_EXTENSION`——类型擦除在那一版才默认开启。

```bash
git clone https://github.com/waliean/tdai-forgetting.git
cd tdai-forgetting
npm install
npm test                      # 400 个测试（401 含 1 条平台跳过），Node 内置 test runner
```

对着你自己的 tdai 数据库跑（只读，不会写任何东西）：

```bash
# 1. 先看清家底
node src/cli.ts stats --db /path/to/vectors.db

# 2. 出一份遗忘计划，不落库
node src/cli.ts plan  --db /path/to/vectors.db --quota 600 --out plan.json

# 3. 空跑一遍，确认要动多少条
node src/cli.ts apply --db /path/to/vectors.db --plan plan.json --dry-run

# 4. 真要改的时候（建议先拷一份数据库）
node src/cli.ts apply --db /path/to/vectors.db --plan plan.json --notes "first adoption"
```

数据库路径在 tdai 部署里通常是 core 容器的挂载点，例如 `<你的数据目录>/core/vectors.db`。

## 设计要点

### 1. 遗忘先是排序，然后才是删除

检索时给每条命中乘一个系数，范围 `[floor, 1.5]`，`floor` 默认 0.2：

```
multiplier = clamp( decay + 0.5 * usage , floor , 1.5 )
decay      = floor + (1 - floor) * 2^(-age / halfLifeDays)   # halfLifeDays 默认 10
usage      = 1 - exp(-access_count / 5)                      # 边际递减
```

系数最低压到 `floor`（默认 0.2），不归零也不丢候选——真正能出来的东西不会因为老而消失，只是排序往后。这是 [MemOS](https://github.com/MemTensor/MemOS) 的公式加 [mem0](https://github.com/mem0ai/mem0) 文档里的取值，不是发明。物理删除是另一件事，需要人确认。

`halfLifeDays` 与 `floor` 的默认值是 2026-11-06 用扫描数据重定过的（30→10、0.3→0.2），依据见[参数敏感度](docs/experiments/参数敏感度-2026-11-06.md)与[默认值修订](docs/experiments/默认值修订-2026-11-06.md)。系数下界就是 `floor` 本身，不是另一个单独写死的 0.3 —— 那两个数只在 `floor` 恰好是 0.3 时才一致。

### 2. pin 语义不是可选项

线上 822 条记忆里，有 59 条带着 `priority = -1`（上游的"全局指令"约定），另有 162 条指令型记忆正文写着"永久记住 / 不得遗忘"。没有豁免标记的话，任何衰减策略上线第一天就会把它们一起衰减掉。

实现分两级，因为语料里本来就有两种强度的意图：

| 级别 | 触发条件 | 行为 |
|---|---|---|
| hard | `priority = -1`、metadata 显式 pin、指令型记忆断言永久 | 不衰减、不淘汰，检索系数恒为 1.0 |
| extended | 非指令型记录里**引用**了"永久记住" | 衰减，但半衰期 ×12 |

hard pin 的系数是 1.0 而不是 1.5，也不是"从候选池移除"。三种策略都测了（[实验五](docs/experiments/实测报告-2026-10-26.md)）：

| pin 策略 | precision@10 | pin 召回 |
|---|---|---|
| 中性 1.0（采用） | 0.920 | 1.000 |
| 提到上限 1.5 | 0.885 | 1.000 |
| 从候选池移除 | 0.780 | 0.850 |

"永不遗忘"是关于**保留**的承诺，不是关于**排序**的承诺。用户 recall 过二十次的记忆，应该压过一条从没被碰过的 pin。

"引用"和"指令"分开处理也是测出来的：一条 episodic 记录里写着"用户要求 AI 永久记住 X"，那是**请求的记录**，不是请求本身。当成指令会冻结所有提到过"永久"的研究流水账。

### 3. 冷启动时，年龄不是证据

衰减押的注是"新≈有用"。这个前提只在有人记录使用的时候成立。在真实快照上测：

| 条件 | 访问覆盖率 | 强制衰减 | 按门槛 |
|---|---|---|---|
| cold-start | 0% | 0.955 → 0.920 | 0.955 → 0.955（不变） |
| warm-recall | 8% | 0.955 → 0.905 | 0.955 → 0.940 |

（precision@10，embedding 构建的 ground truth，越高越好）

所以默认行为是：访问覆盖率低于 10% 时，年龄项整体退出排序，只保留使用次数。这不是调参，是把一个没有证据支撑的前提关掉。覆盖率一上来，衰减自己就打开了。

### 4. 冗余先于配额

同一件事被不同轮的迁移写了五遍，是这类语料的常态：字面高度相似，dedup 不合并（因为不完全一样），检索时五条一起占坑。

淘汰顺序因此是：pin → 绝对阈值 → 冗余 → 配额。重复副本是最便宜的淘汰对象，先让它付账，配额就不会被迫挤掉独一无二的事实。聚合用 4-gram shingle + Jaccard 单链接，`threshold = 0.7`；超过 400 字的记录改按句子块覆盖率比较，见[长文本相似度](docs/design/长文本相似度-2026-11-06.md)，不依赖 embedding 服务。

### 5. 软删除 + 审计

"遗忘"= 离开可召回集，不是删字节：

```
state: active | archived | retired | deleted
```

配合 `l1_recallable` 视图，召回路径只在一个地方过滤，不用在五处查询里撒 `state = 'active'`。每次状态变更写一行 `forgetting_audit`（含当时的分数和理由），每次执行写一行 `forgetting_runs`。回滚不改字节，只改 `state`——可执行的那一份是 `scripts/rollback-forgetting.mjs`（按审计指纹判定该恢复哪些行，不用手搓 SQL），方法与演练见[回退演练指南](docs/guides/回退演练-2026-10-26.md)。

## 实测

全部数字来自同一份真实快照（822 条 L1，519 条有向量），ground truth 用 bge-m3 的余弦相似度独立构建，不与被测的两条检索路径共享机制。复现命令见 [docs/experiments](docs/experiments/实测报告-2026-10-26.md)。

### 检索质量

| 配置 | precision@10 | 说明 |
|---|---|---|
| baseline（纯 RRF） | 0.955 | tdai 现状 |
| 衰减（冷启动门槛生效） | 0.955 | 门槛关闭年龄项，等于没改 |
| 强制衰减 | 0.920 | 不看门槛会掉 3.5 个点 |

差距全部来自"年龄被当成无用的证据"。这也意味着：**在接入访问追踪之前，这套改动不会提升检索质量，只会提升可解释性**。这句话应该写在部署说明里，而不是只写在论文里。

### 过期结论

真实快照里没有可修的过期数据——它的近重复是同一天的迁移副本，不是"旧结论被新结论推翻"。所以单开一个受控实验，构造每个事实 90/60/30 天三次复述：

| 配置 | 最新复述排第一 | 窗口内过期副本数 |
|---|---|---|
| baseline | 0.000 | 2.00 |
| 强制衰减 | 1.000 | 2.00 |
| 显式失效标记（对照） | 1.000 | 0.00 |

两件事同时成立：衰减能把最新那条顶上来（0 → 1），但它**不能**把过期副本挤出窗口（仍是 2 条），因为衰减只改排序不改取舍。而一个显式的 `invalid_at` 标记两件事都做到了。

结论写进设计文档：时间衰减是失效标记的**代理**，代理只在时间戳可信时有效。字段能表达的东西，不要用启发式去猜。

## 目录

```
src/                 遗忘引擎（打分 / pin / 冗余 / 计划 / 落库 / 访问日志 / 覆盖率观测）
src/l1-decay.ts      原样放进 MemoryCore 的纯函数，测试的就是上线的这份
patches/             回灌 upstream 的补丁：0101–0103 按新布局重做（叠在 084bed45 上），0104 是访问追踪接线，0105 是失效过滤，0106 补上 invalid_at 列（0105 的 index 依赖它却没有创建者）；旧的 0001–0004 留在原处只作历史证据
bench/               对照实验（合成语料、真实快照、受控过期语料）
test/                400 个测试，node --test
scripts/             运维工具：体检 / 体检定时 / 折叠定时 / 重嵌入 / 回退 / 容器内写库 / 容器重建 / 隐藏启动器
docs/research/       业界遗忘机制调研
docs/design/         缺口诊断与方案设计
docs/experiments/    实测报告
docs/guides/         运维手册（生产回退 / 体检判据 / 打开衰减 / 不停服改库）
docs/status/         各阶段收口与交接记录
```

## 边界与已知问题

- **~~补丁的目标树已不是上游现状~~——已按新布局重做并部署（2026-11-07）。** 0001/0003/0004 在基线 `084bed45` 上 `git apply --check` 全部失败，只有纯新增的 0002 能应用；本地检出 `5299c00` 落后 47 个提交，上游已把 `store/sqlite.ts` 重构成 `store/sqlite/` 目录。按新布局重做的 0101–0106 已在 `084bed45` 上依序应用并构建成 `agentmemory/memory-core:forgetting`，**现在就是生产在跑的镜像**。基线与证据见 [基线锁定](docs/design/基线锁定-2026-10-27.md)、[生产切换](docs/experiments/生产切换-2026-11-07.md)。

  版本号不能用来判断代码代数：`v2.0.0` / `v2.0.0-beta.1` / `v2.0.1*` 的 `package.json` 写 `2.0.0-beta.1` 且有文件 `store/sqlite.ts`；`v2.0.2` / `v2.0.2-beta.1..3` / `v2.0.3-beta.1` **全写 `1.0.2-beta.1`** 且是目录 `store/sqlite/`。生产镜像（`5b6b71fe`，`1.0.2-beta.1`）是更新的重构后代。只看文件布局。
- **生产镜像只有本机这一份。** `memory-core:forgetting` 不在任何 registry（实测两个源都 `manifest unknown`），可重现性没问题（`patches/` + `084bed45` 能逐字节重建，实测 tree SHA 与镜像 `/app/src` 的 324 个文件全都一致），但 `docker image prune -a` 会把它删掉。删了就要重建（约 13 分钟）+ 重嵌入（约 20 分钟）。要留副本用 `docker save`。
- **~~衰减接线已通，但开关默认关闭~~——已于 2026-11-08 在生产打开并验证。** 0103 修好了调用链（`v2-router.ts` 的 `deps.getDecaySettings?.()` → `recallDecaySettings()`），0101–0106 随新镜像上线；`memory.recall.decay` 六项现已在生产 yaml 与 `start-memory-core.sh` 两处写入（`enabled: true` + 出货默认值），证据经 `fold` 折进库，**生产日志出现 `[decay] candidates=2, coverage=100%, decay=on`，同一 query 分数从 0.0328 变成 0.0431**；关回 `false` 重启后逐位回到原值，再开又是新值。步骤与回退见[打开衰减](docs/guides/打开衰减-2026-11-08.md)。
  **一个容易误解的点**：门的判据是**单次查询的候选窗口**覆盖率（`trackingCoverageOf(results)`），不是全库覆盖率。生产全库只有 0.23% 有证据，衰减照样是 ON——因为那条 query 命中的 2 条都有证据。所以"全库爬到 10%"从来不是打开衰减的前提。
- **容器持库时宿主机就地 UPDATE 不只是写坏索引，会让两侧看到不同的数据库。** 2026-11-08 复测：宿主机侧 `integrity_check` / `quick_check` 都 `ok`、`indexed` 与 `full scan` 都是 `{"active":864,"archived":1}`；同一时刻容器侧是 `{"active":859}` 外加四条 `wrong # of entries in index` / `missing from index`，随后 `/v3/atomic/search` 返回 **500 `disk I/O error`**。**[补丁落地验证](docs/design/补丁落地验证-2026-10-26.md) 8.7 记的"静默写坏索引"只是较轻的一半。**
  **现在的正确做法不是"停容器再改"，而是从容器内改**：`node scripts/write-in-container.ts --cmd fold|apply|rollback|integrity …`，零停机，gateway 全程持库。前提是容器挂上仓库（`pwsh -File scripts/recreate-memory-core.ps1 -RepoRoot …`，一次重启）。见[不停服改库](docs/guides/不停服改库-2026-11-08.md)。
- **orphan warn 会随归档率刷屏。** 归档记录被向量路径命中时打一条 `[L1-search] record_id=… has vector but NO metadata (orphan)`：这是 0004 生效的直接证据（查视图查不到 → 走跳过分支），但量级取决于归档率，生产开这套补丁后会持续刷。建议降到 debug 或按 record_id 采样，代码没改。
- **容器内冒烟已做**（A4，通过 REV-001）。临时容器指向 `VACUUM INTO` 副本、换端口 8421、6.3 秒 healthy，`/v3/atomic/search` 返回 5 条，把排第一的记录归档后同一 query 仍 5 条且不含该 id（候选窗口回填到满），`docker logs` 里 error 级 0 条。证据与逐项数字在[补丁落地验证](docs/design/补丁落地验证-2026-10-26.md)第八节。
- **回退已在新生产镜像上验过（2026-11-07）。** [回退演练指南](docs/guides/回退演练-2026-10-26.md) 记录了两遍副本上的完整回退（52 条归档记录全部恢复、召回复原、不改历史审计），但那次用的是打过补丁的树、生产仍在跑未打补丁镜像。此后换了新镜像，在生产容器上重做同样的往返：归档一条有向量的记录 → 重启 → 检索结果里消失；`rollback-forgetting.mjs --records` → 重启 → 重新出现。现场输出见 [生产切换](docs/experiments/生产切换-2026-11-07.md) 第四节。
- **机制齐全，但在生产上一次都没淘汰过记录（截至 2026-11-23）。** 生产库 927 条全是 `active`，`invalid_at` 为 0，审计表里只有 2026-11-07 手工验证留下的 1 条 archive（已回退）。原因是一条链：全库覆盖率 0.22% → 门关 → 淘汰打分忽略年龄 → 分数下界 0.550 而 `archiveThreshold` 是 0.45 → 一次都不会命中。唯一的开门动作是 `fold`，而它从未被自动跑过（日志积压了 29 行没人折）。**这不是 bug，是没人推它**：在副本上折一次日志，覆盖率到 10.57%、门开、`plan` 立刻变成 `retired 83`。判据、实测与决策见[衰减与淘汰的门](docs/guides/衰减与淘汰的门-2026-11-23.md)。
- **`fold` 现在有锁，能定时跑。** 两个 fold 同时读同一个日志会让同一次访问记两遍，计数直接决定谁被淘汰，所以 `src/fold-lock.ts` 用独占锁文件挡住第二个（exit 5，什么都不读）。定时走`宿主机计划任务`（`scripts/schedule-fold.ps1`），跑的是容器内 `write-in-container.ts --cmd fold`，不改镜像、不用重启。步骤见[折叠与淘汰 runbook](docs/guides/折叠与淘汰-runbook-2026-11-23.md)。
- **`apply` 会拒绝淘汰超过 30% 的计划。** `MAX_EVICTION_SHARE = 0.3`，与 `healthcheck` 的 `evictionRate > 30% FAIL` 是同一个数。这道闸装在 applier 层而不是 planner 层，因为 `apply --plan <file>` 根本不经过 planner。`--allow-mass-eviction` 显式放行，`--max-evictions <n>` 在规划阶段就掐掉。语料小于 `minRetain`（100）时不生效——"3 条里动 2 条"是夹具，不是策略失误。
- **`minRetain` 只是 quota 通道的下限**，不是全局存活下限。2026-11-23 决定保持这样：改成全局会静默压住分位退休，而分位退休的全部意义就是取语料自身底部那一档。防"一次清空"的职责交给上一条的 30% 闸。
- **失效标记（`supersede`）全链路可用，但生产上一次都没用过。** `invalid_at` / `superseded_by` 都是 0。它不依赖访问证据，所以不受覆盖率门限制——对一份证据稀疏的语料，这条路的实际覆盖面比策略淘汰大得多。
- **访问追踪已接线，但只在补丁里，且默认开启。** append-only 日志 + 离线折叠在本仓库（`src/recall.ts`），接进 `executeMemorySearch` 的是 `patches/0104-l1-recall-telemetry.patch`（叠在 0101–0103 之上）。它把 `memory.recall.accessLog.enabled` 的默认值定为 `true`，等于给检索路径加一次同步追加写——实测约 +0.14ms（基线 1.02ms 的 13.6%），详见[访问追踪延迟](docs/experiments/访问追踪延迟-2026-10-26.md)。不想要这个开销就把 `enabled` 显式设为 `false`。
- **只处理 L1**。L0 对话、L2 场景、L3 画像的淘汰策略不同，不在本次范围。
- **shingle 相似度对长文本的问题已处理**（画布 D5）。4-gram Jaccard 确实随长度稀释：100 字前缀比对 200 字文档是 0.506，比对 1200 字文档剩 0.111，单阈值无解。现在超过 400 字改按句子块覆盖率比较，在长文本语料上真重复召回 **60/60**、误合并 **0/7080**；分档阈值方案召回同样是 60/60 但误合并 **9.4%**，已否决。代价是长文本的比较从 O(1) Jaccard 变成块间两两比较。
- **默认值已用扫描数据重定过**（画布 D4）：`halfLifeDays` 30→10、`floor` 0.3→0.2、`clusterThreshold` 0.6→0.7，选的是各自平台的中间而不是最优点。`minTrackingCoverage` 保持 0.1——三份语料上 0–0.2 无差异，它唯一被数据证明的价值是挡住 cold-start（强制开门时 precision 掉 7.9 个点）。见[参数敏感度](docs/experiments/参数敏感度-2026-11-06.md)与[默认值修订](docs/experiments/默认值修订-2026-11-06.md)。
- **退休改成了分位口径**（`retirePercentile` 默认 0.1）。绝对值 `retireThreshold` 0.25 在三份语料上一次都没命中——分数下界是 0.401，高于它。分位切点取语料自身分数的底部 10%，**但只在 decay 门开时生效**：冷启动语料上「底部十分之一」意味着「最不重要的十分之一」，不该据此淘汰。代价是一个从未采集过访问数据的部署只会 archive，永远不会 retire。

## 上游状态

tdai 的 issue 里有一条人工遗忘命令（`/tdai-memory-forget`，带预览和确认），明确把两件事排除在外：

> - 修改 MemoryCore 删除语义
> - Bulk / policy-based forgetting (that's a separate design)

也就是说，单条人工删除上游在做，基于策略的自动遗忘没做也没排期。这个仓库填的是后面那个空。

## 许可

MIT。引入的算法参考与许可证情况见 [业界遗忘机制调研](docs/research/业界遗忘机制调研-2026-10-26.md)（mem0 / MemOS / MemoryBear / Graphiti / MemoryOS 均为 Apache-2.0，公式与架构层面的移植无许可证障碍）。
