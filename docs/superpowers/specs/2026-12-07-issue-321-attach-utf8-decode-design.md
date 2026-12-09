# #321 — Decode the attach socket with a stateful UTF-8 decoder

Drafted: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-07T22:48:00+08:00
Revised: zai-coding-cn/glm-5.4 (selected) · zai-coding-cn/glm-5.4 (physical) @ 2026-12-07T23:08:00+08:00 (R1-D1..D4 accepted)

## 1. Problem and evidence

Reattaching to a live fullscreen Pi session can show `Terminal snapshot recovery failed`
while the host and its child are alive, and the same session attaches fine minutes later.
The diagnostics are always the same shape: `hydrate_overflow` with `baseY:1, scrollbackLines:0`
at the advertised geometry, one capped resync, then the budget/cap expiry.

The trigger is in the Dashboard client, not in the runner. `src/ui/pty-attach.ts:1278-1281`
(at `main` 928b114) decodes each `data` event of the control socket on its own:

```ts
socket.on("data", (chunk) => {
	if (this.socket !== socket) return;
	this.onSocketData(chunk.toString("utf8"));
});
```

`Buffer.toString("utf8")` is stateless. A chunk that ends inside a multibyte sequence is
terminated with U+FFFD, and the orphan continuation bytes at the start of the next chunk each
become another U+FFFD. The runner sends `snapshot_frame.data` as a plain JSON string (no base64,
no `\uXXXX` escaping in `terminal-snapshot.mjs`), so every CJK character and the `…` in `Working…`
travels as raw UTF-8. A full-redraw frame is tens of KB and arrives in several reads; a read
boundary inside a character is therefore a routine event, not an edge case. For `…` (U+2026, three
bytes `E2 80 A6`, one cell wide) the cell count always grows: a cut after the second byte yields
2× U+FFFD (+1 cell — the author's `��`), a cut after the first byte yields 3× U+FFFD (+2 cells — the
Linux repro). Either way a full 36-row/175-col frame wraps its bottom row, which is exactly
`baseY:1, scrollbackLines:0` → `hydrate_overflow`. The JSON line still parses, so nothing downstream
can tell the frame is corrupt.

Evidence: the author's reproduction against the real component (issue comment 2026-12-07T07:21Z,
macOS), an independent minimal reproduction on Linux/Node 22.23.4 (`research/01-utf8-chunk-decode.md`:
one JSON line split after the first byte of `…` → 3× U+FFFD with per-chunk decode, 0× with
`setEncoding("utf8")`), and the fact that six later snapshots from the same runner hydrated at
`175×36` with `baseY:0` — a different read boundary each time.

## 2. Root-cause record (systematic debugging)

- Phase 1: reproduced (minimal script, deterministic split); recent changes reviewed — the
  decode predates #316/#317; #317 only changed what happens *after* an overflow (reject the parser,
  one resync, fail closed) and thereby turned a silent duplicated row into a visible failure.
- Phase 2: working reference in the repository — `test-support/pty-attach-20b-scenario.ts:1656`
  already uses `socket.setEncoding("utf8")` on a test socket; Node's `StringDecoder` carries a
  partial character across reads. The production attach socket is the one place that still decodes
  per chunk.
- Phase 3: hypothesis "per-chunk decode inflates the cell count and trips the overflow detector"
  tested minimally — fix the decode only, nothing else.
- Phase 4 plan: failing integration test first (A4), one-line fix, full verification.

## 3. Design

### 3.1 Decoding (D1)

In `PtyAttachComponent.connect()`, immediately after `createConnection(this.opts.socketPath)`,
call `socket.setEncoding("utf8")`. The `data` listener then receives a `string` and passes it to
`onSocketData(text)` unchanged. Each socket owns its decoder (Node keeps it per stream), so a partial
character at the end of one read is held back and prepended to the next; a genuinely truncated tail
at EOF still yields U+FFFD, which is the correct reading of a torn stream. The existing per-line JSON
buffer (`parserBuffer`) is untouched: `\n` is a single byte and never part of a multibyte sequence.

### 3.2 What does not change (D2)

- Protocol, runner, `snapshot_frame` serialization: unchanged. Older runners keep working.
- The #316/#317 guard (`hydrateOverflowSkip`, one `requestResync("hydrate-overflow")` per
  connection, fail-closed rendering): unchanged. This change removes a *source* of corrupt frames;
  it does not make an overflowed parser publishable.
