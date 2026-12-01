Drafted: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T00:33:41+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T02:13:36+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T02:30:07+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T03:40:00+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T05:13:19+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T06:01:45+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T06:23:56+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T06:34:57+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-02T06:46:57+08:00

# Spec — issue #312: a commit must never publish a frame consumed at the wrong geometry

`bug(attach): a commit can paint the child's status block twice — duplicated "Working…" bar and Running row (0.14.0)`

## 1. Root cause (confirmed, with one correction to the issue thread)

A committed view is built from the local xterm buffer's viewport rows (`commitCommittedView`, `src/ui/pty-attach.ts:1388-1394`). That buffer is only a faithful copy of the child's screen while **the parser geometry equals the geometry the child rendered the consumed bytes for**. Today two things break that invariant:

1. **Hydration.** `snapshot_begin` carries the runner's current geometry A; the frame is synthesized for A (`synthesizeFullRedrawFrame`, `src/core/terminal-snapshot.mjs:327-361`, autowrap forced on). `replaceParser()` builds the xterm at the component target B (`src/ui/pty-attach.ts:1032`). A wider-than-B frame wraps every full-width row; a taller-than-B frame scrolls. The snapshot commit then publishes the misaligned viewport. The taller case is a production topology, not a hypothesis: `test/pty-attach-frame-overflow.test.mjs` pins a 65-row runner frame hydrated into a 38-row body.
2. **Live frames across a local resize.** `resizeIfNeeded(width)` moves the parser to B′ and sends B′ to the child (`src/ui/pty-attach.ts:2475-2497`). Any child frame still rendered at the previous geometry B (wider) that lands after the `term.resize()` wraps again; the following sync-close commit publishes it.

**Correction to the thread:** pi's TUI repaints *every* row after a resize (alt-screen `doRender`: `fullRedraw = … || previousScreenWidth!==width || previousScreenHeight!==height` → `\x1b[2J` + `CUP/EL` per row; main-screen `TuiMainScreen.doRender`: `widthChanged || heightChanged → fullRender(true)`; verified in pi 1.7.0 `@earendil-works/pi-tui` and bundle chunk `chunk-V7D5E4XS.js`). So a misaligned buffer *does* self-heal once a full repaint is consumed by a same-geometry parser. The duplicate persists only when the last full repaint is consumed by a mismatched parser and later frames are differential (they never touch the wrapped rows). The issue thread reports that its replay-based harness (assets not in this checkout; described in the issue comment as `fake-pty-replay-log-pi.mjs`) does not answer resizes, which would make that harness persist harder than a live child — that is external evidence from the thread, not something this repo can run today.

**Why it is intermittent:** it needs an in-flight frame wider than the parser, full-width rows on screen, and an ordering that leaves the last repaint misaligned. Same-geometry attaches are always clean. First attaches of host-created children always mismatch at least in rows (host spawns at `process.env.COLUMNS/LINES`, `src/runtime/service.mjs:476-477`; target is `tui.terminal.rows − 2`, `pty-attach.ts:2464-2473`), so the early size-sync at `snapshot_begin` fires structurally — the fix must make that path safe, not avoid it.

**Two existing signals the commit path ignores:**
- `historyFloorAfterHydrate(baseY, scrollbackLines)` (`src/core/pty-scroll.mjs:400`): `baseY > scrollbackLines` ⇔ hydration manufactured rows. Computed before the snapshot commit (`pty-attach.ts:3131`), consumed only by the #205 wheel policy.
- `resizeIntentEvidenceFromRecords` (`src/core/pty-attach-render.mjs:161`): `resizeIntentSatisfied === true` ⇔ the child painted a full `F` frame at the intent's `cols/rows/geometryRevision/intentId`. Consumed only by `decideAttachPresentation`.

