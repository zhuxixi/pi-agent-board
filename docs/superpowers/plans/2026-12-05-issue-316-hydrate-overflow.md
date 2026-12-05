# Attach Hydration Overflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prevent Agent Board from displaying terminal rows from a parser with detected snapshot hydration overflow, while allowing a verified replacement to restore the view.

**Architecture:** The component keeps its existing parser-scoped overflow flag and makes that flag an unconditional commit guard. The render and interaction paths for a frame-witness-latched attach share the guard for direct projection and use the existing recovery-view identity checks.

**Tech Stack:** TypeScript, xterm/headless, Node 22+, `node:test`, virtual-clock attach scenario.

**Spec:** `docs/superpowers/specs/2026-12-05-issue-316-hydrate-overflow-design.md`.

## Global Constraints

- Preserve `hydrateOverflowed()` and `historyFloorAfterHydrate()` and their ordering relative to the intentional post-hydration resize.
- Preserve one `requestResync("hydrate-overflow")` per connection and the existing diagnostic codes.
- Preserve the attach budget and per-intent deadline for clean parsers. `F` and sync-close cannot clear known overflow.
- Preserve the existing generation, target geometry and revision checks for recovery views. Render an actionable recovery state for an attach that has latched frame-witness capability, including after capability loss. Preserve never-latched raw projection and detach input.
- Use tabs and English comments and commit subjects. Do not change unrelated repository files or update `CHANGELOG.md` manually.

## Review Focus

- A1: the capped overflow can leave one apparently valid status row before a later differential repaint makes two. Assert that neither boundary publishes a view.
- A2: a real matching `F` can arrive independently of the per-resize deadline. Exercise them independently so neither guard can mask the other.
- A3: the successful outer parser replacement and completion of its first authoritative write are distinct events. Cover both nonempty and empty replacements.
- A4: an externally owned screen can bypass `committedView`. Inspect both the actual painted rows and selection projection, and invalidate the held view by changing geometry or generation.
- A4/A5: an unanswered retry and a second overflow have different evidence. Pin the hard deadline, actionable fallback, clean external control, and detach key.

## File responsibilities

- `src/ui/pty-attach.ts` owns the flag lifetime, publish checks and presentation branch. Keep existing pure helpers and protocol client unchanged.
- `test-support/pty-attach-geometry-gate-scenario.ts` delivers synthetic bytes and transitions over the real client. Add only the seams necessary for independent test observations.
- `test/pty-attach-geometry-gate.test.mjs` owns the assertions on fail-closed publication, the fallback, and recovery.

### Task 1: Block overflow publication and keep attach recoverable (A1–A5)

**Files:** Modify the three files above.

**Interfaces:** Use `hydrateOverflowSkip`, `handleHydrateOverflow()`, `commitCommittedView()`, `requestDegradedCommit()`, `maybeCommitOnOpen()`, `projectCommitted()`, `usesCommittedProjection()` and `recoveryViewValid()` in `PtyAttachComponent`. The test seam remains a JSON scenario with labeled readouts. The component has no new public API.

- [ ] **Step 1 — Add the real-component regression cases before changing production.** Allow `step.raw` to supply a snapshot frame or the payload of a synchronized live write. Add optional real render readouts (header/body), `contentKind`, parser epoch, active/eligible committed view, and an emitted detach result. For cases involving a real resnapshot from live, drive `resnapshot_required` through `onSocketData` before the begin. Use current client sequence rules and wait for xterm writes to drain. Create the A1 fixture with the following bytes (body size 175×36, outer terminal height 38):

