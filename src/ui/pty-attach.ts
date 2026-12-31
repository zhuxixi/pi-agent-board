/** Live PTY attach surface for hosted agent-board rows. */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import type { EventEmitter } from "node:events";
import type { Component, KeybindingsManager, RgbColor, TUI, TerminalColorScheme, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { CURSOR_MARKER, Key, getCellDimensions as getHostCellDimensions, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { resolveAttachDeleteKey } from "../core/attach-delete.mjs";
import { classifyProofInvalidFamily, classifyProofStatus, sanitizeViewProofEnumPair } from "../core/attach-recovery.mjs";
import { resolveAttachDetachChord } from "../core/attach-detach.mjs";
import { createAttachScreenOwnerState, installAttachScreenOwnerObservers } from "../core/attach-screen-owner.mjs";
import { createUtf8StreamDecoder } from "../core/json-line-reader.mjs";
import { createPtyKittyImages } from "../core/pty-kitty-images.mjs";
import { findHttpUrlAtCells, findWordRangeAtCells } from "../core/pty-links.mjs";
import { ATTACH_LOCAL_HARD_TIMEOUT_MS, ATTACH_LOCAL_NON_SYNC_SETTLE_MS, canPublishAttachView, createAttachOutputRenderScheduler, decideAttachPresentation, decideLocalSyncAttachReadiness, detectCursorDesync, HYDRATE_OVERFLOW_RESYNC_CAP, isFrameWitnessEnabled, isPtyCursorHidden, nextAttachRender, parserGeometryForHydrate, projectPtyCursor, reconcileResizeAppliedAck, reconcileWitnessGeometryRevision, resizeIntentEvidenceFromRecords, shouldCommitCommittedView, shouldScheduleAttachRenderForMessage } from "../core/pty-attach-render.mjs";
import { evaluateAttachReconnect, shouldEscapeAttach } from "../core/pty-attach-reconnect.mjs";
import { installImeCursorCoalesce } from "../core/ime-cursor-coalesce.mjs";
import { createJiggleRetryController } from "../core/pty-attach-jiggle-controller.mjs";
import { createTerminalAttachClient } from "../core/terminal-attach-client.mjs";
import { MAX_VIEW_PROOF_RECORDS } from "../core/terminal-attach-protocol.mjs";
import { createSafeTrailingClassifier } from "../core/attach-view-proof.mjs";
import { backgroundRgbFromTerminalColors, buildSettleCellSizePatch, buildSettleSchemePatch, colorSchemeForBackgroundRgb, extractOscQuerySequences, resolveAttachCellSizeReport, resolveProbeApi, toColorSchemeReport } from "../core/terminal-query-sequences.mjs";
import { REPLY_GUARD_WINDOW_MS, createReplyGuard, isReplyGuardEnabled } from "../core/terminal-reply-guard.mjs";
import { createFullscreenSelectionSettler } from "../core/fullscreen-selection.mjs";
import { clampInt, encodeWheelReport, fullscreenMouseEnableSequence, historyFloorAfterHydrate, hydrateOverflowed, isFullscreenSelectionEnd, resolveAttachMouseAction, resolveAttachWheelRoute, resolveFullscreenLinkClick, resolvePasteSelectionSource, resolveWheelLines, sameMousePoint, scrollableHistoryLines, scrollViewportTop, selectionDragScrollLines, selectionReleaseIsDrag, shouldOwnOuterMouseMode, splitAttachInput, wheelScrollLinesUp } from "../core/pty-scroll.mjs";

export type PtyAttachResult = { action: "detached" } | { action: "closed"; exitCode?: number | null } | { action: "delete" };

type ThemeLike = {
	fg(color: string, text: string): string;
	bold(text: string): string;
};

/** The pi-tui members the attach view reads without a public typing contract:
 * getActiveSelectionText / clearTextSelection are private in TuiAltScreen's d.ts
 * (runtime-reachable plain methods), getCopyOnSelect is public. Every access is
 * feature-detected so an older or newer pi-tui degrades instead of throwing. */
export interface FullscreenSelectionHost {
	getActiveSelectionText?: () => string | undefined;
	getCopyOnSelect?: () => boolean;
	clearTextSelection?: () => void;
}

/** Diagnostic patch emitted at attach settle (DiagnosticEvent-compatible; built by buildSettleSchemePatch / buildSettleCellSizePatch). */
export interface AttachSettleDiagnosticPatch {
	source: string;
	level: "info" | "warn";
	code: string;
	message: string;
	details: { probeApi?: string; outcome: string; report?: string; late?: boolean; widthPx?: number; heightPx?: number };
}

/** Issue #284 §3.4 / #334 / #376: which path settled this attach (recorded as readyReason). */
export type AttachReadyReason =
	| "complete"
	| "committed-degraded"
	| "external-output"
	| "legacy-settle"
	| "legacy-cap"
	| "local-snapshot-ready"
	| "local-sync-ready"
	| "local-quiet-settle"
	| "local-hard-timeout";

export { ATTACH_LOCAL_HARD_TIMEOUT_MS, ATTACH_LOCAL_NON_SYNC_SETTLE_MS };

/** Issue #284 §3.4/D5: recovery facts recorded at attach settle (and, from
 *  issue #288 D2, at each attach WAIT phase expiry). Numbers and finite
 *  enums only — never tokens, screen text, keys, or raw terminal data.
 *  The committedView identity records only numeric facts: the local parser
 *  generation (epoch) and the geometry revision; the connection/baseline
 *  tokens stay out of the diagnostic payload, and the wire generation id and
 *  the parser object remain excluded as non-numeric identity axes.
 *  latestViewProof carries the whitelisted (status, reason) pair — unrecognized
 *  wire strings map to "unrecognized" (sanitizeViewProofEnumPair). */
export interface AttachRecoveryFacts {
	notReadyReason: string | null;
	publishabilityState: string;
	deadlineState: string;
	witnessLatched: boolean;
	budgetDeadline: number;
	budgetElapsed: boolean;
	proofStatus: string | null;
	proofStickyInvalid: boolean;
	committedView: {
		generation: number;
		geometryRevision: number;
		source: string;
		sourceCols: number;
		sourceRows: number;
		contentKind: string;
	} | null;
	latestViewProof: { status: string; reason: string } | null;
}

/** Diagnostic patch emitted at attach settle with the #284 recovery facts. */
export interface AttachRecoveryDiagnosticPatch {
	source: string;
	level: "info";
	code: "attach_settle_ready";
	message: string;
	details: AttachRecoveryFacts & { readyReason: AttachReadyReason };
}

/** Issue #288 D2: which attach deadline expired while the attach was still
 *  waiting — the 250ms recovery budget or the 2500ms hard cap. */
export type AttachWaitExpiredPhase = "budget" | "cap";

/** Diagnostic patch emitted when an attach wait phase expires and the attach
 *  keeps waiting (issue #288 D2). Same recovery facts as the settle record;
 *  no readyReason — a waiting attach has none. */
export interface AttachWaitExpiredDiagnosticPatch {
	source: string;
	level: "info";
	code: "attach_wait_expired";
	message: string;
	details: AttachRecoveryFacts & { phase: AttachWaitExpiredPhase };
}

/** Issue #312: geometry commit-gate facts on the onDiagnostic channel
 *  (info-level; details are numeric geometry facts only). */
export interface AttachGeometryDiagnosticPatch {
	source: string;
	level: "info";
	code: "hydrate_resized_to_target" | "hydrate_overflow" | "hydrate_overflow_capped" | "commit_gate_blocked" | "commit_gate_open";
	message: string;
	details: Record<string, unknown>;
}

export interface PtyAttachOptions {
	socketPath?: string;
	transportFactory?: () => EventEmitter & { write(data: string): unknown; destroy(): unknown; end?(): unknown };
	screenLogPath?: string;
	title: string;
	/** Persisted winning PR/MR reference shown beside the session name. */
	prLabel?: string;
	/** Short host label when attaching to a remote session (shown in header & wake banner). */
	remoteHostLabel?: string;
	/** Issue #161: receives settle-scheme diagnostic patches. Default: no-op. */
	onDiagnostic?: (event: AttachSettleDiagnosticPatch | AttachRecoveryDiagnosticPatch | AttachWaitExpiredDiagnosticPatch | AttachGeometryDiagnosticPatch) => void;
	/** Issue #284: injectable clock for attach-lifecycle deadlines. The default
	 *  (host clock + global timers) keeps the existing behavior untouched; the
	 *  component harness injects a virtual time source and timer queue so the
	 *  250ms settle / 2500ms cap / 250ms recovery budget boundaries are asserted
	 *  deterministically instead of on wall clock. */
	clock?: AttachClock;
	/** Issue #376: opt in to the retired frame-witness readiness path (default:
	 *  false in production, or true when AGENT_BOARD_ENABLE_FRAME_WITNESS=1). */
	useFrameWitness?: boolean;
	/** Issue #195: injectable external link opener (default: openExternalTarget). */
	openExternal?: (target: string) => boolean;
	/** Issue #392: injectable host cell-size reader (default: pi-tui's getCellDimensions). */
	getCellDimensions?: () => { widthPx: number; heightPx: number } | null | undefined;
}

/** Issue #284 attach-lifecycle clock seam: `now` plus a scheduler pair. The
 *  scheduled handle is opaque (the injected scheduler may return any id). */
export interface AttachClock {
	now(): number;
	schedule(fn: () => void, ms: number): unknown;
	clear(handle: unknown): void;
}

const hostAttachClock: AttachClock = {
	now: () => Date.now(),
	schedule: (fn, ms) => {
		const timer = setTimeout(fn, ms);
		timer.unref?.();
		return timer;
	},
	clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const require = createRequire(import.meta.url);
const { Terminal } = require("@xterm/headless") as { Terminal: new (opts: Record<string, unknown>) => XtermLike };


const MOUSE_ENABLE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
const MOUSE_DISABLE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";
const XTSHIFTESCAPE_SELECT = "\x1b[>0s";
const DOUBLE_CLICK_MS = 260;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const LOADING_TICK_MS = 120;
/** How long to keep the loading banner after the last resize-jiggle during attach. */
const ATTACH_SETTLE_MS = 250;
/** Hard cap on the attach transition so a silent session can't stall the banner.
 *  Issue #288: the cap doubles as the trailing-only downgrade floor (spec §2
 *  D1); exported for the integration driver's wall-clock readouts. */
export const ATTACH_HARD_TIMEOUT_MS = 2500;
/** Issue #284 recovery budget: one 250ms window per attach lifetime. Once it
 * elapses, a protocol attach with a safely committed view but no covering F
 * proof may publish degraded (spec §3.2; the policy wiring lands with T6 —
 * this constant only owns the timer fact). Ordinary output and reconnect
 * re-entry never reset or extend it (invariant I5). Exported for the
 * component harness's diagnostic readouts. */
export const ATTACH_RECOVERY_BUDGET_MS = 250;
/** Give ordered detach packets time to flush before using destroy as a fallback. */
const GRACEFUL_SOCKET_CLOSE_MS = 1000;
/** Desync detection window: how long output must stay silent before a
 * misaligned cursor counts as desync (issue #11). Streaming keeps the cursor
 * on plain output cells legitimately; a healthy idle child re-parks it on the
 * inverse fake-cursor cell on its last rendered frame. */
const DESYNC_QUIET_MS = 1500;
/** How often the post-settle probe runs checkDesync() (issue #11). */
const DESYNC_PROBE_INTERVAL_MS = 2000;
/** Minimum spacing between two runtime heals (issue #11). */
const HEAL_RATELIMIT_MS = 10000;
/** Issue #148: probe budget for asking the REAL terminal for its background
 * color. Deliberately ONE probe: every timed-out probe leaves a settled entry in
 * the LOCAL pi-tui's pending-query queue (its timeout path neither dequeues nor
 * decrements) and that stale entry eats the next reply, so a retry loop cannot
 * converge — it would only add another stale entry per attempt and degrade the
 * host's own background detection. One probe keeps the clean-queue case working
 * and the leaked case degrading silently. */
const REAL_TERMINAL_SCHEME_PROBE_TIMEOUT_MS = 500;
/** How many tail bytes of the screen log to replay on attach. Read from the file tail
 * (not the whole file) so multi-MB logs don't block startup; ~60KB covers the last
 * handful of screens, which is all a fresh attach needs. */
const ATTACH_REPLAY_BYTES = 60_000;
const OSC52_PREFIX = "\x1b]52;";
const OSC52_MAX_BYTES = 1_000_000;
const OSC52_CARRY_MAX_BYTES = OSC52_MAX_BYTES + 4096;
const TERMINAL_PASSTHROUGH_MAX_BYTES = 5_000_000;
const TERMINAL_PASSTHROUGH_CARRY_MAX_BYTES = TERMINAL_PASSTHROUGH_MAX_BYTES + 4096;
const KITTY_IMAGE_PREFIX = "\x1b_G";
const ITERM2_FILE_PREFIX = "\x1b]1337;File=";

interface XtermParserLike {
	registerCsiHandler(opts: { prefix: string; final: string }, cb: (params: (number | number[])[]) => boolean): { dispose(): void };
}

interface XtermLike {
	write(data: string, cb?: () => void): void;
	resize(cols: number, rows: number): void;
	// Current parser geometry (@xterm/headless Terminal.cols/rows): the #312
	// hydrate gate reads them to skip a no-op resize to the component target.
	readonly cols: number;
	readonly rows: number;
	parser?: XtermParserLike;
	dispose?(): void;
	// Full buffer wipe (@xterm/headless Terminal.reset): the attach client's
	// "empty/resnapshot → UI resets its buffer" contract (phase 4, F3).
	reset(): void;
	buffer: {
		active: {
			baseY: number;
			// "normal" | "alternate" (@xterm/headless IBuffer.type): an alternate
			// buffer keeps no scrollback, which is what routes the fullscreen wheel
			// to the child instead of the attach's own viewport (issue #185).
			type: string;
			cursorX?: number;
			cursorY?: number;
			length: number;
			getLine(index: number): BufferLineLike | undefined;
			getNullCell(): BufferCellLike;
		};
	};
	_core?: {
		coreService?: { isCursorHidden?: boolean };
		_oscLinkService?: {
			getLinkData?: (id: number) => { uri?: string } | undefined;
			_dataByLinkId?: Map<number, { data?: { uri?: string } }>;
		};
	};
}

interface BufferLineLike {
	length: number;
	getCell(x: number, cell?: BufferCellLike): BufferCellLike | undefined;
	translateToString(trimRight?: boolean): string;
}

interface BufferCellLike {
	getWidth(): number;
	getChars(): string;
	hasExtendedAttrs(): number;
	extended?: { urlId?: number; _urlId?: number };
	getFgColor(): number;
	getBgColor(): number;
	isFgRGB(): boolean;
	isBgRGB(): boolean;
	isFgPalette(): boolean;
	isBgPalette(): boolean;
	isFgDefault(): boolean;
	isBgDefault(): boolean;
	isBold(): number;
	isItalic(): number;
	isDim(): number;
	isUnderline(): number;
	isBlink(): number;
	isInverse(): number;
	isInvisible(): number;
	isStrikethrough(): number;
	isOverline(): number;
}

interface CommittedRow { cells: SnapshotLine; kittyPrefix: string; }

interface CommittedView {
	identity: {
		connectionToken: number;
		baselineToken: number;
		generation: string;
		parser: XtermLike;
		geometryRevision: number;
		targetCols: number;
		targetRows: number;
		closed: boolean;
	};
	start: number;
	end: number;
	rows: CommittedRow[];
	cursor: { row: number; col: number } | null;
	cursorHidden: boolean;
	viewportTop: number | null;
	proofSeq: number | null;
	/** Issue #284 §3.1 predicate 7 facts, recorded at commit: which path
	 *  captured the grid, the grid's ACTUAL dimensions (the parser size at
	 *  commit — the readiness assembly must never re-read the current target
	 *  here), and the locally closed completeness classification. */
	source: "snapshot" | "sync-close";
	sourceCols: number;
	sourceRows: number;
	contentKind: "complete" | "unknown";
}

/** Primitive cell snapshot used by committed rendering and interactions. */
class SnapshotCell implements BufferCellLike {
	private constructor(
		private readonly charsValue: string,
		private readonly widthValue: number,
		private readonly attrs: {
			bold: number; dim: number; italic: number; underline: number; blink: number; inverse: number;
			invisible: number; strikethrough: number; overline: number;
			fgRGB: boolean; fgPalette: boolean; fg: number;
			bgRGB: boolean; bgPalette: boolean; bg: number;
		},
		private readonly uriValue: string,
	) {
		this.extended = this.uriValue ? { urlId: 1, _urlId: 1 } : undefined;
	}
	static empty(): SnapshotCell {
		return new SnapshotCell("", 0, {
			bold: 0, dim: 0, italic: 0, underline: 0, blink: 0, inverse: 0,
			invisible: 0, strikethrough: 0, overline: 0,
			fgRGB: false, fgPalette: false, fg: -1, bgRGB: false, bgPalette: false, bg: -1,
		}, "");
	}
	static fromBufferCell(cell: BufferCellLike, uri: string): SnapshotCell {
		return new SnapshotCell(cell.getChars(), cell.getWidth(), {
			bold: cell.isBold(), dim: cell.isDim(), italic: cell.isItalic(), underline: cell.isUnderline(),
			blink: cell.isBlink(), inverse: cell.isInverse(), invisible: cell.isInvisible(),
			strikethrough: cell.isStrikethrough(), overline: cell.isOverline(),
			fgRGB: cell.isFgRGB(), fgPalette: cell.isFgPalette(), fg: cell.getFgColor(),
			bgRGB: cell.isBgRGB(), bgPalette: cell.isBgPalette(), bg: cell.getBgColor(),
		}, uri);
	}
	getWidth(): number { return this.widthValue; }
	getChars(): string { return this.charsValue; }
	hasExtendedAttrs(): number { return this.uriValue ? 1 : 0; }
	extended?: { urlId?: number; _urlId?: number };
	getFgColor(): number { return this.attrs.fg; }
	getBgColor(): number { return this.attrs.bg; }
	isFgRGB(): boolean { return this.attrs.fgRGB; }
	isBgRGB(): boolean { return this.attrs.bgRGB; }
	isFgPalette(): boolean { return this.attrs.fgPalette; }
	isBgPalette(): boolean { return this.attrs.bgPalette; }
	isFgDefault(): boolean { return !this.attrs.fgRGB && !this.attrs.fgPalette; }
	isBgDefault(): boolean { return !this.attrs.bgRGB && !this.attrs.bgPalette; }
	isBold(): number { return this.attrs.bold; }
	isItalic(): number { return this.attrs.italic; }
	isDim(): number { return this.attrs.dim; }
	isUnderline(): number { return this.attrs.underline; }
	isBlink(): number { return this.attrs.blink; }
	isInverse(): number { return this.attrs.inverse; }
	isInvisible(): number { return this.attrs.invisible; }
	isStrikethrough(): number { return this.attrs.strikethrough; }
	isOverline(): number { return this.attrs.overline; }
	osc8Uri(): string { return this.uriValue; }
}

class SnapshotLine implements BufferLineLike {
	constructor(readonly cells: SnapshotCell[]) {}
	get length(): number { return this.cells.length; }
	getCell(x: number): BufferCellLike | undefined { return this.cells[x]; }
	translateToString(trimRight = false): string {
		const text = this.cells.map((cell) => cell.getChars() || " ").join("");
		return trimRight ? text.replace(/\s+$/u, "") : text;
	}
}

type MousePoint = { line: number; col: number };
type ScreenCell = { row: number; col: number };
/** Issue #278: one ownership-adapter transition (attach-screen-owner.mjs). */
type AttachScreenOwnerTransition = {
	previous: { syncOpen: boolean; externalOutputActive: boolean };
	current: { syncOpen: boolean; externalOutputActive: boolean };
	syncOpenMarker: boolean;
	syncCloseMarker: boolean;
};
/** Issue #187: `screenAnchor` is the RAW reported cell of the press; the drag/click
 * decision compares it against the release cell, because buffer coordinates drift
 * while the session streams. Absent on word selections (they are created on release). */
type MouseSelection = { anchor: MousePoint; focus: MousePoint; screenAnchor?: ScreenCell };
type NormalizedSelection = { start: MousePoint; end: MousePoint };

type AttachSocket = {
	on(event: string, listener: (...args: any[]) => void): AttachSocket;
	once(event: string, listener: (...args: any[]) => void): AttachSocket;
	write(data: string): unknown;
	destroy(): unknown;
	end?(): unknown;
	/** Present on the local net.Socket; remote transports emit already-decoded text frames. */
	setEncoding?(encoding: "utf8"): AttachSocket;
};

export class PtyAttachComponent implements Component {
	private socket: AttachSocket | null = null;
	private connected = false;
	private closed = false;
	private status = "connecting";
	/** Issue #147: in-place delete confirm is armed (first ctrl+x). */
	private confirmArmed = false;
	private parserBuffer = "";
	private retryTimer: ReturnType<typeof setTimeout> | null = null;
	private loadingTimer: ReturnType<typeof setInterval> | null = null;
	private mouseRefreshTimers: Array<ReturnType<typeof setTimeout>> = [];
	// Shrink-and-hold jiggle protocol (issue #25): on attach we resize the child to
	// (cols-1, rows-1) and hold it there until the child emits a full clear
	// (\x1b[2J) — any render the child makes while held sees a width delta and
	// must fullRender, so boot-storm coalescing of ±1 pulses can no longer
	// produce a net-zero change. The controller restores the original size on
	// clear / first TUI frame (re-arm) / no-frame 6s guard / budget exhaustion /
	// close / external resize (guards G1-G5, see controller module).
	private readonly jiggleRetry = createJiggleRetryController({
		sendResize: (cols, rows) => this.sendResize(cols, rows),
		setTimeoutFn: (fn, ms) => {
			const t = setTimeout(fn, ms);
			t.unref?.();
			return t;
		},
		clearTimeoutFn: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
	});
	// Snapshot+subscribe attach client (issue #91 phase 4, D2). Created ONCE —
	// reconnects re-point send at the CURRENT socket (this.send routes through
	// this.socket) and resume from the applied cursor; wiring shape per the
	// verified reference in test/terminal-snapshot.integration.test.mjs
	// (wireClient). AGENT_BOARD_TERMINAL_SNAPSHOT=0 forces the legacy path
	// (escape hatch + deterministic legacy tests).
	private readonly attachClient = createTerminalAttachClient({
		send: (msg) => this.send(msg),
		emit: (event, payload) => this.handleAttachEvent(event, payload),
	});
	/** Decided attach path: "undecided" until the probe resolves (snapshot
	 * begin → protocol; probe timeout / version mismatch → legacy). Gates
	 * jiggle arming and probe-vs-cursor reconnects. */
	private attachMode: "undecided" | "protocol" | "legacy" = "undecided";
	private osc52Carry = "";
	private passthroughCarry = "";
	private oscQueryCarry = "";
	// Issue #170: inbound reply fragments (device attributes, kitty flags, cell
	// size, DCS) are swallowed, and color replies are forwarded as one whole
	// sequence instead of leaking into the child as garbage. Null when
	// AGENT_BOARD_REPLY_GUARD=0 — the pre-#170 passthrough is the escape hatch.
	private readonly replyGuard: ReturnType<typeof createReplyGuard> | null;
	private replyGuardTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly connectStartedAt = Date.now();
	// Set once the first socket connect succeeds; drives the reconnect give-up
	// policy (short window after a live session dies, long window during cold
	// host start — see pty-attach-reconnect.mjs).
	private everConnected = false;
	// Timestamp of the first disconnect that started the current reconnect
	// cycle; reset on every successful (re)connect.
	private disconnectedAt: number | null = null;
	// Lines scrolled per mouse-wheel notch on the legacy (regular-mode) raw-SGR path,
	// configurable via $AGENT_BOARD_WHEEL_LINES. The fullscreen handleMouse path uses
	// the TUI's wheelDelta instead, which is already accelerated and line-quantified.
	private readonly mouseWheelLines = resolveWheelLines();
	/** Current local parser. Replaced atomically at an accepted snapshotReady. */
	private term: XtermLike;
	private kittyImages: ReturnType<typeof createPtyKittyImages> | null;
	/** Monotonic identity axes: one per accepted socket / authoritative baseline / parser. */
	private connectionToken = 0;
	private baselineToken = 0;
	private parserEpoch = 1;
	private parserObservers: Array<{ dispose(): void }> = [];
	private parserObservationSupported = true;
	private replacementFailureCount = 0;
	private parserSyncOpen = false;
	private parserObserverEvents = 0;
	/** Issue #278: true while an external editor (Ctrl+G Nvim) owns the child screen. */
	private externalOutputActive = false;
	/** Set when an ownership transition arrived while an authoritative frame was
	 *  hydrating: the frame's own wrapper sync window must not clear external
	 *  ownership, so the adapter is re-synced from component state once the
	 *  hydration write completes (design D7: suspend, then preserve). */
	private screenOwnerResyncPending = false;
	private collectingConnectionToken = 0;
	private collectingBaselineToken = 0;
	private collectingParserEpoch = 0;
	/** Distinct facts; none of these is presentation truth in this stage. */
	private protocolBaselineState: "unverified" | "valid-empty" | "valid-content" = "unverified";
	private localHydrationState: "idle" | "hydrating" | "complete" | "failed" = "idle";
	private publishabilityState: "wait" | "unknown" | "ready" = "wait";
	private firstAttachSideEffectsApplied = false;
	private latestViewProof: unknown = null;
	private viewProofRecords: unknown[] = [];
	private viewProofRecordCount = 0;
	/** Identity captured when the current proof/coverage was received. */
	private viewProofIdentity: ReturnType<PtyAttachComponent["currentViewIdentity"]> | null = null;
	/** Local geometry revision: incremented once per real differing-size transition. */
	private geometryRevision = 0;
	/** Runner frame-witness geometry revision expected on F proofs (issue #357).
	 *  Tracks local resizes and reconciles authoritatively from hello/cmdAck
	 *  without mutating the monotonic local view-identity geometryRevision. */
	private runnerGeometryRevision = 0;
	private resizeIntentRequired = false;
	private resizeIntentSatisfied = false;
	/** Issue #294: seq of the F record that proved the current intent (gate
	 *  freshness fact: the evidence must not postdate the covered window). */
	private resizeIntentProofSeq: number | null = null;
	private resizeIntentId = 0;
	/** Issue #312: geometry advertised by the current snapshot_begin (what its
	 *  frame was synthesized for); null once the snapshot is consumed. */
	private collectingBeginSize: { cols: number; rows: number } | null = null;
	/** Issue #312: the resize the authoritative write callback must apply after
	 *  the frame parsed (begin ≠ target), or null when the frame fits. */
	private hydrateResizeTo: { cols: number; rows: number } | null = null;
	/** Issue #316: the current snapshot overflowed at its own geometry; the
	 *  commit stays skipped for this parser. Reset per parser on replacement. */
	private hydrateOverflowSkip = false;
	/** Issue #316: this parser's overflow reached the resync cap (the retry
	 *  overflowed too), so no further recovery is queued for it. Reset on
	 *  replacement. */
	private hydrateOverflowCapped = false;
	/** Issue #316: the initial attach's hard deadline expired. A stable fact set
	 *  once by handleAttachHardTimeout and never rewritten by hello/status or a
	 *  later settle, so the recovery status cannot misread mutable readiness. */
	private initialAttachHardDeadlineExpired = false;
	/** Issue #312: hydrate-overflow resyncs issued on the current connection. */
	private hydrateOverflowResyncs = 0;
	/** Issue #312: the resize intent opened while no committed view existed;
	 *  the next drained write callback commits (commit-on-open). */
	private commitOnOpenPending = false;
	/** Issue #312: the connection that supplied the bytes the current parser
	 *  holds (set in replaceParser). A degraded commit must belong to the
	 *  connection whose bytes the parser holds — after a reconnect the retained
	 *  parser's content is the OLD connection's and must not be republished
	 *  under the new identity. */
	private parserConnectionToken = 0;
	/** Issue #312: per-intent degraded deadline (see noteGeometryIntent). */
	private commitGateDeadlineElapsed = false;
	private commitGateDeadlineTimer: unknown = null;
	/** Issue #312 C4: one `commit_gate_blocked` diagnostic per gate window;
	 *  reset when the gate closes (noteGeometryIntent) and when it opens
	 *  (noteCommitGateOpened). A rate limit on parserObserverEvents could
	 *  suppress the only blocked commit of a window. */
	private commitGateBlockedEmitted = false;
	/** Issue #312 C4: the geometry revision that was current when the attach
	 *  budget expired; scopes the budget's gate override to that intent. */
	private budgetElapsedRevision: number | null = null;
	private pendingEarlySyncTarget: string | null = null;
	/** Protocol transition facts; timers may mark expiry but never publish. */
	private deadlineState: "pending" | "expired" = "pending";
	private notReadyReason: string | null = null;
	private parserWritesInFlight = 0;
	private readonly attachStartedAt: number;
	private readonly viewProofTrailing = createSafeTrailingClassifier();
	private recentProtocolOutput: Array<{ seq: number; data: string }> = [];
	private proofResyncRequested = false;
	/** Issue #376: whether this attach opts into the retired frame-witness path. */
	private readonly useFrameWitness: boolean;
	/** Issue #376: default local-sync protocol readiness state (when !useFrameWitness). */
	private localResizePending = false;
	private localLiveOutputParsed = false;
	private localLiveSyncClosed = false;
	private localLiveNonSyncSettled = false;
	private localHardTimeoutElapsed = false;
	private localHardTimeoutTimer: unknown = null;
	private localNonSyncSettleTimer: unknown = null;
	/** Runner-reported reporter capability. Without it the attach keeps the
	 *  accepted legacy deadline path (old/no-reporter hosts are not stranded). */
	private frameWitnessAvailable = false;
	/** Issue #284 latch layer (spec §3.3/I6): set once when frameWitnessAvailable
	 *  first becomes true during THIS attach. Capability loss never clears it —
	 *  the attach stays on the committed presentation path (no legacy deadline
	 *  restore) until detach/dispose; same-component reconnects and view-layer
	 *  invalidations (resnapshot/reset/baseline change) leave it alone. */
	private witnessLatched = false;
	/** Issue #284 failure-fact layer (spec §3.1.1/I6): the baseline token an
	 *  unrecovered invalid proof classification was recorded on. The effective
	 *  sticky state is (token === baselineToken). Recovery is PUBLISH-ONLY: a
	 *  covered classification alone never clears it, because coverage is
	 *  established before the full-view policy validates
	 *  sequence/metadata/geometry/intent/identity — a wrong-geometry F would
	 *  otherwise wash the sticky fact and re-open the degraded path. Only
	 *  evaluateAttachReady's policy "publish" on the current baseline/identity
	 *  (or a new baseline identity via replaceParser at an accepted
	 *  snapshotReady, which rebinds it) clears/rebinds it. Capability loss —
	 *  which nulls latestViewProof — deliberately keeps it. */
	private proofInvalidatedBaselineToken: number | null = null;
	/** Issue #288 D1/I8 hard-dominance latch: the baseline token a HARD invalid
	 *  family classification (classifyProofInvalidFamily === "hard") latched
	 *  on; the effective state is (token === baselineToken), exactly like the
	 *  sticky failure fact. Hard dominance: once latched, later trailing
	 *  shapes, other non-covered shapes, capability loss, S records, and
	 *  missing proofs NEVER clear it — the cap floor stays closed for this
	 *  baseline. Cleared only where the sticky fact clears: the policy PUBLISH
	 *  branch (a fully valid F) or a baseline identity change (replaceParser
	 *  increments baselineToken, so the stale binding goes inactive). The
	 *  cap-floor publish-degraded deliberately does NOT clear it (I7). */
	private proofHardInvalidatedThisBaseline: number | null = null;
	/** Last §3.1.1 classification assembled for the policy (diagnostics/readout). */
	private lastProofStatus: "none" | "missing" | "invalid" | "covered" | null = null;
	/** Sticky-state twin of the classification (diagnostics/readout): mirrors
	 *  the POST-update sticky state — (proofInvalidatedBaselineToken ===
	 *  baselineToken) AFTER the classification applied its binding change, so
	 *  the invalidation (false→true) and publish recovery (true→false)
	 *  transitions are both visible to settle readouts. */
	private lastProofStickyInvalid = false;
	/** Issue #284 §3.4: which path settled this attach; null while still
	 *  waiting (the wait reason stays in notReadyReason, semantics unchanged). */
	private readyReason: AttachReadyReason | null = null;
	/** Last complete modern projection installed at a real ?2026l boundary. */
	private committedView: CommittedView | null = null;
	/** Display-only same-generation/geometry recovery view; never readiness. */
	private recoveryView: CommittedView | null = null;
	private recoveryGeneration: string | null = null;
	private currentWireGeneration: string | null = null;
	private emptyResetPending = false;
	private attachWaitToken = 0;
	private cols = 120;
	private rows = 24;
	// Absolute buffer line shown at the top of the viewport. null means follow bottom.
	private viewportTop: number | null = null;
	// Issue #205: buffer line below which every row is pseudo scrollback that
	// hydrating a snapshot frame into this (smaller) terminal manufactured. Only
	// rows above it may answer a local wheel notch; the rest is forwarded.
	private historyFloor = 0;
	// Runtime desync backstop state (issue #11): last socket-output timestamp,
	// last heal timestamp, the probe timer, and an injectable clock for tests.
	private lastOutputAt = 0;
	private lastHealAt = 0;
	private desyncProbeTimer: ReturnType<typeof setInterval> | null = null;
	/** Injectable clock for desync gating (tests override this). */
	private nowFn: () => number = () => Date.now();
	/** Issue #284: attach-lifecycle clock (deadlines + attach timers). */
	private readonly clock: AttachClock;
	private selection: MouseSelection | null = null;
	/** Issue #172/#174/#258: the shared settle core owns the gesture serial, the
	 * deferral and the closed gate; attach supplies only the X11 PRIMARY mirror. */
	private readonly selectionSettler: ReturnType<typeof createFullscreenSelectionSettler>;
	private selectionDragging = false;
	private selectionAutoScrollTimer: ReturnType<typeof setInterval> | null = null;
	private selectionAutoScrollLines = 0;
	private selectionAutoScrollMouse: { row: number; col: number } | null = null;
	private pendingClickTimer: ReturnType<typeof setTimeout> | null = null;
	private lastClickPoint: MousePoint | null = null;
	private lastClickAt = 0;
	/** Authoritative editor emptiness pushed by the child Pi extension via the
	 * control socket (issue #68). null = unknown — forward conservatively
	 * (spec §D1); only true detaches. */
	private editorEmpty: boolean | null = null;
	// Whether any PTY output (live or replayed) has been shown yet. Until then we paint a
	// loading banner instead of an empty buffer so a slow (cold) host start doesn't leave
	// the previous screen visible.
	private receivedOutput = false;
	// Attach transition: hold the loading banner until the screen-log replay and the
	// initial resize-jiggle redraws settle, so attach never visibly scrolls/flashes the
	// buffer. `receivedOutput` tracks buffer content; `attaching` gates whether we paint it.
	private attaching = true;
	private attachSettleTimer: unknown = null;
	private attachHardTimeout: unknown = null;
	// Issue #284 recovery budget: armed ONCE per attach lifetime at the first
	// startAttachSettle entry (deadline = attachStartedAt + 250ms). Reconnect
	// re-entry must never re-arm or extend it (I5). The callback is fenced by
	// the attach lifetime itself — attaching && !closed && budgetArmed — NOT by
	// attachWaitToken: that token increments on every startAttachSettle re-entry
	// and would permanently invalidate the armed callback after a reconnect
	// (spec §3.2 fence lifecycle). Stale-connection views stay blocked by the
	// identity fence (I3) instead.
	private attachRecoveryBudgetTimer: unknown = null;
	private budgetArmed = false;
	/** Issue #288 D2: which wait phases already recorded their wait diagnostic
	 *  — single-shot per phase per attach (the budgetArmed fence pattern). */
	private attachWaitDiagnosticEmitted: { budget: boolean; cap: boolean } = { budget: false, cap: false };
	/** Timer fact only: the budget deadline passed while this attach was still
	 *  waiting. Publishing on it is the policy's decision (T6 wiring), never the
	 *  timer's. */
	private budgetElapsed = false;
	// Last scheme delivered to the child at settle (issue #161). Starts null:
	// null never matches the duplicate check, so a timeout-then-late sequence
	// still delivers. Single-shot per attach — settle runs at most once.
	private sentScheme: TerminalColorScheme | null = null;
	// Pi enables bracketed paste AFTER entering raw mode and disables it at
	// shutdown. Only current runner output/snapshots may establish readiness;
	// the screen.log warm-start can belong to a previous child incarnation.
	private childInputReady = false;
	private childInputModeCarry = "";
	private pendingSchemeReport: { scheme: TerminalColorScheme; api?: "colors" | "background" | "none"; late?: boolean } | null = null;
	// Issue #392: deferred CSI 6 cell-size report awaiting child raw-mode readiness.
	private pendingCellSizeReport: { report: string; widthPx: number; heightPx: number } | null = null;
	// Issue #128 D2: unsubscriber for the color-scheme bridge registered at
	// attach settle; nulled on every terminal path so the TUI never keeps a
	// listener pointing at a dead attach surface.
	private colorSchemeBridgeUnsubscribe: (() => void) | null = null;
	private gracefulSocketCloseTimer: ReturnType<typeof setTimeout> | null = null;
	// Force a single full-clear on the first paint so the prior session/dashboard can't
	// ghost behind this overlay; every later paint uses the TUI's coalesced, throttled,
	// differential renderer so wheel/output bursts don't each trigger a full repaint.
	private firstPaint = true;
	// Coalesce live PTY output repaints to ~25fps. node-pty splits one child-TUI update
	// into many small chunks; painting after each chunk would drive the outer TUI to its
	// frame cap and expose intermediate frames (visible as flicker on a busy session).
	private readonly outputRenderScheduler = createAttachOutputRenderScheduler(() => this.scheduleRender());
	// Fold pi-tui's post-frame cursor-park writes back into the frame's sync block so the
	// terminal reports one stable IME cursor rect per frame instead of two (issue #28).
	// Never active when AGENT_BOARD_IME_FIX=0; no-op passthrough if pi-tui changes shape.
	private readonly imeCoalesceUninstall: (() => void) | null;

	constructor(
		private readonly tui: TUI,
		private readonly theme: ThemeLike,
		_keybindings: KeybindingsManager,
		private readonly done: (result: PtyAttachResult) => void,
		private readonly opts: PtyAttachOptions,
	) {
		// Issue #284 clock seam: assigned from the constructor parameter (not a
		// field initializer) so it is set regardless of the loader's field-init
		// semantics, before any attach-lifecycle deadline is computed. Output
		// timestamps (nowFn) follow the injected clock too, so legacy deadline
		// math never mixes virtual and wall time.
		this.clock = opts.clock ?? hostAttachClock;
		this.useFrameWitness = opts.useFrameWitness ?? isFrameWitnessEnabled(process.env);
		this.attachStartedAt = this.clock.now();
		if (opts.clock) this.nowFn = opts.clock.now;
		this.selectionSettler = createFullscreenSelectionSettler({
			host: this.tui as FullscreenSelectionHost,
			mirror: (text) => this.writePrimarySelection(text),
			repaint: () => this.scheduleRender(),
			shouldSettle: () => !this.closed,
		});
		const size = this.currentSize();
		this.cols = size.cols;
		this.rows = size.rows;
		// Assigned in the body (not as a field initializer) so it runs after the `tui`
		// parameter property is set regardless of the TS loader's field-init semantics.
		this.imeCoalesceUninstall = installImeCursorCoalesce(this.tui);
		this.term = new Terminal({ cols: this.cols, rows: this.rows, scrollback: 2000, allowProposedApi: true });
		this.kittyImages = process.env.AGENT_BOARD_FORWARD_IMAGES !== "0"
			? createPtyKittyImages(this.term, () => { this.historyFloor = 0; })
			: null;
		this.parserObservers = this.installParserObservers(this.term, this.parserEpoch);
		this.parserObservationSupported = this.parserObservers.length > 0;
		if (!this.parserObservationSupported) this.attachClient.forceLegacy("parser_observation_unavailable");
		// Keep mouse reporting enabled by default so wheel scrolling and local drag-to-copy
		// selection can coexist inside the attach surface. Set AGENT_BOARD_ATTACH_MOUSE=0
		// to fall back to terminal-native selection only.
		this.disableMouseScroll();
		this.enableMouseScroll();
		this.refreshMouseScrollMode();
		this.assertFullscreenMouseMode();
		this.replayScreenLog();
		this.replyGuard = isReplyGuardEnabled(process.env.AGENT_BOARD_REPLY_GUARD) ? createReplyGuard() : null;
		this.connect();
		this.startLoadingTicker();
		// Paint immediately (forced once) so the loading banner replaces the previous
		// surface the instant we attach, rather than after the first reconnect tick.
		this.scheduleRender();
	}

	handleInput(data: string): void {
		// Issue #189: dispatch per segment instead of all-or-nothing. A read that mixes mouse
		// reports with other bytes used to fall through to the keyboard branch as a whole: the
		// gesture was dropped, an in-progress selection cleared, the viewport reset, and the raw
		// mouse bytes forwarded into the hosted session as typed input.
		//
		// Issue #170/#194 composition: the inbound reply guard runs per non-mouse segment, so a
		// recognized report segment can never absorb keys that arrived in the same read — the
		// coalescing case #189 exists for (a still-fragmented head keeps the bounded #194
		// absorption: 64 bytes / 250ms, kill-switchable). The guard's decision wins for complete
		// protocol replies (dropped) and colour replies (forwarded as one whole sequence);
		// whatever it passes falls through to the kind-based dispatch below.
		for (const segment of splitAttachInput(data)) {
			if (segment.kind === "mouse") {
				// Issue #147: a mouse gesture on either channel cancels the armed
				// delete confirm — it is real user intent, unlike a terminal report.
				this.clearConfirmArmed();
				this.handleMouseInputChunk(segment.events);
			} else if (!this.consumeByReplyGuard(segment.data)) {
				if (segment.kind === "report") this.send({ type: "input", data: segment.data });
				else this.handleKeyInput(segment.data);
			}
			// A detach/close inside a segment must stop the rest of this read.
			if (this.closed) return;
		}
	}

	/** Issue #170/#194: feed one non-mouse segment through the inbound reply guard. Returns true
	 * when the guard took the segment — a complete protocol reply is dropped, a colour reply is
	 * forwarded as one whole sequence — and false when the caller should handle it. */
	private consumeByReplyGuard(data: string): boolean {
		const guard = this.replyGuard;
		if (!guard) return false;
		const decision = guard.feed(data, this.nowFn());
		if (guard.pendingSince() !== null) this.armReplyGuardTimer();
		if (decision.action === "forward") {
			// Color replies only work for the child's parsers as one sequence.
			this.send({ type: "input", data: decision.data });
			return true;
		}
		return decision.action === "swallow";
	}

	/** Keyboard branch of `handleInput` (issue #189: one segment of the read at a time). Terminal
	 * *reports* never reach the key branches: a report the reply guard does not own is forwarded
	 * by `handleInput` without touching the selection or the viewport, because it carries no user
	 * intent (focus events, query replies). */
	private handleKeyInput(data: string): void {
		// Issue #147: in-place delete gesture. The resolver is pure and never
		// reads connection state, so the gesture works even while the host is
		// down. cancel falls through so input is never swallowed.
		const deleteKey = resolveAttachDeleteKey({ confirmArmed: this.confirmArmed }, data);
		this.confirmArmed = deleteKey.confirmArmed;
		if (deleteKey.action === "arm") {
			this.scheduleRender();
			return;
		}
		if (deleteKey.action === "confirm") {
			// Teardown first — same shape as detach() minus the control frame:
			// close(true) restores a held PTY (G3, issue #42) and gracefully
			// ends the socket; the consumer archives and the host is terminated,
			// so no detach packet is sent. done() before archive so the host's
			// death is never rendered here.
			this.close(true);
			this.done({ action: "delete" });
			return;
		}
		if (deleteKey.action === "cancel-swallow") {
			this.scheduleRender();
			return;
		}
		if (deleteKey.action === "cancel") this.scheduleRender();
		if (matchesKey(data, Key.pageUp)) {
			this.clearPendingClick();
			this.clearSelection();
			if (this.tryScrollBy(this.pageSize())) return;
			this.send({ type: "input", data });
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.clearPendingClick();
			this.clearSelection();
			if (this.tryScrollBy(-this.pageSize())) return;
			this.send({ type: "input", data });
			return;
		}
		if (matchesKey(data, Key.home)) {
			this.clearPendingClick();
			this.clearSelection();
			if (this.tryScrollToTop()) return;
			this.send({ type: "input", data });
			return;
		}
		if (matchesKey(data, Key.end)) {
			this.clearPendingClick();
			this.clearSelection();
			if (this.tryScrollToBottom()) return;
			this.send({ type: "input", data });
			return;
		}
		if (resolveAttachDetachChord(data)) {
			// Issue #266: unconditional detach chords — Ctrl+\ (raw 0x1c, #126),
			// Ctrl+← (#89) and Alt+H (vim h = left). Bare ← stays gated on the
			// pushed editor_state; a chord needs no gate. Rationale and the
			// encoding matrix live in src/core/attach-detach.mjs.
			this.detach();
			return;
		}
		if (matchesKey(data, Key.left)) {
			// While the socket is down the key can never reach the child, so
			// escape unconditionally — the view must always be exitable, even
			// after the host crashes mid-output (issue #48). Note: ctrl+] is NOT
			// a detach key — it passes through to Pi (tui.editor.jumpForward).
			// Issue #91 Phase 6 (spec §D1): the gate reads ONLY the pushed
			// editorEmpty side channel — true detaches; false and null (child
			// extension missing, hello not yet arrived, old runner) forward via
			// the explicit conservative policy. The old terminal-buffer
			// heuristics are deleted for good: rendered bytes carry no
			// input-buffer semantics, so that chain guessed at a fact it
			// could not know (issues #42/#66/#69/#103). Escape without a pushed
			// state is Ctrl+← (issue #89), never a buffer guess.
			if (shouldEscapeAttach(this.connected, this.editorEmpty === true)) {
				this.detach();
				return;
			}
			this.clearPendingClick();
			this.clearSelection();
			this.scrollToBottom();
			this.send({ type: "input", data });
			return;
		}
		this.clearPendingClick();
		this.clearSelection();
		this.scrollToBottom();
		this.send({ type: "input", data });
	}

	/** Issue #167: fullscreen TUI (pi ≥1.0) consumes raw SGR mouse sequences in
	 * TuiAltScreen and delivers normalized events to overlays here instead — the
	 * legacy handleInput mouse path never runs in that mode. This handler owns the
	 * wheel and the middle-click paste; every other event returns undefined so pi's
	 * own fullscreen selection keeps working. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Issue #147: clear the armed delete confirm on the fullscreen mouse
		// channel BEFORE any routing — wheel consumed locally, wheel forwarded to
		// the child (#185), selection mirror, and paste all count as "any other
		// key cancels", whether or not the event ends up consumed.
		this.clearConfirmArmed();
		// Issue #173 follow-up: the renderer's routeWheel() fallback only scrolls real
		// ScrollView components, while the attach viewport paints its own xterm
		// scrollback — so a wheel event returned unconsumed scrolls nothing and the
		// fullscreen wheel goes dead (regular mode is unaffected: it arrives as a raw
		// SGR sequence through handleInput instead). Consume it locally, honoring the
		// same kill switches as the legacy path, and fall through when scrolling is
		// disabled or the viewport cannot actually move.
		//
		// Issue #185: an alternate-screen child leaves that scrollback inert (an
		// alternate buffer keeps no history), so "local" routing can never move
		// there. Forward one synthesized SGR wheel report instead and let the child
		// scroll its own viewport — the same fallback PageUp/PageDown already use
		// when the local viewport cannot move.
		//
		// Issue #198: the buffer type alone cannot decide this. A real fullscreen
		// child sends `\x1b[?1049h` once at startup, so for any session older than
		// the 100 KB screen-log replay window (and with no alternate-screen state
		// in the snapshot DTO) this buffer reads `normal` while holding no
		// scrollback at all. The wheel must therefore forward whenever the local
		// viewport cannot actually move, not only when the type is known.
		const wheelLinesUp = wheelScrollLinesUp(event);
		if (wheelLinesUp !== 0) {
			const route = resolveAttachWheelRoute({
				bufferType: this.term.buffer.active.type,
				wheelLinesUp,
				mouseEnabled: this.mouseScrollEnabled(),
			});
			if (route === "none") return undefined;
			if (route === "local" && this.tryScrollBy(wheelLinesUp)) return { handled: true, render: false };
			// "child", or "local" with a viewport that cannot move. Consume only on
			// effect: when the runner socket is down the forward would be a silent
			// no-op (send() drops it), so hand the event back to pi instead of
			// swallowing it pointlessly.
			if (!this.socket || !this.connected) return undefined;
			this.clearPendingClick();
			this.clearSelection();
			this.forwardWheelToChild(wheelLinesUp, event);
			return { handled: true, render: false };
		}
		// Issue #195: cancel any pending first-click link open as soon as a new
		// left press starts (e.g. the second press of a double-click word selection).
		if (event.type === "press" && event.button === "left") {
			this.clearPendingClick();
		}
		// Issue #195: under pi >= 1.0 fullscreen TUI, TuiAltScreen dispatches a
		// `click` event only for stationary left-releases that were neither drags
		// nor already opened by TuiAltScreen's own OSC-8 openUrl handler. Resolve
		// plain-text URLs and OSC-8 targets here while leaving non-link clicks and
		// drags to fall through to pi's selection and copy-on-select pipeline.
		const linkClick = resolveFullscreenLinkClick(event);
		if (linkClick && this.canInteractWithTerminalBody()) {
			const point = this.mousePointForEvent(linkClick.row, linkClick.col, false);
			const target = point ? this.linkAtPoint(point) : null;
			if (point && target) {
				if (linkClick.immediate) {
					this.clearPendingClick();
					(this.opts.openExternal ?? openExternalTarget)(target);
				} else {
					this.schedulePendingClick(point);
				}
				return { handled: true, render: false };
			}
		}
		const nativePasteEnabled = process.env.AGENT_BOARD_ATTACH_NATIVE_PASTE !== "0";
		// Issue #172 + #258: observe the gesture; the shared settler owns the
		// serial guard, the deferral and the lifecycle gate.
		this.selectionSettler.observeMouse(event);
		if (isFullscreenSelectionEnd(event)) return undefined;
		const action = resolveAttachMouseAction(event, { nativePasteEnabled });
		if (action !== "paste-primary") return undefined;
		this.clearPendingClick();
		this.clearSelection();
		this.pastePrimarySelection();
		return { handled: true, render: false };
	}

	render(width: number): string[] {
		if (this.closed) return [];
		this.resizeIfNeeded(width);
		const height = this.tui.terminal?.rows ?? 24;
		const bodyHeight = Math.max(1, height - 2);
		let body: string[];
		if (this.showHydrateOverflowRecovery()) {
			// Issue #316: choose the recovery surface before the normal raw/committed
			// branch and the empty-reset blank branch. The most recent eligible
			// same-generation view may still be shown while recovery runs; otherwise
			// paint the recovery state in the body.
			if (!this.emptyResetPending && this.recoveryViewValid()) {
				body = this.projectCommitted(bodyHeight).lines;
				while (body.length < bodyHeight) body.unshift("");
			} else {
				body = this.renderHydrateOverflowRecovery(bodyHeight, width);
			}
		} else if (this.modernCommittedMode() && this.emptyResetPending) {
			body = Array.from({ length: bodyHeight }, () => "");
		} else if (!this.attaching && this.receivedOutput) {
			const projected = this.project(bodyHeight);
			body = projected.lines;
			while (body.length < bodyHeight) body.unshift("");
		} else {
			body = this.renderLoading(bodyHeight, width);
		}
		const hostLabel = this.opts.remoteHostLabel?.trim() || "";
		const baseTitle = hostLabel ? `[${hostLabel}] ${this.opts.title}` : this.opts.title;
		const headerTitle = this.opts.prLabel ? `${baseTitle} · ${this.opts.prLabel}` : baseTitle;
		const status = this.hydrateOverflowStatus() ?? this.status;
		const header = this.confirmArmed
			? this.theme.fg("accent", this.theme.bold(` Delete "${truncateToWidth(this.opts.title, 24, "")}"? `)) +
			  this.theme.fg("muted", "y confirms · any other key cancels")
			: this.theme.fg("accent", this.theme.bold(` ${headerTitle} `)) +
			  this.theme.fg("muted", `${status} · links · select+copy · Ctrl+←/Ctrl+\\/Alt+H detach`);
		return [clip(header, width), ...body.map((l) => clipTerminalLine(l, width)), this.theme.fg("dim", "─".repeat(width))];
	}

	/** Centered "loading" surface shown until the first PTY output paints the session. */
	private renderLoading(height: number, width: number): string[] {
		const elapsedMs = Date.now() - this.connectStartedAt;
		const spinner = this.closed ? "·" : SPINNER[Math.floor(elapsedMs / LOADING_TICK_MS) % SPINNER.length];
		const title = `${spinner} Loading "${this.opts.title}"…`;
		const detail = this.loadingDetail(Math.max(0, Math.round(elapsedMs / 1000)));
		const out: string[] = [];
		const top = Math.max(0, Math.floor((height - 3) / 2));
		for (let i = 0; i < top; i++) out.push("");
		out.push(center(this.theme.fg("accent", this.theme.bold(title)), width));
		out.push(center(this.theme.fg("muted", detail), width));
		out.push("");
		out.push(center(this.theme.fg("dim", "Ctrl+←/Ctrl+\\/Alt+H to detach"), width));
		while (out.length < height) out.push("");
		return out.slice(0, height);
	}

	private loadingDetail(elapsedSeconds: number): string {
		const hostLabel = this.opts.remoteHostLabel?.trim() || "";
		if (this.status === "attached") return "Attached · waiting for the session to render…";
		if (this.status.startsWith("error") || this.status === "host exited" || this.status === "host not reachable") return this.status;
		if (this.status === "disconnected") {
			return hostLabel
				? `Reconnecting to remote host (${hostLabel})… ${elapsedSeconds}s`
				: `Reconnecting to the session host… ${elapsedSeconds}s`;
		}
		return hostLabel
			? `Waking remote host (${hostLabel})… ${elapsedSeconds}s`
			: `Starting the session host… ${elapsedSeconds}s`;
	}

	/** Issue #316: whether recovery is beyond the single automatic retry. A capped
	 *  parser always is; otherwise the initial attach's hard deadline contributes
	 *  only while that attach is still pending, using a stable fact that a later
	 *  hello/status or settle cannot rewrite. */
	private hydrateOverflowRecoveryFailed(): boolean {
		return this.hydrateOverflowCapped || (this.attaching && this.initialAttachHardDeadlineExpired);
	}

	/** Issue #316: the header status for an overflowed parser. Derived from the
	 *  overflow facts only, so a later hello/status cannot overwrite it. */
	private hydrateOverflowStatus(): string | null {
		if (!this.showHydrateOverflowRecovery()) return null;
		return this.hydrateOverflowRecoveryFailed()
			? "Terminal snapshot recovery failed"
			: "Recovering terminal snapshot…";
	}

	/** Issue #316: the in-body recovery surface — a pending retry or a capped
	 *  overflow, both with the existing detach chord as the way to reattach. */
	private renderHydrateOverflowRecovery(height: number, width: number): string[] {
		const failed = this.hydrateOverflowRecoveryFailed();
		const title = failed ? "Terminal snapshot recovery failed" : "Recovering terminal snapshot…";
		const detail = failed ? "Reopen the session to reload the snapshot." : "Waiting for a fresh snapshot…";
		const out: string[] = [];
		const top = Math.max(0, Math.floor((height - 4) / 2));
		for (let i = 0; i < top; i++) out.push("");
		out.push(center(this.theme.fg("accent", this.theme.bold(title)), width));
		out.push(center(this.theme.fg("muted", detail), width));
		out.push("");
		out.push(center(this.theme.fg("dim", "Ctrl+←/Ctrl+\\/Alt+H to detach"), width));
		while (out.length < height) out.push("");
		return out.slice(0, height);
	}

	invalidate(): void {}

	dispose(): void {
		if (this.commitGateDeadlineTimer !== null) {
			this.clock.clear(this.commitGateDeadlineTimer);
			this.commitGateDeadlineTimer = null;
		}
		this.close();
	}

	private clearConfirmArmed(): void {
		if (!this.confirmArmed) return;
		this.confirmArmed = false;
		this.scheduleRender();
	}

	private detach(): void {
		if (this.commitGateDeadlineTimer !== null) {
			this.clock.clear(this.commitGateDeadlineTimer);
			this.commitGateDeadlineTimer = null;
		}
		// Restore a held PTY before ending the control socket. The runner closes
		// the socket immediately after receiving detach, so sending detach first
		// can drop the G3 restore resize (issue #42).
		this.jiggleRetry.restoreAndStop();
		// Phase 5 (D4): enveloped detach (correlated applied ack) with legacy
		// fallback; both reach the same runner detach handler.
		if (!this.attachClient.sendControl("detach")) {
			this.send({ type: "detach" });
		}
		this.close(true);
		this.done({ action: "detached" });
	}

	/** Install the component's public ?2026/?1049/?2004 observers; false return keeps xterm defaults.
	 *  Issue #278 / #366: the ownership adapter tracks ?2026 sync windows, synced
	 *  ?1049l exits, and ProcessTerminal.stop() ?2004l teardown so external editor
	 *  output can be projected live. */
	private installParserObservers(term: XtermLike, epoch: number, syncOpen = false): Array<{ dispose(): void }> {
		try {
			return installAttachScreenOwnerObservers(term, {
				initialState: createAttachScreenOwnerState(this.externalOutputActive, syncOpen),
				// The .mjs adapter infers an untyped default callback; the transition
				// handler below carries the exact shape (cast at this assignment only).
				onTransition: ((info: AttachScreenOwnerTransition) => {
					this.handleScreenOwnerTransition(term, epoch, info);
				}) as () => void,
			});
		} catch {
			return [];
		}
	}

	/** Apply one ownership-adapter transition to the component: sync-window
	 *  bookkeeping, interaction cleanup on an external-flag change, and the
	 *  committed-view commit at a real sync close. */
	private handleScreenOwnerTransition(term: XtermLike, epoch: number, { previous, current, syncOpenMarker, syncCloseMarker }: AttachScreenOwnerTransition): void {
		if (this.closed || this.term !== term || this.parserEpoch !== epoch) return;
		this.parserSyncOpen = current.syncOpen;
		if (syncOpenMarker || syncCloseMarker) this.parserObserverEvents += 1;
		if (current.externalOutputActive !== previous.externalOutputActive) {
			if (this.localHydrationState === "hydrating") {
				// Runner-synthesized hydration frames may emit ?2004l (modesSequence)
				// or wrap their content in a ?2026 window; neither is a real ownership
				// transition. Defer adapter resync until hydration completes.
				this.screenOwnerResyncPending = true;
			} else if (this.attachMode === "protocol") {
				this.externalOutputActive = current.externalOutputActive;
				this.resetExternalProjectionInteraction();
			}
			// Legacy and undecided modes: no adoption and no interaction cleanup —
			// pre-negotiation warm-start replay or raw-buffer output must not flip
			// protocol ownership or destroy selection/scroll state.
		}
		if (this.localSyncProtocolMode() && this.localHydrationState !== "hydrating") {
			if (syncOpenMarker) {
				this.clearLocalNonSyncSettleTimer();
				this.localLiveNonSyncSettled = false;
			}
			if (syncCloseMarker) {
				this.localLiveSyncClosed = true;
				this.clearLocalNonSyncSettleTimer();
				this.localLiveNonSyncSettled = false;
			}
		}
		if (syncCloseMarker) this.commitCommittedView(term, epoch, "sync-close");
	}

	/** Reinstall the ownership observers on the current parser after a hydration
	 *  window that suppressed frame-wrapper ownership transitions: the adapter
	 *  re-initializes from the component's preserved external ownership and
	 *  observed sync-window position; failure keeps the old observers. */
	private resyncScreenOwnerAdapter(term: XtermLike, epoch: number): void {
		const syncOpen = this.parserSyncOpen;
		const observers = this.installParserObservers(term, epoch, syncOpen);
		if (observers.length === 0) return;
		for (const observer of this.parserObservers) {
			try { observer.dispose(); } catch { /* best effort */ }
		}
		this.parserObservers = observers;
		this.parserSyncOpen = syncOpen;
	}

	/** Side-effect boundary for an external-ownership change: stale Pi interaction
	 *  geometry (viewport/selection/clicks) must not leak onto the external or
	 *  restored surface. Never sends input and never forces a parser read. */
	private resetExternalProjectionInteraction(): void {
		this.clearSelectionAutoScroll();
		this.clearPendingClick();
		this.selection = null;
		this.selectionDragging = false;
		this.lastClickPoint = null;
		this.lastClickAt = 0;
		this.viewportTop = null;
	}

	/**
	 * Replace the local parser exactly at an accepted authoritative snapshotReady:
	 * same constructor options, observers installed before the first frame write.
	 * Creation/observer failure is fail-closed (old parser retained, no write).
	 */
	private replaceParser(geometry?: { cols: number; rows: number }): boolean {
		// Preserve the last complete same-generation view before a nonempty
		// resnapshot replaces the parser. An empty baseline clears it later in
		// the same snapshotReady event.
		this.captureRecoveryView();
		let next: XtermLike;
		try {
			next = new Terminal({ cols: geometry?.cols ?? this.cols, rows: geometry?.rows ?? this.rows, scrollback: 2000, allowProposedApi: true });
		} catch {
			return false;
		}
		const nextEpoch = this.parserEpoch + 1;
		const observers = this.installParserObservers(next, nextEpoch);
		let nextImages: ReturnType<typeof createPtyKittyImages> | null = null;
		try {
			if (this.kittyImages) nextImages = createPtyKittyImages(next, () => { this.historyFloor = 0; });
		} catch {
			for (const observer of observers) observer.dispose();
			try { next.dispose?.(); } catch { /* best effort */ }
			return false;
		}
		if (observers.length === 0) {
			nextImages?.dispose();
			try { next.dispose?.(); } catch { /* best effort */ }
			return false;
		}
		const previous = this.term;
		const previousObservers = this.parserObservers;
		const previousImages = this.kittyImages;
		this.term = next;
		this.kittyImages = nextImages;
		this.parserObservers = observers;
		this.parserEpoch = nextEpoch;
		this.baselineToken += 1;
		this.parserConnectionToken = this.connectionToken;
		this.replacementFailureCount = 0;
		this.parserObservationSupported = true;
		this.parserSyncOpen = false;
		this.screenOwnerResyncPending = false;
		this.parserWritesInFlight = 0;
		this.committedView = null;
		this.historyFloor = 0;
		this.hydrateOverflowSkip = false;
		this.hydrateOverflowCapped = false;
		this.commitOnOpenPending = false;
		this.viewportTop = null;
		this.selection = null;
		this.selectionDragging = false;
		this.localHydrationState = "idle";
		this.localLiveOutputParsed = false;
		this.localLiveSyncClosed = false;
		this.localLiveNonSyncSettled = false;
		this.clearLocalNonSyncSettleTimer();
		for (const observer of previousObservers) {
			try { observer.dispose(); } catch { /* best effort */ }
		}
		previousImages?.dispose();
		try { previous.dispose?.(); } catch { /* best effort */ }
		return true;
	}

	private disposeCurrentParser(): void {
		for (const observer of this.parserObservers) {
			try { observer.dispose(); } catch { /* best effort */ }
		}
		this.parserObservers = [];
		this.kittyImages?.dispose();
		this.kittyImages = null;
		try { this.term.dispose?.(); } catch { /* best effort */ }
	}

	/** Bounded fail-closed policy for a failed authoritative parser replacement. */
	private handleParserReplacementFailure(): void {
		this.protocolBaselineState = "unverified";
		this.localHydrationState = "failed";
		this.publishabilityState = "wait";
		this.latestViewProof = null;
		this.viewProofRecords = [];
		this.viewProofRecordCount = 0;
		this.replacementFailureCount += 1;
		if (this.replacementFailureCount <= 3) this.attachClient.requestResync("parser_replacement_failed");
		else this.attachClient.forceLegacy("parser_replacement_failed");
	}

	private connect(): void {
		if (this.closed || this.connected || this.socket) return;
		// On Windows the control socket is a named pipe — it never exists as a
		// filesystem entry, so existsSync can't gate the connect; a missing pipe
		// surfaces as an error event on the socket and retries via scheduleReconnect.
		if (!this.opts.transportFactory && !this.opts.socketPath) {
			this.status = "host not reachable";
			this.scheduleReconnect();
			return;
		}
		if (!this.opts.transportFactory && process.platform !== "win32" && !existsSync(this.opts.socketPath!)) {
			this.status = `starting host… ${Math.ceil((Date.now() - this.connectStartedAt) / 1000)}s`;
			this.scheduleReconnect();
			return;
		}
		const socket = (this.opts.transportFactory ? this.opts.transportFactory() : createConnection(this.opts.socketPath!)) as AttachSocket;
		// Issue #321: decode with a stateful UTF-8 decoder so a read that ends inside
		// a multibyte character (CJK text, the `…` in `Working…`) does not turn into
		// U+FFFD cells. `chunk.toString("utf8")` per `data` event is stateless; it grew
		// a 36×175 frame by one cell, wrapped its bottom row and tripped the #316
		// overflow detector. Node's decoder carries the partial character across reads;
		// this is the socket's only `data` consumer, and `write()` is unaffected.
		// A remote transport has no `setEncoding`; it emits whole WebSocket text
		// frames, each a complete UTF-8 sequence, so its decode stays per frame.
		socket.setEncoding?.("utf8");
		this.socket = socket;
		// A partial protocol line left over from a failed socket would prefix the
		// replacement connection's first line; start each socket with a clean buffer.
		this.parserBuffer = "";
		socket.on("connect", () => {
			if (this.socket !== socket) {
				try { socket.destroy(); } catch { /* best-effort stale-socket cleanup */ }
				return;
			}
			this.clearRetry();
			this.outputRenderScheduler.cancel();
			this.captureRecoveryView();
			this.connected = true;
			this.everConnected = true;
			this.connectionToken += 1;
			this.hydrateOverflowResyncs = 0;
			// Issue #312: a degraded commit must belong to the connection whose
			// bytes the parser holds — the old connection's pending commit-on-open
			// and per-intent deadline no longer apply to the new connection.
			this.commitOnOpenPending = false;
			if (this.commitGateDeadlineTimer !== null) {
				this.clock.clear(this.commitGateDeadlineTimer);
				this.commitGateDeadlineTimer = null;
			}
			this.commitGateDeadlineElapsed = false;
			this.committedView = null;
			this.clearLocalNonSyncSettleTimer();
			this.localLiveNonSyncSettled = false;
			// Issue #284 view layer (I6): a connection-generation change also
			// invalidates the old proof facts — only the new connection's
			// snapshot/records may re-establish them. The latch survives: it is
			// attach-scoped, not connection-scoped.
			this.latestViewProof = null;
			this.viewProofIdentity = null;
			this.viewProofTrailing.reset();
			this.currentWireGeneration = null;
			// Do not paint the previous generation between reconnect and its
			// confirming hello/status; same-generation status clears this gate.
			this.emptyResetPending = true;
			this.disconnectedAt = null;
			this.status = this.recoveryView !== null ? "reconnecting…" : "attached";
			this.send({ type: "hello", clientId: `ui-${Date.now()}`, wantOutput: true });
			// Snapshot+subscribe attach (issue #91 phase 4): the first connect
			// probes with subscribe_terminal (old runners stay silent → probe
			// timeout → legacy); protocol reconnects resume from the applied
			// cursor over the SAME client instance (ring replay is seamless;
			// eviction/restart answers a fresh snapshot). hello stays UI-owned
			// and precedes the client's subscribe (established ordering).
			if (this.attachMode === "undecided") this.attachClient.start();
			else if (this.attachMode === "protocol") this.attachClient.reconnect(this.attachClient.getLastSeq());
			// The shrink-and-hold redraw protocol is a LEGACY-path correctness
			// tool: never arm while undecided (issue #267). Transitions into
			// "legacy" arm inside handleAttachEvent("mode"); this branch covers
			// connecting when already in legacy mode (e.g. reconnect or
			// constructor-time forceLegacy).
			else this.armLegacyJiggle();
			this.enableMouseScroll();
			if (!this.emptyResetPending) this.scheduleRender();
			this.startAttachSettle();
		});
		socket.on("data", (chunk: string | Buffer) => {
			if (this.socket !== socket) return;
			this.onSocketData(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
		});
		socket.on("close", (code?: number) => {
			// A failed socket can close after a replacement connection has already
			// succeeded. Never let that stale event clear the replacement state.
			if (this.socket !== socket) return;
			if (code === 4001 && !this.closed) {
				this.close();
				this.done({ action: "closed" });
				return;
			}
			this.captureRecoveryView();
			this.socket = null;
			this.connected = false;
			this.disconnectedAt ??= Date.now();
			// A drop inside the probe window must not leave the absolute 1500ms
			// deadline armed: firing during the dead window would permanently
			// downgrade a protocol-capable runner to legacy (CR R1 advisory). The
			// reconnect's start()/reconnect() re-arms on the new socket.
			this.attachClient.onDisconnect();
			if (!this.closed && this.status !== "host exited") {
				this.status = "disconnected";
				this.scheduleReconnect();
			}
			if (!this.closed) this.scheduleRender();
		});
		socket.on("error", (err) => {
			// The error may belong to an old socket after reconnect. Dispose that
			// socket, but do not alter the state of the current connection.
			if (this.socket !== socket) {
				try { socket.destroy(); } catch { /* best-effort stale-socket cleanup */ }
				return;
			}
			this.captureRecoveryView();
			this.socket = null;
			this.connected = false;
			// Notify before nulling: the close event that follows will hit the
			// stale-socket guard (this.socket no longer matches) and must not be
			// the only path that cancels the probe deadline (CR R1 advisory).
			this.attachClient.onDisconnect();
			try { socket.destroy(); } catch { /* already handling socket failure */ }
			this.disconnectedAt ??= Date.now();
			if (this.closed) return;
			this.status = `waiting for host… ${err.message}`;
			this.scheduleReconnect();
			this.scheduleRender();
		});
	}

	/**
	 * Request a repaint. The first paint is forced (clears any prior screen so the previous
	 * session can't ghost behind us); all later paints are coalesced + throttled + differential
	 * by the TUI, so bursts of wheel/output events don't each clear-and-repaint the whole screen.
	 */
	private scheduleRender(force = false): void {
		const next = nextAttachRender(this.firstPaint, force);
		this.firstPaint = next.firstPaint;
		this.tui.requestRender(next.force);
	}

	private scheduleReconnect(): void {
		if (this.closed || this.retryTimer) return;
		const verdict = evaluateAttachReconnect({
			everConnected: this.everConnected,
			disconnectedAt: this.disconnectedAt,
			connectStartedAt: this.connectStartedAt,
			now: Date.now(),
		});
		if (verdict.giveUp) {
			this.status = verdict.status ?? "host exited";
			this.scheduleRender();
			return;
		}
		this.retryTimer = setTimeout(() => {
			this.retryTimer = null;
			this.connect();
			this.scheduleRender();
		}, 150);
	}

	/** Animate the loading banner until the first PTY output arrives (or we close). */
	private startLoadingTicker(): void {
		if (this.loadingTimer || !this.attaching || this.closed) return;
		this.loadingTimer = setInterval(() => {
			if (this.closed || !this.attaching) return this.stopLoadingTicker();
			this.tui.requestRender();
		}, LOADING_TICK_MS);
		this.loadingTimer.unref?.();
	}

	private stopLoadingTicker(): void {
		if (!this.loadingTimer) return;
		clearInterval(this.loadingTimer);
		this.loadingTimer = null;
	}

	/**
	 * Attach transition lifecycle. Keep the loading banner up while the screen-log replay
	 * and the initial resize-jiggle redraws settle, so the buffer doesn't visibly scroll or
	 * flash through the viewport on attach. Each output chunk defers the settle
	 * window; a hard timeout guards against a session that never produces output.
	 */
	private startAttachSettle(): void {
		if (!this.attaching) return;
		if (this.localSyncProtocolMode()) {
			this.armLocalHardTimeout();
			return;
		}
		if (!this.useFrameWitness && this.attachMode === "undecided") return;
		this.armAttachRecoveryBudget();
		this.attachWaitToken += 1;
		const waitToken = this.attachWaitToken;
		this.deferAttachSettle();
		if (this.attachHardTimeout !== null) this.clock.clear(this.attachHardTimeout);
		const remainingHard = Math.max(0, ATTACH_HARD_TIMEOUT_MS - (this.clock.now() - this.attachStartedAt));
		this.attachHardTimeout = this.clock.schedule(() => this.handleAttachHardTimeout(waitToken), remainingHard);
	}

	private clearLocalNonSyncSettleTimer(): void {
		if (this.localNonSyncSettleTimer !== null) {
			this.clock.clear(this.localNonSyncSettleTimer);
			this.localNonSyncSettleTimer = null;
		}
	}

	private clearLocalAttachTimers(): void {
		if (this.localHardTimeoutTimer !== null) {
			this.clock.clear(this.localHardTimeoutTimer);
			this.localHardTimeoutTimer = null;
		}
		this.clearLocalNonSyncSettleTimer();
	}

	/** Issue #376: monotonic 600ms hard cap anchored at attachStartedAt. Never
	 *  extended on reconnect or resize; once elapsed, any parsed content reveals
	 *  unconditionally. */
	private armLocalHardTimeout(): void {
		if (!this.attaching || this.closed || !this.localSyncProtocolMode()) return;
		if (this.localHardTimeoutElapsed || this.localHardTimeoutTimer !== null) return;
		const remaining = Math.max(0, ATTACH_LOCAL_HARD_TIMEOUT_MS - (this.clock.now() - this.attachStartedAt));
		if (remaining <= 0) {
			this.localHardTimeoutElapsed = true;
			return;
		}
		this.localHardTimeoutTimer = this.clock.schedule(() => this.handleLocalHardTimeout(), remaining);
	}

	private handleLocalHardTimeout(): void {
		this.localHardTimeoutTimer = null;
		if (!this.attaching || this.closed || !this.localSyncProtocolMode()) return;
		this.localHardTimeoutElapsed = true;
		this.clearLocalNonSyncSettleTimer();
		this.evaluateAttachReady();
	}

	private armLocalNonSyncSettleTimer(): void {
		if (!this.attaching || this.closed || !this.localSyncProtocolMode() || this.localHardTimeoutElapsed) return;
		this.clearLocalNonSyncSettleTimer();
		this.localLiveNonSyncSettled = false;
		this.localNonSyncSettleTimer = this.clock.schedule(
			() => this.handleLocalNonSyncSettleTimeout(),
			ATTACH_LOCAL_NON_SYNC_SETTLE_MS,
		);
	}

	private handleLocalNonSyncSettleTimeout(): void {
		this.localNonSyncSettleTimer = null;
		if (!this.attaching || this.closed || !this.localSyncProtocolMode()) return;
		if (this.parserSyncOpen) return;
		this.localLiveNonSyncSettled = true;
		this.evaluateAttachReady();
	}

	/** Arm the recovery budget once per attach lifetime; every later
	 *  startAttachSettle re-entry (reconnect) is a no-op so the deadline never
	 *  moves (I5). */
	private armAttachRecoveryBudget(): void {
		if (!this.useFrameWitness || this.budgetArmed || this.closed || !this.attaching) return;
		this.budgetArmed = true;
		const remaining = Math.max(0, ATTACH_RECOVERY_BUDGET_MS - (this.clock.now() - this.attachStartedAt));
		this.attachRecoveryBudgetTimer = this.clock.schedule(() => this.handleAttachRecoveryBudgetTimeout(), remaining);
	}

	/** Budget expiry records the timer fact and re-evaluates readiness at the
	 *  shared convergence point. The fence is the attach lifetime only (spec
	 *  §3.2): a settled or closed component records nothing. */
	private handleAttachRecoveryBudgetTimeout(): void {
		this.attachRecoveryBudgetTimer = null;
		if (!this.budgetArmed || !this.attaching || this.closed) return;
		this.budgetElapsed = true;
		this.budgetElapsedRevision = this.geometryRevision;
		// Issue #312 C4 (issue #316): the budget override actively requests the
		// degraded commit only for a pending resize intent — never for an
		// overflowed parser, whose commit stays skipped unconditionally. The
		// guard keeps the #284 chain untouched otherwise (no intent pending:
		// expiry alone still publishes nothing).
		if (
			this.modernCommittedMode() &&
			this.frameWitnessAvailable &&
			this.resizeIntentRequired &&
			!this.resizeIntentSatisfied
		) {
			this.requestDegradedCommit();
		}
		// Issue #288 D2: the budget expiry leaves on-disk wait evidence — emitted
		// BEFORE the policy re-evaluation so a settle it triggers always follows
		// the budget record (A4 ordering).
		this.emitAttachWaitExpiredDiagnostic("budget");
		this.evaluateAttachReady();
	}

	private clearAttachRecoveryBudget(): void {
		if (this.attachRecoveryBudgetTimer !== null) {
			this.clock.clear(this.attachRecoveryBudgetTimer);
			this.attachRecoveryBudgetTimer = null;
		}
	}

	private deferAttachSettle(): void {
		// Protocol sessions never defer the legacy settle; a LATCHED session
		// stays on that path even after capability loss (issue #284 I6) — a
		// post-loss reconnect/output must not resurrect the legacy settle.
		if (!this.attaching || this.modernCommittedMode() || this.localSyncProtocolMode()) return;
		if (this.attachSettleTimer !== null) this.clock.clear(this.attachSettleTimer);
		const waitToken = this.attachWaitToken;
		this.attachSettleTimer = this.clock.schedule(() => this.handleAttachSettleTimeout(waitToken), ATTACH_SETTLE_MS);
	}

	/** Legacy settle callback. In protocol mode the timer is cancelled; an
	 *  undecided timer may not consume the first transition either. */
	private handleAttachSettleTimeout(waitToken = this.attachWaitToken): void {
		if (waitToken !== this.attachWaitToken) return;
		this.attachSettleTimer = null;
		if (!this.attaching || this.closed || this.localSyncProtocolMode()) return;
		// A latched protocol attach is never legacy-compatible: capability loss
		// keeps the committed path (issue #284 I6), so this timer may not consume
		// the transition for it.
		const legacyCompatible = this.attachMode === "legacy" || (this.useFrameWitness && this.attachMode === "protocol" && !this.modernCommittedMode());
		if (legacyCompatible) this.finishAttachTransition("legacy-settle");
	}

	/** The 2500 ms cap never forces a modern publish of an UNFINISHED frame. It
	 *  records an explicit expired wait and hands the decision to the readiness
	 *  policy: the 250 ms recovery budget (armed once at attach start) has long
	 *  elapsed by then, so the degraded chain alone decides whether a safely
	 *  committed view may be revealed — the #265 idle-downgrade special case is
	 *  deleted (issue #284 §3.2); the policy owns every reveal. Legacy keeps its
	 *  old reveal. */
	private handleAttachHardTimeout(waitToken = this.attachWaitToken): void {
		if (waitToken !== this.attachWaitToken) return;
		this.attachHardTimeout = null;
		if (!this.attaching || this.closed || this.localSyncProtocolMode()) return;
		// Same latch rule as the settle timeout: a latched attach never falls
		// back to the legacy reveal branch (issue #284 I6).
		const legacyCompatible = this.attachMode === "legacy" || (this.useFrameWitness && this.attachMode === "protocol" && !this.modernCommittedMode());
		if (legacyCompatible) {
			this.finishAttachTransition("legacy-cap");
			return;
		}
		this.deadlineState = "expired";
		// Issue #316: a stable hard-deadline fact for the recovery status — the
		// mutable deadlineState can be rewritten by a late witness enable, but the
		// recovery copy must keep reporting a spent initial deadline.
		this.initialAttachHardDeadlineExpired = true;
		this.notReadyReason = this.attachMode === "protocol" ? "deadline-expired:waiting-for-complete-frame" : "deadline-expired:mode-undecided";
		this.publishabilityState = "unknown";
		// Issue #288 D2: the cap expiry is the second wait phase — recorded after
		// the deadline state flip (and after the budget record, which fired at
		// 250ms) and before the policy re-evaluation, so a cap-floor settle it
		// triggers still lands after both wait records (A4 ordering).
		this.emitAttachWaitExpiredDiagnostic("cap");
		this.evaluateAttachReady();
		this.scheduleRender();
	}

	/** A late legacy decision restores the ORIGINAL deadlines (remaining time),
	 *  not a fresh extended window. */
	private restoreLegacyDeadlines(): void {
		if (!this.attaching || this.closed) return;
		const now = this.clock.now();
		if (now - this.attachStartedAt >= ATTACH_HARD_TIMEOUT_MS) {
			this.finishAttachTransition("legacy-cap");
			return;
		}
		const settleBase = this.lastOutputAt > 0 ? this.lastOutputAt : this.attachStartedAt;
		const remaining = Math.max(0, ATTACH_SETTLE_MS - (now - settleBase));
		if (this.attachSettleTimer !== null) this.clock.clear(this.attachSettleTimer);
		const waitToken = this.attachWaitToken;
		this.attachSettleTimer = this.clock.schedule(() => this.handleAttachSettleTimeout(waitToken), remaining);
		if (this.attachHardTimeout === null) {
			this.attachHardTimeout = this.clock.schedule(() => this.handleAttachHardTimeout(waitToken), Math.max(0, ATTACH_HARD_TIMEOUT_MS - (now - this.attachStartedAt)));
		}
	}

	private currentViewIdentity() {
		return {
			connectionToken: this.connectionToken,
			baselineToken: this.baselineToken,
			generation: this.attachClient.getIdentity().generation ?? "local",
			parser: this.term,
			geometryRevision: this.geometryRevision,
			targetCols: this.cols,
			targetRows: this.rows,
			closed: this.closed,
		};
	}

	/** Issue #312: the degraded override — the per-intent deadline armed when
	 *  the gate closed elapsed, or the attach budget expired. The budget's gate
	 *  contribution is scoped to the intent that was current when it expired
	 *  (budgetElapsedRevision): a new intent re-closes the gate and gets its own
	 *  deadline, so a spent budget never bypasses the gate for a later resize.
	 *  budgetElapsed itself is untouched — the #284 readiness chain still reads
	 *  the unscoped fact. */
	private commitGateOverride(): boolean {
		return this.commitGateDeadlineElapsed || (this.budgetElapsed && this.budgetElapsedRevision === this.geometryRevision);
	}

	/** Issue #312 C4: the intent opened. A flip never commits by itself — at
	 *  the live flip the F frame's bytes are usually still in xterm's write queue
	 *  and at the snapshot flip the parser was just recreated empty — so only a
	 *  pending flag is set and the next DRAINED write callback commits. No-op
	 *  when no intent is pending (the evidence predicate reports satisfied for
	 *  every F then; there is no gate to open). */
	private noteCommitGateOpened(): void {
		if (!this.useFrameWitness || !this.resizeIntentRequired) return;
		this.commitGateDeadlineElapsed = false;
		this.commitGateBlockedEmitted = false;
		if (this.commitGateDeadlineTimer !== null) {
			this.clock.clear(this.commitGateDeadlineTimer);
			this.commitGateDeadlineTimer = null;
		}
		if (this.committedView === null) this.commitOnOpenPending = true;
	}

	/** Issue #312 C4 (final-review Important 2): service a pending commit-on-open
	 *  at the moment the LIVE F arrives — when the F's frame was already fully
	 *  consumed (drained queue, no open frame) no write callback remains to
	 *  service the flag, so commit now; an F whose bytes are still queued stays
	 *  pending for the drained callback. (Wire order guarantees the F follows
	 *  its frame's bytes, so an empty queue means consumed.) Live path only:
	 *  at the snapshot flip the parser was just recreated empty and the
	 *  authoritative hydration write's drained callback services the flag. */
	private serviceCommitOnOpenNow(): void {
		if (this.commitOnOpenPending && this.term !== null) this.maybeCommitOnOpen(this.term, this.parserEpoch);
	}

	/** Issue #312 C4: commit-on-open — only once the write queue drained and no
	 *  frame is open, so the committed grid is the F frame (or later), never the
	 *  reflowed content that preceded it. */
	private maybeCommitOnOpen(term: XtermLike, epoch: number): void {
		if (!this.useFrameWitness || !this.commitOnOpenPending) return;
		if (this.closed || this.term !== term || this.parserEpoch !== epoch) return;
		// Issue #316: an overflowed parser never publishes. Clear the stale
		// pending flag before any gate diagnostic so a matching F or deadline
		// cannot report a misleading commit_gate_open for it.
		if (this.hydrateOverflowSkip) {
			this.commitOnOpenPending = false;
			return;
		}
		if (this.parserSyncOpen || this.parserWritesInFlight > 0 || this.localHydrationState === "hydrating") return;
		if (!this.commitGateOverride() && this.resizeIntentRequired && !this.resizeIntentSatisfied) {
			// A newer intent closed the gate again; the flag is stale. An active
			// override (deadline or budget) may still commit, degraded, with the
			// intent unsatisfied.
			this.commitOnOpenPending = false;
			return;
		}
		this.commitOnOpenPending = false;
		this.emitGeometryDiagnostic("commit_gate_open", { geometryRevision: this.geometryRevision });
		this.commitCommittedView(term, epoch, "sync-close");
	}

	/** Issue #312 C4: an override expiry (the per-intent deadline or the attach
	 *  budget) actively requests the degraded commit — commit at the next
	 *  drained boundary (immediately when the queue is already drained), then
	 *  repaint. Without the request a quiet session would keep the cleared view
	 *  blank until the next output arrives. */
	private requestDegradedCommit(): void {
		// Issue #316: never queue degraded work for an overflowed parser.
		if (this.hydrateOverflowSkip) return;
		// Issue #312: a degraded commit must belong to the connection whose bytes
		// the parser holds — a pre-reconnect parser must never be published under
		// the new identity.
		if (this.parserConnectionToken !== this.connectionToken) return;
		// Simultaneous expiries (budget + per-intent deadline) coalesce: a view
		// already valid for the current identity has nothing to republish.
		if (this.committedView !== null && canPublishAttachView(this.committedView.identity, this.currentViewIdentity())) return;
		this.commitOnOpenPending = true;
		if (this.term !== null) this.maybeCommitOnOpen(this.term, this.parserEpoch);
		this.scheduleRender();
	}

	/** Snapshot the visible complete grid at a real close boundary. Only
	 *  primitives are copied; no xterm BufferLine/Cell survives this call.
	 *  `source` records which path captured the grid (spec §3.1 predicate 7):
	 *  "snapshot" — the authoritative hydration write of a validated non-empty
	 *  snapshot frame; "sync-close" — a locally parsed closed ?2026 sync frame. */
	private commitCommittedView(term: XtermLike, epoch: number, source: "snapshot" | "sync-close"): void {
		if (this.closed || this.term !== term || this.parserEpoch !== epoch) return;
		if (!this.modernCommittedMode() || this.localHydrationState === "hydrating") return;
		// Issue #316: a flagged parser never publishes — not on the authoritative
		// snapshot path, not on a later sync-close, and not via the #312 gate
		// override. Reject before any grid capture or complete classification.
		if (this.hydrateOverflowSkip) return;
		// Issue #312 C4: while a gate-open is pending, the sync-close observer
		// must not publish — a frame rendered at the previous geometry may still
		// be ahead of the F frame in xterm's write queue; the drained write
		// callback (maybeCommitOnOpen) performs the publish. (The snapshot
		// source is never suppressed.)
		if (source === "sync-close" && this.commitOnOpenPending) return;
		// Issue #312 C4: a pending resize intent gates every commit — the buffer
		// may hold a frame consumed at the wrong geometry. One diagnostic per
		// gate window (the flag resets when the gate closes or opens).
		if (
			!shouldCommitCommittedView({
				gateApplies: this.frameWitnessAvailable,
				resizeIntentRequired: this.resizeIntentRequired,
				resizeIntentSatisfied: this.resizeIntentSatisfied,
				gateOverride: this.commitGateOverride(),
			})
		) {
			if (!this.commitGateBlockedEmitted) {
				this.commitGateBlockedEmitted = true;
				this.emitGeometryDiagnostic("commit_gate_blocked", { geometryRevision: this.geometryRevision, source });
			}
			return;
		}
		const height = this.bodyHeight();
		const buf = term.buffer.active;
		const start = Math.max(0, Math.min(this.viewportTop ?? this.liveBottomViewportTop(height), Math.max(0, buf.length - height)));
		const end = Math.min(buf.length, start + height);
		const rows: CommittedRow[] = [];
		// Capture image APCs with the committed grid so recovery can outlive
		// the parser and its Kitty markers during an authoritative resnapshot.
		const kittyLines = this.kittyImages?.hasPlacements() ? this.kittyImages.project(Array(end - start).fill(""), start, end - start) : undefined;
		for (let lineIndex = start; lineIndex < end; lineIndex += 1) {
			const line = buf.getLine(lineIndex);
			const cells: SnapshotCell[] = [];
			if (line) {
				for (let x = 0; x < line.length; x += 1) {
					const cell = line.getCell(x);
					if (!cell || cell.getWidth() === 0) {
						cells.push(SnapshotCell.empty());
						continue;
					}
					cells.push(SnapshotCell.fromBufferCell(cell, osc8UriForCell(term, cell)));
				}
			}
			rows.push({ cells: new SnapshotLine(cells), kittyPrefix: kittyLines?.[lineIndex - start] ?? "" });
		}
		const cursor = projectPtyCursor(buf, start, height);
		// The grid's actual dimensions at commit (duck-typed xterm read; the
		// parser is kept at this.cols/this.rows, but the fact must come from the
		// captured grid itself, never be re-derived from the current target at
		// assembly time — spec §3.1 predicate 4).
		const dims = term as { cols?: unknown; rows?: unknown };
		const sourceCols = typeof dims.cols === "number" && dims.cols > 0 ? dims.cols : this.cols;
		const sourceRows = typeof dims.rows === "number" && dims.rows > 0 ? dims.rows : this.rows;
		// §3.1 predicate 7 (locally closed completeness only — no semantic
		// boot/raw claim without an F): a snapshot commit is complete when the
		// validated non-empty frame finished hydrating (this method early-returns
		// while hydrating, and empty baselines never write a frame); a sync-close
		// commit is closed by definition. Anything else fails closed to "unknown".
		const contentKind: "complete" | "unknown" =
			source === "snapshot"
				? this.protocolBaselineState === "valid-content" && this.localHydrationState === "complete" ? "complete" : "unknown"
				: source === "sync-close"
					? "complete"
					: "unknown";
		this.committedView = {
			identity: this.currentViewIdentity(),
			start,
			end,
			rows,
			cursor,
			cursorHidden: isPtyCursorHidden(term),
			viewportTop: this.viewportTop,
			proofSeq: null,
			source,
			sourceCols,
			sourceRows,
			contentKind,
		};
		this.recoveryView = null;
		this.recoveryGeneration = null;
		this.emptyResetPending = false;
		if (this.connected) this.status = "attached";
		// Issue #284 D4 rendezvous: a successful commit is a convergence point.
		// A late snapshot arriving after the budget expired re-evaluates
		// immediately instead of waiting for the next cap (spec D4).
		this.evaluateAttachReady();
	}

	private captureRecoveryView(): void {
		if (!this.modernCommittedMode() || this.committedView === null || this.closed) return;
		if (!canPublishAttachView(this.committedView.identity, this.currentViewIdentity())) return;
		this.recoveryView = this.committedView;
		this.recoveryGeneration = this.committedView.identity.generation;
	}

	private invalidateRecoveryView(): void {
		this.recoveryView = null;
		this.recoveryGeneration = null;
	}

	private recoveryViewValid(): boolean {
		if (!this.modernCommittedMode() || this.recoveryView === null || this.closed) return false;
		if (this.recoveryView.identity.closed === true) return false;
		if (this.recoveryView.identity.targetCols !== this.cols || this.recoveryView.identity.targetRows !== this.rows) return false;
		if (this.recoveryView.identity.geometryRevision !== this.geometryRevision) return false;
		if (typeof this.currentWireGeneration !== "string" || this.currentWireGeneration.length === 0) return false;
		if (this.currentWireGeneration !== this.recoveryGeneration) return false;
		return true;
	}

	private activeCommittedView(): CommittedView | null {
		if (this.committedViewValid()) return this.committedView;
		if (this.recoveryViewValid()) return this.recoveryView;
		return null;
	}

	/** Committed-path membership (projection, commits, recovery, selection
	 *  source): opt-in frame-witness protocol mode with the reporter capability
	 *  OR the #284 latch — capability loss after a latched attach keeps this path
	 *  alive (spec §3.3). */
	private modernCommittedMode(): boolean {
		return this.useFrameWitness && this.attachMode === "protocol" && (this.frameWitnessAvailable || this.witnessLatched);
	}

	/** Issue #376: default production protocol readiness path (no frame-witness). */
	private localSyncProtocolMode(): boolean {
		return !this.useFrameWitness && this.attachMode === "protocol";
	}

	/** Issue #316: the rejected parser drives the visible recovery surface in a
	 *  latched-witness attach. Capability loss never clears this (witnessLatched
	 *  is attach-scoped); only a successful parser replacement clears the flag. */
	private showHydrateOverflowRecovery(): boolean {
		return this.witnessLatched && this.hydrateOverflowSkip;
	}

	/** Visible/interaction fork (issue #278): the committed projection is used in
	 *  modern mode except while an external editor owns the screen — then the live
	 *  buffer is projected/addressed. Issue #316: an overflowed parser is never
	 *  projected or addressed, even under external ownership, so interaction
	 *  lookups always read the eligible committed view (or nothing). */
	private usesCommittedProjection(): boolean {
		return this.showHydrateOverflowRecovery() ||
			(this.modernCommittedMode() &&
				(!this.externalOutputActive || this.localHydrationState === "hydrating"));
	}

	private committedViewValid(): boolean {
		if (this.committedView === null) return false;
		return canPublishAttachView(this.committedView.identity, this.currentViewIdentity());
	}

	private liveBottomViewportTop(height: number): number {
		const buf = this.term.buffer.active;
		const bottom = Math.min(buf.length, buf.baseY + this.rows);
		return Math.max(0, bottom - height);
	}

	private committedLineAt(lineIndex: number): BufferLineLike | null {
		if (!this.modernCommittedMode()) return null;
		const view = this.activeCommittedView();
		if (view === null || lineIndex < view.start || lineIndex >= view.end) return null;
		return view.rows[lineIndex - view.start]?.cells ?? null;
	}

	private captureViewProofIdentity(): void {
		this.viewProofIdentity = this.currentViewIdentity();
	}

	private invalidateViewProof(reason: string): void {
		this.latestViewProof = { status: "unknown", reason, proof: null, throughSeq: null, cursorVisible: null };
		this.viewProofIdentity = null;
		this.viewProofTrailing.reset();
		// Issue #294: intent evidence is sticky — see noteGeometryIntent/snapshotReady/viewProofRecord.
	}

	/** Feed ordinary output after the last F proof through the safe-trailing
	 *  classifier. Only a completely safe window may extend coverage. */
	private noteViewProofOutput(data: string): void {
		const coverage = this.latestViewProof as { status?: string; proof?: unknown } | null;
		if (this.attachMode !== "protocol" || coverage === null || coverage.status !== "covered" || coverage.proof === null) return;
		const localSeq = this.attachClient.getLastSeq();
		const state = this.viewProofTrailing.push(data);
		if (state.status === "safe") {
			this.latestViewProof = {
				status: "covered",
				reason: "safe-trailing",
				proof: (coverage as { proof: unknown }).proof,
				throughSeq: localSeq,
				cursorVisible: state.cursorVisible,
			};
			this.captureViewProofIdentity();
		} else {
			this.invalidateViewProof(state.status === "pending" ? "view-proof-trailing-pending" : `view-proof-trailing-${state.reason ?? "unsafe"}`);
		}
	}

	private noteViewProofRecord(record: Record<string, unknown>): void {
		if (record.marker === "S") {
			this.viewProofRecords.push(record);
			if (this.viewProofRecords.length > MAX_VIEW_PROOF_RECORDS) this.viewProofRecords.shift();
			this.viewProofRecordCount += 1;
			this.invalidateViewProof("candidate-open");
			return;
		}
		if (record.marker === "A") {
			this.viewProofRecords.push(record);
			if (this.viewProofRecords.length > MAX_VIEW_PROOF_RECORDS) this.viewProofRecords.shift();
			this.viewProofRecordCount += 1;
			this.invalidateViewProof("candidate-aborted");
			return;
		}
		if (record.marker !== "F") return;
		this.viewProofRecords.push(record);
		if (this.viewProofRecords.length > MAX_VIEW_PROOF_RECORDS) this.viewProofRecords.shift();
		this.viewProofRecordCount += 1;
		this.latestViewProof = {
			status: "covered",
			reason: "safe-trailing",
			proof: record,
			throughSeq: record.seq,
			cursorVisible: typeof record.cursorVisible === "boolean" ? record.cursorVisible : null,
		};
		this.captureViewProofIdentity();
		this.viewProofTrailing.reset(typeof record.cursorVisible === "boolean" ? { cursorVisible: record.cursorVisible } : {});
		const proofSeq = Number(record.seq);
		const following = this.recentProtocolOutput.filter((chunk) => chunk.seq > proofSeq).sort((a, b) => a.seq - b.seq);
		let expectedSeq = proofSeq + 1;
		for (const chunk of following) {
			if (chunk.seq !== expectedSeq) {
				this.invalidateViewProof("view-proof-replay-gap");
				return;
			}
			expectedSeq = chunk.seq + 1;
			const state = this.viewProofTrailing.push(chunk.data);
			if (state.status !== "safe") {
				this.invalidateViewProof(state.status === "pending" ? "view-proof-trailing-pending" : `view-proof-trailing-${state.reason ?? "unsafe"}`);
				return;
			}
			this.latestViewProof = {
				status: "covered",
				reason: "safe-trailing",
				proof: record,
				throughSeq: chunk.seq,
				cursorVisible: state.cursorVisible,
			};
			this.captureViewProofIdentity();
		}
		if (this.attachClient.getLastSeq() >= expectedSeq) {
			this.invalidateViewProof("view-proof-replay-gap");
		}
	}

	/** Derive proofStatus through the §3.1.1 pure classifier and manage the
	 *  sticky failure fact (the component-side duty of spec §3.1.1): any
	 *  invalid classification binds to the CURRENT baseline. The classifier
	 *  NEVER clears the binding here — recovery is publish-only (see
	 *  evaluateAttachReady's publish branch): noteViewProofRecord(F) builds
	 *  covered/safe-trailing coverage BEFORE the full-view policy validates
	 *  sequence/metadata/geometry/intent/identity, so a covered classification
	 *  on a non-publishable F must keep the degraded path blocked. A new
	 *  baseline identity (replaceParser at an accepted snapshotReady) rebinds
	 *  it. Capability loss (latestViewProof = null) keeps the recorded fact. */
	private classifyLatestProof(): "none" | "missing" | "invalid" | "covered" {
		const stickyInvalid = this.proofInvalidatedBaselineToken === this.baselineToken;
		const proofStatus = classifyProofStatus(this.latestViewProof as Record<string, unknown> | null, stickyInvalid);
		this.lastProofStatus = proofStatus;
		if (proofStatus === "invalid") this.proofInvalidatedBaselineToken = this.baselineToken;
		// Issue #288 D1: latch the HARD invalid family on the current baseline.
		// The family is a property of the ARRIVAL shape (never of the sticky
		// fact), so a trailing arrival under an existing sticky binding latches
		// nothing, while a hard arrival latches even when the sticky fact was
		// first set by a trailing shape — hard dominates (I8). Never cleared
		// here: same publish-only/baseline-rebind lifecycle as the sticky fact.
		if (proofStatus === "invalid" && classifyProofInvalidFamily(this.latestViewProof as Record<string, unknown> | null) === "hard") {
			this.proofHardInvalidatedThisBaseline = this.baselineToken;
		}
		// The diagnostic field mirrors the POST-update sticky state (review fix):
		// recording the pre-update value hid the invalidation transition
		// (false→true) from every settle readout built from it.
		this.lastProofStickyInvalid = this.proofInvalidatedBaselineToken === this.baselineToken;
		return proofStatus;
	}

	/** Fact assembly for the accepted decideAttachPresentation gate. Issue #284
	 *  extends the assembly with the recovery facts (spec §3.1): the policy —
	 *  and only the policy — decides the committed-degraded publish; a timer
	 *  fact alone never publishes. */
	private evaluateAttachReady(): void {
		if (!this.attaching || this.closed || this.attachMode !== "protocol") return;
		if (this.localSyncProtocolMode()) {
			this.evaluateLocalSyncAttachReady();
			return;
		}
		// A latched attach keeps evaluating after capability loss (I6): the
		// committed presentation path — and with it the recovery facts — stays
		// alive until detach/dispose. Never-latched/legacy sessions keep the
		// legacy deadline path untouched.
		if (!this.modernCommittedMode()) return;
		const proofStatus = this.classifyLatestProof();
		if (this.parserWritesInFlight > 0) return;
		// Issue #334: while an external editor owns the screen (and the hydrated
		// parser has not overflowed under #316), external output does not emit Pi
		// F proofs or ?2026l committed views; skip the Pi-only resize-intent and
		// committed-view pre-checks so decideAttachPresentation can evaluate the
		// explicit external-output path. Non-external and overflowed parsers keep
		// the exact fail-closed pre-checks.
		const externalBypass = this.externalOutputActive && !this.hydrateOverflowSkip;
		if (!externalBypass) {
			// Issue #312 C4: under a pending resize intent the commit gate holds the
			// view empty by design, so the intent is the accurate wait reason —
			// report it before the view-missing check. The #288 D2 prefix mirrors the
			// policy's wait() helper once the deadline state has expired.
			if (this.frameWitnessAvailable && this.resizeIntentRequired && !this.resizeIntentSatisfied) {
				this.notReadyReason = this.deadlineState === "expired" ? "deadline-expired:resize-intent" : "resize-intent";
				return;
			}
			if (this.committedView === null) {
				this.notReadyReason = "committed-view-missing";
				return;
			}
		}
		const coverage = this.latestViewProof as { status?: string; proof?: { metadata?: unknown } | null } | null;
		const proof = coverage?.status === "covered" && coverage.proof !== null ? coverage.proof : null;
		const localSeq = this.attachClient.getLastSeq();
		const baselineState =
			this.protocolBaselineState === "valid-empty" || this.protocolBaselineState === "valid-content"
				? this.protocolBaselineState
				: this.localHydrationState === "hydrating"
					? "hydrating"
					: this.protocolBaselineState;
		const committedView = this.committedView;
		const decision = decideAttachPresentation({
			closed: this.closed,
			mode: this.attachMode,
			externalOutputActive: externalBypass,
			baselineState,
			localParseComplete: this.parserWritesInFlight === 0 && this.localHydrationState !== "hydrating",
			frameState: this.parserSyncOpen ? "open" : this.parserWritesInFlight > 0 ? "unknown" : "complete",
			openSyncBlock: this.parserSyncOpen,
			contentAvailable: this.receivedOutput === true && proof !== null,
			contentKind: proof === null ? "unknown" : "complete",
			localSeq,
			viewProof: coverage,
			viewIdentity: this.viewProofIdentity,
			currentIdentity: this.currentViewIdentity(),
			targetCols: this.cols,
			targetRows: this.rows,
			geometryRevision: this.geometryRevision,
			requiredGeometryRevision: this.resizeIntentRequired ? this.runnerGeometryRevision : undefined,
			resizeIntentRequired: this.resizeIntentRequired,
			resizeIntentSatisfied: this.resizeIntentSatisfied,
			resizeIntentProofSeq: this.resizeIntentProofSeq,
			intentId: this.resizeIntentId,
			deadlineState: this.deadlineState,
			// Issue #284 recovery facts (spec §3.1): plain facts recorded on the
			// committed view and by the §3.1.1 classifier. Supplying them opts the
			// protocol call into the degraded chain inside the policy.
			witnessLatched: this.witnessLatched,
			committedViewValid: this.committedViewValid(),
			committedViewSource: committedView?.source ?? "none",
			committedViewCols: committedView?.sourceCols,
			committedViewRows: committedView?.sourceRows,
			committedContentKind: committedView?.contentKind ?? "unknown",
			proofStatus,
			// Issue #288 D1 cap floor: the hard-latch absence is the policy's
			// recoverability fact — a trailing-only invalidation may pass
			// predicate 5 once the cap expires; a hard one never may.
			capRecoverable: this.proofHardInvalidatedThisBaseline !== this.baselineToken,
			budgetElapsed: this.budgetElapsed,
		});
		this.notReadyReason = decision.action === "wait" ? decision.reason : null;
		if (decision.action === "publish") {
			if (decision.reason === "external-output") {
				// Issue #334: external-output settles without a valid F proof, so keep
				// the sticky/hard proof latches intact (preserving #284 publish-only
				// recovery semantics and truthful settle diagnostics).
				this.publishabilityState = "ready";
				this.finishAttachTransition("external-output");
			} else {
				// Issue #284 §3.1.1 recovery is publish-only: the covered
				// classification precedes the full-view gates, so ONLY a policy
				// "publish" — a fully valid F for the current baseline/identity —
				// may clear the sticky failure fact. A wrong-geometry/intent F that
				// merely covers the proof channel must keep the degraded path
				// blocked (a covered-but-unpublishable F is exactly the shape the
				// degraded chain refuses via proof-status-covered).
				this.proofInvalidatedBaselineToken = null;
				this.proofHardInvalidatedThisBaseline = null;
				this.lastProofStickyInvalid = false;
				this.publishabilityState = "ready";
				this.finishAttachTransition("complete");
			}
		} else if (decision.action === "publish-degraded") {
			this.publishabilityState = "ready";
			this.finishAttachTransition("committed-degraded");
		} else if (decision.action === "wait") {
			this.publishabilityState = this.deadlineState === "expired" ? "unknown" : "wait";
		}
	}

	/** Issue #376: thin fact assembly for the pure local-sync readiness policy. */
	private evaluateLocalSyncAttachReady(): void {
		const baselineState = this.localHydrationState === "hydrating" ? "hydrating" : this.protocolBaselineState;
		const hasContent =
			(this.protocolBaselineState === "valid-content" && this.localHydrationState === "complete") ||
			(this.protocolBaselineState === "valid-empty" && this.localLiveOutputParsed);
		const decision = decideLocalSyncAttachReadiness({
			closed: this.closed,
			mode: this.attachMode,
			baselineState,
			localParseComplete: this.parserWritesInFlight === 0 && this.localHydrationState !== "hydrating",
			openSyncBlock: this.parserSyncOpen,
			hasContent,
			resizePending: this.localResizePending,
			liveSyncClosed: this.localLiveSyncClosed,
			liveNonSyncSettled: this.localLiveNonSyncSettled,
			externalOutputActive: this.externalOutputActive,
			hardTimeoutElapsed: this.localHardTimeoutElapsed,
		});
		this.notReadyReason = decision.action === "wait" ? decision.reason : null;
		if (decision.action === "publish") {
			this.publishabilityState = "ready";
			this.finishAttachTransition(decision.reason as AttachReadyReason);
		} else if (decision.action === "wait") {
			this.publishabilityState = this.localHardTimeoutElapsed ? "unknown" : "wait";
		}
	}

	/** Issue #288 D2: the SHARED recovery-facts snapshot behind the settle and
	 *  wait diagnostic records — the #284 settle-diagnostic assembly (enum
	 *  whitelisting via sanitizeViewProofEnumPair, numeric-only committedView
	 *  identity, token exclusion) moved here verbatim; the two event wrappers
	 * below add only their outcome field, so the whitelist logic is never
	 * duplicated. Numbers and finite enums only — never tokens, screen text,
	 * keys, or raw terminal data. */
	private buildAttachRecoveryFacts(): AttachRecoveryFacts {
		const committedView = this.committedView;
		const proof = sanitizeViewProofEnumPair(this.latestViewProof as Record<string, unknown> | null);
		return {
			notReadyReason: this.notReadyReason,
			publishabilityState: this.publishabilityState,
			deadlineState: this.deadlineState,
			witnessLatched: this.witnessLatched,
			budgetDeadline: this.attachStartedAt + ATTACH_RECOVERY_BUDGET_MS,
			budgetElapsed: this.budgetElapsed,
			proofStatus: this.lastProofStatus,
			proofStickyInvalid: this.lastProofStickyInvalid,
			committedView: committedView === null ? null : {
				// Numeric identity facts only: the local parser generation
				// (the committed view's epoch — identity.parser is the current
				// parser at every publish settle) and the geometry revision.
				// The connection/baseline tokens are deliberately omitted.
				generation: this.parserEpoch,
				geometryRevision: committedView.identity.geometryRevision,
				source: committedView.source,
				sourceCols: committedView.sourceCols,
				sourceRows: committedView.sourceRows,
				contentKind: committedView.contentKind,
			},
			latestViewProof: proof,
		};
	}

	/** Issue #284 §3.4/D5: the settle record. Captured inside
	 *  finishAttachTransition before the wait state resets, so it keeps the
	 *  LAST wait reason. Byte-identical to the pre-#288 settle payload (the
	 *  readyReason field still leads the details object). */
	private buildSettleDiagnostic(source: AttachReadyReason): AttachRecoveryDiagnosticPatch {
		return {
			source: "attach",
			level: "info",
			code: "attach_settle_ready",
			message: `attach settle ready via ${source}`,
			details: { readyReason: source, ...this.buildAttachRecoveryFacts() },
		};
	}

	/** Issue #288 D2: the wait record — the same recovery facts plus the
	 *  expired phase, and NO readyReason (a waiting attach has none). */
	private buildWaitExpiredDiagnostic(phase: AttachWaitExpiredPhase): AttachWaitExpiredDiagnosticPatch {
		return {
			source: "attach",
			level: "info",
			code: "attach_wait_expired",
			message: `attach wait expired at ${phase} deadline`,
			details: { phase, ...this.buildAttachRecoveryFacts() },
		};
	}

	/** Issue #288 D2: record a wait-phase expiry on the onDiagnostic channel.
	 *  Emitted only while the attach is still waiting and at most once per
	 *  phase per attach — a settled or closed component records nothing, and a
	 *  re-scheduled deadline (reconnect re-entry of startAttachSettle) cannot
	 *  duplicate the event. */
	private emitAttachWaitExpiredDiagnostic(phase: AttachWaitExpiredPhase): void {
		if (this.closed || !this.attaching) return;
		if (this.attachWaitDiagnosticEmitted[phase]) return;
		this.attachWaitDiagnosticEmitted[phase] = true;
		this.opts.onDiagnostic?.(this.buildWaitExpiredDiagnostic(phase));
	}

	/** Issue #312: geometry-gate facts on the onDiagnostic channel (info). */
	private emitGeometryDiagnostic(code: AttachGeometryDiagnosticPatch["code"], details: Record<string, unknown>): void {
		const patch: AttachGeometryDiagnosticPatch = { source: "attach", level: "info", code, message: code, details };
		this.opts.onDiagnostic?.(patch);
	}

	/** Issue #312 C3 (issue #316): fail closed on a wrapped hydrate. The resync is
	 *  bounded per connection (an older runner without begin sizes never receives
	 *  an early size-sync, so every resnapshot would overflow again); after the
	 *  cap the parser stays skipped until a successful replacement installs a
	 *  fresh parser. */
	private handleHydrateOverflow(term: XtermLike, scrollbackLines: number | undefined): void {
		this.hydrateOverflowSkip = true;
		this.commitOnOpenPending = false;
		const details = { baseY: term.buffer.active.baseY, scrollbackLines: scrollbackLines ?? null, cols: term.cols, rows: term.rows };
		if (this.hydrateOverflowResyncs < HYDRATE_OVERFLOW_RESYNC_CAP) {
			this.hydrateOverflowResyncs += 1;
			this.emitGeometryDiagnostic("hydrate_overflow", details);
			this.attachClient.requestResync("hydrate-overflow");
			return;
		}
		this.hydrateOverflowCapped = true;
		this.emitGeometryDiagnostic("hydrate_overflow_capped", { ...details, resyncs: this.hydrateOverflowResyncs });
	}

	private finishAttachTransition(source: AttachReadyReason): void {
		if (!this.attaching || this.closed) return;
		// Note: jiggle retry chain is NOT cancelled here — it survives the settle
		// transition because any successful jiggle triggers a fullRender which emits
		// \x1b[2J, self-cancelling the chain. Post-settle jiggles only occur when the
		// child consumed none of the earlier ones (the exact failure mode this
		// feature fixes); in that case the screen is already stale, so the trade-off
		// of a brief full-render flicker (which also clears any in-progress text
		// selection) is acceptable in exchange for self-healing. When the child is
		// healthy, the very first jiggle's fullRender is detected and the chain
		// stops before settle ends, so no post-settle jiggle fires at all.
		// Issue #284 §3.4: record which path settled BEFORE the wait state resets
		// (the diagnostic keeps the last wait reason; notReadyReason semantics are
		// unchanged — null once settled).
		const settleDiagnostic = this.buildSettleDiagnostic(source);
		this.attaching = false;
		this.publishabilityState = "ready";
		this.readyReason = source;
		this.notReadyReason = null;
		this.opts.onDiagnostic?.(settleDiagnostic);
		this.firstAttachSideEffectsApplied = true;
		if (this.attachSettleTimer !== null) {
			this.clock.clear(this.attachSettleTimer);
			this.attachSettleTimer = null;
		}
		if (this.attachHardTimeout !== null) {
			this.clock.clear(this.attachHardTimeout);
			this.attachHardTimeout = null;
		}
		this.clearAttachRecoveryBudget();
		this.clearLocalAttachTimers();
		this.stopLoadingTicker();
		// Force a full clear so the loading banner is replaced atomically by the settled
		// buffer, instead of diffing banner lines into buffer lines.
		this.scheduleRender(true);
		this.startDesyncProbe();
		// Issue #128: the settle transition is the single point where `attaching`
		// flips false (never re-armed), so these hooks run at most once per attach.
		this.attachColorSchemeBridge();
		// Use only the tracked TUI probe. An extra terminal.write(OSC 11) has
		// no local query owner, so handleInput's report branch forwards its
		// reply to the child PTY. Settle can precede the child's raw-mode
		// startup, making the line discipline echo that reply as visible
		// ^[]11;rgb:... text.
		this.reportRealTerminalColorScheme();
		this.reportRealTerminalCellSize();
	}

	/** Issue #128 D2: the local pi-tui consumes the child's color-scheme
	 * traffic (996 queries / 2031 notifications forwarded by D1) — reports
	 * never reach the child. onTerminalColorSchemeChange fires from that same
	 * consumption point, so the bridge repackages each event as a 997 report
	 * on the child pty, where the child's pi-tui parser consumes it. Once per
	 * attach (settle is single-shot + explicit guard); kill switch skips it. */
	private attachColorSchemeBridge(): void {
		if (process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES === "0") return;
		if (this.colorSchemeBridgeUnsubscribe) return;
		try {
			this.colorSchemeBridgeUnsubscribe = this.tui.onTerminalColorSchemeChange((scheme) => {
				if (!toColorSchemeReport(scheme)) return;
				this.pendingSchemeReport = { scheme };
				this.flushPendingSchemeReport();
			});
		} catch {
			/* best-effort: an unbridgeable TUI keeps pre-#128 behavior */
		}
	}

	/** Called on every terminal path (close() covers detach/dispose; the exit
	 * branch calls done() without close(), so it unsubscribes explicitly). */
	private detachColorSchemeBridge(): void {
		this.pendingSchemeReport = null;
		this.pendingCellSizeReport = null;
		this.childInputReady = false;
		const unsubscribe = this.colorSchemeBridgeUnsubscribe;
		this.colorSchemeBridgeUnsubscribe = null;
		if (!unsubscribe) return;
		try {
			unsubscribe();
		} catch {
			/* best-effort: a stale listener must not block teardown */
		}
	}

	/** Issue #148/#161: at settle, ask the REAL terminal itself (feature-detected
	 * public query API — pi-tui >= 0.99 renamed it to queryTerminalColors) and
	 * hand the child an unconditional 997 color-scheme report. One probe per
	 * attach; the pre-#148 silence on failure is now observable via
	 * onDiagnostic. Same kill switch as #128 D1-D3. */
	private reportRealTerminalColorScheme(): void {
		if (process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES === "0") {
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ outcome: "suppressed" }));
			return;
		}
		void this.probeAndReportRealTerminalColorScheme();
	}

	private async probeAndReportRealTerminalColorScheme(): Promise<void> {
		const probe = resolveProbeApi(this.tui as never);
		if (probe.api === "none") {
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: "none", outcome: "no_probe_api" }));
			return;
		}
		let result: { rgb?: RgbColor; anyColors: boolean };
		try {
			result = await probe.invoke(
				this.tui as never,
				REAL_TERMINAL_SCHEME_PROBE_TIMEOUT_MS,
				(colors) => this.handleLateSettleColors(probe.api, colors),
			);
		} catch {
			/* best-effort: a failed probe keeps the pre-#148 behavior, but recorded */
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: probe.api, outcome: "error" }));
			return;
		}
		const rgb = result?.rgb;
		if (!rgb) {
			// Outcome rule (spec §2.3): any color answered but no background =>
			// no_background; nothing answered at all => timeout. The old API only
			// queries OSC 11, so its undefined is always a timeout.
			const outcome = result && result.anyColors ? "no_background" : "timeout";
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: probe.api, outcome }));
			return;
		}
		this.deliverSettleScheme(colorSchemeForBackgroundRgb(rgb) ?? undefined, probe.api, false);
	}

	/** pi-tui >= 0.99 late replies: deliver only when the scheme differs from
	 * what was already sent (sentScheme starts null and never matches, so the
	 * timeout-then-late path delivers). Closed => dropped, but recorded. */
	private handleLateSettleColors(api: "colors" | "background" | "none", colors: unknown): void {
		if (this.closed) {
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: api, outcome: "dropped_closed" }));
			return;
		}
		const rgb = backgroundRgbFromTerminalColors(colors as never);
		const scheme = rgb ? colorSchemeForBackgroundRgb(rgb) ?? undefined : undefined;
		if (!scheme) return;
		if (this.sentScheme === scheme && this.childInputReady) {
			this.pendingSchemeReport = null;
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: api, outcome: "duplicate_skipped" }));
			return;
		}
		this.deliverSettleScheme(scheme, api, true);
	}

	private deliverSettleScheme(scheme: TerminalColorScheme | undefined, api: "colors" | "background" | "none", late: boolean): void {
		if (!scheme || this.closed) return;
		const data = toColorSchemeReport(scheme);
		if (!data) return;
		// CR round-1 advisory: send() silently no-ops while the control socket is
		// disconnected (hard-timeout settle before the host finished connecting).
		// Claiming "reported" there would be a lie the dedup then acts on, so
		// record the drop and leave sentScheme unset — a later same-scheme late
		// reply re-attempts instead of being swallowed as duplicate_skipped.
		if (!this.connected) {
			this.opts.onDiagnostic?.(buildSettleSchemePatch({ probeApi: api, outcome: "dropped_disconnected" }));
			return;
		}
		if (!this.childInputReady) {
			// Settle/probe completion is not a child-readiness handshake. Keep
			// only the latest scheme, then send when the child enters raw mode.
			this.pendingSchemeReport = { scheme, api, late };
			return;
		}
		this.sentScheme = scheme;
		this.send({ type: "input", data });
		const details: { probeApi: "colors" | "background" | "none"; outcome: "reported"; report: string; late?: boolean } = {
			probeApi: api,
			outcome: "reported",
			report: scheme === "light" ? "997;2" : "997;1",
		};
		if (late) details.late = true;
		this.opts.onDiagnostic?.(buildSettleSchemePatch(details));
	}

	private updateChildInputReadiness(data: string): void {
		// Scan only LIVE bytes, not warm-start history. A reused xterm buffer
		// can still have the old child's paste mode enabled during cold boot.
		const input = this.childInputModeCarry + data;
		for (const match of input.matchAll(/\x1b\[\?2004([hl])/g)) {
			this.childInputReady = match[1] === "h";
		}
		// Keep at most an incomplete eight-byte mode sequence across chunks.
		this.childInputModeCarry = input.slice(-7);
	}

	private flushPendingSchemeReport(): void {
		if (this.closed || !this.connected || !this.childInputReady) return;
		const pending = this.pendingSchemeReport;
		this.pendingSchemeReport = null;
		if (!pending) return;
		if (pending.api) this.deliverSettleScheme(pending.scheme, pending.api, pending.late ?? false);
		else this.send({ type: "input", data: toColorSchemeReport(pending.scheme) });
	}

	/** Issue #392: synthesize an XTWINOPS CSI 6 cell-size report from the outer
	 * host pi-tui's already-resolved cell dimensions so the child Pi lays out
	 * Kitty inline images with the real terminal's pixel aspect ratio. */
	private reportRealTerminalCellSize(): void {
		if (this.closed) return;
		if (process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES === "0" || process.env.AGENT_BOARD_FORWARD_IMAGES === "0") {
			this.opts.onDiagnostic?.(buildSettleCellSizePatch({ outcome: "suppressed" }));
			return;
		}
		let dims: { widthPx: number; heightPx: number } | null | undefined;
		try {
			const reader = this.opts.getCellDimensions ?? (typeof getHostCellDimensions === "function" ? getHostCellDimensions : undefined);
			dims = reader ? reader() : undefined;
		} catch {
			this.opts.onDiagnostic?.(buildSettleCellSizePatch({ outcome: "error" }));
			return;
		}
		const resolved = resolveAttachCellSizeReport(dims);
		if (resolved.outcome !== "ready") {
			this.opts.onDiagnostic?.(buildSettleCellSizePatch({ outcome: resolved.outcome }));
			return;
		}
		this.deliverCellSizeReport({ report: resolved.report, widthPx: resolved.widthPx, heightPx: resolved.heightPx });
	}

	private deliverCellSizeReport(entry: { report: string; widthPx: number; heightPx: number }): void {
		if (this.closed) return;
		if (!this.connected) {
			// Retain the report across a pre-connect hard-timeout settle or
			// transient disconnect; flushPendingCellSizeReport() gates on both
			// connected and childInputReady and delivers once reconnected.
			this.pendingCellSizeReport = entry;
			this.opts.onDiagnostic?.(buildSettleCellSizePatch({ outcome: "dropped_disconnected", widthPx: entry.widthPx, heightPx: entry.heightPx }));
			return;
		}
		if (!this.childInputReady) {
			this.pendingCellSizeReport = entry;
			return;
		}
		this.send({ type: "input", data: entry.report });
		this.opts.onDiagnostic?.(buildSettleCellSizePatch({
			outcome: "reported",
			widthPx: entry.widthPx,
			heightPx: entry.heightPx,
			report: `${entry.heightPx};${entry.widthPx}`,
		}));
	}

	private flushPendingCellSizeReport(): void {
		if (this.closed || !this.connected || !this.childInputReady) return;
		const pending = this.pendingCellSizeReport;
		this.pendingCellSizeReport = null;
		if (!pending) return;
		this.deliverCellSizeReport(pending);
	}

	private startDesyncProbe(): void {
		this.stopDesyncProbe();
		// The probe is deliberately NOT hooked into the render path: rendering is
		// event-driven (socket output / keypress / resize) and stops exactly when
		// desync strikes (output goes quiet). A self-contained timer is the only
		// way an idle desynced screen gets its self-heal without user action.
		this.desyncProbeTimer = setInterval(() => this.checkDesync(), DESYNC_PROBE_INTERVAL_MS);
		this.desyncProbeTimer.unref?.();
	}

	private stopDesyncProbe(): void {
		if (this.desyncProbeTimer) {
			clearInterval(this.desyncProbeTimer);
			this.desyncProbeTimer = null;
		}
	}

	/**
	 * Runtime desync backstop (issue #11). Seven gates, cheapest first:
	 * settled+connected, child is a TUI (frame seen), chain idle, output quiet,
	 * heal rate limit, misaligned cursor. All pass → heal() re-arms
	 * shrink-and-hold; the child's fullRender clear then restores the size
	 * and repaints a consistent screen.
	 */
	private checkDesync(): void {
		if (this.closed || this.attaching || !this.connected) return; // gates 1, 7
		// Protocol mode owns screen correctness via canonical frames (issue #91
		// phase 4, CR R1 advisory): a "misaligned cursor" there is frame content
		// or a stale-frame transient that resync heals — a jiggle heal would fire
		// resize pulses in a mode whose e2e pins zero resizes. The undecided
		// window keeps legacy semantics on purpose: until the snapshot answer
		// arrives the jiggle IS armed and the legacy fallthrough owns the screen.
		if (this.attachMode === "protocol") return;
		const chain = this.jiggleRetry.getState();
		if (!chain.tuiFrameSeen) return; // gate 2: shell/vim children never heal
		if (!chain.stopped || chain.held) return; // gate 5: attach/heal chain active
		const now = this.nowFn();
		if (now - this.lastOutputAt <= DESYNC_QUIET_MS) return; // gate 4: streaming
		if (now - this.lastHealAt <= HEAL_RATELIMIT_MS) return; // gate 6: rate limit
		const height = this.bodyHeight();
		this.clampViewportTop(height);
		const start = this.viewportTop ?? this.bottomViewportTop(height);
		const buf = this.term.buffer.active;
		if (detectCursorDesync(buf, projectPtyCursor(buf, start, height)) !== "misaligned") return; // gate 3
		this.lastHealAt = now;
		this.jiggleRetry.heal(this.cols, this.rows);
	}

	private clearMouseRefreshTimers(): void {
		for (const timer of this.mouseRefreshTimers) clearTimeout(timer);
		this.mouseRefreshTimers = [];
	}

	/**
	 * Legacy-path jiggle arming (issue #91 phase 4, issue #267): never arm
	 * while attachMode is "undecided" — a late (>100ms) snapshot_begin on a
	 * modern runner would race a shrink resize, truncating row 0 on
	 * alternate-screen buffers or tripping a spurious geometry revision. Only
	 * arm once legacy mode is decided and the socket is connected.
	 */
	private armLegacyJiggle(): void {
		if (this.closed || !this.connected || this.attachMode !== "legacy") return;
		this.jiggleRetry.start(this.cols, this.rows);
	}

	private clearRetry(): void {
		if (!this.retryTimer) return;
		clearTimeout(this.retryTimer);
		this.retryTimer = null;
	}

	private clearGracefulSocketCloseTimer(): void {
		if (!this.gracefulSocketCloseTimer) return;
		clearTimeout(this.gracefulSocketCloseTimer);
		this.gracefulSocketCloseTimer = null;
	}

	/** Issue #170: an open reply window arms exactly one timer. Fragments do not
	 * re-arm it (the window is anchored at the head); a timer that fires while
	 * the window is still open — a newer head moved `since` forward — re-arms
	 * instead of dropping the still-open sequence. */
	private armReplyGuardTimer(): void {
		if (this.replyGuardTimer) return;
		this.replyGuardTimer = setTimeout(() => {
			this.replyGuardTimer = null;
			this.replyGuard?.expire(this.nowFn());
			if (this.replyGuard?.pendingSince() !== null) this.armReplyGuardTimer();
		}, REPLY_GUARD_WINDOW_MS);
		this.replyGuardTimer.unref?.();
	}

	private clearReplyGuardTimer(): void {
		if (!this.replyGuardTimer) return;
		clearTimeout(this.replyGuardTimer);
		this.replyGuardTimer = null;
	}

	private enableMouseScroll(): void {
		if (!this.ownsOuterMouseMode()) return;
		try {
			this.tui.terminal.write(XTSHIFTESCAPE_SELECT);
			this.tui.terminal.write(MOUSE_ENABLE);
		} catch {
			/* best-effort: some terminals reject these sequences; mouse reporting is optional */
		}
	}

	/** Issue #169: in fullscreen mode TuiAltScreen owns outer-terminal mouse
	 * reporting (asserted once at startup, never re-asserted) — writing any
	 * mouse-mode sequence from here can only downgrade or kill it. tui.mode is
	 * typed non-optional but old pi runtimes lack it; the strict inequality
	 * then keeps today's (regular) behavior. */
	private ownsOuterMouseMode(): boolean {
		return shouldOwnOuterMouseMode(this.tui.mode, this.mouseScrollEnabled());
	}

	private mouseScrollEnabled(): boolean {
		const mode = (process.env.AGENT_BOARD_ATTACH_MOUSE ?? "").trim().toLowerCase();
		if (mode === "0" || mode === "off" || mode === "false") return false;
		if (mode === "1" || mode === "on" || mode === "true" || mode === "classic") return true;
		if ((process.env.AGENT_BOARD_ENABLE_MOUSE_SCROLL ?? "").trim() === "0") return false;
		return true;
	}

	private refreshMouseScrollMode(): void {
		this.clearMouseRefreshTimers();
		if (!this.mouseScrollEnabled()) return;
		for (const delay of [0, 50, 250]) {
			const timer = setTimeout(() => {
				if (!this.closed) this.enableMouseScroll();
			}, delay);
			timer.unref?.();
			this.mouseRefreshTimers.push(timer);
		}
	}

	private disableMouseScroll(): void {
		if (!this.ownsOuterMouseMode()) return;
		try {
			this.tui.terminal.write(MOUSE_DISABLE);
		} catch {
			/* best-effort: terminal may already be gone at teardown */
		}
	}

	private handleMouseInputChunk(events: Array<{ raw: string; mouse: { button: number; row: number; col: number; action: string } }>): boolean {
		let handled = false;
		for (const entry of events) {
			const { mouse, raw } = entry;
			if ((mouse.button & 64) !== 0) {
				handled = true;
				const wheelButton = mouse.button & 3;
				const wheel = wheelButton === 0 ? 1 : wheelButton === 1 ? -1 : 0;
				if (wheel === 0) continue;
				this.clearPendingClick();
				this.clearSelection();
				if (!this.tryScrollBy(wheel * this.mouseWheelLines)) this.send({ type: "input", data: raw });
				continue;
			}
			handled = true;
			this.handleLocalMouseEvent(mouse);
		}
		return handled;
	}

	private updateSelectionAutoScroll(row: number, col: number): void {
		this.selectionAutoScrollMouse = { row, col };
		if (!this.selection || !this.selectionDragging) return this.clearSelectionAutoScroll(false);
		const lines = selectionDragScrollLines(row, this.bodyHeight());
		if (lines === 0) return this.clearSelectionAutoScroll(false);
		if (this.selectionAutoScrollTimer && this.selectionAutoScrollLines === lines) return;
		this.clearSelectionAutoScroll(false);
		this.selectionAutoScrollLines = lines;
		this.selectionAutoScrollTimer = setInterval(() => this.tickSelectionAutoScroll(), 50);
		this.selectionAutoScrollTimer.unref?.();
	}

	private tickSelectionAutoScroll(): void {
		if (this.closed || !this.selection || !this.selectionDragging || !this.selectionAutoScrollMouse || !this.selectionAutoScrollLines) {
			this.clearSelectionAutoScroll();
			return;
		}
		const changed = this.tryScrollBy(this.selectionAutoScrollLines);
		const point = this.mousePointForEvent(this.selectionAutoScrollMouse.row, this.selectionAutoScrollMouse.col, true);
		if (point) this.selection.focus = point;
		if (!changed) this.clearSelectionAutoScroll(false);
	}

	private clearSelectionAutoScroll(clearPointer = true): void {
		if (this.selectionAutoScrollTimer) {
			clearInterval(this.selectionAutoScrollTimer);
			this.selectionAutoScrollTimer = null;
		}
		this.selectionAutoScrollLines = 0;
		if (clearPointer) this.selectionAutoScrollMouse = null;
	}

	private handleLocalMouseEvent(mouse: { button: number; row: number; col: number; action: string }): void {
		const primary = (mouse.button & 3) === 0;
		const middleButton = (mouse.button & 3) === 1;
		if (mouse.action === "press") {
			this.clearSelectionAutoScroll();
			if (middleButton) {
				// Middle-click paste: forward the X11 PRIMARY selection to the hosted
				// session as input, mimicking the terminal-native middle-click paste
				// that mouse reporting (kept on for wheel scrolling) would swallow.
				this.pastePrimarySelection();
				this.clearPendingClick();
				this.clearSelection();
				return;
			}
			if (!primary) {
				this.clearPendingClick();
				this.clearSelection();
				return;
			}
			const point = this.mousePointForEvent(mouse.row, mouse.col, false);
			if (!point) {
				this.clearPendingClick();
				this.clearSelection();
				return;
			}
			if (this.isDoubleClickCandidate(point)) this.clearPendingClick();
			this.selection = { anchor: point, focus: point, screenAnchor: { row: mouse.row, col: mouse.col } };
			this.selectionDragging = false;
			this.scheduleRender();
			return;
		}
		if (!this.selection) return;
		if (mouse.action === "move") {
			if (!primary) return;
			const point = this.mousePointForEvent(mouse.row, mouse.col, true);
			if (!point) return;
			this.selection.focus = point;
			this.selectionDragging = true;
			this.updateSelectionAutoScroll(mouse.row, mouse.col);
			this.scheduleRender();
			return;
		}
		if (mouse.action === "release") {
			this.clearSelectionAutoScroll();
			const point = this.mousePointForEvent(mouse.row, mouse.col, true);
			if (point) this.selection.focus = point;
			// Issue #187: a Warp fast flick arrives as press + release with no motion
			// event, so the move flag alone cannot decide. Compare the RAW reported
			// screen cells (never the clamped buffer points, whose base drifts as the
			// session streams).
			const shouldCopy = selectionReleaseIsDrag({
				dragging: this.selectionDragging,
				pressScreen: this.selection.screenAnchor,
				releaseScreen: { row: mouse.row, col: mouse.col },
			});
			this.selectionDragging = false;
			if (shouldCopy) {
				this.clearPendingClick();
				this.lastClickPoint = null;
				this.lastClickAt = 0;
				this.copySelectionToClipboard();
				this.clearSelection();
				return;
			}
			if (!point) {
				this.clearPendingClick();
				this.clearSelection();
				return;
			}
			if (this.isDoubleClickCandidate(point)) {
				this.clearPendingClick();
				this.lastClickPoint = null;
				this.lastClickAt = 0;
				if (!this.selectWordAtPoint(point)) this.selection = null;
				this.scheduleRender();
				return;
			}
			this.lastClickPoint = point;
			this.lastClickAt = Date.now();
			this.schedulePendingClick(point);
		}
	}

	private interactionLine(lineIndex: number): BufferLineLike | null {
		if (this.usesCommittedProjection()) return this.committedLineAt(lineIndex);
		return this.term.buffer.active.getLine(lineIndex) ?? null;
	}

	private interactionNullCell(): BufferCellLike {
		return this.usesCommittedProjection() ? SnapshotCell.empty() : this.term.buffer.active.getNullCell();
	}

	private mousePointForEvent(row: number, col: number, clampToBody: boolean): MousePoint | null {
		const height = this.bodyHeight();
		const bodyRow = row - 2;
		if (!clampToBody && (bodyRow < 0 || bodyRow >= height)) return null;
		const clampedRow = clampInt(bodyRow, 0, Math.max(0, height - 1));
		if (this.usesCommittedProjection()) {
			const view = this.activeCommittedView();
			if (view === null) return null;
			const line = clampInt(view.start + clampedRow, view.start, Math.max(view.start, view.end - 1));
			return { line, col: clampInt(col - 1, 0, Math.max(0, this.cols - 1)) };
		}
		this.clampViewportTop(height);
		const start = this.viewportTop ?? this.bottomViewportTop(height);
		const line = clampInt(start + clampedRow, 0, Math.max(0, this.term.buffer.active.length - 1));
		const cellCol = clampInt(col - 1, 0, Math.max(0, this.cols - 1));
		return { line, col: cellCol };
	}

	private isDoubleClickCandidate(point: MousePoint): boolean {
		return !!this.lastClickPoint && Date.now() - this.lastClickAt <= DOUBLE_CLICK_MS && sameMousePoint(this.lastClickPoint, point);
	}

	private schedulePendingClick(point: MousePoint): void {
		this.clearPendingClick();
		this.pendingClickTimer = setTimeout(() => {
			this.pendingClickTimer = null;
			this.lastClickPoint = null;
			this.lastClickAt = 0;
			if (this.closed) return;
			this.openLinkAtPoint(point);
			this.selection = null;
			this.selectionDragging = false;
			this.tui.requestRender();
		}, DOUBLE_CLICK_MS);
		this.pendingClickTimer.unref?.();
	}

	private clearPendingClick(): void {
		if (!this.pendingClickTimer) return;
		clearTimeout(this.pendingClickTimer);
		this.pendingClickTimer = null;
	}

	private selectWordAtPoint(point: MousePoint): boolean {
		const line = this.interactionLine(point.line);
		if (!line) return false;
		const reusable = this.interactionNullCell();
		const range = findWordRangeAtCells(asciiCellsForBufferLine(line, reusable), point.col);
		if (!range) return false;
		this.selection = {
			anchor: { line: point.line, col: range.start },
			focus: { line: point.line, col: range.end },
		};
		this.selectionDragging = false;
		this.copySelectionToClipboard();
		return true;
	}

	private canInteractWithTerminalBody(): boolean {
		if (this.closed) return false;
		if (this.modernCommittedMode() && this.emptyResetPending) return false;
		if (this.showHydrateOverflowRecovery()) return this.recoveryViewValid();
		return !this.attaching && this.receivedOutput;
	}

	private openLinkAtPoint(point: MousePoint): boolean {
		const target = this.linkAtPoint(point);
		return target ? (this.opts.openExternal ?? openExternalTarget)(target) : false;
	}

	private linkAtPoint(point: MousePoint): string | null {
		const line = this.interactionLine(point.line);
		if (!line) return null;
		const reusable = this.interactionNullCell();
		const cell = line.getCell(point.col, reusable);
		const osc8 = cell ? osc8UriForCell(this.term, cell) : "";
		if (osc8) return osc8;
		return findHttpUrlAtCells(asciiCellsForBufferLine(line, reusable), point.col);
	}

	private clearSelection(): void {
		this.clearSelectionAutoScroll();
		if (!this.selection && !this.selectionDragging) return;
		this.selection = null;
		this.selectionDragging = false;
		this.scheduleRender();
	}

	private copySelectionToClipboard(): void {
		const text = this.selectionText();
		if (!text) return;
		const seq = osc52CopySequence(text);
		if (seq) {
			try {
				this.tui.terminal.write(seq);
			} catch {
				/* best-effort: OSC52 clipboard support is optional */
			}
		}
		// Also mirror the selection into the X11 PRIMARY selection so the rest of the
		// desktop can middle-click-paste it — closes the loop with pastePrimarySelection().
		this.writePrimarySelection(text);
	}

	/**
	 * Middle-click paste. Reads the X11 selection (PRIMARY by default, or CLIPBOARD via
	 * AGENT_BOARD_ATTACH_PASTE_SOURCE=clipboard) via xclip and forwards it to the hosted
	 * session as input, mimicking the terminal-native middle-click paste that mouse
	 * reporting (kept on for wheel scrolling) would otherwise swallow. Silent no-op when
	 * xclip is absent or AGENT_BOARD_ATTACH_NATIVE_PASTE=0.
	 */
	private pastePrimarySelection(): void {
		if (process.env.AGENT_BOARD_ATTACH_NATIVE_PASTE === "0") return;
		try {
			const child = spawn("xclip", ["-o", "-selection", resolvePasteSelectionSource(process.env.AGENT_BOARD_ATTACH_PASTE_SOURCE)], { stdio: ["ignore", "pipe", "ignore"] });
			const decoder = createUtf8StreamDecoder();
			let out = "";
			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					/* the child may have already exited before the timeout fired */
				}
			}, 800);
			child.stdout?.on("data", (chunk: Buffer | string) => {
				out += decoder.write(chunk);
			});
			child.on("error", () => clearTimeout(timer));
			child.on("close", () => {
				clearTimeout(timer);
				out += decoder.end();
				if (!this.closed && out) this.send({ type: "input", data: out });
			});
		} catch {
			/* silent no-op when xclip is absent — documented contract of this helper */
		}
	}

	/** Write `text` to the X11 PRIMARY selection so other apps can middle-click-paste it. */
	private writePrimarySelection(text: string): void {
		if (process.env.AGENT_BOARD_ATTACH_NATIVE_PASTE === "0") return;
		try {
			const child = spawn("xclip", ["-selection", "primary"], { stdio: ["pipe", "ignore", "ignore"] });
			child.stdin?.on("error", () => {});
			child.on("error", () => {});
			child.stdin?.end(text);
		} catch {
			/* silent no-op when xclip is absent */
		}
	}

	private selectionText(): string {
		const range = normalizeSelection(this.selection);
		if (!range) return "";
		const reusable = this.interactionNullCell();
		const parts: string[] = [];
		for (let lineIndex = range.start.line; lineIndex <= range.end.line; lineIndex++) {
			const line = this.interactionLine(lineIndex);
			if (!line) {
				parts.push("");
				continue;
			}
			const from = lineIndex === range.start.line ? range.start.col : 0;
			const to = lineIndex === range.end.line ? range.end.col : line.length - 1;
			let text = "";
			for (let x = Math.max(0, from); x <= Math.max(from, to); x++) {
				const cell = line.getCell(x, reusable);
				if (!cell || cell.getWidth() === 0) continue;
				text += cell.getChars() || " ";
			}
			parts.push(text.replace(/\s+$/u, ""));
		}
		return parts.join("\n").replace(/^\n+|\n+$/gu, "");
	}

	private currentSize(): { cols: number; rows: number } {
		// SAFETY: duck-typed read — Pi TUI's Terminal type does not consistently expose
		// cols/columns/rows across versions (see resizeIfNeeded below). Runtime
		// fallbacks (120/24) keep this safe when the fields are absent.
		const term = this.tui.terminal as unknown as { cols?: number; columns?: number; rows?: number } | undefined;
		return {
			cols: Math.max(20, term?.cols ?? term?.columns ?? 120),
			rows: Math.max(5, (term?.rows ?? 24) - 2),
		};
	}

	private resizeIfNeeded(width: number): void {
		const size = this.currentSize();
		// Render width is authoritative inside ctx.ui.custom; terminal.cols is not
		// consistently exposed by all Pi TUI versions.
		size.cols = Math.max(20, width);
		if (size.cols === this.cols && size.rows === this.rows) {
			// A same-size render after the early protocol size-sync consumes that
			// one-shot pair; it must not mint another intent.
			if (this.pendingEarlySyncTarget === `${size.cols}x${size.rows}`) this.pendingEarlySyncTarget = null;
			return;
		}
		this.cols = size.cols;
		this.rows = size.rows;
		if (this.attaching && this.localSyncProtocolMode()) {
			this.localResizePending = true;
			this.localLiveSyncClosed = false;
			this.localLiveNonSyncSettled = false;
			this.clearLocalNonSyncSettleTimer();
		}
		this.noteGeometryIntent(size.cols, size.rows);
		// A real terminal resize supersedes the hold protocol: cancel any armed
		// hold and adopt the new size as the baseline (guard G4, issue #25).
		this.jiggleRetry.notifyExternalResize(size.cols, size.rows);
		this.term.resize(this.cols, this.rows);
		// Issue #205: reflow after a resize rewrites baseY, so the previous hydrate
		// floor no longer describes the buffer. Re-base it on the observed baseY —
		// losing local history is the safe side of this trade. A zero floor means no
		// hydrate has established one yet, so a legacy attach keeps its replayed
		// scrollback as real local history.
		if (this.historyFloor > 0) this.historyFloor = this.term.buffer.active.baseY;
		this.sendResize();
		this.enableMouseScroll();
	}

	/** A differing resize is exactly one local geometry revision/intent; an
	 *  applied ack is not completion, only a matching proof is. */
	private noteGeometryIntent(cols = this.cols, rows = this.rows, options: { early?: boolean } = {}): void {
		const target = `${cols}x${rows}`;
		if (options.early === true) {
			// Every actual early size-sync/mismatch advances once. De-dup is
			// ONLY early→next render; early→early is never collapsed. The latest
			// pending target is consumed by the next render of that target.
			this.pendingEarlySyncTarget = target;
		} else if (this.pendingEarlySyncTarget === target) {
			// The next render of the same target consumes the early pair.
			this.pendingEarlySyncTarget = null;
			return;
		} else {
			this.pendingEarlySyncTarget = null;
		}
		this.geometryRevision += 1;
		this.runnerGeometryRevision += 1;
		this.resizeIntentId = this.runnerGeometryRevision;
		this.resizeIntentRequired = true;
		this.resizeIntentSatisfied = false;
		// Issue #312 C4: every new intent re-closes the commit gate and starts a
		// fresh degraded deadline — the attach budget is a per-view fact and must
		// not let later resizes bypass the gate.
		this.commitOnOpenPending = false;
		this.commitGateBlockedEmitted = false;
		if (this.useFrameWitness) this.armCommitGateDeadline();
		this.resizeIntentProofSeq = null;
		this.committedView = null;
		this.recoveryView = null;
		this.recoveryGeneration = null;
		this.invalidateViewProof("geometry-resize");
	}

	/** Issue #312 C4: arm the per-intent degraded deadline — one shot that opens
	 *  the gate (degraded) even when no F ever arrives. Clears any existing
	 *  timer and the elapsed flag. */
	private armCommitGateDeadline(): void {
		this.commitGateDeadlineElapsed = false;
		if (this.commitGateDeadlineTimer !== null) this.clock.clear(this.commitGateDeadlineTimer);
		this.commitGateDeadlineTimer = this.clock.schedule(() => {
			this.commitGateDeadlineTimer = null;
			if (this.closed) return;
			this.commitGateDeadlineElapsed = true;
			this.requestDegradedCommit();
		}, ATTACH_RECOVERY_BUDGET_MS);
	}

	private sendResize(cols = this.cols, rows = this.rows): void {
		// Phase 5 (D4): enveloped resize when the host has an instance fence
		// (correlated applied/superseded acks; starting-window host_starting is
		// retried client-side); legacy plain message otherwise. Both paths reach
		// the same runner resize handler.
		if (!this.attachClient.sendControl("resize", { cols, rows })) {
			this.send({ type: "resize", cols, rows });
		}
		this.clampViewportTop(this.bodyHeight());
	}

	/** Feed socket output into the jiggle retry controller (clear/frame detection). */
	private checkClearSequence(data: string): void {
		this.jiggleRetry.feed(data);
	}

	/** Issue #185: forward one synthesized SGR wheel report so an alternate-screen
	 * child scrolls its own viewport (the attach's scrollback is inert there).
	 * One report per received event — the child applies its own acceleration,
	 * exactly as it would for a real terminal. Coordinates are child-screen
	 * cells: the normalized event is zero-based and local to this overlay, the
	 * body starts at local row 1 (header row 0, footer last row), and SGR is
	 * one-based. */
	private forwardWheelToChild(linesUp: number, event: TuiMouseEvent): void {
		this.send({
			type: "input",
			data: encodeWheelReport(linesUp > 0 ? "up" : "down", {
				col: clampInt(event.x + 1, 1, this.cols),
				row: clampInt(event.y, 1, Math.max(1, this.bodyHeight())),
				// Issue #214: the overlay already received the Alt bit from pi-tui; carry it
				// into the synthesized report so the child keeps its 5x wheel accelerator.
				alt: event.alt === true,
			}),
		});
	}

	private tryScrollBy(linesUp: number): boolean {
		const height = this.bodyHeight();
		if (this.usesCommittedProjection()) {
			// The committed view is the only visible cache. Record the requested
			// viewport intent but let the child own history: the display stays on
			// the current complete range until a later verified boundary.
			const intent = scrollViewportTop(this.viewportTop, this.bottomViewportTop(height), linesUp, this.scrollFloorStart(height));
			this.viewportTop = intent.viewportTop;
			return false;
		}
		const result = scrollViewportTop(this.viewportTop, this.bottomViewportTop(height), linesUp, this.scrollFloorStart(height));
		this.viewportTop = result.viewportTop;
		if (result.changed) this.requestScrollRender();
		return result.changed;
	}

	private tryScrollToTop(): boolean {
		const height = this.bodyHeight();
		const floorStart = this.scrollFloorStart(height);
		// Issue #205: compare against follow-bottom rather than against 0. A legacy
		// attach has `historyFloor === 0`, so `floorStart` is 0 while `bottom` is not —
		// this is then provably the parent "no local history" guard, and Home still
		// scrolls the local viewport to line 0. A hydrated overflow frame sits at
		// `floorStart === bottom`, so Home is forwarded to the child instead of being
		// spent scrolling hydration residue.
		if (floorStart >= this.bottomViewportTop(height) || this.viewportTop === floorStart) return false;
		this.viewportTop = floorStart;
		this.requestScrollRender();
		return true;
	}

	private tryScrollToBottom(): boolean {
		if (this.viewportTop === null) return false;
		this.viewportTop = null;
		this.requestScrollRender();
		return true;
	}

	private scrollToBottom(): void {
		this.viewportTop = null;
		this.requestScrollRender();
	}

	private requestScrollRender(): void {
		this.scheduleRender();
	}

	private bodyHeight(): number {
		return Math.max(1, (this.tui.terminal?.rows ?? 24) - 2);
	}

	private pageSize(): number {
		return Math.max(1, this.bodyHeight() - 2);
	}

	private bottomViewportTop(height: number): number {
		const buf = this.term.buffer.active;
		const bottom = Math.min(buf.length, buf.baseY + this.rows);
		return Math.max(0, bottom - height);
	}

	/** Issue #205: lowest buffer line the local viewport may scroll to — the bottom
	 * minus the rows the runner vouched for as real scrollback. */
	private scrollFloorStart(height: number): number {
		const bottom = this.bottomViewportTop(height);
		return Math.max(0, bottom - scrollableHistoryLines(this.term.buffer.active.baseY, this.historyFloor));
	}

	/** Issue #207: re-assert the outer terminal mouse mode when the full-screen TUI owns it.
	 *  pi-tui writes ENABLE_MOUSE exactly once in `beforeTerminalStart` and never again, so a
	 *  single lost handshake (WezTerm on Windows is the reported case) turns every wheel
	 *  notch into an arrow key for the rest of the session: pi-tui keeps dispatching mouse
	 *  events that never arrive, and the attach surface only ever sees `[A`/`[B`.
	 *  The sequence is pi-tui's own multiplexer-aware choice, so hover (1003) and focus
	 *  (1004) reporting cannot be downgraded. We never write the disable form here, so this
	 *  cannot break pi's own state either (the #173 contract stays intact). */
	private assertFullscreenMouseMode(): void {
		if (this.tui.mode !== "fullscreen") return;
		if (!this.mouseScrollEnabled()) return;
		try {
			this.tui.terminal.write(fullscreenMouseEnableSequence());
		} catch {
			/* best-effort: a dead terminal must not break attach */
		}
	}

	private clampViewportTop(height: number): void {
		if (this.viewportTop === null) return;
		// scrollViewportTop snaps a below-floor viewport up to the floor, so a floor
		// that rose after the viewport parked (hydrate/resize) has to settle here too.
		this.viewportTop = clampInt(this.viewportTop, this.scrollFloorStart(height), this.bottomViewportTop(height));
	}

	private send(msg: Record<string, unknown>): void {
		if (!this.socket || !this.connected) return;
		this.socket.write(JSON.stringify(msg) + "\n");
	}

	private onSocketData(text: string): void {
		this.parserBuffer += text;
		const lines = this.parserBuffer.split("\n");
		this.parserBuffer = lines.pop() ?? "";
		let needsRender = false;
		let suppressGenerationRender = false;
		for (const line of lines) {
			if (!line.trim()) continue;
			try {
				const msg = JSON.parse(line);
				// Protocol-managed messages (snapshot windows, seq-checked live
				// output, recovery) are consumed by the attach client and re-emitted
				// through handleAttachEvent. UI-owned messages (hello/status/
				// editor_state/exit/error) and pre-decision broadcast output return
				// false and fall through to the legacy path below.
				if (this.attachClient.handleMessage(msg)) continue;
				if (msg.type === "output" && typeof msg.data === "string") {
					this.pushOutput(msg.data, { forwardProtocols: true });
					this.checkClearSequence(msg.data);
					continue;
				}
				if (msg.type === "hello" || msg.type === "status") {
					const wireGeneration = typeof msg.generation === "string" ? msg.generation : typeof msg.status?.generation === "string" ? msg.status.generation : null;
					if (wireGeneration !== null) {
						this.currentWireGeneration = wireGeneration;
						this.emptyResetPending = this.recoveryGeneration !== null && wireGeneration !== this.recoveryGeneration;
						if (
							(this.committedView !== null && wireGeneration !== this.committedView.identity.generation) ||
							(this.recoveryGeneration !== null && wireGeneration !== this.recoveryGeneration)
						) {
							this.outputRenderScheduler.cancel();
							this.committedView = null;
							this.invalidateRecoveryView();
							this.invalidateViewProof("generation-change");
							// Do not paint the previous generation from a status render
							// before the new empty/snapshot arrives.
							suppressGenerationRender = true;
						}
					}
					this.status = "attached";
					if (this.useFrameWitness) {
						const status = (msg.status ?? msg) as { frameWitness?: { enabled?: unknown; geometryRevision?: unknown } };
						if (status.frameWitness?.enabled === true) {
							const wasAvailable = this.frameWitnessAvailable;
							const reconciled = reconcileWitnessGeometryRevision({
								messageType: msg.type,
								localGeometryRevision: this.geometryRevision,
								runnerGeometryRevision: status.frameWitness.geometryRevision,
								resizeIntentRequired: this.resizeIntentRequired,
								hasCommittedView: this.committedView !== null,
								hasViewProofIdentity: this.viewProofIdentity !== null,
							});
							if (reconciled.action === "seed") {
								this.runnerGeometryRevision = reconciled.geometryRevision;
								if (this.parserWritesInFlight === 0) this.geometryRevision = reconciled.geometryRevision;
							}
							this.frameWitnessAvailable = true;
							// Latch on the first observation of this attach (idempotent):
							// later losses may not strand the attach on the legacy path.
							this.witnessLatched = true;
							if (!wasAvailable && this.attaching && this.attachMode === "protocol") {
								if (this.attachSettleTimer !== null) {
									this.clock.clear(this.attachSettleTimer);
									this.attachSettleTimer = null;
								}
								this.deadlineState = "pending";
								this.evaluateAttachReady();
							}
						} else if (status.frameWitness?.enabled === false && this.frameWitnessAvailable) {
							this.frameWitnessAvailable = false;
							this.latestViewProof = null;
							this.viewProofIdentity = null;
							if (this.attaching && this.attachMode === "protocol") {
								if (this.witnessLatched) {
									// Issue #284 latch layer (I6/§3.3): a latched attach keeps the
									// committed presentation path — no restoreLegacyDeadlines, no
									// latch clear. Record the loss and keep waiting for safe facts;
									// the view layer rebuilds on the next new-identity snapshot or
									// closed frame.
									this.notReadyReason = "witness-capability-lost";
								} else {
									this.deadlineState = "pending";
									this.notReadyReason = "legacy-deadlines-without-reporter";
									this.restoreLegacyDeadlines();
								}
							}
						}
					}
					if (msg.type === "hello") this.editorEmpty = typeof msg.editorEmpty === "boolean" ? msg.editorEmpty : null;
				} else if (msg.type === "editor_state") {
					this.editorEmpty = typeof msg.empty === "boolean" ? msg.empty : null;
				} else if (msg.type === "exit") {
					this.status = "host exited";
					// The exit path calls done() directly (host disposes later);
					// drop the #128 bridge now so A7 symmetry doesn't depend on
					// the host honoring dispose().
					this.detachColorSchemeBridge();
					this.clearReplyGuardTimer();
					this.replyGuard?.reset();
					this.done({ action: "closed", exitCode: msg.exitCode ?? null });
				} else if (msg.type === "error") this.status = `error: ${msg.message ?? "host error"}`;
				if (shouldScheduleAttachRenderForMessage(msg.type)) needsRender = true;
			} catch {
				// Ignore malformed protocol lines; raw PTY data is only legal inside output.data.
			}
		}
		if (needsRender && !suppressGenerationRender) this.scheduleRender();
	}

	/**
	 * Attach-client events (issue #91 phase 4). The client owns protocol
	 * recovery (it resubscribes internally); the UI only switches paths and
	 * hydrates frames.
	 */
	private handleAttachEvent(
		event: "mode" | "snapshotBegin" | "snapshotReady" | "output" | "viewProof" | "viewProofRecord" | "resubscribing" | "protocolError" | "cmdAck" | "reconciled" | "epochReset",
		payload: any,
	): void {
		if (event === "mode") {
			const prev = this.attachMode;
			this.attachMode = payload as "protocol" | "legacy";
			if (this.attachMode === "protocol") {
				// Snapshot mode owns screen correctness: unwind anything already
				// armed (restores a held resize; no-ops otherwise).
				this.jiggleRetry.restoreAndStop();
				if (this.localSyncProtocolMode()) {
					if (this.attachSettleTimer !== null) {
						this.clock.clear(this.attachSettleTimer);
						this.attachSettleTimer = null;
					}
					if (this.attachHardTimeout !== null) {
						this.clock.clear(this.attachHardTimeout);
						this.attachHardTimeout = null;
					}
					this.clearAttachRecoveryBudget();
					this.budgetArmed = false;
					this.deadlineState = "pending";
					this.notReadyReason = "local-awaiting-baseline";
					this.armLocalHardTimeout();
					this.evaluateAttachReady();
				} else {
					if (this.modernCommittedMode() && this.attachSettleTimer !== null) {
						this.clock.clear(this.attachSettleTimer);
						this.attachSettleTimer = null;
					}
					this.deadlineState = "pending";
					this.notReadyReason = this.frameWitnessAvailable
						? "awaiting-complete-frame"
						: this.witnessLatched
							? "witness-capability-lost"
							: "legacy-deadlines-without-reporter";
					this.evaluateAttachReady();
				}
			} else if (this.attachMode === "legacy") {
				// Both undecided→legacy (forced legacy, mismatch, probe timeout)
				// and protocol→legacy (recovery exhaustion) arm the legacy
				// screen-healing machinery immediately while the socket is alive —
				// including post-settle downgrades, where a previously stopped
				// chain would otherwise stay inert.
				this.clearLocalAttachTimers();
				this.localResizePending = false;
				this.externalOutputActive = false;
				if (prev !== "legacy") this.armLegacyJiggle();
				this.restoreLegacyDeadlines();
			}
			return;
		}
		if (event === "snapshotBegin") {
			// Collecting identity only: replacement happens at snapshotReady.
			const beginGeneration = (payload ?? {}) as { generation?: unknown; empty?: unknown; externalOutputActive?: unknown };
			if (beginGeneration.empty === true) {
				// Empty baseline invalidates old views/proof AT THE BEGIN, before
				// any status/hello render can present the dead generation again.
				this.outputRenderScheduler.cancel();
				this.committedView = null;
				this.invalidateRecoveryView();
				this.invalidateViewProof("new-empty-baseline");
				this.emptyResetPending = true;
				this.scheduleRender();
			}
			if (typeof beginGeneration.generation === "string") {
				const generationChanged =
					(this.committedView !== null && beginGeneration.generation !== this.committedView.identity.generation) ||
					(this.recoveryGeneration !== null && beginGeneration.generation !== this.recoveryGeneration);
				if (generationChanged) {
					this.committedView = null;
					this.invalidateRecoveryView();
					this.invalidateViewProof("generation-change");
					// New-generation state starts unowned; only a validated snapshot
					// boolean below may adopt external ownership for this generation.
					this.externalOutputActive = false;
				}
			}
			// Issue #278: the runner samples external ownership at capture end into
			// snapshot_begin. A validated boolean adopts it (running the interaction
			// cleanup on change); an absent field preserves same-generation local state.
			if (typeof beginGeneration.externalOutputActive === "boolean" && beginGeneration.externalOutputActive !== this.externalOutputActive) {
				this.externalOutputActive = beginGeneration.externalOutputActive;
				this.resetExternalProjectionInteraction();
			}
			this.collectingConnectionToken = this.connectionToken;
			this.collectingBaselineToken = this.baselineToken;
			this.collectingParserEpoch = this.parserEpoch;
			// Protocol attach size-sync (CR R1 blocking): the legacy attach resized
			// the child at every connect (jiggle start); subscribe_terminal carries
			// no size, so without this the child keeps its host-creation geometry
			// and full-screen TUI children lay out at a stale size. begin is
			// authoritative for the runner's CURRENT size; the in-flight frame stays
			// old-geometry either way, but resizing now starts the child's redraw at
			// the true size sooner. Matched sizes send nothing (zero-resize
			// contract for same-size attach stays intact).
			const beginSize = (payload ?? {}) as { cols?: number; rows?: number };
			this.collectingBeginSize =
				typeof beginSize.cols === "number" && typeof beginSize.rows === "number"
					? { cols: beginSize.cols, rows: beginSize.rows }
					: null;
			if (
				typeof beginSize.cols === "number" &&
				typeof beginSize.rows === "number" &&
				(beginSize.cols !== this.cols || beginSize.rows !== this.rows)
			) {
				// One early size-sync pairs with the next render of the same target.
				// Later independent size-syncs to an already-seen target still advance.
				if (!this.useFrameWitness) {
					this.localResizePending = true;
					this.localLiveSyncClosed = false;
					this.localLiveNonSyncSettled = false;
					this.clearLocalNonSyncSettleTimer();
				}
				this.noteGeometryIntent(this.cols, this.rows, { early: true });
				this.sendResize();
			} else if (
				!this.useFrameWitness &&
				typeof beginSize.cols === "number" &&
				typeof beginSize.rows === "number"
			) {
				this.localResizePending = false;
			}
			return;
		}
		if (event === "snapshotReady") {
			const snap = (payload ?? {}) as { frame?: string; empty?: boolean; resnapshot?: boolean; scrollbackLines?: number; viewProof?: unknown; viewProofRecords?: unknown[] };
			if (this.collectingConnectionToken !== this.connectionToken) return;
			// The synthesized frame is self-contained on dirty terminals (phase 3
			// torture-proven: DECSTR + clear preamble wipes the constructor
			// screen.log replay and any pre-probe broadcast bytes), so hydrating is
			// a plain push: the write callback drives receivedOutput/settle/render
			// exactly like the legacy replay path. No protocol forwarding — the
			// frame is runner-synthesized grid content, not child passthrough
			// sequences. Empty baselines (the COMMON initial attach state: the host
			// publishes alive+childPid before the child's first output) carry no
			// frame; the loading banner persists until the first live output.
			// Empty/resnapshot answers ALWAYS wipe the local buffer, attaching or
			// not: while attaching the banner hides it (zero visual cost), and the
			// constructor's screen.log warm-start must not outlive the protocol
			// answer — a gated reset let the dead session's tail render as a
			// cold-start ghost once the banner lifted (final-review F1).
			const target = { cols: this.cols, rows: this.rows };
			// Issue #312 C1: hydrate at the geometry the frame was synthesized for
			// (snapshot_begin), never at the component target; a frame wider than
			// the target would wrap and a taller one would scroll, and the
			// snapshot commit would publish that misaligned viewport.
			const geometry = parserGeometryForHydrate(typeof snap.frame === "string" ? this.collectingBeginSize : null, target);
			this.collectingBeginSize = null;
			this.hydrateResizeTo = geometry.resizeTo;
			if (!this.replaceParser(geometry.hydrate)) {
				this.handleParserReplacementFailure();
				return; // fail-closed: no write to the old parser
			}
			// Issue #312: a reconnect keeps the pending intent but dropped its
			// deadline — re-arm one for the new baseline so a no-F session still
			// degrades. (parserConnectionToken === connectionToken from here on.)
			if (this.resizeIntentRequired && !this.resizeIntentSatisfied && this.frameWitnessAvailable) this.armCommitGateDeadline();
			const records = Array.isArray(snap.viewProofRecords) ? snap.viewProofRecords.slice(0, MAX_VIEW_PROOF_RECORDS) : [];
			this.viewProofRecords = records;
			this.viewProofRecordCount = records.length;
			if (
				this.useFrameWitness &&
				!this.proofResyncRequested &&
				records.some((record) => (record as { marker?: unknown } | null)?.marker === "F") &&
				(snap.viewProof as { status?: string } | null | undefined)?.status !== "covered"
			) {
				this.proofResyncRequested = true;
				this.attachClient.requestResync("view-proof-records-without-coverage");
			}
			this.viewProofTrailing.reset();
			this.recentProtocolOutput = [];
			const evidence = resizeIntentEvidenceFromRecords(
				{ required: this.resizeIntentRequired, geometryRevision: this.runnerGeometryRevision, intentId: this.resizeIntentId, cols: this.cols, rows: this.rows },
				records,
			);
			this.resizeIntentSatisfied = evidence.satisfied;
			this.resizeIntentProofSeq = evidence.proofSeq;
			if (this.resizeIntentSatisfied) this.noteCommitGateOpened();
			if (snap.viewProof !== undefined) {
				this.latestViewProof = snap.viewProof;
				this.viewProofIdentity = (snap.viewProof as { status?: string } | null)?.status === "covered" ? this.currentViewIdentity() : null;
				if ((snap.viewProof as { status?: string } | null)?.status === "covered") this.proofResyncRequested = false;
			} else if (snap.empty === true) {
				this.latestViewProof = { status: "unknown", reason: "empty-baseline", proof: null, throughSeq: null, cursorVisible: null };
				this.viewProofIdentity = null;
			} else {
				this.latestViewProof = null;
				this.viewProofIdentity = null;
			}
			if (typeof snap.frame === "string") {
				if (snap.frame.length === 0 && !this.useFrameWitness) {
					this.childInputReady = false;
					this.childInputModeCarry = "";
					this.protocolBaselineState = "valid-content";
					this.localHydrationState = "complete";
					this.hydrateResizeTo = null;
					if (this.term.cols !== this.cols || this.term.rows !== this.rows) {
						this.term.resize(this.cols, this.rows);
					}
					this.receivedOutput = true;
					this.outputRenderScheduler.request();
					this.evaluateAttachReady();
				} else {
					this.protocolBaselineState = "valid-content";
					this.localHydrationState = "hydrating";
					this.pushOutput(snap.frame, { authoritative: true, scrollbackLines: snap.scrollbackLines });
				}
			} else if (snap.empty || snap.resnapshot) {
				if (snap.empty === true) {
					this.committedView = null;
					this.invalidateRecoveryView();
					this.invalidateViewProof("new-empty-baseline");
					this.emptyResetPending = true;
				}
				this.protocolBaselineState = "valid-empty";
				this.childInputReady = false;
				this.childInputModeCarry = "";
				// Issue #205: the replacement parser is empty, so no stale floor/poison
				// survives. Empty/resnapshot never triggers the first-attach hooks.
				this.historyFloor = 0;
				this.scheduleRender();
				this.evaluateAttachReady();
			}
			return;
		}
		if (event === "output") {
			// Replacement failure is a hard fence: protocol bytes cannot be mixed into
			// the old parser while waiting for a bounded fresh resync/legacy decision.
			if (this.localHydrationState === "failed") return;
			// Live/replay protocol output: no jiggle clear-detection — that feed
			// exists to cancel the shrink-and-hold chain, which never runs in
			// protocol mode.
			if (typeof payload === "string") {
				this.recentProtocolOutput.push({ seq: this.attachClient.getLastSeq(), data: payload });
				if (this.recentProtocolOutput.length > 16) this.recentProtocolOutput.shift();
				this.noteViewProofOutput(payload);
				this.pushOutput(payload, { forwardProtocols: true });
			}
			return;
		}
		if (event === "viewProof") {
			this.latestViewProof = payload ?? null;
			if ((payload as { status?: string } | null)?.status === "covered") {
				this.viewProofIdentity = this.currentViewIdentity();
				this.viewProofTrailing.reset({ cursorVisible: typeof (payload as { cursorVisible?: unknown }).cursorVisible === "boolean" ? (payload as { cursorVisible: boolean }).cursorVisible : undefined });
			} else {
				this.viewProofIdentity = null;
				this.viewProofTrailing.reset();
				if (String((payload as { reason?: string } | null)?.reason ?? "").includes("reporter-replaced")) {
					this.viewProofRecords = [];
					this.viewProofRecordCount = 0;
				}
			}
			this.evaluateAttachReady();
			return;
		}
		if (event === "viewProofRecord") {
			if (payload !== null && typeof payload === "object") {
				const record = payload as Record<string, unknown>;
				this.noteViewProofRecord(record);
				if (record.marker === "F") {
					// Issue #294: one matcher for every evidence source — a live F
					// re-evaluates through the same pure predicate (full validation
					// incl. target dims); a non-match leaves the evidence untouched.
					const evidence = resizeIntentEvidenceFromRecords(
						{ required: this.resizeIntentRequired, geometryRevision: this.runnerGeometryRevision, intentId: this.resizeIntentId, cols: this.cols, rows: this.rows },
						[record],
					);
					if (evidence.satisfied) {
						this.resizeIntentSatisfied = true;
						this.resizeIntentProofSeq = evidence.proofSeq;
						this.noteCommitGateOpened();
						this.serviceCommitOnOpenNow();
					}
				}
				this.evaluateAttachReady();
			}
			return;
		}
		if (event === "cmdAck") {
			if (payload !== null && typeof payload === "object") {
				const ack = payload as {
					type?: unknown;
					stage?: unknown;
					cols?: unknown;
					rows?: unknown;
					frameWitnessIntent?: unknown;
				};
				const reconciled = reconcileResizeAppliedAck({
					type: ack.type,
					stage: ack.stage,
					cols: ack.cols,
					rows: ack.rows,
					targetCols: this.cols,
					targetRows: this.rows,
					frameWitnessIntent: ack.frameWitnessIntent,
					resizeIntentRequired: this.resizeIntentRequired,
					resizeIntentSatisfied: this.resizeIntentSatisfied,
					witnessLatched: this.witnessLatched,
					localGeometryRevision: this.runnerGeometryRevision,
					localIntentId: this.resizeIntentId,
				});
				if (reconciled.action === "clear-pre-witness-intent") {
					this.commitGateDeadlineElapsed = false;
					this.commitGateBlockedEmitted = false;
					this.commitOnOpenPending = false;
					if (this.commitGateDeadlineTimer !== null) {
						this.clock.clear(this.commitGateDeadlineTimer);
						this.commitGateDeadlineTimer = null;
					}
					this.resizeIntentRequired = false;
					this.resizeIntentSatisfied = false;
					this.resizeIntentId = 0;
					this.resizeIntentProofSeq = null;
					this.runnerGeometryRevision = reconciled.geometryRevision;
					this.evaluateAttachReady();
				} else if (reconciled.action === "align-intent") {
					this.runnerGeometryRevision = reconciled.geometryRevision;
					this.resizeIntentId = reconciled.intentId;
					const evidence = resizeIntentEvidenceFromRecords(
						{ required: this.resizeIntentRequired, geometryRevision: this.runnerGeometryRevision, intentId: this.resizeIntentId, cols: this.cols, rows: this.rows },
						this.viewProofRecords,
					);
					if (evidence.satisfied) {
						this.resizeIntentSatisfied = true;
						this.resizeIntentProofSeq = evidence.proofSeq;
						this.noteCommitGateOpened();
						this.serviceCommitOnOpenNow();
					}
					this.evaluateAttachReady();
				}
			}
			return;
		}
		if (event === "epochReset") {
			this.childInputReady = false;
			this.childInputModeCarry = "";
			if (this.firstAttachSideEffectsApplied && !this.closed) this.reportRealTerminalCellSize();
			this.committedView = null;
			this.invalidateRecoveryView();
			this.invalidateViewProof("epoch-reset");
			this.externalOutputActive = false;
			if (!this.useFrameWitness) {
				this.protocolBaselineState = "unverified";
				this.localHydrationState = "idle";
				this.localLiveOutputParsed = false;
				this.localLiveSyncClosed = false;
				this.localLiveNonSyncSettled = false;
				this.localResizePending = false;
				this.clearLocalNonSyncSettleTimer();
			}
		}
		// "viewProof"/"viewProofRecord": independent protocol facts in this stage;
		// the component has no readiness/publish hook for them yet.
		// "resubscribing": recovery is client-internal (informational only).
		// "protocolError": observability only — recovery is automatic until the
		// legacy fallback, whose mode event the UI acts on above.
		// "cmdAck"/"reconciled"/"epochReset" (phase 5): correlation/observability
		// only — applied/superseded bookkeeping, reconcile baselines and the
		// generation epoch rule live inside the client; the UI's behavioral
		// surface (hydrate, mode switching, size-sync) is unchanged. host_starting
		// resize retries are also client-internal (parity with the legacy runner-
		// side cachedResize).
	}

	private forwardTerminalProtocols(data: string): void {
		const toWrite: string[] = [];
		if (process.env.AGENT_BOARD_FORWARD_OSC52 !== "0") {
			const { sequences, carry } = extractOsc52Sequences(this.osc52Carry + data);
			this.osc52Carry = carry;
			toWrite.push(...sequences);
		}
		if (process.env.AGENT_BOARD_FORWARD_IMAGES !== "0") {
			const { sequences, carry } = extractTerminalPassthroughSequences(this.passthroughCarry + data);
			this.passthroughCarry = carry;
			// Kitty placements belong to projected grid rows, not the host's parked cursor.
			toWrite.push(...sequences.filter((seq) => !seq.startsWith(KITTY_IMAGE_PREFIX)));
		}
		if (process.env.AGENT_BOARD_FORWARD_TERMINAL_QUERIES !== "0") {
			// Issue #128 D1: forward the child's terminal capability queries
			// (OSC 11 background probe, 2031 scheme-notify switch) to the real
			// terminal; set-forms and kitty/DA negotiation stay excluded (see
			// extractOscQuerySequences).
			const { sequences, carry } = extractOscQuerySequences(this.oscQueryCarry + data);
			this.oscQueryCarry = carry;
			toWrite.push(...sequences);
		}
		for (const seq of toWrite) {
			try {
				this.tui.terminal.write(seq);
			} catch {
				/* best-effort: forwarded sequences are enhancements, never critical */
			}
		}
	}

	/** LEGACY FALLBACK (issue #91 phase 6 marking): the screen.log tail replay
	 * is kept only for pre-protocol runners and the
	 * AGENT_BOARD_TERMINAL_SNAPSHOT=0 kill switch. It is NOT a correctness
	 * path of the snapshot+subscribe protocol — the protocol hydrates from
	 * runner-owned snapshots and resumes from a sequence cursor (phase 4),
	 * and this replay runs before the probe resolves. Removal condition: the
	 * installed runner fleet is on the snapshot protocol baseline
	 * (wire-detectable via hello protocol fields).
	 */
	private replayScreenLog(): void {
		if (!this.opts.screenLogPath || !existsSync(this.opts.screenLogPath)) return;
		try {
			// Read only the tail of the log instead of the whole file: large logs (tens of MB)
			// would otherwise block the attach on a full readFileSync + UTF-8 decode before the
			// first frame. Skip a leading partial line so we don't inject a half escape sequence.
			const { size } = statSync(this.opts.screenLogPath);
			const start = Math.max(0, size - ATTACH_REPLAY_BYTES);
			const length = size - start;
			if (length <= 0) return;
			const fd = openSync(this.opts.screenLogPath, "r");
			try {
				const buf = Buffer.alloc(length);
				readSync(fd, buf, 0, length, start);
				let tail = buf.toString("utf8");
				if (start > 0) {
					const nl = tail.indexOf("\n");
					tail = nl >= 0 ? tail.slice(nl + 1) : tail;
				}
				this.pushOutput(tail);
			} finally {
				closeSync(fd);
			}
		} catch {
			/* best-effort: a missing or racing screen.log must not block attach */
		}
	}

	private pushOutput(data: string, opts: { forwardProtocols?: boolean; authoritative?: boolean; scrollbackLines?: number } = {}): void {
		if (data.length === 0) return;
		// Recorded synchronously BEFORE term.write (whose callback is async): the
		// desync quiet-window must measure when output ARRIVED, not when parsing finished.
		this.lastOutputAt = this.nowFn();
		// Current snapshots explicitly restore all modes, including paste mode.
		// Read their readiness synchronously so an older parse callback cannot
		// overwrite a newer live shutdown/reload signal.
		if (opts.authoritative) {
			this.childInputReady = false;
			this.childInputModeCarry = "";
		}
		if (opts.forwardProtocols || opts.authoritative) this.updateChildInputReadiness(data);
		if (opts.forwardProtocols) this.forwardTerminalProtocols(data);
		const term = this.term;
		const connectionToken = this.connectionToken;
		const baselineToken = this.baselineToken;
		const parserEpoch = this.parserEpoch;
		const generation = this.attachClient.getIdentity().generation ?? "local";
		const capturedIdentity = { connectionToken, baselineToken, generation, parser: term, geometryRevision: this.geometryRevision, targetCols: this.cols, targetRows: this.rows, closed: false };
		// @xterm/headless parses asynchronously; the buffer is only populated once this
		// callback fires. Mark the buffer as ready (so the project path can paint it), but
		// stay on the loading banner while `attaching` — otherwise the screen-log replay and
		// the initial resize-jiggle redraws would flash through the viewport. Each parsed
		// chunk defers the settle window, so the banner holds until output actually
		// stops arriving (i.e. the redraw finished), not just until the resize jiggle ends.
		// Current-epoch invariant: replaceParser() resets this counter to 0 when it
		// advances parserEpoch. A stale callback returns below WITHOUT decrementing;
		// decrementing it would cancel a new-epoch write and allow premature publish.
		this.parserWritesInFlight += 1;
		try {
			// snapshotReady already replaced the parser and Kitty bridge; injecting an
			// extra reset OSC into its frame would disturb complete-frame observation.
			term.write(this.kittyImages?.transform(data) ?? data, () => {
				if (this.parserEpoch !== parserEpoch) return;
				if (this.parserWritesInFlight > 0) this.parserWritesInFlight -= 1;
			const currentIdentity = {
				connectionToken: this.connectionToken,
				baselineToken: this.baselineToken,
				generation: this.attachClient.getIdentity().generation ?? "local",
				parser: this.term,
				geometryRevision: this.geometryRevision,
				targetCols: this.cols,
				targetRows: this.rows,
				closed: this.closed,
			};
			const identityValid = this.useFrameWitness
				? canPublishAttachView(capturedIdentity, currentIdentity)
				: !this.closed &&
					(this.baselineToken > 0 || this.connectionToken === connectionToken) &&
					this.baselineToken === baselineToken &&
					currentIdentity.generation === generation &&
					this.term === term;
			if (!identityValid) return;
			if (opts.forwardProtocols || opts.authoritative) {
				this.flushPendingSchemeReport();
				this.flushPendingCellSizeReport();
			}
			// Issue #205: baseY is only final once this chunk parsed, and the callback
			// has no buffer binding — re-read it. Rows past the runner-vouched
			// scrollback are overflow the hydration itself scrolled out.
			if (opts.authoritative) {
				const resizeTo = this.hydrateResizeTo;
				this.hydrateResizeTo = null;
				if (hydrateOverflowed(term.buffer.active.baseY, opts.scrollbackLines)) {
					// Issue #316: the frame did not fit even at its own geometry —
					// begin sizes were absent (fallback to target) or upstream is
					// wrong. No resize on a wrapped hydrate; the floor still follows
					// the #205 overflow rule so manufactured rows are never
					// wheel-scrollable. Never publish the manufactured rows; ask once
					// for a fresh snapshot, then keep this parser's commit skipped
					// until a successful replacement installs a fresh parser.
					this.historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, opts.scrollbackLines);
					this.handleHydrateOverflow(term, opts.scrollbackLines);
				} else {
					const targetCols = this.useFrameWitness ? resizeTo?.cols : this.cols;
					const targetRows = this.useFrameWitness ? resizeTo?.rows : this.rows;
					if (
						typeof targetCols === "number" &&
						typeof targetRows === "number" &&
						(term.cols !== targetCols || term.rows !== targetRows)
					) {
						term.resize(targetCols, targetRows);
						this.emitGeometryDiagnostic("hydrate_resized_to_target", { cols: term.cols, rows: term.rows, scrollbackLines: opts.scrollbackLines ?? null });
					}
					this.historyFloor = historyFloorAfterHydrate(term.buffer.active.baseY, opts.scrollbackLines);
				}
				this.localHydrationState = "complete";
				if (this.screenOwnerResyncPending) {
					// The hydrating frame's wrapper sync window is fully parsed now;
					// restore adapter/component ownership agreement before committing.
					this.screenOwnerResyncPending = false;
					this.resyncScreenOwnerAdapter(term, parserEpoch);
				}
				// Mark output received before commitCommittedView triggers
				// evaluateAttachReady so a synchronous settle renders the hydrated grid.
				this.receivedOutput = true;
				if (!this.parserSyncOpen) this.commitCommittedView(term, parserEpoch, "snapshot");
			} else if (this.localSyncProtocolMode()) {
				this.localLiveOutputParsed = true;
				if ((this.localResizePending || this.protocolBaselineState === "valid-empty") && !this.parserSyncOpen && !this.localLiveSyncClosed) {
					this.armLocalNonSyncSettleTimer();
				}
			}
			this.receivedOutput = true;
				this.deferAttachSettle();
				this.outputRenderScheduler.request();
				this.evaluateAttachReady();
				this.maybeCommitOnOpen(term, parserEpoch);
			});
		} catch {
			if (this.parserEpoch === parserEpoch && this.parserWritesInFlight > 0) this.parserWritesInFlight -= 1;
		}
	}

	private projectCommitted(height: number): { lines: string[]; cursor: { row: number; col: number } | null } {
		const view = this.activeCommittedView();
		if (view === null) return { lines: [], cursor: null };
		const selection = normalizeSelection(this.selection);
		const out: string[] = [];
		for (let index = 0; index < view.rows.length && out.length < height; index += 1) {
			const lineIndex = view.start + index;
			out.push(view.rows[index].kittyPrefix + lineToAnsi(view.rows[index].cells, SnapshotCell.empty(), this.term, lineIndex, selection, view.cursor, view.cursorHidden));
		}
		return { lines: out, cursor: view.cursor };
	}

	private project(height: number): { lines: string[]; cursor: { row: number; col: number } | null } {
		if (this.closed) return { lines: [], cursor: null };
		if (this.usesCommittedProjection()) return this.projectCommitted(height);
		const out: string[] = [];
		const buf = this.term.buffer.active;
		const selection = normalizeSelection(this.selection);
		this.clampViewportTop(height);
		const start = this.viewportTop ?? this.bottomViewportTop(height);
		const end = Math.min(buf.length, start + height);
		const reusable = buf.getNullCell();
		// The PTY cursor: xterm buffer cursorY is relative to baseY (the viewport top of
		// the child terminal); cursorX may equal cols (one past the last cell). Only render
		// it when it lands inside the projected viewport.
		const cursor = projectPtyCursor(buf, start, height);
		const cursorHidden = isPtyCursorHidden(this.term);
		for (let i = start; i < end; i++) {
			out.push(lineToAnsi(buf.getLine(i), reusable, this.term, i, selection, cursor, cursorHidden));
		}
		if (out.length === 0) out.push("Waiting for PTY output…");
		return { lines: this.kittyImages?.project(out.slice(-height), start, height) ?? out.slice(-height), cursor };
	}

	private close(gracefulSocket = false): void {
		if (this.closed && !this.socket) {
			// Already closed (e.g. dispose() after detach()); a pending graceful-close
			// fallback timer stays armed on purpose — it self-clears on socket close
			// or destroys the socket after the grace window.
			return;
		}
		this.closed = true;
		this.attachWaitToken += 1;
		this.committedView = null;
		this.externalOutputActive = false;
		this.recoveryView = null;
		this.recoveryGeneration = null;
		this.disposeCurrentParser();
		this.imeCoalesceUninstall?.();
		this.detachColorSchemeBridge();
		this.clearReplyGuardTimer();
		this.replyGuard?.reset();
		this.attachClient.close();
		this.jiggleRetry.restoreAndStop();
		this.disableMouseScroll();
		this.clearMouseRefreshTimers();
		this.clearPendingClick();
		this.clearSelectionAutoScroll();
		this.clearRetry();
		this.stopLoadingTicker();
		this.outputRenderScheduler.dispose();
		// Narrow feature-detected host seam (repo pi-tui 1.1.0, host pi 1.4.0):
		// cancel the already-queued TUI frame without stopping the TUI. A closed
		// flag inside render cannot cancel a render queued before dispose.
		const renderSeam = this.tui as unknown as {
			cancelRenderTimer?: () => void;
			renderRequested?: boolean;
		};
		if (typeof renderSeam.cancelRenderTimer === "function") {
			try { renderSeam.cancelRenderTimer(); } catch { /* host seam is best-effort */ }
		}
		// TuiBase.requestImmediateRender() queues a process.nextTick that checks
		// renderRequested; clearing it cancels an already queued immediate paint
		// without stopping the TUI. Verified host pi 1.4.0 shape.
		if (typeof renderSeam.renderRequested === "boolean") renderSeam.renderRequested = false;
		this.stopDesyncProbe();
		if (this.attachSettleTimer !== null) {
			this.clock.clear(this.attachSettleTimer);
			this.attachSettleTimer = null;
		}
		if (this.attachHardTimeout !== null) {
			this.clock.clear(this.attachHardTimeout);
			this.attachHardTimeout = null;
		}
		this.clearAttachRecoveryBudget();
		this.clearLocalAttachTimers();
		this.budgetArmed = false;
		// Issue #284 latch layer: the latch is attach-scoped — detach/dispose
		// ends this attach; a new component re-observes the capability fresh.
		this.witnessLatched = false;
		// Same attach scope for the sticky failure fact (spec §3.1.1/I6) and the
		// #288 hard-dominance latch (spec §3 I8).
		this.proofInvalidatedBaselineToken = null;
		this.proofHardInvalidatedThisBaseline = null;
		this.clearGracefulSocketCloseTimer();
		const socket = this.socket;
		this.socket = null;
		this.connected = false;
		if (!socket) return;
		if (!gracefulSocket) {
			try { socket.destroy(); } catch { /* best-effort teardown */ }
			return;
		}
		// socket.end() preserves the ordering of the already-buffered restore and
		// detach packets. destroy() would discard buffered writes under backpressure.
		socket.once("close", () => this.clearGracefulSocketCloseTimer());
		try { if (socket.end) socket.end(); else socket.destroy(); } catch { /* fallback timer below forces cleanup */ }
		this.gracefulSocketCloseTimer = setTimeout(() => {
			this.gracefulSocketCloseTimer = null;
			try { socket.destroy(); } catch { /* best-effort teardown */ }
		}, GRACEFUL_SOCKET_CLOSE_MS);
		this.gracefulSocketCloseTimer.unref?.();
	}
}

