import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	createTaskTimeMetricsCache,
	deriveTaskTimeMetrics,
	entryTimestampMs,
	formatDurationMs,
	formatEvidenceTimeMetrics,
	formatPeekTimeMetrics,
	parseSessionMetricsStructure,
	projectTaskTimeMetrics,
} from "../src/core/session-metrics.mjs";
import { buildApprovePlanPrompt } from "../src/core/steering-prompts.mjs";
import { createView, readMeta, readState, writeMeta, writeState } from "../src/core/store.mjs";
import { createService } from "../src/runtime/service.mjs";
import * as P from "../src/core/paths.mjs";

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const S = 1000;
const M = 60 * S;
const H = 60 * M;

const iso = (offsetMs) => new Date(T0 + offsetMs).toISOString();
const jsonl = (entries) => entries.map((e) => JSON.stringify(e)).join("\n");

function assertPartitionIdentity(metrics, label = "") {
	assert.equal(
		metrics.agentMs + metrics.interRoundWaitMs + metrics.holdingMs,
		metrics.lifetimeMs,
		`${label}: agentMs + interRoundWaitMs + holdingMs must equal lifetimeMs`,
	);
	assert.ok(metrics.agentMs >= 0, `${label}: agentMs >= 0`);
	assert.ok(metrics.interRoundWaitMs >= 0, `${label}: interRoundWaitMs >= 0`);
	assert.ok(metrics.holdingMs >= 0, `${label}: holdingMs >= 0`);
}

test("entryTimestampMs parses ISO entry timestamps, numeric message timestamps, and handles invalid inputs", () => {
	assert.equal(entryTimestampMs({ timestamp: iso(5 * S) }), T0 + 5 * S);
	assert.equal(entryTimestampMs({ timestamp: "", message: { timestamp: T0 + 9 * S } }), T0 + 9 * S);
	assert.equal(entryTimestampMs({ timestamp: "not-a-date", message: { timestamp: T0 + 12 * S } }), T0 + 12 * S);
	assert.equal(entryTimestampMs({ timestamp: "bad" }), null);
	assert.equal(entryTimestampMs(null), null);
});

test("active-branch semantics exclude abandoned branches and tolerate torn trailing lines (A1)", () => {
	const text = [
		JSON.stringify({ type: "session", id: "s1", cwd: "/repo", timestamp: iso(0) }),
		JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: iso(2 * S), message: { role: "user", content: "initial task" } }),
		JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: iso(32 * S), message: { role: "assistant", content: "done v1", stopReason: "stop" } }),
		// Abandoned sibling branch off e2: 10 minutes of work that must NOT count.
		JSON.stringify({ type: "message", id: "ab1", parentId: "e2", timestamp: iso(2 * M), message: { role: "user", content: "abandoned try" } }),
		JSON.stringify({ type: "message", id: "ab2", parentId: "ab1", timestamp: iso(12 * M), message: { role: "assistant", content: "abandoned answer", stopReason: "stop" } }),
		// Active branch continues from e2 (leaf is e4).
		JSON.stringify({ type: "message", id: "e3", parentId: "e2", timestamp: iso(5 * M), message: { role: "user", content: "follow up on active branch" } }),
		JSON.stringify({ type: "message", id: "e4", parentId: "e3", timestamp: iso(6 * M), message: { role: "assistant", content: "final answer", stopReason: "stop" } }),
		'{"type":"message","id":"torn","parentId":"e4"',
	].join("\n");

	const metrics = deriveTaskTimeMetrics(text, {
		createdAt: T0,
		archived: true,
		archivedAt: T0 + 10 * M,
		now: T0 + 10 * M,
	});

	assertPartitionIdentity(metrics, "abandoned-branch");
	assert.equal(metrics.lifetimeMs, 10 * M);
	// Round 1 (dispatch): [2s, 32s] = 30s. Round 2 (human): [5m, 6m] = 60s. Total agentMs = 90s.
	assert.equal(metrics.agentMs, 90 * S);
	// Pre-first-round 2s + between-rounds (5m - 32s = 4m28s) = 4m30s.
	assert.equal(metrics.interRoundWaitMs, 4 * M + 30 * S);
	// Holding: 10m - 6m = 4m.
	assert.equal(metrics.holdingMs, 4 * M);
	assert.equal(metrics.humanMessages, 1, "initial dispatch excluded; abandoned user excluded");
	assert.equal(metrics.humanRuns, 1);
	assert.equal(metrics.modelTurns, 2, "only active-branch assistant turns count");
	assert.equal(metrics.roundIntervals, 2);
	assert.equal(metrics.openEnded, false);
	assert.equal(metrics.archiveTimeApproximate, false);
});

