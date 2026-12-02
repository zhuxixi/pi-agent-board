# Spec — Issue #306：process 相位串行化（根治并行争抢）

> 状态：**DRAFT 待用户确认**（`stepwise` 档，交叉复核收敛后 ⏸）
> 认领：zhuxixi（2026-11-27）
> 调研：同目录 `research/01-inventory-and-cost.md`（逐文件耗时、代价曲线、两处自我叠加浪费）
> 上游：由 #95 拆出（#95 已关闭）；与 #305（已合并，插桩类）互补，不重叠
> 基线 HEAD：`1cc8d4c`（main）
> Drafted: kimi-coding/k3.1-pro (selected) · kimi-coding/k3.1-pro (physical) @ 2026-11-27T12:33:01+08:00

> Revised: kimi-coding/k3.1-pro (selected) · kimi-coding/k3.1-pro (physical) @ 2026-11-27T13:03:41+08:00（R1：接受 R1-G1…G6 + R1-D1…D8 全部十四条；数字口径重测并守恒校验、判据五家族逐条枚举、flag 位置/失败分支/恢复归属补齐）

> Revised: kimi-coding/k3.1-pro (selected) · kimi-coding/k3.1-pro (physical) @ 2026-11-27T13:23:58+08:00（R2：接受 R2-G1/G2 + R2-D1…D7 全部九条；A6 改 npm test、门槛改 21+ 对齐仓内裁决、A5/A7 改为一次性程序+结构性断言）

> Revised: kimi-coding/k3.1-pro (selected) · kimi-coding/k3.1-pro (physical) @ 2026-11-27T14:01:36+08:00（R3：收敛，接受 R3-D1…D3 三条细化；拼接范围扩到第二实现、补输出捕获机制、标注墙钟口径）

## 1. 问题陈述

main 最近三次 run 全红，且都不是同一个签名。最新一次（`45730472316`，合并 #305 后 4 分钟）红在 **Node 22 Unit 步骤**的
`step 22/24 Q`（`attach-entry-22.test.mjs:163`，`totalEntryMs > 200ms`）——同一份代码在 PR CI 里双矩阵全绿，
合并后第一次 main run 就红，中间没有任何代码变化。

这是 #95 定义的 B 类：**判定在墙钟窗口内因跨文件争抢而漂移**。结构性病因自 09-25 起未变：
`npm test` 是一次 `node --test test/*.test.mjs`，Node 默认文件并发 = `CPU 核数 - 1`（CI 4 vCPU → 3 路），
而每个 process 文件自己还会 spawn 多个子进程。

**本切片是 #95 拆出后唯一未落地的根治疗法。** #305 已消除「插桩使绝对预算失效」那一类；剩下这类靠串行化消除。

## 2. 设计决策

### D1：双相位执行——process 相位 `--test-concurrency=1`，unit 相位保持默认并发

`npm test` 仍是唯一入口，内部先跑 unit 相位（默认并发）再跑 process 相位（文件级串行）。`ci.yml` **零改动**。

**实测代价（本机 8 核，基线 `1cc8d4c`，全部 exit 0；原始数据 `/tmp/issue306-per-file-times.tsv`）**：

| 安排 | 墙钟 | 通过 | 跳过 |
|---|---|---|---|
| 现状：全量默认并发（8 核 → 7 路） | 79.50 s | 2131 | 9 |
| 现状：全量 3 路（CI 等效） | 162.56 s | 2131 | 9 |
| process 相位（49 文件，c=1） | **410.80 s** | 621 | 2 |
| unit 相位（137 文件=其余全部，默认并发） | **21.16 s** | 1510 | 7 |
| 双相位合计 | **431.96 s** | — | — |

**守恒校验**：623 + 1517 = 2140 = 全量用例数（process 49 文件 621+2，unit 137 文件 1510+7）。
这组数字是本 spec 唯一采用的计数口径；`2140/2235` 之类的混算已废弃。