function asciiCellsForBufferLine(line: BufferLineLike, reusable: BufferCellLike): string[] {
	const cells: string[] = [];
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x, reusable);
		if (!cell || cell.getWidth() === 0) {
			cells.push(" ");
			continue;
		}
		const chars = cell.getChars() || " ";
		cells.push(chars.length === 1 && chars >= " " && chars <= "~" ? chars : " ");
	}
	return cells;
}

function openExternalTarget(target: string): boolean {
	const sanitized = sanitizeOscPayload(target).trim();
	if (!sanitized) return false;
	// Opening the target is best-effort: an async spawn failure (e.g. xdg-open
	// missing on a minimal server) must be swallowed, not crash the host (issue #86).
	try {
		if (process.platform === "darwin") {
			const child = spawn("open", [sanitized], { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
			return true;
		}
		if (process.platform === "win32") {
			const child = spawn("cmd", ["/c", "start", "", sanitized], { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
			return true;
		}
		const child = spawn("xdg-open", [sanitized], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

function compareMousePoints(a: MousePoint, b: MousePoint): number {
	return a.line === b.line ? a.col - b.col : a.line - b.line;
}

function normalizeSelection(selection: MouseSelection | null): NormalizedSelection | null {
	if (!selection) return null;
	return compareMousePoints(selection.anchor, selection.focus) <= 0
		? { start: selection.anchor, end: selection.focus }
		: { start: selection.focus, end: selection.anchor };
}

function pointWithinSelection(line: number, col: number, selection: NormalizedSelection | null): boolean {
	if (!selection) return false;
	if (line < selection.start.line || line > selection.end.line) return false;
	if (selection.start.line === selection.end.line) return col >= selection.start.col && col <= selection.end.col;
	if (line === selection.start.line) return col >= selection.start.col;
	if (line === selection.end.line) return col <= selection.end.col;
	return true;
}

function osc52CopySequence(text: string): string {
	if (!text) return "";
	const data = Buffer.from(text, "utf8").toString("base64");
	const seq = `\x1b]52;c;${data}\x07`;
	return Buffer.byteLength(seq, "utf8") <= OSC52_MAX_BYTES ? seq : "";
}

function lineToAnsi(
	line: BufferLineLike | undefined,
	reusable: BufferCellLike,
	term: XtermLike,
	lineIndex: number,
	selection: NormalizedSelection | null,
	cursor: { row: number; col: number } | null,
	cursorHidden = false,
): string {
	const isCursorRow = cursor !== null && cursor.row === lineIndex;
	let last = -1;
	if (!line) {
		// No buffer line: keep the marker (IME positioning) and paint the inverse block
		// only while the child reports a visible cursor.
		if (isCursorRow && cursor!.col >= 0) return cursorHidden ? CURSOR_MARKER : CURSOR_MARKER + "\x1b[7m \x1b[0m";
		return "";
	}
	let lastBg = -1;
	for (let x = 0; x < line.length; x++) {
		const cell = line.getCell(x, reusable);
		if (!cell || cell.getWidth() === 0) continue;
		if (cell.getChars()) last = x;
		if (!cell.isBgDefault()) lastBg = x;
	}
	// Issue #232: full-screen TUIs paint an explicit theme bg over otherwise empty
	// regions. Trimming at the last character drops that paint and lets the host
	// terminal's default bg show through, so the render bound covers the last
	// painted cell too. Default-bg lines keep the old bound, byte for byte.
	const renderEnd = Math.max(last, lastBg);
	if (renderEnd < 0) {
		// Empty line: same split as above.
		if (isCursorRow && cursor!.col >= 0) return cursorHidden ? CURSOR_MARKER : CURSOR_MARKER + "\x1b[7m \x1b[0m";
		return "";
	}

	let out = "";
	let prevAttr = "";
	let prevUri = "";
	for (let x = 0; x <= renderEnd; x++) {
		const cell = line.getCell(x, reusable);
		if (!cell || cell.getWidth() === 0) continue;
		const uri = osc8UriForCell(term, cell);
		if (uri !== prevUri) {
			if (prevUri) out += closeOsc8();
			if (uri) out += openOsc8(uri);
			prevUri = uri;
		}
		const selected = pointWithinSelection(lineIndex, x, selection);
		// Position and visibility are separate concerns: the zero-width CURSOR_MARKER
		// (stripped by the TUI) always marks where the hardware cursor belongs for IME
		// and PI_HARDWARE_CURSOR=1 terminals, while the solid inverse block is only
		// painted when the child terminal itself reports the cursor as visible. pi-tui
		// parks a hidden cursor at a diff-write byproduct position, so painting it
		// unconditionally showed a ghost block (issue #102).
		const isCursor = isCursorRow && x === cursor!.col;
		if (isCursor) out += CURSOR_MARKER;
		const paintCursor = isCursor && !cursorHidden;
		const key = attrKey(cell, selected, paintCursor);
		if (key !== prevAttr) {
			out += attrsToAnsi(cell, selected, paintCursor);
			prevAttr = key;
		}
		out += cell.getChars() || " ";
	}
	if (prevUri) out += closeOsc8();
	// Cursor past the end of the painted region (cursorX == cols or beyond the last
	// rendered cell): append an inverse space so a VISIBLE position shows, keeping the
	// marker either way.
	if (isCursorRow && cursor!.col > renderEnd) {
		out += CURSOR_MARKER + (cursorHidden ? "" : "\x1b[7m \x1b[0m");
	}
	return out + "\x1b[0m";
}

function attrKey(cell: BufferCellLike, selected = false, isCursor = false): string {
	return [
		selected ? 1 : 0,
		isCursor ? 1 : 0,
		cell.isBold(),
		cell.isDim(),
		cell.isItalic(),
		cell.isUnderline(),
		cell.isBlink(),
		cell.isInverse(),
		cell.isInvisible(),
		cell.isStrikethrough(),
		cell.isOverline(),
		cell.isFgRGB(),
		cell.isFgPalette(),
		cell.getFgColor(),
		cell.isBgRGB(),
		cell.isBgPalette(),
		cell.getBgColor(),
	].join(";");
}

function attrsToAnsi(cell: BufferCellLike, selected = false, isCursor = false): string {
	const codes: string[] = ["0"];
	if (cell.isBold()) codes.push("1");
	if (cell.isDim()) codes.push("2");
	if (cell.isItalic()) codes.push("3");
	if (cell.isUnderline()) codes.push("4");
	if (cell.isBlink()) codes.push("5");
	if (cell.isInverse() || selected || isCursor) codes.push("7");
	if (cell.isInvisible()) codes.push("8");
	if (cell.isStrikethrough()) codes.push("9");
	if (cell.isOverline()) codes.push("53");
	codes.push(...colorCodes(cell, "fg"));
	codes.push(...colorCodes(cell, "bg"));
	return `\x1b[${codes.join(";")}m`;
}

function colorCodes(cell: BufferCellLike, kind: "fg" | "bg"): string[] {
	const isFg = kind === "fg";
	const color = isFg ? cell.getFgColor() : cell.getBgColor();
	if (isFg ? cell.isFgRGB() : cell.isBgRGB()) {
		return [isFg ? "38" : "48", "2", String((color >> 16) & 255), String((color >> 8) & 255), String(color & 255)];
	}
	if (isFg ? cell.isFgPalette() : cell.isBgPalette()) {
		if (color >= 0 && color <= 7) return [String((isFg ? 30 : 40) + color)];
		if (color >= 8 && color <= 15) return [String((isFg ? 90 : 100) + color - 8)];
		return [isFg ? "38" : "48", "5", String(color)];
	}
	return [isFg ? "39" : "49"];
}

function clip(line: string, width: number): string {
	return truncateToWidth(line, width, "");
}

function clipTerminalLine(line: string, width: number): string {
	// pi-tui's width helpers are ANSI-aware, but OSC sequences are terminal
	// protocols rather than SGR styling. Preserve complete OSC 8 links and Kitty
	// APCs; these lines are projected from a buffer already sized to the viewport.
	return line.includes("\x1b]") || line.includes(KITTY_IMAGE_PREFIX) ? line : clip(line, width);
}

function osc8UriForCell(term: XtermLike, cell: BufferCellLike): string {
	const committed = (cell as { osc8Uri?: () => string }).osc8Uri?.();
	if (typeof committed === "string" && committed.length > 0) return committed;
	// xterm leaves cached extended data on reused cells when this flag is unset.
	if (!cell.hasExtendedAttrs()) return "";
	const id = cell.extended?.urlId ?? cell.extended?._urlId ?? 0;
	if (!id) return "";
	const service = term._core?._oscLinkService;
	const uri = service?.getLinkData?.(id)?.uri ?? service?._dataByLinkId?.get(id)?.data?.uri;
	return sanitizeOscPayload(uri ?? "");
}

function openOsc8(uri: string): string {
	return uri ? `\x1b]8;;${uri}\x07` : "";
}

function closeOsc8(): string {
	return "\x1b]8;;\x07";
}

function extractOsc52Sequences(input: string): { sequences: string[]; carry: string } {
	const sequences: string[] = [];
	let scanFrom = 0;
	let carryStart = -1;
	while (scanFrom < input.length) {
		const start = input.indexOf(OSC52_PREFIX, scanFrom);
		if (start < 0) break;
		const bel = input.indexOf("\x07", start + OSC52_PREFIX.length);
		const st = input.indexOf("\x1b\\", start + OSC52_PREFIX.length);
		const end = firstTerminator(bel, st);
		if (!end) {
			carryStart = start;
			break;
		}
		const [endIndex, terminatorLength] = end;
		const seq = input.slice(start, endIndex + terminatorLength);
		if (isForwardableOsc52(seq)) sequences.push(seq);
		scanFrom = endIndex + terminatorLength;
	}
	const carry = carryStart >= 0 ? input.slice(carryStart).slice(-OSC52_CARRY_MAX_BYTES) : osc52PrefixSuffix(input);
	return { sequences, carry };
}

function osc52PrefixSuffix(input: string): string {
	const max = Math.min(input.length, OSC52_PREFIX.length - 1);
	for (let len = max; len > 0; len--) {
		const suffix = input.slice(-len);
		if (OSC52_PREFIX.startsWith(suffix)) return suffix;
	}
	return "";
}

function firstTerminator(bel: number, st: number): [number, number] | null {
	if (bel < 0 && st < 0) return null;
	if (bel >= 0 && (st < 0 || bel < st)) return [bel, 1];
	return [st, 2];
}

function extractTerminalPassthroughSequences(input: string): { sequences: string[]; carry: string } {
	const sequences: string[] = [];
	let scanFrom = 0;
	let carryStart = -1;
	while (scanFrom < input.length) {
		const kitty = input.indexOf(KITTY_IMAGE_PREFIX, scanFrom);
		const iterm = input.indexOf(ITERM2_FILE_PREFIX, scanFrom);
		const start = firstIndex(kitty, iterm);
		if (start < 0) break;
		const prefix = start === kitty ? KITTY_IMAGE_PREFIX : ITERM2_FILE_PREFIX;
		const bel = prefix === ITERM2_FILE_PREFIX ? input.indexOf("\x07", start + prefix.length) : -1;
		const st = input.indexOf("\x1b\\", start + prefix.length);
		const end = firstTerminator(bel, st);
		if (!end) {
			carryStart = start;
			break;
		}
		const [endIndex, terminatorLength] = end;
		const seq = input.slice(start, endIndex + terminatorLength);
		if (seq.length <= TERMINAL_PASSTHROUGH_MAX_BYTES) sequences.push(seq);
		scanFrom = endIndex + terminatorLength;
	}
	const carry = carryStart >= 0 ? input.slice(carryStart).slice(-TERMINAL_PASSTHROUGH_CARRY_MAX_BYTES) : terminalPassthroughPrefixSuffix(input);
	return { sequences, carry };
}

function firstIndex(a: number, b: number): number {
	if (a < 0) return b;
	if (b < 0) return a;
	return Math.min(a, b);
}

function terminalPassthroughPrefixSuffix(input: string): string {
	let best = "";
	for (const prefix of [KITTY_IMAGE_PREFIX, ITERM2_FILE_PREFIX]) {
		const max = Math.min(input.length, prefix.length - 1);
		for (let len = max; len > best.length; len--) {
			const suffix = input.slice(-len);
			if (prefix.startsWith(suffix)) best = suffix;
		}
	}
	return best;
}

function isForwardableOsc52(seq: string): boolean {
	if (seq.length > OSC52_MAX_BYTES) return false;
	const terminatorLength = seq.endsWith("\x1b\\") ? 2 : 1;
	const body = seq.slice(2, -terminatorLength); // strip ESC] and BEL/ST
	const firstSemi = body.indexOf(";");
	const secondSemi = body.indexOf(";", firstSemi + 1);
	if (!body.startsWith("52;") || secondSemi < 0) return false;
	const payload = body.slice(secondSemi + 1).replace(/[\r\n]/g, "");
	// Do not forward clipboard-read requests (OSC 52 ; ... ; ?) to the outer terminal.
	if (payload === "?") return false;
	return /^[A-Za-z0-9+/=]*$/.test(payload);
}

function sanitizeOscPayload(value: string): string {
	return value.replace(/[\x00-\x1f\x7f]/g, "");
}

function center(text: string, width: number): string {
	const w = visibleWidth(text);
	if (w >= width) return clip(text, width);
	return " ".repeat(Math.floor((width - w) / 2)) + text;
}
