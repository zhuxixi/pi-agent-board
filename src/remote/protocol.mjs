import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

/**
 * Board-to-worker protocol v1 — pure contract layer (issue #314, spec §4).
 *
 * This module is the single source of truth for route shapes, request
 * identity, idempotency fingerprints, and terminal-text sanitization on the
 * worker. It is deliberately synchronous and I/O-free: the HTTP listener
 * (later task) feeds `{method, path, headers, body}` in and renders the
 * returned request or the thrown {@link ApiProblem} out.
 *
 * Invariants the rest of the worker relies on:
 *
 * 1. One UUID identifies a mutation end to end: the `Idempotency-Key` header
 *    IS the receipt `requestId` and the `{requestId}` in operation lookups.
 * 2. Mutations and operation lookups must carry `Board-Worker-Generation`;
 *    a caller that learned a different generation is rejected before any
 *    admission logic runs (`409 stale_worker_generation`).
 * 3. A fingerprint commits `{kind, target, payload}` as canonical JSON
 *    (recursively sorted keys), so a retry with an equivalent payload matches
 *    and any semantic change conflicts (`409 request_conflict` in the store).
 * 4. No terminal control bytes ever cross into rendered previews or
 *    transcripts — {@link sanitizeTerminalText} is applied at the boundary.
 */

/** Route version this contract implements; only `/v1/...` paths parse. */
export const PROTOCOL_VERSION = 1;

/** Maximum prompt size in UTF-8 bytes (spec §4 bounded input sizes). */
export const MAX_PROMPT_BYTES = 64 * 1024;

