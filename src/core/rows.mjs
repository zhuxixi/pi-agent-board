/**
 * Pure dashboard logic: turn store Rows into display view-models, group them by
 * semantic state, and filter them. No pi-tui / theme coupling (the dashboard component
 * applies colors); everything here is unit-tested.
 */
import { GENERIC_STATUS_TEXT, normalizeGenericStatusText } from "./derive.mjs";
import { baseName, relativeTime } from "./heuristics.mjs";
import { GROUP_LABELS, GROUP_ORDER, SEMANTIC_STATES } from "./types.mjs";

/** @typedef {import("./store.mjs").Row} Row */
/** @typedef {import("./types.mjs").SemanticState} SemanticState */

/**
 * Host heartbeat staleness threshold (ms). The pty-runner writes host.json on a
 * 1 Hz heartbeat; when a crashed runner leaves host.json stuck on "alive", the
 * heartbeat goes stale within seconds (issue #48 L4).
 */
const STALE_HOST_MS = 10_000;

/**
 * @typedef {Object} RowView
 * @property {string} id
 * @property {string} rowKey
 * @property {string} name
 * @property {string} summary
 * @property {string} age
 * @property {string} place
 * @property {string} folderKey
 * @property {string} folderName
 * @property {string} folderPath
 * @property {boolean} pinned
 * @property {SemanticState} state
 * @property {boolean} alive
 * @property {boolean} hostAlive
 * @property {boolean} staleHost True when host.json claims alive but the runner
 *   process is gone and the heartbeat is stale (display-only crash marker).
 * @property {boolean} connectivityStale Remote snapshot has lost connectivity.
 * @property {boolean} needsInput
 * @property {boolean} hasError
 * @property {boolean} worktree
 * @property {boolean} isRemote True when the row is projected from a remote worker backend.
 * @property {string|null} remoteHostLabel Short host tag for remote rows (explicit label or workerId).
 * @property {string|null} remotePath Full host directory path for host-unified remote rows (null when unavailable/scoped).
 * @property {string|null} remoteHomeDir Remote host home directory for `~` shortening (null when unavailable/scoped).
 * @property {boolean} remoteOrigin True when a local host-unified view was created remotely.
 * @property {boolean} unread
 * @property {boolean} reviewReady
 * @property {number} evidenceErrorCount
 * @property {boolean} diagnosticStalled
 * @property {number} diagnosticErrorCount
 * @property {number} followUpCount
 * @property {string|null} followUpPreview
 * @property {string} steeringState
 * @property {string} refsBadge Inline issue/PR badge (e.g. "#40 ▸#45"); "" when there are no refs.
 * @property {boolean} refsLowConfidence True when the winning issue or pr confidence is "low".
 * @property {import("./types.mjs").CodeRefsSummary|null} codeRefs Compact ref summary the peek view consumes.
 * @property {number} lastActivityAt
 * @property {number} createdAt
 */

/** @param {Row} row @returns {SemanticState} */
export function rowState(row) {
	return row.state?.semanticState ?? "queued";
}

/**
 * State glyph (plain unicode; the dashboard colors it via theme).
 * @param {SemanticState} state
 * @param {boolean} alive
 * @param {boolean} [hostAlive]
 * @param {boolean} [unread]
 * @returns {string}
 */
export function stateGlyph(state, alive, hostAlive = false, unread = false) {
	switch (state) {
		case "needs_input":
			return unread ? "◆" : "◇";
		case "working":
			return alive ? (unread ? "◉" : "●") : (unread ? "◕" : "◐");
		case "queued":
			return hostAlive ? (unread ? "◍" : "◌") : (unread ? "◎" : "○");
		case "completed":
			return hostAlive ? (unread ? "◍" : "◌") : (unread ? "✔" : "✓");
		case "failed":
			return unread ? "✖" : "✗";
		case "idle":
			return unread ? "●" : "·";
		case "holding":
			return unread ? "◒" : "◑";
		case "stopped":
			return unread ? "■" : "▪";
		default:
			return "?";
	}
}

/**
 * Theme color name appropriate for a state (consumed by the dashboard).
 * @param {SemanticState} state
 * @returns {string}
 */
