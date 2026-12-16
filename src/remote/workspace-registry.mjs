import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

import { ApiProblem, sanitizeTerminalText } from "./protocol.mjs";

const exec = promisify(execFile);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_REPO_PATH_LEN = 4096;
export const PILOT_MAX_WRITERS = 3;
export const HOST_UNIFIED_DEFAULT_MAX_WRITERS = 16;
export const HOST_UNIFIED_MAX_WRITERS_CAP = 64;

function capForMode(mode) {
	return mode === "isolated-worker" ? PILOT_MAX_WRITERS : HOST_UNIFIED_MAX_WRITERS_CAP;
}

/** Build the immutable workspace map used by the executor. */
export function createWorkspaceRegistry(workspaces, { maxWritersLimit = PILOT_MAX_WRITERS, mode } = {}) {
	if (!Array.isArray(workspaces)) throw new TypeError("workspaces must be an array");
	const cap = mode ? capForMode(mode) : HOST_UNIFIED_MAX_WRITERS_CAP;
	if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > cap) {
		throw new TypeError("maxWritersLimit must be a bounded positive integer");
	}
	const registry = Object.create(null);
	for (const workspace of workspaces) {
		if (!workspace || typeof workspace.id !== "string" || Object.hasOwn(registry, workspace.id)) throw new TypeError("workspace IDs must be unique strings");
		resolveWorkspace({ [workspace.id]: workspace }, workspace.id, { maxWritersLimit, mode });
		registry[workspace.id] = { ...workspace };
	}
	return Object.freeze(registry);
}

export function resolveWorkspace(registry, workspaceId, { maxWritersLimit = PILOT_MAX_WRITERS, mode } = {}) {
	const workspace = registry && Object.hasOwn(registry, workspaceId) ? registry[workspaceId] : null;
	if (!workspace) throw new ApiProblem(404, "workspace_not_found", "workspace_not_found: workspace is not registered");
	const cap = mode ? capForMode(mode) : HOST_UNIFIED_MAX_WRITERS_CAP;
	if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > cap) {
		throw new ApiProblem(500, "invalid_workspace", "invalid_workspace: invalid writer limit");
	}
	const { baseCheckout, defaultBranch, maxWriters = maxWritersLimit } = workspace;
	if (typeof baseCheckout !== "string" || !isAbsolute(baseCheckout)
		|| typeof defaultBranch !== "string" || !defaultBranch
		|| !Number.isInteger(maxWriters) || maxWriters < 1 || maxWriters > maxWritersLimit) {
		throw new ApiProblem(500, "invalid_workspace", "invalid_workspace: invalid checkout, branch, or writer limit");
	}
	return { baseCheckout: resolve(baseCheckout), defaultBranch, maxWriters };
}

/** Pure path containment predicate that permits sibling names like `..foo`. */
export function isPathContained(rootPath, targetPath) {
	const rel = relative(rootPath, targetPath);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Deterministic SAFE_ID workspace key for a dynamic repository root. */
export function workspaceKeyForRepoRoot(repoRoot) {
	const digest = createHash("sha256").update(resolve(repoRoot), "utf8").digest("hex").slice(0, 16);
	return `repo_${digest}`;
}

async function defaultGitExec(args) {
	const { stdout } = await exec("git", args);
	return stdout;
}

/**
 * Validate a dynamic `repoPath` against `allowedRoots` (lexical pre-check +
 * realpath containment on both target and Git top-level + non-bare/non-empty
 * Git repository verification). Executed on the host executor side.
 */
export async function resolveAllowedRepoPath(
	repoPath,
	allowedRoots,
	{ realpathSyncImpl = realpathSync, statSyncImpl = statSync, gitExec = defaultGitExec } = {},
) {
	if (typeof repoPath !== "string" || repoPath.length === 0 || repoPath.length > MAX_REPO_PATH_LEN
		|| repoPath.includes("\0") || !isAbsolute(repoPath)) {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: repoPath must be a bounded absolute path");
	}
	if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
		throw new ApiProblem(403, "forbidden", "forbidden");
	}
	// Lexical pre-check runs before realpathSync to prevent 400 vs 403 existence oracles outside allowedRoots.
	const normalizedTarget = resolve(repoPath);
	const normalizedRoots = allowedRoots.filter((entry) => typeof entry === "string" && isAbsolute(entry)).map((entry) => resolve(entry));
	if (!normalizedRoots.some((rootEntry) => isPathContained(rootEntry, normalizedTarget))) {
		throw new ApiProblem(403, "forbidden", "forbidden");
	}

	const realRoots = [];
	for (const rootEntry of normalizedRoots) {
		try {
			realRoots.push(realpathSyncImpl(rootEntry));
		} catch {
			// Skip non-existent configured roots rather than failing other valid roots.
		}
	}
	if (realRoots.length === 0) {
		throw new ApiProblem(403, "forbidden", "forbidden");
	}

	let realTarget;
	try {
		realTarget = realpathSyncImpl(normalizedTarget);
	} catch {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: target path does not exist");
	}
	if (!realRoots.some((realRoot) => isPathContained(realRoot, realTarget))) {
		throw new ApiProblem(403, "forbidden", "forbidden");
	}
	let stats;
	try {
		stats = statSyncImpl(realTarget);
	} catch {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: target path is unreadable");
	}
	if (!stats?.isDirectory?.()) {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: target path must be a directory");
	}

	let topLevelRaw;
	try {
		topLevelRaw = await gitExec(["-C", realTarget, "rev-parse", "--show-toplevel"]);
	} catch {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: target is not a non-bare git repository");
	}
	const topLevel = String(topLevelRaw ?? "").trim();
	if (!topLevel || !isAbsolute(topLevel)) {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: unable to determine git repository root");
	}
	let realRepoRoot;
	try {
		realRepoRoot = realpathSyncImpl(topLevel);
	} catch {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: git repository root is inaccessible");
	}
	if (!realRoots.some((realRoot) => isPathContained(realRoot, realRepoRoot))) {
		throw new ApiProblem(403, "forbidden", "forbidden");
	}

	try {
		await gitExec(["-C", realRepoRoot, "rev-parse", "--verify", "HEAD"]);
	} catch {
		throw new ApiProblem(400, "invalid_repo_path", "invalid_repo_path: git repository has no commits");
	}

	return {
		repoRoot: realRepoRoot,
		workspaceKey: workspaceKeyForRepoRoot(realRepoRoot),
		displayName: sanitizeTerminalText(basename(realRepoRoot)) || "repo",
	};
}

