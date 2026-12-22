import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";

import { sanitizeTerminalText } from "./protocol.mjs";

export const HOST_LOCAL_WORKSPACE_ID = "host-local";
const SAFE_INSTANCE_RE = /^[A-Za-z0-9_-]{1,120}$/;
const BUSY_STATES = new Set(["working", "queued", "needs_input"]);

/**
 * Resolve which registered workspace owns a host session, falling back to
 * `HOST_LOCAL_WORKSPACE_ID` for sessions outside registered workspaces.
 */
export function resolveSessionWorkspaceId(meta, registry = {}) {
	if (meta?.origin?.workspaceId && registry && Object.hasOwn(registry, meta.origin.workspaceId)) {
		return meta.origin.workspaceId;
	}
	if (meta?.remote?.workspaceId && registry && Object.hasOwn(registry, meta.remote.workspaceId)) {
		return meta.remote.workspaceId;
	}
	const candidates = [meta?.repoRoot, meta?.repoCwd, meta?.cwd]
		.filter((value) => typeof value === "string" && value.length > 0)
		.map((value) => resolve(value));
	if (candidates.length && registry) {
		for (const [workspaceId, workspace] of Object.entries(registry)) {
			if (typeof workspace?.baseCheckout !== "string" || !workspace.baseCheckout) continue;
			const base = resolve(workspace.baseCheckout);
			if (candidates.includes(base)) return workspaceId;
		}
	}
	return HOST_LOCAL_WORKSPACE_ID;
}

/**
 * Derive a terminal-safe display label for grouping a host session on remote
 * boards without exposing raw host filesystem paths.
 */
export function deriveRepoDisplayLabel(meta, workspaceId, registry = {}) {
	if (workspaceId && workspaceId !== HOST_LOCAL_WORKSPACE_ID && registry && Object.hasOwn(registry, workspaceId)) {
		const workspace = registry[workspaceId];
		const label = sanitizeTerminalText(workspace.displayName ?? workspace.name ?? workspaceId).trim();
		if (label) return label;
	}
	const raw = [meta?.repoRoot, meta?.repoCwd, meta?.cwd].find((value) => typeof value === "string" && value.length > 0);
	if (raw) {
		const base = sanitizeTerminalText(basename(resolve(raw))).trim();
		if (base) return base;
	}
	return HOST_LOCAL_WORKSPACE_ID;
}

/**
 * Derive the host's logical repository/directory cwd for `host-unified`
 * `hostAccess` views (issue #349). Prefers `repoCwd` over `cwd` so worktree
 * sessions report their repository path instead of internal `remote-worktrees/`
 * paths, while non-repo and monorepo-subdirectory sessions keep their exact cwd.
 */
export function deriveHostCwd(meta) {
	const raw = [meta?.repoCwd, meta?.repoRoot, meta?.cwd].find((value) => typeof value === "string" && value.length > 0);
	if (!raw) return null;
	const cleaned = sanitizeTerminalText(resolve(raw)).trim();
	return cleaned || null;
}

/** Deterministic safe stop token for an interactive PTY turn with no runId. */
export function syntheticPtyRunId(hostInstanceId) {
	if (typeof hostInstanceId !== "string" || !SAFE_INSTANCE_RE.test(hostInstanceId)) return null;
	return `pty_${hostInstanceId}`;
}

/**
 * Project a native local Board row into the wire snapshot shape consumed by
 * `client-backend.mjs:toRow()` and SSE streams.
 */
