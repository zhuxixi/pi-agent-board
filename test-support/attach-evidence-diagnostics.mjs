/**
 * Shared scenario-result collection and failure formatting (issue #315).
 *
 * Two terminal tests lost their failure evidence by parsing the child's
 * stdout on the `exit` event: the kernel pipe can still hold the final JSON
 * line (and stderr warnings) after `exit` fires, and `close` is the only
 * event that guarantees the stdio streams have drained. `collectScenarioResult`
 * moves that parse to `close` and returns the same
 * `{ code, signal, parsed, stderr }` record both callers already consumed, so
 * spawning, CLI arguments and temp-dir cleanup stay caller-owned.
 *
 * `describeDelayedBFailure` / `describeD2Failure` are the pure formatters for
 * the two exit-code failure branches. They keep the existing failure label,
 * the existing summary fields and the stderr tail, and add the
 * scenario-captured `trials[0].error` (21A delayed-B) or the first retained
 * `f0TimeoutEvidence` snapshot (20B D2) as JSON-escaped text capped at 2 KiB
 * of encoded UTF-8 (truncation at code-point boundaries, first error line
 * retained). They are only called inside the `r.code !== 0` branches.
 */
import { Buffer } from "node:buffer";

const DELAYED_B_LABEL = "delayed-B must record valid evidence";
const D2_LABEL = "D2 new30 must record valid evidence with no infrastructure failure";
const TRIAL_ERROR_BUDGET_BYTES = 2048;
const TRIAL_ERROR_TRUNCATION_MARKER = "[truncated]";
const TRIAL_ERROR_TAIL_CHARS = 400;
const D2_SNAPSHOT_BUDGET_BYTES = 2048;
const D2_SNAPSHOT_TAIL_CHARS = 500;
/** Fixed status record that replaces an oversize snapshot in the message. */
const D2_SNAPSHOT_OVERSIZED = JSON.stringify({ status: "unavailable", reason: "f0TimeoutEvidence exceeded 2048 bytes" });

/**
 * Collect a spawned scenario CLI child's result at stream close.
 *
 * `child.stdout`/`child.stderr` must be separate pipes (`stdio:
 * ["ignore", "pipe", "pipe"]`). The last nonempty stdout line is parsed as
 * JSON exactly like the callers' previous exit-time rule; malformed or absent
 * final JSON yields `parsed: null`. A spawn failure rejects with the SAME
 * error object the child emitted.
 *
 * @param {import("node:child_process").ChildProcess} child
 * @returns {Promise<{ code: number | null; signal: string | null; parsed: unknown; stderr: string }>}
 */
export function collectScenarioResult(child) {
	return new Promise((resolve, reject) => {
		let stdout = "";
		let stderr = "";
		// setEncoding first so every collected chunk is already UTF-8 text.
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		const onStdout = (chunk) => {
			stdout += chunk;
		};
		const onStderr = (chunk) => {
			stderr += chunk;
		};
		child.stdout.on("data", onStdout);
		child.stderr.on("data", onStderr);
		const detach = () => {
			child.stdout.off("data", onStdout);
			child.stderr.off("data", onStderr);
		};
		// One-shot listeners; the first terminal event settles the promise.
		child.once("error", (err) => {
			detach();
			reject(err);
		});
		child.once("close", (code, signal) => {
			detach();
			resolve({ code, signal, parsed: parseFinalJson(stdout), stderr });
		});
	});
}

/** The scenario CLI prints exactly one final JSON line; keep the callers'
 *  last-nonempty-line rule, now evaluated on fully drained stdout.
 * @param {string} stdout
 * @returns {unknown} parsed JSON or null
 */
function parseFinalJson(stdout) {
	try {
		return JSON.parse(stdout.trim().split("\n").pop());
	} catch {
		return null;
	}
}

/**
 * Failure message for the 21A delayed-B exit-code branch: the existing label
 * plus the exit code, the signal when present, the scenario-captured
 * `trials[0].error` as JSON-escaped text (2 KiB encoded budget) and the
 * 400-character stderr tail. No valid result or an empty error field renders
 * `trial.error=unavailable`.
 *
 * @param {{ code?: number | null; signal?: string | null; parsed?: unknown; stderr?: string }} result
 * @returns {string}
 */
export function describeDelayedBFailure(result) {
	const signal = typeof result?.signal === "string" && result.signal !== "" ? `, signal ${result.signal}` : "";
	const stderr = typeof result?.stderr === "string" ? result.stderr : "";
	const trialError = trialErrorText(result);
	return `${DELAYED_B_LABEL} (exit code ${result?.code}${signal}, trial.error=${trialError}, stderr: ${tail(stderr, TRIAL_ERROR_TAIL_CHARS)})`;
}