**数据来源与可复现命令**（每行都可复算）：

| 行 | 产物 | 复现 |
|---|---|---|
| 全量默认 | `.time`=79.50，pass 2131/skip 9 | `node --test test/*.test.mjs` |
| 全量 3 路 | `.time`=162.56，pass 2131/skip 9 | `node --test --test-concurrency=3 test/*.test.mjs` |
| process 49 | `.time`=410.80，pass 621/skip 2 | `node --test --test-concurrency=1 $(cat process-list.txt)` |
| unit 137 | `.time`=21.16，pass 1510/skip 7 | `node --test $(cat unit-list.txt)`（注：产物文件名 `issue306-unit101.txt` 是旧命名的残留，内容实为 137 文件集） |
| 守卫收窄 | `.time`=0.57 | `node --test --test-reporter=tap --test-name-pattern "internal marker failure" test/attach-frame-witness.integration.test.mjs` |

**确认代价**：CI 单 job 现在约 7 min（Unit 192 s + Coverage 210 s，取自 run `45730472316` 步骤时间戳）。
双相位后裸跑相位约 7–8 min（**本机口径** 431.96 s；CI 口径未实测，归 U2 入账，不得用本机值当 CI 预算）——
而这个增量对 CI 很可能更大（CI Unit 192 s / 本机 79.5 s ≈ 2.4×，并行度差异占大头但单核速度差未量化）。**覆盖率相位（c8 叠加）未实测，属待证项（见 D6）**；若实测覆盖率相位超过 600 s，
按 D6-1 退化处理而不是硬扛。

**为什么是 c=1**：重进程 30 文件实测曲线 c=1 398.5 s / c=2 202.2 s / c=3 137.9 s。
（口径提醒：该曲线是 **heavy-30** 集合，其中 4 个文件（合计 26.1 s）在本文的 49/137 拆分下归 unit 相位，
所以曲线只能用于「c 之间相对代价」的论证，不能与上表相位墙钟混算。）c=2 比 c=1 便宜一半，
但**无任何实证**说明 c=2 足以消除争抢（历史上所有红都发生在 c=3）。用户 2026-11-27 明确选择「用墙钟换可证明的性质」。

### D2：process 判据 = 五类「驱动真实跨进程面」的源码特征（逐条枚举，不留模糊词）

`hasProcessCallSite(source)` 为真当且仅当源码中出现以下任一（**这就是判据的完整定义**）：

| # | 家族 | 判据（源码文本） | 为什么必须串行 |
|---|---|---|---|
| A | 自家 runner 入口 | `pty-runner.mjs` / `job-runner.mjs` / `state-coordinator.mjs` | spawn 长驻进程 + 控制 socket |
| B | 场景 harness | 以 `-scenario.ts` 结尾的文件名引用 | 驱动真实 PTY / 真实 attach 拓扑 |
| C | 协调器 helper | `ensure-coordinator-helper.mjs` | 内部 spawn 真实协调器 |
| D | 嵌套测试运行器 | 字符串 `"--test"` | 套件里再跑整套测试，二阶不稳定 |
| E | attach UI 导入 | `from "../src/ui/pty-attach"` | 起真实 TUI 渲染循环。**当前 0 命中**（实测 A=20/B=25/C=5/D=3/E=0，并集 49）：纯粹的前瞻守卫，将来有测试直接 import UI 时自动生效 |

落位（`1cc8d4c` 实测）：**49 个文件命中**，其余 137 个归 unit 相位。

**明确排除（不是遗漏，是决策）**：42 个文件虽有 spawn 调用点，但只 spawn **单次短命**的 TUI 渲染/探针脚本
（`*-smoke.ts`、`*-probe.ts`、`dashboard-*.ts`），不持有 socket、不等待子进程事件、无 #95 台账红记录。
它们留在 unit 相位并行执行。**修订路径**：若其中某个将来出现争抢类红，把它命中的特征补进上表即可（一次性改动 + 守卫同步）。

