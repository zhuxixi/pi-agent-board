import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { test, beforeEach } from "node:test";
import { clearLaunchPrefsCacheForTests, createService, shouldProbePtySupport } from "../src/runtime/service.mjs";
import { isManualVerdict } from "../src/core/auto-state.mjs";
import { foregroundPreviewCache } from "../src/core/foreground-preview-cache.mjs";
import { foregroundProjectionCache } from "../src/core/foreground-projection-cache.mjs";
import { readCodeRefs } from "../src/core/code-refs-store.mjs";
import { sendStateCommand } from "../src/core/coordinator-client.mjs";
import { diagnoseNodePtyFailure } from "../src/core/pty-support.mjs";
import { readJournal } from "../src/core/coordinator-journal.mjs";
import * as P from "../src/core/paths.mjs";
import { createView, readHost, readState, readStatus, writeHost, writeHostPid, writeLaunchPrefs, writeMeta, writeState, writeStatus } from "../src/core/store.mjs";
import { readFollowUpQueue } from "../src/core/follow-up-queue.mjs";
import { readDiagnostics } from "../src/core/diagnostics.mjs";
import { startCoordinator } from "../test-support/ensure-coordinator-helper.mjs";

function freshRoot() {
	return mkdtempSync(join(tmpdir(), "agentview-service-"));
}