/** Relative to the worker's board root. */
export function worktreePathFor(workspaceId, sessionId) {
	if (![workspaceId, sessionId].every((id) => typeof id === "string" && SAFE_ID.test(id))) {
		throw new ApiProblem(400, "invalid_reservation", "invalid_reservation: unsafe workspace or session ID");
	}
	return join("remote-worktrees", workspaceId, sessionId);
}

export function planWorktree({ root, registry, workspaceId, sessionId, maxWritersLimit = PILOT_MAX_WRITERS, mode }) {
	const { baseCheckout, defaultBranch, maxWriters } = resolveWorkspace(registry, workspaceId, { maxWritersLimit, mode });
	const worktreePath = resolve(root, worktreePathFor(workspaceId, sessionId));
	return {
		baseCheckout,
		worktreePath,
		maxWriters,
		args: ["-C", baseCheckout, "worktree", "add", "--detach", worktreePath, `refs/heads/${defaultBranch}`],
	};
}

/** Plan a detached Git worktree from a validated dynamic repository root. */
export function planDynamicWorktree({ root, repoRoot, workspaceKey, sessionId, maxWriters = HOST_UNIFIED_DEFAULT_MAX_WRITERS, maxWritersLimit = HOST_UNIFIED_MAX_WRITERS_CAP }) {
	if (typeof repoRoot !== "string" || !isAbsolute(repoRoot) || repoRoot.includes("\0")
		|| !Number.isInteger(maxWriters) || maxWriters < 1 || maxWriters > maxWritersLimit) {
		throw new ApiProblem(400, "invalid_reservation", "invalid_reservation: invalid dynamic worktree plan");
	}
	const baseCheckout = resolve(repoRoot);
	const worktreePath = resolve(root, worktreePathFor(workspaceKey, sessionId));
	return {
		baseCheckout,
		worktreePath,
		maxWriters,
		args: ["-C", baseCheckout, "worktree", "add", "--detach", worktreePath, "HEAD"],
	};
}

/** Provision the path reserved by create admission. Git owns checkout setup. */
export async function provisionWorktree(plan) {
	const { worktreePath, baseCheckout, args } = plan;
	try {
		const existing = lstatSync(worktreePath, { throwIfNoEntry: false });
		if (existing) {
			// An existing directory may be a preserved checkout. Verify Git still
			// registers this exact path, and reject paths that resolve via a symlink.
			if (!existing.isDirectory()) throw new Error("checkout path is not a directory");
			const { stdout } = await exec("git", ["-C", baseCheckout, "worktree", "list", "--porcelain", "-z"]);
			const [, ...linked] = stdout.split("\0\0");
			if (!linked.some((entry) => entry.split("\0").includes(`worktree ${worktreePath}`))) {
				throw new Error("checkout path is not a registered worktree");
			}
			return;
		}
		mkdirSync(dirname(worktreePath), { recursive: true });
		await exec("git", args);
	} catch (cause) {
		throw new ApiProblem(500, "worktree_failed", `worktree_failed: ${cause.message}`);
	}
}
