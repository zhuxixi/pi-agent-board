import test from "node:test";
import assert from "node:assert/strict";
import {
	ApiProblem,
	errorBody,
	parseRequest,
	requestFingerprint,
	sanitizeTerminalText,
} from "../src/remote/protocol.mjs";

test("A01: mutation identity, fingerprint stability, and generation guard", () => {
	const req = parseRequest({ method: "POST", path: "/v1/sessions", headers: { "idempotency-key": crypto.randomUUID(), "board-worker-generation": "g1" }, body: { workspaceId: "ws1", prompt: "inspect" } });
	assert.equal(req.kind, "create");
	assert.equal(req.requestId, req.headers["idempotency-key"]);
	assert.throws(() => parseRequest({ method: "POST", path: "/v1/sessions", headers: {}, body: {} }), /idempotency/i);
	const a = requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x" } });
	assert.equal(a, requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x" } }));
	assert.notEqual(a, requestFingerprint({ kind: "follow_up", target: "ws1", payload: { prompt: "x" } }));
});

test("A01: terminal control sequences are stripped", () => {
	assert.equal(sanitizeTerminalText("ok\x1b[2J\x1b[?1049h\x1b[31mred\x1b[0m\n"), "okred\n");
});

test("A01: route table covers the §4 routes with expected kinds and targets", () => {
	const gen = { "idempotency-key": crypto.randomUUID(), "board-worker-generation": "g1" };
	const cases = [
		[{ method: "GET", path: "/v1/workspaces", headers: {} }, "list_workspaces", null],
		[{ method: "GET", path: "/v1/workspaces/ws1/sessions", headers: {} }, "list_workspace_sessions", "ws1"],
		[{ method: "GET", path: "/v1/host/launch-context", headers: {} }, "host_launch_context", null],
		[{ method: "GET", path: "/v1/host/dirs?prefix=%2Fhome", headers: {} }, "host_dirs", null],
		[{ method: "GET", path: "/v1/sessions", headers: {} }, "list_sessions", null],
		[{ method: "POST", path: "/v1/sessions", headers: gen, body: { workspaceId: "ws1", prompt: "x" } }, "create", "ws1"],
		[{ method: "GET", path: "/v1/sessions/s1", headers: {} }, "get_session", "s1"],
		[{ method: "GET", path: "/v1/sessions/s1/transcript", headers: {} }, "transcript", "s1"],
		[{ method: "GET", path: "/v1/sessions/s1/events", headers: {} }, "events", "s1"],
		[{ method: "POST", path: "/v1/sessions/s1/follow-ups", headers: gen, body: { prompt: "next" } }, "follow_up", "s1"],
		[{ method: "POST", path: "/v1/sessions/s1/stop", headers: gen, body: { runId: "r1" } }, "stop", "s1"],
		[{ method: "POST", path: "/v1/sessions/s1/archive", headers: gen, body: {} }, "archive", "s1"],
		[{ method: "POST", path: "/v1/sessions/s1/prewarm", headers: {} }, "prewarm", "s1"],
		[{ method: "POST", path: "/v1/sessions/s1/state", headers: {}, body: { action: "hold" } }, "set_session_state", "s1"],
		[{ method: "GET", path: "/v1/sessions/s1/attach", headers: {} }, "attach", "s1"],
	];
	for (const [input, kind, target] of cases) {
		const req = parseRequest(input);
		assert.equal(req.kind, kind, `${input.method} ${input.path}`);
		assert.equal(req.target, target, `${input.method} ${input.path}`);
	}
	// Operation lookup carries the path requestId and requires the generation header.
	const requestId = crypto.randomUUID();
	const lookup = parseRequest({ method: "GET", path: `/v1/operations/${requestId}`, headers: { "board-worker-generation": "g1" } });
	assert.equal(lookup.kind, "get_operation");
	assert.equal(lookup.requestId, requestId);
	assert.equal(lookup.target, requestId);
});

test("A01: request parsers reject bad versions, routes, and methods", () => {
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v2/sessions", headers: {} }), 400, "unsupported_version");
	// Only the literal "/v1/" prefix parses: no missing slash, no doubled or
	// trailing slash, no zero-padded version aliasing v1.
	assertApiProblem(() => parseRequest({ method: "GET", path: "v1/sessions", headers: {} }), 404, "unknown_route");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v1//sessions", headers: {} }), 404, "unknown_route");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v1/sessions/", headers: {} }), 404, "unknown_route");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v01/sessions", headers: {} }), 400, "unsupported_version");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/nope", headers: {} }), 404, "unknown_route");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v1/nope", headers: {} }), 404, "unknown_route");
	assertApiProblem(() => parseRequest({ method: "DELETE", path: "/v1/sessions/s1", headers: {} }), 405, "method_not_allowed");
});

test("A01: idempotency key must be a UUID; the same UUID identifies header, receipt, and lookup", () => {
	const gen = { "board-worker-generation": "g1" };
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions", headers: { ...gen, "idempotency-key": "not-a-uuid" }, body: { workspaceId: "ws1", prompt: "x" } }),
		400,
		"invalid_idempotency_key",
	);
	// Header names are matched case-insensitively.
	const requestId = crypto.randomUUID();
	const req = parseRequest({ method: "POST", path: "/v1/sessions", headers: { "Idempotency-Key": requestId, "Board-Worker-Generation": "g1" }, body: { workspaceId: "ws1", prompt: "x" } });
	assert.equal(req.requestId, requestId);
	// Operation lookup rejects a non-UUID path parameter.
	assertApiProblem(
		() => parseRequest({ method: "GET", path: "/v1/operations/not-a-uuid", headers: gen }),
		400,
		"invalid_request_id",
	);
});