```js
const rows = Array.from({ length: 36 }, (_, i) =>
	(i === 33 ? "Working…" : `row${i + 1}`).padEnd(175));
const snapshot = (lines) => `\x1b[?2026h\x1b[2J\x1b[1;1H${lines.join("\r\n")}\x1b[?2026l`;
const overflowingFrame = snapshot([...rows.slice(0, -1), rows.at(-1) + "X"]);
const cleanFrame = snapshot(rows);
const repaint = "\x1b[34;1H\x1b[2KWorking…";
```

  Replace A7 and quiet-budget. Assert both overflows are observed, cap and single resync are recorded, the budget elapses, and no view is committed either at budget or after the differential repaint. Include the pre-fix duplicate evidence in the RED report. Add A2 independent cases for a resize deadline and a matching `F` delivered after frame bytes, with no publication or `commit_gate_open` for the flagged parser. A3 uses the clean frame for the first retry and for a later transport resnapshot after cap, plus a separate empty replacement followed by a new live frame. A4 starts a true post-settle case via a valid witness proof (reuse the recovery harness coverage shape). Drive the externally owned case with `snapshot_begin.externalOutputActive`; use a unique dirty-row sentinel and assert the sentinel is absent in rendered rows and interaction lookups. Confirm the eligible prior view appears, expires when identity/geometry changes, and the message remains under witness loss. Assert `Terminal snapshot recovery failed` at cap or the initial hard timeout and a visible detach instruction. A5 keeps the healthy external raw projection and tests the real raw `Ctrl+\` chord (`"\x1c"`) from the failure view. Leave normal no-F geometry deadline cases in place.

- [ ] **Step 2 — Run RED.** `node --test test/pty-attach-geometry-gate.test.mjs`. Confirm failures identify actual publication and missing recovery UI. Use the scenario readout or an assertion message to retain the two-row old behavior and `contentKind`. Clean existing controls can pass in RED. Record failing test names and assertion output.

- [ ] **Step 3 — Add the minimum publish guard.** Apply the following shapes at the existing methods, preserving all identity and drain checks and adjusting stale #312 comments:

```ts
// Commit entry, before any grid capture or classification:
if (this.hydrateOverflowSkip) return;
// Active attach-budget request, alongside the existing mode/capability gates:
this.resizeIntentRequired && !this.resizeIntentSatisfied
// On overflow detection, before calling into the client:
this.hydrateOverflowSkip = true;
this.commitOnOpenPending = false;
// In requestDegradedCommit(): do not queue work for an overflowed parser.
// In maybeCommitOnOpen(): if servicing a flagged parser, clear pending and return before the gate diagnostic.
```

  Keep the guard authoritative on both snapshot and sync-close paths. A local resize, reconnect, F, capability change, or deadline never clears the flag on the same parser. Successful `replaceParser()` already clears the old parser's flag. The pending authoritative write is still subject to the ordinary hydration guard.

- [ ] **Step 4 — Wire the visible recovery state.** Keep the same predicate for render and visible interaction lookups:

```ts
private showHydrateOverflowRecovery(): boolean {
	return this.witnessLatched && this.hydrateOverflowSkip;
}
private usesCommittedProjection(): boolean {
	return this.showHydrateOverflowRecovery() || (this.modernCommittedMode() &&
		(!this.externalOutputActive || this.localHydrationState === "hydrating"));
}
```

  In `render()` choose overflow recovery first. Use the prior eligible committed projection only when the existing empty-reset fence permits it and `recoveryViewValid()` passes. Otherwise paint the recovery state in the body. When painting the held grid, show status in the header. Use `Recovering terminal snapshot…` while the first request is outstanding, and `Terminal snapshot recovery failed` once that parser's overflow was capped or the initial hard deadline has expired. Distinguish "cap reached after requesting the first retry" from "the retry overflowed" using a per-parser fact if needed, reset on replacement. Derive the header from these facts so hello/status cannot overwrite it. Include the concise detach/reopen instruction. Preserve hide-on-empty and never read a rejected parser's cells for visible selection. Ensure a mode change from protocol to legacy does not silently expose it. Reuse existing rendering/centering and input handling.

- [ ] **Step 5 — Run GREEN, compatibility suites and self-review.**

```bash
node --test test/pty-attach-geometry-gate.test.mjs
node --test test/pty-attach-frame-overflow.test.mjs test/pty-attach-wheel.test.mjs test/attach-recovery-component.test.mjs test/attach-screen-owner.test.mjs
npm test
git diff --check
```

  Expect zero failures and preserved clean no-F, wheel-floor, and screen ownership behavior. Record RED and GREEN evidence separately. Commit by explicit paths with `fix(attach): keep overflowed snapshots off screen`.

### Task 2: Verify the reviewed implementation (A6, U1)

**Files:** No product files. Append evidence to the workflow ledger or issue research record.

**Interfaces:** Consumes Task 1's exact reviewed commit and the spec's U1 real-terminal procedure.

- [ ] **Step 1 — Run repository checks.** Record `git rev-parse HEAD`, then `npm run verify`. Require typecheck, perf, canonical tests, coverage thresholds and package dry-run. Run `git diff --check origin/main...HEAD` on the reviewed branch and report any failure by name.
- [ ] **Step 2 — Record U1 separately.** At the verified worktree SHA, launch `pi -ne -e "$WT/src/index.ts"` from an appropriate real terminal and follow the spec's four steps when an interactive test with a real child is available. Record the status-row count, detach/reattach result and whether an overflow was observed. If the real-terminal setup is unavailable, record U1 as pending while keeping A1–A6 evidence distinct.
