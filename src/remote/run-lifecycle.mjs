/**
 * Pure hosted-run identity reducer. Every observation is fenced by both the
 * worker run ID and the Pi host instance; no filesystem, clock, or socket
 * operations belong in this module.
 *
 * @typedef {{runId: string|null, hostInstanceId: string|null,
 *   phase: "idle"|"submitted"|"active"|"outcome_unknown"|"settled",
 *   aborted: boolean|null}} RunLifecycleState
 * @typedef {{kind: string, runId?: string, hostInstanceId?: string,
 *   payload?: {aborted?: boolean, [key: string]: unknown},
 *   aborted?: boolean}} RunObservation
 */

// Tombstones travel inside each immutable state value without changing its
// public enumerable shape. This keeps the reducer pure while preventing a late
// observation from reopening any identity settled before the current run.
const SETTLED_IDENTITIES = Symbol("settledRunHostIdentities");

/** @returns {RunLifecycleState} */
export function idleRunLifecycle() {
	return { runId: null, hostInstanceId: null, phase: "idle", aborted: null };
}

/**
 * @param {RunLifecycleState|null} state
 * @param {RunObservation} observation
 * @returns {RunLifecycleState}
 */
export function reduceRunObservation(state, observation) {
	const current = state ?? idleRunLifecycle();
	const tombstones = current[SETTLED_IDENTITIES] ?? new Set();
	if (!observation || typeof observation.kind !== "string") return current;
	if (typeof observation.runId !== "string" || observation.runId.length === 0
		|| typeof observation.hostInstanceId !== "string" || observation.hostInstanceId.length === 0) {
		return current;
	}
	const { kind } = observation;

	if (kind === "submitted") {
		if (tombstones.has(identityKey(observation.runId, observation.hostInstanceId))) return current;
		if (current.runId !== null && current.phase !== "idle") {
			const sameIdentity = current.runId === observation.runId && current.hostInstanceId === observation.hostInstanceId;
			if (current.phase !== "settled" || sameIdentity) return current;
		}
		return withTombstones({
			runId: observation.runId,
			hostInstanceId: observation.hostInstanceId,
			phase: "submitted",
			aborted: null,
		}, tombstones);
	}

	// Settlement and quarantine are final for this exact run and host. Only a
	// submitted observation for a different, never-settled identity can advance.
	if (current.phase === "settled" || current.phase === "outcome_unknown") return current;
	if (current.runId === null || observation.runId !== current.runId
		|| observation.hostInstanceId !== current.hostInstanceId) return current;

	if (kind === "agent_start" || kind === "agent_end") {
		return withTombstones({ ...current, phase: "active" }, tombstones);
	}
	if (kind === "agent_settled") {
		const nextTombstones = new Set(tombstones);
		nextTombstones.add(identityKey(current.runId, current.hostInstanceId));
		return withTombstones({
			...current,
			phase: "settled",
			aborted: observation.payload?.aborted ?? observation.aborted ?? false,
		}, nextTombstones);
	}
	if (kind === "outcome_unknown" && (current.phase === "submitted" || current.phase === "active")
		|| kind === "start_deadline" && current.phase === "submitted") {
		return withTombstones({ ...current, phase: "outcome_unknown" }, tombstones);
	}
	// Preview, tool, message, and compaction observations are progress only:
	// they must not make a submitted run observable or settle an active one.
	return current;
}

function identityKey(runId, hostInstanceId) {
	return JSON.stringify([runId, hostInstanceId]);
}

function withTombstones(state, tombstones) {
	Object.defineProperty(state, SETTLED_IDENTITIES, { value: tombstones, enumerable: false });
	return state;
}
