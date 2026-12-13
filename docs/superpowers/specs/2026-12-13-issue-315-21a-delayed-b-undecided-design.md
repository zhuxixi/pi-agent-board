# #315 修复 `21A delayed-B` 与 `21A undecided` 测试夹具竞态

Drafted: google-ai-ultra/gemini-4-neon (selected) · google-ai-ultra/gemini-4-neon (physical) @ 2026-12-13T20:10:24+08:00
Revised: google-ai-ultra/gemini-4-neon (selected) · google-ai-ultra/gemini-4-neon (physical) @ 2026-12-13T20:24:26+08:00

## 30 秒读懂

**`#315` 的 `20B D2` 一半已由 PR #329（`#267`）合入修复，本切片修复同一场景文件里剩余的两处 `21A` 测试夹具竞态，合入后关闭 `#315`。** 两处问题均在 `test-support/pty-attach-timing-scenario.ts`，不涉及任何生产代码：

- **`21A delayed-B` 漏检快照内嵌证明**：当子进程种子帧 `F0` 在 UI 重连订阅前已写入 runner，runner 会把完整的 `F` 证明直接内嵌在 `snapshot_end.viewProof`（`status: "covered"`）里，不再额外发独立 `type: "view_proof"` 消息；夹具只等独立 `view_proof`，在 CI（run `48683449900`）必卡满 12 秒超时。本地已确定性复现（`standalone view_proof F count: 0`）。
- **`21A undecided` 非空基线漏排空 + 盲目轮次排空**：非空快照路径直接跳过证明等待和排空检查；空基线路径用固定 100 轮 `flushVirtual` 代替条件排空，还用 `.catch(() => {})` 吞掉超时并切到 `F1` 兜底，掩盖真实失败并撞上外层硬断言 `'F1' !== 'F0'`（run `47958587550`）。同时实查 `@xterm/headless` 发现其 `WriteBuffer` 用 `globalThis.setTimeout(..., 0)` 调度解析，直接 `await observer.whenIdle()` 在 `FakeClock` 下会死锁，必须采用「非阻塞探测 `observer.whenIdle()` + 推进 `clock.fireDueNow()`」的条件排空，且绝不推进虚拟时钟。
- **附带修补同一文件 `trial.rx` 抓包断行隐患**：`openTimingTrial` 当前对每个 `socket.on("data")` 分片直接按 `\n` 切分，缺少按 socket 维护的 `StringDecoder` 与行残片缓冲；改为纯函数按行重组，防止跨 chunk 分割的 `snapshot_end` / `view_proof` 被静默丢弃。
- **确定性回归验证**：新增仅用于测试的 `--seed-before-subscribe 1` 条件等待（等待 `host.json` 的 `frameWitness.proofs >= 1 && lastProof.marker === "F"`，零固定 sleep），在 `delayed-B` 与 `undecided` 上强制覆盖「非空覆盖快照 + 0 条独立 `view_proof(F)`」这一真实 CI 交错路径，并保持所有既有真方向契约与 PR #318 的 A4 静态守卫原样不松动。

## 背景与根因依据

