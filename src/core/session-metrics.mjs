/**
 * Per-task time metrics derivation (issue #319, Phase 1 — pure read-only core
 * plus a thin mtime+size structural cache shell).
 *
 * All session branch traversal goes through `parseSessionEntries` +
 * `activeBranchEntries` (`src/core/session-entries.mjs`), which is the single
 * source of branch semantics across agent-board.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { activeBranchEntries, contentText, parseSessionEntries } from "./session-entries.mjs";

const DISPATCH_WINDOW_MS = 60_000;
const PLAN_APPROVAL_PREFIX = "The user approved the plan below. Implement it now.";
const EXTENSION_USER_PREFIX_RE = /^(?:\[(?:heartbeat|system|recap|auto)\]|<system-notification>)/i;
const PLAN_APPROVAL_DEDUP_WINDOW_MS = 120_000;
const DEFAULT_MAX_CACHE_ENTRIES = 64;

const NON_HUMAN_ORIGINS = new Set(["dispatch", "drained_follow_up", "follow_up", "auto", "plan_approval", "extension", "heartbeat", "system"]);
const HUMAN_ORIGINS = new Set(["human", "reply", "plan", "plan_change"]);
const STEERING_UI_ACTIONS = new Set(["approve_plan", "request_plan_changes"]);

/**
 * @typedef {"human"|"dispatch"|"drained_follow_up"|"plan_approval"|"extension"} UserMessageOrigin
 */

/**
 * @typedef {Object} MetricBranchEvent
 * @property {number} ts
 * @property {"user"|"assistant"|"toolResult"|"compaction"|"custom_message"} kind
 * @property {UserMessageOrigin} [userOrigin]
 * @property {boolean} [expectsContinuation]
 */

/**
 * Cached active-branch summary independent of `now` / `windowEnd`, so open
 * rows can re-project on every poll tick in O(events) without re-reading or
 * re-parsing the session JSONL file.
 * @typedef {Object} SessionMetricsStructure
 * @property {MetricBranchEvent[]} events
 * @property {number[]} steeringActions
 * @property {boolean} hadPreCreatedEntries
 * @property {boolean} originApproximate
 * @property {number|null} firstEventTs
 */

/**
 * Derived per-task time metrics (Phase 1 wall-clock Option A).
 * @typedef {Object} TaskTimeMetrics
 * @property {number} lifetimeMs
 * @property {number} agentMs
 * @property {number} interRoundWaitMs
 * @property {number} holdingMs
 * @property {number} agentShare
 * @property {number} humanMessages
 * @property {number} humanRuns
 * @property {number} uiActions
 * @property {number} modelTurns
 * @property {number} roundIntervals
 * @property {boolean} openEnded
 * @property {boolean} approximate
 * @property {boolean} archiveTimeApproximate
 * @property {boolean} originApproximate
 * @property {boolean} h3Approximate
 */

/**
 * Service/cache return envelope for a single view's time metrics.
 * @typedef {{ ok: true, available: true, metrics: TaskTimeMetrics, cached?: boolean } | { ok: true, available: false, reason: string } | { ok: false, error: string }} TaskTimeMetricsResult
 */

/**
 * Extract epoch milliseconds from a Pi session entry (entry.timestamp ISO
 * string preferred, falling back to entry.message.timestamp).
 * @param {any} entry
 * @returns {number|null}
 */
export function entryTimestampMs(entry) {
	if (!entry || typeof entry !== "object") return null;
	const direct = parseTimestamp(entry.timestamp);
	if (direct !== null) return direct;
	return parseTimestamp(entry.message?.timestamp);
}

/**
 * @param {unknown} raw
 * @returns {number|null}
 */
function parseTimestamp(raw) {
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const parsed = Date.parse(trimmed);
		if (Number.isFinite(parsed)) return parsed;
	}
	return null;
}

/** @param {string} text @returns {string} */
function normalizeMatchText(text) {
	return String(text || "").replace(/\s+/g, " ").trim();
}

