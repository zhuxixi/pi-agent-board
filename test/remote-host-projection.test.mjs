import test from "node:test";
import assert from "node:assert/strict";

import { SEMANTIC_STATES } from "../src/core/types.mjs";
import {
	computeSnapshotFingerprint,
	deriveHostCwd,
	deriveRepoDisplayLabel,
	HOST_LOCAL_WORKSPACE_ID,
	projectLocalRowToSnapshot,
	resolveSessionWorkspaceId,
	syntheticPtyRunId,
} from "../src/remote/host-projection.mjs";

const REGISTRY = Object.freeze({
	"board-repo": {
		id: "board-repo",
		baseCheckout: "/home/dev/git/pi-agent-board",
		defaultBranch: "main",
		displayName: "Agent Board",
	},
});

function makeRow(overrides = {}) {
	return {
		meta: {
			id: "view-1",
			name: "fix-login",
			cwd: "/home/dev/git/other-project",
			repoCwd: "/home/dev/git/other-project",
			repoRoot: "/home/dev/git/other-project",
			worktreeMode: "off",
			worktreePath: null,
			archived: false,
			updatedAt: 1000,
			...(overrides.meta ?? {}),
		},
		state: {
			semanticState: "idle",
			currentRunId: null,
			summary: "Ready",
			latestAssistantPreview: "Done",
			latestTool: null,
			needsInput: false,
			pendingQuestions: [],
			updatedAt: 2000,
			...(overrides.state ?? {}),
		},
		alive: overrides.alive ?? false,
		hostAlive: overrides.hostAlive ?? false,
		hostActive: overrides.hostActive ?? false,
		host: overrides.host ?? null,
		followUps: overrides.followUps ?? { queuedCount: 0, lastQueuedPreview: null },
	};
}

test("resolveSessionWorkspaceId matches origin workspace, registered repoRoot, and falls back to host-local", () => {
	assert.equal(
		resolveSessionWorkspaceId({ origin: { kind: "remote", workspaceId: "board-repo" }, repoRoot: "/elsewhere" }, REGISTRY),
		"board-repo",
	);
	assert.equal(
		resolveSessionWorkspaceId({ repoRoot: "/home/dev/git/pi-agent-board/" }, REGISTRY),
		"board-repo",
	);
	assert.equal(
		resolveSessionWorkspaceId({ repoRoot: "/home/dev/git/unregistered" }, REGISTRY),
		HOST_LOCAL_WORKSPACE_ID,
	);
});

test("deriveRepoDisplayLabel never leaks full host paths and sanitizes control sequences", () => {
	assert.equal(deriveRepoDisplayLabel({ repoRoot: "/home/dev/git/pi-agent-board" }, "board-repo", REGISTRY), "Agent Board");
	assert.equal(deriveRepoDisplayLabel({ repoRoot: "/home/elling/secret/my-\x1b[31mrepo" }, HOST_LOCAL_WORKSPACE_ID, REGISTRY), "my-repo");
	assert.equal(deriveRepoDisplayLabel({}, HOST_LOCAL_WORKSPACE_ID, REGISTRY), HOST_LOCAL_WORKSPACE_ID);
});

test("Issue #349: deriveHostCwd prefers repoCwd over internal worktree cwd and projectLocalRowToSnapshot carries hostCwd/hostHomeDir", () => {
	assert.equal(
		deriveHostCwd({
			cwd: "/tmp/board/remote-worktrees/repo_1/view-1",
			repoCwd: "/home/admin/workspace/git-repo/jfox",
			repoRoot: "/home/admin/workspace/git-repo/jfox",
		}),
		"/home/admin/workspace/git-repo/jfox",
	);
	// Monorepo subdirectory keeps its exact repoCwd instead of collapsing to repoRoot.
	assert.equal(
		deriveHostCwd({
			cwd: "/home/admin/workspace/mono/packages/web",
			repoCwd: "/home/admin/workspace/mono/packages/web",
			repoRoot: "/home/admin/workspace/mono",
		}),
		"/home/admin/workspace/mono/packages/web",
	);
	assert.equal(deriveHostCwd({ repoCwd: "/home/admin/my-\x1b[31mproj" }), "/home/admin/my-proj");
	assert.equal(deriveHostCwd({}), null);

	const snap = projectLocalRowToSnapshot(makeRow(), {
		workerId: "poolab",
		registry: REGISTRY,
		hostHomeDir: "/home/dev",
	});
	assert.equal(snap.repoDisplayLabel, "other-project");
	assert.equal(snap.hostCwd, "/home/dev/git/other-project");
	assert.equal(snap.hostHomeDir, "/home/dev");
});