test("A01: mutations and lookups require the generation; stale generations are rejected", () => {
	const headers = { "idempotency-key": crypto.randomUUID() };
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions", headers, body: { workspaceId: "ws1", prompt: "x" } }),
		400,
		"missing_generation",
	);
	assertApiProblem(
		() => parseRequest({ method: "GET", path: `/v1/operations/${crypto.randomUUID()}`, headers: {} }),
		400,
		"missing_generation",
	);
	assertApiProblem(
		() => parseRequest({
			method: "POST",
			path: "/v1/sessions",
			headers: { ...headers, "board-worker-generation": "g-old" },
			body: { workspaceId: "ws1", prompt: "x" },
			expectedGeneration: "g-new",
		}),
		409,
		"stale_worker_generation",
	);
	// A matching generation parses cleanly and is exposed on the request.
	const req = parseRequest({
		method: "POST",
		path: "/v1/sessions",
		headers: { ...headers, "board-worker-generation": "g-new" },
		body: { workspaceId: "ws1", prompt: "x" },
		expectedGeneration: "g-new",
	});
	assert.equal(req.generation, "g-new");
});

test("A01: payload keys are validated per route", () => {
	const headers = { "idempotency-key": crypto.randomUUID(), "board-worker-generation": "g1" };
	const base = { method: "POST", path: "/v1/sessions", headers };
	assertApiProblem(() => parseRequest({ ...base, body: { prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { workspaceId: "ws1" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { workspaceId: "ws1", prompt: "x", extra: 1 } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { workspaceId: "ws1", prompt: 42 } }), 400, "invalid_payload");
	// Dynamic repoPath create: mutually exclusive with workspaceId/cwd, bounded absolute path without NUL.
	const dynamicCreate = parseRequest({ ...base, body: { repoPath: "/srv/repos/demo", prompt: "inspect" } });
	assert.equal(dynamicCreate.kind, "create");
	assert.equal(dynamicCreate.target, "/srv/repos/demo");
	assert.deepEqual(dynamicCreate.payload, { prompt: "inspect", repoPath: "/srv/repos/demo" });
	assertApiProblem(() => parseRequest({ ...base, body: { workspaceId: "ws1", repoPath: "/srv/repos/demo", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { workspaceId: "ws1", cwd: "/home/u/proj", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { repoPath: "/srv/repos/demo", cwd: "/home/u/proj", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { repoPath: "relative/repo", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { repoPath: "/srv/\0bad", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { repoPath: `/${"a".repeat(4096)}`, prompt: "x" } }), 400, "invalid_payload");
	// Direct cwd create + optional worktree / model / thinkingLevel fields (issue #346).
	const cwdDefault = parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "hi", model: "deepseek/deepseek-flash", thinkingLevel: "max" } });
	assert.equal(cwdDefault.kind, "create");
	assert.equal(cwdDefault.target, "/home/u/notes");
	assert.deepEqual(cwdDefault.payload, { prompt: "hi", cwd: "/home/u/notes", model: "deepseek/deepseek-flash", thinkingLevel: "max" });
	const cwdExplicitFalse = parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "hi", worktree: false, model: "deepseek/deepseek-flash", thinkingLevel: "max" } });
	assert.equal(requestFingerprint(cwdDefault), requestFingerprint(cwdExplicitFalse));
	const cwdWorktree = parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "hi", worktree: true } });
	assert.deepEqual(cwdWorktree.payload, { prompt: "hi", cwd: "/home/u/notes", worktree: true });
	assert.notEqual(requestFingerprint(cwdDefault), requestFingerprint(cwdWorktree));
	const wsWithPrefs = parseRequest({ ...base, body: { workspaceId: "ws1", prompt: "x", model: "ollama/glm-5.3:cloud", thinkingLevel: "high" } });
	assert.deepEqual(wsWithPrefs.payload, { prompt: "x", model: "ollama/glm-5.3:cloud", thinkingLevel: "high" });
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "relative/dir", prompt: "x" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "x", worktree: "yes" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "x", model: "no-slash" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "x", model: "a/b c" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "x", model: "a/b\x1b[31m" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ ...base, body: { cwd: "/home/u/notes", prompt: "x", thinkingLevel: "ultra" } }), 400, "invalid_payload");
	// follow-ups accept the optional resumeInterrupted boolean only.
	const followUp = parseRequest({ method: "POST", path: "/v1/sessions/s1/follow-ups", headers, body: { prompt: "x", resumeInterrupted: true } });
	assert.deepEqual(followUp.payload, { prompt: "x", resumeInterrupted: true });
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions/s1/follow-ups", headers, body: { prompt: "x", resumeInterrupted: "yes" } }),
		400,
		"invalid_payload",
	);
	// stop requires the expected runId; archive accepts an optional confirmation.
	assertApiProblem(() => parseRequest({ method: "POST", path: "/v1/sessions/s1/stop", headers, body: {} }), 400, "invalid_payload");
	// runId is bounded to the worker ID format (URL-safe, <= 128 chars).
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions/s1/stop", headers, body: { runId: "r".repeat(129) } }),
		400,
		"invalid_payload",
	);
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions/s1/stop", headers, body: { runId: "bad/id" } }),
		400,
		"invalid_payload",
	);
	const stop = parseRequest({ method: "POST", path: "/v1/sessions/s1/stop", headers, body: { runId: "run_01-abc" } });
	assert.equal(stop.payload.runId, "run_01-abc");
	const archive = parseRequest({ method: "POST", path: "/v1/sessions/s1/archive", headers, body: { discardQueued: true } });
	assert.deepEqual(archive.payload, { discardQueued: true });
});

