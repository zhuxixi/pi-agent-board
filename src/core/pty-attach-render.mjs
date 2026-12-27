import { validateFrameMetadata } from "./attach-frame-proof.mjs";

/**
 * Decide whether the next attach repaint should force a full clear.
 *
 * The first attach paint always forces once so the previous dashboard/session surface
 * cannot ghost behind the overlay. Later paints stay differential unless a caller
 * explicitly requests a hard reset.
 */
export function nextAttachRender(firstPaint, force = false) {
	return {
		force: Boolean(force || firstPaint),
		firstPaint: false,
	};
}

/**
 * Attach output should repaint only after @xterm/headless finishes parsing the chunk.
 * Status/control messages can repaint immediately because they mutate header/overlay state.
 */
export function shouldScheduleAttachRenderForMessage(type) {
	return type === "hello" || type === "status" || type === "exit" || type === "error";
}

export const ATTACH_OUTPUT_RENDER_INTERVAL_MS = 40;

/**
 * Resolve the PTY cursor to an ABSOLUTE buffer row for the projected window
 * [start, start + height). xterm's buffer cursorY is relative to baseY (the child
 * terminal's viewport top when scrolled to bottom), so the absolute row is
 * baseY + cursorY. Returns null when the cursor is outside the projected window
 * (e.g. the user scrolled up into history).
 *
 * The returned row must stay absolute: projection loops pass absolute buffer
 * indices (buf.getLine(i) for i in [start, end)) and mouse selection points are
 * absolute too. Returning a start-relative row only matches while start === 0;
 * once scrollback exists the cursor cell never matches, which silently drops the
 * visible PTY-cursor block AND the CURSOR_MARKER used to position the hardware
 * cursor for IME candidate windows.
 */
export function projectPtyCursor(buf, start, height) {
	if (typeof buf.cursorX !== "number" || typeof buf.cursorY !== "number" || buf.cursorX < 0 || buf.cursorY < 0) return null;
	const row = buf.baseY + buf.cursorY;
	if (row < start || row >= start + height) return null;
	return { row, col: buf.cursorX };
}

/**
 * Duck-typed read of the child terminal's DECTCEM visibility state.
 *
 * pi-tui hides the hardware cursor (ESC[?25l) on essentially every frame and
 * still parks it for IME positioning, so the xterm cursor position outlives its
 * visibility: it is a rendering byproduct, not a request to show a cursor. The
 * attach projection must not resurrect that parked cell as a visible block, and
 * must equally not hide a cursor the child wants shown (shells, vim,
 * PI_HARDWARE_CURSOR=1). Only an explicit `true` from xterm's cursor service
 * counts as hidden; anything unknown (renamed internals, another @xterm build)
 * falls back to visible, which is the pre-#102 behavior.
 */
export function isPtyCursorHidden(term) {
	try {
		return term?._core?.coreService?.isCursorHidden === true;
	} catch {
		return false;
	}
}

/**
 * Coalesce PTY parser callbacks into a bounded stream of repaint requests.
 *
 * node-pty commonly splits one child-TUI update across many small chunks. Rendering
 * after each @xterm/headless write callback exposes those intermediate frames and can
 * drive the outer TUI near its 60 fps limit. A trailing throttle keeps output live
 * while presenting only parsed snapshots at roughly 25 fps.
 */
export function createAttachOutputRenderScheduler(requestRender, delayMs = ATTACH_OUTPUT_RENDER_INTERVAL_MS) {
	let timer = null;
	let disposed = false;
	return {
		request() {
			if (disposed || timer) return;
			timer = setTimeout(() => {
				timer = null;
				if (!disposed) requestRender();
			}, delayMs);
			timer.unref?.();
		},
		cancel() {
			if (timer) clearTimeout(timer);
			timer = null;
		},
		dispose() {
			disposed = true;
			if (timer) clearTimeout(timer);
			timer = null;
		},
	};
}

/**
 * Classify the PTY cursor's alignment for runtime desync detection (issue #11).
 *
 * Healthy idle pi: the child pi-tui parks the hardware cursor on the editor
 * marker, whose cell is the inverse-video "fake cursor" — so the cursor cell
 * itself is inverse. A desynced buffer leaves the cursor parked elsewhere
 * (typically where the last differential write ended), on a non-inverse cell.
 * Width-0 cells are CJK continuation cells and out-of-range columns sit past
 * the line's cells; in both cases the meaningful attribute lives on the
 * preceding cell, so we look left. Returns:
 *   "aligned"    — cursor resolves to an inverse cell (healthy);
 *   "misaligned" — cursor resolves to a non-inverse cell (candidate desync;
 *                  callers gate this with an output-quietness window);
 *   "unknown"    — no cursor (scrolled out of the projected viewport) or no
 *                  buffer line (defensive); never treat these as desync.
 */