export function projectLocalRowToSnapshot(row, { workerId = null, workspaceId, generation = null, registry = {}, hostHomeDir = null } = {}) {
	const meta = row?.meta ?? {};
	const state = row?.state ?? {};
	const archived = meta.archived === true;
	const semanticState = archived ? "completed" : (typeof state.semanticState === "string" ? state.semanticState : "idle");
	const pendingQuestions = Array.isArray(state.pendingQuestions) ? state.pendingQuestions : [];
	const dialogIds = pendingQuestions.map((item) => sanitizeTerminalText(String(item?.toolCallId ?? ""))).filter(Boolean);
	const needsAnswer = !archived && (state.needsInput === true || semanticState === "needs_input" || dialogIds.length > 0);
	const followUps = row?.followUps ?? state.followUps ?? {};
	const queuedFollowUpCount = archived ? 0 : Math.max(0, Number(followUps.queuedCount) || 0);
	const lastQueuedPreview = archived
		? null
		: (typeof followUps.lastQueuedPreview === "string" && followUps.lastQueuedPreview.length > 0
			? sanitizeTerminalText(followUps.lastQueuedPreview)
			: null);
	const hostAlive = !archived && row?.hostAlive === true;
	const hostActive = !archived && (row?.hostActive === true || hostAlive);
	const hostInstanceId = hostActive && typeof row?.host?.instanceId === "string" && row.host.instanceId
		? row.host.instanceId
		: null;
	const alive = !archived && Boolean(row?.alive === true || (hostAlive && BUSY_STATES.has(semanticState)));
	const busy = !archived && (alive || BUSY_STATES.has(semanticState));
	const currentRunId = archived
		? null
		: (typeof state.currentRunId === "string" && state.currentRunId
			? state.currentRunId
			: (busy && hostInstanceId ? syntheticPtyRunId(hostInstanceId) : null));
	const toolActivity = archived
		? null
		: (typeof state.latestTool?.name === "string" && state.latestTool.name
			? sanitizeTerminalText(state.latestTool.name)
			: null);
	const latestAssistantPreview = sanitizeTerminalText(state.latestAssistantPreview ?? "");
	const summary = sanitizeTerminalText(state.summary || latestAssistantPreview || semanticState);
	const updatedAt = Number.isFinite(state.lastActivityAt)
		? state.lastActivityAt
		: (Number.isFinite(state.updatedAt)
			? state.updatedAt
			: (Number.isFinite(meta.updatedAt)
				? meta.updatedAt
				: (Number.isFinite(meta.createdAt) ? meta.createdAt : null)));
	const resolvedWorkspaceId = workspaceId ?? resolveSessionWorkspaceId(meta, registry);
	const repoDisplayLabel = deriveRepoDisplayLabel(meta, resolvedWorkspaceId, registry);
	const hostCwd = deriveHostCwd(meta);
	const normalizedHomeDir = typeof hostHomeDir === "string" && hostHomeDir.trim()
		? sanitizeTerminalText(resolve(hostHomeDir)).trim() || null
		: null;
	const origin = normalizeOrigin(meta.origin);

	return {
		projectionVersion: 1,
		mode: "host-unified",
		...(generation ? { generation } : {}),
		...(workerId ? { workerId } : {}),
		sessionId: meta.id,
		workspaceId: resolvedWorkspaceId,
		name: sanitizeTerminalText(meta.name ?? meta.id ?? ""),
		state: archived ? "archived" : semanticState,
		summary,
		latestAssistantPreview,
		toolActivity,
		alive,
		hostAlive,
		hostActive,
		currentRunId,
		worktreeMode: meta.worktreeMode === "worktree" ? "worktree" : "off",
		repoDisplayLabel,
		...(hostCwd ? { hostCwd } : {}),
		...(normalizedHomeDir ? { hostHomeDir: normalizedHomeDir } : {}),
		origin,
		updatedAt,
		...(archived ? { archive: { state: "archived" } } : {}),
		queue: {
			hostInstanceId,
			needsAnswer,
			dialogIds,
			queuedFollowUpCount,
			lastQueuedPreview,
		},
	};
}

/** Canonical SHA-256 fingerprint of a projected snapshot for SSE deduplication. */
export function computeSnapshotFingerprint(snapshot) {
	return createHash("sha256").update(JSON.stringify(canonicalize(snapshot)), "utf8").digest("hex");
}

function normalizeOrigin(origin) {
	if (!origin || typeof origin !== "object" || origin.kind !== "remote") {
		return { kind: "local" };
	}
	return {
		kind: "remote",
		...(typeof origin.workerId === "string" && origin.workerId ? { workerId: sanitizeTerminalText(origin.workerId) } : {}),
		...(typeof origin.workspaceId === "string" && origin.workspaceId ? { workspaceId: sanitizeTerminalText(origin.workspaceId) } : {}),
	};
}

function canonicalize(value) {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object") {
		const out = {};
		for (const key of Object.keys(value).sort()) {
			if (value[key] !== undefined) out[key] = canonicalize(value[key]);
		}
		return out;
	}
	return value;
}