/**
 * Decide whether an assistant message expects agent continuation (pending tool
 * calls or retryable error) rather than having settled idle.
 * @param {any} message
 * @returns {boolean}
 */
function assistantExpectsContinuation(message) {
	const stopReason = typeof message?.stopReason === "string" ? message.stopReason : "";
	if (stopReason === "toolUse" || stopReason === "error") return true;
	if (stopReason === "stop" || stopReason === "length" || stopReason === "aborted") return false;
	const content = message?.content;
	if (Array.isArray(content)) {
		return content.some((block) => block && block.type === "toolCall");
	}
	return false;
}

/**
 * Build a FIFO pool of drained follow-up texts for 1-to-1 matching against
 * session user entries in Phase 1.
 * @param {Array<{ kind?: string, text?: string, status?: string, source?: string }>|null|undefined} followUps
 * @returns {Array<{ text: string, kind: string }>}
 */
function buildDrainedFollowUpPool(followUps) {
	if (!Array.isArray(followUps) || followUps.length === 0) return [];
	/** @type {Array<{ text: string, kind: string }>} */
	const pool = [];
	for (const item of followUps) {
		if (!item || typeof item !== "object") continue;
		if (item.status !== "claimed" && item.status !== "completed") continue;
		const text = normalizeMatchText(item.text || "");
		if (!text) continue;
		pool.push({ text, kind: String(item.kind || "reply") });
	}
	return pool;
}

/**
 * Classify a `role === "user"` entry into human vs non-human origin.
 * Returns `{ origin, heuristic }` where `heuristic` is true whenever Phase 1
 * lacked an explicit persisted origin tag.
 * @param {any} entry
 * @param {number} ts
 * @param {{
 *   isFirstUserInWindow: boolean,
 *   hadPreCreatedEntries: boolean,
 *   createdAt: number|null,
 *   dispatchRunPresent: boolean,
 *   treatFirstUserAsDispatch: boolean,
 *   drainedPool: Array<{ text: string, kind: string }>,
 * }} ctx
 * @returns {{ origin: UserMessageOrigin, heuristic: boolean }}
 */
function classifyUserEntry(entry, ts, ctx) {
	const explicitRaw = entry.origin ?? entry.metadata?.origin ?? entry.message?.origin;
	if (typeof explicitRaw === "string" && explicitRaw.trim()) {
		const normalized = explicitRaw.trim().toLowerCase();
		if (HUMAN_ORIGINS.has(normalized)) return { origin: "human", heuristic: false };
		if (NON_HUMAN_ORIGINS.has(normalized)) {
			if (normalized === "dispatch") return { origin: "dispatch", heuristic: false };
			if (normalized === "plan_approval") return { origin: "plan_approval", heuristic: false };
			if (normalized === "extension" || normalized === "heartbeat" || normalized === "system") return { origin: "extension", heuristic: false };
			return { origin: "drained_follow_up", heuristic: false };
		}
	}

	const text = contentText(entry.message?.content);
	if (text.startsWith(PLAN_APPROVAL_PREFIX)) {
		return { origin: "plan_approval", heuristic: false };
	}

	const normalizedText = normalizeMatchText(text);
	if (normalizedText && ctx.drainedPool.length > 0) {
		const matchIdx = ctx.drainedPool.findIndex((item) => item.text === normalizedText);
		if (matchIdx >= 0) {
			const [matched] = ctx.drainedPool.splice(matchIdx, 1);
			return {
				origin: matched.kind === "plan_approval" ? "plan_approval" : "drained_follow_up",
				heuristic: false,
			};
		}
	}

	if (EXTENSION_USER_PREFIX_RE.test(text)) {
		return { origin: "extension", heuristic: false };
	}

	if (ctx.isFirstUserInWindow && !ctx.hadPreCreatedEntries) {
		if (ctx.dispatchRunPresent) {
			return { origin: "dispatch", heuristic: false };
		}
		if (ctx.treatFirstUserAsDispatch && ctx.createdAt !== null && ts >= ctx.createdAt && ts - ctx.createdAt <= DISPATCH_WINDOW_MS) {
			return { origin: "dispatch", heuristic: true };
		}
	}

	return { origin: "human", heuristic: true };
}