**保证边界（明说）**：判据只识别上表五类**已知形态**。若将来出现全新形态的间接 spawn（新 helper 名 / 新文件后缀），
该文件会被误判为 unit 相位且守卫无感知。这是本设计的已知盲区，不装作能覆盖。

### D3：`--test-concurrency` 的 Node 版本门槛（对齐仓内已钉结论）

仓内已有一处带日期的用户裁决把这个门槛钉在 **Node 21+**：`scripts/run-perf-gate.mjs:27`「the flag requires Node 21+」与
`docs/superpowers/specs/2026-09-20-issue-121-perf-gate-out-of-coverage-design.md:69`（2026-09-20 用户裁决）。
本 spec **不推翻它**：既然两种外部真相（20.10 可用 / 仅 21+）下「21+ 才传」都安全（20.x 一律降级为并行 = 今天的现状行为），
就取这个更保守的门槛，同时与仓内结论保持一致，不留两条互相矛盾的可用性断言。

纯函数 `supportsTestConcurrency(version)` 规则（唯一口径）：**major > 20 → true；否则 false**（含 20.x、19.x、18.x、非法输入）。
低于门槛时不传该 flag、**恰好打印一行**降级警告、不失败——降级是让旧 Node 回到今天的并行行为，而不是红。

### D4：顺手修掉一处自我叠加的浪费（调研副产品，纯赚）

`test/frame-witness-quarantine-tap.test.mjs`（#300 落地）为读两行 TAP 而 spawn 整个
`attach-frame-witness.integration.test.mjs`，耗时 **44.1 s**，是本切片 process 相位里第二重的文件。
改为正向 `--test-name-pattern "internal marker failure"` 后**实测 0.57 s**，两行 TAP 完整
（owned `ok`、legacy `# SKIP issue \#95…`）——**77 倍**。

- **参数形态（硬约束，见 R1-G4）**：pattern 必须排在位置参数**之前**：
  `["--test", "--test-reporter=tap", "--test-name-pattern", <pattern>, TARGET]`。放在 TARGET 之后会被 Node 静默当作另一个测试路径。
- 用**正向** pattern：#178 D6 只禁止负向预查排除，正向收窄合法且已验证。
- 同一手法用于 `test/attach-entry-22-instrumentation.test.mjs`（`"step 22/24 (B|Q)"`）：收益约 1 s，
  但保持「守卫只跑它要断言的用例」这一意图一致，且让「pattern 错序」在两处都可见（A7 双通过标准）。

### D5：范围与硬边界

- 只动测试、测试编排与命令文档：不改 `src/`、`runner/`、**`ci.yml` 零改动**、不加依赖、不改用例名、不改任何预算数值。
- 不引入 `--test-name-pattern` **负向**隔离（#178 D6）。
- 不执行 D6 的升级路径（独立 CI job / 分支保护变更）。
- **脚本→test-support 的跨界 import 是首次**（`scripts/run-tests.mjs` 目前只 import node 内建）。已核：`test/` 与
  `test-support/` 都不随 npm 包发布，`npm test` 本就是「仅限仓库 checkout」的命令，故打包后断链的实际影响为 0。
  边界在此声明，不做模块搬迁（搬到 `scripts/` 会进覆盖率分母，反而扩大影响面）。

### D6：覆盖率相位的待证项与升级路径（不在本切片执行）

**待证**：覆盖率相位（`c8 node scripts/run-tests.mjs`）的 process 相位墙钟未测。c8 会给整棵进程树插桩，
单进程串行时插桩开销仍在。实施期必须实测并记录入账（U2 的证据项）。

若实测覆盖率相位 > 600 s，按顺序降级：
1. **覆盖率相位保持并行**（只让裸跑相位串行）。依据：覆盖率相位的主要红源已被消化——`subscribe_terminal`（#178 修）、
   A5 burst（#184/#191 修）、`attach-entry-22` B/Q（#305 跳过）、marker-failure legacy（#300 隔离）；