test("post-settle epilogue writes do not inflate agent time (A2)", () => {
	const text = jsonl([
		{ type: "session", id: "s2", cwd: "/repo", timestamp: iso(0) },
		{ type: "message", id: "u1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "fix bug" } },
		{ type: "message", id: "a1", parentId: "u1", timestamp: iso(41 * S), message: { role: "assistant", content: "fixed", stopReason: "stop" } },
		// Epilogue writes appended after settle: session_info (+2s), auto-rename (+3s), recap (+5m).
		{ type: "session_info", id: "ep1", parentId: "a1", timestamp: iso(43 * S), name: "Fix bug" },
		{ type: "custom", id: "ep2", parentId: "ep1", timestamp: iso(44 * S), customType: "auto-rename-state", data: {} },
		{ type: "custom", id: "ep3", parentId: "ep2", timestamp: iso(45 * S), customType: "pi-autoname-state", data: {} },
		{ type: "model_change", id: "ep4", parentId: "ep3", timestamp: iso(2 * M), provider: "p", modelId: "m" },
		{ type: "custom", id: "ep5", parentId: "ep4", timestamp: iso(6 * M), customType: "pi-recap:state", data: {} },
	]);

	const metrics = deriveTaskTimeMetrics(text, {
		createdAt: T0,
		archived: true,
		archivedAt: T0 + 10 * M,
	});

	assertPartitionIdentity(metrics, "epilogue");
	assert.equal(metrics.agentMs, 40 * S, "epilogue writes up to +6m must not extend agentMs past 41s");
	assert.equal(metrics.holdingMs, 10 * M - 41 * S);
});

test("mid-run steering stays in same round (H1+1, H2 unchanged) and Alt+Enter queued follow-up opens contiguous new run (A3)", () => {
	const text = jsonl([
		{ type: "session", id: "s3", cwd: "/repo", timestamp: iso(0) },
		{ type: "message", id: "d1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "dispatch prompt" } },
		{ type: "message", id: "a1", parentId: "d1", timestamp: iso(11 * S), message: { role: "assistant", content: "ready", stopReason: "stop" } },
		// Human starts round 2 at 60s.
		{ type: "message", id: "h1", parentId: "a1", timestamp: iso(60 * S), message: { role: "user", content: "refactor module" } },
		{ type: "message", id: "a2", parentId: "h1", timestamp: iso(70 * S), message: { role: "assistant", content: [{ type: "toolCall", name: "read" }], stopReason: "toolUse" } },
		{ type: "message", id: "t1", parentId: "a2", timestamp: iso(75 * S), message: { role: "toolResult", toolName: "read", content: "ok" } },
		// Mid-run steering injected after toolResult: H1+1, H2 unchanged, same interval.
		{ type: "message", id: "steer1", parentId: "t1", timestamp: iso(80 * S), message: { role: "user", content: "keep the export name" } },
		{ type: "message", id: "a3", parentId: "steer1", timestamp: iso(100 * S), message: { role: "assistant", content: "done refactoring", stopReason: "stop" } },
		// Alt+Enter queued follow-up delivered immediately at 100s (0ms gap): new run (H1+1, H2+1), contiguous wall-clock.
		{ type: "message", id: "q1", parentId: "a3", timestamp: iso(100 * S), message: { role: "user", content: "now run tests" } },
		{ type: "message", id: "a4", parentId: "q1", timestamp: iso(130 * S), message: { role: "assistant", content: "all green", stopReason: "stop" } },
	]);

	const metrics = deriveTaskTimeMetrics(text, {
		createdAt: T0,
		archived: true,
		archivedAt: T0 + 200 * S,
	});

	assertPartitionIdentity(metrics, "steering-and-queued");
	assert.equal(metrics.humanMessages, 3, "H1 counts h1 + steer1 + q1 (excludes dispatch)");
	assert.equal(metrics.humanRuns, 2, "H2 counts h1 + q1 (steer1 stays in h1's round)");
	assert.equal(metrics.modelTurns, 4);
	// Dispatch [1s, 11s] = 10s; merged [60s, 100s] + [100s, 130s] = [60s, 130s] = 70s; total = 80s.
	assert.equal(metrics.agentMs, 80 * S);
	assert.equal(metrics.roundIntervals, 2, "contiguous [60s,100s] and [100s,130s] merge into one continuous wall-clock interval");
	assert.equal(metrics.interRoundWaitMs, 1 * S + 49 * S);
	assert.equal(metrics.holdingMs, 70 * S);
});

test("auto-retry, compaction, non-human user messages, custom_message, and H3 deduplication (A4)", () => {
	const planApprovalText = buildApprovePlanPrompt("Step 1: edit code");
	const text = jsonl([
		{ type: "session", id: "s4", cwd: "/repo", timestamp: iso(0) },
		// Explicit dispatch origin
		{ type: "message", id: "e1", parentId: null, timestamp: iso(0), origin: "dispatch", message: { role: "user", content: "plan the feature" } },
		// Error + automatic retry + compaction continuation — all inside the same round!
		{ type: "message", id: "e2", parentId: "e1", timestamp: iso(10 * S), message: { role: "assistant", content: "", stopReason: "error", errorMessage: "rate limit" } },
		{ type: "compaction", id: "e3", parentId: "e2", timestamp: iso(20 * S), summary: "compacted" },
		{ type: "message", id: "e4", parentId: "e3", timestamp: iso(35 * S), message: { role: "assistant", content: "here is the plan", stopReason: "stop" } },
		// Plan approval prompt (non-human for H1/H2, deduplicated with steeringHistory into H3=1, counts as agent time)
		{ type: "message", id: "e5", parentId: "e4", timestamp: iso(100 * S), message: { role: "user", content: planApprovalText } },
		{ type: "message", id: "e6", parentId: "e5", timestamp: iso(140 * S), message: { role: "assistant", content: "implemented", stopReason: "stop" } },
		// Drained board follow-up matched from queue.json
		{ type: "message", id: "e7", parentId: "e6", timestamp: iso(200 * S), message: { role: "user", content: "run verification" } },
		{ type: "message", id: "e8", parentId: "e7", timestamp: iso(230 * S), message: { role: "assistant", content: "verified", stopReason: "stop" } },
		// Extension heartbeat prefix
		{ type: "message", id: "e9", parentId: "e8", timestamp: iso(300 * S), message: { role: "user", content: "[heartbeat] check status" } },
		{ type: "message", id: "e10", parentId: "e9", timestamp: iso(310 * S), message: { role: "assistant", content: "alive", stopReason: "stop" } },
		// Extension custom_message that triggers a real assistant response (counts as agent time, not H1/H2)
		{ type: "custom_message", id: "e11", parentId: "e10", timestamp: iso(400 * S), customType: "subagent-notify", content: "subagent done" },
		{ type: "message", id: "e12", parentId: "e11", timestamp: iso(420 * S), message: { role: "assistant", content: "merged subagent result", stopReason: "stop" } },
		// Passive custom_message with NO following assistant reply (must NOT add agent time)
		{ type: "custom_message", id: "e13", parentId: "e12", timestamp: iso(500 * S), customType: "subagent-wait-subscription", content: "subscribed" },
		// One genuine human reply with explicit origin
		{ type: "message", id: "e14", parentId: "e13", timestamp: iso(600 * S), origin: "reply", message: { role: "user", content: "looks good, ship it" } },
		{ type: "message", id: "e15", parentId: "e14", timestamp: iso(625 * S), message: { role: "assistant", content: "pushed", stopReason: "stop" } },
	]);

	const metrics = deriveTaskTimeMetrics(text, {
		createdAt: T0,
		archived: true,
		archivedAt: T0 + 700 * S,
		steeringHistory: [
			{ at: T0 + 98 * S, action: "approve_plan" }, // paired with e5 at 100s -> counts once!
			{ at: T0 + 50 * S, action: "request_plan_changes" }, // second UI action -> H3 = 2
		],
		followUps: [
			{ kind: "reply", text: "run verification", status: "completed", source: "board" },
		],
	});

	assertPartitionIdentity(metrics, "non-human-and-retry");
	assert.equal(metrics.humanMessages, 1, "only explicit human reply counts in H1");
	assert.equal(metrics.humanRuns, 1, "only explicit human reply counts in H2");
	assert.equal(metrics.uiActions, 2, "H3 deduplicates approve_plan + template prompt and includes request_plan_changes");
	assert.equal(metrics.modelTurns, 7);
	// Intervals: [0,35] (35s) + [100,140] (40s) + [200,230] (30s) + [300,310] (10s) + [400,420] (20s) + [600,625] (25s) = 160s
	assert.equal(metrics.agentMs, 160 * S);
	assert.equal(metrics.holdingMs, 75 * S);
	assert.equal(metrics.originApproximate, false, "every user message had deterministic attribution");
	assert.equal(metrics.h3Approximate, true, "Phase 1 still marks H3 approximate");
	assert.equal(metrics.approximate, true);
});

test("archive-while-running clips interval at archive timestamp; crashed dead session does not inflate agentMs (A5)", () => {
	// Case 1: entries continue past archive timestamp
	const runningText = jsonl([
		{ type: "session", id: "s5", cwd: "/repo", timestamp: iso(0) },
		{ type: "message", id: "u1", parentId: null, timestamp: iso(10 * S), message: { role: "user", content: "long job" } },
		{ type: "message", id: "a1", parentId: "u1", timestamp: iso(25 * S), message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }], stopReason: "toolUse" } },
		// Archived at 40s while bash is still running; toolResult + final assistant arrive at 60s & 70s.
		{ type: "message", id: "t1", parentId: "a1", timestamp: iso(60 * S), message: { role: "toolResult", toolName: "bash", content: "done" } },
		{ type: "message", id: "a2", parentId: "t1", timestamp: iso(70 * S), message: { role: "assistant", content: "finished", stopReason: "stop" } },
	]);

	const clipped = deriveTaskTimeMetrics(runningText, {
		createdAt: T0,
		archived: true,
		archivedAt: T0 + 40 * S,
	});
	assertPartitionIdentity(clipped, "archive-while-running");
	assert.equal(clipped.lifetimeMs, 40 * S);
	assert.equal(clipped.agentMs, 30 * S, "interval [10s, 70s] clipped at archive 40s -> 30s");
	assert.equal(clipped.holdingMs, 0);
	assert.equal(clipped.modelTurns, 1, "post-archive assistant turn excluded");

	// Case 2: dead session crashed after toolResult at 25s, archived 1 hour later with no further entries
	const crashedText = jsonl([
		{ type: "session", id: "s5b", cwd: "/repo", timestamp: iso(0) },
		{ type: "message", id: "u1", parentId: null, timestamp: iso(10 * S), message: { role: "user", content: "job" } },
		{ type: "message", id: "t1", parentId: "u1", timestamp: iso(25 * S), message: { role: "toolResult", toolName: "bash", content: "boom" } },
	]);

	const dead = deriveTaskTimeMetrics(crashedText, {
		createdAt: T0,
		archived: true,
		updatedAt: T0 + 1 * H,
	});
	assertPartitionIdentity(dead, "crashed-archived");
	assert.equal(dead.agentMs, 15 * S, "does not turn 1h of dead holding into agent time");
	assert.equal(dead.holdingMs, 1 * H - 25 * S);
	assert.equal(dead.archiveTimeApproximate, true, "fell back to updatedAt");
});

