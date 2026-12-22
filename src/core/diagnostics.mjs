/** Diagnostics JSONL helpers for Agent Board rows. */
import { statSync } from "node:fs";
import { atomicWrite, appendJsonl, readJsonl, readJsonlTail } from "./atomic.mjs";
import * as P from "./paths.mjs";

const SECRET_KEY_RE = /token|secret|password|authorization|api[_-]?key/i;
const MAX_DIAGNOSTIC_SUMMARY_CACHE = 1024;

/**
 * Bounded per-file cache of summarized diagnostics keyed by file fingerprint
 * (`dev:ino:mtimeMs:ctimeMs:size`) so `loadRow()` does not re-parse and redact
 * unchanged 100KB+ `diagnostics.jsonl` files on every scan (issue #354).
 * @type {Map<string, { fingerprint: string, summary: import("./types.mjs").DiagnosticSummary }>}
 */
const diagnosticSummaryCache = new Map();

/** Test hook: clear the in-memory diagnostic summary cache. */
export function clearDiagnosticSummaryCacheForTests() {
	diagnosticSummaryCache.clear();
}

/** @param {string} file @returns {string|null} */
function diagnosticFileFingerprint(file) {
	try {
		const st = statSync(file);
		return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
	} catch {
		return null;
	}
}

/**
 * @param {string} root
 * @param {string} viewId
 * @param {Partial<import("./types.mjs").DiagnosticEvent>} patch
 * @returns {import("./types.mjs").DiagnosticEvent}
 */
export function appendDiagnostic(root, viewId, patch = {}) {
	const event = normalizeDiagnostic(viewId, patch);
	const file = P.diagnosticsPath(root, viewId);
	appendJsonl(file, event);
	diagnosticSummaryCache.delete(file);
	return event;
}

/**
 * Append a diagnostic unless a recent event already carries the same code and the
 * same `opts.match` detail values (issue #217 D4): repeated attach clicks on one
 * unverifiable host must leave one trail, not a flood.
 * @param {string} root
 * @param {string} viewId
 * @param {Partial<import("./types.mjs").DiagnosticEvent>} patch
 * @param {{ match?: string[], limit?: number }} [opts] `match: []` never dedupes.
 * @returns {import("./types.mjs").DiagnosticEvent|null} the appended event, or null when skipped
 */
export function appendDiagnosticOnce(root, viewId, patch = {}, opts = {}) {
	const event = normalizeDiagnostic(viewId, patch);
	const match = Array.isArray(opts.match) ? opts.match : [];
	if (match.length > 0) {
		const limit = opts.limit ?? 20;
		const duplicate = readJsonlTail(P.diagnosticsPath(root, viewId), limit)
			.map((e) => normalizeDiagnostic(viewId, e))
			.some((e) => e.code === event.code && match.every((key) => e.details?.[key] === event.details?.[key]));
		if (duplicate) return null;
	}
	const file = P.diagnosticsPath(root, viewId);
	appendJsonl(file, event);
	diagnosticSummaryCache.delete(file);
	return event;
}

/** @param {string} root @param {string} viewId @returns {import("./types.mjs").DiagnosticEvent[]} */
export function readDiagnostics(root, viewId) {
	return readJsonl(P.diagnosticsPath(root, viewId)).map((e) => normalizeDiagnostic(viewId, e));
}

/**
 * @param {string} root
 * @param {string} viewId
 * @param {{ limit?: number }} [opts]
 * @returns {import("./types.mjs").DiagnosticEvent[]}
 */
export function tailDiagnostics(root, viewId, opts = {}) {
	return readJsonlTail(P.diagnosticsPath(root, viewId), opts.limit ?? 50).map((e) => normalizeDiagnostic(viewId, e));
}

/** @param {string} root @param {string} viewId */
export function clearDiagnostics(root, viewId) {
	const file = P.diagnosticsPath(root, viewId);
	atomicWrite(file, "");
	diagnosticSummaryCache.delete(file);
	return { ok: true };
}