**One timing fact the design must respect:** `@xterm/headless` parses asynchronously — a frame's bytes are not in the buffer until the write callback fires (`pty-attach.ts:3108`, counter `parserWritesInFlight`). An `F` record arriving on the socket proves the child *painted* the frame, not that the local parser has *consumed* it. The repository already honours this in `evaluateAttachReady` (`pty-attach.ts:1650`: no buffer read while `parserWritesInFlight > 0`).

## 2. Design

### 2.1 Invariant and decision table

**Invariant:** `commitCommittedView` may publish only when (a) the local parser buffer was populated entirely at one geometry that equals the geometry the child rendered those bytes for, **and** (b) no write is still in flight (`parserWritesInFlight === 0`) and hydration is not in progress.

| situation | parser geometry during consumption | commit allowed? | what the user sees |
| --- | --- | --- | --- |
| same-geometry attach (begin A == target B) | B throughout | yes (unchanged) | today's behaviour |
| mismatch attach, before target `F` | A for the snapshot frame, then resized to B | **no** | last committed/recovery view, else blank — never a wrapped frame |
| mismatch attach, target `F` arrived **and** the write queue drained | B | yes (commit-on-open) | clean repaint |
| local `resizeIfNeeded` to B′, before `F@B′` | B′ | **no** | blank — `noteGeometryIntent` already clears the old view today; the window ends with a clean commit instead of a possibly dirty one |
| snapshot frame overflowed *at its own geometry* (first time) | target B (begin absent → fallback) or A (upstream anomaly) | **no** + one `requestResync` (C3) | blank, then a fresh snapshot |
| overflow again after the resync cap, budget not expired | same | **no** (C3 skip; C4 gate may be open) | blank until budget expiry |
| overflow after the cap **or** no `F` will ever come, budget expired | B | yes (degraded) | today's degraded behaviour, never a hang |

### 2.2 Changes

**C1 — Hydrate at the frame's own geometry** (`src/ui/pty-attach.ts`)
- Store `collectingBeginSize = { cols, rows }` from `snapshot_begin` when both are numbers (already parsed as `beginSize` at `pty-attach.ts:2852`); clear it when the snapshot is consumed (`snapshotReady`) and on detach so a stale value cannot leak into a later resnapshot.
- `replaceParser(geometry?: { cols: number; rows: number })`: `new Terminal({ cols: geometry?.cols ?? this.cols, rows: geometry?.rows ?? this.rows, … })`.
- At `snapshotReady` with a string frame, pass `collectingBeginSize`; fall back to the target geometry when absent (older runners — current runners always send `cols/rows`, `src/core/terminal-attach-protocol.mjs:224-227`).

**C2 — Post-hydration resize under a closed gate, with the #205 floor re-derived** (`src/ui/pty-attach.ts`, authoritative `pushOutput` callback at `pty-attach.ts:3129-3140`)
- Order inside the callback, after the frame parsed: C3 overflow check → if `term.cols !== this.cols || term.rows !== this.rows`, `term.resize(this.cols, this.rows)` → **re-derive** `historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, scrollbackLines)` → C4 gate check → commit.
- The floor is *re-derived*, not re-based with the live-path rule (`if (this.historyFloor > 0) this.historyFloor = baseY`, `pty-attach.ts:2498`). Reason: with a taller frame (65 rows, runner scrollback 0), hydration at A leaves `baseY = 0, floor = 0`; the resize to 38 pushes 27 viewport rows into scrollback as manufactured rows; `historyFloorAfterHydrate(27, 0)` yields 27, which is exactly the topology `test/pty-attach-frame-overflow.test.mjs` pins (`attachBaseY === 27`, `historyFloor === 27`, first wheel notch forwarded). The live-path rule would keep the floor at 0 and let the wheel traverse the manufactured rows — a #205 regression.