test("A01: prompts are bounded at 64 KiB", () => {
	const headers = { "idempotency-key": crypto.randomUUID(), "board-worker-generation": "g1" };
	const ok = parseRequest({ method: "POST", path: "/v1/sessions", headers, body: { workspaceId: "ws1", prompt: "x".repeat(64 * 1024) } });
	assert.equal(ok.payload.prompt.length, 64 * 1024);
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions", headers, body: { workspaceId: "ws1", prompt: "x".repeat(64 * 1024 + 1) } }),
		413,
		"prompt_too_large",
	);
	// The bound is on UTF-8 bytes, not code units.
	assertApiProblem(
		() => parseRequest({ method: "POST", path: "/v1/sessions", headers, body: { workspaceId: "ws1", prompt: "界".repeat(64 * 1024) } }),
		413,
		"prompt_too_large",
	);
});

test("A01: fingerprints are canonical, stable, and sensitive to kind/target/payload", () => {
	// Object key insertion order does not affect the fingerprint.
	const a = requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x", nested: { b: 1, a: 2 } } });
	const b = requestFingerprint({ kind: "create", target: "ws1", payload: { nested: { a: 2, b: 1 }, prompt: "x" } });
	assert.equal(a, b);
	assert.match(a, /^[0-9a-f]{64}$/);
	assert.notEqual(a, requestFingerprint({ kind: "create", target: "ws2", payload: { prompt: "x", nested: { b: 1, a: 2 } } }));
	assert.notEqual(a, requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "y", nested: { b: 1, a: 2 } } }));
	// An own "__proto__" JSON key is data: payloads differing only by it must
	// not collide, and it must not vanish from the canonical form.
	const protoA = requestFingerprint({ kind: "create", target: "ws1", payload: JSON.parse('{"prompt":"x","nested":{"__proto__":"a"}}') });
	const protoB = requestFingerprint({ kind: "create", target: "ws1", payload: JSON.parse('{"prompt":"x","nested":{"__proto__":"b"}}') });
	assert.notEqual(protoA, protoB);
	assert.notEqual(protoA, requestFingerprint({ kind: "create", target: "ws1", payload: { prompt: "x", nested: {} } }));
});

