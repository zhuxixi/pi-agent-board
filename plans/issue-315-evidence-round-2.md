# #315 第二轮取证：给 `f0TimeoutEvidence` 补 snapshot 内容、主机 witness 状态与提交策略状态（2026-12-09）

## Context

- **为什么要第二轮**：12-08 的 11 个样本把 D2 归为 A 类（首帧从未进入 UI 的 committed view），但现有 `f0TimeoutEvidence` 只数消息条数，看不出**断在哪一步**：投递的 snapshot 里有没有种子、主机的 frame witness 是否还活着、UI 提交策略停在什么状态。修复票落在 #267 还是 #324 取决于这三点。
- **探代码得到的关键事实**：
  1. D2 用的假子进程 `test-support/fake-pty-generation-pi.mjs` **不写任何 frame 标记**（`agent-board-frame` 0 处）。所以 D2 里 `viewProof: 0` 是**设计内的正常状态**，不是 #324「reporter 丢失」的证据——这修正了 12-08 #267 评论里「proof 通道为零」的措辞。D2 的卡点因此落在「无标记子进程 + 可能的空 baseline」这条提交策略上，仍归 #267。
  2. `captureClientSockets()`（`pty-attach-20b-scenario.ts:567`）把每条 rx 消息**完整 JSON 解析**后存进 `rxLines[].msg`；而 `summarizeTransportRead`（`:3717`）只数 hello / snapshot_begin / snapshot_end / output / view_proof 五种，**`snapshot_frame`（装行内容的那条）没数**，`snapshot_begin.empty`（runner 在 `model.lastSeq === 0` 时打的「空 baseline」标记，`src/core/terminal-attach-protocol.mjs:224–245`）也没读。两个字段都能从已采集数据**纯函数算出**，不需要新的 I/O。
  3. `runDSingle` 在采集点持有 `host.root` / `host.viewId`，`readHost()` 已在仓内广泛使用，`host.json.frameWitness.enabled` 由 `runner/pty-runner.mjs:686` 写入（reporter 丢失时写 `{enabled:false}`，即 #324 的指纹）。
  4. UI 侧提交策略的状态（`readyReason` / `proofStatus` / `deadlineState` / `notReadyReason`）在 `src/ui/pty-attach.ts` 里都是 private 字段，但组件通过 `opts.onDiagnostic`（`:2110`）对外发 settle 诊断；`mountRestartSide` 构造组件时可以挂一个收集器。D2 场景里 `side.component` 在进程内，也可按既有做法用类型断言直读（`:780`、`:1226` 有先例），但 onDiagnostic 更稳。
- **边界**：test-only，不改产品代码；挂在 #315 下（证据归属票），PR 走 issue-driven `stepwise`（本计划 = 设计闸门，push/PR = 第二道闸门）。

## Approach

### 证据结构扩展（`D2SeedTimeoutSnapshot`，保持向后兼容、只增字段）

```ts
transport: {
  status, uiSockets, hello, snapshotBegin, snapshotEnd, output, viewProof,
  snapshotFrame: number;      // 新增：装行内容的 snapshot_frame 条数
  snapshotEmpty: boolean;     // 新增：任一 snapshot_begin 的 empty === true（空 baseline）
  snapshotHadSeed: boolean;   // 新增：任一 snapshot_frame / snapshot_begin 的 JSON 载荷含种子行
}
host: {                         // 新增段
  readStatus: D2FileReadStatus; // host.json 读状态（ok / missing / unreadable …）
  state: string | null;         // alive / exited …
  frameWitnessEnabled: boolean | null;   // #324 指纹：reporter 丢失时为 false
}
policy: {                       // 新增段，来自 onDiagnostic 收集的最后一条 settle 诊断
  status: "collected" | "unavailable";
  readyReason: string | null; proofStatus: string | null;
  deadlineState: string | null; notReadyReason: string | null;
}
```

- `snapshotHadSeed` 的判定：对 UI socket 上的 `snapshot_begin` / `snapshot_frame` 消息做 `JSON.stringify(msg).includes(seedLiteralLine)`，与 `runner.sawSeedLine` 用同一个 `seedLiteralLine`。
- `policy` 段：`mountRestartSide` 的 options 加可选 `onDiagnostic`，`runDSingle` 传收集器；采集点取最后一条 settle 诊断。没有就 `{status:"unavailable"}`，永不因此抛错。
- **2 KiB 上限不变**（`describeD2Failure` 的 `D2_SNAPSHOT_OVERSIZED`）：当前 JSON ≈ 330 字节，新增约 200 字节；A2 的 oversize 测试继续覆盖「超限换成固定记录」。
- 任何新字段的采集失败都退化为 `null` / `unavailable`，**原始超时错误原样重抛**（沿用 #318 的隔离原则）。

### 取样后的判读表（写进 #315 评论）

| 观察 | 含义 | 修复票 |
|---|---|---|
| `snapshotEmpty:true` + `snapshotFrame:0` + `output:1` | baseline 摄于 F0 之前，之后到达的 output 没被提交 | #267（空 baseline + 无标记子进程的提交策略） |
| `snapshotHadSeed:true` + `seedMatchedFrames:0` | snapshot 有种子但 UI 没渲染出来 | #267（hydration / projection） |
| `host.frameWitnessEnabled:false` | 新鲜主机上 witness 被关 | #324 |
| `policy.proofStatus` / `readyReason` 组合 | 定位策略停在哪个分支 | 对应票 |