2. **process 相位拆独立 CI job**（wall = max 而非 sum），需改 `ci.yml` + 分支保护；
3. 精简最重的两个文件（`pty-attach-20b` 50.7 s、`attach-frame-witness.integration` 43.7 s，二者占 process 相位 410.8 s 的 **23.0%**）。

### D7：#300 legacy 隔离的恢复**不在本切片**，但必须写明归属

`test/attach-frame-witness.integration.test.mjs` 的 legacy 半边 skip 理由写的是
「restore after process-phase serialization」——本切片恰好是该条件。**决定：不在本 PR 恢复**，
理由是恢复应与「串行化确实有效」的观测绑定（U1），否则一次 PR 同时改两件事，红的时候分不清是谁的问题。

- 本切片的交付里**保持** legacy skip 与两个 quarantine 守卫原样（只按 D4 收窄 pattern）。
- U1 观察达标后，恢复动作作为 #306 的**后续交付项**（新 PR 或 reopen 子票），届时一并更新
  `test/frame-witness-quarantine.test.mjs`（去掉 skip 主张言）与 `test/frame-witness-quarantine-tap.test.mjs`（两行都断言非 SKIP）。
- 该顺序写进 issue 评论，避免将来有人以为「串行化合了就该自动恢复」而找不到归属。

## 3. 组件契约

### 3.1 `test-support/test-partition.mjs`（新，纯函数模块）

```js
/** @param {string} source @returns {boolean} — D2 的五家族判据，唯一定义处 */
export function hasProcessCallSite(source)

/** @param {string} relPath @param {string} source @returns {"process" | "unit"} */
export function classifyTestFile(relPath, source)

/** @param {string} nodeVersion @returns {boolean} — D3 规则 */
export function supportsTestConcurrency(nodeVersion)

/** @param {string} nodeVersion @param {string[]} files @returns {{args: string[], warning: string | null}} — 相位命令（不含 node 本体）；低于门槛时 warning 非空且 args 不含该 flag */
export function buildPhaseArgs(nodeVersion, files)

/** @param {{code:number|null, phase:string}[]} results @returns {number} — 任一非零 → 1，否则 0 */
export function aggregatePhaseResults(results)
```

- 全为纯函数：无 I/O、无 env 读取、无副作用。
- `buildPhaseArgs` 把「Node ≥ 门槛才追加 `--test-concurrency=1`，且该 flag 必须在文件列表之前」**和**「降级警告文本」
  一并返回（`{args, warning}`），使降级接线可单测；壳层只负责把 warning 打印一次。
- `aggregatePhaseResults` 负责「任一相位失败（含 null 异常终止）→ 整体失败」。

### 3.2 `scripts/run-tests.mjs`（改，副作用层）

保留既有职责（枚举 → 跑 → coordinator 泄漏门禁）。新增：

- 用 `classifyTestFile` 分两相位；**相位头包含该相位的完整命令行**（例：
  `== process phase (49 files, serial) :: node --test --test-concurrency=1 <n files> ==`），使「命令行含 flag」可观测；
- process 相位命令由 `buildPhaseArgs` 产出，warning 在降级时打印**恰好一行**；
- 相位顺序固定 unit → process；**两个相位都跑完**再汇总（首次失败不中断，一次拿到全部失败），
  退出码由 `aggregatePhaseResults` 决定；