/**
 * Pure structural extraction over raw Pi session JSONL text.
 * Uses `parseSessionEntries` + `activeBranchEntries`, drops epilogue/non-conversational
 * entries, clips pre-`createdAt` history for adopted/forked sessions, and returns a
 * compact `now`-independent structure suitable for mtime+size caching.
 *
 * @param {string} sessionText
 * @param {{
 *   createdAt?: number|null,
 *   steeringHistory?: Array<{ at?: number, action?: string }>|null,
 *   followUps?: Array<{ kind?: string, text?: string, status?: string, source?: string }>|null,
 *   dispatchRunPresent?: boolean,
 *   treatFirstUserAsDispatch?: boolean,
 * }} [opts]
 * @returns {SessionMetricsStructure}
 */
export function parseSessionMetricsStructure(sessionText, opts = {}) {
	const { entries, byId } = parseSessionEntries(sessionText);
	const branch = activeBranchEntries(entries, byId);
	const createdAt = typeof opts.createdAt === "number" && Number.isFinite(opts.createdAt) ? opts.createdAt : null;
	const treatFirstUserAsDispatch = opts.treatFirstUserAsDispatch !== false;
	const dispatchRunPresent = Boolean(opts.dispatchRunPresent);
	const drainedPool = buildDrainedFollowUpPool(opts.followUps);

	/** @type {MetricBranchEvent[]} */
	const events = [];
	let hadPreCreatedEntries = false;
	let originApproximate = false;
	let seenFirstUserInWindow = false;
	/** @type {number|null} */
	let firstEventTs = null;

	for (const entry of branch) {
		const ts = entryTimestampMs(entry);
		if (ts === null) continue;

		if (entry.type === "message") {
			const role = entry.message?.role;
			if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
			if (createdAt !== null && ts < createdAt) {
				hadPreCreatedEntries = true;
				continue;
			}
			if (firstEventTs === null) firstEventTs = ts;
			if (role === "user") {
				const isFirstUserInWindow = !seenFirstUserInWindow;
				seenFirstUserInWindow = true;
				const { origin, heuristic } = classifyUserEntry(entry, ts, {
					isFirstUserInWindow,
					hadPreCreatedEntries,
					createdAt,
					dispatchRunPresent,
					treatFirstUserAsDispatch,
					drainedPool,
				});
				if (heuristic) originApproximate = true;
				events.push({ ts, kind: "user", userOrigin: origin });
			} else if (role === "assistant") {
				events.push({ ts, kind: "assistant", expectsContinuation: assistantExpectsContinuation(entry.message) });
			} else {
				events.push({ ts, kind: "toolResult" });
			}
			continue;
		}

		if (entry.type === "compaction") {
			if (createdAt !== null && ts < createdAt) {
				hadPreCreatedEntries = true;
				continue;
			}
			if (firstEventTs === null) firstEventTs = ts;
			events.push({ ts, kind: "compaction" });
			continue;
		}

		if (entry.type === "custom_message") {
			if (createdAt !== null && ts < createdAt) {
				hadPreCreatedEntries = true;
				continue;
			}
			if (firstEventTs === null) firstEventTs = ts;
			events.push({ ts, kind: "custom_message" });
		}
		// All other entry types (session_info, custom/*, model_change,
		// thinking_level_change, branch_summary, label, etc.) are epilogue or
		// metadata writes and are deliberately ignored.
	}

	/** @type {number[]} */
	const steeringActions = [];
	if (Array.isArray(opts.steeringHistory)) {
		for (const item of opts.steeringHistory) {
			if (!item || typeof item !== "object") continue;
			if (!STEERING_UI_ACTIONS.has(String(item.action || ""))) continue;
			const at = parseTimestamp(item.at);
			if (at === null) continue;
			if (createdAt !== null && at < createdAt) continue;
			steeringActions.push(at);
		}
		steeringActions.sort((a, b) => a - b);
	}

	return {
		events,
		steeringActions,
		hadPreCreatedEntries,
		originApproximate,
		firstEventTs,
	};
}