test("projectLocalRowToSnapshot preserves all 8 SemanticStates, holding+queue, json-runner liveness, and cold sessions", () => {
	for (const semanticState of SEMANTIC_STATES) {
		const row = makeRow({
			state: { semanticState, summary: `state:${semanticState}` },
			alive: semanticState === "working",
		});
		const snap = projectLocalRowToSnapshot(row, { workerId: "w1", generation: "g1", registry: REGISTRY });
		assert.equal(snap.state, semanticState);
		assert.equal(snap.projectionVersion, 1);
		assert.equal(snap.mode, "host-unified");
		assert.equal(snap.repoDisplayLabel, "other-project");
		assert.equal(snap.workspaceId, HOST_LOCAL_WORKSPACE_ID);
	}

	// Holding row with queued follow-ups keeps holding state and queue metadata.
	const holdingSnap = projectLocalRowToSnapshot(makeRow({
		state: { semanticState: "holding" },
		followUps: { queuedCount: 2, lastQueuedPreview: "next \x1b[32mstep" },
	}));
	assert.equal(holdingSnap.state, "holding");
	assert.equal(holdingSnap.queue.queuedFollowUpCount, 2);
	assert.equal(holdingSnap.queue.lastQueuedPreview, "next step");

	// Non-PTY json-runner session remains alive with its real currentRunId.
	const runnerSnap = projectLocalRowToSnapshot(makeRow({
		state: { semanticState: "working", currentRunId: "run_abc", latestTool: { name: "bash", path: null } },
		alive: true,
		hostAlive: false,
		hostActive: false,
		host: null,
	}));
	assert.equal(runnerSnap.alive, true);
	assert.equal(runnerSnap.hostAlive, false);
	assert.equal(runnerSnap.currentRunId, "run_abc");
	assert.equal(runnerSnap.toolActivity, "bash");
	assert.equal(runnerSnap.queue.hostInstanceId, null);

	// Cold idle session has null hostInstanceId and null currentRunId.
	const coldSnap = projectLocalRowToSnapshot(makeRow({
		state: { semanticState: "idle" },
		host: null,
		hostAlive: false,
		hostActive: false,
	}));
	assert.equal(coldSnap.hostAlive, false);
	assert.equal(coldSnap.queue.hostInstanceId, null);
	assert.equal(coldSnap.currentRunId, null);
});

test("projectLocalRowToSnapshot generates synthetic pty runId for busy/needs_input PTY sessions without runId", () => {
	for (const semanticState of ["working", "queued", "needs_input"]) {
		const snap = projectLocalRowToSnapshot(makeRow({
			state: {
				semanticState,
				currentRunId: null,
				needsInput: semanticState === "needs_input",
				pendingQuestions: semanticState === "needs_input" ? [{ toolCallId: "tc-1", question: "Proceed?" }] : [],
			},
			hostAlive: true,
			hostActive: true,
			host: { instanceId: "inst-42", state: "alive" },
		}));
		assert.equal(snap.currentRunId, syntheticPtyRunId("inst-42"));
		assert.equal(snap.currentRunId, "pty_inst-42");
		assert.equal(snap.queue.hostInstanceId, "inst-42");
		assert.equal(snap.queue.needsAnswer, semanticState === "needs_input");
		if (semanticState === "needs_input") {
			assert.deepEqual(snap.queue.dialogIds, ["tc-1"]);
		}
	}

	// Idle live warm host does not fabricate a synthetic runId.
	const idleWarm = projectLocalRowToSnapshot(makeRow({
		state: { semanticState: "idle", currentRunId: null },
		hostAlive: true,
		hostActive: true,
		host: { instanceId: "inst-42", state: "alive" },
	}));
	assert.equal(idleWarm.currentRunId, null);
	assert.equal(idleWarm.queue.hostInstanceId, "inst-42");
});

test("projectLocalRowToSnapshot projects archived state, worktreeMode, remote origin, and deterministic fingerprints", () => {
	const worktreeRow = makeRow({
		meta: {
			worktreeMode: "worktree",
			worktreePath: "/tmp/board/remote-worktrees/board-repo/view-1",
			origin: { kind: "remote", workerId: "w-7700k", workspaceId: "board-repo" },
		},
	});
	const activeSnap = projectLocalRowToSnapshot(worktreeRow, { workerId: "w-7700k", registry: REGISTRY });
	assert.equal(activeSnap.worktreeMode, "worktree");
	assert.equal(activeSnap.workspaceId, "board-repo");
	assert.equal(activeSnap.repoDisplayLabel, "Agent Board");
	assert.deepEqual(activeSnap.origin, { kind: "remote", workerId: "w-7700k", workspaceId: "board-repo" });

	const fp1 = computeSnapshotFingerprint(activeSnap);
	const fp2 = computeSnapshotFingerprint({ ...activeSnap });
	assert.equal(fp1, fp2);

	const archivedSnap = projectLocalRowToSnapshot(makeRow({
		meta: { archived: true },
		state: { semanticState: "working", currentRunId: "run_1" },
		alive: true,
		hostAlive: true,
		hostActive: true,
		host: { instanceId: "inst-1" },
	}));
	assert.equal(archivedSnap.state, "archived");
	assert.deepEqual(archivedSnap.archive, { state: "archived" });
	assert.equal(archivedSnap.alive, false);
	assert.equal(archivedSnap.hostAlive, false);
	assert.equal(archivedSnap.currentRunId, null);
	assert.equal(archivedSnap.queue.hostInstanceId, null);
	assert.notEqual(computeSnapshotFingerprint(archivedSnap), fp1);
});