/** @returns {import("./types.mjs").DiagnosticSummary} */
export function emptyDiagnosticSummary() {
	return {
		count: 0,
		warningCount: 0,
		errorCount: 0,
		lastAt: null,
		lastLevel: null,
		lastCode: null,
		lastMessage: null,
		stalled: false,
		stallReason: null,
	};
}

/** @param {import("./types.mjs").DiagnosticEvent[]} events @returns {import("./types.mjs").DiagnosticSummary} */
export function summarizeDiagnostics(events) {
	const summary = emptyDiagnosticSummary();
	for (const event of events ?? []) {
		summary.count += 1;
		if (event.level === "warn") summary.warningCount += 1;
		if (event.level === "error") summary.errorCount += 1;
		summary.lastAt = event.at ?? summary.lastAt;
		summary.lastLevel = event.level ?? summary.lastLevel;
		summary.lastCode = event.code ?? summary.lastCode;
		summary.lastMessage = event.message ?? summary.lastMessage;
		if (event.code === "provider_stall" || event.code === "stalled") {
			summary.stalled = true;
			summary.stallReason = String(event.details?.reason ?? event.message ?? "stalled");
		}
		if (event.code === "provider_stall_resolved" || event.code === "stall_resolved") {
			summary.stalled = false;
			summary.stallReason = null;
		}
	}
	return summary;
}

/**
 * @param {string} root
 * @param {string} viewId
 * @param {{ readEvents?: typeof readDiagnostics }} [opts]
 * @returns {import("./types.mjs").DiagnosticSummary}
 */
export function readDiagnosticSummary(root, viewId, opts = {}) {
	const file = P.diagnosticsPath(root, viewId);
	const fingerprint = diagnosticFileFingerprint(file);
	if (fingerprint === null) {
		diagnosticSummaryCache.delete(file);
		return emptyDiagnosticSummary();
	}
	const cached = diagnosticSummaryCache.get(file);
	if (cached && cached.fingerprint === fingerprint) {
		return { ...cached.summary };
	}
	const readEvents = opts.readEvents ?? readDiagnostics;
	const summary = summarizeDiagnostics(readEvents(root, viewId));
	if (diagnosticSummaryCache.size >= MAX_DIAGNOSTIC_SUMMARY_CACHE && !diagnosticSummaryCache.has(file)) {
		const oldest = diagnosticSummaryCache.keys().next().value;
		if (oldest !== undefined) diagnosticSummaryCache.delete(oldest);
	}
	diagnosticSummaryCache.set(file, { fingerprint, summary });
	return { ...summary };
}

/** @param {string} viewId @param {any} patch @returns {import("./types.mjs").DiagnosticEvent} */
export function normalizeDiagnostic(viewId, patch = {}) {
	const level = ["info", "warn", "error"].includes(patch.level) ? patch.level : "info";
	const code = typeof patch.code === "string" && patch.code ? patch.code : "event";
	return {
		version: 1,
		at: Number.isFinite(patch.at) ? patch.at : Date.now(),
		viewId,
		runId: typeof patch.runId === "string" ? patch.runId : null,
		source: typeof patch.source === "string" && patch.source ? patch.source : "service",
		level,
		code,
		message: typeof patch.message === "string" && patch.message ? patch.message : code,
		details: redactDiagnosticDetails(patch.details ?? {}),
	};
}

/** @param {any} value @returns {any} */
export function redactDiagnosticDetails(value) {
	if (Array.isArray(value)) return value.map((v) => redactDiagnosticDetails(v));
	if (!value || typeof value !== "object") return value;
	const out = {};
	for (const [key, val] of Object.entries(value)) {
		out[key] = SECRET_KEY_RE.test(key) ? "[redacted]" : redactDiagnosticDetails(val);
	}
	return out;
}