/**
 * Count deduplicated H3 UI actions within `[windowStart, windowEnd]`.
 * Pairs session-level `plan_approval` prompts with nearby `steering.json`
 * `approve_plan` transitions so the same approval is never double-counted.
 * @param {number[]} steeringActions
 * @param {number[]} planApprovalMsgs
 * @param {number} windowStart
 * @param {number} windowEnd
 * @returns {number}
 */
function countUiActions(steeringActions, planApprovalMsgs, windowStart, windowEnd) {
	const inWindowSteering = steeringActions.filter((at) => at >= windowStart && at <= windowEnd);
	if (planApprovalMsgs.length === 0) return inWindowSteering.length;
	const used = new Array(inWindowSteering.length).fill(false);
	let extraFromMessages = 0;
	for (const msgTs of planApprovalMsgs) {
		let matched = false;
		for (let i = 0; i < inWindowSteering.length; i++) {
			if (used[i]) continue;
			if (Math.abs(inWindowSteering[i] - msgTs) <= PLAN_APPROVAL_DEDUP_WINDOW_MS) {
				used[i] = true;
				matched = true;
				break;
			}
		}
		if (!matched) extraFromMessages += 1;
	}
	return inWindowSteering.length + extraFromMessages;
}

/**
 * Pure O(events) projection of a parsed `SessionMetricsStructure` onto a concrete
 * `[windowStart, windowEnd]` task lifetime window.
 *
 * Guarantees the non-negative partition identity:
 *   `lifetimeMs === agentMs + interRoundWaitMs + holdingMs`
 *
 * @param {SessionMetricsStructure} structure
 * @param {{
 *   createdAt?: number|null,
 *   archived?: boolean,
 *   archivedAt?: number|null,
 *   updatedAt?: number|null,
 *   now?: number,
 *   isRunning?: boolean,
 *   archivedWhileRunning?: boolean,
 * }} [opts]
 * @returns {TaskTimeMetrics}
 */