**C3 — Fail closed on a wrapped hydrate, bounded** (`src/core/pty-scroll.mjs` + component)
- New pure `hydrateOverflowed(baseYAfter, scrollbackLines) → boolean`; `historyFloorAfterHydrate` is re-expressed through it (behaviour-preserving).
- With C1 in place a frame cannot overflow at its own geometry unless the begin size was absent (fallback to target) or something is wrong upstream. If it does: skip the commit, `attachClient.requestResync("hydrate-overflow")`, diagnostic `hydrate_overflow` with `{ baseY, scrollbackLines, cols, rows }` — **at most once per connection** (`hydrateOverflowResyncs`, reset on reconnect). From the second overflow on, the attach stops resyncing and the commit **stays skipped by C3 itself** until the budget override opens it (`hydrate_overflow_capped` diagnostic). This block is independent of the C4 gate: in the begin-without-sizes topology no early size-sync fires, so `resizeIntentRequired` stays `false` and the C4 predicate is already open — C3's own skip is what holds the commit. Publication then follows the degraded row (budget expiry), never an unbounded resync loop.
- The skip honours `gateOverride`: once the budget has expired, an overflowing hydrate commits anyway (degraded), which is today's behaviour rather than a permanent blank.
- Known blind spot: `scrollbackLines ≥ 2000` (parser scrollback cap) clamps `baseY` and hides the overflow. Acceptable: it only misses detection, never false-alarms. Documented, not fixed here.

