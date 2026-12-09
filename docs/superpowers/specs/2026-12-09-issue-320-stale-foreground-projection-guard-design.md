# Issue #320 — a finished foreground/hosted row stays RUNNING

Drafted: deepseek/deepseek-flash (selected) · deepseek/deepseek-flash (physical) @ 2026-12-08T08:29:27+08:00
Revised: deepseek/deepseek-flash (selected) · deepseek/deepseek-flash (physical) @ 2026-12-08T08:55:00+08:00 — R1-G1, R1-G2, R1-D1..D5

## 1. Problem

A hosted (PTY) pi session finished its turn at `00:24:10Z` but the board kept it in the
**RUNNING** group (`[working · alive]`) for the next 25+ minutes. The child `pi` process was
alive and idle at its prompt; only the row's semantic state was wrong. The regression is
permanent from the board's point of view: `reconcile()` skips the row, and only a new prompt
on that session clears it.

Observed state (`views/view_f10239604e/state.json`):

```json
{ "semanticState": "working", "processState": "alive", "currentRunId": null,
  "lastActivityAt": 1796603050105, "updatedAt": 1796603050122,
  "autoState": { "kind": "in_progress", "semanticState": "idle", "classifiedAt": 1796602652121 } }
```

`agent_end` demonstrably ran (it wrote `auto-state-config.json` at `00:24:11.169Z` and
`evidence.json` at `00:24:11.204Z`), yet the materialized projection's stamp (`updatedAt`
`00:24:10.122Z`) predates it: the last applied command was the mid-turn `message_end`
projection. That projection also restored the older `00:17:32Z` auto-state classification.

## 2. Root cause

### 2.1 The write inversion

1. `src/index.ts:217-220` mirrors every pi event fire-and-forget
   (`service.syncHostedEvent(...)` is not awaited). pi awaits the *handler*, not the service
   call, so events N and N+1 are processed concurrently.
2. Each `sync_foreground` command pays `await ensureCoordinator(...)` before its envelope is
   written (`src/core/coordinator-client.mjs:545`) — a connect + ping + pong round trip with
   no success cache. Two concurrent commands can therefore reach the coordinator in either
   order.
3. `sync_foreground` applies the whole projection with `Object.assign`
   (`src/core/state-commands.mjs:612-619`) and does not compare freshness. The projection's
   `updatedAt` is a strictly increasing local stamp (`foregroundProjectionCache.nextStamp`,
   `src/runtime/service.mjs:1020`), but it is consumed only by
   `foregroundProjectionCache.adopt` when rebuilding a status from disk — never at the write
   site.

When the final `message_end` projection (stamp S1, `working`/`alive`) arrives after
`agent_end`'s terminal projection (stamp S2 > S1, `idle`/`exited`) and after the
`auto_state_classified` patch, it overwrites both. The surviving projection carries the
stale `autoState` from its disk snapshot (`projectViewState` falls back to
`status.autoState`/`previousState.autoState`).

### 2.2 Why nothing repairs it

- `loadRow` promotes a mirrored `processState: "alive"` to `alive` when no runner pid is
  recorded (`src/core/store.mjs:410`); `reconcile()` then skips the row
  (`src/runtime/service.mjs:2732`).
- The auto-state runner spawned by `agent_end` exits early on
  `processState === "alive"` (`runner/state-runner.mjs:30`).

### 2.3 Why the #113 / #225 fixes don't cover it

- #113 fixed the *read* side (a stale disk rebuild losing the preview) with a process-local
  cache; its design note explicitly deferred the coordinator-level overwrite guard and
  per-view write serialization.
- #225 added the monotonic `updatedAt` stamp, but its spec lists as a **non-goal** "No
  serialization of `sync_foreground` writes (issue option 2) and no coordinator changes",
  and its A4 test covers only a coordinator-disabled *disk rebuild*, not arrival order at
  the coordinator.

### 2.4 Evidence