export function projectTaskTimeMetrics(structure, opts = {}) {
	const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
	const archived = Boolean(opts.archived);
	const openEnded = !archived;
	const hasCreatedAt = typeof opts.createdAt === "number" && Number.isFinite(opts.createdAt);
	const windowStart = hasCreatedAt ? /** @type {number} */ (opts.createdAt) : (structure.firstEventTs ?? now);

	const hasExactArchivedAt = typeof opts.archivedAt === "number" && Number.isFinite(opts.archivedAt);
	const hasUpdatedAt = typeof opts.updatedAt === "number" && Number.isFinite(opts.updatedAt);
	const archiveTimeApproximate = archived && !hasExactArchivedAt;
	const rawWindowEnd = archived
		? (hasExactArchivedAt ? /** @type {number} */ (opts.archivedAt) : (hasUpdatedAt ? /** @type {number} */ (opts.updatedAt) : now))
		: now;
	const windowEnd = Math.max(windowStart, rawWindowEnd);
	const lifetimeMs = Math.max(0, Math.round(windowEnd - windowStart));

	/** @type {Array<{ start: number, end: number }>} */
	const rawIntervals = [];
	/** @type {{ start: number, lastActivity: number, expectsContinuation: boolean }|null} */
	let active = null;
	/** @type {number|null} */
	let pendingCustomStart = null;
	let humanMessages = 0;
	let humanRuns = 0;
	let modelTurns = 0;
	/** @type {number[]} */
	const planApprovalMsgs = [];
	let sawPostWindowContinuation = false;

	for (const ev of structure.events) {
		if (ev.ts < windowStart) continue;
		if (ev.ts > windowEnd) {
			if (active !== null && active.expectsContinuation) {
				if (ev.kind === "assistant" || ev.kind === "toolResult" || ev.kind === "compaction") {
					sawPostWindowContinuation = true;
				}
			}
			break;
		}

		if (ev.kind === "user") {
			pendingCustomStart = null;
			const isHuman = ev.userOrigin === "human";
			if (ev.userOrigin === "plan_approval") planApprovalMsgs.push(ev.ts);

			if (active !== null && active.expectsContinuation) {
				// Mid-run steering: stays in the same round, does not split the agent
				// interval, increments H1 but leaves H2 unchanged.
				active.lastActivity = Math.max(active.lastActivity, ev.ts);
				active.expectsContinuation = true;
				if (isHuman) humanMessages += 1;
			} else {
				if (active !== null) {
					rawIntervals.push({ start: active.start, end: active.lastActivity });
				}
				active = { start: ev.ts, lastActivity: ev.ts, expectsContinuation: true };
				if (isHuman) {
					humanMessages += 1;
					humanRuns += 1;
				}
			}
			continue;
		}

		if (ev.kind === "custom_message") {
			if (active !== null && active.expectsContinuation) {
				active.lastActivity = Math.max(active.lastActivity, ev.ts);
			} else if (pendingCustomStart === null) {
				pendingCustomStart = ev.ts;
			}
			continue;
		}

		if (ev.kind === "assistant") {
			modelTurns += 1;
			if (pendingCustomStart !== null) {
				if (active !== null) {
					rawIntervals.push({ start: active.start, end: active.lastActivity });
				}
				active = {
					start: pendingCustomStart,
					lastActivity: Math.max(pendingCustomStart, ev.ts),
					expectsContinuation: Boolean(ev.expectsContinuation),
				};
				pendingCustomStart = null;
			} else if (active !== null) {
				active.lastActivity = Math.max(active.lastActivity, ev.ts);
				active.expectsContinuation = Boolean(ev.expectsContinuation);
			} else {
				active = {
					start: ev.ts,
					lastActivity: ev.ts,
					expectsContinuation: Boolean(ev.expectsContinuation),
				};
			}
			continue;
		}

		if (ev.kind === "toolResult") {
			if (pendingCustomStart !== null) {
				if (active !== null) {
					rawIntervals.push({ start: active.start, end: active.lastActivity });
				}
				active = {
					start: pendingCustomStart,
					lastActivity: Math.max(pendingCustomStart, ev.ts),
					expectsContinuation: true,
				};
				pendingCustomStart = null;
			} else if (active !== null) {
				active.lastActivity = Math.max(active.lastActivity, ev.ts);
				active.expectsContinuation = true;
			} else {
				active = { start: ev.ts, lastActivity: ev.ts, expectsContinuation: true };
			}
			continue;
		}

		if (ev.kind === "compaction") {
			if (active !== null) {
				active.lastActivity = Math.max(active.lastActivity, ev.ts);
				active.expectsContinuation = true;
			} else if (pendingCustomStart !== null) {
				active = {
					start: pendingCustomStart,
					lastActivity: Math.max(pendingCustomStart, ev.ts),
					expectsContinuation: true,
				};
				pendingCustomStart = null;
			}
		}
	}

	if (active !== null) {
		const stillRunningAtEnd =
			active.expectsContinuation &&
			((openEnded && Boolean(opts.isRunning)) ||
				Boolean(opts.archivedWhileRunning) ||
				sawPostWindowContinuation);
		const endTs = stillRunningAtEnd ? windowEnd : Math.min(active.lastActivity, windowEnd);
		rawIntervals.push({ start: active.start, end: Math.max(active.start, endTs) });
	}

	// Clip to [windowStart, windowEnd], sort, and merge overlapping or contiguous intervals.
	const clipped = rawIntervals
		.map((iv) => ({
			start: Math.max(windowStart, iv.start),
			end: Math.min(windowEnd, Math.max(iv.start, iv.end)),
		}))
		.filter((iv) => iv.end >= iv.start)
		.sort((a, b) => a.start - b.start || a.end - b.end);

	/** @type {Array<{ start: number, end: number }>} */
	const merged = [];
	for (const iv of clipped) {
		const prev = merged[merged.length - 1];
		if (prev && iv.start <= prev.end) {
			prev.end = Math.max(prev.end, iv.end);
		} else {
			merged.push({ start: iv.start, end: iv.end });
		}
	}

	let agentMs = 0;
	let interRoundWaitMs = 0;
	let holdingMs = 0;

	if (merged.length === 0) {
		interRoundWaitMs = lifetimeMs;
	} else {
		const rawAgent = merged.reduce((sum, iv) => sum + Math.max(0, iv.end - iv.start), 0);
		let rawInterWait = Math.max(0, merged[0].start - windowStart);
		for (let i = 0; i < merged.length - 1; i++) {
			rawInterWait += Math.max(0, merged[i + 1].start - merged[i].end);
		}
		// Keep exact integer partition sum === lifetimeMs even with fractional ms inputs.
		agentMs = Math.min(lifetimeMs, Math.max(0, Math.round(rawAgent)));
		interRoundWaitMs = Math.min(lifetimeMs - agentMs, Math.max(0, Math.round(rawInterWait)));
		holdingMs = Math.max(0, lifetimeMs - agentMs - interRoundWaitMs);
	}

	const uiActions = countUiActions(structure.steeringActions, planApprovalMsgs, windowStart, windowEnd);
	const originApproximate = structure.originApproximate;
	const h3Approximate = true;
	const approximate = !hasCreatedAt || archiveTimeApproximate || originApproximate || h3Approximate;
	const agentShare = lifetimeMs > 0 ? agentMs / lifetimeMs : 0;

	return {
		lifetimeMs,
		agentMs,
		interRoundWaitMs,
		holdingMs,
		agentShare,
		humanMessages,
		humanRuns,
		uiActions,
		modelTurns,
		roundIntervals: merged.length,
		openEnded,
		approximate,
		archiveTimeApproximate,
		originApproximate,
		h3Approximate,
	};
}