export function stateColor(state) {
	switch (state) {
		case "needs_input":
			return "warning";
		case "working":
			return "accent";
		case "queued":
			return "muted";
		case "completed":
			return "success";
		case "failed":
			return "error";
		case "idle":
			return "dim";
		case "holding":
			return "warning";
		case "stopped":
			return "muted";
		default:
			return "text";
	}
}

/**
 * Short display label for a remote row's host (prefers explicit hostLabel, then workerId).
 * @param {Row["meta"]["remote"]|null|undefined} remote
 * @returns {string|null}
 */
export function formatRemoteHostLabel(remote) {
	if (!remote || typeof remote !== "object") return null;
	const preferred = typeof remote.hostLabel === "string" ? remote.hostLabel.trim() : "";
	if (preferred) return preferred;
	const workerId = typeof remote.workerId === "string" ? remote.workerId.trim() : "";
	return workerId || "remote";
}

/**
 * @param {Row} row
 * @param {number} now
 * @returns {RowView}
 */
export function rowView(row, now) {
	const state = rowState(row);
	const summary = oneLine(normalizeGenericStatusText(state, row.state?.summary));
	const lastActivityAt = row.state?.lastActivityAt ?? row.meta.updatedAt ?? row.meta.createdAt;
	const worktree = row.meta.worktreeMode === "worktree";
	const isRemote = Boolean(row.meta.remote);
	const remoteHostLabel = formatRemoteHostLabel(row.meta.remote);
	const remotePath = isRemote && typeof row.meta.remote?.cwd === "string" && row.meta.remote.cwd.trim()
		? row.meta.remote.cwd.trim()
		: null;
	const remoteHomeDir = isRemote && typeof row.meta.remote?.homeDir === "string" && row.meta.remote.homeDir.trim()
		? row.meta.remote.homeDir.trim()
		: null;
	const folderPath = row.meta.repoCwd || row.meta.cwd;
	const folderName = baseName(folderPath) + (worktree ? "⌥" : "");
	const folderKey = isRemote
		? `remote:${row.meta.remote?.workerId || "remote"}:${normalizeFolderKey(folderPath)}`
		: normalizeFolderKey(folderPath);
	const place = isRemote && remoteHostLabel ? `${folderName} [${remoteHostLabel}]` : folderName;
	const lastVisitedAt = row.state?.lastVisitedAt ?? null;
	const lastAgentActivityAt = row.state?.lastAgentActivityAt ?? null;
	const refs = codeRefsBadge(row.codeRefs);
	// Host-lost display marker (issue #48 L4): host.json still claims "alive"
	// but the runner process is gone and the 1 Hz heartbeat went stale — the
	// crash path leaves exactly this fingerprint (no exit message, no
	// reconcile). Display-only; state.json is deliberately untouched.
	const host = row.host;
	const staleHost = Boolean(
		host &&
			host.state === "alive" &&
			!row.hostAlive &&
			typeof host.lastSeenAt === "number" &&
			now - host.lastSeenAt > STALE_HOST_MS,
	);
	return {
		id: row.meta.id,
		rowKey: row.meta.remote ? `remote:${row.meta.remote.workerId}:${row.meta.id}` : row.meta.id,
		name: row.meta.name,
		summary,
		age: relativeTime(lastActivityAt, now),
		place,
		folderKey,
		folderName,
		folderPath,
		pinned: Boolean(row.meta.pinned),
		state,
		alive: Boolean(row.alive),
		hostAlive: Boolean(row.hostAlive),
		staleHost,
		connectivityStale: row.stale === true,
		needsInput: state === "needs_input",
		hasError: state === "failed",
		worktree,
		isRemote,
		remoteHostLabel,
		remotePath,
		remoteHomeDir,
		remoteOrigin: row.meta.origin?.kind === "remote",
		unread: lastAgentActivityAt !== null && (lastVisitedAt === null || lastAgentActivityAt > lastVisitedAt),
		reviewReady: Boolean(row.state?.review?.ready),
		evidenceErrorCount: row.state?.review?.errorCount ?? 0,
		diagnosticStalled: Boolean(row.state?.diagnostics?.stalled),
		diagnosticErrorCount: row.state?.diagnostics?.errorCount ?? 0,
		followUpCount: row.state?.followUps?.queuedCount ?? 0,
		followUpPreview: row.state?.followUps?.lastQueuedPreview ?? null,
		steeringState: row.state?.steering?.status ?? "none",
		refsBadge: refs.refsBadge,
		refsLowConfidence: refs.refsLowConfidence,
		codeRefs: row.codeRefs ?? null,
		lastActivityAt,
		createdAt: row.meta.createdAt ?? 0,
	};
}