export function detectCursorDesync(buf, cursor) {
	if (!cursor) return "unknown";
	const line = buf.getLine(cursor.row);
	if (!line) return "unknown";
	let x = cursor.col;
	let cell = line.getCell(x);
	while ((!cell || cell.getWidth() === 0) && x > 0) {
		x--;
		cell = line.getCell(x);
	}
	if (!cell) return "misaligned";
	return cell.isInverse() ? "aligned" : "misaligned";
}

/**
 * Source-comparison gate for a committed view projection (spec §4.2/§4.3).
 * A projection may be shown only while every identity axis still matches the
 * current connection/baseline/parser/geometry target. Missing/unknown facts and
 * a closed component always fail closed.
 */
export function canPublishAttachView(viewIdentity, currentIdentity) {
	if (viewIdentity === null || typeof viewIdentity !== "object" || Array.isArray(viewIdentity)) return false;
	if (currentIdentity === null || typeof currentIdentity !== "object" || Array.isArray(currentIdentity)) return false;
	if (viewIdentity.closed === true || currentIdentity.closed === true) return false;
	const known = (value) => value !== null && value !== undefined && !(typeof value === "string" && value.length === 0) && !(typeof value === "number" && !Number.isFinite(value));
	for (const key of ["connectionToken", "baselineToken", "generation", "parser", "geometryRevision", "targetCols", "targetRows"]) {
		if (!known(viewIdentity[key]) || !known(currentIdentity[key])) return false;
		if (viewIdentity[key] !== currentIdentity[key]) return false;
	}
	if (!Number.isInteger(viewIdentity.targetCols) || viewIdentity.targetCols < 1) return false;
	if (!Number.isInteger(viewIdentity.targetRows) || viewIdentity.targetRows < 1) return false;
	if (!Number.isInteger(viewIdentity.geometryRevision) || viewIdentity.geometryRevision < 0) return false;
	return true;
}

/**
 * Issue #294: derive the resize-intent evidence from view-proof records.
 * One matcher for every evidence source — snapshotReady's records array and
 * the live single-record path both call this; no revision/intent-only
 * shortcut may exist anywhere. Fail-closed: anything short of a fully
 * matching target F yields no evidence.
 * @param {{ required: boolean, geometryRevision: number, intentId: number, cols: number, rows: number } | null} intent
 * @param {unknown} records
 * @returns {{ satisfied: boolean, proofSeq: number | null }}
 */
export function resizeIntentEvidenceFromRecords(intent, records) {
	if (intent === null || typeof intent !== "object") return { satisfied: false, proofSeq: null };
	if (intent.required !== true) return { satisfied: true, proofSeq: null };
	if (!Array.isArray(records)) return { satisfied: false, proofSeq: null };
	let best = null;
	for (const record of records) {
		if (record === null || typeof record !== "object") continue;
		if (record.marker !== "F") continue;
		if (!Number.isInteger(record.seq) || record.seq < 1) continue;
		const validation = validateFrameMetadata(record.metadata);
		if (!validation.ok) continue;
		const metadata = validation.value;
		if (metadata.geometryRevision !== intent.geometryRevision) continue;
		if (metadata.intentId !== intent.intentId) continue;
		if (metadata.cols !== intent.cols || metadata.rows !== intent.rows) continue;
		if (best === null || record.seq > best) best = record.seq;
	}
	return best === null ? { satisfied: false, proofSeq: null } : { satisfied: true, proofSeq: best };
}

/** Issue #312: at most this many `hydrate-overflow` resyncs per connection. */
export const HYDRATE_OVERFLOW_RESYNC_CAP = 1;

/**
 * Issue #312: which geometry to hydrate a snapshot frame at, and whether the
 * parser must then be resized to the component target. `begin` is the geometry
 * advertised by snapshot_begin — the geometry the frame was synthesized for;
 * absent or non-positive-integer values fall back to the target (older
 * runners). Pure by contract.
 * @param {{ cols?: unknown, rows?: unknown } | null | undefined} begin
 * @param {{ cols: number, rows: number }} target
 * @returns {{ hydrate: { cols: number, rows: number }, resizeTo: { cols: number, rows: number } | null }}
 */