- PR #329（`b7131f0`）移除了 `src/ui/pty-attach.ts` 未决期的 100 ms `jiggleStartTimer`，解决了 `#267` 与 `#315` 的 `20B D2` 一半；PR CI（`49097474272`）与 `main` push CI（`49101227112`）均一次全绿。
- **`21A delayed-B` 根因**（CI run `48683449900`，`test-support/pty-attach-timing-scenario.ts:1379–1385`）：
  - `startLateHost(trial, "plain")` 启动 `runner/pty-runner.mjs` → `test-support/fake-pty-frame-wrapper.mjs` → `test-support/fake-pty-pi.mjs`（`plain`），并由 `ensureFrameReporter` 写入 `frameTokenPath`。
  - `fake-pty-frame-wrapper.mjs` 每 20 ms 轮询 `frameTokenPath`，读到 token 后立刻 flush `S + OPEN + F0 + CLOSE + F`；与此同时，`pumpUntilReal` 推进虚拟时钟触发 UI 重连与 `subscribe_terminal`。
  - 协议存在三种合法交错：
    1. **空基线 + 实时证明**：`subscribe_terminal` 先到 → `snapshot_begin { empty: true }` + `snapshot_end { viewProof.status: "unknown" }` → 随后实时到达 `output` 与独立 `view_proof(F)`。
    2. **非空覆盖快照**：`F0` 与 `F` 先到达 runner → `snapshot_begin`（非空）+ `snapshot_frame` + `snapshot_end { viewProof: { status: "covered", proof: { marker: "F", ... } } }`；按 `src/core/terminal-attach-protocol.mjs:159–205`，`flushCaptureViewProofRecords` 只回放 capture 期间入队的记录，因此**零条**独立 `type: "view_proof"` 发出。
    3. **帧中段非空快照**：seq 1（`\x1b[?1049h`）与 `DCS S` 先到 → `snapshot_begin` 非空、`snapshot_end.viewProof.status === "unavailable"`（`candidate-open`）→ 随后实时到达 `output(F0)` 与独立 `view_proof(F)`。
  - 现行 `runDelayedB()` 仅检测 `msg.type === "view_proof" && msg.record?.marker === "F"`，遇到交错 2 必超时 12 s。
- **`21A undecided` 根因**（CI run `47958587550`，`test-support/pty-attach-timing-scenario.ts:1099–1148`）：
  1. `pumpUntilReal`（`:820–832`）在 `await realSleep(10)` 后的下一轮循环顶部命中 `if (predicate()) return ticks;` 直接返回，返回前未调用 `flushVirtual`。当 `baselineEmpty === false` 时，`if (baselineEmpty)` 整块被跳过，既不等交错 3 的实时 `F` 证明，也不排空 `component.term` 与 `observer.headless`，导致第 1120 行过早判 `seedComplete === null`。
  2. `@xterm/headless` 的 `WriteBuffer.write` / `_innerWrite` 使用 `globalThis.setTimeout(..., 0)` 调度解析，而 `openTimingTrial` 在安装 `FakeClock` 后拦截了 `globalThis.setTimeout`。因此，在 `FakeClock` 激活时直接 `await trial.observer.whenIdle()` 会在 `observer.pendingCount > 0` 时死锁；而固定轮次的 `flushVirtual(trial.clock, 100)` 又不核验 `component.parserWritesInFlight === 0`、`tui.immediateRenderScheduled !== true` 与 `observer.whenIdle()` 是否真正就绪。
  3. `runUndecided()` 使用 `script: "plain"`（`fake-pty-pi.mjs:550` 恒发射 `F0`），且 `test/pty-attach-timing.test.mjs:240` 无条件断言 `ev.targetFrameId === "F0"`。旧代码用 `.catch(() => {})` 吞掉证明等待超时并回退驱动 `F1`，把真实夹具竞态伪装成 `'F1' !== 'F0'`。
- **共享 `trial.rx` 抓包隐患**（`test-support/pty-attach-timing-scenario.ts:581–592`）：`openTimingTrial` 的 `socket.on("data")` 监听器每次直接 `chunk.toString("utf8").split("\n")`，未按 socket 保留跨 chunk 的残行与多字节 UTF-8 解码状态；若 `snapshot_end` 或 `view_proof` 被拆在两次读取间会被静默丢弃。

详见调研记录：[03-21a-delayed-b-and-undecided-root-cause.md](research/03-21a-delayed-b-and-undecided-root-cause.md)。

## 设计方案

所有改动限定在 `test-support/pty-attach-timing-scenario.ts` 与 `test/pty-attach-timing.test.mjs`。遵循仓内「纯函数核心 + 薄异步/I/O 外壳」约定，拆成四个边界清晰的部件：

### D1 · 完整视图证明判定（纯函数）

在 `test-support/pty-attach-timing-scenario.ts` 新增并导出两个纯函数：

