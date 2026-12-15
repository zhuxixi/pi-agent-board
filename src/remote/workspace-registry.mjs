import { execFile } from "node:child_process";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

import { ApiProblem } from "./protocol.mjs";

const exec = promisify(execFile);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const PILOT_MAX_WRITERS = 3;
export const HOST_UNIFIED_DEFAULT_MAX_WRITERS = 16;
export const HOST_UNIFIED_MAX_WRITERS_CAP = 64;

/** Build the immutable workspace map used by the executor. */
export function createWorkspaceRegistry(workspaces, { maxWritersLimit = PILOT_MAX_WRITERS } = {}) {
	if (!Array.isArray(workspaces)) throw new TypeError("workspaces must be an array");
	if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > HOST_UNIFIED_MAX_WRITERS_CAP) {
		throw new TypeError("maxWritersLimit must be a bounded positive integer");
	}
	const registry = Object.create(null);
	for (const workspace of workspaces) {
		if (!workspace || typeof workspace.id !== "string" || Object.hasOwn(registry, workspace.id)) throw new TypeError("workspace IDs must be unique strings");
		resolveWorkspace({ [workspace.id]: workspace }, workspace.id, { maxWritersLimit });
		registry[workspace.id] = { ...workspace };
	}
	return Object.freeze(registry);
}

export function resolveWorkspace(registry, workspaceId, { maxWritersLimit = PILOT_MAX_WRITERS } = {}) {
	const workspace = registry && Object.hasOwn(registry, workspaceId) ? registry[workspaceId] : null;
	if (!workspace) throw new ApiProblem(404, "workspace_not_found", "workspace_not_found: workspace is not registered");
	if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > HOST_UNIFIED_MAX_WRITERS_CAP) {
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

/** Relative to the worker's board root. */
export function worktreePathFor(workspaceId, sessionId) {
	if (![workspaceId, sessionId].every((id) => typeof id === "string" && SAFE_ID.test(id))) {
		throw new ApiProblem(400, "invalid_reservation", "invalid_reservation: unsafe workspace or session ID");
	}
	return join("remote-worktrees", workspaceId, sessionId);
}

export function planWorktree({ root, registry, workspaceId, sessionId, maxWritersLimit = PILOT_MAX_WRITERS }) {
	const { baseCheckout, defaultBranch, maxWriters } = resolveWorkspace(registry, workspaceId, { maxWritersLimit });
	const worktreePath = resolve(root, worktreePathFor(workspaceId, sessionId));
	return {
		baseCheckout,
		worktreePath,
		maxWriters,
		args: ["-C", baseCheckout, "worktree", "add", "--detach", worktreePath, `refs/heads/${defaultBranch}`],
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