/**
 * @param {{ parsed?: unknown }} result
 * @returns {string} the JSON-escaped error value or the `unavailable` literal
 */
function trialErrorText(result) {
	const error = result?.parsed?.trials?.[0]?.error;
	if (typeof error !== "string" || error.trim() === "") return "unavailable";
	return escapeTrialError(error);
}

/**
 * JSON-encode the trial error, truncating at code-point boundaries when the
 * encoded value (including quotes and the truncation marker) would exceed the
 * 2 KiB UTF-8 budget. The retained prefix always starts with the first error
 * line whenever that line fits.
 * @param {string} text
 * @returns {string}
 */
function escapeTrialError(text) {
	const full = JSON.stringify(text);
	if (Buffer.byteLength(full, "utf8") <= TRIAL_ERROR_BUDGET_BYTES) return full;
	const codePoints = Array.from(text);
	const fits = (count) =>
		Buffer.byteLength(JSON.stringify(codePoints.slice(0, count).join("") + TRIAL_ERROR_TRUNCATION_MARKER), "utf8") <= TRIAL_ERROR_BUDGET_BYTES;
	let keep = 0;
	let drop = codePoints.length;
	while (keep + 1 < drop) {
		const mid = (keep + drop) >> 1;
		if (fits(mid)) keep = mid;
		else drop = mid;
	}
	return JSON.stringify(codePoints.slice(0, keep).join("") + TRIAL_ERROR_TRUNCATION_MARKER);
}

/**
 * Failure message for the 20B D2 exit-code branch: the existing label, the
 * existing summary fields (`iterationsRun`, `infrastructureErrors`,
 * `complianceFailures`, `error`) and the 500-character stderr tail, plus the
 * first retained `f0TimeoutEvidence` snapshot from `trials[0].iterations`
 * when one exists (at most 2048 encoded bytes; an oversize snapshot is
 * replaced by a fixed status record). The message uses ONE balanced paren
 * pair: without a snapshot it is byte-identical to the previous fallback
 * summary plus stderr; with one, the snapshot sits between the summary and
 * the stderr tail. Missing JSON, trials, iterations or snapshots keep the
 * previous fallback summary and stderr and omit the snapshot part.
 *
 * @param {{ parsed?: unknown; stderr?: string }} result
 * @returns {string}
 */
export function describeD2Failure(result) {
	const facts = result?.parsed?.trials?.[0];
	const summary = JSON.stringify({
		iterationsRun: facts?.iterationsRun,
		infrastructureErrors: facts?.infrastructureErrors,
		complianceFailures: facts?.complianceFailures,
		error: facts?.error,
	});
	const snapshot = d2TimeoutEvidenceJson(facts);
	const snapshotPart = snapshot === null ? "" : `; f0TimeoutEvidence=${snapshot}`;
	const stderr = typeof result?.stderr === "string" ? result.stderr : "";
	return `${D2_LABEL} (${summary}${snapshotPart}; stderr: ${tail(stderr, D2_SNAPSHOT_TAIL_CHARS)})`;
}

/**
 * @param {unknown} facts the parsed `trials[0]` record
 * @returns {string | null} the snapshot JSON, the fixed oversize record, or null
 */
function d2TimeoutEvidenceJson(facts) {
	const iterations = facts?.iterations;
	if (!Array.isArray(iterations)) return null;
	const record = iterations.find((entry) => entry !== null && typeof entry === "object" && "f0TimeoutEvidence" in entry);
	if (record === undefined) return null;
	const evidence = record.f0TimeoutEvidence;
	if (evidence === undefined || evidence === null) return null;
	const json = JSON.stringify(evidence);
	if (json === undefined) return null;
	if (Buffer.byteLength(json, "utf8") > D2_SNAPSHOT_BUDGET_BYTES) return D2_SNAPSHOT_OVERSIZED;
	return json;
}

/** @param {string} text @param {number} maxChars */
function tail(text, maxChars) {
	return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}

const ENTRY22_TIMELINE_KEYS = [
	["resolverStart", "resolverStart"],
	["resolverEnd", "resolverEnd"],
	["overlayMounted", "overlay"],
	["connected", "connected"],
	["snapshotBeginReceived", "snapBegin"],
	["snapshotValidated", "snapValid"],
	["snapshotParsed", "snapParsed"],
	["renderRequested", "renderReq"],
	["terminalCommitted", "committed"],
];