1. **`isCompleteViewProofMessage(msg: unknown): boolean`**（待新增）：
   - 非对象、`null` 或数组返回 `false`。
   - `msg.type === "view_proof"`：当且仅当 `msg.record` 为非空普通对象且 `msg.record.marker === "F"` 返回 `true`（拒绝 `S` / `A` / 缺字段）。
   - `msg.type === "snapshot_end"` 或 `msg.type === "view_proof_state"`：当且仅当 `msg.viewProof` 为非空普通对象、`msg.viewProof.status === "covered"`、且 `msg.viewProof.proof` 为非空普通对象且 `msg.viewProof.proof.marker === "F"` 返回 `true`。
   - **明确拒绝 `snapshot_begin`**（即使 `snapshot_begin.viewProof.status === "covered"`）：因为 `snapshot_begin` 早于 `snapshot_frame` 与 `snapshot_end`，capture 过程中的记录丢弃或 reporter 重置可在 `snapshot_end` 把覆盖状态降级为 `unknown`。
   - 其余消息类型（`hello` / `status` / `output` / `snapshot_frame` / `frame_witness_enable` 等）均返回 `false`。
2. **`hasCompleteViewProof(rx: ReadonlyArray<{ msg?: unknown }>): boolean`**（待新增）：
   - 从 `rx` 尾部逆向定位最近一条 `msg?.type === "snapshot_begin"`；若存在，仅扫描其之后的消息（防止重快照后被旧基线的历史证明误满足）；若不存在（例如纯单测直接传证明消息），从索引 0 开始扫描。
   - 扫描区间内任意一条满足 `isCompleteViewProofMessage(entry?.msg)` 即返回 `true`，否则返回 `false`。
   - 同步新增纯计数辅助函数 **`countStandaloneCompleteProofs(rx: ReadonlyArray<{ msg?: unknown }>): number`**（待新增）：按同样的「最近 `snapshot_begin` 之后」作用域统计 `msg.type === "view_proof" && msg.record?.marker === "F"` 的条数，写入 `delayed-B` 与 `undecided` 的证据字段 `standaloneViewProofFCount`，用于回归测试客观证明覆盖快照路径确实零条独立 `view_proof(F)`。

### D2 · `trial.rx` 跨 chunk 协议行重组（纯函数 + 薄 socket 外壳）

1. **`parseProtocolJsonChunk(carry: string, text: string): { messages: Array<Record<string, unknown>>; carry: string }`**（待新增，纯函数）：
   - 拼接 `carry + text`，按 `"\n"` 分割，末尾不完整片段作为新的 `carry` 返回。
   - 逐行忽略纯空白行；尝试 `JSON.parse`，仅保留非 `null` 且非数组的普通对象消息；非法 JSON 行静默跳过（不污染同行邻近合法消息，也不破坏后续 `carry`）。
2. **`openTimingTrial`（既有修改，`:581–592`）**：
   - 每个被挂接 `data` 监听的 socket 独立持有一个 `rxCarry = ""` 与 `StringDecoder("utf8")`（来自 `node:string_decoder`）。
   - `chunk` 为 `string` 时直接使用（`PtyAttachComponent` 已调用 `socket.setEncoding("utf8")`）；为 `Buffer` 时经 `decoder.write(chunk)` 有状态解码，避免多字节 UTF-8 跨片损坏。
   - 将 `(rxCarry, text)` 交给 `parseProtocolJsonChunk`，更新 `rxCarry`，将返回的每条 `msg` 以 `{ at: clock.now(), type: "rx", msg }` 推入 `rx`。

### D3 · 虚拟时钟零推进、无死锁条件排空（可注入纯逻辑核心 + 薄 trial 外壳）