**C4 — Geometry gate on commits** (`src/core/pty-attach-render.mjs` + component)
- New pure `shouldCommitCommittedView({ gateApplies, resizeIntentRequired, resizeIntentSatisfied, gateOverride }) → boolean`: `!gateApplies || gateOverride || !resizeIntentRequired || resizeIntentSatisfied`. The component passes `gateApplies: this.frameWitnessAvailable` (see Degradation).
- `commitCommittedView` consults it right after the existing `modernCommittedMode()` / hydrating guards. Both sources (`snapshot`, `sync-close`) are gated.
- **Commit-on-open, only on a drained parser:** the intent is considered "open" when `resizeIntentSatisfied` flips to `true` (snapshot records path `pty-attach.ts:2903`, live single-record path `pty-attach.ts:2982`). A flip does **not** commit by itself: at the live flip the `F` frame's bytes are usually still in xterm's write queue (buffer = reflowed content), and at the snapshot flip the parser was just recreated empty (`localHydrationState` becomes `"hydrating"` only at `pty-attach.ts:2918`, so the hydrating guard does not cover it). Instead the flip records `commitOnOpenPending = true` when `committedView === null`; the commit is performed only at a drained boundary (`!parserSyncOpen && parserWritesInFlight === 0 && !hydrating`, then the flag clears). Servicing: the **live-path flip** commits immediately when the parser is already drained (`serviceCommitOnOpenNow` — an `F` whose frame was already consumed has no later write callback; wire order guarantees the `F` follows its frame's bytes, so an empty queue means consumed); the **snapshot-path flip** defers to hydration's write callback; an in-flight flip is serviced at the **end of the next write callback**. While the flag is pending the sync-close observer does not publish (`commitCommittedView` returns early for `sync-close`) — a frame rendered at the previous geometry may still be ahead of the `F` frame in xterm's write queue. The buffer is clean at the commit point by construction: the parser has been at target geometry since before the child received the resize, and the drained queue means the `F` frame (and anything after it) has been consumed at that geometry.
- **Degradation:** `gateOverride` is `this.commitGateDeadlineElapsed || (this.budgetElapsed && this.budgetElapsedRevision === this.geometryRevision)`. `budgetElapsed` is the attach-budget fact (#284/#289; set once per attach view by `handleAttachRecoveryBudgetTimeout`, never reset — `pty-attach.ts:599/1283`); `budgetElapsedRevision` records the geometry revision current at expiry, so the budget's contribution to the commit gate applies only to the intent it expired under. (Implementation ruling during Task 5: the earlier formula `budgetElapsed || commitGateDeadlineElapsed` contradicted the next sentence, because a never-reset `budgetElapsed` would let every later resize bypass the gate.) `commitGateDeadlineElapsed` is a **per-intent** deadline: `noteGeometryIntent` arms a one-shot `commitGateDeadlineTimer = clock.schedule(…, ATTACH_RECOVERY_BUDGET_MS)` when it closes the gate and clears the flag; the timer sets the flag and actively requests the degraded commit via `requestDegradedCommit` (sets `commitOnOpenPending`, commits at the next drained boundary — immediately when already drained — and schedules a render); the attach-budget expiry does the same, but only when the gate is actually holding a commit back (pending unsatisfied intent or held overflow), so an un-gated session's budget expiry never re-commits. `requestDegradedCommit` is fenced to the parser's connection (`parserConnectionToken`, set in `replaceParser`) — a pre-reconnect parser is never published under the new identity — and coalesces simultaneous expiries (no republish when a valid view already exists); the connect handler clears a pending commit-on-open and the old connection's intent deadline. A reconnect keeps a pending intent but re-arms its deadline once the new baseline's parser is installed. The flag and timer are cleared when the gate opens and on detach. This bounds the wait for a post-attach local resize that never receives an `F`, and a view whose attach budget expired once does not bypass the gate for every later resize. Legacy mode never enters the gate (commits already return early when `!modernCommittedMode()`). The gate also does **not** apply to a #284 latched session after capability loss (`frameWitnessAvailable === false`, `witnessLatched === true`): with no reporter there will never be an `F`, so the gate would freeze the view; in that state commits behave as today. Encoded as `gateApplies: this.frameWitnessAvailable` in the predicate call.

### 2.3 Non-goals
- Host spawn geometry (`COLUMNS/LINES`) stays as is — follow-up issue; C1–C4 make the mismatch harmless.
- Pinning the exact cause of the render-width oscillation (157→156→157; scrollbar column reservation is the hypothesis). Not needed: C4 is geometry-agnostic.
- Committing the issue thread's three repro assets into `test-support/` (they live on the reporter's machine). The integration scenarios below build their own fixtures.
- Kitty image reflow behaviour across the post-hydration resize: the floor is re-derived per C2; no new image handling.
- External-editor ownership (#278): while `externalOutputActive`, the live buffer is projected, not the committed view; the gate only affects commits. When the editor exits, commit-on-open (drained) or budget override fills the view.

### 2.4 Testability split (binding for the plan)
- Pure: `hydrateOverflowed` (`src/core/pty-scroll.mjs`), `shouldCommitCommittedView` and `parserGeometryForHydrate(begin, target)` (`src/core/pty-attach-render.mjs`; the latter returns `{ hydrate, resizeTo: begin ≠ target ? target : null }`, validating finite positive integers, falling back to target when `begin` is absent/invalid). All three are new — no same-name symbols exist in the repo today.
- Side-effect shell (`src/ui/pty-attach.ts`): begin-size bookkeeping, `replaceParser(geometry)`, the callback sequence, the resync cap, the commit-on-open flag, budget override. Exercised only through the real `PtyAttachComponent` with a fake TUI and a scripted attach client, in the style of `test-support/attach-recovery-scenario.ts` (virtual clock with `advance(ms)`, direct `committedView` reads) and `test-support/pty-attach-frame-overflow-scenario.ts`.
- Test boundaries: pure functions are tested without xterm; the component is tested only through its public surface (`render(width)`, attach-client events, `requestResync` calls, `committedView` via the existing test hooks).

## 3. Acceptance matrix

| ID | 功能点 | 验收方式 | 具体验证 | 通过标准 |
|----|--------|----------|----------|----------|
| A1 | 水合几何取自 `snapshot_begin`；几何不同则水合后 resize 到目标 | 自动化验证（unit） | `node --test test/pty-attach-render.test.mjs`（新增 `parserGeometryForHydrate` 用例） | A==B 返回 `resizeTo:null`；A≠B 返回 `hydrate:A, resizeTo:B`；缺省/非法 begin 回退 target |
| A2 | 几何 gate 谓词真值表 | 自动化验证（unit） | `node --test test/pty-attach-render.test.mjs`（新增 `shouldCommitCommittedView` 用例） | gateApplies&&required&&!satisfied&&!override → false；!gateApplies → true；!required → true；satisfied → true；override → true |
| A3 | 溢出判定与现有 floor 等价 | 自动化验证（unit） | `node --test test/pty-scroll.test.mjs`（新增 `hydrateOverflowed` + 等价用例） | `baseY > scrollbackLines` 为 true；`historyFloorAfterHydrate` 对全部既有用例结果不变 |
| A4 | 错配 attach：gate 期间无脏 commit，目标 F 后 commit 干净 | 自动化验证（integration） | `node --test test/pty-attach-geometry-gate.test.mjs`（新场景，真实组件 + fake TUI + 脚本化 attach client，子进程帧 157 宽、目标 156） | `F@target` 前每次 sync-close 后 `committedView` 为 null 或不含重复行；`F@target` 且写队列排空后 `committedView` 行数 == body 高度且无 `Working` 重复 |
| A5 | commit-on-open 时序：帧字节与 F record 同一 flush 到达 | 自动化验证（integration） | 同 A4 文件（新用例：output 字节与 F record 背靠背投递，record 先于 xterm 写回调被处理） | record 到达瞬间不 commit；写回调排空后才 commit，且 commit 的 grid 与该帧一致（无 reflow 残留、非空） |
| A6 | 自身几何溢出 → 不 commit、`requestResync("hydrate-overflow")` 恰一次 | 自动化验证（integration） | 同 A4 文件（新用例：begin 尺寸等于目标（156x38）但帧比声明的更宽（157）—— 上游异常子情形；无尺寸 begin 经当前 client 不可达（terminal-attach-client.mjs:524），记为未覆盖的后续项） | `requestResync` 收到该 reason 恰 1 次；`committedView` 保持 null；diagnostics 含 `hydrate_overflow` |
| A7 | 溢出重试上限：第二次溢出不再 resync，预算到期后降级 commit | 自动化验证（integration） | 同 A4 文件（新用例：连续两次溢出快照 + fake clock 推过预算） | 第二次无 `requestResync`；diagnostics 含 `hydrate_overflow_capped`；预算到期后的下一次写回调产生 commit |
| A8 | 无 F 子进程 + 截止到期 → gate 打开 | 自动化验证（integration） | 同 A4 文件（新用例：intent required、无 proof、推进 fake clock 过 250ms） | 截止到期前 sync-close 不产生 commit；到期后无需后续输出即产生 commit |
| A9 | 行错配拓扑保持：#205 的滚轮 floor 钉值不变 | 自动化验证（integration） | `node --test test/pty-attach-frame-overflow.test.mjs`（既有测试，不修改断言） | `attachBaseY === 27`、`historyFloor === 27`、`firstForwardAt === 1`、`resizeCase`/`missingFieldCase` 全部原样通过 |
| A10 | 同几何 attach 行为不变 + 全量回归 | 自动化验证（integration） | `npm test`（canonical 入口，含泄漏 coordinator 门禁；覆盖所有 `pty-attach-*.test.mjs` 与 recovery/frame-overflow 场景） | 全部通过；同几何场景下不多发 resize、不多发 resync（在 A4 文件加一条同几何用例断言 `term.resize`/`requestResync` 调用数为 0） |
| A11 | attach 稳定后的本地 resize：`resizeIfNeeded` 到 B′ 后、`F@B′` 前不 commit，`F@B′` 且排空后 commit（决策表行 4） | 自动化验证（integration） | 同 A4 文件（新用例：attach 已 ready 且 buffer 有内容 → `render(width)` 改宽触发 `resizeIfNeeded` → 投递 sync-close 帧 → 再投递 `F@B′` record + 字节） | 改宽后、`F@B′` 排空前 `committedView` 为 null（不发布 reflow 后内容）；排空后 commit 与 `B′` 几何一致、无重复行 |
| A12 | 全量门禁 | 自动化验证（build） | `npm run verify` | typecheck、perf gate、tests、coverage 阈值（lines 85 / funcs 80 / branches 70）、pack:dry 全部通过 |
| U1 | 真实 pi 子进程、流式 tool block、首次 attach | 用户实测 | **前置（实现 PR 就绪后、合并前执行）：** `git fetch && git checkout <impl-branch>`；`npm install && pi install "$(pwd)"`（或刷新 `~/.pi/agent/extensions/agent-board` symlink）；重启 pi；`/agent-board` 面板标题/版本确认加载的是本地 checkout 而非 npm 0.14.0。**步骤：** 1) 全屏 `pi` → `/agent-board`；2) 新建 session 并让它跑一个多工具 turn；3) 回 board，Enter attach；4) 观察底部 5–8 行直到 turn 结束 | 全程只有一条 `Working…`、一条 `Running (…)`；无 `7 ?2026l` / `%` 裸字符；树形前缀列完整；不需要 detach/reattach |
| U2 | 真实 pi 子进程、attach 过渡期宽度振荡 | 用户实测 | **前置同 U1。步骤：** 1) 同 U1 步骤 1–2；2) 在 board 里 attach 的瞬间缩放外层终端 1 列再复原；3) 观察底部 | 终端尺寸稳定后的第一帧起无重复状态块；若有空白窗口，不超过子进程一帧 |