/** Supported thinking levels mirrored from Pi launch options (kept Pi-import-free). */
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Supported manual session state transitions for host-unified remote sessions (issue #370). */
export const SESSION_STATE_ACTIONS = Object.freeze(["hold", "resume", "complete"]);

const MAX_MODEL_REF_BYTES = 256;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_PREFIX_RE = /^\/v(\d+)(\/|$)/;
// Session/workspace/run IDs are worker-allocated; the contract only bounds
// them to URL-safe, non-empty tokens so a malformed segment cannot smuggle
// path separators or whitespace into worker-local lookups.
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Stable error with an HTTP status and a machine-readable code (spec §4). */
export class ApiProblem extends Error {
	/**
	 * @param {number} status HTTP status code.
	 * @param {string} code stable machine-readable code (e.g. "stale_worker_generation").
	 * @param {string} message human-readable detail; safe to return to callers.
	 */
	constructor(status, code, message) {
		super(message);
		this.name = "ApiProblem";
		this.status = status;
		this.code = code;
	}
}

/**
 * Route table for spec §4. `params` names are bound from path segments.
 * `mutation: true` routes require `Idempotency-Key` + generation headers;
 * `lookup: true` (operation resolution) requires the generation header and a
 * UUID path parameter instead of an idempotency key.
 */
const ROUTES = [
	{ method: "GET", pattern: ["workspaces"], kind: "list_workspaces" },
	{ method: "GET", pattern: ["workspaces", ":workspaceId", "sessions"], kind: "list_workspace_sessions" },
	{ method: "GET", pattern: ["host", "launch-context"], kind: "host_launch_context" },
	{ method: "GET", pattern: ["host", "dirs"], kind: "host_dirs" },
	{ method: "GET", pattern: ["sessions"], kind: "list_sessions" },
	{ method: "POST", pattern: ["sessions"], kind: "create", mutation: true },
	{ method: "GET", pattern: ["sessions", ":sessionId"], kind: "get_session" },
	{ method: "GET", pattern: ["sessions", ":sessionId", "transcript"], kind: "transcript" },
	{ method: "GET", pattern: ["sessions", ":sessionId", "events"], kind: "events" },
	{ method: "POST", pattern: ["sessions", ":sessionId", "follow-ups"], kind: "follow_up", mutation: true },
	{ method: "POST", pattern: ["sessions", ":sessionId", "stop"], kind: "stop", mutation: true },
	{ method: "POST", pattern: ["sessions", ":sessionId", "archive"], kind: "archive", mutation: true },
	{ method: "POST", pattern: ["sessions", ":sessionId", "prewarm"], kind: "prewarm" },
	{ method: "POST", pattern: ["sessions", ":sessionId", "state"], kind: "set_session_state", validateBody: true },
	{ method: "GET", pattern: ["sessions", ":sessionId", "attach"], kind: "attach" },
	{ method: "GET", pattern: ["operations", ":requestId"], kind: "get_operation", lookup: true },
];

/** Payload validators keyed by mutation kind; return the normalized payload. */
const MAX_REPO_PATH_BYTES = 4096;
const PAYLOAD_VALIDATORS = {
	create(body) {
		const hasWorkspace = body.workspaceId !== undefined;
		const hasRepoPath = body.repoPath !== undefined;
		const hasCwd = body.cwd !== undefined;
		const targetCount = Number(hasWorkspace) + Number(hasRepoPath) + Number(hasCwd);
		if (targetCount !== 1) {
			throw invalidPayload("create requires exactly one of workspaceId, repoPath, or cwd");
		}
		if (hasWorkspace) {
			requireAllowedKeys(body, ["workspaceId", "prompt", "model", "thinkingLevel"], ["workspaceId", "prompt"]);
			requireSafeId(body.workspaceId, "workspaceId");
			return { prompt: requirePrompt(body.prompt), ...optionalLaunchPrefs(body) };
		}
		if (hasRepoPath) {
			requireAllowedKeys(body, ["repoPath", "prompt", "model", "thinkingLevel"], ["repoPath", "prompt"]);
			requireBoundedAbsolutePath(body.repoPath, "repoPath");
			return { prompt: requirePrompt(body.prompt), repoPath: body.repoPath, ...optionalLaunchPrefs(body) };
		}
		requireAllowedKeys(body, ["cwd", "prompt", "worktree", "model", "thinkingLevel"], ["cwd", "prompt"]);
		requireBoundedAbsolutePath(body.cwd, "cwd");
		const payload = { prompt: requirePrompt(body.prompt), cwd: body.cwd, ...optionalLaunchPrefs(body) };
		if (body.worktree !== undefined) {
			if (body.worktree !== true && body.worktree !== false) {
				throw invalidPayload("worktree must be a boolean");
			}
			// Only an explicit `true` enters the fingerprinted payload so omitted
			// `worktree` and `worktree: false` retry identically.
			if (body.worktree === true) payload.worktree = true;
		}
		return payload;
	},
	follow_up(body) {
		requireAllowedKeys(body, ["prompt", "resumeInterrupted"], ["prompt"]);
		const payload = { prompt: requirePrompt(body.prompt) };
		if (body.resumeInterrupted !== undefined) {
			if (body.resumeInterrupted !== true && body.resumeInterrupted !== false) {
				throw invalidPayload("resumeInterrupted must be a boolean");
			}
			// Only the meaningful confirmation enters the fingerprinted payload,
			// so an explicit `false` retries identically to an omitted flag.
			if (body.resumeInterrupted === true) payload.resumeInterrupted = true;
		}
		return payload;
	},
	stop(body) {
		requireExactKeys(body, ["runId"]);
		// Run IDs are worker-allocated; bound them to the same URL-safe token
		// format as session/workspace IDs before they reach worker-local state.
		requireSafeId(body.runId, "runId");
		return { runId: body.runId };
	},
	archive(body) {
		requireAllowedKeys(body, ["discardQueued"], []);
		const payload = {};
		if (body.discardQueued !== undefined) {
			if (body.discardQueued !== true && body.discardQueued !== false) {
				throw invalidPayload("discardQueued must be a boolean");
			}
			if (body.discardQueued === true) payload.discardQueued = true;
		}
		return payload;
	},
	set_session_state(body) {
		requireExactKeys(body, ["action"]);
		if (typeof body.action !== "string" || !SESSION_STATE_ACTIONS.includes(body.action)) {
			throw invalidPayload("action must be one of hold, resume, or complete");
		}
		return { action: body.action };
	},
};

/**
 * Parse and validate one protocol v1 request.
 *
 * @param {object} input
 * @param {string} input.method HTTP method.
 * @param {string} input.path request path, optionally with a query string.
 * @param {Record<string, unknown>} [input.headers] headers in any casing.
 * @param {unknown} [input.body] parsed JSON body (a raw JSON string is also
 *   accepted and parsed here).
 * @param {string} [input.expectedGeneration] active worker generation; when
 *   supplied, generation-carrying routes are checked against it.
 * @returns {{kind: string, target: string|null, payload: object|null,
 *   requestId: string|null, generation: string|null, method: string,
 *   path: string, query: Record<string, string>, params: Record<string, string>,
 *   headers: Record<string, unknown>}} the normalized request. `headers` is
 *   the lowercased header view used for identity lookups.
 * @throws {ApiProblem}
 */
export function parseRequest({ method, path, headers, body, expectedGeneration } = {}) {
	if (typeof method !== "string" || typeof path !== "string") {
		throw new ApiProblem(400, "bad_request", "method and path are required strings");
	}
	const normalizedMethod = method.toUpperCase();
	const normalizedHeaders = normalizeHeaders(headers);
	const { pathname, query } = splitPath(path);
	const segments = matchVersion(pathname);

	let matched = null;
	let pathMatched = false;
	for (const route of ROUTES) {
		const params = matchSegments(route.pattern, segments);
		if (!params) continue;
		pathMatched = true;
		if (route.method === normalizedMethod) {
			matched = { route, params };
			break;
		}
	}
	if (!matched) {
		if (pathMatched) {
			throw new ApiProblem(405, "method_not_allowed", `${normalizedMethod} is not allowed on ${pathname}`);
		}
		throw new ApiProblem(404, "unknown_route", `no route matches ${normalizedMethod} ${pathname}`);
	}
	const { route, params } = matched;

	if (params.sessionId !== undefined) requireSafeId(params.sessionId, "sessionId");
	if (params.workspaceId !== undefined) requireSafeId(params.workspaceId, "workspaceId");

	let requestId = null;
	if (route.mutation) {
		requestId = requireUuidHeader(normalizedHeaders, "idempotency-key", "invalid_idempotency_key");
	} else if (route.lookup) {
		if (!UUID_RE.test(params.requestId)) {
			throw new ApiProblem(400, "invalid_request_id", "operation lookup requestId must be a UUID");
		}
		requestId = params.requestId.toLowerCase();
	}

	let generation = null;
	if (route.mutation || route.lookup) {
		const raw = normalizedHeaders["board-worker-generation"];
		if (typeof raw !== "string" || raw.length === 0) {
			throw new ApiProblem(400, "missing_generation", "missing Board-Worker-Generation header");
		}
		generation = raw;
		if (expectedGeneration !== undefined && generation !== expectedGeneration) {
			throw new ApiProblem(409, "stale_worker_generation", "Board-Worker-Generation does not match the active worker generation");
		}
	}

	let payload = null;
	const needsBody = route.mutation || route.validateBody;
	const parsedBody = needsBody ? normalizeBody(body) : null;
	if (needsBody) {
		payload = PAYLOAD_VALIDATORS[route.kind](parsedBody);
	}

	// A create targets the workspace, repoPath, or cwd named in its payload; session-scoped
	// routes target the path session; lookups target their own requestId.
	const target = params.sessionId ?? params.workspaceId
		?? (route.kind === "create" ? (parsedBody.workspaceId ?? parsedBody.repoPath ?? parsedBody.cwd) : null)
		?? (route.lookup ? requestId : null);
	return {
		kind: route.kind,
		target,
		payload,
		requestId,
		generation,
		method: normalizedMethod,
		path: pathname,
		query,
		params,
		headers: normalizedHeaders,
	};
}

/**
 * SHA-256 hex digest of the canonical JSON for `{kind, target, payload}`.
 * Canonicalization recursively sorts object keys so equivalent requests
 * fingerprint identically regardless of key insertion order.
 *
 * @param {{kind: string, target: string|null, payload: unknown}} identity
 * @returns {string} 64-char lowercase hex digest.
 */
export function requestFingerprint({ kind, target, payload }) {
	const canonical = JSON.stringify(canonicalize({ kind, target: target ?? null, payload: payload ?? null }));
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Strip terminal control sequences and control bytes from text that will be
 * rendered outside a terminal (previews, transcripts, SSE payloads).
 * Handles both the seven-bit (ESC-introduced) and C1 single-byte forms of
 * CSI and of the string sequences (OSC/DCS/SOS/PM/APC), with both ST
 * encodings (`ESC \` and C1 0x9C) plus BEL for string termination. Also
 * removes two-byte/charset escape sequences, C0 bytes except `\n` and `\t`,
 * DEL, and any remaining C1 bytes.
 *
 * @param {unknown} text
 * @returns {string} sanitized text; non-string input yields "".
 */
export function sanitizeTerminalText(text) {
	if (typeof text !== "string") return "";
	const ESC = 0x1b;
	let out = "";
	let i = 0;
	const n = text.length;
	while (i < n) {
		const code = text.charCodeAt(i);
		if (code === ESC) {
			const introducer = text[i + 1];
			if (introducer === "[") {
				// Seven-bit CSI.
				i = skipCsiPayload(text, i + 2);
				continue;
			}
			if (introducer === "]" || introducer === "P" || introducer === "X" || introducer === "^" || introducer === "_") {
				// Seven-bit OSC/DCS/SOS/PM/APC.
				i = skipStringPayload(text, i + 2);
				continue;
			}
			// Remaining escape forms: intermediates 0x20-0x2F then one final byte
			// (covers charset designations like ESC ( B and singles like ESC c).
			i += 1;
			while (i < n) {
				const c = text.charCodeAt(i);
				i += 1;
				if (c >= 0x20 && c <= 0x2f) continue;
				break;
			}
			continue;
		}
		if (code === 0x9b) {
			// C1 CSI: the whole sequence goes, not just the introducer byte.
			i = skipCsiPayload(text, i + 1);
			continue;
		}
		if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
			// C1 DCS/SOS/OSC/PM/APC.
			i = skipStringPayload(text, i + 1);
			continue;
		}
		const isC0 = code < 0x20;
		const keep = code === 0x0a || code === 0x09;
		if ((isC0 && !keep) || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
			i += 1;
			continue;
		}
		out += text[i];
		i += 1;
	}
	return out;
}

/** Consume CSI parameters/intermediates up to and including the final byte. */
function skipCsiPayload(text, i) {
	while (i < text.length) {
		const c = text.charCodeAt(i);
		i += 1;
		if (c >= 0x40 && c <= 0x7e) break;
	}
	return i;
}

/** Consume a string payload (OSC/DCS/SOS/PM/APC) up to and including its
 *  terminator: ST as `ESC \` or C1 0x9C, or BEL. */
function skipStringPayload(text, i) {
	while (i < text.length) {
		const c = text.charCodeAt(i);
		if (c === 0x07 || c === 0x9c) {
			i += 1;
			break;
		}
		if (c === 0x1b && text[i + 1] === "\\") {
			i += 2;
			break;
		}
		i += 1;
	}
	return i;
}

/**
 * Render an error as the stable protocol error body. Unexpected errors are
 * shielded behind a generic 500 so internals never leak to the network.
 *
 * @param {unknown} problem
 * @returns {{status: number, code: string, message: string}}
 */
export function errorBody(problem) {
	if (problem instanceof ApiProblem) {
		return { status: problem.status, code: problem.code, message: problem.message };
	}
	return { status: 500, code: "internal_error", message: "internal error" };
}

function normalizeHeaders(headers) {
	/** @type {Record<string, unknown>} */
	const out = {};
	if (headers && typeof headers === "object") {
		for (const [key, value] of Object.entries(headers)) {
			out[key.toLowerCase()] = value;
		}
	}
	return out;
}

function splitPath(path) {
	const q = path.indexOf("?");
	const rawPathname = q === -1 ? path : path.slice(0, q);
	const rawQuery = q === -1 ? "" : path.slice(q + 1);
	/** @type {Record<string, string>} */
	const query = {};
	if (rawQuery) {
		for (const [key, value] of new URLSearchParams(rawQuery)) {
			query[key] = value;
		}
	}
	return { pathname: rawPathname, query };
}

/**
 * Split the versioned pathname; reject anything outside the literal `/v1/`
 * prefix. The prefix is not normalized: a missing leading slash, a doubled
 * slash, a trailing slash, or a zero-padded version (`/v01/`) must never
 * alias a real route.
 */
function matchVersion(pathname) {
	const versionMatch = VERSION_PREFIX_RE.exec(pathname);
	if (!versionMatch) {
		throw new ApiProblem(404, "unknown_route", `no route matches ${pathname}`);
	}
	if (versionMatch[1] !== String(PROTOCOL_VERSION)) {
		throw new ApiProblem(400, "unsupported_version", `unsupported protocol version "v${versionMatch[1]}"`);
	}
	const segments = pathname.slice(versionMatch[0].length).split("/").map(decodeSegment);
	if (segments.some((segment) => segment.length === 0)) {
		throw new ApiProblem(404, "unknown_route", `no route matches ${pathname}`);
	}
	return segments;
}

function decodeSegment(segment) {
	try {
		return decodeURIComponent(segment);
	} catch {
		throw new ApiProblem(400, "invalid_path", "path segment is not valid percent-encoding");
	}
}

/** Match a route pattern against path segments, binding `:param` names. */
function matchSegments(pattern, segments) {
	if (pattern.length !== segments.length) return null;
	/** @type {Record<string, string>} */
	const params = {};
	for (let i = 0; i < pattern.length; i += 1) {
		const want = pattern[i];
		if (want.startsWith(":")) {
			params[want.slice(1)] = segments[i];
		} else if (want !== segments[i]) {
			return null;
		}
	}
	return params;
}

function normalizeBody(body) {
	if (body === undefined || body === null) return {};
	if (typeof body === "string") {
		try {
			const parsed = JSON.parse(body);
			return normalizeBody(parsed);
		} catch {
			throw invalidPayload("body is not valid JSON");
		}
	}
	if (typeof body !== "object" || Array.isArray(body)) {
		throw invalidPayload("body must be a JSON object");
	}
	return body;
}

function requireExactKeys(body, keys) {
	requireAllowedKeys(body, keys, keys);
}

function requireAllowedKeys(body, allowed, required) {
	const allowedSet = new Set(allowed);
	for (const key of Object.keys(body)) {
		if (!allowedSet.has(key)) throw invalidPayload(`unknown payload key "${key}"`);
	}
	for (const key of required) {
		if (body[key] === undefined) throw invalidPayload(`missing payload key "${key}"`);
	}
}

function requireSafeId(value, field) {
	if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
		throw invalidPayload(`${field} must be a non-empty URL-safe identifier`);
	}
}

function requirePrompt(value) {
	if (typeof value !== "string" || value.length === 0) {
		throw invalidPayload("prompt must be a non-empty string");
	}
	if (Buffer.byteLength(value, "utf8") > MAX_PROMPT_BYTES) {
		throw new ApiProblem(413, "prompt_too_large", `prompt exceeds the ${MAX_PROMPT_BYTES}-byte limit`);
	}
	return value;
}

function requireBoundedAbsolutePath(value, field) {
	if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_REPO_PATH_BYTES
		|| value.includes("\0") || !isAbsolute(value)) {
		throw invalidPayload(`${field} must be a bounded absolute path`);
	}
}

function optionalLaunchPrefs(body) {
	/** @type {Record<string, string>} */
	const prefs = {};
	if (body.model !== undefined) {
		const raw = body.model;
		if (typeof raw !== "string" || raw.length === 0 || Buffer.byteLength(raw, "utf8") > MAX_MODEL_REF_BYTES
			|| raw !== raw.trim() || /[\x00-\x1f\x7f\s]/.test(raw)) {
			throw invalidPayload("model must be a bounded provider/id reference");
		}
		const slash = raw.indexOf("/");
		if (slash <= 0 || slash >= raw.length - 1) {
			throw invalidPayload("model must be a bounded provider/id reference");
		}
		prefs.model = raw;
	}
	if (body.thinkingLevel !== undefined) {
		if (typeof body.thinkingLevel !== "string" || !THINKING_LEVELS.includes(body.thinkingLevel)) {
			throw invalidPayload("thinkingLevel must be a supported thinking level");
		}
		prefs.thinkingLevel = body.thinkingLevel;
	}
	return prefs;
}

function requireUuidHeader(headers, name, code) {
	const raw = headers[name];
	if (typeof raw !== "string" || !UUID_RE.test(raw)) {
		throw new ApiProblem(400, code, `missing or invalid ${name} header (expected a UUID)`);
	}
	return raw.toLowerCase();
}

function invalidPayload(message) {
	return new ApiProblem(400, "invalid_payload", message);
}

function canonicalize(value) {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value !== null && typeof value === "object") {
		// Null-prototype accumulator: every own JSON key must survive as data.
		// On a plain object, assigning an own "__proto__" key would invoke the
		// inherited setter and silently drop the key, letting two different
		// payloads collide on one fingerprint.
		/** @type {Record<string, unknown>} */
		const out = Object.create(null);
		for (const key of Object.keys(value).sort()) {
			const item = value[key];
			if (item === undefined) continue;
			out[key] = canonicalize(item);
		}
		return out;
	}
	return value;
}