/**
 * Map a CodeRefsSummary to the inline badge strings shown on dashboard rows:
 * the winning issue and pr joined by a space, each prefixed with the provider
 * prefix stored on the summary; plus the low-confidence flag that makes the
 * dashboard dim the badge. Missing/garbage summaries yield an empty badge.
 * @param {import("./types.mjs").CodeRefsSummary|null|undefined} summary
 * @returns {{ refsBadge: string, refsLowConfidence: boolean }}
 */
function codeRefsBadge(summary) {
	if (!summary) return { refsBadge: "", refsLowConfidence: false };
	const issue = summary.issue;
	const pr = summary.pr;
	const parts = [];
	if (issue && Number.isFinite(issue.number)) parts.push(`${summary.issuePrefix ?? "#"}${issue.number}`);
	if (pr && Number.isFinite(pr.number)) parts.push(`${summary.prPrefix ?? "▸#"}${pr.number}`);
	return {
		refsBadge: parts.join(" "),
		refsLowConfidence: issue?.confidence === "low" || pr?.confidence === "low",
	};
}

/** @param {string} text */
function oneLine(text) {
	return String(text || "").replace(/\s+/g, " ").trim() || "—";
}

/**
 * Group rows by semantic state in GROUP_ORDER. Within a group: pinned first, then
 * creation order (oldest first) — the order is stable and never reshuffles on activity.
 * Empty groups are omitted.
 * @param {Row[]} rows
 * @param {number} now
 * @returns {Array<{ state: SemanticState, label: string, rows: RowView[] }>}
 */
export function groupRows(rows, now) {
	const views = rows.map((r) => rowView(r, now));
	/** @type {Array<{state: SemanticState, label: string, rows: RowView[]}>} */
	const groups = [];
	for (const state of GROUP_ORDER) {
		const inGroup = sortRowViews(views.filter((v) => v.state === state));
		if (inGroup.length > 0) groups.push({ state, label: GROUP_LABELS[state], rows: inGroup });
	}
	return groups;
}

/**
 * Group rows first by semantic state, then by repo/folder within that state.
 * `showFolders` is true only when a stage spans more than one folder, so a stage backed by
 * a single folder renders as a flat list (no redundant folder header).
 * @param {Row[]} rows
 * @param {number} now
 * @returns {Array<{ state: SemanticState, label: string, rowCount: number, showFolders: boolean, folders: Array<{ key: string, name: string, path: string, isRemote: boolean, remoteHostLabel: string|null, remotePath: string|null, remoteHomeDir: string|null, rows: RowView[], createdAt: number, pinned: boolean }> }>}
 */
export function groupRowsByFolder(rows, now) {
	const views = rows.map((r) => rowView(r, now));
	const groups = [];
	for (const state of GROUP_ORDER) {
		const inState = views.filter((v) => v.state === state);
		if (inState.length === 0) continue;
		const byFolder = new Map();
		for (const view of inState) {
			const key = view.folderKey;
			const existing = byFolder.get(key);
			if (existing) {
				existing.rows.push(view);
				if (!existing.remotePath && view.remotePath) existing.remotePath = view.remotePath;
				if (!existing.remoteHomeDir && view.remoteHomeDir) existing.remoteHomeDir = view.remoteHomeDir;
			} else {
				byFolder.set(key, {
					key,
					name: view.folderName,
					path: view.folderPath,
					isRemote: view.isRemote,
					remoteHostLabel: view.remoteHostLabel,
					remotePath: view.remotePath,
					remoteHomeDir: view.remoteHomeDir,
					rows: [view],
					createdAt: view.createdAt,
					pinned: view.pinned,
				});
			}
		}
		const folders = [...byFolder.values()].map((folder) => {
			folder.rows = sortRowViews(folder.rows);
			// Folder creation time = its first-created row, so folders keep a stable,
			// creation-ordered position and don't jump when any row inside gets busy.
			folder.createdAt = Math.min(...folder.rows.map((r) => r.createdAt));
			folder.pinned = folder.rows.some((r) => r.pinned);
			return folder;
		}).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.createdAt - b.createdAt || a.name.localeCompare(b.name));
		const showFolders = folders.length > 1;
		groups.push({ state, label: GROUP_LABELS[state], rowCount: inState.length, showFolders, folders });
	}
	return groups;
}