/**
 * Convenience single-call pure derivation from raw session JSONL text + view context.
 * @param {string} sessionText
 * @param {{
 *   createdAt?: number|null,
 *   archived?: boolean,
 *   archivedAt?: number|null,
 *   updatedAt?: number|null,
 *   now?: number,
 *   isRunning?: boolean,
 *   archivedWhileRunning?: boolean,
 *   steeringHistory?: Array<{ at?: number, action?: string }>|null,
 *   followUps?: Array<{ kind?: string, text?: string, status?: string, source?: string }>|null,
 *   dispatchRunPresent?: boolean,
 *   treatFirstUserAsDispatch?: boolean,
 * }} [opts]
 * @returns {TaskTimeMetrics}
 */
export function deriveTaskTimeMetrics(sessionText, opts = {}) {
	const structure = parseSessionMetricsStructure(sessionText, opts);
	return projectTaskTimeMetrics(structure, opts);
}

// ---- Pure formatting helpers ----------------------------------------------

/**
 * Format a duration in milliseconds into a compact human-readable string,
 * e.g. "0s", "45s", "18m 12s", "2h 15m", "3d 4h".
 * @param {number} ms
 * @returns {string}
 */
export function formatDurationMs(ms) {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
	const totalSec = Math.max(0, Math.round(ms / 1000));
	if (totalSec < 60) return `${totalSec}s`;
	const totalMin = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	if (totalMin < 60) return sec > 0 ? `${totalMin}m ${sec}s` : `${totalMin}m`;
	const totalHr = Math.floor(totalMin / 60);
	const min = totalMin % 60;
	if (totalHr < 24) return min > 0 ? `${totalHr}h ${min}m` : `${totalHr}h`;
	const days = Math.floor(totalHr / 24);
	const hr = totalHr % 24;
	return hr > 0 ? `${days}d ${hr}h` : `${days}d`;
}

/**
 * Format percentage share of agent time relative to lifetime.
 * @param {number} share
 * @returns {string}
 */
function formatPercent(share) {
	if (typeof share !== "number" || !Number.isFinite(share) || share <= 0) return "0%";
	const pct = share * 100;
	if (pct < 1) return `${pct.toFixed(1)}%`;
	return `${Math.round(pct)}%`;
}

/**
 * Build status qualifiers for the Time metrics header, e.g. "approx · open".
 * @param {TaskTimeMetrics} metrics
 * @param {{ long?: boolean }} [opts]
 * @returns {string}
 */