### 附带的诚实修正

- 在 #267 发一条简短更正：D2 的子进程不发 frame 标记，`viewProof: 0` 是设计内状态；12-08 评论里「proof 通道为零」应读作「该路径本就不依赖 proof」。同步到 #315 评论里。

## Files to modify

- `test-support/pty-attach-20b-scenario.ts`
  - `D2SeedTimeoutSnapshot` / `D2SeedTimeoutSummaryInput` / `D2SeedTimeoutCollectInput` 类型（`:3634` 附近）
  - `summarizeTransportRead`（`:3717`）：加三项计数 / 判定
  - `summarizeD2SeedTimeout`（`:3663`）与 `collectD2SeedTimeoutEvidence`（`:3812`）：加 `host`、`policy` 段；`collectD2SeedTimeoutEvidence` 读 `readHost(host.root, host.viewId)`
  - `mountRestartSide`（`:1038` 附近）：options 加可选 `onDiagnostic`，转发给组件 opts
  - `runDSingle`（`:3893`）：传收集器与 `host`，采集点带上 `policy`
- `test/attach-evidence-diagnostics.test.mjs`（#318 的 A1–A4 家族）
  - A2 纯函数：`snapshotFrame` / `snapshotEmpty` / `snapshotHadSeed` 三项各一条正例 + 一条「无 UI socket 时仍 unavailable」
  - A2 I/O：`host.json` missing / unreadable / 非 regular 文件 → `readStatus` 与 `frameWitnessEnabled:null`；`policy` 收集器缺位 → `unavailable`
  - A3：新字段随 `f0TimeoutEvidence` 落到返回记录 / `summary.json` / `iterations.jsonl`（现有三处测试扩字段断言）
  - 2 KiB 上限：构造含新字段的大快照，断言 oversize 仍换固定记录
- 不改：`src/`、`runner/`、`scripts/`、`ci.yml`

## Reuse

- `test-support/pty-attach-20b-scenario.ts:3838 waitForD2SeedCommit`：#318 的采集 seam，原样复用
- `test-support/pty-attach-20b-scenario.ts:567 captureClientSockets`：rx 行已含完整消息，零新 I/O
- `readHost()`（`test-support/` 内既有 helper，`:625` 等处使用）：读 `host.json`
- `test-support/attach-evidence-diagnostics.mjs:154 describeD2Failure`：格式器不动，只消费新字段
- `src/ui/pty-attach.ts:2110 opts.onDiagnostic` / `buildSettleDiagnostic`：policy 段的来源
- 测试夹具：`test/attach-evidence-diagnostics.test.mjs` 的 `scenarioSeam()`、`collectFrom(dir)`、A4「real controlled child」模式

## Steps

- [ ] 1. 认领：在 #315 评论登记第二轮取证范围（含「子进程无标记」的修正），`git worktree` 新建分支 `issue-315-evidence-round-2`（基于 `8407db3`）
- [ ] 2. TDD：先写 A2 三项纯函数测试 + host/policy 的 I/O 测试（红）
- [ ] 3. 实现类型扩展、`summarizeTransportRead`、`collectD2SeedTimeoutEvidence` 的 host/policy 段、`mountRestartSide` 的 `onDiagnostic` 透传（绿）
- [ ] 4. 跑 `npm run typecheck`、`node --test test/attach-evidence-diagnostics.test.mjs`、`node --test test/pty-attach-20b.test.mjs`、`npm test`
- [ ] 5. push → PR（`test:` 前缀，引用 #315）；**在 PR 分支上 `gh workflow run ci.yml --ref <branch>` 两批各 5 次**取样；任一 D2 命中即核对三组新字段是否出现并按判读表归类
- [ ] 6. 把取样结果与判读写进 #315 评论；#267 发更正 + 判读结论；决定修复票（#267 或 #324）
- [ ] 7. 合并后更新 HANDOFF §4A 与 JFox（`202612090828288703` 追加「子进程无标记」修正）

## Verification

- **单元**：A2 新增用例全绿；A3 三处落盘测试含新字段；oversize 上限测试不变。
- **端到端**：PR 分支 dispatch 取样——D2 命中时 `f0TimeoutEvidence=` 必须带 `snapshotFrame` / `snapshotEmpty` / `snapshotHadSeed` / `host.frameWitnessEnabled` / `policy` 五项；10 次未命中则如实记录「新字段未在 CI 验证」，以单元测试 + A4 受控子进程测试为准。
- **不回归**：`npm test` 的 pass total 与 main（2208）一致加减新增用例数；`npm run verify` exit 0。

## 授权清单（每项发出前单独确认）

- `git worktree add` + 分支 / push / 开 PR
- #315 评论（认领 + 结果）、#267 更正评论
- `gh workflow run ci.yml --ref <branch>` × 10
- 合并后的 HANDOFF / JFox 写入
