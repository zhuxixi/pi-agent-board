import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as P from "../src/core/paths.mjs";
import { readCodeRefs, writeCodeRefs } from "../src/core/code-refs-store.mjs";
import {
	addToRoster,
	clearSessionFileIndexForTests,
	createView,
	findViewIdBySessionFile,
	invalidateSessionFileIndex,
	listRows,
	loadRow,
	readLaunchPrefs,
	readMeta,
	readRoster,
	readState,
	readHost,
	readStatus,
	readViewArtifactSummaries,
	removeFromRoster,
	writeHost,
	writeHostPid,
	writeLaunchPrefs,
	writeMeta,
	writeState,
	writeStatus,
} from "../src/core/store.mjs";

function freshRoot() {
	return mkdtempSync(join(tmpdir(), "agentview-store-"));
}

test("launch prefs carry screen log knobs with null defaults", () => {
	const root = freshRoot();
	try {
		const prefs = readLaunchPrefs(root);
		assert.equal(prefs.screenLogRetentionDays, null);
		assert.equal(prefs.screenLogMaxSize, null);
		writeLaunchPrefs(root, { cwd: "/tmp/x", screenLogRetentionDays: 3, screenLogMaxSize: 2048 });
		const next = readLaunchPrefs(root);
		assert.equal(next.screenLogRetentionDays, 3);
		assert.equal(next.screenLogMaxSize, 2048);
		assert.equal(next.cwd, "/tmp/x"); // existing fields untouched
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("merge-then-save preserves screen log knobs (dashboard dispatch contract)", () => {
	const root = freshRoot();
	try {
		// Hand-edited knobs live in launch-prefs.json; the dashboard UI manages
		// only cwd/model/thinkingLevel. The fix merges current prefs before
		// saving, so the knobs must survive the round trip.
		writeLaunchPrefs(root, { screenLogRetentionDays: 3, screenLogMaxSize: 2048 });
		const current = readLaunchPrefs(root);
		writeLaunchPrefs(root, { ...current, cwd: "/new/cwd", model: "m1", thinkingLevel: "low" });
		const after = readLaunchPrefs(root);
		assert.equal(after.screenLogRetentionDays, 3);
		assert.equal(after.screenLogMaxSize, 2048);
		assert.equal(after.cwd, "/new/cwd");
		assert.equal(after.model, "m1");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createView writes meta, state, roster, session path", () => {
	const root = freshRoot();
	try {
		const meta = createView(root, { id: "view_a", name: "fix-bug", cwd: "/repo", repoRoot: "/repo" });
		assert.equal(meta.id, "view_a");
		assert.equal(meta.sessionFile, P.sessionFilePath(root, "view_a"));
		assert.equal(meta.kind, "pi-session");
		assert.equal(meta.archived, false);

		const reread = readMeta(root, "view_a");
		assert.deepEqual(reread, meta);

		const state = readState(root, "view_a");
		assert.equal(state.semanticState, "queued");

		const roster = readRoster(root);
		assert.deepEqual(roster.views, ["view_a"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("roster add/remove is idempotent", () => {
	const root = freshRoot();
	try {
		addToRoster(root, "v1");
		addToRoster(root, "v1");
		addToRoster(root, "v2");
		assert.deepEqual(readRoster(root).views, ["v1", "v2"]);
		removeFromRoster(root, "v1");
		assert.deepEqual(readRoster(root).views, ["v2"]);
		removeFromRoster(root, "missing");
		assert.deepEqual(readRoster(root).views, ["v2"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("listRows excludes archived by default", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const m2 = createView(root, { id: "v2", name: "b", cwd: "/r" });
		m2.archived = true;
		writeMeta(root, m2);

		const visible = listRows(root);
		assert.deepEqual(visible.map((r) => r.meta.id), ["v1"]);

		const all = listRows(root, { includeArchived: true });
		assert.deepEqual(all.map((r) => r.meta.id).sort(), ["v1", "v2"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("loadRow treats foreground-mirrored processState as alive without a pid", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const state = readState(root, "v1");
		state.currentRunId = null;
		state.semanticState = "working";
		state.processState = "alive";
		writeState(root, state);

		const row = loadRow(root, "v1");
		assert.equal(row.alive, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("host status round-trips and loadRow exposes hostAlive", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const host = {
			version: 1,
			viewId: "v1",
			mode: "pty",
			runnerPid: process.pid,
			childPid: process.pid,
			socketPath: P.controlSocketPath(root, "v1"),
			state: "alive",
			startedAt: 1,
			lastSeenAt: 2,
			endedAt: null,
			exitCode: null,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		};
		writeHost(root, host);
		writeHostPid(root, "v1", process.pid);
		assert.deepEqual(readHost(root, "v1"), host);
		const row = loadRow(root, "v1");
		assert.equal(row.hostAlive, true);
		assert.equal(row.host.socketPath, P.controlSocketPath(root, "v1"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("status round-trips and loadRow reflects state", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		/** @type {import("../src/core/types.mjs").RunStatus} */
		const status = {
			version: 1,
			runId: "run_1",
			viewId: "v1",
			pid: null,
			startedAt: 1,
			endedAt: 2,
			exitCode: 0,
			kind: "dispatch",
			prompt: "p",
			model: null,
			semanticState: "completed",
			processState: "exited",
			summary: "Completed",
			lastActivityAt: 2,
			currentTool: null,
			latestAssistantPreview: "done",
			question: null,
			error: null,
			stopReason: "stop",
			stoppedByUser: false,
			turns: 1,
			toolCount: 0,
		};
		writeStatus(root, status);
		assert.deepEqual(readStatus(root, "v1", "run_1"), status);

		const state = readState(root, "v1");
		state.currentRunId = "run_1";
		state.semanticState = "completed";
		writeState(root, state);

		const row = loadRow(root, "v1");
		assert.equal(row.state.semanticState, "completed");
		assert.equal(row.alive, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readViewArtifactSummaries includes codeRefs and loadRow exposes it", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const empty = readViewArtifactSummaries(root, "v1");
		assert.deepEqual(empty.codeRefs, { provider: null, issue: null, pr: null, allRefs: [], issuePrefix: "#", prPrefix: "▸#" });

		const ref = {
			kind: "issue",
			number: 40,
			strength: "view",
			confidence: "medium",
			source: "command",
			url: null,
			lastIndex: 1,
		};
		writeCodeRefs(root, { viewId: "v1", provider: "github", issue: ref, pr: null, allRefs: [ref] });

		const sums = readViewArtifactSummaries(root, "v1");
		assert.equal(sums.codeRefs.provider, "github");
		assert.equal(sums.codeRefs.issue.number, 40);

		const row = loadRow(root, "v1");
		assert.equal(row.codeRefs.provider, "github");
		assert.equal(row.state.codeRefs.provider, "github");
		assert.deepEqual(readCodeRefs(root, "v1").allRefs, [ref]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** A pid that is definitely dead (spawned, exited, reaped). */
async function deadPid() {
	const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
	await new Promise((resolveExit) => child.on("exit", resolveExit));
	return child.pid;
}

test("loadRow: a recorded dead runner pid wins over the alive mirror (issue #153)", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-store-alive-"));
	try {
		createView(root, { id: "v", name: "t", cwd: root });
		const st = readState(root, "v");
		st.currentRunId = "run_1";
		st.processState = "alive";
		writeState(root, st);
		const pid = await deadPid();
		mkdirSync(P.runDir(root, "v", "run_1"), { recursive: true });
		writeFileSync(P.pidPath(root, "v", "run_1"), JSON.stringify({ pid, at: Date.now() }));
		const row = loadRow(root, "v");
		assert.equal(row.alive, false, "recorded dead pid ⇒ not alive, mirror must not resurrect it");
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("loadRow: the alive mirror still applies when no pid record exists (foreground path)", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-store-alive-"));
	try {
		createView(root, { id: "v", name: "t", cwd: root });
		const st = readState(root, "v");
		st.currentRunId = "run_fg";
		st.processState = "alive";
		writeState(root, st);
		// no pid.json for run_fg — the foreground follow-up shape
		const row = loadRow(root, "v");
		assert.equal(row.alive, true, "no pid record ⇒ mirror decides (foreground preserved)");
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("loadRow: a recorded live pid keeps the row alive regardless of the mirror", async () => {
	const root = mkdtempSync(join(tmpdir(), "agentview-store-alive-"));
	try {
		createView(root, { id: "v", name: "t", cwd: root });
		const st = readState(root, "v");
		st.currentRunId = "run_1";
		st.processState = "alive";
		writeState(root, st);
		mkdirSync(P.runDir(root, "v", "run_1"), { recursive: true });
		writeFileSync(P.pidPath(root, "v", "run_1"), JSON.stringify({ pid: process.pid, at: Date.now() }));
		const row = loadRow(root, "v");
		assert.equal(row.alive, true);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test("listRows tolerates archived views with only meta.json", () => {
	const root = freshRoot();
	try {
		const live = createView(root, { id: "live1", name: "live", cwd: "/r" });
		for (const id of ["arch1", "arch2"]) {
			const meta = createView(root, { id, name: id, cwd: "/r" });
			meta.archived = true;
			writeMeta(root, meta);
			// Simulate the worst case the short-circuit must handle: archived view
			// dirs containing nothing but meta.json (no state/evidence/host files).
			rmSync(P.viewDir(root, id), { recursive: true, force: true });
			mkdirSync(P.viewDir(root, id), { recursive: true });
			writeFileSync(P.metaPath(root, id), JSON.stringify(meta));
		}
		const rows = listRows(root);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].meta.id, live.id);
		const all = listRows(root, { includeArchived: true });
		assert.equal(all.length, 3);
		assert.equal(all.filter((r) => r.meta.archived).length, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("findViewIdBySessionFile resolves live and archived views, caches across lookups, and invalidates on writes (issue #354)", () => {
	const root = freshRoot();
	clearSessionFileIndexForTests();
	try {
		// Empty root without roster.json returns null cleanly.
		assert.equal(findViewIdBySessionFile(root, "/nonexistent/session.jsonl"), null);
		assert.equal(findViewIdBySessionFile(root, ""), null);

		const live = createView(root, { id: "v-live", name: "live", cwd: "/r" });
		const arch = createView(root, { id: "v-arch", name: "arch", cwd: "/r" });
		arch.archived = true;
		writeMeta(root, arch);

		assert.equal(findViewIdBySessionFile(root, live.sessionFile), "v-live");
		assert.equal(findViewIdBySessionFile(root, arch.sessionFile), "v-arch");
		assert.equal(findViewIdBySessionFile(root, "/unmanaged/other.jsonl"), null);

		// Adding a new view invalidates the cache immediately via writeRoster/writeMeta.
		const added = createView(root, { id: "v-new", name: "new", cwd: "/r" });
		assert.equal(findViewIdBySessionFile(root, added.sessionFile), "v-new");

		// Explicit invalidation forces a rebuild.
		invalidateSessionFileIndex(root);
		assert.equal(findViewIdBySessionFile(root, live.sessionFile), "v-live");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("loadRow accepts preloadedMeta without re-reading meta.json (issue #354)", () => {
	const root = freshRoot();
	try {
		const meta = createView(root, { id: "v-pre", name: "pre", cwd: "/r" });
		const preloaded = { ...meta, name: "preloaded-sentinel" };
		const row = loadRow(root, "v-pre", preloaded);
		assert.equal(row.meta.name, "preloaded-sentinel");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