test("adopted / forked session clips entries earlier than createdAt and counts first post-adopt message as human (A5)", () => {
	const text = jsonl([
		{ type: "session", id: "s6", cwd: "/repo", timestamp: iso(-2 * H), parentSession: "/old/session.jsonl" },
		// Pre-adoption history (2 hours before board view creation) — must be completely excluded!
		{ type: "message", id: "old1", parentId: null, timestamp: iso(-2 * H), message: { role: "user", content: "old task" } },
		{ type: "message", id: "old2", parentId: "old1", timestamp: iso(-1 * H), message: { role: "assistant", content: "old reply", stopReason: "stop" } },
		// Board adopts session at T0; user replies 5s later (must count as human, NOT board dispatch!).
		{ type: "message", id: "new1", parentId: "old2", timestamp: iso(5 * S), message: { role: "user", content: "continue in background" } },
		{ type: "message", id: "new2", parentId: "new1", timestamp: iso(35 * S), message: { role: "assistant", content: "continued", stopReason: "stop" } },
	]);

	const metrics = deriveTaskTimeMetrics(text, {
		createdAt: T0,
		archived: false,
		now: T0 + 100 * S,
	});

	assertPartitionIdentity(metrics, "adopted-open");
	assert.equal(metrics.lifetimeMs, 100 * S);
	assert.equal(metrics.agentMs, 30 * S);
	assert.equal(metrics.interRoundWaitMs, 5 * S);
	assert.equal(metrics.holdingMs, 65 * S);
	assert.equal(metrics.humanMessages, 1, "post-adoption user message is human, not heuristic board dispatch");
	assert.equal(metrics.humanRuns, 1);
	assert.equal(metrics.modelTurns, 1);
	assert.equal(metrics.openEnded, true);
});