/**
 * Issue #147: the row the board should select after `id` is removed — the
 * next visible row in dashboard order, else the previous one, else null
 * (caller falls back to the existing orderedIds[0] clamp). Uses the same
 * groupRowsByFolder ordering as the dashboard's orderedIds.
 * @param {Row[]} rows
 * @param {string} id
 * @param {number} now
 * @returns {string | null}
 */
export function nextVisibleIdAfterRemoval(rows, id, now) {
	const ordered = groupRowsByFolder(rows, now).flatMap((g) => g.folders.flatMap((f) => f.rows.map((r) => r.id)));
	const idx = ordered.indexOf(id);
	if (idx === -1) return null;
	if (idx + 1 < ordered.length) return ordered[idx + 1];
	if (idx - 1 >= 0) return ordered[idx - 1];
	return null;
}

/**
 * Issue #254: the row the board should select after `removedIds` leave their
 * current positions. Mirrors the issue #147 delete semantics — the next visible
 * row after the anchor's slot, else the previous one, else null — but works on
 * the dashboard's already-filtered, already-folded order.
 * @param {readonly string[]} orderedIds visible row ids in board order
 * @param {Iterable<string>} removedIds ids that will leave their positions
 * @param {string} anchorId the id whose slot must be kept
 * @returns {{ neighborId: string | null, anchorIndex: number } | null} null when anchorId is not visible; anchorIndex indexes the pre-removal orderedIds order
 */
export function neighborAfterRemoval(orderedIds, removedIds, anchorId) {
	const anchorIndex = orderedIds.indexOf(anchorId);
	if (anchorIndex === -1) return null;
	const removed = removedIds instanceof Set ? removedIds : new Set(removedIds);
	for (let i = anchorIndex + 1; i < orderedIds.length; i += 1) {
		if (!removed.has(orderedIds[i])) return { neighborId: orderedIds[i], anchorIndex };
	}
	for (let i = anchorIndex - 1; i >= 0; i -= 1) {
		if (!removed.has(orderedIds[i])) return { neighborId: orderedIds[i], anchorIndex };
	}
	return { neighborId: null, anchorIndex };
}

/**
 * Stable row order: pinned first, then creation order (oldest first), then id.
 * Activity time deliberately does not participate, so rows never reshuffle while
 * sessions are running.
 * @param {RowView[]} views
 */
function sortRowViews(views) {
	return views.sort(
		(a, b) =>
			Number(b.pinned) - Number(a.pinned) ||
			a.createdAt - b.createdAt ||
			a.id.localeCompare(b.id),
	);
}