- Stale-socket guard (`this.socket !== socket`), reconnect, `parserBuffer` reset per connection,
  `socket.write()` of JSON strings: unaffected by `setEncoding` (the attach socket has exactly one
  `data` consumer).
- Diagnostics: no new event codes.

### 3.3 Alternatives considered

| Option | Verdict | Reason |
| --- | --- | --- |
| `socket.setEncoding("utf8")` | **chosen** | One line, idiomatic, per-socket state, already used in the repo's test code; proven by the author's local run and the Linux repro. |
| Manual `StringDecoder("utf8")` per socket | rejected | Same mechanism with more code to own (`decoder.write(chunk)`, `decoder.end()` on close). No observable difference for this socket. |
| Base64-wrap `snapshot_frame.data` on the wire | rejected | Protocol change on both sides; does not cover live `output` lines or other messages; needs a frame-version bump. |
| Validate the frame after hydration (cell count / U+FFFD scan) and resync | rejected | Treats the symptom; U+FFFD can be legitimate content; a resync can be split again. |

## 4. Testability split

The change is wiring inside `connect()`; there is no pure function to extract without altering
the design, so the lowest level that proves the behaviour is an **integration test over a real Unix
socket with the real `PtyAttachComponent`**. Unit level cannot observe the decode because the bug
is the choice of decoder on the stream, not a computation.

- New scenario `test-support/pty-attach-utf8-split-scenario.ts` in the
  `pty-attach-frame-overflow-scenario.ts` mold: a `net.createServer` fake runner in the same
  process, `PtyAttachOptions.socketPath` pointing at it, `onDiagnostic` collecting event codes,
  results printed as one JSON line.
- **Deterministic split** (no timing assumption): the `snapshot_frame` line is encoded to bytes and
  cut *inside* a multibyte character — fragment 1 ends with the first byte of `…` (`0xE2`), fragment
  2 starts with its second byte (`0x80`). The fake runner writes fragment 1; the scenario waits until
  the component has buffered it (`component.parserBuffer.length > 0`, observable in-process), and only
  then tells the runner to write fragment 2 and the rest of the snapshot. A scenario-local helper
  `splitInsideMultibyte(line, char, { afterBytes: 1 })` returns `{ head, tail }` byte slices with the
  cut offset = byte index of the character's first byte + `afterBytes` (new); the character used is
  the `…` in the last column of the bottom row (the issue's geometry: 36 rows × 175 cols, terminal
  38 rows). Before anything is written the scenario asserts the cut landed inside the character:
  `head` ends with `0xE2` and `tail` starts with `0x80`.
- Readouts after `drain(component)` (`term.write("", resolve)`): `term.baseY`,
  `hydrateOverflowSkip`, `hydrateOverflowCapped`, `receivedOutput`, `attachMode`, `attaching`,
  the diagnostic codes, the bottom row text via `term.buffer.active.getLine(y).translateToString()`,
  and the rendered header from `component.render(cols)`.
- Same harness, second case: a live `{type:"output"}` line split inside a CJK character after a
  clean hydrate; read the written row.
- Same harness, third case: the runner closes the socket after a split hydrate, the component
  reconnects, and the second connection is fed another split frame.
- If the scenario wraps a component method, forward every argument (JFox 202612052112376017).
- Test boundaries: the scenario owns sockets, timing and readouts; the `.test.mjs` owns only
  assertions on the JSON line; production code changes by one call.

## 5. Verification matrix

