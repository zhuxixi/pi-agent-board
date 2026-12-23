/**
 * Dashboard decision helpers for host prewarm and attach prelude (issue #70 A14).
 *
 * Pure functions extracted from src/ui/dashboard.ts so the branching contract is
 * node-testable without pi's TS loader (same pattern as commands/attach-decision.mjs).
 * `hostActive` covers starting/alive/stopping claims from store.loadRow — pending
 * claims count as an already-registered launch, so prewarm never re-spawns them.
 */

/**
 * Prewarm decision for the selected row.
 * - "mark-only": the row has an active host claim — mark it prewarmed WITHOUT
 *   calling prewarmHost (a pending/starting claim is already a launch; the old
 *   hostAlive guard re-checked it on every debounce tick).
 * - "skip": busy row without a host claim — no prewarm, no mark.
 * - "prewarm": no claim — call service.prewarmHost once; the caller marks only on ok.
 * @param {{ hostActive?: boolean, agentBusy?: boolean }} row
 * @returns {{ action: "mark-only" | "skip" | "prewarm" }}
 */
export function planPrewarm({ hostActive, agentBusy }) {
	if (hostActive) return { action: "mark-only" };
	if (agentBusy) return { action: "skip" };
	return { action: "prewarm" };
}

/** Dashboard flash notice when attaching to a row still executing in a foreground Pi process (issue #362). */
export const FOREGROUND_RUNNING_DASHBOARD_NOTICE =
	"Session is running in the foreground — showing live read-only transcript until the current turn finishes (Esc to return to it).";

/**
 * Attach prelude for a dashboard row.
 * - Issue #362: a foreground-running row (`foregroundBusy`) cannot be
 *   live-taken-over or stopped by a second PTY host; open the live read-only
 *   transcript instead of spawning a duplicate Pi or showing a dead stop prompt.
 * - A hostActive row attaches directly — the async resolver owns
 *   starting/stopping wait, so no interrupt confirmation is offered even when
 *   the row is busy (issue #70 A14).
 * - A busy non-foreground row WITHOUT a host claim (detached JSON runner) keeps
 *   the existing stopFirst confirm; everything else attaches directly.
 * @param {{ hostActive?: boolean, agentBusy?: boolean, foregroundBusy?: boolean }} row
 * @returns {{ plan: "attach" | "confirm-stop-first" | "open-readonly-transcript" }}
 */
export function planDashboardAttach({ hostActive, agentBusy, foregroundBusy = false }) {
	if (foregroundBusy) return { plan: "open-readonly-transcript" };
	if (!hostActive && agentBusy) return { plan: "confirm-stop-first" };
	return { plan: "attach" };
}

/**
 * Map a service reply() result to the dashboard notice (issue #70: queued and
 * sent are different outcomes — a queued reply is durable, not yet delivered).
 * Result shapes from service.reply(): {ok:false,error} | {ok:true,queued:true}
 * | {ok:true,sent:true} | {ok:true,hostMode,fallbackReason?}.
 * @param {{ ok?: boolean, error?: string, queued?: boolean, sent?: boolean, hostMode?: string|null, fallbackReason?: string }} res
 * @returns {{ level: "info" | "warn" | "error", text: string }}
 */
export function replyNotice(res) {
	if (!res?.ok) return { level: "error", text: res?.error ?? "Reply failed" };
	if (res.queued) return { level: "info", text: "Reply queued — will deliver when the host is ready" };
	if (res.sent) return { level: "info", text: "Reply sent" };
	if (res.hostMode === "json-runner") {
		return { level: "warn", text: `Reply sent with non-live fallback: ${res.fallbackReason ?? "PTY unavailable"}` };
	}
	return { level: "info", text: "Reply sent" };
}

export const LOCAL_LAUNCH_TARGET = "__local__";
export const LOCAL_LAUNCH_DISPLAY_NAME = "Local (this machine)";
export const HOST_UNIFIED_LAUNCH_TARGET = "__remote_host__";