export function parserGeometryForHydrate(begin, target) {
	const positiveInt = (value) => Number.isInteger(value) && value > 0;
	const hydrate =
		begin !== null && typeof begin === "object" && positiveInt(begin.cols) && positiveInt(begin.rows)
			? { cols: begin.cols, rows: begin.rows }
			: { cols: target.cols, rows: target.rows };
	const resizeTo = hydrate.cols !== target.cols || hydrate.rows !== target.rows ? { cols: target.cols, rows: target.rows } : null;
	return { hydrate, resizeTo };
}

/**
 * Issue #312: may the committed view be published from the local buffer now?
 * `gateApplies` is whether proof records can still arrive on this baseline
 * (frame-witness capability present): a latched session after capability loss
 * must not be frozen by a gate whose F can never come. Pure by contract.
 * @param {{ gateApplies: boolean, resizeIntentRequired: boolean, resizeIntentSatisfied: boolean, gateOverride: boolean }} facts
 * @returns {boolean}
 */
export function shouldCommitCommittedView(facts) {
	if (facts.gateApplies !== true) return true;
	if (facts.gateOverride === true) return true;
	if (facts.resizeIntentRequired !== true) return true;
	return facts.resizeIntentSatisfied === true;
}

/**
 * Issue #357: seed the client's local geometryRevision on initial `hello` when
 * attaching to a warm host that has already processed N > 0 resizes, so the
 * client's next differing resize advances both sides to `N + 1`.
 *
 * Pre-witness cold-start intents are NOT decided here via revision comparisons
 * (an in-flight `status(rev 0)` can arrive after a local resize that the runner
 * actually processed with the reporter enabled); those are reconciled causally
 * via `reconcileResizeAppliedAck()` using the runner's correlated `cmd_ack`.
 *
 * Pure by contract.
 * @param {{
 *   messageType: string,
 *   localGeometryRevision: number,
 *   runnerGeometryRevision: unknown,
 *   resizeIntentRequired: boolean,
 *   hasCommittedView: boolean,
 *   hasViewProofIdentity: boolean,
 * }} input
 * @returns {{ action: "noop" } | { action: "seed", geometryRevision: number }}
 */
export function reconcileWitnessGeometryRevision(input) {
	if (input === null || typeof input !== "object") return { action: "noop" };
	const runnerRev = input.runnerGeometryRevision;
	if (!Number.isInteger(runnerRev) || runnerRev < 0) return { action: "noop" };
	if (
		input.messageType === "hello" &&
		input.localGeometryRevision === 0 &&
		runnerRev > 0 &&
		input.resizeIntentRequired !== true &&
		input.hasCommittedView !== true &&
		input.hasViewProofIdentity !== true
	) {
		return { action: "seed", geometryRevision: runnerRev };
	}
	return { action: "noop" };
}

/**
 * Issue #357: reconcile a pending client resize intent against the runner's
 * authoritative `cmd_ack (stage: "applied")` for `resize`.
 *
 * - Explicit `frameWitnessIntent: null` (not `undefined` from an older runner)
 *   while `!witnessLatched` proves causally that the runner applied this resize
 *   before any frame reporter existed: clear the orphaned pre-witness intent
 *   gate and reset `geometryRevision` to `0` (target `cols`/`rows` proof checks
 *   in `decideAttachPresentation` still gate readiness safely).
 * - `frameWitnessIntent: { intentId, geometryRevision }` with positive integers
 *   authoritatively aligns client revision/intentId when another client resized
 *   concurrently between `hello` and `resize`.
 * - Missing `frameWitnessIntent`, non-matching dims, non-`applied` stages, or
 *   already-latched hosts with `null` fail closed (`noop`), preserving `T8 A09 b`.
 *
 * Pure by contract.
 * @param {{
 *   type?: unknown,
 *   stage?: unknown,
 *   cols?: unknown,
 *   rows?: unknown,
 *   targetCols: number,
 *   targetRows: number,
 *   frameWitnessIntent?: unknown,
 *   resizeIntentRequired: boolean,
 *   resizeIntentSatisfied: boolean,
 *   witnessLatched: boolean,
 *   localGeometryRevision: number,
 *   localIntentId: number,
 * }} input
 * @returns {{ action: "noop" } | { action: "clear-pre-witness-intent", geometryRevision: number } | { action: "align-intent", geometryRevision: number, intentId: number }}
 */
