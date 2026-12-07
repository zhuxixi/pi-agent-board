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
	if (!observation || typeof observation.kind !== "string") return current;
	if (typeof observation.runId !== "string" || observation.runId.length === 0
		|| typeof observation.hostInstanceId !== "string" || observation.hostInstanceId.length === 0) {
		return current;
	}
	const { kind } = observation;

	if (kind === "submitted") {
		if (current.runId !== null && current.phase !== "idle") {
			const sameIdentity = current.runId === observation.runId && current.hostInstanceId === observation.hostInstanceId;
			if (current.phase !== "settled" || sameIdentity) return current;
		}
		return {
			runId: observation.runId,
			hostInstanceId: observation.hostInstanceId,
			phase: "submitted",
			aborted: null,
		};
	}

	// Settlement is final for this exact run and host. Only a submitted
	// observation for a different identity above can begin another run.
	if (current.phase === "settled") return current;
	if (current.runId === null || observation.runId !== current.runId
		|| observation.hostInstanceId !== current.hostInstanceId) return current;

	if (kind === "agent_start" || kind === "agent_end") {
		return { ...current, phase: "active" };
	}
	if (kind === "agent_settled") {
		return {
			...current,
			phase: "settled",
			aborted: observation.payload?.aborted ?? observation.aborted ?? false,
		};
	}
	if ((kind === "outcome_unknown" || kind === "start_deadline")
		&& (current.phase === "submitted" || current.phase === "outcome_unknown")) {
		return { ...current, phase: "outcome_unknown" };
	}
	// Preview, tool, message, and compaction observations are progress only:
	// they must not make a submitted run observable or settle an active one.
	return current;
}