1. **`drainVirtualIdle(input)`（待新增，导出）**：
   - 签名：
     ```ts
     export interface VirtualDrainResult {
     	settled: boolean;
     	passes: number;
     	fired: number;
     	clockBefore: number;
     	clockAfter: number;
     	timedOut: boolean;
     	componentIdle: boolean;
     	tuiIdle: boolean;
     	observerIdle: boolean;
     }

     export async function drainVirtualIdle(input: {
     	clock: Pick<FakeClock, "now" | "fireDueNow">;
     	observer: { whenIdle: () => Promise<void> };
     	isComponentIdle?: () => boolean;
     	isTuiIdle?: () => boolean;
     	maxPasses?: number;
     	timeoutMs?: number;
     	quietPasses?: number;
     	yieldTurn?: () => Promise<void>;
     	waitRealStep?: () => Promise<void>;
     }): Promise<VirtualDrainResult>
     ```
   - 行为契约：
     - **零虚拟时间推进**：全过程只调用 `clock.fireDueNow()`，绝不调用 `clock.tick()`，保证 `clockAfter === clockBefore`。
     - **非阻塞探测 `observer.whenIdle()`（消除 FakeClock 死锁）**：维护 `observerPending` / `observerIdle` 标志，同一时刻最多挂一个 `observer.whenIdle().then(...)` 回调，不在泵出 `clock.fireDueNow()` 前 `await observer.whenIdle()`。当 `observer.pendingCount === 0` 时，`AttachPresentationObserver.whenIdle()` 同步返回 `Promise.resolve()`，一次微任务即可置 `observerIdle = true`；当 `pendingCount > 0` 时，由下一轮 `clock.fireDueNow()` 驱动 `@xterm/headless` 的 0 ms `_innerWrite()` 完成解析并唤醒该 Promise。
     - **安静确认（`quietPasses`，默认 2）**：每轮先 `await yieldTurn()`（默认 `flushRealTurn` 即 `setImmediate`，让 `process.nextTick` 的 `Tui.requestImmediateRender` 先执行）与 `await Promise.resolve()`，再执行 `fired = clock.fireDueNow()`。只有当本轮 `fired === 0`、`isComponentIdle()` 为真、`isTuiIdle()` 为真、非阻塞探测后 `observerIdle === true`、且再查 `extraFired = clock.fireDueNow() === 0` 且 `isComponentIdle() && isTuiIdle()` 仍为真时，`quietStreak += 1`；否则 `quietStreak = 0`（若 `fired === 0 && extraFired === 0` 且仍有条件未就绪，调用 `await waitRealStep()` 默认 `realSleep(5)`，避免在慢真实异步工作期间空转耗尽 `maxPasses`）。
     - **有界终止**：`quietStreak >= quietTarget` 时返回 `{ settled: true, timedOut: false, ... }`；超过真实时间 `timeoutMs`（默认 `5000`）返回 `{ settled: false, timedOut: true, ... }`；耗尽 `maxPasses`（默认 `200`）返回 `{ settled: false, timedOut: false, ... }`。
2. **`drainTrialVirtualIdle(trial: TimingTrial, options?)`（待新增，内部薄封装）**：
   - 将 `trial.clock`、`trial.observer` 接入 `drainVirtualIdle`。
   - `isComponentIdle`: 读取 `(trial.component as { parserWritesInFlight?: number }).parserWritesInFlight` —— 若为数字则判 `=== 0`，否则退化为 `true`。
   - `isTuiIdle`: 读取 `(trial.tui as { immediateRenderScheduled?: boolean }).immediateRenderScheduled !== true`。

### D4 · `runDelayedB`、`runUndecided` 接线与确定性覆盖快照回归接缝

1. **条件等待 runner 落盘种子证明（纯谓词 + 窄接口导出辅助函数）**：
   - `hasRunnerSeedProof(host: unknown): boolean`（待新增，纯函数导出）：当且仅当 `host` 的 `frameWitness` 满足 `enabled === true && typeof proofs === "number" && proofs >= 1 && lastProof?.marker === "F"` 时返回 `true`。
   - `waitForRunnerSeedProof(target: { root: string; viewId: string }, timeoutMs: number, label: string): Promise<void>`（待新增，导出）：使用 `waitReal` 轮询 `hasRunnerSeedProof(readHost(target.root, target.viewId))`，超时按既有 `waitReal` 契约抛出 `timed out (real ${timeoutMs}ms) waiting for: ${label}`。接受窄接口 `{ root, viewId }`，便于单测直接用空临时目录或受控 `host.json` 驱动。
   - **触发时序验证**：在 `runDelayedB`（虚拟时刻 300，下次 `retryTimer` 到期 450）和 `runUndecided`（虚拟时刻 240，下次 `retryTimer` 到期 390）中，该函数在 `startLateHost` 之后、`pumpUntilReal` 之前执行；期间 `trial.clock` 冻结不推进，因此 UI socket 无法提前连接。当 `host.json` 写出 `proofs >= 1` 且 `lastProof.marker === "F"` 时（`runner/pty-runner.mjs:201, 300, 1426`），`F0` 与其完整证明已进入 runner 状态机，随后 `pumpUntilReal` 建连订阅必命中「非空覆盖快照 + 0 条独立 `view_proof(F)`」路径。