export function reconcileResizeAppliedAck(input) {
	if (input === null || typeof input !== "object") return { action: "noop" };
	if (input.type !== "resize" || input.stage !== "applied") return { action: "noop" };
	if (input.resizeIntentRequired !== true || input.resizeIntentSatisfied === true) return { action: "noop" };
	if (input.cols !== input.targetCols || input.rows !== input.targetRows) return { action: "noop" };
	const intent = input.frameWitnessIntent;
	if (intent === undefined) return { action: "noop" };
	if (intent === null) {
		if (input.witnessLatched === true) return { action: "noop" };
		return { action: "clear-pre-witness-intent", geometryRevision: 0 };
	}
	if (
		typeof intent === "object" &&
		Number.isInteger(intent.intentId) &&
		intent.intentId >= 1 &&
		Number.isInteger(intent.geometryRevision) &&
		intent.geometryRevision >= 1
	) {
		if (intent.geometryRevision !== input.localGeometryRevision || intent.intentId !== input.localIntentId) {
			return { action: "align-intent", geometryRevision: intent.geometryRevision, intentId: intent.intentId };
		}
	}
	return { action: "noop" };
}

/**
 * Pure §4 presentation decision. It consumes only immutable facts — no clock,
 * timer, terminal or I/O. `deadlineState:"expired"` can only change a WAIT
 * reason; it can never upgrade an incomplete view to publish. Legacy decisions
 * stay independent of proof facts.
 *
 * Issue #284 adds a second, lower-priority outcome: when the full-view (F) chain
 * fails AND the caller supplies recovery facts (any of the `committed*` /
 * `witnessLatched` / `proofStatus` / `budgetElapsed` / `capRecoverable` inputs
 * below), a committed-degraded chain is evaluated instead — every predicate
 * must pass to `publish-degraded`, otherwise the first failing predicate names
 * the wait reason. Callers that do not supply recovery facts get the exact
 * pre-#284 behavior. The F chain keeps absolute priority: a fully covered view
 * always publishes `complete` without waiting for the budget.
 *
 * Issue #288 adds the cap floor to the degraded chain's proof predicate (5):
 * once `deadlineState` is "expired", an invalid `proofStatus` may still pass
 * when `capRecoverable` is exactly `true` (the caller derives it from the
 * absence of a hard proof invalidation on the current baseline); any other
 * value — including undefined — fails closed, and pending deadlines keep the
 * exact #284 pass set.
 *
 * Issue #334 adds an explicit external-ownership publish branch: when
 * `externalOutputActive === true` (e.g. Ctrl+G Nvim owns the child terminal
 * and does not emit Pi's `?2026` synchronized frames), protocol readiness only
 * checks baseline validity, local parse completion, closed sync frame state,
 * and valid target geometry, then publishes with `reason: "external-output"` —
 * skipping proof, resize-intent, and committed-view gates and never falling
 * through to the degraded chain. Non-external states keep the exact fail-closed
 * behavior.
 *
 * @param {{
 *   closed?: boolean,
 *   mode?: "undecided" | "protocol" | "legacy" | "raw" | string,
 *   externalOutputActive?: boolean,
 *   baselineState?: "unverified" | "hydrating" | "valid-empty" | "valid-content" | "undecided" | string,
 *   localParseComplete?: boolean,
 *   frameState?: "unknown" | "open" | "complete" | string,
 *   openSyncBlock?: boolean,
 *   openCandidate?: boolean,
 *   contentAvailable?: boolean,
 *   contentKind?: "complete" | "boot" | "raw" | string,
 *   localSeq?: number,
 *   viewProof?: any,
 *   viewIdentity?: any,
 *   currentIdentity?: any,
 *   targetCols?: number,
 *   targetRows?: number,
 *   geometryRevision?: number,
 *   requiredGeometryRevision?: number,
 *   resizeIntentRequired?: boolean,
 *   resizeIntentSatisfied?: boolean,
 *   resizeIntentProofSeq?: number | null,
 *   intentId?: number,
 *   deadlineState?: "pending" | "expired",
 *   witnessLatched?: boolean,
 *   committedViewValid?: boolean,
 *   committedViewSource?: "snapshot" | "sync-close" | "none",
 *   committedViewCols?: number,
 *   committedViewRows?: number,
 *   committedContentKind?: "complete" | "boot" | "raw" | "partial" | "unknown",
 *   proofStatus?: "none" | "missing" | "invalid" | "covered",
 *   capRecoverable?: boolean,
 *   budgetElapsed?: boolean,
 * }} state
 * @returns {{ action: "closed" | "legacy" | "wait" | "publish" | "publish-degraded", reason: string }}
 */