| ID | Contract | Verification | Pass condition |
| --- | --- | --- | --- |
| A1 | A `snapshot_frame` split inside a multibyte character hydrates cleanly | 自动化验证（integration）— `node --test test/pty-attach-utf8-split.test.mjs` | `attachMode === "protocol"`, `receivedOutput === true`, `term.baseY === 0`, `hydrateOverflowSkip === false`, `hydrateOverflowCapped === false`, diagnostic codes contain no `hydrate_overflow*`, the bottom row contains `…` and no U+FFFD, rendered header is not `Terminal snapshot recovery failed`. |
| A2 | A live `output` line split inside a CJK character renders intact | 自动化验证（integration）— same command | The written row contains the original CJK text; `term` buffer has no U+FFFD. |
| A3 | Decoder state is per connection | 自动化验证（integration）— same command | After the runner drops the socket and the component reconnects, a second split frame gives the A1 readouts again; a torn tail (EOF inside a character) on the first connection leaves no U+FFFD in the second connection's first line. |
| A4 | The test proves the bug, not the fix | 自动化验证（integration）— in the worktree, either at the commit that adds only the scenario + test (D1 not yet applied), or with D1 reverted via `git stash` **without `-u`** (untracked test files stay; only the tracked one-line `pty-attach.ts` change is stashed; `git stash pop` afterwards). From the worktree root run `node --experimental-transform-types test-support/pty-attach-utf8-split-scenario.ts` and read the last JSON line — not the `.test.mjs`, which fails by design before the fix. | The A1 readouts report `term.baseY === 1` and the diagnostics include `hydrate_overflow`; the bottom row contains U+FFFD and no `…`. That JSON line is pasted verbatim into the PR description. |
| A5 | Nothing else regresses | 自动化验证（build/static/integration）— `npm run verify` | Typecheck, perf gate, suite, coverage thresholds and pack dry-run pass; `test/pty-attach-frame-overflow.test.mjs`, `test/pty-attach-geometry-gate.test.mjs`, `test/pty-attach-protocol-e2e.test.mjs` pass unchanged. |
| U1 | Real attach to a live CJK session survives repeated reattach | 用户实测. **Loading-path prerequisite** (the Dashboard is a path install of a checkout — README `pi install "$(pwd)"` — so a reload only helps once the loaded code contains D1): either (a) before merge, launch Pi with the worktree extension directly: `WT=<worktree>; (cd "$WT" && npm ci); pi -ne -e "$WT/src/index.ts"`, then `/agent-board` inside that Pi; or (b) after merge, `git pull` the path-installed checkout (or install a release that contains the fix) and confirm `git -C <checkout> log -1 -- src/ui/pty-attach.ts` shows the fix commit, then reload the Dashboard. | Steps: start a managed Pi session that prints CJK text and shows `Working…`; attach from `/agent-board`, detach with `Ctrl+\`, reattach 5 times while the child is active; resize the terminal between reattaches. Observed: every attach settles with the correct screen, CJK text intact, no `Terminal snapshot recovery failed`, and no `hydrate_overflow` in the `e` Evidence/Diagnostics view. Because the bug is intermittent, 5 clean reattaches on a Dashboard that provably runs the new code is the pass; the same count on old code proves nothing. |

## 6. Non-goals and follow-ups

- The same per-chunk decode exists on every other JSON-line socket in the repository
  (`runner/pty-runner.mjs` ×2, `runner/state-coordinator.mjs`, `src/runtime/service.mjs` ×3,
  `src/index.ts`, `src/core/coordinator-client.mjs` ×2, `src/core/host-probe.mjs`) and in the
  `xclip` paste path (`pty-attach.ts:2709`). Those corrupt CJK text silently (titles, prompts)
  but cannot trip the geometry detector. Out of scope here; a follow-up should introduce one
  shared line-reader (`setEncoding` + line buffer) and migrate the call sites.
- The regression test the issue text asks for — "two rejected snapshots followed by successful
  recovery while ensuring no rows from the rejected snapshots appear" — already exists from #317:
  `test/pty-attach-geometry-gate.test.mjs` "A3: a clean first retry installs a fresh parser and commits
  one `Working…` row" and "A3: a clean transport resnapshot after the cap installs a fresh parser and
  commits" (`first` → `capped` → `recovered`, `workingRows === 1`). A5 runs them unchanged; #321 adds
  the trigger-side protection (A1–A4) and does not duplicate them.
- Post-cap *automatic* recovery without reopening the session (periodic or key-triggered resnapshot
  after `hydrate_overflow_capped`): feature item independent of this trigger; the guarded recovery
  path itself is covered by the A3 cases above.
- Snapshot diagnostics recording begin/parser geometry at write completion: no longer needed to
  explain this failure.
- The original incident's raw chunks were not retained; the trigger is established by
  reproduction, not by the incident's own bytes.

## 7. Rollout

Client-side only; lands with the next Dashboard release. A running Dashboard must be reloaded *after*
its loaded code contains the change: a path install of a checkout needs `git pull` first (see U1's
loading-path prerequisite); a release install needs the upgrade. No migration, no settings.