/** @param {string} path */
function normalizeFolderKey(path) {
	return String(path || "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

/**
 * Parse a filter query into a state filter + free-text terms.
 * Supports `s:<state>` (state prefix across canonical names, display labels, and
 * historical aliases), `pr:<number>` (exact PR reference),
 * `remote:true|false` / `local:true|false` (source filter),
 * and bare words (AND substring match).
 * @param {string} query
 * @returns {{ states: SemanticState[], unknownStates: string[], terms: string[], prNumber: number|null, reviewReady: boolean, diagStalled: boolean, evidenceError: boolean, queued: boolean, steering: string|null, remote: boolean|null, sourceConflict: boolean }}
 */
export function parseFilter(query) {
	/** @type {Set<SemanticState>} */
	const states = new Set();
	/** @type {string[]} */
	const unknownStates = [];
	/** @type {string[]} */
	const terms = [];
	let reviewReady = false;
	let prNumber = null;
	let diagStalled = false;
	let evidenceError = false;
	let queued = false;
	let steering = null;
	let requireRemote = false;
	let requireLocal = false;
	for (const tok of String(query || "").trim().split(/\s+/).filter(Boolean)) {
		const m = /^s:(.+)$/i.exec(tok);
		if (m) {
			const want = normalizeStateToken(m[1]);
			let matched = false;
			if (want) {
				for (const s of SEMANTIC_STATES) {
					const aliases = [s, GROUP_LABELS[s], ...(GENERIC_STATUS_TEXT[s] ?? [])];
					if (aliases.some((alias) => matchesStateToken(alias, want))) {
						states.add(s);
						matched = true;
					}
				}
			}
			if (!matched) unknownStates.push(m[1]);
		} else if (/^pr:(?:#|!)?[1-9]\d*$/i.test(tok) && Number.isSafeInteger(Number(tok.replace(/^pr:(?:#|!)?/i, "")))) {
			prNumber = Number(tok.replace(/^pr:(?:#|!)?/i, ""));
		} else if (/^review:ready$/i.test(tok)) {
			reviewReady = true;
		} else if (/^diag:stalled$/i.test(tok)) {
			diagStalled = true;
		} else if (/^evidence:error$/i.test(tok)) {
			evidenceError = true;
		} else if (/^queued:(true|yes|1)$/i.test(tok)) {
			queued = true;
		} else if (/^steer:/i.test(tok)) {
			steering = normalizeStateToken(tok.replace(/^steer:/i, ""));
		} else if (/^remote:(true|yes|1)$/i.test(tok) || /^local:(false|no|0)$/i.test(tok)) {
			requireRemote = true;
		} else if (/^remote:(false|no|0)$/i.test(tok) || /^local:(true|yes|1)$/i.test(tok)) {
			requireLocal = true;
		} else {
			terms.push(tok.toLowerCase());
		}
	}
	const sourceConflict = requireRemote && requireLocal;
	const remote = sourceConflict ? null : (requireRemote ? true : (requireLocal ? false : null));
	return { states: [...states], unknownStates, terms, prNumber, reviewReady, diagStalled, evidenceError, queued, steering, remote, sourceConflict };
}

/** @param {string} value */
function normalizeStateToken(value) {
	return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** @param {string} alias @param {string} want */
function matchesStateToken(alias, want) {
	if (!want) return false;
	const normalized = normalizeStateToken(alias);
	return normalized === want || normalized.startsWith(want);
}

/** @param {string} query @returns {boolean} whether the text is a filter expression. */
export function isFilterQuery(query) {
	return /(^|\s)(s:|pr:|review:|diag:|evidence:|queued:|steer:|remote:|local:)/i.test(query || "");
}

/**
 * Filter rows by a query string.
 * @param {Row[]} rows
 * @param {string} query
 * @returns {Row[]}
 */
export function filterRows(rows, query) {
	const { states, unknownStates, terms, prNumber, reviewReady, diagStalled, evidenceError, queued, steering, remote, sourceConflict } = parseFilter(query);
	if (sourceConflict || unknownStates.length > 0) return [];
	if (states.length === 0 && terms.length === 0 && prNumber === null && !reviewReady && !diagStalled && !evidenceError && !queued && !steering && remote === null) return rows;
	return rows.filter((row) => {
		if (states.length > 0 && !states.includes(rowState(row))) return false;
		if (remote === true && !row.meta.remote) return false;
		if (remote === false && row.meta.remote) return false;
		const prRefs = [row.codeRefs?.pr, ...(row.codeRefs?.allRefs ?? [])];
		if (prNumber !== null && !prRefs.some((ref) => ref?.kind === "pr" && ref.number === prNumber)) return false;
		if (reviewReady && !row.state?.review?.ready) return false;
		if (diagStalled && !row.state?.diagnostics?.stalled) return false;
		if (evidenceError && (row.state?.review?.errorCount ?? 0) <= 0) return false;
		if (queued && (row.state?.followUps?.queuedCount ?? 0) <= 0) return false;
		if (steering && normalizeStateToken(row.state?.steering?.status ?? "none") !== steering) return false;
		if (terms.length === 0) return true;
		// Search the bounded, persisted PR refs already displayed by the board.
		// A partial number ("2", "22", "227") narrows results as it is typed;
		// issue refs stay distinct and the session transcript is not scanned.
		const prText = prRefs
			.filter((ref) => ref?.kind === "pr" && Number.isSafeInteger(ref.number))
			.map((ref) => `PR #${ref.number} !${ref.number}`)
			.join(" ");
		const hay = [
			row.meta.name,
			row.state?.summary ?? "",
			row.meta.repoCwd,
			row.meta.cwd,
			row.meta.remote?.cwd ?? "",
			row.meta.remote?.hostLabel ?? "",
			row.meta.remote?.workerId ?? "",
			prText,
		]
			.join(" ")
			.toLowerCase();
		return terms.every((t) => hay.includes(t));
	});
}