export function decideAttachPresentation(state) {
	if (state === null || typeof state !== "object" || Array.isArray(state)) return { action: "wait", reason: "state-missing" };
	if (state.closed === true) return { action: "closed", reason: "closed" };
	if (state.mode === "closed") return { action: "closed", reason: "closed" };
	if (state.mode === "legacy") return { action: "legacy", reason: "legacy-mode" };
	const wait = (reason) => ({
		action: "wait",
		reason: state.deadlineState === "expired" ? `deadline-expired:${reason}` : reason,
	});
	if (state.mode !== "protocol") return wait(`mode-${state.mode ?? "unknown"}`);
	if (state.externalOutputActive === true) return externalOutputDecision(state, wait);
	const full = fullViewDecision(state, wait);
	if (full.action === "publish") return full;
	return degradedViewDecision(state, wait) ?? full;
}

/** Issue #334: external-ownership publish branch (never enters degraded chain). */
function externalOutputDecision(state, wait) {
	if (state.baselineState !== "valid-content" && state.baselineState !== "valid-empty") {
		if (state.baselineState === "hydrating") return wait("baseline-hydrating");
		if (state.baselineState === "unverified") return wait("baseline-unverified");
		return wait("baseline-unknown");
	}
	if (state.localParseComplete !== true) return wait("local-parse-incomplete");
	if (state.frameState === "open") return wait("sync-open");
	if (state.frameState !== "complete") return wait("frame-incomplete");
	if (state.openSyncBlock === true) return wait("sync-open");
	if (state.baselineState === "valid-empty") {
		if (!Number.isInteger(state.localSeq) || state.localSeq < 1) return wait("empty-baseline-needs-live-complete");
	}
	if (!Number.isInteger(state.targetCols) || state.targetCols < 1) return wait("geometry-unknown");
	if (!Number.isInteger(state.targetRows) || state.targetRows < 1) return wait("geometry-unknown");
	return { action: "publish", reason: "external-output" };
}

/** The full-view (F) predicate chain. */
function fullViewDecision(state, wait) {
	if (state.baselineState !== "valid-content" && state.baselineState !== "valid-empty") {
		if (state.baselineState === "hydrating") return wait("baseline-hydrating");
		if (state.baselineState === "unverified") return wait("baseline-unverified");
		return wait("baseline-unknown");
	}
	if (state.localParseComplete !== true) return wait("local-parse-incomplete");
	if (state.frameState === "open") return wait("sync-open");
	if (state.frameState !== "complete") return wait("frame-incomplete");
	if (state.openSyncBlock === true) return wait("sync-open");
	if (state.openCandidate === true) return wait("candidate-open");
	if (state.baselineState === "valid-empty") {
		if (!Number.isInteger(state.localSeq) || state.localSeq < 1) return wait("empty-baseline-needs-live-complete");
	}
	if (state.contentKind === "boot") return wait("boot-content");
	if (state.contentKind === "raw") return wait("raw-content");
	if (state.contentKind !== "complete") return wait("content-kind-unknown");
	if (state.contentAvailable !== true) return wait("content-missing");
	if (!Number.isInteger(state.targetCols) || state.targetCols < 1) return wait("geometry-unknown");
	if (!Number.isInteger(state.targetRows) || state.targetRows < 1) return wait("geometry-unknown");
	const coverage = state.viewProof;
	if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage)) return wait("view-proof-missing");
	if (coverage.status !== "covered") return wait(`view-proof-${coverage.status ?? "unknown"}`);
	if (!Number.isInteger(coverage.throughSeq)) return wait("view-proof-invalid");
	if (!Number.isInteger(state.localSeq) || coverage.throughSeq < state.localSeq) return wait("view-proof-behind");
	if (coverage.throughSeq > state.localSeq) return wait("view-proof-future");
	if (coverage.proof === null || typeof coverage.proof !== "object" || Array.isArray(coverage.proof)) return wait("view-proof-missing");
	if (coverage.proof.marker !== "F" || !Number.isInteger(coverage.proof.seq) || coverage.proof.seq > coverage.throughSeq) return wait("view-proof-invalid");
	const metadata = validateFrameMetadata(coverage.proof.metadata);
	if (!metadata.ok) return wait("view-proof-invalid");
	if (metadata.value.cols !== state.targetCols || metadata.value.rows !== state.targetRows) return wait("proof-geometry-mismatch");
	// Issue #294: a validated intent proof (snapshot-carried or live) that is
	// fresh against the covered window, plus an ordinary post-intent (0/0)
	// coverage head at the target size, is an acceptable alternative to the
	// head itself carrying the intent metadata. Everything else fails closed
	// to the original waits.
	const intentEvidenceHeadOk =
		state.resizeIntentRequired === true &&
		state.resizeIntentSatisfied === true &&
		Number.isInteger(state.resizeIntentProofSeq) &&
		state.resizeIntentProofSeq <= coverage.throughSeq &&
		metadata.value.intentId === 0 &&
		metadata.value.geometryRevision === 0 &&
		metadata.value.cols === state.targetCols &&
		metadata.value.rows === state.targetRows;
	if (state.requiredGeometryRevision !== undefined && metadata.value.geometryRevision !== state.requiredGeometryRevision && !intentEvidenceHeadOk) return wait("geometry-revision");
	if (state.resizeIntentRequired === true) {
		if (state.resizeIntentSatisfied !== true) return wait("resize-intent");
		const headCarriesIntent = metadata.value.intentId === state.intentId && metadata.value.intentId !== 0;
		if (!headCarriesIntent && !intentEvidenceHeadOk) return wait("resize-intent");
	}
	if (!canPublishAttachView(state.viewIdentity, state.currentIdentity)) return wait("identity-mismatch");
	return { action: "publish", reason: "complete" };
}

