# CI 变绿：取证 → 归类 → 开票 → 决策落地（2026-12-08 session）

## Context

- **现状**：11-02 之后 main 全绿 7/33 = 21%（之前 83/123 = 67%）。最近 7 轮 main 的 8 条红腿全部来自 4 个签名族：
  - `20B D2`（4 条）与 `21A delayed-B`（1 条）→ #315（诊断已合入，根因未定）
  - `step 22/24 B` Node 24（1 条，两种形态：超 200 ms 预算 / `measured:false`）→ **无票**
  - `reporter` 族（2 条：11-24 Node 24 Unit、12-05 Node 22 Coverage）→ #267/#288 名下，无测试诊断票
- **已修的 6 个签名族零复发**；整体变红不是复发，而是 11-02 随 #261 合入的 5 个 attach 系列测试文件带来的新签名。
- **#315 的卡点是证据不是修法**：PR #318 已让 D2 失败时打印 `f0TimeoutEvidence`，但 main run 一天不到一次，被动等太慢。
- **同根因假设（待证）**：D2（10 s 没等到 F0 commit）、B/Q `measured:false`（15 s 没观察到 `terminalCommitted`）、delayed-B 都是「首帧在窗口内未提交」这一个形状，且都在 frame witness 子系统；#267 的症状正是「fresh session 首次 attach 挂起、重 attach 即好」，而 D2 每轮迭代都是 fresh attach。#282/#285 两个修复合入后 D2 仍红 5 次，说明现有修复没覆盖 CI 这种形态。
- **HANDOFF §4A 已过时**：它要求「开 D2/delayed-B 的 c8 插桩类票」，但 #315/#318 已做；且数据表明 D2 4 次里 3 次在裸跑步，**不是插桩类**。

**本 session 目标**：拿到 D2 的真实失败现场 → A/B 类归类 → 把修复引到正确的票上；补齐无票签名；落地 U1 / D6-1 两个决策。**不做产品代码修改。**

**已拍板的边界（2026-12-08）**：取样 10 次（两批各 5）；session 到「归类 + 开票 + 决策落地」为止，产品修复放下个 session；#311 follow-up 不纳入；U1 与 D6-1 均按下方建议拍板。预计总时长约 2 小时，其中约 40 分钟是等 CI。

## Approach

### 阶段 0 · 决策（用户，~10 分钟）

- **U1 判据**：原「≥5 次 main run 中 process 相位零红」把争抢类和单文件时序类混在一起。建议改为「零**争抢类**红；其余红须能证明是插桩/单文件时序（裸跑绿 + Coverage 红 + 串行队列无并发邻居）」。按新判据，#310 后的 2 次红（D2、reporter）都不属争抢类，U1 视为达标 → 解锁 D7（恢复 #300 legacy 隔离，另开 PR）。
- **D6-1**：本地 `test:coverage` 394 s < 600 s 触发线；且 Coverage 步的红与并发无关 → 判「不触发退回并行」，只把 CI 侧墙钟补记进 #306（U2 入账）。
- 拍板后以评论形式写进 #306（需授权）。

### 阶段 1 · CI 侧取样（~30 分钟，零文件改动）

- 仓库公开 → Actions 不计费；`ci.yml` 有 `workflow_dispatch` → 可并行触发，不走串行 rerun。
- 动作：`gh workflow run ci.yml --ref main`，两批各 5 次（每批 10 个 job，低于并发上限）。每次都是 `47e75de` 上带 #318 诊断的新样本。
- 命中率估算：D2 自 11-02 以来在 33 轮 main 中红了 9 腿 ≈ 27%/run → 10 次至少命中一次 ≈ 96%；delayed-B ≈ 3%/run，10 次约 26%，不强求。
- 跟踪：`gh run list --workflow CI --event workflow_dispatch --limit 10`；对失败的 run 拉 `--log-failed`，提取 `f0TimeoutEvidence=`（D2）与 `trial.error=`（delayed-B）。
- 备选：`gh run rerun 47635036434`（串行、慢，只在 dispatch 不可用时用）。

### 阶段 2 · 归类（~30 分钟）

- 按 JFox 两类归因法（耗时形态 / 邻居 / 步骤），结合 `f0TimeoutEvidence` 的三组计数：F0 写入与 flush、UI socket 流量、observer 帧。
  - **A 类（事件没产生）**：F0 根本没写/没 flush，或 observer 一帧都没到 → 修复票 = **#267**，#315 降级为它的 CI 复现用例；产品修复另开 session。
  - **B 类（事件到了但超窗）**：F0 已 flush、socket 有流量，只是晚于 10 s → #315 下做测试侧切片（复用 #305 的 `underCoverageInstrumentation()` 三层守卫模式，或预算调整）。