test("open live row with isRunning=true extends active round smoothly to now and handles empty/skewed sessions (A5)", () => {
	const liveText = jsonl([
		{ type: "message", id: "u1", parentId: null, timestamp: iso(5 * S), message: { role: "user", content: "build project" } },
	]);
	const structure = parseSessionMetricsStructure(liveText, { createdAt: T0 });
	const t30 = projectTaskTimeMetrics(structure, { createdAt: T0, archived: false, now: T0 + 30 * S, isRunning: true });
	const t60 = projectTaskTimeMetrics(structure, { createdAt: T0, archived: false, now: T0 + 60 * S, isRunning: true });

	assertPartitionIdentity(t30, "live-t30");
	assertPartitionIdentity(t60, "live-t60");
	assert.equal(t30.agentMs, 25 * S);
	assert.equal(t30.holdingMs, 0);
	assert.equal(t60.agentMs, 55 * S);
	assert.equal(t60.holdingMs, 0);

	// Empty session: all lifetime is interRoundWaitMs, holdingMs = 0
	const empty = deriveTaskTimeMetrics("", { createdAt: T0, archived: false, now: T0 + 120 * S });
	assertPartitionIdentity(empty, "empty");
	assert.equal(empty.agentMs, 0);
	assert.equal(empty.interRoundWaitMs, 120 * S);
	assert.equal(empty.holdingMs, 0);
	assert.equal(empty.openEnded, true);

	// Clock skew: updatedAt < createdAt clamps cleanly to 0
	const skewed = deriveTaskTimeMetrics("", { createdAt: T0 + 50 * S, archived: true, updatedAt: T0 });
	assertPartitionIdentity(skewed, "skewed");
	assert.equal(skewed.lifetimeMs, 0);
});