- Production timeline: `research/repro-and-evidence.md` §1.
- Deterministic reproduction against the real `createService().syncForegroundEvent`
  (only arrival order injected): `research/repro-320.mjs` / `research/repro-320.out` —
  reproduces the stuck `working`/`alive` state and shows `reconcile() fixed: 0`.
- Prior art / duplicate check: `research/prior-art.md`.

## 3. Design

### 3.1 Chosen fix: coordinator-side stale-projection guard

The writer already establishes a total order; the coordinator must honor it. Add a
dedicated per-view **foreground stamp** so the order survives non-foreground writers:

1. `writeForegroundState` reads the current state *before* allocating the stamp and passes a
   floor: `nextStamp(viewId, previous.foregroundStamp ?? previous.updatedAt ?? 0)`.
   `nextStamp` returns `max(Date.now(), floor + 1, lastStamp + 1)`.
2. `sync_foreground` records the applied stamp on the view state:
   `state.foregroundStamp = projection.updatedAt` (only when numeric).
3. Before applying, the coordinator rejects the command when the incoming stamp is strictly
   older than the recorded one: `stale_projection`. Equal, newer, or missing stamps apply
   (legacy behavior).

Why a dedicated field instead of comparing `updatedAt`: `auto_state_classified` (and other
writers) stamp `updatedAt` with a bare wall clock, which can run ahead of the foreground
chain (#225 §7 documented this). Comparing against `updatedAt` would then reject legitimate
foreground events. `foregroundStamp` is written only by `sync_foreground` and preserved by
every other writer.

### 3.2 Contract and invariants

| # | Invariant |
|---|---|
| I1 | Within one pi process, foreground stamps for a view are strictly increasing (existing `nextStamp`) |
| I2 | A `sync_foreground` whose stamp is strictly older than `state.foregroundStamp` must not change `state.json` |
| I3 | Only `sync_foreground` writes `foregroundStamp`; `auto_state_classified`, `patch_fields`, `mark_*`, `reconcile_finalize`, `run_finalized` preserve it |
| I4 | A state without `foregroundStamp` (legacy row) or a projection without a numeric stamp keeps pre-fix apply semantics |
| I5 | A rejection is a decided verdict: journaled, `materializedRevision` unchanged, no mutate |
| I6 | The guard is a pure predicate over `(incomingStamp, lastForegroundStamp)` — no I/O in the decision layer |

Reject reason: `stale_projection`, added to `DECIDED_REJECT_REASONS` (no replay/retry
semantics). Note the actual diagnostic path: `writeForegroundState` goes through
`sendLifecycleCommand`, which logs every non-applied result as a **warn**
`state_command_not_applied` (`src/runtime/service.mjs:622-628`); the decided/info routing
(`commandRejectDiagnostic`) applies to the *other* call sites, which will now classify
`stale_projection` as decided. A warn per corrected inversion is acceptable and useful
(the condition is one-shot, not persistent, so it cannot grow without bound).

### 3.3 Alternatives considered

| Option | Verdict | Reason |
|---|---|---|
| Serialize the foreground mirror (per-view queue, or await in `syncForeground`) | Rejected for this fix | #225 §3.3: one stalled coordinator round trip (ensure window up to 10 s) would block every later event; it also only orders writes from this process. Remains a follow-up if another ordering hole appears |
| Compare `projection.updatedAt` against `currentState.updatedAt` (no new field) | Rejected | Wall-clock writers (`auto_state_classified`) can push `updatedAt` ahead of the foreground chain and cause false rejections (#225 §7) |
| Reconcile heuristics ("alive but quiet" → idle) | Rejected | A long silent turn is indistinguishable from a stuck one by elapsed time; `autoState` can legitimately be stale from the previous turn. Would risk demoting a live turn |
| Persist a full per-view event sequence and order by it | Rejected | Equivalent to the stamp for the single writer, with more machinery |

### 3.4 Deployment reality

The extension (client) and the coordinator (daemon) are separate processes: a running
coordinator keeps the old decision logic until replaced. The `sync_foreground` **decision
contract changes**, so bump `COORDINATOR_PROTOCOL_VERSION` 3 → 4; the existing
`ensureCoordinator` replacement path SIGTERMs the stale coordinator on the first command
(same mechanism as #145's version 3). No new command kind is introduced. The bump is pinned
by acceptance A9.

## 4. Data flow

Normal turn (unchanged):

```
message_end  -> stamp S1 -> apply (working/alive, preview)         -> foregroundStamp=S1
agent_end    -> stamp S2 -> apply (idle/exited)                    -> foregroundStamp=S2
queueAutoState -> auto_state_classified -> apply (idle + autoState) [foregroundStamp kept S2]
```

Inverted arrival (the defect):

```
message_end  -> S1 (delayed in flight)
agent_end    -> S2 -> apply idle/exited                            -> foregroundStamp=S2
auto_state   -> apply classification
message_end  -> S1 < S2 -> REJECT stale_projection                 -> row stays idle + classified
```

## 5. Testability split

| Concern | Shape | Boundary |
|---|---|---|
| `isStaleForegroundProjection(incomingStamp, lastForegroundStamp)` | new pure exported predicate in `src/core/state-commands.mjs` | numeric boundary only; no command/state objects, no I/O → unit |
| `sync_foreground` decision | pure `decideStateTransition` case (already exported) | operates on plain state/command objects → unit |
| `nextStamp(viewId, floor)` | pure-ish module counter (existing module) | clock injected by `Date.now` stubbing in tests; floor is an argument → unit |
| `writeForegroundState` | thin I/O shell | read previous state → allocate stamp (with floor) → send; the floor wiring is asserted at service level (A6 second leg), because a silent regression there freezes a view permanently only after a restart + clock rollback |
| Coordinator end-to-end | `decideStateTransition` + journal + materialize | tracked coordinator in-process → integration |

## 6. Acceptance matrix

| ID | Feature point | Verification | Concrete check | Pass criteria |
|---|---|---|---|---|
| A1 | Stale detection boundary | automated (unit) | `node --test test/state-commands.test.mjs` — `sync_foreground` with incoming `<` / `==` / `>` / missing `foregroundStamp` / non-numeric stamp | only strictly older rejects with `stale_projection`; apply records `foregroundStamp` and forces `currentRunId: null` |
| A2 | Inversion at the service layer | automated (integration) | `test/service.test.mjs`: tracked real coordinator + `sendStateCommand` wrapper that delays the `message_end` dispatch past `agent_end` (arrival inversion only) | final state `idle`/`exited` with the current preview; the delayed command rejected `stale_projection`; the 08:24-style classification survives |
| A3 | Coordinator rejects a late older projection | automated (integration) | `test/state-coordinator.integration.test.mjs` (existing `sendStateCommand` harness at `:881-939`): send projection S2 (`idle`), then S1 < S2 (`working`) | second result `rejected/stale_projection`; state unchanged; journal records the rejection; revision does not regress |
| A4 | Normal turn unaffected | automated (integration) | `test/service.test.mjs` (tracked-coordinator base): `agent_start` → `message_end` → `agent_end` | ends `idle`/`exited` with preview and classification; zero `stale_projection` rejections |
| A5 | Non-foreground writers preserve the stamp | automated (unit) | `node --test test/state-commands.test.mjs` — `decideStateTransition` for `auto_state_classified`, `patch_fields`, `mark_completed`, `run_finalized` on a state carrying `foregroundStamp` | the resulting patch never adds/changes/removes `foregroundStamp` |
| A6 | Stamp floor survives restart / clock skew | automated (unit + integration) | unit: `node --test test/foreground-projection-cache.test.mjs` — `nextStamp(id, floor) > floor` with `Date.now()` below it; integration: `test/service.test.mjs` seeds `foregroundStamp: F`, pins `Date.now()` below `F`, drives one `syncForegroundEvent`, captures the sent projection | `updatedAt > F` on every projection the wrapper sees; existing strict-increase test still passes |
| A7 | Static gate | automated (static) | `npm run typecheck` | exit 0 |
| A8 | Regression suite | automated (integration/unit) | `npm run verify` | typecheck + perf + tests + coverage + pack dry-run pass |
| A9 | Protocol bump activates the guard on live boards | automated (unit) | `node --test test/coordinator-client.test.mjs` — assert `COORDINATOR_PROTOCOL_VERSION === 4`; drive `ensureCoordinator` against the existing socket double that pongs `protocolVersion: 3` (`:40-60`), and keep the `mkReplacementDeps` orchestration tests (`:892-960`) green | the v3-pong coordinator is replaced/refused (never accepted); the constant assertion fails if the bump is dropped |
| U1 | Live board smoke | user test | **Prerequisites**: update the production clone `~/.pi/agent/git/github.com/zhuxixi/pi-agent-board` to the merged commit, restart Pi / reopen the board, and confirm the old coordinator daemon was replaced (new pid, or `pong.protocolVersion=4` — the bump makes this observable). Then, in one hosted session, run 5 turns: rounds 1–4 send a follow-up within ~1 s of the final message; the last round waits 10 s after its final message | after every final message the row settles to "Needs instructions"/"Needs answer" and never stays RUNNING; after the last round the RUNNING group contains no row idle for more than ~1 min. If the environment cannot be upgraded at completion time, report `pending` |

Automated levels are the lowest sufficient: the predicate and decision wiring are `unit`;
the arrival order and journal behavior require `integration`; type changes are `static`;
U1 is the only user-observable smoke because the race needs a live pi/board pair.

## 7. Non-goals

- No serialization queue for `sync_foreground` (#225 option 2 remains a follow-up).
- No reconcile self-heal / time-based demotion of "alive but quiet" rows.
- No repair of already-stuck rows; one new prompt on that session clears them (documented in
  the issue).
- No cross-process ordering (two pi processes mirroring one view stays unsupported).
- No change to `reduceEvent`, `deriveSummary`, auto-state classification, or evidence writes.

## 8. Risks and boundaries

- **Legacy state**: a row without `foregroundStamp` keeps pre-fix behavior for one window;
  the first applied projection installs the field.
- **Equal stamps** apply (deliberate). Same-process ties are impossible (`nextStamp` is
  strictly increasing); cross-writer ties fall back to today's behavior.
- **Old coordinator alive**: without the version bump the fix would be silently inactive for
  a long-lived daemon; the bump forces replacement via the tested #108/#239 path.
- **Journal replay** of pre-fix *applied* records re-materializes stored patches (replay
  does not re-decide), so an old stale projection can only be re-applied if the journal
  still contains it and the file's revision is behind. New commands are guarded.
- **Tests asserting exact state shapes** must account for the new field; the plan audits
  `deepEqual` assertions on `state.json`.

## 9. Files expected to change

- `src/core/state-commands.mjs` — predicate + `sync_foreground` guard + `DECIDED_REJECT_REASONS`
- `src/core/types.mjs` — `ViewState.foregroundStamp`
- `src/runtime/service.mjs` — `writeForegroundState` stamp floor (read previous first)
- `src/core/foreground-projection-cache.mjs` — `nextStamp(viewId, floor)`
- `src/core/coordinator-protocol.mjs` — version 4 + doc
- `test/state-commands.test.mjs`, `test/foreground-projection-cache.test.mjs`,
  `test/service.test.mjs`, `test/state-coordinator.integration.test.mjs`,
  `test/coordinator-client.test.mjs`

## 10. Implementation notes

- Keep the guard inside `decideStateTransition`'s `sync_foreground` case (after the generic
  manual-fence/stale-run guards) so journaling, replay, and revisions behave exactly like
  every other decided rejection.
- Do not mutate `currentState` on rejection; return `reject("stale_projection")`.
- Apply path keeps the existing wholesale projection semantics; only `foregroundStamp`
  assignment is added.
- `writeForegroundState`'s read order change is behavior-neutral for valid orderings; it
  only guarantees the allocated stamp is above anything already durable.