- 跑完在汇总行打印 `pass total = <N>`（两相位通过数之和），供守恒对账；
  **输出机制变更（R3-D2）**：现 `spawnSuite` 用 `stdio: "inherit"`，父进程看不到子进程计数。本切片须改为**管道捕获
  → 原样转发（保持 CI 日志原形）→ 解析汇总**；**解析口径（实现期更正）**：统计各相位的 reporter 汇总行 `^[#ℹ] pass (\d+)$`
  （TAP 为 `# pass`，Node 24 管道下默认 spec reporter 为 `ℹ pass`），**而不是**原拟的 TAP 结果行 `^(?:not )?ok \d+ - `——
  后者在 Node 24 的 spec 输出下匹配零行，会让 `pass total` 恒为 0。汇总行口径只计 pass、排除 skipped，
  与守恒对账的语义一致；已实证不重复计数且忽略缩进的子测试汇总。
- 泄漏检查语义不变（跑完统一评分）；参数 `--phase=unit|process|all`（默认 `all`）。

### 3.3 `package.json`（改）与 `AGENTS.md`（改一行）

```json
"test":       "node scripts/run-tests.mjs",
"test:unit":  "node scripts/run-tests.mjs --phase=unit",
"test:process": "node scripts/run-tests.mjs --phase=process"
```

命名用完整词 `process`（与 `test:coverage` / `test:perf` / `pack:dry` 的完整词风格一致，不用 `proc`）。
`AGENTS.md` 的 Commands 段补一行 `npm run test:unit` / `npm run test:process` 的用途说明。
`test:coverage` / `test:perf` / `verify` 的值**不变**（`c8 node scripts/run-tests.mjs` 自动获得双相位）。

### 3.4 `test/test-partition.test.mjs`（新，unit + static）

- `hasProcessCallSite` 真值表：五家族各至少一正例（含双引号/单引号两种引用形态）+ 反例
  （`-smoke.ts` / `-probe.ts` / 纯 `spawn` 短命 CLI）；
- `classifyTestFile`：process / unit / 非测试路径；
- `supportsTestConcurrency` 版本真值表：`"20.19.0"` false、`"20.10.0"` false、`"21.0.0"` true、`"24.22.1"` true、
  `"19.9.0"` false、`"18.19.0"` false、`"garbage"` false；
- `buildPhaseArgs`：≥门槛 → args 含 `--test-concurrency=1` 且**位于文件列表之前**、warning null；
  <门槛 → args 不含该 flag、warning 为单行非空文本；
- `aggregatePhaseResults`：全零 → 0；任一非零 → 1；含 null（异常终止）→ 1；
- **独立实现一致性守卫（static）**：用第二份正则（不同写法）复算真实 `test/` 目录全部文件，
  断言与 `hasProcessCallSite` 逐文件一致，且 process 集合非空（防空跑成绿）。

**自指处理（见 R1-D5 / R2-D4 / R3-D1）**：本文件内出现的**五家族全部字面量**（真值表 fixture、`buildPhaseArgs`
期望值、**以及 A4 第二实现的 §式/includes 字面量**）一律用**字符串拼接**构造，
使 `hasProcessCallSite(自身)` 为 false，从而稳定落在 unit 相位；守卫里显式断言
`classifyTestFile("test/test-partition.test.mjs", <自身源码>) === "unit"`，把这个意图钉死。

### 3.5 `test/frame-witness-quarantine-tap.test.mjs` 与 `test/attach-entry-22-instrumentation.test.mjs`（改）

spawn 参数按 D4 的形态追加正向 `--test-name-pattern`（分别 `internal marker failure`、`step 22/24 (B|Q)`），
**flag 在目标文件之前**。其余逻辑与断言不变；TAP 行解析、`NODE_TEST_CONTEXT` 清除、`\#` 转义容忍保持原样。

### 3.6 非组件

不新增 `src/` 模块、不改 `.github/workflows/ci.yml`、不改生产路径、不搬迁模块目录。

## 4. 可测性拆分设计（实现阶段硬约束）

