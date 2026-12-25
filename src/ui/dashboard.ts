/**
 * The agent-board dashboard: a single full-screen `ctx.ui.custom` component that owns the
 * list, peek/reply, dispatch, filter, rename, and confirm modes plus a live poll loop.
 *
 * It resolves (`done`) only for actions the command handler must run after the surface
 * closes — attaching to a session (tears down the current session) or quitting. Everything
 * else (dispatch, reply, stop, pin, rename, archive) is handled in-place against the store.
 */
import { readFileSync } from "node:fs";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { Component, EditorTheme, KeybindingsManager, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Key, matchesKey, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { requestDashboardRender } from "../core/dashboard-render.mjs";
import { readFoldedSections, readLastLaunchTarget, saveFoldedSections, saveLastLaunchTarget } from "../core/dashboard-prefs.mjs";
import { normalizeGenericStatusText } from "../core/derive.mjs";
import { createFullscreenSelectionSettler } from "../core/fullscreen-selection.mjs";
import { firstSentence, truncate } from "../core/heuristics.mjs";
import {
	browseTabCompletion,
	canonicalModelRef,
	clampThinkingLevel,
	filterCwdCandidates,
	listDirectorySuggestions,
	existingCwdCandidates,
	modelRefAvailable,
	nextCwdPickerState,
	nextLaunchFieldIndex,
	resolveDirectoryValue,
	resolveLaunchContext,
	supportedThinkingLevels,
} from "../core/launch-options.mjs";
import { createPrewarmScheduler } from "../core/prewarm-schedule.mjs";
import {
	buildLaunchFields,
	buildLaunchWorkspaceChoices,
	expandPathWithHome,
	FOREGROUND_RUNNING_DASHBOARD_NOTICE,
	formatDisplayPath,
	HOST_UNIFIED_LAUNCH_TARGET,
	LOCAL_LAUNCH_TARGET,
	planDashboardAttach,
	planPrewarm,
	replyNotice,
	resolveLaunchTarget,
	selectLaunchWorkspaceTarget,
} from "./dashboard-decisions.mjs";
import { isForegroundBusy } from "../core/warm-host-sweeper.mjs";
import { ensureCwdStatsSeeded, rankedCwdCandidates, recordCwdLaunch } from "../core/cwd-stats.mjs";
import { filterRows, formatRemoteHostLabel, groupRowsByFolder, neighborAfterRemoval, rowState, stateGlyph } from "../core/rows.mjs";
import { loadSessionView } from "../core/session-view.mjs";
import { GROUP_LABELS } from "../core/types.mjs";
import { buildEvidencePanel } from "./dashboard-evidence.mjs";
import type { FullscreenSelectionHost } from "./pty-attach.ts";
import { type Row } from "../core/store.mjs";
import type { createService } from "../runtime/service.mjs";

type Service = ReturnType<typeof createService>;
type SectionState = keyof typeof GROUP_LABELS;
type ListTarget = { kind: "section"; state: SectionState } | { kind: "row"; state: SectionState; id: string };
type PositionAnchor = { neighborId: string | null; anchorIndex: number };
type PtyIssue = {
	id: string;
	title: string;
	statusLabel: string;
	summary: string;
	fixHint: string;
	steps: string[];
	rawReason: string;
};
type PtyHealth = { ok: boolean; reason: string | null; staleHosts: number; liveHosts: number; issue?: PtyIssue | null };

interface ThemeLike {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
	italic(text: string): string;
	strikethrough(text: string): string;
}

export type DashboardResult = { action: "exit" } | { action: "attach"; viewId: string; stopFirst: boolean; remote?: boolean; rowKey?: string };

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type LaunchModel = {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
};
type LaunchChoice = { model: LaunchModel; thinkingLevel?: ThinkingLevel };
type LaunchPicker = "cwd" | "model" | "thinking" | "workspace" | null;
type LaunchField = "start" | "workspace" | "cwd" | "worktree" | "model" | "thinking" | "action";

interface RemoteHostLaunchContext {
	homeDir?: string;
	defaultCwd?: string;
	allowedRoots?: string[];
	favorites?: CwdCandidate[];
	defaultModel?: string | null;
	defaultThinking?: ThinkingLevel;
	scopeSource?: "scoped" | "all";
	choices?: LaunchChoice[];
	thinkingOptions?: ThinkingLevel[];
}

type Mode = "list" | "select" | "dispatch" | "filter" | "peek" | "reply" | "rename" | "confirm" | "help" | "ptyHelp" | "session" | "evidence" | "launch";

interface PendingConfirm {
	prompt: string;
	onYes: () => void;
	returnMode?: Mode;
}

type ReturnableMode = Exclude<Mode, "help">;

type InputNoticeColor = "accent" | "success" | "warning" | "muted" | "dim";
type FlashLevel = "info" | "warn" | "error";

interface InputNotice {
	text: string;
	color: InputNoticeColor;
	expiresAt: number;
}

interface CwdCandidate {
	path: string;
	count: number;
}

interface LaunchState {
	fieldIndex: number;
	picker: LaunchPicker;
	action: "background" | "attach";
	cwd: string;
	cwdQuery: string;
	cwdSuggestions: string[];
	cwdSuggestionIndex: number;
	cwdRanked: CwdCandidate[];
	cwdPickerMode: "favorites" | "browse";
	choices: LaunchChoice[];
	scopeSource: "scoped" | "all";
	model: LaunchModel | null;
	modelQuery: string;
	modelFiltered: LaunchChoice[];
	modelIndex: number;
	thinking: ThinkingLevel;
	thinkingOptions: ThinkingLevel[];
	thinkingIndex: number;
	workspaces: Array<{ workspaceId: string; displayName?: string; kind?: "remote-host" | "remote" | "local" }>;
	workspaceIndex: number;
	explicitLocal: boolean;
	selectedTargetId: string | null;
	remoteLoading: boolean;
	remoteContextInFlight: boolean;
	remoteHostSupported: boolean;
	remoteHostError: string | null;
	remoteHomeDir: string | null;
	remoteCwd: string;
	remoteCwdOverridden: boolean;
	remoteWorktree: boolean;
	remoteFavorites: CwdCandidate[];
	remoteChoices: LaunchChoice[];
	remoteScopeSource: "scoped" | "all";
	remoteModel: LaunchModel | null;
	remoteThinking: ThinkingLevel;
	remoteThinkingOptions: ThinkingLevel[];
	remoteModelOverridden: boolean;
	remoteThinkingOverridden: boolean;
	remoteDirSeq: number;
	remoteContextSeq: number;
	remoteDirsLoading: boolean;
	remoteDirDebounceTimer: ReturnType<typeof setTimeout> | null;
}

export interface DashboardDeps {
	service: Service;
	remoteBackend?: Pick<Service, "rows" | "reply" | "archive"> & {
		dispatch: (
			text: string,
			opts?: {
				cwd?: string;
				worktree?: boolean;
				workspaceId?: string;
				repoPath?: string;
				model?: string | null;
				thinkingLevel?: ThinkingLevel | null;
			},
		) => Promise<{ ok: boolean; viewId?: string; rowKey?: string; error?: string; hostMode?: "pty" | "json-runner"; fallbackReason?: string }> | { ok: boolean; viewId?: string; rowKey?: string; error?: string; hostMode?: "pty" | "json-runner"; fallbackReason?: string };
		stop: (id: string, expectedRunId?: string) => ReturnType<Service["stop"]>;
		prewarmHost?: (id: string) => Promise<{ ok?: boolean } | null> | { ok?: boolean } | null;
		holdView?: (id: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
		clearHoldView?: (id: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
		markCompleted?: (id: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
		cachedWorkspaces?: () => unknown[];
		workspaces?: () => Promise<unknown[]>;
		mode?: () => string | null;
		hasHostAccess?: () => boolean;
		hostLabel?: () => string | null;
		cachedHostLaunchContext?: () => { supported: boolean; context: RemoteHostLaunchContext | null; fetchedAt?: number | null; stale?: boolean };
		hostLaunchContext?: (cwd?: string, opts?: { maxAgeMs?: number }) => Promise<{ supported: boolean; context: RemoteHostLaunchContext | null; fromCache?: boolean; error?: string }>;
		listHostDirs?: (prefix: string, limit?: number) => Promise<{ supported: boolean; suggestions: string[] }>;
		attachTarget?: (id: string) => Promise<unknown>;
		transcript?: (id: string) => Promise<ReturnType<typeof loadSessionView> & { truncated?: boolean }>;
		unresolvedOperations?: () => Array<{ requestId: string; notice?: string; sessionId?: string | null }>;
		isConnected?: () => boolean;
		lastError?: () => { code: string; status: number | null; message: string; at?: number } | null;
	};
	root: string;
	defaultCwd: string;
	availableModels: LaunchModel[];
	currentModel: LaunchModel | null;
	currentThinkingLevel: ThinkingLevel;
	initialSelectedId?: string | null;
	initialNotice?: string;
}

export class DashboardComponent implements Component {
	private mode: Mode = "list";
	private rows: Row[] = [];
	private orderedIds: string[] = [];
	private selectedId: string | null = null;
	private selectedSection: SectionState | null = null;
	private foldedSections = new Set<SectionState>();
	private listTargets: ListTarget[] = [];
	private selectedBodyLine = 0;
	private selectedIds = new Set<string>();
	private input = "";
	private filterQuery = "";
	private pending: PendingConfirm | null = null;
	private deleteArm: { id: string; at: number } | null = null;
	private helpReturnMode: ReturnableMode = "list";
	private ptyHelpReturnMode: ReturnableMode = "list";
	private peekId: string | null = null;
	private scrollTop = 0;
	private sessionScrollTop = 0;
	private remoteTranscript: { key: string; view: (ReturnType<typeof loadSessionView> & { truncated?: boolean }) | null } | null = null;
	private evidenceScrollTop = 0;
	private prewarmedId: string | null = null;
	/** In-flight prewarm (issue #301): prewarmHost is async now, so same-tick
	 *  re-entry must dedupe here instead of on the resolved `prewarmedId`. */
	private prewarmingId: string | null = null;
	private readonly prewarmScheduler = createPrewarmScheduler(() => this.prewarmSelected(), 200);
	private readonly remotePrewarmScheduler = createPrewarmScheduler(() => this.prewarmSelected(), 400);
	private flash: { text: string; level: FlashLevel } | null = null;
	private inputNotice: InputNotice | null = null;
	private launch: LaunchState | null = null;
	private lastLaunchPrefs: { cwd: string | null; model: string | null; thinkingLevel: ThinkingLevel | null } | null = null;
	private lastLaunchTarget: string | null = null;
	/** First frame after mount must clear the screen: pi-tui's first render
	 *  "assumes clean screen" (fullRender(false)) and overlays never get
	 *  clearOnShrink — crash output / dirty bottoms would persist (issue #88). */
	private needsFullClear = true;
	/** Issue #258: set at dispose() so a settle queued before unmount cannot
	 * touch pi-level selection state afterwards (the gesture serial only grows
	 * on presses this component still observes). */
	private disposed = false;
	private readonly selectionSettler: ReturnType<typeof createFullscreenSelectionSettler>;
	/** Content line count of the previous frame BEFORE spacer/padding fill
	 *  (padding always fills the terminal height, so padded counts never
	 *  shrink — shrink detection must run on pre-fill counts). */
	private lastContentLineCount: number | null = null;
	private frameContentLineCount = 0;
	private readonly editor: CustomEditor;

	constructor(
		private readonly tui: TUI,
		private readonly theme: ThemeLike,
		keybindings: KeybindingsManager,
		private readonly done: (result: DashboardResult) => void,
		private readonly deps: DashboardDeps,
	) {
		this.editor = new CustomEditor(tui, editorTheme(theme), keybindings as never, { paddingX: 0 });
		this.editor.onChange = (text) => {
			this.input = this.editor.getExpandedText();
			if (this.mode === "filter") {
				this.filterQuery = text;
				this.refresh();
			}
		};
		this.editor.onSubmit = (text) => this.submitEditor(text);
		this.selectedId = deps.initialSelectedId ?? null;
		this.selectionSettler = createFullscreenSelectionSettler({
			host: tui as unknown as FullscreenSelectionHost,
			repaint: () => this.tui.requestRender(),
			shouldSettle: () => !this.disposed,
		});
		// Issue #147: the post-delete reopen carries the Deleted notice here —
		// the component is new each open, so an inline notice cannot travel.
		if (deps.initialNotice) this.notice(deps.initialNotice, "info");
		this.foldedSections = new Set(readFoldedSections(deps.root));
		this.lastLaunchTarget = readLastLaunchTarget(deps.root);
		try {
			this.lastLaunchPrefs = this.deps.service.getLaunchPrefs?.() ?? null;
		} catch {
			this.lastLaunchPrefs = null;
		}
		this.refresh();
		if (this.selectedRow()?.meta.remote) this.schedulePrewarm();
		else this.prewarmSelected();
	}

	// ---- data ---------------------------------------------------------------

	refresh(): void {
		const previousSelected = this.selectedId;
		const all = [...this.deps.service.rows(), ...(this.deps.remoteBackend?.rows() ?? [])];
		this.rows = this.filterQuery ? filterRows(all, this.filterQuery) : all;
		const groups = groupRowsByFolder(this.rows, Date.now());
		this.listTargets = groups.flatMap((group): ListTarget[] => [
			{ kind: "section", state: group.state },
			...(this.isSectionFolded(group.state) ? [] : group.folders.flatMap((folder) =>
				folder.rows.map((row): ListTarget => ({ kind: "row", state: group.state, id: row.rowKey })))),
		]);
		this.orderedIds = this.listTargets.flatMap((target) => target.kind === "row" ? [target.id] : []);
		const visibleIds = new Set(this.orderedIds);
		this.selectedIds = new Set([...this.selectedIds].filter((id) => visibleIds.has(id)));
		if (this.selectedId && visibleIds.has(this.selectedId)) {
			this.selectedSection = null;
		} else if (this.selectedId) {
			// A row can move into a folded section while the board is polling.
			const row = this.rows.find((row) => rowKey(row) === this.selectedId);
			this.selectedSection = row ? rowState(row) : null;
			this.selectedId = null;
		}
		if (this.selectedSection && !groups.some((group) => group.state === this.selectedSection)) this.selectedSection = null;
		if (!this.selectedId && !this.selectedSection) {
			// Preserve the existing initial focus on a session when one is visible.
			this.selectedId = this.orderedIds[0] ?? null;
			if (!this.selectedId) this.selectedSection = this.listTargets[0]?.state ?? null;
		}
		if (this.orderedIds.length === 0 && this.mode === "select") this.mode = "list";
		if (!this.selectedId) this.cancelPrewarm();
		else if (this.selectedId !== previousSelected) this.schedulePrewarm();
	}

	/**
	 * Issue #254: the slot a demote command is about to vacate. Capture it BEFORE
	 * the state command runs — afterwards the row has already moved and the old
	 * position is only recoverable from the pre-mutation order.
	 */
	private capturePositionAnchor(id: string, removedIds: string[] = [id]): PositionAnchor | null {
		return neighborAfterRemoval(this.orderedIds, removedIds, id);
	}

	/**
	 * Issue #254: apply a captured anchor after refresh(). Prefer the row that
	 * filled the slot, else clamp to the old index. Never assign an id that is no
	 * longer visible — refresh() would read it as "selected row vanished" and jump
	 * to the top of the list.
	 */
	private applyPositionAnchor(anchor: PositionAnchor | null): void {
		if (!anchor) return;
		const last = this.orderedIds.length - 1;
		if (last < 0) return;
		const neighbor = anchor.neighborId;
		const target = neighbor && this.orderedIds.includes(neighbor)
			? neighbor
			: this.orderedIds[Math.min(anchor.anchorIndex, last)];
		if (!target) return;
		this.selectedId = target;
		this.selectedSection = null;
		// Defer like every other prewarm entry point: a burst of `h` presses must
		// spawn at most one host, for the resting selection (prewarm-schedule.mjs).
		this.schedulePrewarm();
	}

	private selectedRow(): Row | null {
		const id = this.mode === "peek" || this.mode === "reply" ? this.peekId : this.selectedId;
		return id ? (this.rows.find((r) => rowKey(r) === id) ?? this.deps.service.row(id)) : null;
	}

	private serviceFor(row: Row): Service {
		return (row.meta.remote && this.deps.remoteBackend ? this.deps.remoteBackend : this.deps.service) as Service;
	}

	private selectionCount(): number {
		return this.selectedIds.size;
	}

	private unreadCount(): number {
		return this.rows.filter((row) => {
			const lastVisitedAt = row.state?.lastVisitedAt ?? null;
			const lastAgentActivityAt = row.state?.lastAgentActivityAt ?? null;
			return lastAgentActivityAt !== null && (lastVisitedAt === null || lastAgentActivityAt > lastVisitedAt);
		}).length;
	}

	private isSelectedForBatch(viewId: string): boolean {
		return this.selectedIds.has(viewId);
	}

	private startSelectionMode(): void {
		if (!this.selectedId) return;
		this.mode = "select";
		this.selectedIds.clear();
		this.notifyInputState("SELECT mode — 0 selected", "accent");
	}

	private openHelp(returnMode: ReturnableMode): void {
		this.helpReturnMode = returnMode;
		this.mode = "help";
	}

	private openPtyHelp(returnMode: ReturnableMode): void {
		this.ptyHelpReturnMode = returnMode;
		this.mode = "ptyHelp";
	}

	private exitSelectionMode(clear = true): void {
		if (clear) this.selectedIds.clear();
		this.mode = "list";
		this.notifyInputState("NORMAL mode", "muted");
	}

	private toggleSelectedCurrent(): void {
		if (!this.selectedId) return;
		if (this.selectedIds.has(this.selectedId)) this.selectedIds.delete(this.selectedId);
		else this.selectedIds.add(this.selectedId);
	}

	private selectAllVisible(): void {
		this.selectedIds = new Set(this.orderedIds);
	}

	private selectedBatchRows(): Row[] {
		return [...this.selectedIds].map((id) => this.rows.find((row) => rowKey(row) === id) ?? this.deps.service.row(id)).filter((row): row is Row => Boolean(row));
	}

	private moveSelection(delta: number): void {
		// Batch selection still navigates sessions only, never section headings.
		const targets: ListTarget[] = this.mode === "select"
			? this.listTargets.filter((target) => target.kind === "row")
			: this.listTargets;
		if (targets.length === 0) return;
		const cur = targets.findIndex((target) => target.kind === "section"
			? target.state === this.selectedSection
			: target.id === this.selectedId);
		const next = (((cur < 0 ? 0 : cur) + delta) % targets.length + targets.length) % targets.length;
		const target = targets[next];
		this.selectedId = target.kind === "row" ? target.id : null;
		this.selectedSection = target.kind === "section" ? target.state : null;
		if (this.selectedId) this.schedulePrewarm();
		else this.cancelPrewarm();
	}

	private isSectionFolded(state: SectionState): boolean {
		// Search results remain discoverable without discarding saved folds.
		return !this.filterQuery.trim() && this.foldedSections.has(state);
	}

	private toggleSectionFold(folded?: boolean): void {
		const row = this.selectedRow();
		const state = this.selectedSection ?? (row ? rowState(row) : null);
		if (!state) return;
		if (this.filterQuery.trim()) {
			this.notifyInputState("Clear the filter to fold sections", "muted");
			return;
		}
		if (folded ?? !this.foldedSections.has(state)) this.foldedSections.add(state);
		else this.foldedSections.delete(state);
		// Header focus keeps a collapsed section reachable and never leaves a
		// hidden session as the target of attach/delete/hold actions.
		this.selectedId = null;
		this.selectedSection = state;
		this.refresh();
		try {
			saveFoldedSections(this.deps.root, this.foldedSections);
		} catch {
			this.notifyInputState("Fold changed for now; could not save preference", "warning");
		}
	}

	private schedulePrewarm(): void {
		this.cancelPrewarm();
		const row = this.selectedRow();
		if (!row) return;
		if (row.meta.remote) this.remotePrewarmScheduler.schedule();
		else this.prewarmScheduler.schedule();
	}

	private cancelPrewarm(): void {
		this.prewarmScheduler.cancel();
		this.remotePrewarmScheduler.cancel();
	}

	private prewarmSelected(): void {
		// A debounced timer can outlive mode changes; never prewarm from modes
		// where selectedId is not the navigation target.
		if (this.mode !== "list" && this.mode !== "select") return;
		const id = this.selectedId;
		if (!id || id === this.prewarmedId) return;
		// Same-tick re-entry: the service call is async, so `prewarmedId` is not set
		// yet. Claim the id first so two debounce ticks cannot double-launch.
		if (this.prewarmingId === id) return;
		const row = this.selectedRow();
		if (!row) return;
		// hostActive claims (starting/alive/stopping) already have a launch — mark
		// them prewarmed without another service call; a pending claim is not a
		// failure to retry on every debounce tick (issue #70 A14).
		const decision = planPrewarm({ hostActive: row.hostActive, agentBusy: isAgentBusy(row) });
		if (decision.action === "skip") return;
		if (decision.action === "mark-only") {
			this.prewarmedId = id;
			return;
		}
		if (row.meta.remote) {
			if (row.stale === true || !this.deps.remoteBackend?.prewarmHost) return;
			this.prewarmingId = id;
			void Promise.resolve(this.deps.remoteBackend.prewarmHost(row.meta.id))
				.then((res) => { if (res?.ok) this.prewarmedId = id; })
				.catch(() => {})
				.finally(() => { if (this.prewarmingId === id) this.prewarmingId = null; });
			return;
		}
		this.prewarmingId = id;
		void Promise.resolve(this.deps.service.prewarmHost?.(id))
			.then((res) => { if (res?.ok) this.prewarmedId = id; })
			.catch(() => {})
			.finally(() => { if (this.prewarmingId === id) this.prewarmingId = null; });
	}

	private notice(text: string, level: FlashLevel = "info"): void {
		this.flash = { text, level };
	}

	private notifyInputState(text: string, color: InputNoticeColor): void {
		this.inputNotice = { text, color, expiresAt: Date.now() + 3_000 };
	}

	private currentInputNotice(): InputNotice | null {
		if (this.inputNotice && this.inputNotice.expiresAt <= Date.now()) this.inputNotice = null;
		return this.inputNotice;
	}

	// ---- input --------------------------------------------------------------

	handleInput(data: string): void {
		switch (this.mode) {
			case "list":
				this.handleListKey(data);
				break;
			case "select":
				this.handleSelectKey(data);
				break;
			case "dispatch":
				this.handleTextMode(data, () => this.openLaunchDialog(), () => this.leaveDispatchMode());
				break;
			case "filter":
				this.handleTextMode(data, () => this.toListMode(), () => this.clearFilter(), { live: true });
				break;
			case "rename":
				this.handleTextMode(data, () => this.submitRename(), () => this.toListMode());
				break;
			case "reply":
				this.handleTextMode(data, () => this.submitReply(), () => (this.mode = "peek"));
				break;
			case "peek":
				this.handlePeekKey(data);
				break;
			case "session":
				this.handleSessionKey(data);
				break;
			case "evidence":
				this.handleEvidenceKey(data);
				break;
			case "launch":
				this.handleLaunchKey(data);
				break;
			case "confirm":
				this.handleConfirmKey(data);
				break;
			case "help":
				this.mode = this.helpReturnMode;
				break;
			case "ptyHelp":
				this.mode = this.ptyHelpReturnMode;
				break;
		}
		requestDashboardRender(this.tui);
	}

	/** Issue #258: observe-only mouse hook. pi keeps every gesture (selection,
	 * copy, links); the settler only drops the stale highlight after
	 * copy-on-select. Always returns undefined — never consumes. */
	handleMouse(_event: TuiMouseEvent): TuiMouseEventResult | undefined {
		this.selectionSettler.observeMouse(_event);
		return undefined;
	}

	private handleListKey(data: string): void {
		if (!matchesKey(data, Key.ctrl("x"))) this.deleteArm = null;
		if (matchesKey(data, Key.up) || data === "k") return void this.moveSelection(-1);
		if (matchesKey(data, Key.down) || data === "j") return void this.moveSelection(1);
		// Older pi-tui matchesKey misses unmodified modifyOtherKeys Tab, even
		// though parseKey decodes it correctly (some terminal/tmux paths use it).
		if (matchesKey(data, Key.tab) || parseKey(data) === Key.tab) return this.toggleSectionFold();
		if (this.selectedSection && matchesKey(data, Key.left)) return this.toggleSectionFold(true);
		if (this.selectedSection && (matchesKey(data, Key.right) || data === "l")) return this.toggleSectionFold(false);
		if (matchesKey(data, Key.right) || data === ">" || data === "l") return this.attachSelected();
		if (data === "v") return this.openSessionView();
		if (data === "e") return this.openEvidenceView();
		if (matchesKey(data, Key.enter)) {
			if (this.input.trim()) return this.openLaunchDialog();
			if (this.selectedSection) return this.toggleSectionFold();
			return this.attachSelected();
		}
		if (matchesKey(data, Key.space)) return this.selectedSection ? this.toggleSectionFold() : this.openPeek();
		if (data === "m") return this.startSelectionMode();
		if (data === "/") return this.startFilter();
		if (data === "?") return this.openHelp("list");
		if (data === "!") return this.openPtyHelp("list");
		if (data === "i") return this.startDispatch();
		if (matchesKey(data, Key.ctrl("n"))) return this.startDispatch("hello");
		if (matchesKey(data, Key.ctrl("r"))) return this.startRename();
		if (matchesKey(data, Key.ctrl("t"))) return this.togglePin();
		if (matchesKey(data, Key.ctrl("s"))) return this.stopSelected();
		if (data === "d") return this.confirmDone();
		if (data === "x") return this.confirmDelete();
		if (data === "h") return this.toggleHold();
		if (matchesKey(data, Key.ctrl("x"))) return this.handleDeleteKey();
		if (data === "X") return this.confirmDeleteState();
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			if (this.input.length > 0) {
				this.setInput("");
				return;
			}
			return this.done({ action: "exit" });
		}
		if (isPrintable(data) || isBracketedPaste(data)) {
			this.notifyInputState("Press i to enter INSERT mode, then type or paste", "accent");
			return;
		}
	}

	private handleSelectKey(data: string): void {
		if (matchesKey(data, Key.up) || data === "k") return void this.moveSelection(-1);
		if (matchesKey(data, Key.down) || data === "j") return void this.moveSelection(1);
		if (matchesKey(data, Key.space)) {
			this.toggleSelectedCurrent();
			return;
		}
		if (data === "a") {
			this.selectAllVisible();
			this.notifyInputState(`SELECT mode — ${this.selectionCount()} selected`, "accent");
			return;
		}
		if (data === "d") return this.confirmDoneSelection();
		if (matchesKey(data, Key.ctrl("x"))) return this.confirmDeleteSelection();
		if (data === "u") {
			this.selectedIds.clear();
			this.notifyInputState("SELECT mode — selection cleared", "accent");
			return;
		}
		if (data === "m" || matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			this.exitSelectionMode(true);
			return;
		}
		if (data === "?") return this.openHelp("select");
		if (data === "!") return this.openPtyHelp("select");
	}

	private handlePeekKey(data: string): void {
		if (matchesKey(data, Key.escape)) return void (this.mode = "list");
		if (matchesKey(data, Key.right) || data === ">" || data === "l") return this.attachPeek();
		if (data === "v") return this.openSessionView();
		if (matchesKey(data, Key.up) || data === "k") {
			this.peekStep(-1);
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.peekStep(1);
			return;
		}
		if (matchesKey(data, Key.enter) || data === "r") return this.startReply();
		if (data === "e") return this.openEvidenceView();
		if (data === "d") return this.confirmDone();
		if (data === "h") return this.toggleHold();
		if (data === "a") return this.attachPeek();
		if (data === "!") return this.openPtyHelp("peek");
	}

	private handleSessionKey(data: string): void {
		if (data === "!") return this.openPtyHelp("session");
		const termRows = this.tui.terminal?.rows ?? 24;
		const page = Math.max(1, termRows - 8);
		if (matchesKey(data, Key.left) || matchesKey(data, Key.escape) || data === "<") {
			const row = this.selectedRow();
			if (row && !row.meta.remote) void this.deps.service.markVisited?.(row.meta.id)?.catch(() => {});
			this.mode = "list";
			return;
		}
		if (matchesKey(data, Key.up) || data === "k") {
			this.sessionScrollTop = Math.max(0, this.sessionScrollTop - 1);
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.sessionScrollTop += 1;
			return;
		}
		if (matchesKey(data, Key.pageUp)) {
			this.sessionScrollTop = Math.max(0, this.sessionScrollTop - page);
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.sessionScrollTop += page;
			return;
		}
		if (matchesKey(data, Key.space)) return this.openPeek();
		if (data === "e") return this.openEvidenceView();
		if (data === "r") {
			this.startReply();
			return;
		}
		if (data === "d") return this.confirmDone();
		if (data === "h") return this.toggleHold();
		if (data === "a" || matchesKey(data, Key.enter)) return this.attachSelected();
	}

	private handleEvidenceKey(data: string): void {
		const termRows = this.tui.terminal?.rows ?? 24;
		const page = Math.max(1, termRows - 8);
		if (matchesKey(data, Key.left) || matchesKey(data, Key.escape) || data === "<") {
			this.mode = "list";
			return;
		}
		if (matchesKey(data, Key.up) || data === "k") {
			this.evidenceScrollTop = Math.max(0, this.evidenceScrollTop - 1);
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.evidenceScrollTop += 1;
			return;
		}
		if (matchesKey(data, Key.pageUp)) {
			this.evidenceScrollTop = Math.max(0, this.evidenceScrollTop - page);
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			this.evidenceScrollTop += page;
			return;
		}
		if (data === "r") return this.startReply();
		if (data === "v") return this.openSessionView();
		if (data === "a" || matchesKey(data, Key.enter) || matchesKey(data, Key.right) || data === "l") return this.attachSelected();
		if (data === "x") return this.confirmClearDiagnostics();
	}

	private handleConfirmKey(data: string): void {
		if (data === "y" || data === "Y" || matchesKey(data, Key.enter)) {
			const action = this.pending?.onYes;
			const returnMode = this.pending?.returnMode ?? "list";
			this.pending = null;
			this.mode = returnMode;
			try {
				action?.();
			} catch (err) {
				this.notice(err instanceof Error ? err.message : String(err), "error");
			}
			return;
		}
		// any other key cancels
		const returnMode = this.pending?.returnMode ?? "list";
		this.pending = null;
		this.mode = returnMode;
	}

	private currentLaunchTarget(launch: LaunchState): ReturnType<typeof resolveLaunchTarget> {
		return resolveLaunchTarget({
			hasRemoteBackend: Boolean(this.deps.remoteBackend),
			selectedChoice: launch.workspaces[launch.workspaceIndex] ?? null,
			explicitLocal: launch.explicitLocal === true,
		});
	}

	private activeLaunchFields(launch: LaunchState): LaunchField[] {
		const target = this.currentLaunchTarget(launch);
		return buildLaunchFields({
			hasRemoteBackend: Boolean(this.deps.remoteBackend),
			targetKind: target.target,
			hasRemoteModels: launch.remoteHostSupported && launch.remoteChoices.length > 0,
		}) as LaunchField[];
	}

	private clampLaunchFieldIndex(launch: LaunchState): void {
		const fields = this.activeLaunchFields(launch);
		if (launch.fieldIndex < 0 || launch.fieldIndex >= fields.length) {
			launch.fieldIndex = 0;
		}
	}

	private clearRemoteDirTimer(launch: LaunchState | null): void {
		if (launch?.remoteDirDebounceTimer) {
			clearTimeout(launch.remoteDirDebounceTimer);
			launch.remoteDirDebounceTimer = null;
		}
	}

	private handleLaunchKey(data: string): void {
		const launch = this.launch;
		if (!launch) {
			this.mode = "list";
			return;
		}
		if (launch.picker) {
			this.handleLaunchPickerKey(data, launch);
			return;
		}
		const fields = this.activeLaunchFields(launch);
		this.clampLaunchFieldIndex(launch);
		if (matchesKey(data, Key.up)) {
			launch.fieldIndex = nextLaunchFieldIndex(launch.fieldIndex, -1, fields.length);
			return;
		}
		if (matchesKey(data, Key.down)) {
			launch.fieldIndex = nextLaunchFieldIndex(launch.fieldIndex, 1, fields.length);
			return;
		}
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			this.closeLaunchDialog();
			return;
		}
		if (matchesKey(data, Key.enter)) {
			this.activateLaunchField();
			return;
		}
		const activeField = fields[launch.fieldIndex];
		if (activeField === "cwd" || activeField === "model") {
			const seeded = this.applyLaunchQueryInput("", data);
			if (seeded !== null) {
				this.openLaunchPicker(activeField, seeded);
			}
		}
	}

	private launchFieldCount(): number {
		if (!this.launch) return this.deps.remoteBackend ? 6 : 5;
		return this.activeLaunchFields(this.launch).length;
	}

	private handleLaunchPickerKey(data: string, launch: LaunchState): void {
		const target = this.currentLaunchTarget(launch);
		const isRemoteHost = target.target === "remote-host";
		const usesRemoteModels = target.target === "remote-host" || (target.target === "remote" && launch.remoteHostSupported && launch.remoteChoices.length > 0);

		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
			this.clearRemoteDirTimer(launch);
			launch.remoteDirsLoading = false;
			launch.picker = null;
			return;
		}
		if (matchesKey(data, Key.up)) {
			if (launch.picker === "cwd") launch.cwdSuggestionIndex = Math.max(0, launch.cwdSuggestionIndex - 1);
			else if (launch.picker === "model") launch.modelIndex = Math.max(0, launch.modelIndex - 1);
			else if (launch.picker === "workspace") launch.workspaceIndex = Math.max(0, launch.workspaceIndex - 1);
			else launch.thinkingIndex = Math.max(0, launch.thinkingIndex - 1);
			return;
		}
		if (matchesKey(data, Key.down)) {
			if (launch.picker === "cwd") launch.cwdSuggestionIndex = Math.min(Math.max(0, launch.cwdSuggestions.length - 1), launch.cwdSuggestionIndex + 1);
			else if (launch.picker === "model") launch.modelIndex = Math.min(Math.max(0, launch.modelFiltered.length - 1), launch.modelIndex + 1);
			else if (launch.picker === "workspace") launch.workspaceIndex = Math.min(Math.max(0, launch.workspaces.length - 1), launch.workspaceIndex + 1);
			else {
				const opts = usesRemoteModels ? launch.remoteThinkingOptions : launch.thinkingOptions;
				launch.thinkingIndex = Math.min(Math.max(0, opts.length - 1), launch.thinkingIndex + 1);
			}
			return;
		}
		if (matchesKey(data, Key.enter)) {
			if (launch.picker === "workspace") {
				const selected = launch.workspaces[launch.workspaceIndex];
				launch.selectedTargetId = selected?.workspaceId ?? null;
				launch.explicitLocal = selected?.workspaceId === LOCAL_LAUNCH_TARGET;
				launch.picker = null;
				if (selected?.workspaceId === HOST_UNIFIED_LAUNCH_TARGET && !launch.remoteContextInFlight) {
					const cachedHost = this.deps.remoteBackend?.cachedHostLaunchContext?.();
					if (!launch.remoteHostSupported || cachedHost?.stale !== false) {
						this.revalidateRemoteHostContext(launch);
					}
				}
				const nextFields = this.activeLaunchFields(launch);
				const wsIdx = nextFields.indexOf("workspace");
				launch.fieldIndex = wsIdx >= 0 ? wsIdx : 0;
				return;
			}
			if (launch.picker === "cwd") {
				this.clearRemoteDirTimer(launch);
				launch.remoteDirsLoading = false;
				if (isRemoteHost) {
					const highlighted = launch.cwdSuggestions[launch.cwdSuggestionIndex];
					const typed = expandPathWithHome(launch.cwdQuery, launch.remoteHomeDir);
					const selected = highlighted ?? (isAbsoluteLike(typed) ? typed : null);
					if (!selected) {
						this.notice("Select a remote folder", "warn");
						return;
					}
					this.selectRemoteLaunchCwd(selected);
					if (this.launch) this.launch.picker = null;
					return;
				}
				const selected = launch.cwdSuggestions[launch.cwdSuggestionIndex] ?? resolveDirectoryValue(launch.cwdQuery, launch.cwd);
				if (!selected) {
					this.notice("Select an existing folder", "warn");
					return;
				}
				this.selectLaunchCwd(selected);
				if (this.launch) this.launch.picker = null;
				return;
			}
			if (launch.picker === "model") {
				const selected = launch.modelFiltered[launch.modelIndex];
				if (!selected) {
					this.notice("Select a model", "warn");
					return;
				}
				if (usesRemoteModels) this.selectRemoteLaunchModel(selected);
				else this.selectLaunchModel(selected);
				launch.picker = null;
				return;
			}
			const options = usesRemoteModels ? launch.remoteThinkingOptions : launch.thinkingOptions;
			const selectedThinking = options[launch.thinkingIndex];
			if (selectedThinking) {
				if (usesRemoteModels) {
					launch.remoteThinking = selectedThinking;
					launch.remoteThinkingOverridden = true;
				} else {
					launch.thinking = selectedThinking;
				}
			}
			launch.picker = null;
			return;
		}
		if (launch.picker === "cwd" && matchesKey(data, Key.tab)) {
			if (isRemoteHost) {
				if (launch.cwdSuggestions.length > 0) {
					const sep = launch.remoteHomeDir?.includes("\\") ? "\\" : "/";
					if (launch.cwdPickerMode === "browse") {
						const current = launch.cwdSuggestions[launch.cwdSuggestionIndex] ?? launch.cwdSuggestions[0];
						const trimmedQuery = expandPathWithHome(launch.cwdQuery, launch.remoteHomeDir).replace(/[\\/]+$/, "");
						let usedIndex = launch.cwdSuggestionIndex;
						let completed = current;
						if (launch.cwdSuggestions.length > 1 && completed.replace(/[\\/]+$/, "") === trimmedQuery) {
							usedIndex = (usedIndex + 1) % launch.cwdSuggestions.length;
							completed = launch.cwdSuggestions[usedIndex];
						}
						launch.cwdQuery = completed.endsWith(sep) ? completed : `${completed}${sep}`;
						launch.cwdSuggestionIndex = usedIndex;
						this.fetchRemoteDirs(launch, launch.cwdQuery);
					} else {
						const completed = launch.cwdSuggestions[launch.cwdSuggestionIndex] ?? launch.cwdSuggestions[0];
						launch.cwdQuery = completed.endsWith(sep) ? completed : `${completed}${sep}`;
						launch.cwdPickerMode = "browse";
						launch.cwdSuggestionIndex = 0;
						this.fetchRemoteDirs(launch, launch.cwdQuery);
					}
				}
				return;
			}
			if (launch.cwdSuggestions.length > 0) {
				if (launch.cwdPickerMode === "browse") {
					const completion = browseTabCompletion(launch.cwdQuery, launch.cwdSuggestions, launch.cwdSuggestionIndex);
					if (completion) {
						launch.cwdQuery = completion.query;
						const state = nextCwdPickerState(launch.cwdQuery, launch.cwdRanked, launch.cwd);
						launch.cwdPickerMode = state.mode;
						launch.cwdSuggestions = state.suggestions;
						launch.cwdSuggestionIndex = Math.max(0, state.suggestions.indexOf(completion.completed));
					}
				} else {
					const completed = launch.cwdSuggestions[launch.cwdSuggestionIndex] ?? launch.cwdSuggestions[0];
					launch.cwdQuery = completed;
					const state = nextCwdPickerState(launch.cwdQuery, launch.cwdRanked, launch.cwd);
					launch.cwdPickerMode = state.mode;
					launch.cwdSuggestions = state.suggestions;
					launch.cwdSuggestionIndex = Math.max(0, state.suggestions.indexOf(completed));
				}
			}
			return;
		}
		if (launch.picker === "cwd") {
			const next = this.applyLaunchQueryInput(launch.cwdQuery, data);
			if (next !== null) {
				launch.cwdQuery = next;
				if (isRemoteHost) {
					this.updateRemoteCwdPickerSuggestions(launch, next);
				} else {
					const state = nextCwdPickerState(next, launch.cwdRanked, launch.cwd);
					launch.cwdPickerMode = state.mode;
					launch.cwdSuggestions = state.suggestions;
					launch.cwdSuggestionIndex = 0;
				}
			}
			return;
		}
		if (launch.picker === "model") {
			const next = this.applyLaunchQueryInput(launch.modelQuery, data);
			if (next !== null) {
				launch.modelQuery = next;
				const sourceChoices = usesRemoteModels ? launch.remoteChoices : launch.choices;
				launch.modelFiltered = filterLaunchChoices(sourceChoices, next);
				launch.modelIndex = 0;
			}
		}
	}

	private applyLaunchQueryInput(current: string, data: string): string | null {
		if (matchesKey(data, Key.backspace)) return current.slice(0, -1);
		if (isBracketedPaste(data)) return `${current}${stripBracketedPaste(data)}`;
		if (isPrintable(data)) return `${current}${data}`;
		return null;
	}

	private activateLaunchField(): void {
		const launch = this.launch;
		if (!launch) return;
		const fields = this.activeLaunchFields(launch);
		this.clampLaunchFieldIndex(launch);
		const field = fields[launch.fieldIndex];
		if (field === "start") {
			this.confirmLaunch();
			return;
		}
		if (field === "workspace" && this.deps.remoteBackend?.workspaces) {
			this.openLaunchPicker("workspace");
			return;
		}
		if (field === "cwd") return this.openLaunchPicker("cwd");
		if (field === "worktree") {
			launch.remoteWorktree = !launch.remoteWorktree;
			return;
		}
		if (field === "model") return this.openLaunchPicker("model", "");
		if (field === "thinking") {
			const target = this.currentLaunchTarget(launch);
			const usesRemote = target.target === "remote-host" || (target.target === "remote" && launch.remoteHostSupported && launch.remoteChoices.length > 0);
			const opts = usesRemote ? launch.remoteThinkingOptions : launch.thinkingOptions;
			if (opts.length <= 1) return;
			this.openLaunchPicker("thinking");
			return;
		}
		if (field === "action") {
			launch.action = launch.action === "attach" ? "background" : "attach";
			return;
		}
	}

	private applyLaunchWorkspaceChoices(
		launch: LaunchState,
		rawWorkspaces: Array<{ workspaceId: string; displayName?: string }>,
		hostUnified: boolean,
	): void {
		const choices = buildLaunchWorkspaceChoices(rawWorkspaces, {
			hasRemoteBackend: true,
			hostUnified,
			hostLabel: this.deps.remoteBackend?.hostLabel?.() ?? null,
		});
		launch.workspaces = choices;
		const selection = selectLaunchWorkspaceTarget(choices, {
			preferredTarget: launch.selectedTargetId,
			explicitLocal: launch.explicitLocal,
		});
		launch.workspaceIndex = selection.workspaceIndex;
		launch.explicitLocal = selection.explicitLocal;
		this.clampLaunchFieldIndex(launch);
	}

	private revalidateRemoteHostContext(launch: LaunchState, opts: { force?: boolean } = {}): void {
		const backend = this.deps.remoteBackend;
		if (!backend?.hostLaunchContext) return;
		const hadCache = launch.remoteHostSupported;
		if (!hadCache) launch.remoteLoading = true;
		launch.remoteContextInFlight = true;
		const reqSeq = ++launch.remoteContextSeq;
		const scopedCwd = launch.remoteCwdOverridden && launch.remoteCwd ? launch.remoteCwd : undefined;
		const callOpts = !scopedCwd && !opts.force && hadCache ? { maxAgeMs: 30_000 } : undefined;
		void backend.hostLaunchContext(scopedCwd, callOpts).then((res) => {
			if (this.launch !== launch || this.disposed || launch.remoteContextSeq !== reqSeq) return;
			launch.remoteContextInFlight = false;
			if (res?.supported && res.context) {
				this.applyRemoteLaunchContext(launch, res.context, { preserveSelection: true });
			} else if (res && res.supported === false) {
				// Older server without /v1/host/launch-context: degrade gracefully to workspace-only choices.
				launch.remoteHostSupported = false;
				const remoteOnly = launch.workspaces
					.filter((item) => item.kind === "remote")
					.map(({ workspaceId, displayName }) => ({ workspaceId, displayName }));
				this.applyLaunchWorkspaceChoices(launch, remoteOnly, false);
			} else if (!launch.remoteHostSupported) {
				launch.remoteHostError = res?.error ?? "Remote host context unavailable";
			}
			launch.remoteLoading = false;
			this.clampLaunchFieldIndex(launch);
			this.tui.requestRender();
		}).catch(() => {
			if (this.launch !== launch || this.disposed || launch.remoteContextSeq !== reqSeq) return;
			launch.remoteContextInFlight = false;
			if (!launch.remoteHostSupported) {
				launch.remoteHostError = "Remote host context unavailable";
			}
			launch.remoteLoading = false;
			this.tui.requestRender();
		});
	}

	private openLaunchDialog(): void {
		const prompt = this.input.trim();
		if (!prompt) return this.toListMode();
		const defaults = this.launchDefaults();
		try {
			ensureCwdStatsSeeded(this.deps.root);
		} catch {
			/* best effort: favorites degrade to browse mode */
		}
		const launch = this.buildLaunchState(defaults.cwd, defaults.model, defaults.thinking);
		this.launch = launch;
		this.mode = "launch";
		const backend = this.deps.remoteBackend;
		if (backend) {
			const wantsHostContextNow = backend.hasHostAccess?.() === true && typeof backend.hostLaunchContext === "function";
			if (wantsHostContextNow) {
				const cachedHost = backend.cachedHostLaunchContext?.();
				if (!cachedHost?.context || cachedHost.stale !== false) {
					this.revalidateRemoteHostContext(launch);
				}
			}
			if (backend.workspaces) {
				if (!launch.explicitLocal && !launch.remoteHostSupported && this.currentLaunchTarget(launch).target === "blocked") {
					launch.remoteLoading = true;
				}
				void backend.workspaces().then((items) => {
					if (this.launch !== launch || this.disposed) return;
					const rawWorkspaces = items as Array<{ workspaceId: string; displayName?: string }>;
					const hostAccess = backend.hasHostAccess?.() === true;
					const wantsHostContext = hostAccess && typeof backend.hostLaunchContext === "function";
					this.applyLaunchWorkspaceChoices(launch, rawWorkspaces, wantsHostContext);
					if (wantsHostContext && !launch.remoteContextInFlight) {
						const cachedHost = backend.cachedHostLaunchContext?.();
						if (!launch.remoteHostSupported || cachedHost?.stale !== false) {
							this.revalidateRemoteHostContext(launch);
						}
					}
					if (!launch.remoteContextInFlight) {
						launch.remoteLoading = false;
					}
					this.clampLaunchFieldIndex(launch);
					this.tui.requestRender();
				}).catch(() => {
					if (this.launch !== launch || this.disposed) return;
					if (!launch.remoteContextInFlight) launch.remoteLoading = false;
					this.tui.requestRender();
				});
			}
		}
		this.inputNotice = null;
	}

	private applyRemoteLaunchContext(
		launch: LaunchState,
		context: RemoteHostLaunchContext,
		opts: { preserveSelection?: boolean } = {},
	): void {
		const preserve = opts.preserveSelection === true;
		launch.remoteHostSupported = true;
		launch.remoteHostError = null;
		launch.remoteHomeDir = typeof context.homeDir === "string" && context.homeDir ? context.homeDir : null;
		if (!preserve || !launch.remoteCwd || !launch.remoteCwdOverridden) {
			launch.remoteCwd = typeof context.defaultCwd === "string" && context.defaultCwd
				? context.defaultCwd
				: (launch.remoteHomeDir ?? "");
		}
		launch.remoteFavorites = Array.isArray(context.favorites) ? context.favorites : [];
		launch.remoteChoices = Array.isArray(context.choices) ? context.choices : [];
		launch.remoteScopeSource = context.scopeSource === "scoped" ? "scoped" : "all";

		const keepManualModel = preserve && launch.remoteModelOverridden;
		const preferredRef = keepManualModel && launch.remoteModel
			? canonicalModelRef(launch.remoteModel)
			: (context.defaultModel ?? null);
		const matchedChoice = preferredRef
			? launch.remoteChoices.find((choice) => `${choice.model.provider}/${choice.model.id}`.toLowerCase() === preferredRef.toLowerCase())
			: undefined;
		const selectedChoice = matchedChoice ?? launch.remoteChoices[0] ?? null;
		launch.remoteModel = selectedChoice?.model ?? null;
		const fallbackThinking = context.defaultThinking ?? "off";
		const keepManualThinking = preserve && launch.remoteThinkingOverridden;
		const thinkingBase = keepManualThinking
			? launch.remoteThinking
			: (keepManualModel
				? (matchedChoice?.thinkingLevel ?? launch.remoteThinking ?? fallbackThinking)
				: (matchedChoice?.thinkingLevel ?? fallbackThinking));
		launch.remoteThinkingOptions = supportedThinkingLevels(launch.remoteModel) as ThinkingLevel[];
		launch.remoteThinking = clampThinkingLevel(launch.remoteModel, thinkingBase, fallbackThinking);
	}

	private updateRemoteCwdPickerSuggestions(launch: LaunchState, query: string): void {
		const trimmed = query.trim();
		const matches = filterCwdCandidates(launch.remoteFavorites, trimmed);
		if (trimmed === "" || matches.length > 0) {
			this.clearRemoteDirTimer(launch);
			launch.remoteDirsLoading = false;
			launch.cwdPickerMode = "favorites";
			launch.cwdSuggestions = matches.map((entry) => entry.path);
			launch.cwdSuggestionIndex = 0;
			return;
		}
		launch.cwdPickerMode = "browse";
		launch.cwdSuggestionIndex = 0;
		this.scheduleRemoteDirSearch(launch, query);
	}

	private scheduleRemoteDirSearch(launch: LaunchState, query: string): void {
		this.clearRemoteDirTimer(launch);
		launch.remoteDirsLoading = true;
		launch.remoteDirDebounceTimer = setTimeout(() => {
			launch.remoteDirDebounceTimer = null;
			this.fetchRemoteDirs(launch, query);
		}, 100);
		launch.remoteDirDebounceTimer.unref?.();
	}

	private fetchRemoteDirs(launch: LaunchState, query: string): void {
		const backend = this.deps.remoteBackend;
		if (!backend?.listHostDirs) {
			launch.remoteDirsLoading = false;
			launch.cwdSuggestions = [];
			return;
		}
		const seq = ++launch.remoteDirSeq;
		launch.remoteDirsLoading = true;
		void backend.listHostDirs(query, 12).then((res) => {
			if (this.launch !== launch || this.disposed || launch.remoteDirSeq !== seq || launch.picker !== "cwd") return;
			launch.remoteDirsLoading = false;
			launch.cwdPickerMode = "browse";
			launch.cwdSuggestions = Array.isArray(res?.suggestions) ? res.suggestions : [];
			launch.cwdSuggestionIndex = Math.min(launch.cwdSuggestionIndex, Math.max(0, launch.cwdSuggestions.length - 1));
			this.tui.requestRender();
		}).catch(() => {
			if (this.launch !== launch || this.disposed || launch.remoteDirSeq !== seq) return;
			launch.remoteDirsLoading = false;
			this.tui.requestRender();
		});
	}

	private selectRemoteLaunchCwd(cwd: string): void {
		const launch = this.launch;
		if (!launch) return;
		launch.remoteCwd = cwd;
		launch.remoteCwdOverridden = true;
		const fields = this.activeLaunchFields(launch);
		const cwdIdx = fields.indexOf("cwd");
		if (cwdIdx >= 0) launch.fieldIndex = cwdIdx;
		const backend = this.deps.remoteBackend;
		if (!backend?.hostLaunchContext) {
			launch.remoteContextInFlight = false;
			launch.remoteLoading = false;
			return;
		}
		launch.remoteContextInFlight = true;
		const seq = ++launch.remoteContextSeq;
		void backend.hostLaunchContext(cwd).then((res) => {
			if (this.launch !== launch || this.disposed || launch.remoteContextSeq !== seq) return;
			launch.remoteContextInFlight = false;
			launch.remoteLoading = false;
			if (res?.supported && res.context) {
				this.applyRemoteLaunchContext(launch, res.context, { preserveSelection: true });
			} else if (!launch.remoteHostSupported) {
				launch.remoteHostError = res?.error ?? "Remote host context unavailable";
			}
			this.tui.requestRender();
		}).catch(() => {
			if (this.launch !== launch || this.disposed || launch.remoteContextSeq !== seq) return;
			launch.remoteContextInFlight = false;
			launch.remoteLoading = false;
			if (!launch.remoteHostSupported) {
				launch.remoteHostError = "Remote host context unavailable";
			}
			this.tui.requestRender();
		});
	}

	private selectRemoteLaunchModel(choice: LaunchChoice): void {
		const launch = this.launch;
		if (!launch) return;
		launch.remoteModel = choice.model;
		launch.remoteModelOverridden = true;
		launch.modelQuery = "";
		launch.modelFiltered = filterLaunchChoices(launch.remoteChoices, "");
		launch.modelIndex = Math.max(0, launch.modelFiltered.findIndex((entry) => sameLaunchModel(entry.model, choice.model)));
		launch.remoteThinkingOptions = supportedThinkingLevels(choice.model) as ThinkingLevel[];
		launch.remoteThinking = clampThinkingLevel(choice.model, choice.thinkingLevel ?? launch.remoteThinking, launch.remoteThinking);
		launch.thinkingIndex = Math.max(0, launch.remoteThinkingOptions.indexOf(launch.remoteThinking));
	}

	private launchDefaults(): { cwd: string; model: LaunchModel | null; thinking: ThinkingLevel } {
		const saved = this.lastLaunchPrefs;
		const cwd = resolveDirectoryValue(saved?.cwd ?? "", this.deps.defaultCwd) ?? this.deps.defaultCwd;
		const model = saved?.model ? findLaunchModelByRef(this.deps.availableModels, saved.model) ?? this.deps.currentModel : this.deps.currentModel;
		const thinking = saved?.thinkingLevel ?? this.deps.currentThinkingLevel;
		return { cwd, model, thinking };
	}

	private closeLaunchDialog(): void {
		this.clearRemoteDirTimer(this.launch);
		this.launch = null;
		this.mode = "list";
	}

	private confirmLaunch(): void {
		const launch = this.launch;
		if (!launch) return;
		const target = this.currentLaunchTarget(launch);
		if (target.target === "remote-host") {
			this.submitDispatch({
				cwd: launch.remoteCwd,
				worktree: launch.remoteWorktree,
				model: launch.remoteModel ? canonicalModelRef(launch.remoteModel) : null,
				thinkingLevel: launch.remoteThinking,
				attach: launch.action === "attach",
			});
			return;
		}
		if (target.target === "remote") {
			const hasRemoteModels = launch.remoteHostSupported && launch.remoteChoices.length > 0;
			this.submitDispatch({
				model: hasRemoteModels && launch.remoteModel ? canonicalModelRef(launch.remoteModel) : null,
				thinkingLevel: hasRemoteModels ? launch.remoteThinking : null,
				attach: launch.action === "attach",
			});
			return;
		}
		this.submitDispatch({
			cwd: launch.cwd,
			model: launch.model ? canonicalModelRef(launch.model) : null,
			thinkingLevel: launch.thinking,
			attach: launch.action === "attach",
		});
	}

	private buildLaunchState(cwd: string, preferredModel: LaunchModel | null, preferredThinking: ThinkingLevel): LaunchState {
		const context = resolveLaunchContext(cwd, this.deps.availableModels, preferredModel, preferredThinking) as {
			choices: LaunchChoice[];
			selectedModel: LaunchModel | null;
			thinking: ThinkingLevel;
			thinkingOptions: ThinkingLevel[];
			scopeSource: "scoped" | "all";
		};
		const modelFiltered = filterLaunchChoices(context.choices, "");
		const modelIndex = Math.max(0, modelFiltered.findIndex((choice) => sameLaunchModel(choice.model, context.selectedModel)));
		const thinkingOptions = supportedThinkingLevels(context.selectedModel) as ThinkingLevel[];
		const thinking = clampThinkingLevel(context.selectedModel, context.thinking, context.thinking);
		const thinkingIndex = Math.max(0, thinkingOptions.indexOf(thinking));
		const initialHostUnified = this.deps.remoteBackend?.hasHostAccess?.() === true
			&& typeof this.deps.remoteBackend?.hostLaunchContext === "function";
		const cachedWorkspaces = (this.deps.remoteBackend?.cachedWorkspaces?.() ?? []) as Array<{ workspaceId: string; displayName?: string }>;
		const workspaces = buildLaunchWorkspaceChoices(cachedWorkspaces, {
			hasRemoteBackend: Boolean(this.deps.remoteBackend),
			hostUnified: initialHostUnified,
			hostLabel: this.deps.remoteBackend?.hostLabel?.() ?? null,
		});
		const selection = selectLaunchWorkspaceTarget(workspaces, { preferredTarget: this.lastLaunchTarget });
		const state: LaunchState = {
			fieldIndex: 0,
			picker: null,
			action: "background",
			cwd,
			cwdQuery: "",
			cwdSuggestions: [],
			cwdSuggestionIndex: 0,
			cwdRanked: [],
			cwdPickerMode: "browse",
			choices: context.choices,
			scopeSource: context.scopeSource,
			model: context.selectedModel,
			modelQuery: "",
			modelFiltered,
			modelIndex,
			thinking,
			thinkingOptions,
			thinkingIndex,
			workspaces,
			workspaceIndex: selection.workspaceIndex,
			explicitLocal: selection.explicitLocal,
			selectedTargetId: this.lastLaunchTarget,
			remoteLoading: false,
			remoteContextInFlight: false,
			remoteHostSupported: false,
			remoteHostError: null,
			remoteHomeDir: null,
			remoteCwd: "",
			remoteCwdOverridden: false,
			remoteWorktree: false,
			remoteFavorites: [],
			remoteChoices: [],
			remoteScopeSource: "all",
			remoteModel: null,
			remoteThinking: "off",
			remoteThinkingOptions: ["off"],
			remoteModelOverridden: false,
			remoteThinkingOverridden: false,
			remoteDirSeq: 0,
			remoteContextSeq: 0,
			remoteDirsLoading: false,
			remoteDirDebounceTimer: null,
		};
		if (initialHostUnified) {
			const cachedHost = this.deps.remoteBackend?.cachedHostLaunchContext?.();
			if (cachedHost?.supported && cachedHost.context) {
				this.applyRemoteLaunchContext(state, cachedHost.context, { preserveSelection: false });
			}
		}
		return state;
	}

	private openLaunchPicker(picker: Exclude<LaunchPicker, null>, seed?: string): void {
		const launch = this.launch;
		if (!launch) return;
		const target = this.currentLaunchTarget(launch);
		const isRemoteHost = target.target === "remote-host";
		const usesRemoteModels = target.target === "remote-host" || (target.target === "remote" && launch.remoteHostSupported && launch.remoteChoices.length > 0);
		launch.picker = picker;
		if (picker === "cwd") {
			launch.cwdQuery = seed ?? "";
			if (isRemoteHost) {
				launch.cwdRanked = launch.remoteFavorites;
				if (launch.remoteFavorites.length > 0) {
					this.updateRemoteCwdPickerSuggestions(launch, launch.cwdQuery);
				} else {
					launch.cwdPickerMode = "browse";
					launch.cwdSuggestions = launch.remoteCwd ? [launch.remoteCwd] : [];
					launch.cwdSuggestionIndex = 0;
					this.fetchRemoteDirs(launch, launch.cwdQuery || launch.remoteCwd || "~");
				}
				return;
			}
			try {
				ensureCwdStatsSeeded(this.deps.root);
				launch.cwdRanked = existingCwdCandidates(rankedCwdCandidates(this.deps.root));
			} catch {
				launch.cwdRanked = [];
			}
			const state = nextCwdPickerState(launch.cwdQuery, launch.cwdRanked, launch.cwd);
			launch.cwdPickerMode = state.mode;
			launch.cwdSuggestions = state.suggestions;
			launch.cwdSuggestionIndex = 0;
			return;
		}
		if (picker === "model") {
			launch.modelQuery = seed ?? "";
			const sourceChoices = usesRemoteModels ? launch.remoteChoices : launch.choices;
			const activeModel = usesRemoteModels ? launch.remoteModel : launch.model;
			launch.modelFiltered = filterLaunchChoices(sourceChoices, launch.modelQuery);
			const selected = launch.modelFiltered.findIndex((choice) => sameLaunchModel(choice.model, activeModel));
			launch.modelIndex = selected >= 0 ? selected : 0;
			return;
		}
		if (picker === "thinking") {
			const activeModel = usesRemoteModels ? launch.remoteModel : launch.model;
			const activeThinking = usesRemoteModels ? launch.remoteThinking : launch.thinking;
			const options = supportedThinkingLevels(activeModel) as ThinkingLevel[];
			if (usesRemoteModels) launch.remoteThinkingOptions = options;
			else launch.thinkingOptions = options;
			launch.thinkingIndex = Math.max(0, options.indexOf(activeThinking));
		}
	}

	private selectLaunchCwd(cwd: string): void {
		const prev = this.launch;
		if (!prev) return;
		const next = this.buildLaunchState(cwd, prev.model, prev.thinking);
		next.action = prev.action;
		next.cwdQuery = cwd;
		next.cwdSuggestions = listDirectorySuggestions(cwd, cwd);
		next.workspaces = prev.workspaces;
		next.workspaceIndex = prev.workspaceIndex;
		next.explicitLocal = prev.explicitLocal;
		next.selectedTargetId = prev.selectedTargetId;
		// Any in-flight async load bound to `prev` will bail out once `this.launch`
		// changes to `next`, so clear the in-flight/loading flags on `next`.
		next.remoteLoading = false;
		next.remoteContextInFlight = false;
		next.remoteHostSupported = prev.remoteHostSupported;
		next.remoteHostError = prev.remoteHostError;
		next.remoteHomeDir = prev.remoteHomeDir;
		next.remoteCwd = prev.remoteCwd;
		next.remoteCwdOverridden = prev.remoteCwdOverridden;
		next.remoteWorktree = prev.remoteWorktree;
		next.remoteFavorites = prev.remoteFavorites;
		next.remoteChoices = prev.remoteChoices;
		next.remoteScopeSource = prev.remoteScopeSource;
		next.remoteModel = prev.remoteModel;
		next.remoteThinking = prev.remoteThinking;
		next.remoteThinkingOptions = prev.remoteThinkingOptions;
		next.remoteModelOverridden = prev.remoteModelOverridden;
		next.remoteThinkingOverridden = prev.remoteThinkingOverridden;
		next.remoteDirSeq = prev.remoteDirSeq;
		next.remoteContextSeq = prev.remoteContextSeq;
		const fields = this.activeLaunchFields(next);
		const cwdIdx = fields.indexOf("cwd");
		next.fieldIndex = cwdIdx >= 0 ? cwdIdx : 1;
		this.launch = next;
	}

	private selectLaunchModel(choice: LaunchChoice): void {
		if (!this.launch) return;
		this.launch.model = choice.model;
		this.launch.modelQuery = "";
		this.launch.modelFiltered = filterLaunchChoices(this.launch.choices, "");
		this.launch.modelIndex = Math.max(0, this.launch.modelFiltered.findIndex((entry) => sameLaunchModel(entry.model, choice.model)));
		this.launch.thinkingOptions = supportedThinkingLevels(choice.model) as ThinkingLevel[];
		this.launch.thinking = clampThinkingLevel(choice.model, choice.thinkingLevel ?? this.launch.thinking, this.launch.thinking);
		this.launch.thinkingIndex = Math.max(0, this.launch.thinkingOptions.indexOf(this.launch.thinking));
	}

	/** Shared text-editing for input modes. */
	private handleTextMode(data: string, onSubmit: () => void, onCancel: () => void, opts: { live?: boolean } = {}): void {
		void opts.live; // live filtering is driven by editor.onChange.
		if (matchesKey(data, Key.enter)) return onSubmit();
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return onCancel();
		this.handleEditorInput(data);
	}

	private handleEditorInput(data: string): void {
		this.editor.handleInput(data);
		this.input = this.editor.getExpandedText();
	}

	private startDispatch(initialText = ""): void {
		this.mode = "dispatch";
		this.notifyInputState("INSERT mode — dashboard shortcuts paused; / is literal", "success");
		if (initialText) this.handleEditorInput(initialText);
	}

	private leaveDispatchMode(): void {
		this.mode = "list";
		this.notifyInputState(this.input.trim() ? "NORMAL mode — draft kept; Enter dispatches" : "NORMAL mode — dashboard shortcuts active", "muted");
	}

	private setInput(text: string): void {
		this.input = text;
		this.editor.setText(text);
	}

	private submitEditor(textOverride?: string): void {
		if (textOverride !== undefined) this.input = textOverride;
		switch (this.mode) {
			case "filter":
				return this.toListMode();
			case "rename":
				return this.submitRename();
			case "reply":
				void this.submitReply();
				return;
			case "list":
			case "dispatch":
				return this.input.trim() ? this.openLaunchDialog() : this.attachSelected();
		}
	}

	// ---- actions ------------------------------------------------------------

	private toListMode(): void {
		this.mode = "list";
		this.setInput("");
	}

	private startFilter(): void {
		this.setInput(this.filterQuery);
		this.mode = "filter";
		this.notifyInputState("FILTER mode — type query; Esc clears", "warning");
	}

	private clearFilter(): void {
		this.setInput("");
		this.filterQuery = "";
		this.refresh();
		this.mode = "list";
		this.notifyInputState("Filter cleared — NORMAL mode", "muted");
	}

	private submitDispatch(launchOpts?: {
		cwd?: string;
		worktree?: boolean;
		model?: string | null;
		thinkingLevel?: ThinkingLevel | null;
		attach?: boolean;
	}): void {
		const text = this.input.trim();
		if (!text) return this.toListMode();
		const selectedWorkspace = this.launch?.workspaces[this.launch.workspaceIndex] ?? null;
		const launchTarget = resolveLaunchTarget({
			hasRemoteBackend: Boolean(this.deps.remoteBackend),
			selectedChoice: selectedWorkspace,
			explicitLocal: this.launch?.explicitLocal === true,
		});
		if (launchTarget.target === "blocked") {
			this.notice(launchTarget.warning, "warn");
			this.refresh();
			return;
		}
		const isRemoteDispatch = launchTarget.target === "remote-host" || launchTarget.target === "remote";
		if (launchTarget.target === "remote-host") {
			const remoteCwd = (launchOpts?.cwd ?? this.launch?.remoteCwd ?? "").trim();
			if (!remoteCwd) {
				this.notice(this.launch?.remoteHostError ?? "Remote host directory not loaded yet", "warn");
				this.refresh();
				return;
			}
		}
		if (this.deps.remoteBackend) {
			const confirmedTargetId = launchTarget.target === "local"
				? LOCAL_LAUNCH_TARGET
				: (launchTarget.target === "remote-host" ? HOST_UNIFIED_LAUNCH_TARGET : launchTarget.workspaceId);
			this.lastLaunchTarget = confirmedTargetId;
			try {
				saveLastLaunchTarget(this.deps.root, confirmedTargetId);
			} catch {
				/* best effort: preference persistence must never block dispatch */
			}
		}
		const launchCwd = isRemoteDispatch
			? (launchOpts?.cwd ?? this.launch?.remoteCwd ?? "")
			: (launchOpts?.cwd ?? this.deps.defaultCwd);
		const launchModel = launchOpts?.model !== undefined
			? launchOpts.model
			: (isRemoteDispatch
				? (this.launch?.remoteModel ? canonicalModelRef(this.launch.remoteModel) : null)
				: (this.launch?.model ? canonicalModelRef(this.launch.model) : null));
		const launchThinking = launchOpts?.thinkingLevel !== undefined
			? launchOpts.thinkingLevel
			: (isRemoteDispatch ? (this.launch?.remoteThinking ?? null) : (this.launch?.thinking ?? this.deps.currentThinkingLevel));
		const launchWorktree = launchOpts?.worktree === true;
		// Clear synchronously, BEFORE the async dispatch: closes the double-submit
		// window — a second Enter during the coordinator round-trip (mark_queued
		// lands before the runner spawns, issue #91) must not re-dispatch.
		this.clearRemoteDirTimer(this.launch);
		this.setInput("");
		this.launch = null;
		this.mode = "list";
		this.inputNotice = null;
		this.refresh();
		// dispatch is async (mark_queued routes through the view-state coordinator
		// before the runner spawns, issue #91); notices/attach land when it settles.
		const dispatchPromise = (() => {
			if (launchTarget.target === "remote-host" && this.deps.remoteBackend) {
				return this.deps.remoteBackend.dispatch(text, {
					cwd: launchCwd,
					...(launchWorktree ? { worktree: true } : {}),
					...(launchModel ? { model: launchModel } : {}),
					...(launchThinking ? { thinkingLevel: launchThinking } : {}),
				});
			}
			if (launchTarget.target === "remote" && this.deps.remoteBackend) {
				return this.deps.remoteBackend.dispatch(text, {
					workspaceId: launchTarget.workspaceId,
					...(launchModel ? { model: launchModel } : {}),
					...(launchThinking ? { thinkingLevel: launchThinking } : {}),
				});
			}
			return this.deps.service.dispatch(text, {
				cwd: launchCwd,
				model: launchModel,
				thinkingLevel: launchThinking,
			});
		})();
		void Promise.resolve(dispatchPromise).then((res) => {
			if (!res.ok) {
				this.notice(res.error ?? "Dispatch failed", "error");
				this.refresh();
				return;
			}
			if (!isRemoteDispatch) {
				this.lastLaunchPrefs = { ...this.deps.service.getLaunchPrefs?.(), cwd: launchCwd, model: launchModel, thinkingLevel: launchThinking };
				try {
					recordCwdLaunch(this.deps.root, launchCwd);
				} catch {
					/* best effort: stats must never block dispatch */
				}
				try {
					this.deps.service.saveLaunchPrefs?.(this.lastLaunchPrefs);
				} catch {
					/* best effort */
				}
			}
			const nextRowKey = "rowKey" in res && typeof res.rowKey === "string" ? res.rowKey : undefined;
			this.selectedId = (nextRowKey ?? res.viewId) ?? this.selectedId;
			if (launchOpts?.attach && res.viewId) {
				if (isRemoteDispatch) {
					this.done({ action: "attach", viewId: res.viewId, stopFirst: false, remote: true, ...(nextRowKey ? { rowKey: nextRowKey } : {}) });
					return;
				}
				if (res.hostMode === "pty") {
					this.done({ action: "attach", viewId: res.viewId, stopFirst: false });
					return;
				}
			}
			if (res.hostMode === "json-runner") {
				this.notice(launchOpts?.attach ? `Start & attach needs PTY; launched in background: ${res.fallbackReason ?? "PTY unavailable"}` : `Dispatched with non-live fallback: ${res.fallbackReason ?? "PTY unavailable"}`, "warn");
			} else {
				this.notice(`Dispatched: ${truncate(text, 40)}`, "info");
			}
			this.refresh();
		}).catch(() => {
			// dispatch() is not expected to reject (its failures surface as
			// {ok:false}); this guards fs-class throws from escaping as unhandled
			// rejections (issue #91 hygiene).
			this.notice("Dispatch failed", "error");
			this.refresh();
		});
	}

	private async submitReply(): Promise<void> {
		const text = this.input.trim();
		const row = this.selectedRow();
		if (!text || !row) {
			this.mode = "peek";
			this.setInput("");
			return;
		}
		// reply() is async since issue #70 A13 (ack-gated host delivery); the
		// result (sent vs queued) only shapes the notice.
		const res = await this.serviceFor(row).reply(row.meta.id, text);
		const notice = replyNotice(res);
		this.notice(notice.text, notice.level);
		this.setInput("");
		this.mode = "peek";
		this.inputNotice = null;
		this.refresh();
	}

	private submitRename(): void {
		const name = this.input.trim();
		if (name && this.selectedId) {
			const res = this.deps.service.rename(this.selectedId, name);
			if (!res.ok) this.notice(res.error ?? "Rename failed", "error");
		}
		this.toListMode();
		this.refresh();
	}

	private startRename(): void {
		const row = this.selectedRow();
		if (!row) return;
		this.setInput(row.meta.name);
		this.mode = "rename";
		this.notifyInputState("RENAME mode — Enter saves; Esc cancels", "accent");
	}

	private togglePin(): void {
		const row = this.selectedRow();
		if (!row) return;
		this.deps.service.setPinned(row.meta.id, !row.meta.pinned);
		this.refresh();
	}

	private stopSelected(): void {
		const row = this.selectedRow();
		if (!row) return;
		const remote = row.meta.remote && this.deps.remoteBackend;
		const runId = row.state?.currentRunId;
		if (remote ? !row.alive || !runId : !row.alive && !row.hostAlive) {
			return this.notice("No active run or host to stop", "warn");
		}
		const stopped = remote ? remote.stop(row.meta.id, runId ?? undefined) : this.deps.service.stop(row.meta.id);
		void Promise.resolve(stopped).then((res) => {
			this.notice(res.ok ? "Stopping…" : (res.error ?? "Stop failed"), res.ok ? "info" : "warn");
			this.refresh();
		}).catch(() => this.notice("Stop failed", "error"));
	}

	private confirmDone(): void {
		const row = this.selectedRow();
		if (!row) return;
		if (isAgentBusy(row)) return this.notice("Wait for the active run to finish before marking done", "warn");
		if (row.state?.semanticState === "completed") return this.notice("Already marked done", "info");
		this.pending = {
			prompt: `Mark "${row.meta.name}" as done? (y/N)`,
			onYes: () => {
				// Issue #254 & #370: use rowKey(row) so remote rows anchor properly.
				const key = rowKey(row);
				const anchor = this.capturePositionAnchor(key);
				void this.markCompleted(row).then((res) => {
					// Read the cursor BEFORE refresh(): a j/k during the round-trip moved it
					// already, and refresh() re-anchors selectedId off the demoted row in the
					// active-filter case — so the comparison must see the pre-refresh value.
					// Peek mode acts on peekId, so a peek repeat is "moved" and skips the
					// anchor but must still refresh.
					const moved = this.selectedId !== key;
					if (!res.ok) this.notice(res.error ?? "Mark done failed", "error");
					else this.notice("Marked done", "info");
					this.refresh();
					if (res.ok && !moved) this.applyPositionAnchor(anchor);
				});
			},
		};
		this.mode = "confirm";
	}

	// On-hold toggle (issue #145, remote support issue #370): manual-only state,
	// so the command travels as dashboard-user; the coordinator's source guard
	// rejects any other writer.
	private toggleHold(): void {
		const row = this.selectedRow();
		if (!row) return;
		const holding = row.state?.semanticState === "holding";
		if (!holding && isAgentBusy(row)) return this.notice("Wait for the active run to finish before placing on hold", "warn");
		// Issue #254 & #370: remember the slot before the state command moves the row.
		const key = rowKey(row);
		const anchor = this.capturePositionAnchor(key);
		const run = row.meta.remote
			? (holding
				? (this.deps.remoteBackend?.clearHoldView?.(row.meta.id) ?? { ok: false, error: "Remote host does not support hold" })
				: (this.deps.remoteBackend?.holdView?.(row.meta.id) ?? { ok: false, error: "Remote host does not support hold" }))
			: (holding ? this.deps.service.clearHoldView(row.meta.id) : this.deps.service.holdView(row.meta.id));
		void Promise.resolve(run).then((res) => {
			if (!res.ok) {
				this.notice(res.error ?? (holding ? "Resume failed" : "Hold failed"), "error");
				this.refresh();
				return;
			}
			this.notice(holding ? "Resumed — needs instructions" : "On hold", "info");
			// The command is async IPC; a j/k (or a new peek target) during the
			// round-trip moved the cursor already — never override that newer choice.
			// Read it BEFORE refresh(): refresh() re-anchors selectedId off the demoted
			// row in the active-filter case. Peek mode acts on peekId, so a peek repeat
			// is "moved" and skips the anchor but must still refresh.
			const moved = this.selectedId !== key;
			this.refresh();
			if (!moved) this.applyPositionAnchor(anchor);
		});
	}

	private confirmDoneSelection(): void {
		const rows = this.selectedBatchRows();
		if (rows.length === 0) return this.notice("Select one or more sessions first", "warn");
		const localRows = rows.filter((row) => !row.meta.remote);
		if (localRows.length !== rows.length) this.notice("Remote sessions are excluded from local bulk actions", "warn");
		if (localRows.length === 0) return;
		const doneIds = localRows.filter((row) => !isAgentBusy(row) && row.state?.semanticState !== "completed").map((row) => row.meta.id);
		const skipped = localRows.length - doneIds.length;
		if (doneIds.length === 0) return this.notice("No inactive sessions in the selection can be moved to Done", "warn");
		this.pending = {
			prompt: `Mark ${doneIds.length} selected session${doneIds.length === 1 ? "" : "s"} as done?${skipped ? ` ${skipped} will be skipped.` : ""} (y/N)`,
			returnMode: "select",
			onYes: () => {
				// Issue #254: anchor on the topmost selected row in board order —
				// selectedIds is a Set in insertion order, so doneIds[0] is arbitrary.
				const topmost = doneIds
					.map((id) => this.orderedIds.indexOf(id))
					.filter((index) => index >= 0)
					.reduce((min, index) => (index < min ? index : min), Number.POSITIVE_INFINITY);
				const anchor = Number.isFinite(topmost)
					? this.capturePositionAnchor(this.orderedIds[topmost], doneIds)
					: null;
				// The cursor the batch was confirmed from; a j/k during the round-trip
				// moves it, and the anchor must not override that newer choice.
				const cursorBefore = this.selectedId;
				void Promise.resolve(this.deps.service.markCompletedMany?.(doneIds) ?? { ok: true, completed: 0, skipped: doneIds.length, completedIds: [] }).then((res) => {
					// Read the cursor BEFORE refresh(): refresh() re-anchors selectedId off
					// a demoted row in the active-filter case.
					const moved = this.selectedId !== cursorBefore;
					if (!res.ok) this.notice("Mark done failed", "error");
					else this.notice(`Moved ${res.completed} to Done${res.skipped ? ` · skipped ${res.skipped}` : ""}${localRows.length !== rows.length ? ` · excluded ${rows.length - localRows.length} remote` : ""}`, "info");
					this.refresh();
					// A batch that completed nothing moved nothing — keep the cursor.
					if (res.ok && res.completed > 0 && !moved) this.applyPositionAnchor(anchor);
				});
			},
		};
		this.mode = "confirm";
	}

	// Routes through the View State Coordinator (issue #91): the service's
	// markCompleted submits a fenced state command. No compat fallback for stale
	// pre-coordinator service objects — the window is transient and self-heals
	// on the next dashboard reload.
	private markCompleted(row: Row): Promise<{ ok: boolean; error?: string }> {
		if (row.meta.remote) {
			return Promise.resolve(
				this.deps.remoteBackend?.markCompleted?.(row.meta.id)
					?? { ok: false, error: "Remote host does not support marking done" },
			);
		}
		return this.deps.service.markCompleted(row.meta.id);
	}

	private handleDeleteKey(): void {
		const row = this.selectedRow();
		if (!row) return;
		const now = Date.now();
		if (this.deleteArm !== null && this.deleteArm.id === row.meta.id && now - this.deleteArm.at <= DELETE_DOUBLE_PRESS_MS) {
			this.deleteArm = null;
			// archive is async (routes through the view-state coordinator, issue #91);
			// the notice + refresh land when the command settles.
			void Promise.resolve(this.serviceFor(row).archive(row.meta.id)).then((res) => {
				if (!res.ok) this.notice(res.error ?? "Delete failed", "error");
				else this.notice(`Deleted "${row.meta.name}"`, "info");
				this.refresh();
			});
			return;
		}
		this.deleteArm = { id: row.meta.id, at: now };
		this.notifyInputState(`Press ctrl+x again quickly to delete "${row.meta.name}"${isAgentBusy(row) ? " (stops the active run)" : ""}`, "warning");
	}

	private confirmDelete(): void {
		const row = this.selectedRow();
		if (!row) return;
		// Confirmation-style delete (issue #150): `x` then `y`, mirroring the
		// `d`-then-`y` flow. The legacy ctrl+x double-press stays as the
		// no-confirm shortcut.
		this.pending = {
			prompt: `Delete "${row.meta.name}"?${isAgentBusy(row) ? " Stops the active run." : ""} Session file is preserved. (y/N)`,
			onYes: () => {
				// archive is async (routes through the view-state coordinator, issue #91);
				// the notice + refresh land when the command settles.
				void Promise.resolve(this.serviceFor(row).archive(row.meta.id)).then((res) => {
					if (!res.ok) this.notice(res.error ?? "Delete failed", "error");
					else this.notice(`Deleted "${row.meta.name}"`, "info");
					this.refresh();
				});
			},
		};
		this.mode = "confirm";
	}

	private confirmDeleteState(): void {
		const row = this.selectedRow();
		if (!row) return;
		const state = rowState(row);
		const matching = this.deps.service.rows().filter((r) => rowState(r) === state);
		const deletable = matching.filter((r) => !isAgentBusy(r)).length;
		const skipped = matching.length - deletable;
		if (deletable === 0) return this.notice(`No inactive ${GROUP_LABELS[state].toLowerCase()} sessions to delete`, "warn");
		this.pending = {
			prompt: `Delete ${deletable} ${GROUP_LABELS[state].toLowerCase()} session${deletable === 1 ? "" : "s"}?${skipped ? ` ${skipped} live skipped.` : ""} (y/N)`,
			onYes: () => {
				const res = this.deps.service.archiveByState(state);
				if (!res.ok) this.notice(res.error ?? "Delete failed", "error");
				else this.notice(`Deleted ${res.archived}${res.skipped ? ` · skipped ${res.skipped} live` : ""}`, "info");
				this.refresh();
			},
		};
		this.mode = "confirm";
	}

	private confirmDeleteSelection(): void {
		const rows = this.selectedBatchRows();
		if (rows.length === 0) return this.notice("Select one or more Done sessions first", "warn");
		if (rows.some((row) => rowState(row) !== "completed")) return this.notice("Only Done sessions can be batch deleted", "warn");
		const localRows = rows.filter((row) => !row.meta.remote);
		if (localRows.length !== rows.length) this.notice("Remote sessions are excluded from local bulk actions", "warn");
		if (localRows.length === 0) return;
		this.pending = {
			prompt: `Delete ${localRows.length} done session${localRows.length === 1 ? "" : "s"}?${localRows.length !== rows.length ? ` ${rows.length - localRows.length} remote will be excluded.` : ""} Session files are preserved. (y/N)`,
			returnMode: "select",
			onYes: () => {
				// archiveMany is async (coordinator-routed, issue #91).
				void Promise.resolve(this.deps.service.archiveMany?.(localRows.map((row) => row.meta.id)) ?? { ok: true, archived: 0, skipped: localRows.length }).then((res) => {
					if (!res.ok) this.notice("Delete failed", "error");
					else this.notice(`Deleted ${res.archived}${res.skipped ? ` · skipped ${res.skipped}` : ""}`, "info");
					this.exitSelectionMode(true);
					this.refresh();
				});
			},
		};
		this.mode = "confirm";
	}

	private openPeek(): void {
		if (!this.selectedId) return;
		this.peekId = this.selectedId;
		this.mode = "peek";
	}

	private startReply(): void {
		const row = this.selectedRow();
		if (row?.meta.remote && row.meta.archived) return this.notice("Archived session is read-only", "info");
		this.peekId = this.peekId ?? this.selectedId;
		this.setInput("");
		this.mode = "reply";
		this.notifyInputState("REPLY INSERT mode — arrows edit; Esc returns to peek", "success");
	}

	private openSessionView(): void {
		const row = this.selectedRow();
		if (!row) return;
		this.selectedId = rowKey(row);
		this.sessionScrollTop = 0;
		this.mode = "session";
		this.remoteTranscript = null;
		if (!row.meta.remote) {
			void this.deps.service.markVisited?.(row.meta.id)?.catch(() => {});
			return;
		}
		const backend = this.deps.remoteBackend;
		if (!backend?.transcript) return;
		const current: NonNullable<DashboardComponent["remoteTranscript"]> = { key: rowKey(row), view: null };
		this.remoteTranscript = current;
		void backend.transcript(row.meta.id).then((view) => { current.view = view; }, () => {
			current.view = { header: null, items: [], error: "Remote transcript unavailable." };
		}).finally(() => {
			if (!this.disposed && this.mode === "session" && this.remoteTranscript === current) this.tui.requestRender();
		});
	}

	private openEvidenceView(): void {
		if (!this.selectedId) return;
		this.evidenceScrollTop = 0;
		this.mode = "evidence";
	}

	private confirmClearDiagnostics(): void {
		const row = this.selectedRow();
		if (!row) return;
		this.pending = {
			prompt: `Clear diagnostics for "${row.meta.name}"? Evidence is preserved. (y/N)`,
			returnMode: "evidence",
			onYes: () => {
				const res = this.deps.service.clearDiagnostics?.(row.meta.id) as { ok?: boolean; error?: string } | undefined;
				if (!res?.ok) this.notice(res?.error ?? "Clear diagnostics failed", "error");
				else this.notice("Diagnostics cleared", "info");
				this.refresh();
			},
		};
		this.mode = "confirm";
	}

	private peekStep(delta: number): void {
		if (!this.peekId) return;
		const idx = this.orderedIds.indexOf(this.peekId);
		if (idx < 0) return;
		const len = this.orderedIds.length;
		// Wrap around both ends, same as moveSelection().
		const next = ((idx + delta) % len + len) % len;
		this.peekId = this.orderedIds[next];
		this.selectedId = this.peekId;
	}

	private attachSelected(): void {
		const row = this.selectedRow();
		if (!row) return;
		this.requestAttach(row);
	}

	private attachPeek(): void {
		const row = this.selectedRow();
		if (row) this.requestAttach(row);
	}

	private requestAttach(row: Row): void {
		if (row.meta.remote && row.meta.archived) return this.openSessionView();
		const remote = row.meta.remote ? { remote: true, rowKey: rowKey(row) } : {};
		// hostActive rows (starting/alive/stopping) attach directly — the async
		// resolver owns the starting/stopping wait, so no interrupt confirm even
		// when the row is busy (issue #70 A14). Foreground-running rows open the
		// live read-only transcript until the foreground turn finishes (issue #362).
		const plan = planDashboardAttach({
			hostActive: row.hostActive,
			agentBusy: isAgentBusy(row),
			foregroundBusy: isForegroundBusy(row),
		});
		if (plan.plan === "open-readonly-transcript") {
			this.notice(FOREGROUND_RUNNING_DASHBOARD_NOTICE, "info");
			this.openSessionView();
			return;
		}
		if (plan.plan === "confirm-stop-first") {
			this.pending = {
				prompt: `"${row.meta.name}" is running. Interrupt and attach? (y/N)`,
				onYes: () => this.done({ action: "attach", viewId: row.meta.id, stopFirst: true, ...remote }),
			};
			this.mode = "confirm";
			return;
		}
		this.done({ action: "attach", viewId: row.meta.id, stopFirst: false, ...remote });
	}

	// ---- rendering ----------------------------------------------------------

	invalidate(): void {
		/* stateless render; nothing cached */
	}

	dispose(): void {
		/* poll interval is owned by the factory */
		this.disposed = true;
		this.clearRemoteDirTimer(this.launch);
		this.cancelPrewarm();
	}

	render(width: number): string[] {
		const lines = this.renderLines(width);
		// Self-heal frames (issue #88): pi-tui disables clearOnShrink while an
		// overlay is active ("overlays need the padding"), so a content shrink
		// under the dashboard overlay would leave stale rows forever. Force a
		// full clear on the first frame and on any content-line shrink.
		// The force MUST be deferred past the active doRender pass: calling
		// requestRender(true) synchronously here resets pi-tui's diff state
		// mid-frame (previousLines=[], previousWidth=-1), making the CURRENT frame
		// take the first-render no-clear branch, after which the deferred re-render
		// diffs identical content — nothing is ever cleared (issue #88 CR r1).
		// Deferred to nextTick, the reset lands between frames: the next doRender
		// sees previousWidth=-1 ≠ width → widthChanged → fullRender(true), a real
		// clear wrapped in DECSET 2026 synchronized output by pi-tui itself.
		if (this.needsFullClear || (this.lastContentLineCount != null && this.frameContentLineCount < this.lastContentLineCount)) {
			this.needsFullClear = false;
			process.nextTick(() => this.tui.requestRender(true));
		}
		this.lastContentLineCount = this.frameContentLineCount;
		return lines;
	}

	private renderLines(width: number): string[] {
		const allRows = this.deps.service.rows();
		const needs = allRows.filter((r) => r.state?.semanticState === "needs_input").length;
		const working = allRows.filter((r) => r.state?.semanticState === "working").length;
		const completed = allRows.filter((r) => r.state?.semanticState === "completed").length;
		const unread = allRows.filter((r) => {
			const lastVisitedAt = r.state?.lastVisitedAt ?? null;
			const lastAgentActivityAt = r.state?.lastAgentActivityAt ?? null;
			return lastAgentActivityAt !== null && (lastVisitedAt === null || lastAgentActivityAt > lastVisitedAt);
		}).length;
		const lines: string[] = [];
		const ptyHealth = this.ptyHealth();

		lines.push(...this.renderOverview(width, { needs, working, completed, unread }, ptyHealth));
		if (!ptyHealth.ok && ptyHealth.issue) lines.push(...renderPtyWarningBanner(this.theme, ptyHealth.issue, width));
		if (this.flash) lines.push(...renderFlashBanner(this.flash, width, { bottomGap: true }));

		if (this.mode === "help") return this.fitToHeight(this.renderHelp(width), width);
		if (this.mode === "ptyHelp") return this.fitToHeight(this.renderPtyHelp(width, ptyHealth), width);
		if (this.mode === "peek" || this.mode === "reply") return this.fitToHeight(lines.concat(this.renderPeek(width)), width);
		if (this.mode === "session") return this.fitToHeight(lines.concat(this.renderSession(width)), width);
		if (this.mode === "evidence") return this.fitToHeight(lines.concat(this.renderEvidence(width)), width);
		if (this.mode === "launch") return this.fitToHeight(lines.concat(this.renderLaunch(width)), width);

		// Body: grouped rows with a scroll viewport.
		const footer = this.renderFooter(width);
		const capacity = Math.max(1, (this.tui.terminal?.rows ?? 24) - lines.length - footer.length);
		const body = this.renderRows(width);
		const windowed = this.windowBody(body, capacity);
		lines.push(...windowed.lines);
		// Shrink-detection count: recorded BEFORE the spacer fill — the spacer
		// pads the frame back out to the terminal height, so the padded (or
		// pre-fitToHeight-padding) total never shrinks and would mask row
		// removals, the exact ghosting trigger (issue #88). Non-list modes
		// return earlier and intentionally don't record.
		this.frameContentLineCount = lines.length;
		// Keep the compose box visually docked to the bottom instead of glued to the
		// final session row. This matches the Claude-style layout: list at top,
		// large calm workspace, input/footer at bottom.
		const spacer = Math.max(0, capacity - windowed.lines.length);
		for (let i = 0; i < spacer; i++) lines.push("");

		lines.push(...footer);
		return this.fitToHeight(lines, width);
	}

	private fitToHeight(lines: string[], width: number): string[] {
		const height = this.tui.terminal?.rows ?? 24;
		const out = lines.slice(0, height).map((l) => clip(l, width));
		while (out.length < height) out.push("");
		return out;
	}

	private ptyHealth(): PtyHealth {
		return this.deps.service.ptyHealth?.() ?? {
			ok: false,
			reason: "unknown",
			issue: null,
			staleHosts: 0,
			liveHosts: 0,
		};
	}

	private renderOverview(
		width: number,
		counts: { needs: number; working: number; completed: number; unread: number },
		ptyHealth: PtyHealth,
	): string[] {
		return renderAgentboardHeader(width, this.theme, counts, ptyHealth, this.filterQuery);
	}

	private renderFooter(width: number): string[] {
		const t = this.theme;
		const modeColor = this.modeColor();
		const lines = [t.fg(modeColor, "─".repeat(width))];
		if (this.mode === "list" || this.mode === "dispatch" || this.mode === "select") {
			lines.push(...this.taskInputLines(width));
			lines.push("");
			lines.push(clip(this.listHints(), width));
		} else if (this.mode === "filter") {
			lines.push(...this.renderEditorInputLines(width, {
				prompt: `${this.modeBadge("FILTER", "warning")} ${t.fg("warning", "› ")}`,
				continuation: t.fg("warning", "│ "),
				editing: true,
				placeholder: "",
			}));
			lines.push("");
			lines.push(clip(this.hintLine("FILTER", "warning", ["enter apply", "esc clear"]), width));
		} else if (this.mode === "rename") {
			lines.push(...this.renderEditorInputLines(width, {
				prompt: `${this.modeBadge("RENAME", "accent")} ${t.fg("accent", "› ")}`,
				continuation: t.fg("accent", "│ "),
				editing: true,
				placeholder: "",
			}));
			lines.push("");
			lines.push(clip(this.hintLine("RENAME", "accent", ["enter save", "esc cancel"]), width));
		} else if (this.mode === "confirm" && this.pending) {
			lines.push(...renderFlashBanner({ text: this.pending.prompt, level: "warn" }, width));
		} else {
			lines.push(clip(this.listHints(), width));
		}
		const notice = this.currentInputNotice();
		if (notice) lines.push(clip(t.fg(notice.color, `ⓘ ${notice.text}`), width));
		const unresolved = this.deps.remoteBackend?.unresolvedOperations?.() ?? [];
		if (unresolved.length) lines.push(clip(t.fg("warning", `Remote operations unresolved: ${unresolved.map((item) => item.notice ?? "outcome_unknown").join(", ")}`), width));
		const remoteError = this.deps.remoteBackend?.lastError?.();
		if (remoteError) {
			lines.push(clip(t.fg("warning", `Remote sync unavailable: ${remoteError.message}`), width));
		}
		lines.push(t.fg(modeColor, "─".repeat(width)));
		return lines;
	}

	private listHints(): string {
		const selected = this.selectedRow();
		const live = selected ? selected.hostAlive && isAgentBusy(selected) : false;
		const unread = this.unreadCount();
		if (this.mode === "dispatch") {
			return this.hintLine("INSERT", "success", ["esc normal", "enter launch", "shift+enter newline", "←/→ edit", "ctrl/alt+←/→ word"]);
		}
		if (this.mode === "select") {
			return this.hintLine("SELECT", "accent", [
				`${this.selectionCount()} selected`,
				...(unread > 0 ? [`•${unread} unread`] : []),
				"↑↓/j/k move",
				"space toggle",
				"a all visible",
				"u clear",
				"d done",
				"ctrl+x delete",
				"m/esc cancel",
				"? help",
				"! pty",
			]);
		}
		if (this.selectedSection && !this.input.trim()) {
			return this.hintLine("SECTION", "accent", ["tab/enter fold", "← collapse", "→ expand", "↑↓ navigate", "i insert", "/ filter", "? help", "esc exit"]);
		}
		const primary = this.input.trim() ? "enter launch" : live ? "enter attach live" : "enter resume";
		const hints = ["i insert", primary, "tab fold", "→/l attach", "m multi-select", ...(unread > 0 ? [`•${unread} unread`] : []), "d done", "h hold", "space peek", "v transcript", "e evidence", "ctrl+n new session", "ctrl+r rename", "x delete (y/N)", "ctrl+x x2 quick", "X delete state", "/ filter", "! pty", "? help"];
		if (this.input.trim()) hints.splice(1, 0, "esc clear");
		return this.hintLine("NORMAL", "muted", hints);
	}

	private hintLine(label: string, color: InputNoticeColor, hints: string[]): string {
		return `${this.modeBadge(label, color)} ${this.theme.fg("dim", hints.join(" · "))}`;
	}

	private modeBadge(label: string, color: InputNoticeColor): string {
		return this.theme.fg(color, this.theme.bold(`[${label}]`));
	}

	private modeColor(): InputNoticeColor {
		switch (this.mode) {
			case "dispatch":
			case "reply":
				return "success";
			case "filter":
			case "confirm":
				return "warning";
			case "rename":
			case "select":
				return "accent";
			default:
				return "dim";
		}
	}

	private taskInputLines(width: number): string[] {
		const editing = this.mode === "dispatch";
		return this.renderEditorInputLines(width, {
			prompt: editing ? this.theme.fg("success", "┃ ") : this.theme.fg("muted", "› "),
			continuation: editing ? this.theme.fg("success", "┃ ") : this.theme.fg("dim", "│ "),
			editing,
			placeholder: editing ? "" : "press i to write a prompt for a new session",
		});
	}

	private renderEditorInputLines(
		width: number,
		opts: { prompt: string; continuation: string; editing: boolean; placeholder?: string; maxVisible?: number },
	): string[] {
		void opts.continuation;
		void opts.maxVisible;
		const text = this.input;
		if (!text && !opts.editing) {
			const contentWidth = Math.max(1, width - visibleWidth(opts.prompt));
			return [clip(`${opts.prompt}${clip(this.theme.fg("muted", opts.placeholder ?? ""), contentWidth)}`, width)];
		}
		const rendered = this.editor.render(width);
		return opts.editing ? rendered : rendered.map((line) => stripInactiveEditorCursor(line));
	}

	private renderRows(width: number): string[] {
		const t = this.theme;
		if (this.rows.length === 0) {
			return [t.fg("muted", this.filterQuery ? "  No sessions match the filter." : "  No background sessions yet. Type below and press Enter.")];
		}
		const now = Date.now();
		const groups = groupRowsByFolder(this.rows, now);
		const out: string[] = [];
		this.selectedBodyLine = 0;
		for (const g of groups) {
			if (out.length > 0) out.push("");
			if (this.selectedSection === g.state) this.selectedBodyLine = out.length;
			out.push(this.renderStageHeader(g.state, g.label, g.rowCount, width));
			if (this.isSectionFolded(g.state)) continue;
			const showFolderHeaders = g.showFolders;
			for (const folder of g.folders) {
				if (showFolderHeaders) out.push(this.renderFolderHeader(g.state, folder, width));
				for (const rv of folder.rows) {
					if (rv.rowKey === this.selectedId) this.selectedBodyLine = out.length;
					out.push(this.renderRow(rv, width, { showFolder: !showFolderHeaders, indent: showFolderHeaders ? 4 : 2 }));
				}
			}
		}
		return out;
	}

	private renderStageHeader(state: keyof typeof GROUP_LABELS, label: string, count: number, width: number): string {
		const t = this.theme;
		const disclosure = this.isSectionFolded(state) ? "▸" : "▾";
		const marker = this.selectedSection === state ? "›" : " ";
		const text = `${marker}${disclosure} ${label.toUpperCase()}`;
		const title = stageFg(state, t.bold(text));
		const countText = t.fg("dim", ` (${count})`);
		const ruleWidth = Math.max(0, width - visibleWidth(`${text} (${count})`) - 1);
		return clip(`${title}${countText} ${t.fg("borderMuted", "─".repeat(ruleWidth))}`, width);
	}

	private renderFolderHeader(state: keyof typeof GROUP_LABELS, folder: ReturnType<typeof groupRowsByFolder>[number]["folders"][number], width: number): string {
		const t = this.theme;
		const count = folder.rows.length;
		const selectedInside = folder.rows.some((row) => row.rowKey === this.selectedId);
		const rail = selectedInside ? stageFg(state, "▌") : t.fg("dim", " ");
		const name = t.fg(selectedInside ? "text" : "muted", `▾ ${folder.name}`);
		const countText = t.fg("dim", ` ${count}`);
		const budget = Math.max(0, width - visibleWidth(`${rail}   ▾ ${folder.name} ${count}`) - 2);
		if (folder.isRemote) {
			const hostTag = `[${folder.remoteHostLabel ?? "remote"}]`;
			const tag = budget >= 4 ? ` ${t.fg(selectedInside ? "accent" : "dim", truncate(hostTag, budget))}` : "";
			const pathBudget = budget - visibleWidth(tag);
			const rawRemotePath = folder.remotePath ?? (isAbsoluteLike(folder.path) ? folder.path : "");
			const remotePathText = rawRemotePath && pathBudget > 14
				? ` ${t.fg("dim", truncate(formatDisplayPath(rawRemotePath, folder.remoteHomeDir), pathBudget - 1))}`
				: "";
			return clip(` ${rail} ${name}${countText}${tag}${remotePathText}`, width);
		}
		const path = budget > 14 ? ` ${t.fg("dim", truncate(displayPath(folder.path), budget))}` : "";
		return clip(` ${rail} ${name}${countText}${path}`, width);
	}

	private renderRow(rv: ReturnType<typeof import("../core/rows.mjs")["rowView"]>, width: number, opts: { showFolder?: boolean; indent?: number } = {}): string {
		const t = this.theme;
		const selected = rv.rowKey === this.selectedId;
		const indent = opts.indent ?? 0;
		const contentWidth = Math.max(20, width - indent);
		const glyph = stateGlyph(rv.state, rv.alive, rv.hostAlive, rv.unread);
		const marker = stageFg(rv.state, selected ? `›${glyph}` : ` ${glyph}`);
		const statusBadges = `${rv.reviewReady ? "✓ " : ""}${rv.diagnosticStalled ? "⏳ " : ""}${rv.connectivityStale ? "◌ stale " : ""}${rv.staleHost ? "⌁ " : ""}${rv.evidenceErrorCount || rv.diagnosticErrorCount ? "! " : ""}${rv.followUpCount ? `q${rv.followUpCount} ` : ""}${rv.steeringState && rv.steeringState !== "none" ? "π " : ""}`;
		const refsBadge = rv.refsBadge ? (rv.refsLowConfidence ? t.fg("dim", rv.refsBadge) : rv.refsBadge) : "";
		const badge = `${this.mode === "select" ? `${this.isSelectedForBatch(rv.rowKey) ? "◉" : "○"} ` : ""}${rv.pinned ? "★ " : ""}${rv.isRemote ? "⇄ " : ""}${rv.worktree ? "⌥ " : ""}${rv.remoteOrigin ? "↗ " : ""}${statusBadges}${refsBadge ? `${refsBadge} ` : ""}`;
		const ageRaw = ` ${rv.age}`;
		const nameW = clamp(Math.floor(contentWidth * 0.34), 18, 30);
		const folderW = opts.showFolder !== false ? (contentWidth >= 72 ? clamp(Math.floor(contentWidth * 0.16), 10, 22) : contentWidth >= 56 ? 10 : 0) : 0;
		const availableName = Math.max(8, nameW - visibleWidth(badge));
		const nameText = padTo(`${badge}${truncate(rv.name, availableName)}`, nameW);
		const folderText = folderW > 0 ? padTo(truncate(rv.place, folderW), folderW) : "";
		const folder = folderW > 0 ? ` ${t.fg("dim", folderText)}` : "";
		const summaryW = Math.max(8, contentWidth - nameW - visibleWidth(folder) - visibleWidth(ageRaw) - 4);
		const summary = truncate(rv.summary, summaryW);
		let line = `${marker} ${t.fg(selected ? "text" : "muted", selected ? t.bold(nameText) : nameText)}${folder} ${t.fg(selected ? "text" : "muted", summary)}`;
		line = padTo(line, contentWidth - visibleWidth(ageRaw));
		line += t.fg("dim", ageRaw);
		// Issue #231: paint `indent + body` so the background opens at column 0 and
		// covers the trailing pad and the age column. `bg` closes inside the string,
		// so a clipped row cannot leak into the next line.
		const body = clip(line, contentWidth);
		const painted = applyRowHighlight(t, selected, `${" ".repeat(indent)}${body}`);
		return clip(painted, width);
	}

	private renderPeek(width: number): string[] {
		const t = this.theme;
		const row = this.selectedRow();
		if (!row) return [t.fg("muted", "  (no session)")];
		const st = rowState(row);
		const out: string[] = [];
		out.push(`${stageFg(st, stateGlyph(st, row.alive, row.hostAlive))} ${t.fg("accent", t.bold(row.meta.name))} ${t.fg("muted", `[${st}${row.alive ? " · alive" : ""}${row.hostAlive ? " · hosted" : ""}]`)}`);
		const remoteHost = formatRemoteHostLabel(row.meta.remote);
		const remoteCwd = row.meta.remote?.cwd;
		const peekPlace = remoteHost && remoteCwd && remoteCwd !== row.meta.repoCwd
			? `${row.meta.repoCwd} · ${remoteCwd}`
			: row.meta.repoCwd;
		out.push(t.fg("dim", `  ${remoteHost ? `[${remoteHost}] ` : ""}${peekPlace}${row.meta.worktreeMode === "worktree" ? "  (worktree)" : ""}`));
		out.push("");
		out.push(t.fg("muted", "Summary"));
		out.push(clip(`  ${normalizeGenericStatusText(st, row.state?.summary)}`, width));
		if (row.state?.autoState) {
			const auto = row.state.autoState;
			out.push("");
			out.push(t.fg("muted", "Auto-state"));
			out.push(clip(`  ${auto.kind} · ${auto.confidence} · ${auto.source}${auto.reason ? ` — ${auto.reason}` : ""}`, width));
		}
		if (row.codeRefs && row.codeRefs.allRefs.length > 0) {
			const codeRefs = row.codeRefs;
			out.push("");
			out.push(t.fg("muted", "Refs"));
			if (codeRefs.provider) out.push(clip(`  ${codeRefs.provider}`, width));
			for (const ref of codeRefs.allRefs) {
				const prefix = ref.kind === "pr" ? (codeRefs.prPrefix ?? "▸#") : (codeRefs.issuePrefix ?? "#");
				const line = `  ${ref.kind} ${prefix}${ref.number} · ${ref.confidence} · ${ref.source}${ref.url ? ` · ${ref.url}` : ""}`;
				out.push(clip(line, width));
			}
		}
		if (row.state?.question) {
			out.push("");
			out.push(t.fg("warning", "Question / blocker"));
			out.push(...wrap(`  ${row.state.question}`, width));
		}
		out.push("");
		out.push(t.fg("muted", "Latest output"));
		out.push(...wrap(`  ${row.state?.latestAssistantPreview || "—"}`, width, 8));
		if (row.state?.error) {
			out.push("");
			out.push(t.fg("error", "Error"));
			out.push(...wrap(`  ${row.state.error}`, width, 4));
		}
		out.push(t.fg(this.mode === "reply" ? "success" : "dim", "─".repeat(width)));
		if (this.mode === "reply") {
			out.push(
				...this.renderEditorInputLines(width, {
					prompt: `${this.modeBadge("REPLY", "success")} ${t.fg("success", "› ")}`,
					continuation: t.fg("success", "reply┃ "),
					editing: true,
					placeholder: "",
				}),
			);
			out.push(clip(this.hintLine("REPLY INSERT", "success", ["enter send", "shift+enter newline", "esc back"]), width));
			const notice = this.currentInputNotice();
			if (notice) out.push(clip(t.fg(notice.color, `ⓘ ${notice.text}`), width));
		} else {
			out.push(clip(t.fg("dim", "↑↓/j/k prev/next · →/l attach · d done · v transcript · e evidence · r reply · esc back"), width));
		}
		return out;
	}

	private renderEvidence(width: number): string[] {
		const t = this.theme;
		const row = this.selectedRow();
		if (!row) return [t.fg("muted", "  (no session)")];
		const evidenceRes = this.deps.service.evidence?.(row.meta.id);
		const diagnosticsRes = this.deps.service.diagnostics?.(row.meta.id, { limit: 50 });
		const panel = buildEvidencePanel({
			row,
			evidence: evidenceRes?.ok ? evidenceRes.evidence : null,
			diagnostics: diagnosticsRes?.ok ? (diagnosticsRes.events ?? []) : [],
			paths: evidenceRes?.ok ? evidenceRes.paths : {},
			width,
		});
		const out: string[] = [];
		const capacity = Math.max(3, (this.tui.terminal?.rows ?? 24) - 5);
		out.push(...panel.slice(this.evidenceScrollTop, this.evidenceScrollTop + capacity).map((line: string) => clip(line, width)));
		out.push(t.fg("dim", "─".repeat(width)));
		out.push(clip(t.fg("dim", "←/< back · ↑↓/j/k scroll · pgup/pgdn page · enter attach · r reply · v transcript · x clear diagnostics"), width));
		return out;
	}

	private renderSession(width: number): string[] {
		const t = this.theme;
		const row = this.selectedRow();
		if (!row) return [t.fg("muted", "  (no session)")];
		const st = rowState(row);
		const out: string[] = [];
		const archived = row.meta.remote && row.meta.archived;
		const remoteTranscript = this.remoteTranscript?.key === rowKey(row) ? this.remoteTranscript : null;
		const session = row.meta.remote ? remoteTranscript?.view : loadSessionView(row.meta.sessionFile);
		out.push(`${stageFg(st, stateGlyph(st, row.alive, row.hostAlive))} ${t.fg("accent", t.bold(row.meta.name))} ${t.fg("muted", `[${archived ? "archived session" : "session view"}${row.alive ? " · live" : ""}${row.hostAlive ? " · hosted" : ""}]`)}`);
		const remoteHost = formatRemoteHostLabel(row.meta.remote);
		const remoteCwd = row.meta.remote?.cwd;
		const peekPlace = remoteHost && remoteCwd && remoteCwd !== row.meta.repoCwd
			? `${row.meta.repoCwd} · ${remoteCwd}`
			: row.meta.repoCwd;
		out.push(t.fg("dim", `  ${remoteHost ? `[${remoteHost}] ` : ""}${peekPlace}${row.meta.worktreeMode === "worktree" ? "  (worktree)" : ""}`));
		if (session?.header?.cwd && session.header.cwd !== row.meta.repoCwd) {
			out.push(t.fg("dim", `  session cwd: ${session.header.cwd}`));
		}
		out.push("");

		const body: string[] = [];
		if (!session) {
			body.push(t.fg("muted", remoteTranscript ? "  Loading remote transcript…" : "  Remote transcript unavailable."));
		} else if (session.error) {
			body.push(t.fg("error", `  ${session.error}`));
		} else if (session.items.length === 0) {
			body.push(t.fg("muted", "  Session transcript empty yet."));
		} else {
			for (const item of session.items) {
				body.push(this.renderSessionItemLabel(item, width));
				body.push(...wrap(`  ${item.text}`, width, 10_000));
				body.push("");
			}
			if (body[body.length - 1] === "") body.pop();
		}
		if (remoteTranscript?.view?.truncated) out.push(t.fg("dim", "  Showing a bounded transcript tail."));

		const capacity = Math.max(3, (this.tui.terminal?.rows ?? 24) - out.length - 3);
		out.push(...this.windowSession(body, capacity));
		out.push(t.fg("dim", "─".repeat(width)));
		out.push(clip(t.fg("dim", `←/< back · ↑↓/j/k scroll · pgup/pgdn page${archived ? "" : " · enter attach · d done · r reply · space peek"}`), width));
		return out;
	}

	private renderSessionItemLabel(item: ReturnType<typeof loadSessionView>["items"][number], width: number): string {
		const t = this.theme;
		const label = `  ${item.label}`;
		switch (item.role) {
			case "user":
				return clip(t.fg("accent", label), width);
			case "assistant":
				return clip(t.fg("success", label), width);
			case "custom":
				return clip(t.fg("warning", label), width);
			default:
				return clip(t.fg("muted", label), width);
		}
	}

	private renderLaunch(width: number): string[] {
		const t = this.theme;
		const launch = this.launch;
		if (!launch) return [t.fg("muted", "  Launch dialog unavailable.")];
		const boxWidth = clamp(Math.min(width - 4, 88), 48, Math.max(48, width - 2));
		const inner = Math.max(20, boxWidth - 4);
		const target = this.currentLaunchTarget(launch);
		const fields = this.activeLaunchFields(launch);
		const activeField = launch.picker === null ? (fields[launch.fieldIndex] ?? "start") : null;
		const isRemoteHost = target.target === "remote-host";
		const isRemoteWorkspace = target.target === "remote";
		const usesRemoteModels = isRemoteHost || (isRemoteWorkspace && launch.remoteHostSupported && launch.remoteChoices.length > 0);
		const selectedWs = launch.workspaces[launch.workspaceIndex];

		const lines: string[] = [];
		lines.push(t.fg("accent", t.bold("Start session")));
		lines.push("");
		for (const line of wrap(`Prompt: ${this.input.trim()}`, inner, 3)) lines.push(line);
		lines.push("");

		if (this.deps.remoteBackend) {
			const workspaceLabel = selectedWs && (selectedWs.workspaceId !== LOCAL_LAUNCH_TARGET || launch.explicitLocal)
				? (selectedWs.displayName ?? selectedWs.workspaceId)
				: (launch.remoteLoading ? "loading remote…" : "select workspace");
			lines.push(this.renderLaunchField(inner, 1, `workspace ${workspaceLabel}`, activeField === "workspace"));
		}

		if (target.target === "local") {
			lines.push(this.renderLaunchField(inner, 1, `cwd       ${displayPath(launch.cwd)}`, activeField === "cwd"));
			lines.push(this.renderLaunchField(inner, 2, `model     ${launch.model ? formatLaunchModel(launch.model) : "default"}`, activeField === "model"));
			lines.push(this.renderLaunchField(inner, 3, `thinking  ${launch.thinking}`, activeField === "thinking"));
		} else if (isRemoteHost) {
			const remoteCwdLabel = launch.remoteCwd
				? formatDisplayPath(launch.remoteCwd, launch.remoteHomeDir)
				: (launch.remoteLoading ? "(loading remote host…)" : (launch.remoteHostError ?? "(unavailable)"));
			const remoteModelLabel = launch.remoteModel
				? formatLaunchModel(launch.remoteModel)
				: (launch.remoteLoading ? "(loading…)" : "default");
			const remoteThinkingLabel = launch.remoteLoading && !launch.remoteHostSupported ? "(loading…)" : launch.remoteThinking;
			lines.push(this.renderLaunchField(inner, 2, `cwd       ${remoteCwdLabel}`, activeField === "cwd"));
			lines.push(this.renderLaunchField(inner, 3, `worktree  ${launch.remoteWorktree ? "on (isolated git worktree)" : "off (direct cwd)"}`, activeField === "worktree"));
			lines.push(this.renderLaunchField(inner, 4, `model     ${remoteModelLabel}`, activeField === "model"));
			lines.push(this.renderLaunchField(inner, 5, `thinking  ${remoteThinkingLabel}`, activeField === "thinking"));
		} else {
			const wsDisplay = selectedWs?.displayName ?? (isRemoteWorkspace ? target.workspaceId : "workspace");
			const readonlyCwd = isRemoteWorkspace
				? `(remote worktree: ${wsDisplay})`
				: (launch.remoteLoading ? "(loading remote target…)" : "(select workspace)");
			lines.push(this.renderReadOnlyLaunchField(inner, `cwd       ${readonlyCwd}`));
			if (usesRemoteModels) {
				const remoteModelLabel = launch.remoteModel ? formatLaunchModel(launch.remoteModel) : "default";
				lines.push(this.renderLaunchField(inner, 2, `model     ${remoteModelLabel}`, activeField === "model"));
				lines.push(this.renderLaunchField(inner, 3, `thinking  ${launch.remoteThinking}`, activeField === "thinking"));
			} else {
				lines.push(this.renderReadOnlyLaunchField(inner, "model     (remote host default)"));
				lines.push(this.renderReadOnlyLaunchField(inner, "thinking  (remote host default)"));
			}
		}

		lines.push(this.renderLaunchField(inner, 4, `action    ${launch.action === "attach" ? "start & attach" : "start in background"}`, activeField === "action"));
		lines.push("");

		if (launch.picker === "workspace") {
			lines.push(t.fg("warning", "workspace›"));
			lines.push(...this.renderLaunchSuggestions(inner, launch.workspaces, launch.workspaceIndex, (item) => item.displayName ?? item.workspaceId));
		} else if (launch.picker === "cwd") {
			lines.push(t.fg("warning", `cwd› ${singleLineInput(launch.cwdQuery)}${cursor()}`));
			const formatPath = (value: string) => isRemoteHost ? formatDisplayPath(value, launch.remoteHomeDir) : displayPath(value);
			if (launch.cwdPickerMode === "favorites") {
				const counts = new Map(launch.cwdRanked.map((entry) => [entry.path, entry.count]));
				lines.push(...this.renderLaunchSuggestions(inner, launch.cwdSuggestions, launch.cwdSuggestionIndex, (value) => {
					const count = counts.get(value) ?? 0;
					return `${formatPath(value)}${count > 0 ? `  ${count}×` : ""}`;
				}));
				lines.push("");
				lines.push(t.fg("dim", `${isRemoteHost ? "远端常用目录" : "常用目录"} · type to search · tab complete · enter choose · esc back`));
			} else {
				if (isRemoteHost && launch.remoteDirsLoading && launch.cwdSuggestions.length === 0) {
					lines.push(t.fg("muted", "  searching remote folders…"));
				} else {
					lines.push(...this.renderLaunchSuggestions(inner, launch.cwdSuggestions, launch.cwdSuggestionIndex, formatPath));
				}
				lines.push("");
				lines.push(t.fg("dim", `type to filter ${isRemoteHost ? "remote " : ""}folders · tab complete · enter choose · esc back`));
			}
		} else if (launch.picker === "model") {
			const scopeSource = usesRemoteModels ? launch.remoteScopeSource : launch.scopeSource;
			lines.push(t.fg("warning", `model› ${singleLineInput(launch.modelQuery)}${cursor()}`));
			lines.push(...this.renderLaunchSuggestions(inner, launch.modelFiltered, launch.modelIndex, (choice) => `${formatLaunchModel(choice.model)}${choice.thinkingLevel ? ` · ${choice.thinkingLevel}` : ""}`));
			lines.push("");
			lines.push(t.fg("dim", `showing ${isRemoteHost ? "remote " : ""}${scopeSource === "scoped" ? "scoped" : "available"} models · type to filter · enter choose · esc back`));
		} else if (launch.picker === "thinking") {
			const options = usesRemoteModels ? launch.remoteThinkingOptions : launch.thinkingOptions;
			lines.push(t.fg("warning", "thinking"));
			lines.push(...this.renderLaunchSuggestions(inner, options, launch.thinkingIndex, (value) => value));
			lines.push("");
			lines.push(t.fg("dim", "↑↓ choose · enter select · esc back"));
		} else {
			lines.push(t.fg("dim", "↑↓ move · enter open/select/toggle · esc cancel"));
		}
		lines.push("");
		lines.push(this.renderLaunchButton(inner, activeField === "start"));
		return renderCenteredBox(lines, width, this.tui.terminal?.rows ?? 24, t);
	}

	private renderReadOnlyLaunchField(width: number, text: string): string {
		const label = clip(text, Math.max(1, width - 2));
		return padTo(`  ${this.theme.fg("dim", label)}`, width);
	}

	private renderLaunchField(width: number, _index: number, text: string, selected: boolean): string {
		const prefix = selected ? this.theme.fg("accent", "› ") : this.theme.fg("dim", "  ");
		const label = clip(text, Math.max(1, width - 2));
		return padTo(`${prefix}${selected ? this.theme.fg("accent", label) : label}`, width);
	}

	private renderLaunchButton(width: number, selected: boolean): string {
		const label = ` ${this.launch?.action === "attach" ? "Start & attach" : "Start session"} `;
		const button = selected
			? `${ansiBg(56, 189, 248)}${ansiFg(15, 23, 42, this.theme.bold(label))}\x1b[49m\x1b[39m`
			: `${ansiBg(30, 41, 59)}${ansiFg(226, 232, 240, label)}\x1b[49m\x1b[39m`;
		const pad = Math.max(0, width - visibleWidth(label));
		return `${" ".repeat(pad)}${button}`;
	}

	private renderLaunchSuggestions<T>(width: number, items: T[], index: number, renderItem: (item: T) => string): string[] {
		if (items.length === 0) return [this.theme.fg("muted", "  no matches")];
		const start = Math.max(0, Math.min(index - 2, Math.max(0, items.length - 6)));
		const end = Math.min(items.length, start + 6);
		const out: string[] = [];
		for (let i = start; i < end; i++) {
			const selected = i === index;
			const prefix = selected ? this.theme.fg("accent", "→ ") : this.theme.fg("dim", "  ");
			const body = clip(renderItem(items[i]), Math.max(1, width - 2));
			out.push(`${prefix}${selected ? this.theme.fg("accent", body) : body}`);
		}
		if (items.length > end) out.push(this.theme.fg("dim", `  ↓ ${items.length - end} more`));
		return out;
	}

	private renderHelp(width: number): string[] {
		const t = this.theme;
		const rows: Array<[string, string]> = [
			["normal/insert", "Normal: board keys; i enters insert; Esc returns to normal"],
			["i", "Enter insert/compose mode; then / is literal for slash commands"],
			["m", "Enter multi-select mode from the board list"],
			["enter", "Normal/insert with draft: open start-session dialog; empty: attach/resume"],
			["shift+enter", "Insert a newline while in insert/reply"],
			["esc", "Insert → normal; Normal with draft clears; empty quits standalone dashboard"],
			["↑/↓ or j/k", "Normal: navigate sessions and section headings; Insert: move cursor"],
			["tab", "Fold/unfold the selected section (or session's section); remembered on reopen"],
			["ctrl/alt+←/→", "Jump by word in insert mode"],
			["→ / > / l", "Session: attach; section heading: →/l expand / ← collapse"],
			["d", "Confirm and mark selected inactive session done"],
			["h", "Hold / unhold the selected inactive session (on-hold state)"],
			["space", "Session: peek; section: fold/unfold; multi-select: toggle row"],
			["e", "Open evidence / diagnostics panel for selected session"],
			["/", "Filter in normal mode (s:, pr:, remote:true, local:true); i then / for commands"],
			["?", "Open the key help overlay (list and multi-select)"],
			["!", "Open node-pty diagnostics and fix steps"],
			["ctrl+n", "Open the new-session launch dialog (prompt pre-filled)"],
			["ctrl+r/t/s", "Rename · pin · stop selected"],
			["x", "Delete selected session (y/N confirm)"],
			["ctrl+x x2", "Delete selected session (quick double-press, no confirm)"],
			["X", "Delete all inactive sessions in selected state"],
			["v", "Open read-only transcript view"],
			["In select", "↑↓/j/k move · space toggle · a all · u clear · d done · ctrl+x delete · m/esc cancel"],
			["In peek", "→/l attach · v transcript · e evidence · r reply · ↑↓/j/k adjacent"],
			["In session", "← back · ↑↓/j/k scroll · e evidence · enter attach · r reply"],
			["In evidence", "← back · ↑↓/j/k scroll · →/l attach · r reply · v transcript · x clear diag"],
		];
		const dialog = [t.fg("accent", t.bold("Hotkeys / keybindings")), ""];
		for (const [k, v] of rows) dialog.push(`  ${t.fg("accent", k.padEnd(14))} ${t.fg("muted", v)}`);
		dialog.push("");
		dialog.push(t.fg("dim", `  press any key to return to ${this.helpReturnMode}`));
		return renderCenteredBox(dialog, width, this.tui.terminal?.rows ?? 24, t);
	}

	private renderPtyHelp(width: number, health: PtyHealth): string[] {
		const t = this.theme;
		const dialog: string[] = [t.fg("accent", t.bold("node-pty diagnostics")), ""];
		const wrapWidth = Math.max(32, width - 16);
		if (health.ok) {
			dialog.push(t.fg("success", "  Status: healthy"));
			dialog.push(t.fg("muted", `  Live hosts: ${health.liveHosts} · stale hosts: ${health.staleHosts}`));
			dialog.push("");
			dialog.push(t.fg("dim", `  press any key to return to ${this.ptyHelpReturnMode}`));
			return renderCenteredBox(dialog, width, this.tui.terminal?.rows ?? 24, t);
		}
		const issue = health.issue;
		dialog.push(t.fg("warning", `  Status: unavailable · ${issue?.statusLabel ?? "unknown cause"}`));
		if (issue?.summary) {
			dialog.push("");
			dialog.push(...wrap(`  ${issue.summary}`, wrapWidth, 8));
		}
		if (issue?.fixHint) dialog.push(t.fg("warning", `  Fix: ${issue.fixHint}`));
		if (issue?.steps?.length) {
			dialog.push("");
			dialog.push(t.fg("accent", "  Suggested steps"));
			for (const step of issue.steps) {
				if (!step.trim()) continue;
				if (step.endsWith(":")) dialog.push(t.fg("muted", `  ${step}`));
				else dialog.push(...wrap(`  ${step}`, wrapWidth, 10));
			}
		}
		if (issue?.rawReason || health.reason) {
			dialog.push("");
			dialog.push(t.fg("accent", "  Raw reason"));
			dialog.push(...wrap(`  ${issue?.rawReason ?? health.reason ?? "unknown"}`, wrapWidth, 8));
		}
		dialog.push("");
		dialog.push(t.fg("dim", `  press any key to return to ${this.ptyHelpReturnMode}`));
		return renderCenteredBox(dialog, width, this.tui.terminal?.rows ?? 24, t);
	}

	/** Keep the selected row visible within `capacity` lines, with scroll markers. */
	private windowBody(body: string[], capacity: number, selLine = this.selectedBodyLine): { lines: string[] } {
		if (body.length <= capacity) {
			this.scrollTop = 0;
			return { lines: body };
		}
		// The boundary lines can become scroll markers, so keep selection inside
		// them. On tiny viewports, prioritize the selected row over markers.
		const margin = capacity >= 3 ? 1 : 0;
		if (selLine < this.scrollTop + margin) this.scrollTop = selLine - margin;
		if (selLine >= this.scrollTop + capacity - margin) this.scrollTop = selLine - capacity + margin + 1;
		this.scrollTop = Math.max(0, Math.min(this.scrollTop, body.length - capacity));
		// The first session can follow both a stage and a folder header. Those
		// lines aren't selectable, so reveal them when the first session fits.
		const atStart = this.selectedSection === this.listTargets[0]?.state || this.selectedId === this.orderedIds[0];
		if (atStart && selLine < capacity) this.scrollTop = 0;
		const slice = body.slice(this.scrollTop, this.scrollTop + capacity);
		const more = body.length - this.scrollTop - capacity;
		if (this.scrollTop > 0 && selLine !== this.scrollTop) slice[0] = this.theme.fg("dim", `  ↑ ${this.scrollTop + 1} more`);
		if (more > 0 && selLine !== this.scrollTop + capacity - 1) slice[slice.length - 1] = this.theme.fg("dim", `  ↓ ${more + 1} more`);
		return { lines: slice };
	}

	private windowSession(body: string[], capacity: number): string[] {
		if (body.length <= capacity) {
			this.sessionScrollTop = 0;
			return body;
		}
		this.sessionScrollTop = Math.max(0, Math.min(this.sessionScrollTop, body.length - capacity));
		const slice = body.slice(this.sessionScrollTop, this.sessionScrollTop + capacity);
		const more = body.length - this.sessionScrollTop - capacity;
		if (this.sessionScrollTop > 0) slice[0] = this.theme.fg("dim", `  ↑ ${this.sessionScrollTop} more`);
		if (more > 0) slice[slice.length - 1] = this.theme.fg("dim", `  ↓ ${more} more`);
		return slice;
	}
}

// ---- helpers --------------------------------------------------------------

function sameLaunchModel(a: LaunchModel | null | undefined, b: LaunchModel | null | undefined): boolean {
	return Boolean(a && b && a.provider === b.provider && a.id === b.id);
}

function formatLaunchModel(model: LaunchModel): string {
	return `${model.provider}/${model.id}`;
}

function filterLaunchChoices(choices: LaunchChoice[], query: string): LaunchChoice[] {
	const q = query.trim().toLowerCase();
	if (!q) return choices;
	return choices.filter((choice) => {
		const hay = `${choice.model.provider} ${choice.model.id} ${choice.model.name ?? ""} ${choice.model.provider}/${choice.model.id}`.toLowerCase();
		return hay.includes(q);
	});
}

function findLaunchModelByRef(models: LaunchModel[], ref: string): LaunchModel | null {
	const target = String(ref || "").trim().toLowerCase();
	if (!target) return null;
	// Single source of truth with the service-side stale-model guard (issue #90):
	// same case-insensitive exact "provider/id" rule.
	return models.find((model) => modelRefAvailable(target, [model])) ?? null;
}

function stripBracketedPaste(data: string): string {
	return data.replace(/\x1b\[200~|\x1b\[201~/g, "");
}

function renderCenteredBox(lines: string[], width: number, height: number, theme: ThemeLike): string[] {
	const innerWidth = Math.max(20, Math.min(width - 6, Math.max(...lines.map((line) => visibleWidth(line)), 20)));
	const boxWidth = Math.min(width, innerWidth + 4);
	const left = Math.max(0, Math.floor((width - boxWidth) / 2));
	const box = [
		`${theme.fg("borderMuted", "┌")}${theme.fg("borderMuted", "─".repeat(Math.max(0, boxWidth - 2)))}${theme.fg("borderMuted", "┐")}`,
		...lines.map((line) => `${theme.fg("borderMuted", "│")} ${padTo(clip(line, boxWidth - 4), boxWidth - 4)} ${theme.fg("borderMuted", "│")}`),
		`${theme.fg("borderMuted", "└")}${theme.fg("borderMuted", "─".repeat(Math.max(0, boxWidth - 2)))}${theme.fg("borderMuted", "┘")}`,
	];
	const top = Math.max(0, Math.floor((height - box.length) / 2) - 1);
	const out: string[] = [];
	for (let i = 0; i < top; i++) out.push("");
	for (const line of box) out.push(`${" ".repeat(left)}${line}`);
	return out;
}

const DELETE_DOUBLE_PRESS_MS = 500;

const AGENTBOARD_VERSION = readAgentBoardVersion();
function readAgentBoardVersion(): string {
	try {
		const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
		const pkg = JSON.parse(raw) as { version?: string };
		return pkg.version ? `v${pkg.version}` : "dev";
	} catch {
		return "dev";
	}
}
// ANSI rendering of /Users/rutvik/Downloads/pi-logo-on-dark.svg.
// The SVG is a 4x4 grid mark: P-shaped left form plus a separate lower-right stem.
const PI_ICON = [
	" ▐▛███▜▌",
	"▝▜█████▛▘",
] as const;
const PI_ICON_WIDTH = Math.max(...PI_ICON.map((line) => visibleWidth(line)));
const HEADER_LEFT_PADDING = 2;
const HEADER_TEXT_GAP = 4;
const HEADER_TOP_PADDING = 0;
const HEADER_BOTTOM_PADDING = 1;
const AGENTBOARD_HEADER_MIN_WIDTH = HEADER_LEFT_PADDING + PI_ICON_WIDTH + HEADER_TEXT_GAP + 24;

type HeaderCounts = { needs: number; working: number; completed: number; unread: number };

function renderAgentboardHeader(
	width: number,
	theme: ThemeLike,
	counts: HeaderCounts,
	ptyHealth: PtyHealth,
	filterQuery: string,
): string[] {
	if (width < AGENTBOARD_HEADER_MIN_WIDTH) {
		const raw = [
			...blankLines(HEADER_TOP_PADDING),
			clip(`${" ".repeat(HEADER_LEFT_PADDING)}${theme.fg("accent", "◉")} ${theme.fg("accent", theme.bold("AgentBoard"))} ${theme.fg("muted", AGENTBOARD_VERSION)} ${theme.fg("dim", "·")} ${renderPtyHealth(theme, ptyHealth)}`, width),
			clip(headerStageSummary(theme, counts, filterQuery, true), width),
			...blankLines(HEADER_BOTTOM_PADDING),
		];
		return raw.map((line) => headerBgLine(line, width));
	}

	const textRows = headerTextRows(theme, counts, ptyHealth, filterQuery);
	const textStart = Math.max(0, Math.round((PI_ICON.length - textRows.length) / 2));
	const raw = blankLines(HEADER_TOP_PADDING);
	raw.push(
		...PI_ICON.map((iconLine, i) =>
			clip(`${" ".repeat(HEADER_LEFT_PADDING)}${renderPiIconLine(theme, iconLine)}${" ".repeat(HEADER_TEXT_GAP)}${textRows[i - textStart] ?? ""}`, width),
		),
	);
	raw.push(...blankLines(HEADER_BOTTOM_PADDING));
	return raw.map((line) => headerBgLine(line, width));
}

function headerTextRows(
	theme: ThemeLike,
	counts: HeaderCounts,
	ptyHealth: PtyHealth,
	filterQuery: string,
): string[] {
	const title = `${theme.fg("accent", theme.bold("AgentBoard"))} ${theme.fg("muted", AGENTBOARD_VERSION)} ${theme.fg("dim", "·")} ${renderPtyHealth(theme, ptyHealth)}`;
	return [
		title,
		headerStageSummary(theme, counts, filterQuery, false),
	];
}

function headerStageSummary(theme: ThemeLike, counts: HeaderCounts, filterQuery: string, compact: boolean): string {
	const joiner = theme.fg("dim", " · ");
	const parts = [
		headerStagePart(theme, "needs_input", counts.needs, compact ? "answer" : "needs answer"),
		headerStagePart(theme, "working", counts.working, "running"),
		headerUnreadPart(theme, counts.unread),
		headerStagePart(theme, "completed", counts.completed, "done"),
	];
	if (filterQuery) parts.push(theme.fg("warning", `filter:${filterQuery}`));
	return parts.join(joiner);
}

function headerUnreadPart(theme: ThemeLike, count: number): string {
	return `${theme.fg(count > 0 ? "accent" : "dim", `•${count}`)} ${theme.fg("dim", "unread")}`;
}

function headerStagePart(theme: ThemeLike, state: keyof typeof GROUP_LABELS, count: number, label: string): string {
	return `${stageFg(state, String(count))} ${theme.fg("dim", label)}`;
}

function renderPtyHealth(theme: ThemeLike, health: PtyHealth): string {
	const text = ptyHealthText(health);
	if (!health.ok) return theme.fg("error", text);
	if (health.staleHosts > 0) return theme.fg("warning", text);
	return theme.fg("success", text);
}

function renderPtyWarningBanner(_theme: ThemeLike, issue: PtyIssue, width: number): string[] {
	return renderFlashBanner(
		{ text: `${issue.summary} Fix: ${issue.fixHint} Press ! for exact steps.`, level: "warn" },
		width,
		{ bottomGap: true },
	);
}

function ptyHealthText(health: PtyHealth): string {
	if (!health.ok) return `node-pty unavailable${health.issue?.statusLabel ? ` · ${health.issue.statusLabel}` : health.reason ? ` (${compactPtyReason(health.reason)})` : ""}`;
	if (health.staleHosts > 0) return `node-pty degraded · stale:${health.staleHosts}`;
	return health.liveHosts > 0 ? `node-pty healthy · hosts:${health.liveHosts}` : "node-pty healthy";
}

function compactPtyReason(reason: string): string {
	const cleaned = String(reason || "").replace(/\s+/g, " ").trim();
	if (!cleaned) return "unknown";
	const first = firstSentence(cleaned);
	return truncate(first.length >= 12 ? first : cleaned, 44);
}

const STAGE_RGB = {
	queued: [148, 163, 184],
	working: [56, 189, 248],
	needs_input: [245, 158, 11],
	idle: [129, 140, 248],
	holding: [251, 191, 36],
	completed: [34, 197, 94],
	failed: [248, 113, 113],
	stopped: [100, 116, 139],
} as const satisfies Record<keyof typeof GROUP_LABELS, readonly [number, number, number]>;

function stageFg(state: keyof typeof GROUP_LABELS, text: string): string {
	const [r, g, b] = STAGE_RGB[state];
	return ansiFg(r, g, b, text);
}

/**
 * Issue #231: the selected row's full-line background. Pure (the theme is
 * injected) so the wrap/close contract is unit-testable, and an unselected row
 * is returned byte-identical.
 */
export function applyRowHighlight(
	theme: Pick<ThemeLike, "bg">,
	selected: boolean,
	text: string,
): string {
	return selected ? theme.bg("selectedBg", text) : text;
}

function renderPiIconLine(theme: ThemeLike, line: string): string {
	return theme.fg("accent", line);
}

function ansiFg(r: number, g: number, b: number, text: string): string {
	return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

function ansiBg(r: number, g: number, b: number): string {
	return `\x1b[48;2;${r};${g};${b}m`;
}

function headerBgLine(content: string, width: number): string {
	const clipped = clip(content, width);
	const rest = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${" ".repeat(rest)}`;
}

function blankLines(count: number): string[] {
	return Array.from({ length: count }, () => "");
}

function isPrintable(data: string): boolean {
	if (data.length === 0) return false;
	// Accept multi-char paste of printable text; reject control/escape sequences.
	return [...data].every((ch) => ch >= " " && ch !== "\x7f");
}

function isBracketedPaste(data: string): boolean {
	return data.includes("\x1b[200~");
}

function cursor(): string {
	return "\x1b[7m \x1b[27m";
}

function stripInactiveEditorCursor(line: string): string {
	return line.replace(/\x1b\[7m([\s\S]*?)\x1b\[0m/, (_match, content: string) => (content === " " ? "" : content));
}

function singleLineInput(text: string): string {
	return text.replace(/[\r\n]+/g, " ");
}

function clip(line: string, width: number): string {
	return truncateToWidth(line, width, "");
}

function padTo(line: string, width: number): string {
	const w = visibleWidth(line);
	return w >= width ? line : line + " ".repeat(width - w);
}

function wrap(text: string, width: number, max = 6): string[] {
	const words = text.split(/\s+/);
	const lines: string[] = [];
	let cur = "";
	for (const word of words) {
		if (visibleWidth(cur) + visibleWidth(word) + 1 > width) {
			lines.push(cur);
			cur = `  ${word}`;
		} else {
			cur = cur ? `${cur} ${word}` : word;
		}
		if (lines.length >= max) break;
	}
	if (cur && lines.length < max) lines.push(cur);
	return lines.map((l) => clip(l, width));
}

function isAgentBusy(row: Row): boolean {
	const st = row.state?.semanticState;
	const waitingOnTool = Array.isArray(row.state?.pendingQuestions) && row.state.pendingQuestions.length > 0;
	return Boolean(row.alive && (st === "queued" || st === "working" || waitingOnTool));
}

function displayPath(path: string): string {
	return formatDisplayPath(path, process.env.HOME);
}

function isAbsoluteLike(value: string): boolean {
	return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
}

function rowKey(row: Row): string { return row.meta.remote ? `remote:${row.meta.remote.workerId}:${row.meta.id}` : row.meta.id; }

function editorTheme(theme: ThemeLike): EditorTheme {
	return {
		borderColor: (text: string) => theme.fg("borderMuted", text),
		selectList: {
			selectedPrefix: (text: string) => theme.fg("accent", text),
			selectedText: (text: string) => theme.fg("accent", text),
			description: (text: string) => theme.fg("muted", text),
			scrollInfo: (text: string) => theme.fg("muted", text),
			noMatch: (text: string) => theme.fg("muted", text),
		},
	};
}

function renderFlashBanner(flash: { text: string; level: FlashLevel }, width: number, opts: { bottomGap?: boolean } = {}): string[] {
	const style = flashStyle(flash.level);
	const contentWidth = Math.max(1, width - 1);
	const content = clip(` ${style.icon} ${flash.text} `, contentWidth);
	const line = clip(`${ansiFg(...style.accent, "▌")}${ansiBg(...style.bg)}${ansiFg(...style.fg, content)}\x1b[49m`, width);
	return opts.bottomGap ? [line, ""] : [line];
}

type FlashStyle = {
	icon: string;
	accent: readonly [number, number, number];
	bg: readonly [number, number, number];
	fg: readonly [number, number, number];
};

function flashStyle(level: FlashLevel): FlashStyle {
	switch (level) {
		case "warn":
			return { icon: "!", accent: [245, 158, 11], bg: [39, 31, 14], fg: [253, 230, 138] };
		case "error":
			return { icon: "×", accent: [248, 113, 113], bg: [45, 18, 23], fg: [254, 202, 202] };
		default:
			return { icon: "i", accent: [56, 189, 248], bg: [8, 31, 49], fg: [186, 230, 253] };
	}
}