export function formatMetricsQualifiers(metrics, opts = {}) {
	const tags = [];
	if (metrics.approximate) tags.push(opts.long ? "approximate" : "approx");
	if (metrics.openEnded) tags.push(opts.long ? "open-ended" : "open");
	return tags.length > 0 ? ` (${tags.join(" · ")})` : "";
}

/**
 * Format compact 2-line Time metrics block for dashboard `peek` view.
 * @param {TaskTimeMetrics} metrics
 * @returns {{ heading: string, lines: string[] }}
 */
export function formatPeekTimeMetrics(metrics) {
	const heading = `Time metrics${formatMetricsQualifiers(metrics)}`;
	const line1 = `Lifetime ${formatDurationMs(metrics.lifetimeMs)} · Agent ${formatDurationMs(metrics.agentMs)} (${formatPercent(metrics.agentShare)}) · Wait ${formatDurationMs(metrics.interRoundWaitMs)} · Hold ${formatDurationMs(metrics.holdingMs)}`;
	const line2 = `Interactions: ${metrics.humanMessages} msgs (H1) · ${metrics.humanRuns} rounds (H2) · ${metrics.uiActions} UI (H3) · ${metrics.modelTurns} turns`;
	return { heading, lines: [line1, line2] };
}

/**
 * Format full breakdown lines for dashboard `evidence` panel.
 * @param {TaskTimeMetrics} metrics
 * @returns {string[]}
 */
export function formatEvidenceTimeMetrics(metrics) {
	const lines = [
		`Time metrics${formatMetricsQualifiers(metrics, { long: true })}`,
		`  Lifetime: ${formatDurationMs(metrics.lifetimeMs)}${metrics.openEnded ? " (open — measured to now)" : metrics.archiveTimeApproximate ? " (archive time approx)" : ""}`,
		`  Agent work: ${formatDurationMs(metrics.agentMs)} (${formatPercent(metrics.agentShare)} of lifetime · ${metrics.roundIntervals} ${metrics.roundIntervals === 1 ? "interval" : "intervals"})`,
		`  Inter-round wait: ${formatDurationMs(metrics.interRoundWaitMs)}`,
		`  Post-completion holding: ${formatDurationMs(metrics.holdingMs)}`,
		`  Interactions: ${metrics.humanMessages} human msgs (H1) · ${metrics.humanRuns} human rounds (H2) · ${metrics.uiActions} UI actions (H3)`,
		`  Model turns: ${metrics.modelTurns}`,
	];
	if (metrics.approximate) {
		const reasons = [];
		if (metrics.originApproximate) reasons.push("prompt origin");
		if (metrics.archiveTimeApproximate) reasons.push("archive time");
		if (metrics.h3Approximate) reasons.push("UI actions");
		lines.push(`  Note: ${reasons.join(", ")} derived approximately (Phase 1 read-only)`);
	}
	return lines;
}

// ---- Thin I/O + mtime/size structural cache shell -------------------------

/**
 * @param {string|null|undefined} filePath
 * @param {(path: string) => import("node:fs").Stats} statFn
 * @returns {string|null}
 */
function safeFileFingerprint(filePath, statFn) {
	if (!filePath) return null;
	try {
		const st = statFn(filePath);
		return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
	} catch {
		return null;
	}
}

/**
 * Create a bounded in-memory structural cache for per-task session metrics.
 * Keyed by viewId + session/steering/follow-up file fingerprints (`statSync`),
 * so repeated queries for an unchanged file (including advancing `now` on open
 * rows during 700ms dashboard poll ticks) perform zero disk reads and zero JSON
 * parsing.
 *
 * @param {{
 *   maxEntries?: number,
 *   statSync?: typeof statSync,
 *   readFileSync?: typeof readFileSync,
 *   existsSync?: typeof existsSync,
 * }} [deps]
 */