/** Recovery facts assembled by the caller; presence of any one opts into the degraded chain. */
const RECOVERY_FACT_KEYS = [
	"witnessLatched",
	"committedViewValid",
	"committedViewSource",
	"committedViewCols",
	"committedViewRows",
	"committedContentKind",
	"proofStatus",
	"capRecoverable",
	"budgetElapsed",
];

/**
 * Issue #284 §3.1 committed-degraded chain, evaluated only after the F chain
 * failed and only for callers that supply recovery facts. All seven predicates
 * must pass to publish-degraded; the first failure names the wait reason
 * (shared predicates reuse the F-chain reason strings). Every missing or
 * unrecognized fact fails closed. Returns null when recovery facts are absent
 * so the F-chain wait stands unchanged.
 */
function degradedViewDecision(state, wait) {
	if (!RECOVERY_FACT_KEYS.some((key) => state[key] !== undefined)) return null;
	if (state.mode !== "protocol") return wait(`mode-${state.mode ?? "unknown"}`);
	if (state.witnessLatched !== true) return wait("witness-not-latched");
	if (state.baselineState !== "valid-content") {
		if (state.baselineState === "hydrating") return wait("baseline-hydrating");
		if (state.baselineState === "unverified") return wait("baseline-unverified");
		if (state.baselineState === "valid-empty") return wait("baseline-empty");
		return wait("baseline-unknown");
	}
	if (state.localParseComplete !== true) return wait("local-parse-incomplete");
	if (state.frameState !== "complete") return wait(state.frameState === "open" ? "sync-open" : "frame-incomplete");
	if (state.openSyncBlock === true) return wait("sync-open");
	if (state.committedViewValid !== true) return wait(state.committedViewValid == null ? "committed-view-missing" : "committed-view-invalid");
	if (state.committedViewCols !== state.targetCols || state.committedViewRows !== state.targetRows) return wait("committed-geometry-mismatch");
	if (state.resizeIntentRequired === true) return wait("resize-intent");
	if (state.proofStatus === "covered") return wait("proof-status-covered");
	if (state.proofStatus !== "none" && state.proofStatus !== "missing") {
		// Issue #288 cap floor: once the attach hard timeout has expired, an
		// invalid classification may still pass — but only when the caller
		// asserts capRecoverable === true (trailing-only invalidation; the
		// component derives it from !proofHardInvalidatedThisBaseline). Any
		// other value fails closed, and pending deadlines keep the #284 pass
		// set exactly. The wait helper prefixes "deadline-expired:".
		const capFloorAdmitted =
			state.deadlineState === "expired" && state.proofStatus === "invalid" && state.capRecoverable === true;
		if (!capFloorAdmitted) return wait("proof-status-invalid");
	}
	if (state.budgetElapsed !== true) return wait("recovery-budget-pending");
	if (state.committedContentKind !== "complete") return wait(`content-kind-${state.committedContentKind ?? "unknown"}`);
	return { action: "publish-degraded", reason: "committed-degraded" };
}