2. **`runDelayedB(artifactDir, options?: { seedBeforeSubscribe?: boolean })`（既有修改，`:1371–1435`）**：
   - 保持虚拟时钟先走 300 ms、`beforeCommits` / `beforeHooks` 采样与 `startLateHost(trial, "plain")` 不变。
   - 若 `options?.seedBeforeSubscribe === true`，先 `await waitForRunnerSeedProof(trial, 12_000, "delayed-B seed proof before subscribe")`。
   - `pumpUntilReal` 等待 `snapshot_end` 到达。
   - `waitReal(() => hasCompleteViewProof(trial.rx), 12_000, "delayed-B complete proof")`——同时接受独立 `view_proof(F)`、快照内嵌 `snapshot_end.viewProof`（`covered` + `proof.marker === "F"`）以及 `view_proof_state.viewProof`。
   - 用 `const preBudgetDrain = await drainTrialVirtualIdle(trial)` 替换 `await flushVirtual(trial.clock, 200)`；若 `!preBudgetDrain.settled`，显式抛出携带排空快照的错误。
   - 保持 `const completeFrameAt = trial.clock.now(); trial.clock.tick(MODERN_PUBLISH_BUDGET_MS);` 与 `evaluateDelayed` / `evaluatePublishCursor` / `evaluatePublishOrdering` / `pumpForCompletePublish` 真方向断言不变；预算推进后用 `drainTrialVirtualIdle(trial)` 排空（未收敛时抛错）。
   - 返回证据保持原有全部字段不变，仅追加两个只读诊断字段：`baselineKind: baselineEmpty ? "empty-live" : "snapshot"`、`standaloneViewProofFCount: countStandaloneCompleteProofs(trial.rx)`。
3. **`runUndecided(artifactDir, options?: { seedBeforeSubscribe?: boolean })`（既有修改，`:1073–1186`）**：
   - 保持前 240 ms 未决窗口检测、`evaluateUndecided` 与 `startLateHost(trial, "plain")` 不变。
   - 若 `options?.seedBeforeSubscribe === true`，先 `await waitForRunnerSeedProof(trial, 12_000, "undecided seed proof before subscribe")`。
   - `pumpUntilReal` 等待 `snapshot_end` 到达，读取 `baseline`、`qualifiedIdentity`、`baselineEmpty`。
   - **不再按 `if (baselineEmpty)` 分叉跳过**：统一执行 `await waitReal(() => hasCompleteViewProof(trial.rx), 12_000, "undecided complete proof")`（移除 `.catch(() => {})`，超时直接作为 `trial.error` 暴露），紧接 `const seedDrain = await drainTrialVirtualIdle(trial)`（未收敛显式抛错）。
   - 目标固定为 `plain` 脚本恒产出的种子帧 `targetId = "F0"`、`targetLiteral = producerLiteral("F0")`，删除过时的 `F1` 兜底分支（保留 `beforeTransition`、`completeBefore`、`for (step = 0..19)` 过渡循环与全部既有输出字段，追加 `standaloneViewProofFCount: countStandaloneCompleteProofs(trial.rx)`；若产品回归导致 `F0` 未在现代边界提交，`completeBeforeTransitionLoop` 仍诚实记为 `false` 并在 `test/pty-attach-timing.test.mjs:242` 失败）。
4. **CLI 选项解析与执行入口（既有修改，`:1600–1655`）**：
   - `parse21ACli(argv)` 增加可选参数 `--seed-before-subscribe`（仅允许 `"0"` 或 `"1"`，默认 `false`）；当值为 `"1"` 且 `caseId` 不是 `"delayed-B"` 或 `"undecided"` 时，调用 `cliError(...)` 以退出码 2、空 stdout 拒绝；其他非法值同样退出码 2。
   - `runCase21A(options)` 透传 `seedBeforeSubscribe` 给 `runDelayedB` 和 `runUndecided`。
   - `test/pty-attach-timing.test.mjs` 中的 `runCli(t, caseId, extraArgs = [])` 仅在末尾追加 `...extraArgs`（保留 `collectScenarioResult(child)`、`t.after` 清理、`--experimental-transform-types`、`--artifact-dir` 与无 `exit` 解析，完全满足 `test/attach-evidence-diagnostics.test.mjs` 的 A4 静态守卫）；既有的 `step 21A delayed-B CONTRACT:` 与 `step 21A undecided:` 测试体保持原断言不变。