test("A01: sanitizer strips OSC/DCS/charset sequences and control bytes", () => {
	// OSC terminated by BEL and by ST (ESC \).
	assert.equal(sanitizeTerminalText("a\x1b]8;;http://x\x07link\x1b]8;;\x07b"), "alinkb");
	assert.equal(sanitizeTerminalText("a\x1b]0;title\x1b\\b"), "ab");
	// DCS payload terminated by ST.
	assert.equal(sanitizeTerminalText("a\x1bPq1;2;3\x1b\\b"), "ab");
	// Charset designation and single-char escapes.
	assert.equal(sanitizeTerminalText("a\x1b(B\x1bc\x1b=b"), "ab");
	// Control bytes stripped except \n and \t; DEL and non-sequence C1 bytes stripped.
	assert.equal(sanitizeTerminalText("a\x00\x07\x08\x0b\x0c\x0d\x1f\x7fb\nc\td"), "ab\nc\td");
	assert.equal(sanitizeTerminalText("a\u0080\u0085\u0096b"), "ab");
	// C1-introduced sequences are consumed whole, parameters and payload too.
	assert.equal(sanitizeTerminalText("a\x9b31m\x9b2Jb"), "ab"); // C1 CSI
	assert.equal(sanitizeTerminalText("a\x9d0;title\x9cb"), "ab"); // C1 OSC, C1 ST
	assert.equal(sanitizeTerminalText("a\x9d0;title\x1b\\b"), "ab"); // C1 OSC, 7-bit ST
	assert.equal(sanitizeTerminalText("a\x90q1;2\x9cb"), "ab"); // C1 DCS
	assert.equal(sanitizeTerminalText("a\x9eignored\x9cb"), "ab"); // C1 PM
	assert.equal(sanitizeTerminalText("a\x1b]0;t\x9cb"), "ab"); // 7-bit OSC, C1 ST
	// Adjacent text on both sides of a sequence survives intact.
	assert.equal(sanitizeTerminalText("pre\x9b31mmid\x9d8;;http://x\x07post"), "premidpost");
	// Non-string input yields an empty string instead of throwing.
	assert.equal(sanitizeTerminalText(undefined), "");
	assert.equal(sanitizeTerminalText(null), "");
});

test("A01: errorBody renders an ApiProblem and shields unexpected errors", () => {
	const problem = new ApiProblem(409, "request_conflict", "conflicting payload");
	assert.equal(problem instanceof Error, true);
	assert.equal(problem.status, 409);
	assert.equal(problem.code, "request_conflict");
	assert.deepEqual(errorBody(problem), { status: 409, code: "request_conflict", message: "conflicting payload" });
	const fallback = errorBody(new Error("boom"));
	assert.equal(fallback.status, 500);
	assert.equal(fallback.code, "internal_error");
});

test("Issue #370: set_session_state validates action enum and rejects malformed payloads", () => {
	for (const action of ["hold", "resume", "complete"]) {
		const req = parseRequest({ method: "POST", path: "/v1/sessions/s1/state", headers: {}, body: { action } });
		assert.equal(req.kind, "set_session_state");
		assert.equal(req.target, "s1");
		assert.deepEqual(req.payload, { action });
		assert.equal(req.requestId, null);
		assert.equal(req.generation, null);
	}
	assertApiProblem(() => parseRequest({ method: "POST", path: "/v1/sessions/s1/state", headers: {}, body: {} }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ method: "POST", path: "/v1/sessions/s1/state", headers: {}, body: { action: "archive" } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ method: "POST", path: "/v1/sessions/s1/state", headers: {}, body: { action: "hold", extra: true } }), 400, "invalid_payload");
	assertApiProblem(() => parseRequest({ method: "GET", path: "/v1/sessions/s1/state", headers: {} }), 405, "method_not_allowed");
	assertApiProblem(() => parseRequest({ method: "POST", path: "/v1/sessions/bad..id/state", headers: {}, body: { action: "hold" } }), 400, "invalid_payload");
});

/** Assert that fn throws an ApiProblem with the exact status and code. */
function assertApiProblem(fn, status, code) {
	try {
		fn();
	} catch (err) {
		assert.ok(err instanceof ApiProblem, `expected ApiProblem, got ${err}`);
		assert.equal(err.status, status, err.message);
		assert.equal(err.code, code, err.message);
		return;
	}
	assert.fail(`expected ApiProblem ${status} ${code}`);
}