- 同一份证据顺带判：B/Q Node 24 `measured:false` 与 reporter 族是否同形（首帧未提交）→ 决定它们挂 #267 还是各自开票。

### 阶段 3 · 票据落地（~20 分钟，全部需授权）

- **新开 issue**：`step 22/24 B` Node 24 的两种形态（英文；附 run 46799653166 / 47632680887 链接；标注「与 #315/#267 可能同源，待证」；不预设修法）。
- **#315**：评论记录取样结果、`f0TimeoutEvidence` 原文与归类结论。
- **#267**：若 A 类，评论附 CI 侧证据，把 D2 登记为可复现形态（它至今「未在插桩下复现」）。
- **#306**：评论记录 U1 新判据、D6-1 结论、CI 侧墙钟（U2）。

### 阶段 4 · #311 follow-up —— **本 session 不纳入**（用户已定）

- 留在 HANDOFF §4B 待办：`test/attach-frame-witness.real.test.mjs:252,260` 与 `test/attach-frame-witness.epoch.real.test.mjs:148,157` 的裸 `createConnection` → 改走 `openSocket()`（`test-support/runner-socket.mjs:10`）；`test/runner-socket-hygiene.test.mjs` 的 A2 `TARGET` 扩成列表。test-only，需走 issue-driven stepwise。

### 阶段 5 · 收尾

- 若归类为 A 类：下个 session 从 #267 起、`stepwise` 档做产品修复。
- 更新 HANDOFF（§4A 改写为 #315 现状；补本次归类；D6-1/U1 结论）；JFox 沉淀本次的绿率分段与归类方法。

## Files to modify

- 代码：**无**（阶段 4 除外：上述 3 个测试文件）。
- 写入：GitHub 新 issue + #315 / #267 / #306 评论；`~/.github-issue-driven/zhuxixi/pi-agent-board/HANDOFF.md`（仓外）。

## Reuse

- `test-support/attach-evidence-diagnostics.mjs`：`describeD2Failure` / `describeDelayedBFailure`（#318 已合入，本 session 只消费其输出）
- `test-support/pty-attach-20b-scenario.ts:3838` `waitForD2SeedCommit`：证据采集点，`f0TimeoutEvidence` 三处落盘
- `test-support/instrumentation-gate.mjs` `underCoverageInstrumentation()`：若归类 B 类，切片时复用
- `test-support/runner-socket.mjs:10` `openSocket()`：阶段 4 复用
- JFox `202612040814495135`：两类归因法；`202612061825198739`：#315 切片现状

## Steps

- [x] 用户拍板：10 次 / 到开票为止 / #311 不纳入 / U1 与 D6-1 按建议
- [x] 阶段 0：起草 #306 评论（U1 新判据 + D6-1 结论 + CI 墙钟），经授权后发出
- [x] 阶段 1：dispatch 第一批 5 次 → 第二批 5 次 → 收集失败样本
- [x] 阶段 2：按证据做 A/B 归类，判 B/Q Node 24 与 reporter 族是否同源
- [x] 阶段 3：开 B/Q Node 24 issue；评论 #315 / #267（经授权）
- [x] 阶段 5：HANDOFF 更新 + JFox 沉淀（经授权）

## Verification

- **取证**：≥1 次 D2 失败日志含 `f0TimeoutEvidence=`；若 10 次全绿，如实记录「10 次未复现」，归类延后并讨论加大样本。
- **票据**：4 族全部有票或明确挂在某票下；#306 评论含新 U1 判据与 D6-1 结论。
- 不改代码，`npm test` 不是本 session 验收项（阶段 4 除外，届时按 issue-driven 流程验收）。

## 已拍板的决策（2026-12-08）

1. 取样规模：10 次，两批各 5。
2. session 边界：到「归类 + 开票 + 决策落地」为止；A 类的产品修复下个 session 从 #267 起、`stepwise` 档。
3. #311 follow-up 不纳入本 session。
4. U1 改为「零争抢类红」判据，#310 后视为达标；D6-1 判「不退回并行」。两者写入 #306 评论。

## 授权清单（每项发出前单独确认）

- `gh workflow run ci.yml --ref main` × 10
- 新开 issue（B/Q Node 24）
- 评论 #306 / #315 / #267
- 写 `~/.github-issue-driven/zhuxixi/pi-agent-board/HANDOFF.md`、JFox 沉淀