/** Issue #376: monotonic hard cap on the default local-sync protocol attach path. */
export const ATTACH_LOCAL_HARD_TIMEOUT_MS = 600;
/** Issue #376: short quiet settle for non-?2026 output after cross-size resize or empty baseline. */
export const ATTACH_LOCAL_NON_SYNC_SETTLE_MS = 120;

/**
 * Issue #376: hosted frame-witness monkey-patching and fail-closed proof
 * readiness are disabled on the default production path. Only an explicit
 * `AGENT_BOARD_ENABLE_FRAME_WITNESS=1` opt-in enables them until issue #377
 * removes the legacy subsystem. Pure by contract.
 * @param {Record<string, string | undefined> | null | undefined} [env]
 * @returns {boolean}
 */
export function isFrameWitnessEnabled(env = process.env) {
	return env?.AGENT_BOARD_ENABLE_FRAME_WITNESS === "1";
}

/**
 * Issue #376: pure client-side readiness decision for the default production
 * protocol attach path (no hosted frame-witness monkey-patching, no S/F/A
 * proof gates).
 *
 * Hard invariant: once `hardTimeoutElapsed === true` and the local parser has
 * parsed authoritative or live content (`hasContent === true` &&
 * `localParseComplete === true`), this always returns `publish`
 * (`local-hard-timeout`), overriding `openSyncBlock`, `resizePending`, and
 * missing `?2026l` closes.
 *
 * Pure by contract — consumes only immutable facts (no clock, timer, or I/O).
 * @param {{
 *   closed?: boolean,
 *   mode?: "undecided" | "protocol" | "legacy" | string,
 *   baselineState?: "unverified" | "hydrating" | "valid-empty" | "valid-content" | string,
 *   localParseComplete?: boolean,
 *   openSyncBlock?: boolean,
 *   hasContent?: boolean,
 *   resizePending?: boolean,
 *   liveSyncClosed?: boolean,
 *   liveNonSyncSettled?: boolean,
 *   externalOutputActive?: boolean,
 *   hardTimeoutElapsed?: boolean,
 * } | null | undefined} state
 * @returns {{ action: "closed" | "legacy" | "wait" | "publish", reason: string }}
 */
export function decideLocalSyncAttachReadiness(state) {
	if (state === null || typeof state !== "object" || Array.isArray(state)) {
		return { action: "wait", reason: "state-missing" };
	}
	if (state.closed === true) return { action: "closed", reason: "closed" };
	if (state.mode === "legacy") return { action: "legacy", reason: "legacy-mode" };
	if (state.mode !== "protocol") return { action: "wait", reason: `mode-${state.mode ?? "unknown"}` };
	if (state.baselineState !== "valid-content" && state.baselineState !== "valid-empty") {
		if (state.baselineState === "hydrating") return { action: "wait", reason: "local-hydrating" };
		return { action: "wait", reason: "local-awaiting-baseline" };
	}
	if (state.localParseComplete !== true) return { action: "wait", reason: "local-parse-incomplete" };
	if (state.hasContent !== true) return { action: "wait", reason: "local-awaiting-first-frame" };
	if (state.hardTimeoutElapsed === true) return { action: "publish", reason: "local-hard-timeout" };
	if (state.openSyncBlock === true) return { action: "wait", reason: "local-sync-open" };
	if (state.baselineState === "valid-content" && state.resizePending !== true) {
		return {
			action: "publish",
			reason: state.externalOutputActive === true ? "external-output" : "local-snapshot-ready",
		};
	}
	if (state.liveSyncClosed === true) return { action: "publish", reason: "local-sync-ready" };
	if (state.liveNonSyncSettled === true) {
		return {
			action: "publish",
			reason: state.externalOutputActive === true ? "external-output" : "local-quiet-settle",
		};
	}
	return {
		action: "wait",
		reason: state.resizePending === true ? "local-awaiting-resize-frame" : "local-awaiting-first-frame",
	};
}