/**
 * Build workspace/target picker entries for the launch dialog (issues #332, #346, #351).
 * `Local (this machine)` appears first so local launch is the default initial
 * target; when `hostUnified` is true the remote workstation target follows,
 * then any registered remote workspaces.
 *
 * @param {Array<{ workspaceId: string, displayName?: string }>} remoteWorkspaces
 * @param {{ hasRemoteBackend?: boolean, hostUnified?: boolean, hostLabel?: string | null }} [opts]
 * @returns {Array<{ workspaceId: string, displayName: string, kind: "remote-host" | "remote" | "local" }>}
 */
export function buildLaunchWorkspaceChoices(remoteWorkspaces, { hasRemoteBackend = false, hostUnified = false, hostLabel = null } = {}) {
	if (!hasRemoteBackend) return [];
	const remote = Array.isArray(remoteWorkspaces)
		? remoteWorkspaces
			.filter((item) => item && typeof item.workspaceId === "string" && item.workspaceId.length > 0
				&& item.workspaceId !== LOCAL_LAUNCH_TARGET && item.workspaceId !== HOST_UNIFIED_LAUNCH_TARGET)
			.map((item) => ({
				workspaceId: item.workspaceId,
				displayName: typeof item.displayName === "string" && item.displayName.length > 0 ? item.displayName : item.workspaceId,
				kind: /** @type {"remote"} */ ("remote"),
			}))
		: [];
	const hostChoice = hostUnified
		? [{
			workspaceId: HOST_UNIFIED_LAUNCH_TARGET,
			displayName: typeof hostLabel === "string" && hostLabel.trim() ? `${hostLabel.trim()} (remote host)` : "Remote host",
			kind: /** @type {"remote-host"} */ ("remote-host"),
		}]
		: [];
	return [
		{
			workspaceId: LOCAL_LAUNCH_TARGET,
			displayName: LOCAL_LAUNCH_DISPLAY_NAME,
			kind: /** @type {"local"} */ ("local"),
		},
		...hostChoice,
		...remote,
	];
}

/**
 * Choose the active workspace picker index and explicitLocal flag for a choice
 * list and remembered/selected target id (issue #351).
 *
 * - Default (no saved target) or saved/selected Local picks Local with
 *   `explicitLocal: true` so local launches work immediately with zero wait.
 * - A remembered or selected remote target picks that entry when present; if
 *   it has not loaded yet or is unavailable, stays fail-closed
 *   (`explicitLocal: false`) so remote intent never silently falls back to local.
 *
 * @param {Array<{ workspaceId: string }>} choices
 * @param {{ preferredTarget?: string | null, explicitLocal?: boolean }} [opts]
 * @returns {{ workspaceIndex: number, explicitLocal: boolean }}
 */
export function selectLaunchWorkspaceTarget(choices, { preferredTarget = null, explicitLocal = false } = {}) {
	if (!Array.isArray(choices) || choices.length === 0) {
		return { workspaceIndex: 0, explicitLocal };
	}
	const localIdx = choices.findIndex((item) => item.workspaceId === LOCAL_LAUNCH_TARGET);
	if (explicitLocal || !preferredTarget || preferredTarget === LOCAL_LAUNCH_TARGET) {
		return {
			workspaceIndex: localIdx >= 0 ? localIdx : 0,
			explicitLocal: localIdx >= 0,
		};
	}
	const preferredIdx = choices.findIndex((item) => item.workspaceId === preferredTarget);
	if (preferredIdx >= 0) {
		return { workspaceIndex: preferredIdx, explicitLocal: false };
	}
	return {
		workspaceIndex: localIdx >= 0 ? localIdx : 0,
		explicitLocal: false,
	};
}

