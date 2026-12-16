import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createWorkspaceRegistry,
	HOST_UNIFIED_DEFAULT_MAX_WRITERS,
	HOST_UNIFIED_MAX_WRITERS_CAP,
	PILOT_MAX_WRITERS,
	worktreePathFor,
} from "./workspace-registry.mjs";

const envName = "AGENT_BOARD_REMOTE_WORKER_CONFIG";
export const DEFAULT_WORKER_MODE = "isolated-worker";
export const WORKER_MODES = Object.freeze(["isolated-worker", "host-unified"]);
const bounded = (value) => typeof value === "string" && value.length > 0 && value.length <= 128 && !value.includes("\0");
const absolute = (value) => typeof value === "string" && !value.includes("\0") && isAbsolute(value);

export function readWorkerConfig(env = process.env) {
	try {
		const config = JSON.parse(env[envName]);
		const {
			mode = DEFAULT_WORKER_MODE,
			generation, workerId = generation, boardRoot, apiDatabasePath, executorDatabasePath,
			workspaces, allowedRoots = [], maxWritersLimit: configuredMaxWriters,
			api, executorSocketPath, tls, grants, piCommand = "pi", recoveryIntervalMs = 700,
		} = config;
		if (!WORKER_MODES.includes(mode)) throw new Error();
		const isHostUnified = mode === "host-unified";
		const maxWritersLimit = configuredMaxWriters ?? (isHostUnified ? HOST_UNIFIED_DEFAULT_MAX_WRITERS : PILOT_MAX_WRITERS);
		const maxWritersCap = isHostUnified ? HOST_UNIFIED_MAX_WRITERS_CAP : PILOT_MAX_WRITERS;
		if (!Number.isInteger(maxWritersLimit) || maxWritersLimit < 1 || maxWritersLimit > maxWritersCap) throw new Error();
		if (!Array.isArray(allowedRoots) || allowedRoots.some((rootPath) => !absolute(rootPath))) throw new Error();
		if (!isHostUnified && allowedRoots.length > 0) throw new Error();
		const normalizedAllowedRoots = [...new Set(allowedRoots.map((rootPath) => resolve(rootPath)))];
		if (!bounded(generation) || !bounded(workerId) || !bounded(api?.host) || !Number.isInteger(api.port) || api.port < 0 || api.port > 65535
			|| ![boardRoot, apiDatabasePath, executorDatabasePath, executorSocketPath, tls?.caPath, tls?.certPath, tls?.keyPath].every(absolute)
			|| resolve(apiDatabasePath) === resolve(executorDatabasePath) || !bounded(piCommand)
			|| !Number.isInteger(recoveryIntervalMs) || recoveryIntervalMs < 1 || recoveryIntervalMs > 2 ** 31 - 1) throw new Error();
		const registry = createWorkspaceRegistry(workspaces, { maxWritersLimit, mode });
		for (const id of Object.keys(registry)) worktreePathFor(id, "validation");
		const fingerprints = new Set();
		if (!Array.isArray(grants)) throw new Error();
		const normalizedGrants = [];
		for (const grant of grants) {
			const fingerprint = grant.certificateFingerprint?.replaceAll(":", "").toLowerCase();
			const hostAccess = grant.hostAccess ?? false;
			if (typeof hostAccess !== "boolean") throw new Error();
			if (hostAccess && !isHostUnified) throw new Error();
			if (!/^[a-f0-9]{64}$/.test(fingerprint ?? "") || fingerprints.has(fingerprint) || !bounded(grant.principalId)
				|| !Array.isArray(grant.workspaceIds) || grant.workspaceIds.some((id) => !Object.hasOwn(registry, id))) throw new Error();
			fingerprints.add(fingerprint);
			normalizedGrants.push({
				certificateFingerprint: fingerprint,
				principalId: grant.principalId,
				workspaceIds: [...grant.workspaceIds],
				...(hostAccess ? { hostAccess: true } : {}),
			});
		}
		return {
			mode, generation, workerId, boardRoot, apiDatabasePath, executorDatabasePath, registry,
			allowedRoots: normalizedAllowedRoots, maxWritersLimit,
			api, executorSocketPath, tls, grants: normalizedGrants, piCommand, recoveryIntervalMs,
		};
	} catch {
		throw new Error(`invalid_worker_config: ${envName}`);
	}
}

export function requireStoreGeneration(store, generation) {
	const existing = store.getGeneration();
	if (existing && existing !== generation) throw new Error("worker_generation_mismatch");
	if (!existing) store.setGeneration(generation);
}

export function isMain(url) {
	if (!process.argv[1]) return false;
	try { return pathToFileURL(realpathSync(process.argv[1])).href === url; } catch { return false; }
}

export function reportWorkerError(role, error) {
	const known = ["invalid_worker_config", "worker_generation_mismatch", "executor_identity_mismatch", "executor_socket_permissions",
		"invalid_socket_activation", "executor_unavailable", "executor_timeout", "outcome_unknown"];
	const code = known.find((entry) => error?.message === entry || error?.message?.startsWith(`${entry}:`));
	console.error(`${role}: ${code ?? "worker_startup_failed"}`);
	process.exitCode = 1;
}