/** @param {unknown} value */
function formatMs(value) {
	return typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(1)}ms` : "null";
}

/**
 * Render timeline milestones relative to `timeline.select` so a budget overrun
 * or UNMEASURED first-frame timeout immediately shows which hop stalled.
 * @param {unknown} timeline
 * @returns {Record<string, string | null> | null}
 */
function formatEntry22TimelineDeltas(timeline) {
	if (!timeline || typeof timeline !== "object") return null;
	const base = timeline.select;
	const hasBase = typeof base === "number" && Number.isFinite(base);
	/** @type {Record<string, string | null>} */
	const out = { select: hasBase ? "0.0ms" : null };
	for (const [key, shortName] of ENTRY22_TIMELINE_KEYS) {
		const raw = timeline[key];
		if (typeof raw === "number" && Number.isFinite(raw)) {
			out[shortName] = hasBase ? `+${(raw - base).toFixed(1)}ms` : `${raw.toFixed(1)}ms`;
		} else {
			out[shortName] = null;
		}
	}
	return out;
}

/**
 * Compact one-line diagnostic summary for step 22/24 B and Q, safe to emit
 * BEFORE assertions so CI logs retain timing, observer, transport, and error
 * evidence even when `measured` or `fastAndCorrect` fails (issue #325).
 * @param {string} caseId
 * @param {unknown} parsed
 * @returns {string}
 */
export function describeEntry22Summary(caseId, parsed) {
	if (!parsed || typeof parsed !== "object") {
		return `${caseId}: parsed=null`;
	}
	const tr = /** @type {Record<string, any>} */ (parsed);
	const parts = [
		`${caseId}: measured=${Boolean(tr.measured)}`,
		`total=${formatMs(tr.totalEntryMs)}`,
		`component=${formatMs(tr.componentMs)}`,
		`overlay=${formatMs(tr.overlayMs)}`,
		`resolver=${formatMs(tr.resolverMs)}`,
		`fastAndCorrect=${Boolean(tr.fastAndCorrect)}`,
	];
	if (tr.continuity && typeof tr.continuity === "object") {
		if (typeof tr.continuity.quiet === "boolean") parts.push(`quiet=${tr.continuity.quiet}`);
		if (typeof tr.continuity.childFramesAfterSeed === "number") parts.push(`childFrames=${tr.continuity.childFramesAfterSeed}`);
		if (typeof tr.continuity.outerCommitsAfterFirst === "number") parts.push(`outerCommits=${tr.continuity.outerCommitsAfterFirst}`);
	}
	if (tr.evidenceCounts && typeof tr.evidenceCounts === "object") {
		parts.push(`evidence=${JSON.stringify(tr.evidenceCounts)}`);
	}
	if (tr.measured !== true || tr.fastAndCorrect !== true) {
		const deltas = formatEntry22TimelineDeltas(tr.timeline);
		if (deltas) parts.push(`timeline=${JSON.stringify(deltas)}`);
		if (typeof tr.error === "string" && tr.error.trim() !== "") {
			parts.push(`trial.error=${escapeTrialError(tr.error)}`);
		}
	}
	return parts.join(" ");
}

/**
 * Detailed failure formatter for step 22/24 B and Q failure branches (issue #325),
 * mirroring `describeDelayedBFailure` / `describeD2Failure`: surfaces exit/signal,
 * timing breakdown, relative timeline milestones, observer/transport counts,
 * `trial.error` (2 KiB UTF-8 capped), and the 400-char stderr tail.
 * @param {string} caseId
 * @param {{ code?: number | null; signal?: string | null; parsed?: unknown; stderr?: string }} result
 * @param {string} [label]
 * @returns {string}
 */
export function describeEntry22Failure(caseId, result, label = `${caseId} must run`) {
	const signal = typeof result?.signal === "string" && result.signal !== "" ? `, signal ${result.signal}` : "";
	const stderr = typeof result?.stderr === "string" ? result.stderr : "";
	const tr = result?.parsed && typeof result.parsed === "object"
		? /** @type {Record<string, any>} */ (result.parsed)
		: null;
	const errorText = tr && typeof tr.error === "string" && tr.error.trim() !== ""
		? escapeTrialError(tr.error)
		: "unavailable";
	const summary = tr
		? JSON.stringify({
			measured: Boolean(tr.measured),
			totalEntryMs: tr.totalEntryMs ?? null,
			componentMs: tr.componentMs ?? null,
			overlayMs: tr.overlayMs ?? null,
			resolverMs: tr.resolverMs ?? null,
			selectToOverlayMs: tr.selectToOverlayMs ?? null,
			fastAndCorrect: Boolean(tr.fastAndCorrect),
			correctnessAll: tr.correctness?.all ?? null,
			cleanupOk: tr.cleanup?.ok ?? null,
			firstContentFrameId: tr.firstContentFrameId ?? null,
			timeline: formatEntry22TimelineDeltas(tr.timeline),
			frames: tr.frames ?? null,
			evidenceCounts: tr.evidenceCounts ?? null,
		})
		: "null";
	return `${label} (exit code ${result?.code}${signal}, summary=${summary}, trial.error=${errorText}, stderr: ${tail(stderr, TRIAL_ERROR_TAIL_CHARS)})`;
}