/**
 * Decide whether launch confirmation dispatches to a remote host-unified
 * workstation, a registered remote workspace, locally, or blocks without
 * silently falling back to local when remote workspaces fail to load.
 *
 * @param {{
 *   hasRemoteBackend: boolean,
 *   selectedChoice?: { workspaceId: string, kind?: "remote-host" | "remote" | "local" } | null,
 *   explicitLocal?: boolean,
 * }} input
 * @returns {{ target: "remote-host" } | { target: "remote", workspaceId: string } | { target: "local" } | { target: "blocked", warning: string }}
 */
export function resolveLaunchTarget({ hasRemoteBackend, selectedChoice = null, explicitLocal = false }) {
	if (!hasRemoteBackend) return { target: "local" };
	if (selectedChoice?.workspaceId === HOST_UNIFIED_LAUNCH_TARGET) {
		return { target: "remote-host" };
	}
	if (selectedChoice?.workspaceId === LOCAL_LAUNCH_TARGET) {
		return explicitLocal
			? { target: "local" }
			: { target: "blocked", warning: "Select a workspace" };
	}
	if (selectedChoice && typeof selectedChoice.workspaceId === "string" && selectedChoice.workspaceId.length > 0) {
		return { target: "remote", workspaceId: selectedChoice.workspaceId };
	}
	return { target: "blocked", warning: "Select a workspace" };
}

/**
 * Compute the ordered list of interactive fields for the Start session dialog
 * (issue #346). Index 0 is always the bottom Start button; when a remote
 * backend is configured, `workspace` is placed first (index 1) so the user
 * chooses the target machine before cwd/worktree/model/thinking.
 *
 * @param {{
 *   hasRemoteBackend: boolean,
 *   targetKind: "local" | "remote-host" | "remote" | "blocked",
 *   hasRemoteModels?: boolean,
 * }} input
 * @returns {Array<"start" | "workspace" | "cwd" | "worktree" | "model" | "thinking" | "action">}
 */
export function buildLaunchFields({ hasRemoteBackend, targetKind, hasRemoteModels = false }) {
	if (!hasRemoteBackend) {
		return ["start", "cwd", "model", "thinking", "action"];
	}
	if (targetKind === "local") {
		return ["start", "workspace", "cwd", "model", "thinking", "action"];
	}
	if (targetKind === "remote-host") {
		return ["start", "workspace", "cwd", "worktree", "model", "thinking", "action"];
	}
	if (targetKind === "remote" && hasRemoteModels) {
		return ["start", "workspace", "model", "thinking", "action"];
	}
	return ["start", "workspace", "action"];
}

/**
 * Format a path with a leading `~` relative to `homeDir` (host-aware so remote
 * Linux paths never get formatted against a local macOS/Windows `$HOME`).
 * @param {string} pathValue
 * @param {string | null | undefined} homeDir
 */
export function formatDisplayPath(pathValue, homeDir) {
	const raw = String(pathValue ?? "");
	if (!raw || !homeDir) return raw;
	const trimmedHome = homeDir.endsWith("/") || homeDir.endsWith("\\") ? homeDir.slice(0, -1) : homeDir;
	if (!trimmedHome) return raw;
	if (raw === trimmedHome) return "~";
	if (raw.startsWith(`${trimmedHome}/`) || raw.startsWith(`${trimmedHome}\\`)) {
		return `~${raw.slice(trimmedHome.length)}`;
	}
	return raw;
}

/**
 * Expand a leading `~` or `~/` path against a target host's `homeDir`.
 * @param {string} input
 * @param {string | null | undefined} homeDir
 */
export function expandPathWithHome(input, homeDir) {
	const raw = String(input ?? "").trim();
	if (!raw || !homeDir) return raw;
	const trimmedHome = homeDir.endsWith("/") || homeDir.endsWith("\\") ? homeDir.slice(0, -1) : homeDir;
	if (!trimmedHome) return raw;
	if (raw === "~") return trimmedHome;
	if (raw.startsWith("~/") || raw.startsWith("~\\")) {
		const sep = trimmedHome.includes("\\") ? "\\" : "/";
		return `${trimmedHome}${sep}${raw.slice(2)}`;
	}
	return raw;
}