function gitAvailable() {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function initRepo(dir) {
	execFileSync("git", ["-C", dir, "init", "-q"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.email", "t@t.dev"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.name", "t"], { stdio: "ignore" });
}

function service(root, overrides = {}) {
	return createService({
		root,
		runnerScript: "/no/runner.mjs",
		piCommand: "pi",
		piArgsPrefix: [],
		defaultCwd: process.cwd(),
		launch: () => ({ pid: null, configPath: "/no/config.json" }),
		launchHost: () => ({ pid: null, configPath: "/no/host-config.json" }),
		launchTitle: () => ({ pid: null, configPath: "/no/title-config.json" }),
		...overrides,
	});
}

function setEnv(name, value) {
	const prev = process.env[name];
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
	return prev;
}

/** Poll until `fn` returns truthy (fire-and-forget beats materialize asynchronously). */
async function waitFor(fn, timeoutMs = 5000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = fn();
		if (value) return value;
		if (Date.now() > deadline) return null;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

/** Pin the isolation env the coordinator/client pair needs, then start a tracked coordinator. */
async function startTrackedCoordinator(root) {
	const prev = {
		coordinator: setEnv("AGENT_BOARD_COORDINATOR", undefined),
		boardRoot: setEnv("AGENT_BOARD_ROOT", root),
		piDir: setEnv("PI_CODING_AGENT_DIR", root),
	};
	const coord = await startCoordinator(root);
	return {
		coord,
		restore() {
			setEnv("AGENT_BOARD_COORDINATOR", prev.coordinator);
			setEnv("AGENT_BOARD_ROOT", prev.boardRoot);
			setEnv("PI_CODING_AGENT_DIR", prev.piDir);
		},
	};
}

/** Reset the module-level foreground caches between tests (issues #113, #225). */
beforeEach(() => {
	foregroundPreviewCache.clear();
	foregroundProjectionCache.clear();
});

/**
 * Issue 113 fixture: a sendStateCommand stand-in that materializes
 * sync_foreground projections after a delay — the coordinator's fsync +
 * socket latency in miniature. Commands land in arrival order, exactly like
 * the real single writer. Non-sync kinds resolve a decided rejection.
 */
function delayedMaterializingSendStateCommand(root, { delayMs = 20 } = {}) {
	const applied = [];
	return {
		applied,
		send: (targetRoot, command) =>
			new Promise((resolve) => {
				if (command.kind !== "sync_foreground") {
					resolve({ status: "rejected", reason: "no_change", materializedRevision: 0 });
					return;
				}
				setTimeout(() => {
					const projection = command.payload?.projection ?? {};
					const current = readState(root, command.viewId) ?? {};
					writeState(root, { ...current, ...projection });
					applied.push(command);
					resolve({ status: "applied", reason: command.kind, materializedRevision: applied.length });
				}, delayMs);
			}),
	};
}

test("archiveByState archives inactive rows and skips live rows", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "done1", name: "done1", cwd: "/r" });
		createView(root, { id: "done2", name: "done2", cwd: "/r" });
		createView(root, { id: "work1", name: "work1", cwd: "/r" });
		for (const id of ["done1", "done2"]) {
			const s = readState(root, id);
			s.semanticState = "completed";
			s.processState = "exited";
			writeState(root, s);
		}
		const live = readState(root, "work1");
		live.semanticState = "working";
		live.processState = "alive";
		writeState(root, live);

		assert.deepEqual(service(root).archiveByState("completed"), { ok: true, archived: 2, skipped: 0 });
		assert.deepEqual(service(root).rows().map((r) => r.meta.id), ["work1"]);
		assert.deepEqual(service(root).archiveByState("working"), { ok: true, archived: 0, skipped: 1 });
		assert.deepEqual(service(root).rows().map((r) => r.meta.id), ["work1"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("archive deletes an active or stuck queued row after confirmation", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "stuck", name: "stuck", cwd: "/r" });
		const state = readState(root, "stuck");
		state.semanticState = "queued";
		state.processState = "alive";
		state.summary = "Queued";
		writeState(root, state);

		assert.deepEqual(await service(root).archive("stuck"), { ok: true });
		assert.deepEqual(service(root).rows().map((r) => r.meta.id), []);
		const archived = readState(root, "stuck");
		assert.equal(archived.semanticState, "stopped");
		assert.equal(archived.processState, "exited");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("launch prefs round-trip through service", () => {
	const root = freshRoot();
	try {
		const svc = service(root);
		svc.saveLaunchPrefs({ cwd: "/tmp/work", model: "openai/gpt-5.4", thinkingLevel: "high" });
		assert.deepEqual(svc.getLaunchPrefs(), {
			version: 1,
			cwd: "/tmp/work",
			model: "openai/gpt-5.4",
			thinkingLevel: "high",
			screenLogRetentionDays: null,
			screenLogMaxSize: null,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("attachTarget uses any live PTY host for fast attach", () => {
	const root = freshRoot();
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		assert.deepEqual(service(root).attachTarget("v1"), { kind: "session", sessionFile: meta.sessionFile });
		writeHost(root, {
			version: 1,
			viewId: "v1",
			mode: "pty",
			runnerPid: process.pid,
			childPid: null,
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
		});
		writeHostPid(root, "v1", process.pid);
		assert.deepEqual(service(root).attachTarget("v1"), {
			kind: "pty",
			socketPath: P.controlSocketPath(root, "v1"),
			sessionFile: meta.sessionFile,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("dispatch schedules detached GPT title generation", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	let titled = null;
	try {
		const svc = service(root, {
			titleRunnerScript: "/no/title-runner.mjs",
			launchTitle: (_root, config) => {
				titled = config;
				return { pid: null, configPath: "/no/title-config.json" };
			},
		});
		const res = await svc.dispatch("fix websocket reconnect bug", { cwd: "/tmp/project-a" });
		assert.equal(res.ok, true);
		assert.equal(titled.prompt, "fix websocket reconnect bug");
		assert.equal(titled.viewId, res.viewId);
		assert.equal(titled.fallbackName, "fix-websocket-reconnect-bug");
		assert.equal(titled.cwd, "/tmp/project-a");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

/**
 * Launch-order regression (final review F2 residual, fix round 2): dispatch must
 * AWAIT mark_queued before spawning the runner. Pre-fix the command was fired
 * after launch() fire-and-forget, so a fast-booting runner's run_started could
 * hit the manual fence while the row was still completed → permanent zombie
 * (queued + alive with no status; beats/finalize reject stale_run forever).
 */
test("dispatch awaits mark_queued before spawning the runner", async () => {
	const root = freshRoot();
	try {
		const order = [];
		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			sendStateCommand: async (_root, cmd) => {
				order.push(`cmd:${cmd.kind}`);
				return { status: "applied", reason: cmd.kind, materializedRevision: 1 };
			},
			launch: () => {
				order.push("launch");
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		const res = await svc.dispatch("ship it", { cwd: "/tmp/project-a" });
		assert.equal(res.ok, true);
		assert.equal(res.hostMode, "json-runner");
		assert.deepEqual(order, ["cmd:mark_queued", "launch"], "mark_queued must settle before the runner spawns");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("host launch awaits mark_queued before spawning the PTY host", async () => {
	const root = freshRoot();
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		const order = [];
		const svc = service(root, {
			sendStateCommand: async (_root, cmd) => {
				order.push(`cmd:${cmd.kind}`);
				return { status: "applied", reason: cmd.kind, materializedRevision: 1 };
			},
			launchHost: () => {
				order.push("launchHost");
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const res = await svc.dispatch("ship it", { cwd: "/tmp/project-a" });
		assert.equal(res.ok, true);
		assert.equal(res.hostMode, "pty");
		assert.deepEqual(order, ["cmd:mark_queued", "launchHost"], "mark_queued must settle before the host spawns");
	} finally {
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

test("successful PTY support stays cached for the process lifetime", () => {
	const cached = { ok: true, checkedAt: 1 };
	assert.equal(shouldProbePtySupport(cached, {}, 60_000), false);
	assert.equal(shouldProbePtySupport(cached, { refresh: true }, 60_000), false);
});

test("failed PTY support respects expiry and explicit refresh", () => {
	const cached = { ok: false, checkedAt: 1_000 };
	assert.equal(shouldProbePtySupport(undefined, {}, 1_500), true);
	assert.equal(shouldProbePtySupport(cached, {}, 1_500), false);
	assert.equal(shouldProbePtySupport(cached, {}, 3_000), true);
	assert.equal(shouldProbePtySupport(cached, { refresh: true }, 1_500), true);
});

test("dispatch refreshes PTY support so a fixed install can recover without restarting Pi", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	let healthy = false;
	const calls = [];
	let hostLaunches = 0;
	let jsonLaunches = 0;
	try {
		const svc = service(root, {
			ptySupport: (opts = {}) => {
				calls.push(opts);
				return healthy
					? { ok: true }
					: { ok: false, reason: "posix_spawnp failed", issue: diagnoseNodePtyFailure("posix_spawnp failed", { platform: "darwin", arch: "arm64" }) };
			},
			launchHost: () => {
				hostLaunches += 1;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
			launch: () => {
				jsonLaunches += 1;
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		const first = await svc.dispatch("first", { cwd: "/tmp/project-a" });
		assert.equal(first.ok, true);
		assert.equal(first.hostMode, "json-runner");
		assert.equal(jsonLaunches, 1);
		healthy = true;
		const second = await svc.dispatch("second", { cwd: "/tmp/project-a" });
		assert.equal(second.ok, true);
		assert.equal(second.hostMode, "pty");
		assert.equal(hostLaunches, 1);
		assert.equal(calls.length, 2);
		assert.equal(calls.every((opts) => opts.refresh === true), true);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("dispatch carries cwd, model, and thinking into the hosted session config", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		let launched = null;
		const svc = service(root, {
			launchHost: (_root, config) => {
				launched = config;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const res = await svc.dispatch("ship it", {
			cwd: "/tmp/project-a",
			model: "anthropic/claude-sonnet-4-8",
			thinkingLevel: "high",
		});
		assert.equal(res.ok, true);
		assert.equal(launched.cwd, "/tmp/project-a");
		assert.equal(launched.model, "anthropic/claude-sonnet-4-8");
		assert.equal(launched.thinkingLevel, "high");
		const row = svc.row(res.viewId);
		assert.equal(row.meta.cwd, "/tmp/project-a");
		assert.equal(row.meta.defaultModel, "anthropic/claude-sonnet-4-8");
		assert.equal(row.meta.defaultThinking, "high");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

test("dispatch rejects explicit worktree requests", { skip: !gitAvailable() }, async () => {
	const root = freshRoot();
	const repo = freshRoot();
	try {
		initRepo(repo);
		const res = await service(root).dispatch("ship it", { cwd: repo, worktree: true });
		assert.deepEqual(res, { ok: false, error: "Worktree mode is currently disabled." });
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("dispatchInWorktree creates native worktree view with remote origin (no meta.remote) and is idempotent", { skip: !gitAvailable() }, async () => {
	const root = freshRoot();
	const repo = freshRoot();
	const worktreePath = join(root, "remote-worktrees", "repo-a", "sess_wt_1");
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		initRepo(repo);
		mkdirSync(worktreePath, { recursive: true });
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		let launches = 0;
		let launchedCfg = null;
		const svc = service(root, {
			launchHost: (_root, config) => {
				launches += 1;
				launchedCfg = config;
				return { pid: process.pid, configPath: config.configPath };
			},
		});
		const origin = { kind: "remote", workerId: "w-7700k", workspaceId: "repo-a", principalId: "laptop" };
		const first = await svc.dispatchInWorktree({
			viewId: "sess_wt_1",
			prompt: "implement feature",
			worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			origin,
		});
		assert.equal(first.ok, true);
		assert.equal(first.viewId, "sess_wt_1");
		assert.equal(first.existed, undefined);
		assert.equal(launches, 1);
		assert.equal(launchedCfg.cwd, worktreePath);

		const row = svc.row("sess_wt_1");
		assert.ok(row, "view appears natively in host service.row()");
		assert.equal(row.meta.worktreeMode, "worktree");
		assert.equal(row.meta.worktreePath, worktreePath);
		assert.equal(row.meta.cwd, worktreePath);
		assert.equal(row.meta.repoCwd, repo);
		assert.equal(row.meta.repoRoot, repo);
		assert.deepEqual(row.meta.origin, origin);
		assert.equal(row.meta.remote, undefined, "host-unified views must never set meta.remote");
		assert.ok(svc.rows().some((r) => r.meta.id === "sess_wt_1"));

		// Second call with same viewId is idempotent and does not re-launch Pi.
		const second = await svc.dispatchInWorktree({
			viewId: "sess_wt_1",
			prompt: "implement feature",
			worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			origin,
		});
		assert.equal(second.ok, true);
		assert.equal(second.viewId, "sess_wt_1");
		assert.equal(second.existed, true);
		assert.equal(launches, 1);

		// Crash remnant: view exists from createView() but never launched a host/run -> retries launch instead of losing prompt.
		createView(root, {
			id: "sess_wt_unlaunched",
			name: "crashed-before-launch",
			cwd: worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			worktreeMode: "worktree",
			worktreePath,
			origin,
		});
		const recovered = await svc.dispatchInWorktree({
			viewId: "sess_wt_unlaunched",
			prompt: "deliver initial prompt after crash",
			worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			origin,
		});
		assert.equal(recovered.ok, true);
		assert.equal(recovered.viewId, "sess_wt_unlaunched");
		assert.equal(recovered.existed, undefined);
		assert.equal(launches, 2);
		assert.equal(launchedCfg.initialPrompt, "deliver initial prompt after crash");

		// Crash remnant 2 (CR Round-2 blocking): meta.json exists without state.json (existing.state === null).
		const metaOnlyMeta = createView(root, {
			id: "sess_wt_meta_only",
			name: "crashed-mid-create",
			cwd: worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			worktreeMode: "worktree",
			worktreePath,
			origin,
		});
		rmSync(P.statePath(root, metaOnlyMeta.id), { force: true });
		assert.equal(readState(root, metaOnlyMeta.id), null);
		const recoveredMetaOnly = await svc.dispatchInWorktree({
			viewId: metaOnlyMeta.id,
			prompt: "recover meta-only crash remnant",
			worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			origin,
		});
		assert.equal(recoveredMetaOnly.ok, true);
		assert.equal(recoveredMetaOnly.existed, undefined);
		assert.ok(readState(root, metaOnlyMeta.id), "missing state.json is repaired before launch");
		assert.equal(launches, 3);
		assert.equal(launchedCfg.initialPrompt, "recover meta-only crash remnant");

		// Crash remnant 3 (CR Round-2 advisory): pre-ready failed host claim (state=failed, readyAt=null) retries launch.
		createView(root, {
			id: "sess_wt_failed_claim",
			name: "failed-claim",
			cwd: worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			worktreeMode: "worktree",
			worktreePath,
			origin,
		});
		writeHost(root, {
			version: 1,
			viewId: "sess_wt_failed_claim",
			mode: "pty",
			instanceId: "dead-inst",
			runnerPid: null,
			childPid: null,
			socketPath: P.hostEndpointPathFor(process.platform, root, "sess_wt_failed_claim", "dead-inst"),
			state: "failed",
			claimAt: Date.now() - 1000,
			claimPid: process.pid,
			claimIdentity: null,
			runnerIdentity: null,
			runnerSpawnedAt: null,
			childIdentity: null,
			childSpawnedAt: null,
			readyAt: null,
			stopRequestedAt: null,
			revokeToken: null,
			stopReason: null,
			startedAt: Date.now() - 1000,
			lastSeenAt: Date.now() - 1000,
			endedAt: Date.now() - 500,
			exitCode: 1,
			error: "spawn_failed",
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		const recoveredFailedClaim = await svc.dispatchInWorktree({
			viewId: "sess_wt_failed_claim",
			prompt: "retry after failed host claim",
			worktreePath,
			repoCwd: repo,
			repoRoot: repo,
			origin,
		});
		assert.equal(recoveredFailedClaim.ok, true);
		assert.equal(recoveredFailedClaim.existed, undefined);
		assert.equal(launches, 4);
		assert.equal(launchedCfg.initialPrompt, "retry after failed host claim");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("dispatch allows a second active session in the same repo", { skip: !gitAvailable() }, async () => {
	const root = freshRoot();
	const repo = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		initRepo(repo);
		const svc = service(root);
		const first = await svc.dispatch("first", { cwd: repo });
		assert.equal(first.ok, true);
		const second = await svc.dispatch("second", { cwd: repo });
		assert.equal(second.ok, true);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("dispatch allows a second active session in the same non-git folder", async () => {
	const root = freshRoot();
	const folder = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		const svc = service(root);
		const first = await svc.dispatch("first", { cwd: folder });
		assert.equal(first.ok, true);
		const second = await svc.dispatch("second", { cwd: folder });
		assert.equal(second.ok, true);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
		rmSync(folder, { recursive: true, force: true });
	}
});

test("ensureHost starts an idle PTY host without changing row task state", async () => {
	const root = freshRoot();
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		writeFileSync(meta.sessionFile, JSON.stringify({ type: "session", id: "s1", cwd: "/r" }) + "\n");
		const before = readState(root, "v1");
		before.semanticState = "completed";
		before.processState = "exited";
		before.summary = "Done";
		writeState(root, before);

		let launched = null;
		const svc = service(root, { launchHost: (_root, config) => {
			launched = config;
			return { pid: process.pid, configPath: "/no/host-config.json" };
		} });
		const res = await svc.ensureHost("v1");
		assert.equal(res.ok, true);
		assert.equal(res.started, true);
		assert.ok(res.instanceId, "fresh start reports its instanceId");
		assert.equal(res.socketPath, P.hostEndpointPathFor(process.platform, root, "v1", res.instanceId));
		assert.equal(launched.initialPrompt, null);
		const host = readHost(root, "v1");
		assert.equal(host.instanceId, res.instanceId);
		assert.equal(host.state, "starting");
		assert.equal(host.runnerPid, process.pid);
		const after = readState(root, "v1");
		assert.equal(after.semanticState, "completed");
		assert.equal(after.processState, "exited");
		assert.equal(after.summary, "Done");
	} finally {
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

function startingClaimHost(root, viewId, instanceId = "i1") {
	writeHost(root, {
		version: 1,
		viewId,
		mode: "pty",
		instanceId,
		runnerPid: null,
		childPid: null,
		socketPath: P.hostEndpointPathFor(process.platform, root, viewId, instanceId),
		state: "starting",
		claimAt: Date.now(),
		claimPid: process.pid,
		claimIdentity: { pid: process.pid, startToken: null },
		runnerIdentity: null,
		runnerSpawnedAt: null,
		childIdentity: null,
		childSpawnedAt: null,
		readyAt: null,
		stopRequestedAt: null,
		revokeToken: null,
		stopReason: null,
		startedAt: Date.now(),
		lastSeenAt: Date.now(),
		endedAt: null,
		exitCode: null,
		error: null,
		cols: 80,
		rows: 24,
		attachedClients: 0,
	});
}

test("ensureHost returns pending for a fresh starting claim with null runnerPid", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		startingClaimHost(root, "v1", "i1");
		let launches = 0;
		const svc = service(root, {
			launchHost: () => {
				launches += 1;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const res = await svc.ensureHost("v1");
		assert.deepEqual(res, { ok: true, pending: true, socketPath: P.hostEndpointPathFor(process.platform, root, "v1", "i1"), instanceId: "i1" });
		assert.equal(launches, 0, "an existing starting claim must never trigger a second spawn");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("second ensureHost sees the on-disk claim and never spawns twice", async () => {
	const root = freshRoot();
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		writeFileSync(meta.sessionFile, "");
		let launches = 0;
		const svc = service(root, {
			launchHost: () => {
				launches += 1;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const first = await svc.ensureHost("v1");
		assert.equal(first.ok, true);
		assert.equal(first.started, true);
		assert.equal(launches, 1);
		const second = await svc.ensureHost("v1");
		assert.equal(second.ok, true);
		assert.equal(second.pending, true);
		assert.equal(second.instanceId, first.instanceId);
		assert.equal(launches, 1, "the provisional claim on disk must dedupe a second ensure");
	} finally {
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

test("lock contention yields pending without spawn", async () => {
	const root = freshRoot();
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		writeFileSync(meta.sessionFile, "");
		let launches = 0;
		const svc = service(root, {
			ptySupport: () => ({ ok: true }),
			tryAcquireLock: () => ({ acquired: false, reason: "busy" }),
			launchHost: () => {
				launches += 1;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const res = await svc.ensureHost("v1");
		assert.deepEqual(res, { ok: true, pending: true, socketPath: null, instanceId: null });
		assert.equal(launches, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reply with a pending host enqueues the prompt instead of dropping it", async () => {
	const root = freshRoot();
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		startingClaimHost(root, "v1", "i1");
		let launches = 0;
		const svc = service(root, {
			launchHost: () => {
				launches += 1;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const res = await svc.reply("v1", "hello");
		assert.equal(res.ok, true);
		assert.equal(res.queued, true);
		assert.equal(launches, 0, "pending claim must not spawn a second host");
		const queue = readFollowUpQueue(root, "v1");
		assert.equal(queue.items.filter((i) => i.status === "queued").length, 1);
		assert.equal(queue.items[0].text, "hello");
	} finally {
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

test("dispatch creates per-instance config and endpoint paths", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		let captured = null;
		const svc = service(root, {
			launchHost: (_root, config) => {
				captured = config;
				return { pid: process.pid, configPath: config.configPath };
			},
		});
		const res = await svc.dispatch("ship it", { cwd: "/tmp/project-a" });
		assert.equal(res.ok, true);
		assert.equal(res.hostMode, "pty");
		assert.ok(captured, "launchHostImpl must have been called");
		assert.ok(captured.instanceId, "config carries the instance token");
		assert.equal(captured.configPath, P.hostConfigPathFor(root, res.viewId, captured.instanceId));
		assert.equal(captured.socketPath, P.hostEndpointPathFor(process.platform, root, res.viewId, captured.instanceId));
		const host = readHost(root, res.viewId);
		assert.equal(host.instanceId, captured.instanceId);
		assert.equal(host.state, "starting");
		assert.equal(host.configPath, captured.configPath);
		assert.equal(host.socketPath, captured.socketPath);
		assert.equal(host.runnerPid, process.pid);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

/** Terminal-status fixture shared by the reconcile desync tests. */
function terminalStatusFixture(viewId, runId) {
	return {
		version: 1,
		runId,
		viewId,
		pid: null,
		startedAt: 1,
		endedAt: 2,
		exitCode: 0,
		kind: "dispatch",
		prompt: "x",
		model: null,
		semanticState: "completed",
		processState: "exited",
		summary: "All done.",
		lastActivityAt: 2,
		currentTool: null,
		latestAssistantPreview: "All done.",
		question: null,
		pendingQuestions: [],
		needsInput: false,
		hasError: false,
		autoState: null,
	};
}

test("reconcile skips a revision-desynced state/status pair and requests repair (issue #91 read side)", async () => {
	const root = freshRoot();
	// Off-mode keeps the repair kick inert (no coordinator spawn); the kick's
	// repair effect (boot replay) is covered by the coordinator restart tests.
	const prevOff = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Half-materialized pair (coordinator crash between its paired writes):
		// state carries the newer revision, status the older one.
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "exited";
		s.currentRunId = "r1";
		s.materializedRevision = 2;
		writeState(root, s);
		writeStatus(root, { ...terminalStatusFixture("v1", "r1"), materializedRevision: 1 });
		const svc = service(root);
		const fixed = await svc.reconcile();
		assert.equal(fixed, 0, "a desynced pair must not be combined or counted as fixed");
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "working", "desynced pair must not be projected from the stale status");
		assert.equal(next.materializedRevision, 2, "state half untouched");
		const diag = readDiagnostics(root, "v1").find((d) => d.code === "state_status_revision_desync");
		assert.ok(diag, "desync diagnostic recorded");
		assert.equal(diag.level, "warn");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevOff);
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile throttles desync diagnostics per episode (persistent pair logs once)", async () => {
	const root = freshRoot();
	const prevOff = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "exited";
		s.currentRunId = "r1";
		s.materializedRevision = 2;
		writeState(root, s);
		writeStatus(root, { ...terminalStatusFixture("v1", "r1"), materializedRevision: 1 });
		const svc = service(root);

		await svc.reconcile();
		await svc.reconcile();
		let diags = readDiagnostics(root, "v1").filter((d) => d.code === "state_status_revision_desync");
		assert.equal(diags.length, 1, "a stuck pair logs once, not once per 700ms pass");
		assert.equal(diags[0].details.stateRevision, 2);
		assert.equal(diags[0].details.statusRevision, 1);

		// The pair progresses (a fresh crash at new revisions, or partial repair):
		// a changed pair is a new episode and logs again, with the FRESH values.
		const s2 = readState(root, "v1");
		s2.materializedRevision = 3;
		writeState(root, s2);
		await svc.reconcile();
		diags = readDiagnostics(root, "v1").filter((d) => d.code === "state_status_revision_desync");
		assert.equal(diags.length, 2, "a changed pair is a new episode");
		assert.equal(diags[1].details.stateRevision, 3, "logged details carry the fresh re-read values");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevOff);
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile retries a failed repair kick without re-logging the episode (CR r2 issue-4)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "exited";
		s.currentRunId = "r1";
		s.materializedRevision = 2;
		writeState(root, s);
		writeStatus(root, { ...terminalStatusFixture("v1", "r1"), materializedRevision: 1 });

		// Failure injection: the injected ensureCoordinator stands in for the
		// real spawn — first kick fails (spawn window exhausted), second
		// succeeds (transient condition cleared). Deterministic, no real
		// coordinator needed.
		const ensureCalls = [];
		let kickSucceeds = false;
		const svc = service(root, {
			ensureCoordinator: async () => {
				ensureCalls.push(kickSucceeds ? "ok" : "fail");
				return kickSucceeds ? { ok: true, instanceId: "inst" } : { ok: false, error: "coordinator_unavailable" };
			},
		});

		await svc.reconcile(); // episode 1: diagnostic + kick #1 (fails → re-arm)
		kickSucceeds = true; // the transient condition clears
		await svc.reconcile(); // retry pass: kick #2 fires (succeeds), NO re-log
		assert.deepEqual(ensureCalls, ["fail", "ok"], "a failed kick is retried on the next pass, a successful one stops the retries");
		let diags = readDiagnostics(root, "v1").filter((d) => d.code === "state_status_revision_desync");
		assert.equal(diags.length, 1, "kick retries do not re-log the diagnostic episode");

		await svc.reconcile(); // successful kick cleared the retry flag
		assert.deepEqual(ensureCalls, ["fail", "ok"], "a successful kick is not re-fired on later passes");
		diags = readDiagnostics(root, "v1").filter((d) => d.code === "state_status_revision_desync");
		assert.equal(diags.length, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile re-verifies a suspected desync against fresh reads before acting (TOCTOU)", async () => {
	const root = freshRoot();
	try {
		// vA is processed first; its awaited command mutates vB's on-disk pair
		// (consistently, rev 2→3) while reconcile holds a stale listRows snapshot
		// for vB. The suspicion raised against the snapshot must be re-verified
		// against fresh reads — the fresh pair agrees, so vB is projected, not
		// skipped as desynced.
		createView(root, { id: "vA", name: "a", cwd: "/r" });
		createView(root, { id: "vB", name: "b", cwd: "/r" });
		for (const [viewId, runId] of [["vA", "rA"], ["vB", "rB"]]) {
			const s = readState(root, viewId);
			s.semanticState = "working";
			s.processState = "exited";
			s.currentRunId = runId;
			s.materializedRevision = 2;
			writeState(root, s);
			writeStatus(root, { ...terminalStatusFixture(viewId, runId), materializedRevision: 2 });
		}
		let vACommandSeen = false;
		const svc = service(root, {
			sendStateCommand: async (_root, cmd) => {
				if (cmd.viewId === "vA" && !vACommandSeen) {
					vACommandSeen = true;
					// Concurrent paired writer: both halves advance together while
					// the snapshot is stale (the pairing invariant holds on disk).
					const sb = readState(root, "vB");
					sb.materializedRevision = 3;
					writeState(root, sb);
					const stb = readStatus(root, "vB", "rB");
					stb.materializedRevision = 3;
					writeStatus(root, stb);
				}
				return { status: "applied", reason: null };
			},
		});
		const fixed = await svc.reconcile();
		assert.equal(vACommandSeen, true, "mutation hook fired inside vA's command window");
		assert.equal(fixed, 2, "both rows projected — vB's stale-snapshot suspicion was re-verified and cleared");
		const desyncs = readDiagnostics(root, "vB").filter((d) => d.code === "state_status_revision_desync");
		assert.equal(desyncs.length, 0, "no false-positive desync diagnostic from the stale snapshot");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile still fixes legacy rows without revisions (desync check never fires)", async () => {
	const root = freshRoot();
	const prevOff = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "exited";
		s.currentRunId = "r1";
		writeState(root, s); // no materializedRevision — legacy shape
		writeStatus(root, terminalStatusFixture("v1", "r1")); // no revision, has endedAt → project mode
		const svc = service(root, {
			sendStateCommand: async () => ({ status: "rejected", reason: "coordinator_disabled" }),
		});
		const fixed = await svc.reconcile();
		assert.equal(fixed, 1, "legacy rows are unaffected by the desync check");
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed", "legacy projection applied from the terminal status");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevOff);
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile does not count a rejected project-mode row as fixed (fix round 2)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Crash-window shape: looksActive snapshot (working) whose run has a
		// terminal status the row was never materialized from → project branch.
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "exited";
		s.currentRunId = "r1";
		writeState(root, s);
		writeStatus(root, {
			version: 1,
			runId: "r1",
			viewId: "v1",
			pid: null,
			startedAt: 1,
			endedAt: 2,
			exitCode: 0,
			kind: "dispatch",
			prompt: "x",
			model: null,
			semanticState: "completed",
			processState: "exited",
			summary: "All done.",
			lastActivityAt: 2,
			currentTool: null,
			latestAssistantPreview: "All done.",
			question: null,
			pendingQuestions: [],
			needsInput: false,
			hasError: false,
			autoState: null,
		});
		const svc = service(root, {
			sendStateCommand: async () => ({ status: "rejected", reason: "manual_fence" }),
		});
		const fixed = await svc.reconcile();
		assert.equal(fixed, 0, "a rejected project-mode row mutated nothing — it must not count as fixed");
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "working", "rejected command must not mutate the row");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncForegroundEvent marks a managed attached session working when user inputs", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "needs_input";
		s.processState = "exited";
		s.summary = "Needs input";
		s.question = "Proceed?";
		writeState(root, s);

		assert.equal(await service(root).syncForegroundEvent(meta.sessionFile, { type: "input", text: "yes" }), true);
		// The working-state mirror is a fire-and-forget sync_foreground beat — poll
		// for the coordinator to materialize it instead of asserting synchronously.
		const next = await waitFor(() => {
			const s = readState(root, "v1");
			return s?.semanticState === "working" ? s : null;
		});
		assert.ok(next, "sync_foreground beat materialized the working state");
		assert.equal(next.processState, "alive");
		assert.equal(next.currentRunId, null);
		assert.equal(next.question, null);
		assert.equal(service(root).row("v1").alive, true);
		// Let the in-flight fire-and-forget beat settle against the tracked
		// coordinator before kill — otherwise its ensure path can spawn an
		// untracked twin that outlives the rmSync below.
		await new Promise((resolve) => setTimeout(resolve, 150));
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncHostedEvent persists interactive questions and resets them on new input", async () => {
	const root = freshRoot();
	// markCompleted here only exercises the busy reject; pin the coordinator off
	// so the real-coordinator ensure path cannot leak a detached process.
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		assert.equal(await svc.syncHostedEvent("v1", {
			type: "tool_execution_start",
			toolCallId: "q1",
			toolName: "ask_questions",
			args: { questions: [{ question: "Choose a mode?" }] },
		}), true);
		const waiting = readState(root, "v1");
		assert.equal(waiting.semanticState, "needs_input");
		assert.equal(waiting.processState, "alive");
		assert.equal(waiting.needsInput, true);
		assert.equal(waiting.question, "Choose a mode?");
		assert.deepEqual(waiting.pendingQuestions, [{ toolCallId: "q1", question: "Choose a mode?" }]);
		assert.equal((await svc.markCompleted("v1")).ok, false);
		assert.deepEqual(await svc.reply("v1", "safe"), { ok: false, error: "Attach to answer the pending question" });

		assert.equal(await svc.syncHostedEvent("v1", { type: "input", text: "safe" }), true);
		const resumed = readState(root, "v1");
		assert.equal(resumed.semanticState, "working");
		assert.equal(resumed.needsInput, false);
		assert.equal(resumed.question, null);
		assert.deepEqual(resumed.pendingQuestions, []);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a stale needs_input snapshot cannot resurrect a cleared question (issue #225)", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const realNow = Date.now;
	// Pin the clock so the pre-fix same-millisecond tie is deterministic: without
	// monotonic stamps the end write and the start write share one updatedAt.
	Date.now = () => 1_700_000_000_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		assert.equal(await svc.syncHostedEvent("v1", {
			type: "tool_execution_start",
			toolCallId: "q1",
			toolName: "ask_questions",
			args: { questions: [{ question: "Choose a mode?" }] },
		}), true);
		const stale = readState(root, "v1");
		assert.equal(stale.semanticState, "needs_input");

		assert.equal(await svc.syncHostedEvent("v1", { type: "tool_execution_end", toolCallId: "q1", toolName: "ask_questions", isError: false }), true);
		// Simulate the older projection materializing after the newer one.
		writeState(root, stale);

		assert.equal(await svc.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } }), true);
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "working");
		assert.equal(next.needsInput, false);
		assert.deepEqual(next.pendingQuestions, []);
	} finally {
		Date.now = realNow;
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a manual verdict survives a foreground tool event (issue #225)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Seed the projection cache first: a beat the coordinator accepts but that the
		// fake never materializes. The later tool event therefore runs `adopt` against
		// the cached (newer) projection before the fenced write is rejected.
		const accepted = service(root, { sendStateCommand: async () => ({ status: "applied", reason: "sync_foreground" }) });
		await accepted.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t0", toolName: "bash", args: { command: "ls" } });

		const done = readState(root, "v1");
		done.semanticState = "completed";
		done.processState = "exited";
		done.autoState = null;
		done.summary = "Done";
		done.updatedAt = Date.now() - 1000;
		writeState(root, done);

		const fenced = service(root, { sendStateCommand: async () => ({ status: "rejected", reason: "manual_fence" }) });
		await fenced.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed");
		assert.equal(next.autoState, null);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncRowEvent routes interactive input as dashboard-user; rpc/extension stay service (issue #145)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const sent = [];
		const svc = service(root, { sendStateCommand: async (_root, cmd) => { sent.push(cmd); return { status: "applied" }; } });
		await svc.syncHostedEvent("v1", { type: "input", source: "interactive", text: "go" });
		await svc.syncHostedEvent("v1", { type: "input", source: "rpc", text: "auto" });
		await svc.syncHostedEvent("v1", { type: "agent_start" });
		// The working-state mirror is a fire-and-forget sync_foreground beat
		// (syncForegroundEvent precedent above) — poll instead of asserting immediately.
		const beats = await waitFor(() => {
			const found = sent.filter((c) => c.kind === "sync_foreground");
			return found.length >= 3 ? found : null;
		});
		assert.ok(beats, "three sync_foreground beats were sent");
		assert.equal(beats[0].source, "dashboard-user");
		assert.equal(beats[1].source, "service");
		assert.equal(beats[2].source, "service");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("interactive input on a manual completed row lifts the fence and resumes the row (issue #145, spec A16)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "completed";
		st.processState = "exited";
		st.autoState = null; // manual-verdict signal
		writeState(root, st);
		// Mini coordinator: the real manual_fence guard plus a disk-applying
		// sync_foreground — exactly the behavior the fix depends on end to end.
		const svc = service(root, {
			sendStateCommand: async (_root, cmd) => {
				if (cmd.source !== "dashboard-user" && isManualVerdict(readState(root, cmd.viewId))) {
					return { status: "rejected", reason: "manual_fence" };
				}
				if (cmd.kind === "sync_foreground") {
					const state = readState(root, cmd.viewId);
					writeState(root, { ...state, ...cmd.payload.projection });
					return { status: "applied" };
				}
				return { status: "applied" };
			},
		});
		assert.equal(await svc.syncHostedEvent("v1", { type: "input", source: "interactive", text: "go" }), true);
		const next = await waitFor(() => {
			const s = readState(root, "v1");
			return s?.semanticState === "working" ? s : null;
		});
		assert.ok(next, "the interactive mirror lifted the manual fence and resumed the completed row");
		assert.equal(next.processState, "alive");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncHostedEvent persists code refs (github.json) from bash gh commands", { skip: !gitAvailable() }, async () => {
	const root = freshRoot();
	const repo = freshRoot();
	try {
		initRepo(repo);
		execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/acme/widget.git"], { stdio: "ignore" });
		createView(root, { id: "v1", name: "a", cwd: repo, repoRoot: repo });
		const svc = service(root);
		assert.equal(await svc.syncHostedEvent("v1", {
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "gh issue comment 40 --body hi" },
		}), true);
		assert.equal(existsSync(P.codeRefsPath(root, "v1")), true);
		assert.equal(readCodeRefs(root, "v1").issue?.number, 40);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(repo, { recursive: true, force: true });
	}
});

test("syncForegroundEvent finalizes attached foreground turn from assistant output", async () => {
	const root = freshRoot();
	// Foreground classification now routes through the coordinator; pin it off so
	// the legacy direct-apply path keeps this unit-level assertions exact and no
	// detached coordinator can leak past the rmSync. The real-coordinator
	// foreground path has its own integration test below.
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const next = readState(root, "v1");
		assert.equal(next.semanticState, "idle");
		assert.equal(next.processState, "exited");
		assert.equal(next.latestAssistantPreview, "All done.");
		assert.equal(next.autoState?.kind, "in_progress");
		assert.equal(svc.row("v1").alive, false);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncForegroundEvent auto-completes foreground turn when auto-done flag is off", async () => {
	const root = freshRoot();
	process.env.AGENT_BOARD_AUTO_STATE_NO_DONE = "0";
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed");
		assert.equal(next.processState, "exited");
		assert.equal(next.autoState?.kind, "done");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		delete process.env.AGENT_BOARD_AUTO_STATE_NO_DONE;
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue 113: agent_end rebuild cannot clobber the in-flight message_end preview", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", undefined);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const fake = delayedMaterializingSendStateCommand(root, { delayMs: 20 });
		const text = "All done with the long task.";
		// Mirror production: serviceFor() builds a fresh service per event, so the
		// cache must survive across instances.
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		// agent_end reads state.json synchronously while the message_end write is
		// still delayed — the exact 0.7.0 race window.
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const final = await waitFor(() => {
			if (fake.applied.length < 4) return null;
			const s = readState(root, "v1");
			return s?.semanticState === "idle" && s?.latestAssistantPreview === text ? s : null;
		}, 3000);
		assert.ok(final, "the last materialized projection keeps the assistant preview");
		// Pin FIFO materialization order: agent_start, message_end, agent_end
		// baseline, agent_end tail (the fake rejects auto_state_classified, so the
		// classification-queued tail-write skip does not fire).
		assert.equal(fake.applied.length, 4);
		assert.equal(final.summary, text);
		assert.equal(final.lastAgentActivityAt != null, true);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue 113: multi-turn race cannot freeze the row on the previous turn's reply", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", undefined);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Seed the previous turn's materialized state: a NON-EMPTY preview and
		// timestamp already on disk, as every turn N>=2 of a real session has.
		const seeded = readState(root, "v1") ?? {};
		seeded.latestAssistantPreview = "Previous turn reply.";
		seeded.lastAgentActivityAt = 111;
		seeded.semanticState = "idle";
		seeded.processState = "exited";
		writeState(root, seeded);

		const fake = delayedMaterializingSendStateCommand(root, { delayMs: 20 });
		const text = "Second turn reply with new information.";
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		// agent_end rebuilds from the still-stale disk (previous turn's values);
		// its awaited baseline write lands after the in-flight message_end write.
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const final = await waitFor(() => {
			if (fake.applied.length < 4) return null;
			const s = readState(root, "v1");
			return s?.semanticState === "idle" && s?.latestAssistantPreview === text ? s : null;
		}, 3000);
		assert.ok(final, "the row must show the CURRENT turn's reply, not the previous one");
		assert.equal(final.summary, text);
		assert.ok(final.lastAgentActivityAt != null && final.lastAgentActivityAt > 111, "the activity timestamp advances to the new turn");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue 113: archiving a row evicts its preview cache entry", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		createView(root, { id: "v2", name: "b", cwd: "/r" });
		foregroundPreviewCache.remember("v1", { latestAssistantPreview: "one", lastAgentActivityAt: 1 });
		foregroundPreviewCache.remember("v2", { latestAssistantPreview: "two", lastAgentActivityAt: 2 });
		foregroundProjectionCache.remember("v1", { summary: "one" }, 1);
		foregroundProjectionCache.remember("v2", { summary: "two" }, 2);

		const res = await service(root).archive("v1");
		assert.equal(res.ok, true);
		assert.equal(foregroundPreviewCache.size(), 1, "only the archived view's entry is evicted");
		assert.equal(foregroundPreviewCache.backfill("v1", { latestAssistantPreview: "", lastAgentActivityAt: null }), false);
		assert.equal(foregroundPreviewCache.backfill("v2", { latestAssistantPreview: "", lastAgentActivityAt: null }), true);
		assert.equal(foregroundProjectionCache.size(), 1, "projection cache evicts the archived view too");
		assert.equal(foregroundProjectionCache.adopt("v1", { updatedAt: 0 }), false);
		assert.equal(foregroundProjectionCache.adopt("v2", { updatedAt: 0 }), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue 113: archiveByState evicts preview cache entries for archived rows", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		createView(root, { id: "v2", name: "b", cwd: "/r" });
		foregroundPreviewCache.remember("v1", { latestAssistantPreview: "one", lastAgentActivityAt: 1 });
		foregroundPreviewCache.remember("v2", { latestAssistantPreview: "two", lastAgentActivityAt: 2 });
		foregroundProjectionCache.remember("v1", { summary: "one" }, 1);
		foregroundProjectionCache.remember("v2", { summary: "two" }, 2);
		const s = readState(root, "v1");
		s.semanticState = "completed";
		s.processState = "exited";
		writeState(root, s);

		const res = service(root).archiveByState("completed");
		assert.equal(res.archived, 1);
		assert.equal(foregroundPreviewCache.size(), 1);
		assert.equal(foregroundProjectionCache.size(), 1, "projection cache evicts the archived view too");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue 113: real coordinator keeps the assistant preview through a foreground turn", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const text = "Coordinator round trip keeps this preview.";
		await service(root).syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await service(root).syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		await service(root).syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const final = await waitFor(() => {
			const s = readState(root, "v1");
			return s?.latestAssistantPreview === text ? s : null;
		});
		assert.ok(final, "preview survives the real coordinator round trip");
		assert.notEqual(final.summary, "Needs instructions");
		assert.equal(final.lastAgentActivityAt != null, true);
		// Let in-flight fire-and-forget beats settle against the tracked
		// coordinator before kill (see the input-mirror test above).
		await new Promise((resolve) => setTimeout(resolve, 150));
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("late foreground agent_end after a manual completion is fenced (#46 class, issue #91)", async () => {
	const root = freshRoot();
	// The fence is coordinator-independent (a plain disk read); coordinator off
	// keeps this unit-level and avoids spawning a coordinator for it.
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });
		assert.equal((await svc.markCompleted("v1")).ok, true);
		const completed = readState(root, "v1");
		assert.equal(completed.semanticState, "completed");

		// A stale/duplicate agent_end after the manual completion must not
		// resurrect the row via finalizeRun + projection.
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed");
		assert.equal(next.autoState ?? null, null, "manual fence signal (completed + autoState null) must survive");
		assert.equal(next.summary, completed.summary, "completion summary must survive the late event");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncForegroundEvent routes foreground classification through the coordinator (A8, service source)", async () => {
	const root = freshRoot();
	process.env.AGENT_BOARD_AUTO_STATE_NO_DONE = "0";
	process.env.AGENT_BOARD_SUMMARY_MODEL = "off";
	// Tracked coordinator: prevents a detached-coordinator leak past the rmSync
	// (the client's ensure path would otherwise spawn one).
	const coord = await startCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All done." }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		// The classification is materialized by the coordinator (not by the
		// service's direct write): the journal carries the service-sourced
		// command, and state.json carries its revision with CONSISTENT fields —
		// the foreground projection must not clobber semanticState back to the
		// pre-classification value while keeping autoState (#46-class mix).
		const records = readJournal(root);
		const classifyRecord = records.find(
			(r) => r.command?.kind === "auto_state_classified" && r.command?.source === "service",
		);
		assert.ok(classifyRecord, "journal carries the service-sourced classification");
		assert.equal(classifyRecord.result.status, "applied");

		const next = readState(root, "v1");
		assert.ok(next.materializedRevision >= classifyRecord.materializedRevision);
		assert.equal(next.semanticState, "completed");
		assert.equal(next.autoState?.kind, "done");
		assert.equal(next.autoState?.source, "heuristic");
	} finally {
		await coord.kill();
		delete process.env.AGENT_BOARD_AUTO_STATE_NO_DONE;
		delete process.env.AGENT_BOARD_SUMMARY_MODEL;
		rmSync(root, { recursive: true, force: true });
	}
});

test("markCompleted explicitly moves an inactive session to completed", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		s.summary = "All done.";
		s.latestAssistantPreview = "All done.";
		writeState(root, s);

		assert.deepEqual(await service(root).markCompleted("v1"), { ok: true });
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed");
		assert.equal(next.processState, "exited");
		assert.equal(next.summary, "All done.");
		assert.equal(next.needsInput, false);
		assert.equal(next.hasError, false);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("completeView goes through the coordinator command path", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", undefined);
	const prevBoardRoot = setEnv("AGENT_BOARD_ROOT", root);
	const prevPiDir = setEnv("PI_CODING_AGENT_DIR", root);
	const coord = await startCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		writeState(root, s);

		assert.deepEqual(await service(root).markCompleted("v1"), { ok: true });

		const records = readJournal(root);
		const record = records.find((r) => r.command?.kind === "mark_completed" && r.command?.viewId === "v1");
		assert.ok(record, "expected a mark_completed record in the coordinator journal");
		assert.equal(record.command.source, "dashboard-user");
		assert.equal(readState(root, "v1").semanticState, "completed");
	} finally {
		await coord.kill();
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		setEnv("AGENT_BOARD_ROOT", prevBoardRoot);
		setEnv("PI_CODING_AGENT_DIR", prevPiDir);
		rmSync(root, { recursive: true, force: true });
	}
});

test("completeView does not fall back to a direct write on ambiguous coordinator outcomes (issue #91)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		writeState(root, s);
		const before = readFileSync(P.statePath(root, "v1"), "utf8");

		// Ambiguous result (timeout: the command MAY already be journaled). The
		// service must surface it verbatim and never reach completeViewDirect —
		// a direct write here would bypass the single-writer fence (#46 class).
		const sent = [];
		const svc = service(root, {
			async sendStateCommand(_root, command) {
				sent.push(command);
				return { status: "rejected", reason: "timeout", materializedRevision: 0 };
			},
		});
		assert.deepEqual(await svc.markCompleted("v1"), { ok: false, error: "timeout" });
		assert.equal(sent.length, 1);
		assert.equal(sent[0].kind, "mark_completed");
		assert.equal(readFileSync(P.statePath(root, "v1"), "utf8"), before, "state.json must stay byte-identical on ambiguous outcomes");

		// Same guarantee for coordinator_unavailable (never-delivered, nothing journaled).
		const svcUnavailable = service(root, {
			async sendStateCommand() {
				return { status: "rejected", reason: "coordinator_unavailable", materializedRevision: 0 };
			},
		});
		assert.deepEqual(await svcUnavailable.markCompleted("v1"), { ok: false, error: "coordinator_unavailable" });
		assert.equal(readFileSync(P.statePath(root, "v1"), "utf8"), before, "state.json must stay byte-identical when the coordinator is unavailable");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("holdView and clearHoldView submit user-sourced commands (issue #145)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const sent = [];
		const svc = service(root, { sendStateCommand: async (_root, cmd) => { sent.push(cmd); return { status: "applied" }; } });
		assert.equal((await svc.holdView("v1")).ok, true);
		assert.equal(sent[0].kind, "mark_holding");
		assert.equal(sent[0].source, "dashboard-user");
		assert.equal((await svc.clearHoldView("v1")).ok, true);
		assert.equal(sent[1].kind, "clear_holding");
		assert.equal(sent[1].source, "dashboard-user");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("holdView refuses busy rows with the same wording as markCompleted (issue #145)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root, { sendStateCommand: async () => ({ status: "rejected", reason: "busy" }) });
		const res = await svc.holdView("v1");
		assert.equal(res.ok, false);
		assert.equal(res.error, "Wait for the active run to finish before placing on hold");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("markCompletedMany completes holding rows — d-key semantics need zero UI change (spec D4)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "holding";
		s.processState = "exited";
		writeState(root, s);
		const svc = service(root, { sendStateCommand: async (_root, cmd) => (cmd.kind === "mark_completed" ? { status: "applied" } : { status: "rejected", reason: "busy" }) });
		const res = await svc.markCompletedMany(["v1"]);
		assert.equal(res.completed, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile leaves holding rows untouched even with a terminal host record (issue #145)", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Seed a holding row whose host record is exited: reconcile must not
		// finalize it (looksActive allow-list skips exited/holding rows).
		const st = readState(root, "v1");
		st.semanticState = "holding";
		st.processState = "exited";
		writeState(root, st);
		writeHost(root, { viewId: "v1", state: "exited", runnerPid: null, childPid: null, instanceId: "i1", socketPath: "/no/s.sock" });
		const svc = service(root, { sendStateCommand: async () => ({ status: "rejected", reason: "manual_fence" }) });
		await svc.reconcile();
		assert.equal(readState(root, "v1").semanticState, "holding");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("markVisited records a durable lastVisitedAt timestamp", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const before = readState(root, "v1");
		assert.equal(before.lastVisitedAt, null);
		assert.deepEqual(await service(root).markVisited("v1"), { ok: true });
		const after = await waitFor(() => {
			const s = readState(root, "v1");
			return typeof s?.lastVisitedAt === "number" ? s : null;
		});
		assert.ok(after, "lastVisitedAt materialized through the coordinator");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});


test("markCompletedMany completes inactive rows and skips live/already-done rows", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "idle1", name: "idle1", cwd: "/r" });
		createView(root, { id: "done1", name: "done1", cwd: "/r" });
		createView(root, { id: "live1", name: "live1", cwd: "/r" });
		const idle = readState(root, "idle1");
		idle.semanticState = "idle";
		idle.processState = "exited";
		writeState(root, idle);
		const done = readState(root, "done1");
		done.semanticState = "completed";
		done.processState = "exited";
		writeState(root, done);
		const live = readState(root, "live1");
		live.semanticState = "working";
		live.processState = "alive";
		writeState(root, live);

		assert.deepEqual(await service(root).markCompletedMany(["idle1", "done1", "live1"]), {
			ok: true,
			completed: 1,
			skipped: 2,
			completedIds: ["idle1"],
		});
		assert.equal(readState(root, "idle1").semanticState, "completed");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});


test("archiveMany archives explicit completed rows and skips live ones", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "done1", name: "done1", cwd: "/r" });
		createView(root, { id: "done2", name: "done2", cwd: "/r" });
		createView(root, { id: "live1", name: "live1", cwd: "/r" });
		for (const id of ["done1", "done2"]) {
			const s = readState(root, id);
			s.semanticState = "completed";
			s.processState = "exited";
			writeState(root, s);
		}
		const live = readState(root, "live1");
		live.semanticState = "working";
		live.processState = "alive";
		writeState(root, live);

		assert.deepEqual(await service(root).archiveMany(["done1", "done2", "live1"]), { ok: true, archived: 2, skipped: 1 });
		assert.deepEqual(service(root).rows().map((r) => r.meta.id), ["live1"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("busy replies queue and drain when idle", async () => {
	// mark_queued now travels through the coordinator (issue #91); this test
	// asserts queue/drain mechanics against a mocked launch, so pin legacy mode
	// instead of spawning a real detached coordinator per run.
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "working";
		st.processState = "alive";
		writeState(root, st);
		const launched = [];
		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			launch: (_root, config) => {
				launched.push(config);
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		const queued = await svc.reply("v1", "next step");
		assert.equal(queued.ok, true);
		assert.equal(queued.queued, true);
		assert.equal(svc.followUps("v1").summary.queuedCount, 1);

		const idle = readState(root, "v1");
		idle.semanticState = "idle";
		idle.processState = "exited";
		writeState(root, idle);
		const drained = await svc.drainNextFollowUp("v1");
		assert.equal(drained.ok, true);
		assert.equal(launched.length, 1);
		assert.equal(launched[0].prompt, "next step");
		assert.equal(svc.followUps("v1").summary.queuedCount, 0);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

/**
 * Issue #286 fixture: queue a reply while busy, then drain it once idle, and
 * return the json-runner config the drain spawned with. `sessionText` is
 * written verbatim into the view's session file ("" = empty/unrestorable).
 */
async function replyDrainCapture(root, sessionText) {
	const meta = createView(root, { id: "v1", name: "r", cwd: "/r", defaultModel: "prov/default-a", defaultThinking: "high" });
	if (sessionText !== null) writeFileSync(meta.sessionFile, sessionText);
	const st = readState(root, "v1");
	st.semanticState = "working";
	st.processState = "alive";
	writeState(root, st);
	const launched = [];
	const svc = service(root, {
		ptySupport: () => ({ ok: false, reason: "test" }),
		launch: (_root, config) => {
			launched.push(config);
			return { pid: null, configPath: "/no/config.json" };
		},
	});
	const queued = await svc.reply("v1", "next step");
	assert.equal(queued.ok, true);
	const idle = readState(root, "v1");
	idle.semanticState = "idle";
	idle.processState = "exited";
	writeState(root, idle);
	const drained = await svc.drainNextFollowUp("v1");
	assert.equal(drained.ok, true);
	assert.equal(launched.length, 1);
	return { launched: launched[0], svc };
}

test("json-runner follow-up on a restorable session omits model/thinking flags (issue #286)", async () => {
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const root = freshRoot();
	try {
		const sessionText = [
			JSON.stringify({ type: "session", id: "s1", cwd: "/r" }),
			JSON.stringify({ type: "thinking_level_change", id: "e1", parentId: null, thinkingLevel: "medium" }),
			JSON.stringify({ type: "model_change", id: "e2", parentId: "e1", provider: "prov", modelId: "picked-b" }),
			JSON.stringify({ type: "message", id: "e3", parentId: "e2", message: { role: "user", content: "hi" } }),
			JSON.stringify({ type: "message", id: "e4", parentId: "e3", message: { role: "assistant", content: "yo" } }),
		].join("\n") + "\n";
		const { launched } = await replyDrainCapture(root, sessionText);
		assert.equal(launched.model, null);
		assert.equal(launched.thinkingLevel, null);
		assert.ok(readDiagnostics(root, "v1").some((d) => d.code === "launch_prefs_from_session"));
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("json-runner follow-up on an empty session keeps launch defaults (issue #286)", async () => {
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const root = freshRoot();
	try {
		const { launched } = await replyDrainCapture(root, "");
		assert.equal(launched.model, "prov/default-a");
		assert.equal(launched.thinkingLevel, "high");
		assert.ok(!readDiagnostics(root, "v1").some((d) => d.code === "launch_prefs_from_session"), "no drop → no diagnostic");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("adoptSession creates and reuses rows for an existing session file", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const sessionFile = join(root, "current.jsonl");
		const svc = service(root);
		const first = await svc.adoptSession({ sessionFile, cwd: "/r", name: "current" });
		assert.equal(first.ok, true);
		assert.equal(first.reused, false);
		const second = await svc.adoptSession({ sessionFile, cwd: "/r", name: "current renamed" });
		assert.equal(second.ok, true);
		assert.equal(second.reused, true);
		assert.equal(second.viewId, first.viewId);
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile does not drain queued follow-ups after failed terminal state", () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "failed";
		st.processState = "exited";
		writeState(root, st);
		const launched = [];
		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			launch: (_root, config) => {
				launched.push(config);
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		svc.queueFollowUp("v1", "should wait");
		svc.reconcile();
		assert.equal(launched.length, 0);
		assert.equal(svc.followUps("v1").summary.queuedCount, 1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("busy steering actions queue raw steering payloads", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "working";
		st.processState = "alive";
		writeState(root, st);
		const svc = service(root);
		const res = await svc.requestPlan("v1", "make a plan");
		assert.equal(res.ok, true);
		const queue = svc.followUps("v1").queue;
		assert.equal(queue.items[0].kind, "plan_request");
		assert.equal(queue.items[0].text, "make a plan");
		assert.doesNotMatch(queue.items[0].text, /Create an implementation plan only/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("idle non-PTY plan request launches with plan run kind", async () => {
	// Coordinator-off pin: launch-config intent, mocked launch (issue #91).
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "idle";
		st.processState = "exited";
		writeState(root, st);
		const launched = [];
		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			launch: (_root, config) => {
				launched.push(config);
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		const res = await svc.requestPlan("v1", "make a plan");
		assert.equal(res.ok, true);
		assert.equal(launched.length, 1);
		assert.equal(launched[0].kind, "plan");
		assert.match(launched[0].prompt, /Create an implementation plan only/);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("adoptSession resets reused inactive failed row to idle so queued bg prompts can drain", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const sessionFile = join(root, "current.jsonl");
		const svc = service(root);
		const first = await svc.adoptSession({ sessionFile, cwd: "/r", name: "current" });
		const state = readState(root, first.viewId);
		state.semanticState = "failed";
		state.processState = "exited";
		state.hasError = true;
		state.error = "old failure";
		writeState(root, state);
		const reused = await svc.adoptSession({ sessionFile, cwd: "/r", name: "current" });
		assert.equal(reused.reused, true);
		const next = await waitFor(() => {
			const s = readState(root, first.viewId);
			return s?.semanticState === "idle" ? s : null;
		});
		assert.ok(next, "adopt_session materialized the idle reset");
		assert.equal(next.hasError, false);
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile finalizes host-backed row when PTY host exits without agent_end", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "queued";
		st.processState = "alive";
		st.currentRunId = null;
		writeState(root, st);
		writeHost(root, {
			version: 1,
			viewId: "v1",
			mode: "pty",
			runnerPid: null,
			childPid: null,
			socketPath: P.controlSocketPath(root, "v1"),
			state: "exited",
			startedAt: 1,
			lastSeenAt: 2,
			endedAt: 3,
			exitCode: 0,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		assert.equal(await service(root).reconcile(), 1);
		const next = await waitFor(() => {
			const s = readState(root, "v1");
			return s?.processState === "exited" ? s : null;
		});
		assert.ok(next, "reconcile_finalize materialized through the coordinator");
		assert.equal(next.semanticState, "idle");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("adopted external session does not fall back to JSON runner when PTY is unavailable", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const sessionFile = join(root, "external-current.jsonl");
		const launched = [];
		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			launch: (_root, config) => {
				launched.push(config);
				return { pid: null, configPath: "/no/config.json" };
			},
		});
		const adopted = await svc.adoptSession({ sessionFile, cwd: "/r", name: "current" });
		const res = await svc.reply(adopted.viewId, "continue", { delivery: "now" });
		assert.equal(res.ok, false);
		assert.match(res.error, /PTY is required/);
		assert.equal(launched.length, 0);
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile finalizes stale starting/alive host snapshots", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "working";
		st.processState = "alive";
		st.currentRunId = null;
		writeState(root, st);
		writeHost(root, {
			version: 1,
			viewId: "v1",
			mode: "pty",
			runnerPid: 99999999,
			childPid: null,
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
		});
		assert.equal(await service(root).reconcile(), 1);
		const next = await waitFor(() => {
			const s = readState(root, "v1");
			return s?.semanticState === "failed" ? s : null;
		});
		assert.ok(next, "reconcile_finalize materialized the failed verdict");
		assert.equal(next.processState, "exited");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile skips a starting host claim only while the start-grace knob allows", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "queued";
		st.processState = "alive";
		st.currentRunId = null;
		writeState(root, st);
		// A fresh claim with no runner pid yet: a normal cold start, not an orphan.
		writeHost(root, {
			version: 1,
			viewId: "v1",
			mode: "pty",
			runnerPid: null,
			childPid: null,
			socketPath: P.controlSocketPath(root, "v1"),
			state: "starting",
			claimAt: Date.now(),
			startedAt: Date.now(),
			lastSeenAt: Date.now(),
			endedAt: null,
			exitCode: null,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		// Inside the production grace the claim is a cold start: skipped, not failed.
		assert.equal(await service(root).reconcile(), 0);
		assert.equal(readState(root, "v1").semanticState, "queued", "claim inside the grace is not finalized");
		// The reader is dynamic, so the knob set after import flips the very same claim.
		process.env.AGENT_BOARD_TEST_HOST_START_GRACE_MS = "0";
		try {
			assert.equal(await service(root).reconcile(), 1);
			const failed = await waitFor(() => {
				const s = readState(root, "v1");
				return s?.semanticState === "failed" ? s : null;
			});
			assert.ok(failed, "grace=0 flips the claim to a failed verdict");
		} finally {
			delete process.env.AGENT_BOARD_TEST_HOST_START_GRACE_MS;
		}
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("resolveAttachTarget honors AGENT_BOARD_TEST_HOST_RECOVERY_GRACE_MS for stale stops", async () => {
	const root = freshRoot();
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// A `stopping` record whose revoke is 30s old and whose processes are provably
		// gone: stale under the production 5s recovery grace, ineligible under a huge one.
		writeHost(root, {
			version: 1,
			viewId: "v1",
			mode: "pty",
			instanceId: "i1",
			runnerPid: 999999,
			runnerIdentity: { pid: 999999, startToken: "tok" },
			runnerSpawnedAt: 1,
			childPid: null,
			socketPath: P.controlSocketPath(root, "v1"),
			state: "stopping",
			claimAt: 1_000_000 - 30_000,
			stopRequestedAt: 1_000_000 - 30_000,
			revokeToken: "rev-2",
			stopReason: "user",
			readyAt: 12_345,
			startedAt: 1_000_000 - 60_000,
			lastSeenAt: 1_000_000 - 30_000,
			endedAt: null,
			exitCode: null,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		let clock = 1_000_000;
		let spawns = 0;
		let probes = 0;
		const svc = service(root, {
			now: () => clock,
			sleepFn: async () => {
				clock += 100;
			},
			probeHostFn: async () => {
				probes += 1;
				return { classification: "ready", connected: true, protocolValid: true, ready: true, viewId: "v1", instanceId: "i1", state: "alive", errorCode: null };
			},
			observeProcess: () => "dead",
			launchHost: (_root, config) => {
				spawns += 1;
				return { pid: process.pid, configPath: config.configPath };
			},
		});
		process.env.AGENT_BOARD_TEST_HOST_RECOVERY_GRACE_MS = "600000";
		try {
			const result = await svc.resolveAttachTarget("v1", { timeoutMs: 500 });
			assert.equal(result.kind, "pending", `huge recovery grace keeps the stale stop ineligible: ${JSON.stringify(result)}`);
			assert.match(result.reason, /timed out/);
			assert.equal(spawns, 0, "no recovery while the grace window is still open");
			assert.equal(probes, 0, "an ineligible stop is never probed");
			assert.equal(readHost(root, "v1")?.instanceId, "i1", "record untouched");
		} finally {
			delete process.env.AGENT_BOARD_TEST_HOST_RECOVERY_GRACE_MS;
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("createService schedules screen log GC with the prefs retention", async () => {
	const root = freshRoot();
	try {
		writeLaunchPrefs(root, { screenLogRetentionDays: 3 });
		const calls = [];
		service(root, { pruneScreenLogs: (r, o) => calls.push([r, o]) });
		// GC is deferred via setImmediate; one tick is enough (FIFO order).
		await new Promise((r) => setImmediate(r));
		assert.equal(calls.length, 1);
		assert.equal(calls[0][0], root);
		assert.deepEqual(calls[0][1], { retentionDays: 3 });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failing screen log GC does not break createService", async () => {
	const root = freshRoot();
	try {
		const svc = service(root, {
			pruneScreenLogs: () => {
				throw new Error("gc boom");
			},
		});
		await new Promise((r) => setImmediate(r));
		assert.equal(typeof svc.row, "function"); // service still constructed fine
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensureHost passes screenLogMaxBytes from prefs into HostConfig", async () => {
	const root = freshRoot();
	try {
		writeLaunchPrefs(root, { screenLogMaxSize: 2048 });
		const meta = createView(root, { id: "gc1", name: "gc1", cwd: process.cwd() });
		writeFileSync(meta.sessionFile, "");
		let captured = null;
		const svc = service(root, {
			ptySupport: () => ({ ok: true }),
			launchHost: (r, config) => {
				captured = config;
				return { pid: process.pid, configPath: "/no/host-config.json" };
			},
		});
		const result = await svc.ensureHost("gc1");
		assert.equal(result.ok, true);
		assert.equal(captured.screenLogMaxBytes, 2048);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("screen log GC writes a summary record to gc-history.jsonl when it reclaims", async () => {
	const root = freshRoot();
	try {
		const now = Date.now();
		const DAY = 24 * 60 * 60 * 1000;
		createView(root, { id: "gc9", name: "gc9", cwd: process.cwd() });
		writeHost(root, {
			version: 1,
			viewId: "gc9",
			mode: "pty",
			runnerPid: null,
			childPid: null,
			socketPath: "",
			state: "exited",
			startedAt: now - 11 * DAY,
			lastSeenAt: now - 10 * DAY,
			endedAt: now - 10 * DAY,
			exitCode: 0,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		writeFileSync(P.screenLogPath(root, "gc9"), Buffer.alloc(4096, 65));
		// Backdate host.json past the heartbeat grace window so the sweep acts.
		const oldSecs = (now - 10 * DAY) / 1000;
		utimesSync(P.hostPath(root, "gc9"), oldSecs, oldSecs);
		service(root); // no pruneScreenLogs override → the real sweep runs
		await new Promise((r) => setImmediate(r));
		const lines = readFileSync(P.gcHistoryPath(root), "utf8").trim().split("\n");
		const record = JSON.parse(lines[lines.length - 1]);
		assert.equal(record.removed, 1);
		assert.ok(record.bytesReclaimed >= 4096);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("screen log GC stays silent when nothing is reclaimed", async () => {
	const root = freshRoot();
	try {
		service(root);
		await new Promise((r) => setImmediate(r));
		assert.equal(existsSync(P.gcHistoryPath(root)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("persistent skippedForeign does not trigger gc-history records", async () => {
	const root = freshRoot();
	try {
		const now = Date.now();
		// A permanent foreign dir holding an old screen.log: skippedForeign > 0 on
		// every pass, but nothing is ever removed — no record may be appended.
		const foreign = join(P.viewsDir(root), "not-a-view");
		mkdirSync(foreign, { recursive: true });
		writeFileSync(P.screenLogPath(root, "not-a-view"), Buffer.alloc(4096, 65));
		const oldSecs = (now - 30 * 24 * 60 * 60 * 1000) / 1000;
		utimesSync(P.screenLogPath(root, "not-a-view"), oldSecs, oldSecs);
		service(root);
		await new Promise((r) => setImmediate(r));
		assert.equal(existsSync(P.gcHistoryPath(root)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("errors-only GC passes produce no gc-history record", async () => {
	const root = freshRoot();
	try {
		const now = Date.now();
		const DAY = 24 * 60 * 60 * 1000;
		createView(root, { id: "gcerr", name: "gcerr", cwd: process.cwd() });
		writeHost(root, {
			version: 1,
			viewId: "gcerr",
			mode: "pty",
			runnerPid: null,
			childPid: null,
			socketPath: "",
			state: "exited",
			startedAt: now - 11 * DAY,
			lastSeenAt: now - 10 * DAY,
			endedAt: now - 10 * DAY,
			exitCode: 0,
			error: null,
			cols: 80,
			rows: 24,
			attachedClients: 0,
		});
		// A directory named screen.log: stat succeeds, unlink fails with EISDIR on
		// every pass — a persistent errors>0 condition that must stay silent.
		mkdirSync(P.screenLogPath(root, "gcerr"));
		const oldSecs = (now - 10 * DAY) / 1000;
		utimesSync(P.hostPath(root, "gcerr"), oldSecs, oldSecs);
		service(root);
		await new Promise((r) => setImmediate(r));
		assert.equal(existsSync(P.gcHistoryPath(root)), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("ensureHost probes PTY support with TTL cache, not forced refresh", async () => {
	const root = freshRoot();
	const oldForce = process.env.AGENT_BOARD_FORCE_PTY;
	try {
		process.env.AGENT_BOARD_FORCE_PTY = "1";
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		writeFileSync(meta.sessionFile, JSON.stringify({ type: "session", id: "s1", cwd: "/r" }) + "\n");
		const probeCalls = [];
		const svc = service(root, {
			ptySupport: (opts = {}) => { probeCalls.push(opts); return { ok: true }; },
			launchHost: () => ({ pid: process.pid, configPath: "/no/host-config.json" }),
		});
		const res = await svc.ensureHost("v1");
		assert.equal(res.ok, true);
		assert.ok(probeCalls.length >= 1);
		for (const opts of probeCalls) {
			assert.notEqual(opts?.refresh, true, "ensureHost must not force ptySupport refresh");
		}
	} finally {
		if (oldForce === undefined) delete process.env.AGENT_BOARD_FORCE_PTY;
		else process.env.AGENT_BOARD_FORCE_PTY = oldForce;
		rmSync(root, { recursive: true, force: true });
	}
});

test("reconcile auto-drain uses the cached PTY probe, never forced refresh", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "idle";
		st.processState = "exited";
		writeState(root, st);
		const probeCalls = [];
		const svc = service(root, {
			ptySupport: (opts = {}) => {
				probeCalls.push(opts);
				return { ok: false, reason: "test" };
			},
			launch: () => ({ pid: null, configPath: "/no/config.json" }),
		});
		const queued = svc.queueFollowUp("v1", "next step");
		assert.equal(queued.ok, true);
		const fixed = await svc.reconcile();
		assert.ok(fixed >= 1, "reconcile drained the queued follow-up");
		assert.ok(probeCalls.length >= 1, "drain path probed ptySupport");
		for (const opts of probeCalls) {
			assert.notEqual(opts?.refresh, true, "reconcile→drain must not force ptySupport refresh");
		}
		// Settle the fire-and-forget mark_queued beat against the tracked
		// coordinator before kill (prevents an untracked twin past the rmSync).
		await new Promise((resolve) => setTimeout(resolve, 150));
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("F1: reply on a manually completed row re-launches — mark_queued travels as dashboard-user", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		createView(root, { id: "v1", name: "done", cwd: "/r" });
		const manual = readState(root, "v1");
		manual.semanticState = "completed";
		manual.processState = "exited";
		manual.autoState = null;
		manual.currentRunId = "run_old";
		writeState(root, manual);

		const svc = service(root, {
			ptySupport: () => ({ ok: false, reason: "test" }),
			launch: () => ({ pid: null, configPath: "/no/config.json" }),
		});
		const res = await svc.reply("v1", "continue on the done row", { delivery: "now" });
		assert.equal(res.ok, true, `reply should re-launch a done row: ${JSON.stringify(res)}`);
		assert.equal(res.hostMode, "json-runner");

		// The mark_queued beat is fire-and-forget: settle it against the tracked
		// coordinator, then assert the source attribution and the row flip.
		const record = await waitFor(() => {
			const r = readJournal(root).find((e) => e?.command?.kind === "mark_queued" && e?.command?.viewId === "v1");
			return r || null;
		});
		assert.equal(record.command.source, "dashboard-user", "launching is user intent — mark_queued must travel as dashboard-user to lift the manual fence");
		const state = await waitFor(() => {
			const s = readState(root, "v1");
			return s.semanticState === "queued" ? s : null;
		});
		assert.equal(state.autoState ?? null, null, "the fence signal is cleared by the user's re-launch");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("markCompleted clears autoState in the run status so in-flight model passes skip refinement", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", undefined);
	const prevBoardRoot = setEnv("AGENT_BOARD_ROOT", root);
	const prevPiDir = setEnv("PI_CODING_AGENT_DIR", root);
	const coord = await startCoordinator(root);
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		s.currentRunId = "run_1";
		s.summary = "All done.";
		s.latestAssistantPreview = "All done.";
		writeState(root, s);
		writeStatus(root, {
			version: 1,
			runId: "run_1",
			viewId: "v1",
			pid: null,
			startedAt: 1,
			endedAt: 2,
			exitCode: 0,
			kind: "dispatch",
			prompt: "x",
			model: null,
			semanticState: "completed",
			processState: "exited",
			summary: "All done.",
			lastActivityAt: 2,
			currentTool: null,
			latestAssistantPreview: "All done.",
			question: null,
			pendingQuestions: [],
			error: null,
			lastAgentActivityAt: null,
			stopReason: null,
			stoppedByUser: false,
			turns: 1,
			toolCount: 0,
			eventCount: 0,
			lastEventAt: null,
			usage: null,
			stallReason: null,
			evidenceSummary: null,
			autoState: { version: 1, kind: "done", semanticState: "completed", confidence: "high", source: "heuristic", reason: "done", question: null, classifiedAt: 2, lastAgentActivityAt: null, textHash: "abc" },
		});

		assert.deepEqual(await service(root).markCompleted("v1"), { ok: true });
		const nextStatus = readStatus(root, "v1", "run_1");
		assert.equal(nextStatus.autoState, null);
		const next = readState(root, "v1");
		assert.equal(next.semanticState, "completed");
		assert.equal(next.autoState, null);
	} finally {
		await coord.kill();
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		setEnv("AGENT_BOARD_ROOT", prevBoardRoot);
		setEnv("PI_CODING_AGENT_DIR", prevPiDir);
		rmSync(root, { recursive: true, force: true });
	}
});

/** Minimal recoverable new-protocol host record for identity observation tests. */
function identityHost(root, viewId, patch = {}) {
	writeHost(root, {
		version: 1,
		viewId,
		mode: "pty",
		instanceId: "i1",
		configPath: P.hostConfigPathFor(root, viewId, "i1"),
		socketPath: P.hostEndpointPathFor(process.platform, root, viewId, "i1"),
		claimAt: Date.now() - 60_000,
		claimPid: null,
		runnerPid: null,
		runnerIdentity: null,
		runnerSpawnedAt: null,
		childPid: null,
		childIdentity: null,
		childSpawnedAt: null,
		state: "alive",
		startedAt: Date.now() - 60_000,
		lastSeenAt: Date.now(),
		endedAt: null,
		exitCode: null,
		error: null,
		readyAt: Date.now() - 50_000,
		cols: 80,
		rows: 24,
		attachedClients: 0,
		stopRequestedAt: null,
		revokeToken: null,
		stopReason: null,
		...patch,
	});
}

test("observe: a matching win32 token is owned and a mismatching one is foreign", async () => {
	/** Run one recovery against a runner identity recorded with `recordToken` and re-read as `observedToken`. */
	async function run(recordToken, observedToken) {
		const root = freshRoot();
		const signals = [];
		let alive = true;
		try {
			createView(root, { id: "v1", name: "a", cwd: "/r" });
			identityHost(root, "v1", {
				runnerPid: 4242,
				runnerIdentity: { pid: 4242, startToken: recordToken },
				runnerSpawnedAt: 1,
			});
			const svc = service(root, {
				isAlive: () => alive,
				readStartToken: async () => observedToken,
				signalOwnedProcess: (identity, signal) => {
					signals.push({ pid: identity.pid, signal });
					alive = false;
				},
			});
			const res = await svc.recoverHost("v1", "i1");
			return { res, signals, host: readHost(root, "v1") };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	// Equal tokens → "owned": the runner is escalated once, then observed dead.
	const owned = await run("ct:111", "ct:111");
	assert.equal(owned.res.ok, true);
	assert.deepEqual(owned.signals, [{ pid: 4242, signal: "SIGTERM" }], "an owned runner receives the escalation");
	assert.notEqual(owned.host.instanceId, "i1", "the owned-then-dead runner is replaced");

	// A reused pid reads a different token → "foreign": ended but never signalled.
	const foreign = await run("ct:111", "ct:222");
	assert.equal(foreign.res.ok, true);
	assert.equal(foreign.res.recovered, true);
	assert.deepEqual(foreign.signals, [], "a foreign pid must never be signalled");
});

test("observe: a null record token never reads a token and stays unknown", async () => {
	const root = freshRoot();
	const signals = [];
	let readCalls = 0;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		identityHost(root, "v1", {
			runnerPid: 4242,
			runnerIdentity: { pid: 4242, startToken: null },
			runnerSpawnedAt: 1,
		});
		const svc = service(root, {
			isAlive: () => true,
			readStartToken: async () => {
				readCalls += 1;
				return "ct:111";
			},
			probeProcessIdentity: async () => null,
			signalOwnedProcess: (identity, signal) => signals.push({ pid: identity.pid, signal }),
		});

		const res = await svc.recoverHost("v1", "i1");

		assert.equal(res.ok, false);
		assert.equal(res.error, "recovery_pending");
		assert.equal(readCalls, 0, "a null record token must not trigger a token read");
		assert.deepEqual(signals, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("observe: tokenMemo reads each pid's token once per recovery", async () => {
	const root = freshRoot();
	const signals = [];
	let readCalls = 0;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		// Runner and child share one pid so two observations must share one token read.
		identityHost(root, "v1", {
			runnerPid: 4242,
			runnerIdentity: { pid: 4242, startToken: "ct:222" },
			runnerSpawnedAt: 1,
			childPid: 4242,
			childIdentity: { pid: 4242, startToken: "ct:222" },
			childSpawnedAt: 1,
		});
		const svc = service(root, {
			isAlive: () => true,
			readStartToken: async () => {
				readCalls += 1;
				return "ct:111";
			},
			signalOwnedProcess: (identity, signal) => signals.push({ pid: identity.pid, signal }),
		});

		const res = await svc.recoverHost("v1", "i1");

		assert.equal(res.ok, true);
		assert.equal(res.recovered, true, "two foreign observations end both roles");
		assert.deepEqual(signals, []);
		assert.equal(readCalls, 1, "runner and child share one memoized token read for the same pid");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("revalidate: a reused pid with a different token never receives a signal", async () => {
	const root = freshRoot();
	const signals = [];
	let readCalls = 0;
	let clock = 1_000_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		identityHost(root, "v1", {
			runnerPid: 4242,
			runnerIdentity: { pid: 4242, startToken: "ct:111" },
			runnerSpawnedAt: 1,
		});
		const svc = service(root, {
			now: () => clock,
			sleepFn: async () => {
				clock += 1_000;
			},
			isAlive: () => true,
			readStartToken: async () => {
				readCalls += 1;
				// First read is the observation; every later read is the pre-signal re-read.
				return readCalls === 1 ? "ct:111" : "ct:222";
			},
			signalOwnedProcess: (identity, signal) => signals.push({ pid: identity.pid, signal }),
		});

		const res = await svc.recoverHost("v1", "i1");

		assert.equal(res.ok, false);
		assert.equal(res.error, "recovery_pending");
		assert.deepEqual(signals, [], "a token that changed after observation must never be signalled");
		assert.ok(readCalls >= 2, `expected a live re-read before signalling, got ${readCalls} read(s)`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("revalidate: a failing re-read refuses the signal", async () => {
	const root = freshRoot();
	const signals = [];
	let readCalls = 0;
	let clock = 1_000_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		identityHost(root, "v1", {
			runnerPid: 4242,
			runnerIdentity: { pid: 4242, startToken: "ct:111" },
			runnerSpawnedAt: 1,
		});
		const svc = service(root, {
			now: () => clock,
			sleepFn: async () => {
				clock += 1_000;
			},
			isAlive: () => true,
			readStartToken: async () => {
				readCalls += 1;
				// The observation read succeeds; the pre-signal re-read is unverifiable.
				return readCalls === 1 ? "ct:111" : null;
			},
			signalOwnedProcess: (identity, signal) => signals.push({ pid: identity.pid, signal }),
		});

		const res = await svc.recoverHost("v1", "i1");

		assert.equal(res.ok, false);
		assert.equal(res.error, "recovery_pending");
		assert.deepEqual(signals, [], "an unreadable token must never authorise a signal");
		assert.ok(readCalls >= 2, `expected a live re-read before signalling, got ${readCalls} read(s)`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("degradation: unreadable token and unavailable probe stay unknown and pend recovery", async () => {
	const root = freshRoot();
	const signals = [];
	let tokenReads = 0;
	let probeCalls = 0;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		identityHost(root, "v1", {
			state: "stopping",
			stopRequestedAt: 1,
			runnerPid: 4242,
			runnerIdentity: { pid: 4242, startToken: "ct:111" },
			runnerSpawnedAt: 1,
		});
		const svc = service(root, {
			isAlive: () => true,
			readStartToken: async () => {
				tokenReads += 1;
				return null;
			},
			probeProcessIdentity: async () => {
				probeCalls += 1;
				return null;
			},
			signalOwnedProcess: (identity, signal) => signals.push({ pid: identity.pid, signal }),
		});

		const res = await svc.recoverHost("v1", "i1");

		assert.equal(res.ok, false);
		assert.equal(res.error, "recovery_pending", "an unverifiable identity never releases or replaces the host");
		assert.equal(tokenReads, 1, "the recorded token path was attempted");
		assert.equal(probeCalls, 1, "the #217 probe fallback was attempted");
		assert.deepEqual(signals, [], "an unverifiable process is never signalled");
		const pending = readDiagnostics(root, "v1").filter((e) => e.code === "host_recovery_pending");
		assert.ok(
			pending.some((e) => e.details.role === "runner" && e.details.observation === "unknown"),
			"the stranded runner was observed as unknown",
		);
		assert.equal(readHost(root, "v1")?.instanceId, "i1", "the record is untouched (no release, no replacement)");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("syncHostedEvent mirrors a compaction window end to end (issue #297)", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		s.summary = "Needs instructions";
		writeState(root, s);

		assert.equal(await svc.syncHostedEvent("v1", { type: "session_before_compact", reason: "manual", willRetry: false }), true);
		const compacting = readState(root, "v1");
		assert.equal(compacting.semanticState, "working");
		assert.equal(compacting.processState, "alive");
		assert.equal(compacting.summary, "Compacting context…");
		assert.equal(compacting.compaction.phase, "running");
		assert.equal(compacting.compaction.previous.semanticState, "idle");
		assert.equal(service(root).row("v1").alive, true);
		// The busy guards now see the row (they key on semanticState only).
		assert.equal((await service(root).markCompleted("v1")).ok, false);
		assert.equal((await service(root).holdView("v1")).ok, false);

		assert.equal(await svc.syncHostedEvent("v1", { type: "session_compact", reason: "manual", willRetry: false, fromExtension: false }), true);
		const restored = readState(root, "v1");
		assert.equal(restored.semanticState, "idle");
		assert.equal(restored.processState, "exited");
		assert.equal(restored.summary, "Needs instructions");
		assert.equal(restored.compaction, null);
		assert.equal(service(root).row("v1").alive, false);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a mid-run compaction end restores the pre-compaction summary (issue #297)", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		const s = readState(root, "v1");
		s.semanticState = "working";
		s.processState = "alive";
		s.summary = "Needs instructions";
		s.latestTool = { name: "bash", path: null };
		writeState(root, s);

		assert.equal(await svc.syncHostedEvent("v1", { type: "session_before_compact", reason: "manual", willRetry: false }), true);
		assert.equal(readState(root, "v1").summary, "Compacting context…");

		assert.equal(await svc.syncHostedEvent("v1", { type: "session_compact", reason: "manual", willRetry: false, fromExtension: false }), true);
		const resumed = readState(root, "v1");
		// A disk rebuild hands the window's own text back as currentTool.summary;
		// re-deriving instead of restoring the snapshot made it a fixpoint until the
		// next tool event.
		assert.equal(resumed.summary, "Needs instructions");
		assert.equal(resumed.semanticState, "working");
		assert.equal(resumed.compaction, null);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a failed compaction surfaces pi's message and never fakes a failed run (issue #297)", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		const s = readState(root, "v1");
		s.semanticState = "idle";
		s.processState = "exited";
		s.summary = "Needs instructions";
		writeState(root, s);

		await svc.syncHostedEvent("v1", { type: "session_before_compact", reason: "manual", willRetry: false });
		await svc.syncHostedEvent("v1", {
			type: "session_compact_failed",
			reason: "manual",
			aborted: false,
			willRetry: false,
			errorMessage: "Compaction failed: Nothing to compact (session too small)",
			fromExtension: false,
		});
		const failed = readState(root, "v1");
		assert.equal(failed.semanticState, "idle");
		assert.equal(failed.processState, "exited");
		assert.equal(failed.error, "Compaction failed: Nothing to compact (session too small)");
		assert.equal(failed.compaction.phase, "failed");
		assert.match(failed.summary, /^Compaction failed: /);

		// The next real activity drops the notice (invariant I6).
		await svc.syncHostedEvent("v1", { type: "input", text: "try again" });
		const resumed = readState(root, "v1");
		assert.equal(resumed.compaction, null);
		assert.equal(resumed.semanticState, "working");
		assert.equal(resumed.summary, "Running…");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("an aborted compaction restores the pre-compaction row silently (issue #297)", async () => {
	const root = freshRoot();
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", "off");
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const svc = service(root);
		const s = readState(root, "v1");
		s.semanticState = "needs_input";
		s.processState = "exited";
		s.summary = "Approve this plan?";
		s.question = "Approve this plan?";
		s.pendingQuestions = [{ toolCallId: "q1", question: "Approve this plan?" }];
		writeState(root, s);

		await svc.syncHostedEvent("v1", { type: "session_before_compact", reason: "manual", willRetry: false });
		await svc.syncHostedEvent("v1", { type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, errorMessage: undefined });
		const restored = readState(root, "v1");
		assert.equal(restored.semanticState, "needs_input");
		assert.equal(restored.question, "Approve this plan?");
		assert.equal(restored.error, null);
		assert.equal(restored.compaction, null);
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a fast-failing compaction cannot strand an idle row in working (issue #297, R1-G2)", async () => {
	const root = freshRoot();
	// The coordinator must stay enabled: with it disabled, writeForegroundState
	// short-circuits to a synchronous writeState and the in-flight window this
	// test exists to cover never happens.
	const prevCoordinator = setEnv("AGENT_BOARD_COORDINATOR", undefined);
	const fake = delayedMaterializingSendStateCommand(root, { delayMs: 20 });
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const st = readState(root, "v1");
		st.semanticState = "idle";
		st.processState = "exited";
		st.summary = "Needs instructions";
		// Strictly stale: foregroundProjectionCache.adopt only corrects a rebuild
		// whose updatedAt is older than the cached stamp, so a fresh timestamp
		// would let a same-millisecond tie hide the in-flight projection.
		st.updatedAt = 1;
		writeState(root, st);

		// Back-to-back hooks while the begin projection is still in flight.
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, { type: "session_before_compact", reason: "manual" });
		await service(root, { sendStateCommand: fake.send }).syncForegroundEvent(meta.sessionFile, {
			type: "session_compact_failed",
			reason: "manual",
			aborted: false,
			willRetry: false,
			errorMessage: "Compaction failed: Nothing to compact (session too small)",
		});

		// The stand-in materializes on its own timers; both projections must have
		// gone through it, or the assertions below prove nothing about the race.
		const applied = await waitFor(() => fake.applied.length >= 2, 3000);
		assert.ok(applied, "both projections went through the delayed coordinator stand-in");
		const settled = await waitFor(() => {
			const s = readState(root, "v1");
			return s.compaction?.phase === "failed" ? s : null;
		});
		assert.ok(settled, "the failure notice materialized");
		assert.equal(settled.semanticState, "idle", "never stranded on working");
		assert.equal(settled.processState, "exited");
	} finally {
		setEnv("AGENT_BOARD_COORDINATOR", prevCoordinator);
		rmSync(root, { recursive: true, force: true });
	}
});

test("a foreground beat is stamped above the persisted foregroundStamp (issue #320, spec A6)", async () => {
	const root = freshRoot();
	const realNow = Date.now;
	// A stamp persisted by an earlier process (or before a clock rollback) that
	// sits ABOVE the current wall clock: the next beat must still exceed it.
	const persisted = 1_700_000_000_000;
	Date.now = () => persisted - 60_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const seeded = readState(root, "v1");
		seeded.foregroundStamp = persisted;
		writeState(root, seeded);
		const sent = [];
		const svc = service(root, { sendStateCommand: async (_root, cmd) => { sent.push(cmd); return { status: "applied", reason: cmd.kind }; } });
		await svc.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		const beats = await waitFor(() => {
			const found = sent.filter((c) => c.kind === "sync_foreground");
			return found.length >= 1 ? found : null;
		});
		assert.ok(beats, "the tool event produced a sync_foreground beat");
		const stamp = beats[0].payload.projection.updatedAt;
		assert.ok(stamp > persisted, `stamp ${stamp} must exceed the persisted floor ${persisted}`);
	} finally {
		Date.now = realNow;
		rmSync(root, { recursive: true, force: true });
	}
});

test("a legacy row's updatedAt floors the next stamp when no foregroundStamp exists (issue #320, spec §3.1)", async () => {
	const root = freshRoot();
	const realNow = Date.now;
	// A row written before the guard exists: it carries only the last projection
	// stamp (updatedAt), which sits above the current wall clock. That is the best
	// available high-water mark, so the next beat must still exceed it.
	const persisted = 1_700_000_000_000;
	Date.now = () => persisted - 60_000;
	try {
		createView(root, { id: "v1", name: "a", cwd: "/r" });
		const seeded = readState(root, "v1");
		seeded.updatedAt = persisted;
		delete seeded.foregroundStamp;
		writeState(root, seeded);
		const sent = [];
		const svc = service(root, { sendStateCommand: async (_root, cmd) => { sent.push(cmd); return { status: "applied", reason: cmd.kind }; } });
		await svc.syncHostedEvent("v1", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } });
		const beats = await waitFor(() => {
			const found = sent.filter((c) => c.kind === "sync_foreground");
			return found.length >= 1 ? found : null;
		});
		assert.ok(beats, "the tool event produced a sync_foreground beat");
		const stamp = beats[0].payload.projection.updatedAt;
		assert.ok(stamp > persisted, `stamp ${stamp} must exceed the legacy updatedAt floor ${persisted}`);
	} finally {
		Date.now = realNow;
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #320 A2: a late mid-turn projection cannot clobber the agent_end row or its classification", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const text = "All done with the long task.";
		// Arrival inversion only: the mid-turn message_end beat is held back past
		// agent_end's awaited terminal write, exactly like a slower ensure probe.
		const results = [];
		const delayed = service(root, {
			sendStateCommand: async (targetRoot, cmd) => {
				const projection = cmd.kind === "sync_foreground" ? cmd.payload?.projection : null;
				const midTurn = projection?.semanticState === "working" && projection.latestAssistantPreview === text;
				if (midTurn) await new Promise((resolve) => setTimeout(resolve, 150));
				const result = await sendStateCommand(targetRoot, cmd);
				results.push({ kind: cmd.kind, midTurn, result });
				return result;
			},
		});
		await delayed.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await delayed.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		await delayed.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });

		const late = await waitFor(() => results.find((r) => r.midTurn) ?? null, 3000);
		assert.ok(late, "the delayed mid-turn beat was dispatched");
		assert.equal(late.result.status, "rejected");
		assert.equal(late.result.reason, "stale_projection");
		// Let the remaining fire-and-forget beats settle before reading the row.
		await new Promise((resolve) => setTimeout(resolve, 150));
		const final = readState(root, "v1");
		assert.equal(final.semanticState, "idle");
		assert.equal(final.processState, "exited");
		assert.equal(final.latestAssistantPreview, text);
		assert.ok(final.autoState && final.autoState.semanticState === "idle", "the agent_end classification survives the late beat");
		assert.equal(final.foregroundStamp > 0, true);
		assert.equal(
			readDiagnostics(root, "v1").some((d) => d.code === "state_command_not_applied" && d.details?.reason === "stale_projection"),
			true,
			"sendLifecycleCommand records the decided reject as a warn (spec §3.2)",
		);
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #320 A4: a normal foreground turn through the real coordinator lands its newest beat", async () => {
	const root = freshRoot();
	const { coord, restore } = await startTrackedCoordinator(root);
	try {
		const meta = createView(root, { id: "v1", name: "a", cwd: "/r" });
		const text = "A normal turn ends here.";
		const beats = [];
		const svc = service(root, {
			sendStateCommand: async (targetRoot, cmd) => {
				const result = await sendStateCommand(targetRoot, cmd);
				if (cmd.kind === "sync_foreground") beats.push({ stamp: cmd.payload.projection.updatedAt, result });
				return result;
			},
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_start" });
		await svc.syncForegroundEvent(meta.sessionFile, {
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
		});
		await svc.syncForegroundEvent(meta.sessionFile, { type: "agent_end" });
		await new Promise((resolve) => setTimeout(resolve, 200));

		const final = readState(root, "v1");
		assert.equal(final.semanticState, "idle");
		assert.equal(final.processState, "exited");
		assert.equal(final.latestAssistantPreview, text);
		assert.ok(final.autoState && final.autoState.semanticState === "idle", "the turn's classification is materialized");
		assert.ok(beats.length >= 3, `expected agent_start, message_end and agent_end beats, got ${beats.length}`);
		const maxStamp = Math.max(...beats.map((b) => b.stamp));
		for (const b of beats.filter((x) => x.stamp === maxStamp)) {
			assert.equal(b.result.status, "applied", "the newest beat must never be rejected");
		}
		assert.equal(final.foregroundStamp, maxStamp, "the row records the newest applied stamp");
	} finally {
		await coord.kill();
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #354: scheduleScreenLogGc:false opts out of construction-time screen log GC", async () => {
	const root = freshRoot();
	try {
		const calls = [];
		service(root, {
			scheduleScreenLogGc: false,
			pruneScreenLogs: (r, o) => calls.push([r, o]),
		});
		await new Promise((r) => setImmediate(r));
		assert.equal(calls.length, 0, "scheduleScreenLogGc:false must not schedule pruneScreenLogs");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #354: syncForegroundEvent on unmanaged session skips archived view artifacts and self-heals external meta edits", async () => {
	const root = freshRoot();
	try {
		const archived = createView(root, { id: "arch1", name: "archived", cwd: "/r" });
		archived.archived = true;
		writeMeta(root, archived);
		// Remove archived view's non-meta files and corrupt state.json if someone ever read it:
		// unmanaged lookup must never need loadRow() on archived views.
		const svc = service(root, { scheduleScreenLogGc: false });
		assert.equal(await svc.syncForegroundEvent("/unmanaged/session.jsonl", { type: "agent_start" }), false);

		// Matching archived view is still found via index (e.g. for adoptSession reuse).
		const adopted = await svc.adoptSession({ sessionFile: archived.sessionFile });
		assert.equal(adopted.ok, true);
		assert.equal(adopted.reused, true);
		assert.equal(adopted.viewId, "arch1");

		// External meta.json edit (bypassing writeMeta) self-heals on mismatch.
		const newPath = join(root, "sessions", "moved.jsonl");
		const rawMeta = JSON.parse(readFileSync(P.metaPath(root, "arch1"), "utf8"));
		rawMeta.sessionFile = newPath;
		writeFileSync(P.metaPath(root, "arch1"), JSON.stringify(rawMeta));
		// Old path must not match the moved view.
		assert.equal(await svc.syncForegroundEvent(archived.sessionFile, { type: "agent_start" }), false);
		// After self-heal invalidation, new path resolves cleanly.
		assert.equal(await svc.syncForegroundEvent(newPath, { type: "agent_start" }), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("issue #354: resolveViewLaunchPrefs fast-paths null defaults without reading sessionFile and caches scanned capabilities", async () => {
	const root = freshRoot();
	clearLaunchPrefsCacheForTests();
	try {
		// Null defaults must not need to scan the session file.
		const metaNull = createView(root, { id: "vnull", name: "null-defaults", cwd: process.cwd(), defaultModel: null, defaultThinking: null });
		writeFileSync(metaNull.sessionFile, "");
		const captured = [];
		const svc = service(root, {
			scheduleScreenLogGc: false,
			ptySupport: () => ({ ok: true }),
			launchHost: (r, cfg) => {
				captured.push(cfg);
				return { pid: process.pid, configPath: "/no/cfg.json" };
			},
		});
		const resNull = await svc.ensureHost(metaNull.id);
		assert.equal(resNull.ok, true);
		assert.equal(captured[0].model, null);
		assert.equal(captured[0].thinkingLevel, null);

		// Non-null defaults scan session JSONL, cache capabilities, and still emit diagnostics on drop.
		const metaWithDefaults = createView(root, {
			id: "vdef",
			name: "with-defaults",
			cwd: process.cwd(),
			defaultModel: "prov/default-a",
			defaultThinking: "high",
		});
		writeFileSync(
			metaWithDefaults.sessionFile,
			`${JSON.stringify({ type: "model_change", id: "e1", parentId: null, provider: "prov", modelId: "picked" })}\n${JSON.stringify({ type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: "hi" } })}\n`,
		);
		const run1 = await svc.ensureHost(metaWithDefaults.id);
		assert.equal(run1.ok, true);
		assert.equal(captured[1].model, null, "model dropped on first launch");
		assert.equal(captured[1].thinkingLevel, "high");

		// Mark exited and relaunch against the unchanged session file (cache hit) — diagnostic must still fire.
		writeHost(root, {
			version: 1, viewId: metaWithDefaults.id, mode: "pty", instanceId: "old",
			runnerPid: null, childPid: null, socketPath: "", state: "exited",
			startedAt: Date.now() - 5000, lastSeenAt: Date.now() - 4000, endedAt: Date.now() - 4000,
			exitCode: 0, error: null, cols: 80, rows: 24, attachedClients: 0,
		});
		const run2 = await svc.ensureHost(metaWithDefaults.id);
		assert.equal(run2.ok, true);
		assert.equal(captured[2].model, null, "cached capability still drops model on relaunch");
		const dropEvents = readDiagnostics(root, metaWithDefaults.id).filter((e) => e.code === "launch_prefs_from_session");
		assert.equal(dropEvents.length, 2, "diagnostic recorded on both launches even with capability cache hit");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