| 单元 | 性质 | 怎么测 | 验收 |
|---|---|---|---|
| `hasProcessCallSite(source)` | **纯函数** | 五家族正例 + 三类反例 + 引号形态边界 | A1 |
| `classifyTestFile(relPath, source)` | **纯函数** | 真值表 + 非测试路径 + 自身为 unit | A1 |
| `supportsTestConcurrency(version)` | **纯函数** | 版本真值表 + 非法输入 | A2 |
| `buildPhaseArgs(version, files)` | **纯函数** | ≥/＜门槛两分支；flag 位置顺序；降级 warning 文本 | A3 |
| `aggregatePhaseResults(results)` | **纯函数** | 全零 / 单非零 / null | A3 |
| 独立实现一致性 | **static** | 第二份正则复算真实目录，逐文件比对，非空断言 | A4 |
| 相位编排 | **副作用层** | 一次性 PR 验收程序（非套件内用例）：真实执行三条命令并记录 | A5 |
| 相位失败聚合（端到端） | **integration（一次性程序）** | 注入一个必失败文件跑 `npm test` | A6 |
| 守卫收窄 | 结构性断言 + 一次性实测 | TAP 只含命中用例行；墙钟作本地记录 | A7 |

边界声明：**判据（纯）↔ 编排（副作用）↔ 断言（测试）三层不得合并**；
不允许把 `hasProcessCallSite` 内联进 `run-tests.mjs`，也不允许在测试里重写判据代替调用。

## 5. 验收矩阵

### 自动化验证

| ID | 功能点 | 验收方式 | 具体验证 | 通过标准 |
|----|--------|----------|----------|----------|
| A1 | 判据与分类函数 | 自动化（unit，`test/test-partition.test.mjs`） | `node --test test/test-partition.test.mjs` | 真值表全过；非测试路径归 unit；自身归 unit |
| A2 | Node 版本门槛 | 自动化（unit，同上） | 同上 | 真值表全过（20.19→false、20.10→false、18/19→false、21/22/24→true、非法→false） |
| A3 | 命令行构造、降级与失败聚合 | 自动化（unit，同上） | 同上 | flag 位于文件列表前；<门槛时 args 不含该 flag 且 warning 非空单行；任一相位非零/null → 整体 1 |
| A4 | 判据一致性守卫 | 自动化（static，同上） | 同上 | 第二实现与 `hasProcessCallSite` 在真实目录逐文件一致；process 集合非空 |
| A5 | 双相位编排 | **一次性 PR 验收程序**（照 #95 A12 口径：执行一次并在 PR 里记录真实命令与输出） | `npm run test:unit`、`npm run test:process`、`npm test`（另加一条对照：直跑 `node --test test/*.test.mjs`） | ① 两个相位头都出现，且相位头**包含各自完整命令行**；② **两相位文件数之和 = `test/` 下 `.test.mjs` 实际枚举数**（动态断言，落地后 = 186 + 新增 1）；③ `test:process` 相位头里的命令行含 `--test-concurrency=1`；④ **双相位 pass total = 直跑单次全量的 pass 数**（守恒，不写死绝对值） |
| A6 | 相位失败聚合（端到端） | **一次性 PR 验收程序** | 在 `test/` 下临时放一个**命中五家族特征**的必失败文件，跑 `npm test`，随后删除临时文件 | unit 相位头出现且其 pass 计数完整（首相位跑完）；process 相位报失败；退出码非零；临时文件已删（若临时文件归 unit 相位，则反向验证：unit 失败后 process 仍执行） |
| A7 | 守卫收窄的收益与生效性 | **结构性断言（套件内）+ 墙钟一次性记录** | 套件内：两守卫的 TAP 只含 pattern 命中的用例行（非目标用例行缺席）；一次性：本地计时记录 | 结构性：`frame-witness-quarantine-tap` 的 TAP 只有 owned/legacy 两行；`attach-entry-22-instrumentation` 只有 B/Q 的清洁运行与插桩跳行。墙钟（<5 s / ≤11 s）仅供记录，**不作断言**（墙钟断言正是本切片要根治的抖动类） |
| A8 | 泄漏门禁不退化 | 自动化（unit） | `node --test test/run-tests-wrapper.test.mjs` | 该文件 **16 个用例**全部原样通过（A5 系列 9 + A6 系列 7） |
| A9 | 覆盖率与全量门禁 | 自动化（build） | `npm run test:coverage`、`npm run verify` | 均 exit 0；All files ≥ 85/80/70 |
| A10 | CI 双矩阵 | 自动化（CI） | PR 的 `Test (Node 22)` / `Test (Node 24)` | 两个必需检查均绿；日志中可见两个相位头 |

