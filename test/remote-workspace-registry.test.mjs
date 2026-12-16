import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApiProblem } from "../src/remote/protocol.mjs";
import {
	createWorkspaceRegistry,
	isPathContained,
	planDynamicWorktree,
	resolveAllowedRepoPath,
	resolveWorkspace,
	workspaceKeyForRepoRoot,
} from "../src/remote/workspace-registry.mjs";

function initGitRepo(dir, { bare = false, withCommit = true } = {}) {
	mkdirSync(dir, { recursive: true });
	if (bare) {
		execFileSync("git", ["init", "--bare", dir], { stdio: "ignore" });
		return;
	}
	execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
	execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"], { stdio: "ignore" });
	if (withCommit) {
		writeFileSync(join(dir, "README.md"), "hello\n");
		execFileSync("git", ["-C", dir, "add", "README.md"], { stdio: "ignore" });
		execFileSync("git", ["-C", dir, "commit", "-m", "init"], { stdio: "ignore" });
	}
}

async function assertRejectsProblem(promise, status, code) {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof ApiProblem, `expected ApiProblem, got ${err}`);
		assert.equal(err.status, status, err.message);
		assert.equal(err.code, code, err.message);
		return true;
	});
}

test("createWorkspaceRegistry validates, enforces per-mode maxWritersLimit, and freezes entries", () => {
	const registry = createWorkspaceRegistry([{ id: "ws-main", baseCheckout: "/srv/work/main", defaultBranch: "main", maxWriters: 3 }]);
	assert.deepEqual(resolveWorkspace(registry, "ws-main"), {
		baseCheckout: "/srv/work/main", defaultBranch: "main", maxWriters: 3,
	});
	assert.equal(Object.isFrozen(registry), true);
	assert.throws(() => createWorkspaceRegistry([{ id: "ws", baseCheckout: "relative", defaultBranch: "main" }]), /invalid checkout/);
	assert.throws(() => createWorkspaceRegistry([
		{ id: "ws", baseCheckout: "/srv/work/a", defaultBranch: "main" },
		{ id: "ws", baseCheckout: "/srv/work/b", defaultBranch: "main" },
	]), /unique/);
	// isolated-worker enforces PILOT_MAX_WRITERS (3); host-unified permits up to 64.
	assert.throws(
		() => createWorkspaceRegistry([{ id: "ws", baseCheckout: "/srv/work/a", defaultBranch: "main", maxWriters: 4 }], { maxWritersLimit: 4, mode: "isolated-worker" }),
		TypeError,
	);
	assert.throws(
		() => resolveWorkspace(registry, "ws-main", { maxWritersLimit: 4, mode: "isolated-worker" }),
		{ status: 500, code: "invalid_workspace" },
	);
	const hostRegistry = createWorkspaceRegistry(
		[{ id: "ws", baseCheckout: "/srv/work/a", defaultBranch: "main", maxWriters: 16 }],
		{ maxWritersLimit: 16, mode: "host-unified" },
	);
	assert.equal(resolveWorkspace(hostRegistry, "ws", { maxWritersLimit: 16, mode: "host-unified" }).maxWriters, 16);
});

test("A5: isPathContained and workspaceKeyForRepoRoot handle sibling names and deterministic SAFE_IDs", () => {
	assert.equal(isPathContained("/srv/work", "/srv/work"), true);
	assert.equal(isPathContained("/srv/work", "/srv/work/app"), true);
	assert.equal(isPathContained("/srv/work", "/srv/work/..foo"), true);
	assert.equal(isPathContained("/srv/work", "/srv/work/.."), false);
	assert.equal(isPathContained("/srv/work", "/srv/work/../other"), false);
	assert.equal(isPathContained("/srv/work", "/srv/work2/app"), false);

	const keyA = workspaceKeyForRepoRoot("/srv/work/app");
	const keyB = workspaceKeyForRepoRoot("/srv/work/app/");
	assert.equal(keyA, keyB);
	assert.match(keyA, /^repo_[0-9a-f]{16}$/);
	assert.notEqual(keyA, workspaceKeyForRepoRoot("/srv/work/other"));
});