## 可测性拆分设计

命名契约（对齐 `test/pty-attach-timing.test.mjs` 既有 8 条纯单测与 1 条 CLI 测试）：
- D1 / D2 / D3 及 D4 `hasRunnerSeedProof` / `waitForRunnerSeedProof` 的新增单元测试名**必须以 `step 21A: ` 开头**（21A 后紧跟冒号和空格），确保 `^step 21A:` 过滤模式精确命中。
- D4 新增 CLI 参数负例测试名**必须以 `step 21A CLI: ` 开头**，确保 `^step 21A CLI:` 过滤模式精确命中。

| 部件 | 函数 / 符号 | 类型与定位 | 副作用边界 | 测试方式与边界 |
| --- | --- | --- | --- | --- |
| D1 证明判定 | `isCompleteViewProofMessage`、`hasCompleteViewProof`、`countStandaloneCompleteProofs` | 纯函数（待新增，导出自 `test-support/pty-attach-timing-scenario.ts`） | 零 I/O、零时钟、零外部状态 | 单元测试（`step 21A: ` 前缀）直接通过 `import(scenarioPath)` 传入合成 `rx` 数组，覆盖正例、所有拒绝分支与重快照截断边界 |
| D2 协议行重组 | `parseProtocolJsonChunk` | 纯函数（待新增，导出自 `test-support/pty-attach-timing-scenario.ts`） | 零 socket/fs，纯字符串与 JSON 解析 | 单元测试（`step 21A: ` 前缀）传入跨 chunk 拆行、多行合并、空行、坏 JSON、非对象 JSON，核对输出消息与残片 `carry`；另用一个合成 `Buffer` + `StringDecoder` 验证多字节 UTF-8 跨片 |
| D3 虚拟空闲排空 | `drainVirtualIdle` | 可注入依赖的纯异步协调器（待新增，导出自 `test-support/pty-attach-timing-scenario.ts`） | 仅通过参数接口访问 `clock`、`observer.whenIdle`、`isComponentIdle`、`isTuiIdle`、`yieldTurn`、`waitRealStep` | 单元测试（`step 21A: ` 前缀）注入真实 `createFakeClock` + 合成 observer（含 0 ms 定时回调模拟 `@xterm/headless`、真实异步慢回调、永不 resolve 的卡死回调），验证零死锁、零虚拟时钟推进与超时返回 |
| D4 种子证明前置等待 | `hasRunnerSeedProof`、`waitForRunnerSeedProof` | 纯谓词 + 薄磁盘轮询外壳（待新增，导出自 `test-support/pty-attach-timing-scenario.ts`） | `hasRunnerSeedProof` 零副作用；`waitForRunnerSeedProof` 仅经 `readHost(target.root, target.viewId)` 读临时目录 `host.json` 并用 `realSetTimeout` 轮询 | 单元测试（`step 21A: ` 前缀）对 `hasRunnerSeedProof` 验证正/负对象形状；对 `waitForRunnerSeedProof` 用空临时目录 + `timeoutMs: 50` 测超时抛错，另用临时目录从 `enabled: false`/`marker: "S"` 翻转为 `enabled: true, proofs: 1, marker: "F"` 测正常收敛 |
| D4 CLI 参数解析 | `parse21ACli` | 参数校验函数（既有扩展，导出自 `test-support/pty-attach-timing-scenario.ts`） | 仅非法输入调用 `cliError` 退出 2；合法输入纯返回 | 单元测试（`step 21A CLI: ` 前缀）直接测合法解析，子进程 CLI 测试验证非法 `--seed-before-subscribe` 值与不支持 case 均退出 2 且 stdout 为空 |
| D4 真实端到端回归 | `runDelayedB`、`runUndecided`（经 `runCli` 子进程执行） | 真实 runner / child / component / TUI / observer 集成（既有修改） | `openTimingTrial` 会修补 `Socket.prototype.write`，因此必须通过 `runCli` 子进程隔离 | 在 `test/pty-attach-timing.test.mjs` 新增两条子进程集成测试，以 `--seed-before-subscribe 1` 强制触发非空覆盖快照路径，校验 `baselineKind === "snapshot"`、`standaloneViewProofFCount === 0` 与完整契约断言 |