## 4. 实现备注

- The post-hydration `term.resize()` must happen **before** any commit and **after** the overflow check, inside the same write callback, so no render can observe the A-sized viewport as a committed view.
- `commitOnOpenPending` is cleared on `replaceParser()`, on `noteGeometryIntent()` (a new intent closes the gate again) and on detach.
- `commitGateBlockedEmitted` (one `commit_gate_blocked` diagnostic per gate window; reset in `noteGeometryIntent` and `noteCommitGateOpened`) replaces an earlier modulo rate-limit idea.
- `evaluateAttachReady` reports `resize-intent` before `committed-view-missing` when an intent is pending (`frameWitnessAvailable && resizeIntentRequired && !resizeIntentSatisfied`): under the gate the view is empty by design, so the intent is the accurate reason; publish behaviour is unchanged (the policy waits `resize-intent` either way). `noteCommitGateOpened` ignores flips when no intent is pending (the evidence predicate reports `satisfied: true` for every F otherwise).
- C1's begin-without-sizes fallback is defensive only: the current attach client emits `snapshotBegin` only for begins with numeric `cols/rows` (`src/core/terminal-attach-client.mjs:524`), so a sizeless begin never reaches the component. Follow-up issue, out of scope here.
- `commitGateDeadlineTimer` is armed by `armCommitGateDeadline()` when `noteGeometryIntent` actually closes the gate (`resizeIntentRequired` was false or a new revision) and again at `snapshotReady` after a successful parser replacement while an intent is still pending and witnessed (a reconnect keeps the intent but drops its deadline); it is cleared when `resizeIntentSatisfied` flips to true, on connect, in `detach()`, and in `dispose()`.
- `hydrateOverflowResyncs` is per connection token; reset in `replaceParser()` is wrong (it runs on every resnapshot) — reset on reconnect/`connectionToken` change only.
- Diagnostics: `hydrate_overflow`, `hydrate_overflow_capped`, `commit_gate_{open|blocked}` (reason-carrying) to `diagnostics.jsonl` for field triage.
- Keep the zero-resize contract: when `begin == target`, no early size-sync, no post-hydration resize, no gate — identical to today (asserted by A10).