export function createTaskTimeMetricsCache(deps = {}) {
	const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES));
	const statFn = deps.statSync ?? statSync;
	const readFn = deps.readFileSync ?? readFileSync;
	const existsFn = deps.existsSync ?? existsSync;

	/** @type {Map<string, { fingerprint: string, structure: SessionMetricsStructure }>} */
	const cache = new Map();
	let hits = 0;
	let misses = 0;

	/**
	 * @param {string|null|undefined} filePath
	 * @returns {any}
	 */
	function readJsonQuiet(filePath) {
		if (!filePath || !existsFn(filePath)) return null;
		try {
			return JSON.parse(String(readFn(filePath, "utf8")));
		} catch {
			return null;
		}
	}

	/**
	 * Compute or retrieve cached time metrics for one task row.
	 * @param {{
	 *   viewId: string,
	 *   sessionFile: string|null|undefined,
	 *   createdAt?: number|null,
	 *   archived?: boolean,
	 *   archivedAt?: number|null,
	 *   updatedAt?: number|null,
	 *   isRunning?: boolean,
	 *   archivedWhileRunning?: boolean,
	 *   steeringPath?: string|null,
	 *   followUpQueuePath?: string|null,
	 *   dispatchRunPresent?: boolean,
	 *   now?: number,
	 * }} input
	 * @returns {TaskTimeMetricsResult}
	 */
	function get(input) {
		const sessionFile = input.sessionFile;
		if (!sessionFile) {
			return { ok: true, available: false, reason: "Session file not created yet." };
		}
		const sessionFp = safeFileFingerprint(sessionFile, statFn);
		if (sessionFp === null) {
			cache.delete(input.viewId);
			return { ok: true, available: false, reason: "Session file not created yet." };
		}
		const steeringFp = safeFileFingerprint(input.steeringPath, statFn) ?? "-";
		const followUpFp = safeFileFingerprint(input.followUpQueuePath, statFn) ?? "-";
		const createdKey = Number.isFinite(input.createdAt) ? String(input.createdAt) : "-";
		const dispatchKey = input.dispatchRunPresent ? "1" : "0";
		const fingerprint = `${sessionFile}|${sessionFp}|${steeringFp}|${followUpFp}|${createdKey}|${dispatchKey}`;

		const cached = cache.get(input.viewId);
		/** @type {SessionMetricsStructure} */
		let structure;
		let fromCache = false;
		if (cached && cached.fingerprint === fingerprint) {
			structure = cached.structure;
			hits += 1;
			fromCache = true;
			// Refresh insertion order for LRU eviction.
			cache.delete(input.viewId);
			cache.set(input.viewId, cached);
		} else {
			misses += 1;
			let sessionText;
			try {
				sessionText = String(readFn(sessionFile, "utf8"));
			} catch (err) {
				cache.delete(input.viewId);
				return {
					ok: true,
					available: false,
					reason: `Couldn't read session: ${err instanceof Error ? err.message : String(err)}`,
				};
			}
			const steering = readJsonQuiet(input.steeringPath);
			const followUpQueue = readJsonQuiet(input.followUpQueuePath);
			structure = parseSessionMetricsStructure(sessionText, {
				createdAt: input.createdAt,
				steeringHistory: Array.isArray(steering?.history) ? steering.history : null,
				followUps: Array.isArray(followUpQueue?.items) ? followUpQueue.items : null,
				dispatchRunPresent: Boolean(input.dispatchRunPresent),
			});
			if (cache.size >= maxEntries && !cache.has(input.viewId)) {
				const oldest = cache.keys().next().value;
				if (oldest !== undefined) cache.delete(oldest);
			}
			cache.set(input.viewId, { fingerprint, structure });
		}

		const metrics = projectTaskTimeMetrics(structure, {
			createdAt: input.createdAt,
			archived: input.archived,
			archivedAt: input.archivedAt,
			updatedAt: input.updatedAt,
			now: input.now,
			isRunning: input.isRunning,
			archivedWhileRunning: Boolean(input.archivedWhileRunning),
		});
		return { ok: true, available: true, metrics, cached: fromCache };
	}

	return {
		get,
		clear() {
			cache.clear();
		},
		stats() {
			return { size: cache.size, hits, misses };
		},
	};
}