## 验收矩阵

本切片全部为测试基础设施修复，100% 可自动化验证，无需人工实测项。

> **Node 版本前置说明**：下表 A5/A6 定向命令中的 `--test-concurrency=1` 需 Node ≥ 21（CI 矩阵 Node 22/24 与本机 Node `24.22.1` 均已满足；按仓内 `scripts/run-perf-gate.mjs:27` 与 `test-support/test-partition.mjs` 的 `supportsTestConcurrency` 约定，若在 `package.json` `engines` 下限 Node 20 运行，A1–A4 单文件命令本就不带该 flag，A5/A6 去掉 `--test-concurrency=1` 并按单文件依次执行即可）。

| ID | 功能点 | 验收方式 | 具体验证命令 | 通过标准 |
| --- | --- | --- | --- | --- |
| A1 | D1 完整视图证明判定（正例、负例、重快照边界与独立证明计数） | 自动化验证（unit） | `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs` | runner 输出确认新增的 `step 21A: ` D1 单测均实际执行并通过：接受 `view_proof(F)`、`snapshot_end.viewProof(covered+F)`、`view_proof_state.viewProof(covered+F)`；拒绝 `S`/`A`、`snapshot_begin.viewProof(covered)`、缺失/`unknown`/`unavailable`/非 `F` 证明；重快照 `snapshot_begin` 之后的判定不被旧基线证明误满足；`countStandaloneCompleteProofs` 精确统计当前基线独立 `F` 条数 |
| A2 | D2 `parseProtocolJsonChunk` 跨片行重组与非法行容错 | 自动化验证（unit） | 同 A1 | runner 输出确认新增的 `step 21A: ` D2 单测均实际执行并通过：跨 2–3 chunk 拆分的 `snapshot_end` 与 `view_proof` 完整还原且残片 `carry` 归空；非法 JSON 行、空行及数组/标量 JSON 被忽略且不丢失同行前后合法消息；`StringDecoder` 对多字节 UTF-8 跨片不产生替换字符 |
| A3 | D3 `drainVirtualIdle` 零死锁、零时钟推进与失败/超时分支 | 自动化验证（unit） | 同 A1 | runner 输出确认新增的 `step 21A: ` D3 单测均实际执行并通过：① observer 的 `whenIdle()` 依赖 `FakeClock` 0 ms 定时回调完成时，不死锁、完成排空且 `clockAfter === clockBefore`；② `isComponentIdle()` / `isTuiIdle()` 先假后真时等待到两轮连续安静再返回 `settled: true`；③ 真实异步慢 `whenIdle()` 不因空转提前耗尽 `maxPasses`；④ 永不 resolve 的 `whenIdle()` 或永不空闲的组件在 `timeoutMs` 内返回 `{ settled: false, timedOut: true }` 且 `clockAfter === clockBefore`；⑤ `maxPasses` 耗尽返回 `{ settled: false, timedOut: false }` |
| A4 | D4 `hasRunnerSeedProof` / `waitForRunnerSeedProof`（含超时失败分支）与 CLI 参数校验 | 自动化验证（unit + CLI integration） | ① `node --test --test-name-pattern='^step 21A:' test/pty-attach-timing.test.mjs`；② `node --test --test-name-pattern='^step 21A CLI:' test/pty-attach-timing.test.mjs` | ① `hasRunnerSeedProof` 与 `waitForRunnerSeedProof` 单测实际执行并通过：空临时目录 + `timeoutMs: 50` 抛出 `timed out (real 50ms) waiting for: <label>`，非 `F` / 未启用 `host.json` 持续等待直到翻转为 `enabled: true, proofs: 1, marker: "F"` 后收敛；② 既有不支持 case 测试与新增 CLI 负例（`--seed-before-subscribe 2`、`--case B --seed-before-subscribe 1`）均返回退出码 2 且 stdout 为空，`parse21ACli` 合法输入返回预期布尔值 |
| A5 | D4 真实端到端回归：`delayed-B` 与 `undecided` 的默认路径及强制非空覆盖快照路径 + PR #318 A4 静态守卫 | 自动化验证（integration，Node ≥ 21） | `node --test --test-concurrency=1 test/pty-attach-timing.test.mjs test/attach-evidence-diagnostics.test.mjs` | 既有 7 条 21A 集成测试全部通过；两条新增 `--seed-before-subscribe 1` 集成测试通过且显式证明 `baselineKind === "snapshot"`、`standaloneViewProofFCount === 0`、`delayed.publishedAtCompleteBoundary === true`（delayed-B）及 `targetFrameId === "F0"`、`completeBeforeTransitionLoop === true`（undecided）；`test/attach-evidence-diagnostics.test.mjs`（含 A4 对 `runCli` 与 `delayed-B` 的静态守卫）全绿 |
| A6 | 定向 c8 覆盖率探针 + 全仓门禁 `npm run verify` | 自动化验证（static + perf + integration + coverage + pack） | ① 临时目录定向 c8（Node ≥ 21）：`npx c8 --no-check-coverage --reports-dir <tmp>/rep --temp-directory <tmp>/tmp node --test --test-concurrency=1 test/pty-attach-timing.test.mjs`；② 全仓验证：`npm run verify`（展开为 `tsc --noEmit` + `run-perf-gate` + `run-tests` + `c8 run-tests` + `npm pack --dry-run`） | ① 定向 c8 下 `test/pty-attach-timing.test.mjs` 全绿；② `npm run verify` 退出码 0，零泄露 coordinator，覆盖率达仓内阈值（lines ≥ 85 / funcs ≥ 80 / branches ≥ 70） |

