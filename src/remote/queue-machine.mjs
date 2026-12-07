import { ApiProblem } from "./protocol.mjs";

export function decideAdmission(view, action) {
	let code;
	if (view.recoveryRequired || (view.interrupted && action.resumeInterrupted !== true)) code = "recovery_required";
	else if (view.sessionBusy && action.kind !== "follow_up") code = "session_busy";
	else if (view.needsAnswer && action.kind !== "stop") code = "needs_answer";
	else if (view.workspaceBusy) code = "workspace_busy";
	if (code) return { problem: new ApiProblem(409, code, code) };
	return action.runId ? { ok: true, runId: action.runId } : { ok: true };
}

export function emptyQueue(sessionId) {
	return { sessionId, hostInstanceId: null, interrupted: false, entries: [], dialogIds: [], observations: [] };
}

export function sameOperation(left, right) {
	return left.requestId === right.requestId && left.principalId === right.principalId && left.generation === right.generation;
}

export function activeRun(queue) {
	return queue.entries.find(({ kind, state }) => kind !== "stop" && (state === "claimed" || state === "submitted"));
}

export function requiresRecovery(queue) {
	return queue.entries.some(({ state, resolved }) => state === "outcome_unknown" && !resolved);
}

export function reduceQueue(queue, event) {
	switch (event.type) {
		case "enqueue":
			if (queue.entries.some((entry) => sameOperation(entry, event.operation))) return queue;
			return { ...queue, entries: [...queue.entries, event.operation] };
		case "plan_replacement":
			return { ...queue, replacementHostId: event.hostInstanceId };
		case "bind_host":
			return { ...queue, hostInstanceId: event.hostInstanceId, replacementHostId: null, interrupted: false };
		case "claim":
			return updateEntry(queue, event.operation, (entry) => entry.state === "queued"
				? { ...entry, state: "claimed", hostInstanceId: event.hostInstanceId } : entry);
		case "result":
			return updateEntry(queue, event.operation, (entry) => entry.state === "claimed"
				? { ...entry, state: event.state, code: event.code } : entry);
		case "observation":
			return observe(queue, event.observation);
		case "host_lost":
			return {
				...queue, interrupted: true, replacementHostId: null, dialogIds: [], entries: queue.entries.map((entry) => {
					if (entry.state === "claimed") return { ...entry, state: "outcome_unknown", code: "host_lost", resolved: event.resolve };
					if (entry.state === "outcome_unknown" && event.resolve) return { ...entry, resolved: true };
					if (entry.state === "queued" || entry.state === "submitted") return { ...entry, state: "interrupted", code: "host_lost" };
					return entry;
				}),
			};
		default:
			return queue;
	}
}

function updateEntry(queue, operation, update) {
	const index = queue.entries.findIndex((entry) => sameOperation(entry, operation));
	if (index === -1) return queue;
	const entry = update(queue.entries[index]);
	return entry === queue.entries[index] ? queue : { ...queue, entries: queue.entries.with(index, entry) };
}

function observe(queue, observation) {
	const { observationId, kind, runId, hostInstanceId, payload } = observation;
	const run = queue.entries.find((entry) => entry.kind !== "stop" && entry.runId === runId && entry.hostInstanceId === hostInstanceId);
	if (!run || queue.observations.some((entry) => entry.observationId === observationId)) return queue;
	let next = { ...queue, observations: [...queue.observations, observation] };
	if (kind === "abort_requested") {
		const stop = queue.entries.find((entry) => entry.kind === "stop" && entry.state === "claimed"
			&& entry.runId === runId && entry.hostInstanceId === hostInstanceId && entry.requestId === payload?.operationId);
		if (stop) return updateEntry(next, stop, (entry) => ({ ...entry, state: "settled", code: "abort_requested" }));
	}
	if (run.state !== "claimed" && run.state !== "submitted") return next;
	switch (kind) {
		case "submitted":
			if (payload?.operationId === run.requestId && run.state === "claimed") {
				return updateEntry(next, run, (entry) => ({ ...entry, state: "submitted" }));
			}
			break;
		case "agent_settled":
			return updateEntry({ ...next, dialogIds: [] }, run, (entry) => ({
				...entry, state: "settled", code: payload?.aborted ? "stopped" : "settled",
			}));
		case "outcome_unknown":
			return updateEntry(next, run, (entry) => ({ ...entry, state: "outcome_unknown", code: payload?.reason ?? kind }));
		case "tool_execution_start":
			if (isQuestionTool(payload) && typeof payload.toolCallId === "string" && !queue.dialogIds.includes(payload.toolCallId)) {
				next = { ...next, dialogIds: [...queue.dialogIds, payload.toolCallId] };
			}
			break;
		case "tool_execution_end":
			next = { ...next, dialogIds: queue.dialogIds.filter((id) => id !== payload?.toolCallId) };
			break;
	}
	return next;
}

const QUESTION_TOOLS = new Set(["ask_user_question", "ask_questions", "question", "questionnaire"]);

function isQuestionTool(payload) {
	return QUESTION_TOOLS.has(payload?.toolName) || typeof payload?.args?.questions?.[0]?.question === "string";
}