### 用户实测 / 合并后观测

| ID | 功能点 | 验收方式 | 步骤与观察 | 通过标准 |
|----|--------|----------|------------|----------|
| U1 | 争抢类红消失 | 用户实测（合并后 CI 观测） | `gh run list --branch main --limit 8`，逐 run 记录失败点与相位 | ≥5 次 main run 中 process 相位零红；unit 相位若有红，必须是非争抢类（逻辑/断言缺陷）并单独跟进 |
| U2 | 墙钟代价入账（含覆盖率相位待证项） | 用户实测（证据汇总，评论回 issue） | 记录双相位各自墙钟、**覆盖率相位实测墙钟**、CI job 总时长相对基线增量，与 §D1 预估对账 | 每条数字有实测来源；覆盖率相位若 > 600 s → 按 §D6-1 处置并记录 |

**诚实声明**：A1–A10 全绿只证明编排与判据正确；「争抢消失」由 U1 的多轮观测证明。
c=1 消除的是**跨文件**争抢，不消除单文件内部的墙钟等待（属各文件自身预算与 #305 已处理的环境问题）。

## 6. 非目标

- 不做 §D6 的升级路径（独立 job / 分支保护 / 覆盖率相位退化）——除非 U2 触发。
- **不恢复 #300 的 legacy 隔离**（D7 明确排在 U1 达标之后，作为后续交付项）。
- 不拆分或精简 `pty-attach-20b` 等重文件。
- 不放宽/收紧任何测试预算；不放宽覆盖率阈值。
- 不改生产代码、不改 CI 工作流文件、不搬迁模块目录。

## 7. 交付物清单

1. `test-support/test-partition.mjs`（新，纯函数，~90 行）
2. `scripts/run-tests.mjs`（改，双相位编排，~50 行增量）
3. `package.json`（改，两个新脚本）
4. `AGENTS.md`（改一行，Commands 段）
5. `test/test-partition.test.mjs`（新，unit + static，~140 行）
6. `test/frame-witness-quarantine-tap.test.mjs`（改，正向 pattern）
7. `test/attach-entry-22-instrumentation.test.mjs`（改，正向 pattern）
8. spec 落 worktree `docs/superpowers/specs/2026-11-27-issue-306-process-phase-serialization-design.md`（首个 commit）
9. plan 落 worktree `docs/superpowers/plans/2026-11-27-issue-306-process-phase-serialization.md`
10. issue #306 评论：交付对账（机械形状：`git diff --name-only <base>..HEAD` 恰为**八个代码文件**——交付物 1–7 的七个文件 **加上 `test/run-tests-wrapper.test.mjs`**（Task 3 要求的 append-only 编排单测，终审 R-Final-3 更正了本清单原写的“七个”）+ 交付物 8/9 的两个 docs 文件）+ U1/U2 观察起点 + D7 的恢复归属声明

## 8. 已知残留补充（CR round 1，issue-4）

串行相位的输出在相位结束后一次性回放：CI 若因超时/取消杀掉 job，**已缓冲的输出全部丢失**（旧 `stdio:"inherit"`
会一直流到挂起为止）。这是「无实时输出」残留的一条具体后果，记录在此；修法见终审建议（`setEncoding("utf8")` +
逐 chunk 单次 tee 到对应父流 + 保留 stdout 供解析）。