## 交付边界与保证边界

### 非目标（明确不动）
- **不改任何生产代码**：`src/`、`runner/`、`index.ts` 零改动。
- **不纳入 `marker-failure` 早退竞态**：`test-support/attach-frame-failure-child.mjs` 与 `test/attach-frame-witness.integration.test.mjs` 留作紧邻的下一个独立 PR（`#306` D7 前置）。
- **不削弱任何真方向产品契约或 PR #318 诊断守卫**：不放宽 `MODERN_PUBLISH_BUDGET_MS`、`evaluateDelayed`、`evaluateUndecided`、`evaluatePublishCursor`、`evaluatePublishOrdering`、`describeDelayedBFailure` 或 `test/attach-evidence-diagnostics.test.mjs` 的 A4 静态检查。
- **不修改 `test-support/pty-attach-timing-scenario.ts` 的其余 5 个场景体**（`B`、`S`、`S-close-open`、`delayed-S`、`late-timers`），避免扩大改动面（它们自动受益于 `openTimingTrial` 的 `rx` 行重组修补，且在 A5/A6 中全量回归）。

### 保证边界
- 本修复消除 `21A delayed-B` 对非空覆盖快照的误判超时、`21A undecided` 在非空基线与慢负载下的未排空误判与 `F1` 假回退、以及 `openTimingTrial` 跨 chunk JSON 断行丢消息；它不消除进程被外部信号强杀、宿主机极端卡顿超过 12 s 真实超时、或未来生产回归导致的真实首帧缺失（后者仍按原真方向契约如实失败并经 `describeDelayedBFailure` / `tr.error` 暴露）。
- `openTimingTrial` 修补 `Socket.prototype.write` 的进程级作用域保持既有约定不变，所有真实 runner 集成用例继续经 `runCli` 在独立子进程运行。
- `--seed-before-subscribe 1` 仅在 `host.json` 写出 `frameWitness.proofs >= 1 && lastProof.marker === "F"` 后放行订阅，依赖 `runner/pty-runner.mjs` 既有的 `frameWitnessSummary` 契约；它证明非空覆盖快照路径稳定通过，而不替代默认无延迟交错的覆盖（两者在 A5 中均作为独立用例运行）。