test("mtime+size structural cache avoids re-reading unchanged files across advancing now and invalidates on append (A6)", () => {
	const dir = mkdtempSync(join(tmpdir(), "agent-board-metrics-cache-"));
	try {
		const sessionFile = join(dir, "s1.jsonl");
		writeFileSync(
			sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "start" } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: iso(21 * S), message: { role: "assistant", content: "ok", stopReason: "stop" } },
			]) + "\n",
		);

		let readCount = 0;
		const cache = createTaskTimeMetricsCache({
			maxEntries: 2,
			readFileSync: (p, enc) => {
				if (p === sessionFile) readCount += 1;
				return readFileSync(p, enc);
			},
			statSync,
		});

		const first = cache.get({ viewId: "v1", sessionFile, createdAt: T0, archived: false, now: T0 + 60 * S });
		assert.equal(first.ok, true);
		assert.equal(first.available, true);
		assert.equal(first.cached, false);
		assert.equal(first.metrics.holdingMs, 39 * S);
		assert.equal(readCount, 1);

		// Repeated call with advancing `now` must hit cache with ZERO extra disk read!
		const second = cache.get({ viewId: "v1", sessionFile, createdAt: T0, archived: false, now: T0 + 120 * S });
		assert.equal(second.ok, true);
		assert.equal(second.available, true);
		assert.equal(second.cached, true);
		assert.equal(second.metrics.holdingMs, 99 * S);
		assert.equal(second.metrics.lifetimeMs, 120 * S);
		assert.equal(readCount, 1, "cache hit must not re-read sessionFile");

		// Appending to sessionFile changes size/mtime -> cache miss and fresh metrics.
		writeFileSync(
			sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "start" } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: iso(21 * S), message: { role: "assistant", content: "ok", stopReason: "stop" } },
				{ type: "message", id: "u2", parentId: "a1", timestamp: iso(80 * S), message: { role: "user", content: "second round" } },
				{ type: "message", id: "a2", parentId: "u2", timestamp: iso(100 * S), message: { role: "assistant", content: "done 2", stopReason: "stop" } },
			]) + "\n",
		);
		const third = cache.get({ viewId: "v1", sessionFile, createdAt: T0, archived: false, now: T0 + 120 * S });
		assert.equal(third.ok, true);
		assert.equal(third.available, true);
		assert.equal(third.cached, false);
		assert.equal(third.metrics.agentMs, 40 * S);
		assert.equal(third.metrics.humanMessages, 1);
		assert.equal(readCount, 2);

		// Missing session file degrades cleanly without throwing.
		const missing = cache.get({ viewId: "v-missing", sessionFile: join(dir, "nope.jsonl"), createdAt: T0, now: T0 + 10 * S });
		assert.deepEqual(missing, { ok: true, available: false, reason: "Session file not created yet." });

		// Bounded eviction respects maxEntries = 2.
		const f2 = join(dir, "s2.jsonl");
		const f3 = join(dir, "s3.jsonl");
		writeFileSync(f2, "");
		writeFileSync(f3, "");
		cache.get({ viewId: "v2", sessionFile: f2, createdAt: T0, now: T0 + 10 * S });
		cache.get({ viewId: "v3", sessionFile: f3, createdAt: T0, now: T0 + 10 * S });
		assert.equal(cache.stats().size, 2);
		cache.clear();
		assert.equal(cache.stats().size, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("service.metrics serves both live and archived rows, and handles missing/remote/unknown views (A6)", () => {
	const root = mkdtempSync(join(tmpdir(), "agent-board-service-metrics-"));
	try {
		const created = createView(root, { id: "v-live", name: "live task", cwd: root });
		// Adjust createdAt to deterministic T0
		const metaLive = readMeta(root, created.id);
		metaLive.createdAt = T0;
		writeMeta(root, metaLive);
		writeFileSync(
			metaLive.sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(2 * S), message: { role: "user", content: "dispatch" } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: iso(22 * S), message: { role: "assistant", content: "done", stopReason: "stop" } },
			]) + "\n",
		);

		const archivedView = createView(root, { id: "v-arch", name: "archived task", cwd: root });
		const metaArch = readMeta(root, archivedView.id);
		metaArch.createdAt = T0;
		metaArch.archived = true;
		writeMeta(root, metaArch);
		// Stamp deterministic updatedAt directly without mutating via writeMeta again
		const archMetaJson = JSON.parse(readFileSync(P.metaPath(root, archivedView.id), "utf8"));
		archMetaJson.updatedAt = T0 + 5 * M;
		writeFileSync(P.metaPath(root, archivedView.id), JSON.stringify(archMetaJson));
		writeFileSync(
			metaArch.sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "dispatch" } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: iso(61 * S), message: { role: "assistant", content: "done", stopReason: "stop" } },
			]) + "\n",
		);

		const remoteView = createView(root, { id: "v-remote", name: "remote task", cwd: root });
		const metaRemote = readMeta(root, remoteView.id);
		metaRemote.remote = { workspaceId: "ws1", workerId: "w1", hostLabel: "box" };
		writeMeta(root, metaRemote);

		const service = createService({
			root,
			runnerScript: "/no/runner.mjs",
			piCommand: "pi",
			piArgsPrefix: [],
			defaultCwd: root,
			now: () => T0 + 10 * M,
			scheduleScreenLogGc: false,
		});

		const liveRes = service.metrics("v-live");
		assert.equal(liveRes.ok, true);
		assert.equal(liveRes.available, true);
		assert.equal(liveRes.metrics.openEnded, true);
		assert.equal(liveRes.metrics.agentMs, 20 * S);
		assert.equal(liveRes.metrics.lifetimeMs, 10 * M);

		// Archived row is still queryable by viewId!
		const archRes = service.metrics("v-arch");
		assert.equal(archRes.ok, true);
		assert.equal(archRes.available, true);
		assert.equal(archRes.metrics.openEnded, false);
		assert.equal(archRes.metrics.archiveTimeApproximate, true);
		assert.equal(archRes.metrics.lifetimeMs, 5 * M);
		assert.equal(archRes.metrics.agentMs, 60 * S);

		const remoteRes = service.metrics("v-remote");
		assert.deepEqual(remoteRes, { ok: true, available: false, reason: "Local session file unavailable (remote)." });

		const unknownRes = service.metrics("does-not-exist");
		assert.deepEqual(unknownRes, { ok: false, error: "Unknown session" });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("service.metrics threads archivedWhileRunning when archived mid-run with no post-archive entries (CR #1)", () => {
	const root = mkdtempSync(join(tmpdir(), "agent-board-service-archive-running-"));
	try {
		// Case 1: archived while running (archiveView transitions busy row to semanticState="stopped");
		// runner killed mid-tool-call so no session entries land after archive window end.
		const stoppedView = createView(root, { id: "v-stopped", name: "archived mid-run", cwd: root });
		const metaStopped = readMeta(root, stoppedView.id);
		metaStopped.createdAt = T0;
		metaStopped.archived = true;
		writeMeta(root, metaStopped);
		const stoppedMetaJson = JSON.parse(readFileSync(P.metaPath(root, stoppedView.id), "utf8"));
		stoppedMetaJson.updatedAt = T0 + 40 * S;
		writeFileSync(P.metaPath(root, stoppedView.id), JSON.stringify(stoppedMetaJson));
		const stoppedState = readState(root, stoppedView.id);
		stoppedState.semanticState = "stopped";
		stoppedState.processState = "exited";
		writeState(root, stoppedState);
		writeFileSync(
			metaStopped.sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(10 * S), message: { role: "user", content: "long tool call" } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: iso(20 * S), message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }], stopReason: "toolUse" } },
			]) + "\n",
		);

		// Case 2: crashed/failed row archived 1h later — must NOT inflate agentMs to archive time.
		const failedView = createView(root, { id: "v-failed", name: "crashed row", cwd: root });
		const metaFailed = readMeta(root, failedView.id);
		metaFailed.createdAt = T0;
		metaFailed.archived = true;
		writeMeta(root, metaFailed);
		const failedMetaJson = JSON.parse(readFileSync(P.metaPath(root, failedView.id), "utf8"));
		failedMetaJson.updatedAt = T0 + 1 * H;
		writeFileSync(P.metaPath(root, failedView.id), JSON.stringify(failedMetaJson));
		const failedState = readState(root, failedView.id);
		failedState.semanticState = "failed";
		failedState.processState = "exited";
		writeState(root, failedState);
		writeFileSync(
			metaFailed.sessionFile,
			jsonl([
				{ type: "message", id: "u1", parentId: null, timestamp: iso(10 * S), message: { role: "user", content: "crash job" } },
				{ type: "message", id: "t1", parentId: "u1", timestamp: iso(25 * S), message: { role: "toolResult", toolName: "bash", content: "boom" } },
			]) + "\n",
		);

		const service = createService({
			root,
			runnerScript: "/no/runner.mjs",
			piCommand: "pi",
			piArgsPrefix: [],
			defaultCwd: root,
			now: () => T0 + 2 * H,
			scheduleScreenLogGc: false,
		});

		const stoppedRes = service.metrics("v-stopped");
		assert.equal(stoppedRes.ok, true);
		assert.equal(stoppedRes.available, true);
		assertPartitionIdentity(stoppedRes.metrics, "service-archive-while-running");
		assert.equal(stoppedRes.metrics.lifetimeMs, 40 * S);
		assert.equal(stoppedRes.metrics.agentMs, 30 * S, "in-flight tail [10s, 40s] counted as agentMs, not holdingMs");
		assert.equal(stoppedRes.metrics.holdingMs, 0);

		const failedRes = service.metrics("v-failed");
		assert.equal(failedRes.ok, true);
		assert.equal(failedRes.available, true);
		assertPartitionIdentity(failedRes.metrics, "service-crashed-archived");
		assert.equal(failedRes.metrics.agentMs, 15 * S, "failed row stops at lastActivity (25s), not archive time (1h)");
		assert.equal(failedRes.metrics.holdingMs, 1 * H - 25 * S);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("pure duration and panel formatters produce readable output with approx/open qualifiers", () => {
	assert.equal(formatDurationMs(0), "0s");
	assert.equal(formatDurationMs(45 * S), "45s");
	assert.equal(formatDurationMs(18 * M + 12 * S), "18m 12s");
	assert.equal(formatDurationMs(2 * H + 15 * M), "2h 15m");
	assert.equal(formatDurationMs(3 * 24 * H + 4 * H), "3d 4h");
	assert.equal(formatDurationMs(Number.NaN), "—");

	const sample = deriveTaskTimeMetrics(
		jsonl([
			{ type: "message", id: "u1", parentId: null, timestamp: iso(1 * S), message: { role: "user", content: "dispatch" } },
			{ type: "message", id: "a1", parentId: "u1", timestamp: iso(61 * S), message: { role: "assistant", content: "done", stopReason: "stop" } },
			{ type: "message", id: "u2", parentId: "a1", timestamp: iso(5 * M), message: { role: "user", content: "check" } },
			{ type: "message", id: "a2", parentId: "u2", timestamp: iso(6 * M), message: { role: "assistant", content: "ok", stopReason: "stop" } },
		]),
		{ createdAt: T0, archived: false, now: T0 + 10 * M },
	);

	const peek = formatPeekTimeMetrics(sample);
	assert.match(peek.heading, /Time metrics \(approx · open\)/);
	assert.equal(peek.lines.length, 2);
	assert.match(peek.lines[0], /Lifetime 10m · Agent 2m \(20%\) · Wait 4m · Hold 4m/);
	assert.match(peek.lines[1], /1 msgs \(H1\) · 1 rounds \(H2\) · 0 UI \(H3\) · 2 turns/);

	const evidence = formatEvidenceTimeMetrics(sample).join("\n");
	assert.match(evidence, /Time metrics \(approximate · open-ended\)/);
	assert.match(evidence, /Lifetime: 10m \(open — measured to now\)/);
	assert.match(evidence, /Agent work: 2m \(20% of lifetime · 2 intervals\)/);
	assert.match(evidence, /Inter-round wait: 4m/);
	assert.match(evidence, /Post-completion holding: 4m/);
	assert.match(evidence, /Interactions: 1 human msgs \(H1\) · 1 human rounds \(H2\) · 0 UI actions \(H3\)/);
	assert.match(evidence, /Model turns: 2/);
	assert.match(evidence, /Phase 1 read-only/);
});