test("A5: resolveAllowedRepoPath enforces lexical pre-check, double realpath containment, and non-bare non-empty git repo", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "ab-allowed-roots-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));

	const allowedRoot = join(base, "allowed");
	const outsideRoot = join(base, "outside");
	mkdirSync(allowedRoot, { recursive: true });
	mkdirSync(outsideRoot, { recursive: true });

	const validRepo = join(allowedRoot, "demo-repo");
	const nestedSubdir = join(validRepo, "packages", "core");
	initGitRepo(validRepo);
	mkdirSync(nestedSubdir, { recursive: true });

	const dotDotSibling = join(allowedRoot, "..foo");
	initGitRepo(dotDotSibling);

	const outsideRepo = join(outsideRoot, "secret-repo");
	initGitRepo(outsideRepo);

	// Symlink inside allowedRoots pointing to a valid repo outside allowedRoots.
	const symlinkEscape = join(allowedRoot, "link-escape");
	symlinkSync(outsideRepo, symlinkEscape);

	// Parent outside allowedRoots is a git repo, and a nested folder inside it is configured as an allowedRoot.
	const parentOutsideRepo = join(base, "outer-git");
	initGitRepo(parentOutsideRepo);
	const childAllowedRoot = join(parentOutsideRepo, "inner-allowed");
	const childWorkDir = join(childAllowedRoot, "sub");
	mkdirSync(childWorkDir, { recursive: true });

	const nonGitDir = join(allowedRoot, "plain-dir");
	mkdirSync(nonGitDir, { recursive: true });

	const bareRepo = join(allowedRoot, "bare.git");
	initGitRepo(bareRepo, { bare: true });

	const emptyRepo = join(allowedRoot, "unborn-repo");
	initGitRepo(emptyRepo, { withCommit: false });

	const regularFile = join(allowedRoot, "notes.txt");
	writeFileSync(regularFile, "not a directory\n");

	// Valid repo & subdirectory return the canonical top-level repoRoot.
	const resolvedDirect = await resolveAllowedRepoPath(validRepo, [allowedRoot]);
	assert.equal(resolvedDirect.repoRoot, realpathSync(validRepo));
	assert.equal(resolvedDirect.workspaceKey, workspaceKeyForRepoRoot(realpathSync(validRepo)));
	assert.equal(resolvedDirect.displayName, "demo-repo");

	const resolvedSub = await resolveAllowedRepoPath(nestedSubdir, [allowedRoot]);
	assert.deepEqual(resolvedSub, resolvedDirect);

	// Sibling directory named `..foo` inside allowedRoots is permitted.
	const resolvedDotDot = await resolveAllowedRepoPath(dotDotSibling, [allowedRoot]);
	assert.equal(resolvedDotDot.repoRoot, realpathSync(dotDotSibling));
	assert.equal(resolvedDotDot.displayName, "..foo");

	// Symlink escaping allowedRoots is forbidden (403).
	await assertRejectsProblem(resolveAllowedRepoPath(symlinkEscape, [allowedRoot]), 403, "forbidden");

	// Non-existent path outside allowedRoots fails lexical pre-check with 403 (never 400 existence oracle).
	await assertRejectsProblem(
		resolveAllowedRepoPath(join(outsideRoot, "definitely-does-not-exist"), [allowedRoot]),
		403,
		"forbidden",
	);
	// Path traversal escaping allowedRoots also fails lexical pre-check with 403.
	await assertRejectsProblem(
		resolveAllowedRepoPath(join(allowedRoot, "..", "outside", "secret-repo"), [allowedRoot]),
		403,
		"forbidden",
	);
	// Subdirectory inside allowedRoots whose Git toplevel is OUTSIDE allowedRoots is rejected with 403.
	await assertRejectsProblem(
		resolveAllowedRepoPath(childWorkDir, [childAllowedRoot]),
		403,
		"forbidden",
	);
	// Empty allowedRoots denies everything with 403.
	await assertRejectsProblem(resolveAllowedRepoPath(validRepo, []), 403, "forbidden");

	// Inside allowedRoots: missing dir, file, non-git dir, bare repo, and unborn repo return 400 invalid_repo_path.
	await assertRejectsProblem(resolveAllowedRepoPath(join(allowedRoot, "missing-inside"), [allowedRoot]), 400, "invalid_repo_path");
	await assertRejectsProblem(resolveAllowedRepoPath(regularFile, [allowedRoot]), 400, "invalid_repo_path");
	await assertRejectsProblem(resolveAllowedRepoPath(nonGitDir, [allowedRoot]), 400, "invalid_repo_path");
	await assertRejectsProblem(resolveAllowedRepoPath(bareRepo, [allowedRoot]), 400, "invalid_repo_path");
	await assertRejectsProblem(resolveAllowedRepoPath(emptyRepo, [allowedRoot]), 400, "invalid_repo_path");
	await assertRejectsProblem(resolveAllowedRepoPath("relative/path", [allowedRoot]), 400, "invalid_repo_path");

	// planDynamicWorktree produces a detached HEAD worktree plan under remote-worktrees/<key>/<sessionId>.
	const plan = planDynamicWorktree({
		root: join(base, "board"),
		repoRoot: resolvedDirect.repoRoot,
		workspaceKey: resolvedDirect.workspaceKey,
		sessionId: "sess_1",
		maxWriters: 16,
		maxWritersLimit: 16,
	});
	assert.equal(plan.baseCheckout, resolvedDirect.repoRoot);
	assert.equal(plan.worktreePath, join(base, "board", "remote-worktrees", resolvedDirect.workspaceKey, "sess_1"));
	assert.deepEqual(plan.args, ["-C", resolvedDirect.repoRoot, "worktree", "add", "--detach", plan.worktreePath, "HEAD"]);
});
