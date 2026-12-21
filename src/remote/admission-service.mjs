import { ApiProblem, requestFingerprint } from "./protocol.mjs";

/** API-owned operation admission, receipt reconciliation, and reservation release. */
export function createAdmissionService({ store, executor, now = Date.now, afterApiCommit, mode = "isolated-worker" }) {
	const isHostUnified = mode === "host-unified";
	async function archive(input) {
		const candidate = {
			generation: input.generation, principalId: input.principalId, requestId: input.requestId,
			kind: "archive", target: input.sessionId, sessionId: input.sessionId,
			payload: input.discardQueued === true ? { discardQueued: true } : {}, now: now(),
		};
		if (input.generation !== store.getGeneration()) throw new ApiProblem(409, "stale_worker_generation", "stale_worker_generation");
		const existing = store.getOperation(candidate);
		if (existing) {
			if (existing.kind !== "archive" || requestFingerprint(existing) !== requestFingerprint(candidate)) throw new ApiProblem(409, "request_conflict", "request_conflict");
			if (existing.state === "archived") return existing;
			return reconcile(existing);
		}
		const reservation = store.getCheckoutReservation(input.sessionId);
		const archive = store.getSessionArchive(input.sessionId);
		if (!reservation && archive) {
			if (archive.receipt.requestId !== input.requestId || archive.receipt.principalId !== input.principalId) {
				throw new ApiProblem(409, `session_${archive.receipt.state}`, `session_${archive.receipt.state}`);
			}
			return reconcile(archive.receipt);
		}
		if (!isHostUnified && !reservation) throw new ApiProblem(404, "unknown_session", "unknown_session");
		let prepared;
		try {
			prepared = await executor.prepareArchive({ ...input, reservation, operations: pendingOperations(input.sessionId) });
		} finally {
			reconcileObservations(await executor.observations(input.sessionId));
		}
		if (!prepared) throw new ApiProblem(409, "session_busy", "session_busy");
		const admitted = store.admitArchive(candidate, prepared);
		await afterApiCommit?.(admitted);
		const begun = await executor.beginArchive({
			requestId: input.requestId, sessionId: input.sessionId, receipt: admitted,
			reservation, cancelled: prepared.cancelled, hostInstanceId: prepared.hostInstanceId,
		});
		if (begun?.retry) throw new ApiProblem(409, "handoff_conflict", "handoff_conflict");
		return completeIfVerified(admitted, begun);
	}

	async function reconcile(receipt) {
		if (receipt.state === "archived") return receipt;
		const archive = store.getSessionArchive(receipt.sessionId);
		if (!archive) throw new ApiProblem(409, "recovery_required", "recovery_required");
		const { reservation, hostInstanceId, cancelled } = archive;
		const evidence = await executor.archiveEvidence({ requestId: receipt.requestId, sessionId: receipt.sessionId });
		if (!evidence?.fence) {
			const prepared = isHostUnified
				? null
				: await executor.prepareArchive({ sessionId: receipt.sessionId, reservation, discardQueued: receipt.payload.discardQueued === true });
			const begun = await executor.beginArchive({
				requestId: receipt.requestId,
				sessionId: receipt.sessionId,
				receipt,
				reservation,
				cancelled: cancelled ?? [],
				hostInstanceId: isHostUnified ? (hostInstanceId ?? null) : (hostInstanceId ?? prepared?.hostInstanceId),
			});
			if (begun?.retry) throw new ApiProblem(409, "recovery_required", "recovery_required");
			return completeIfVerified(receipt, begun);
		}
		const reconciled = await executor.reconcileArchive({ requestId: receipt.requestId, sessionId: receipt.sessionId, receipt, reservation, hostInstanceId });
		if (reconciled?.retry) throw new ApiProblem(409, "recovery_required", "recovery_required");
		return completeIfVerified(receipt, reconciled);
	}

	async function completeIfVerified(receipt, evidence) {
		evidence ??= await executor.archiveEvidence({ requestId: receipt.requestId, sessionId: receipt.sessionId });
		if (!evidence?.fence || !evidence.exit) return store.getOperation(receipt) ?? receipt;
		const completed = store.completeArchive(receipt, { fence: evidence.fence, exit: evidence.exit, now: now() });
		await executor.publishArchiveTerminal?.(completed);
		return completed;
	}

	async function create(input) {
		const candidate = {
			generation: input.generation, principalId: input.principalId, requestId: input.requestId,
			kind: "create", target: input.workspaceId,
			payload: {
				prompt: input.prompt,
				...(input.repoRoot ? { repoRoot: input.repoRoot } : {}),
				...(input.cwd ? { cwd: input.cwd } : {}),
				...(input.worktree === true ? { worktree: true } : {}),
				...(input.model ? { model: input.model } : {}),
				...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
			},
			sessionId: input.sessionId, runId: input.runId, now: now(),
			reservation: input.reservation,
		};
		return admit(candidate);
	}

	async function followUp(input) {
		const candidate = operationCandidate(input, "follow_up", { prompt: input.prompt, ...(input.resumeInterrupted === true && { resumeInterrupted: true }) });
		return admit(candidate);
	}

	async function stop(input) {
		const candidate = operationCandidate(input, "stop", { runId: input.runId });
		return admit(candidate);
	}

	async function admit(candidate) {
		if (candidate.generation !== store.getGeneration()) throw new ApiProblem(409, "stale_worker_generation", "stale_worker_generation");
		const existing = store.getOperation(candidate);
		if (existing && requestFingerprint(existing) !== requestFingerprint(candidate)) throw new ApiProblem(409, "request_conflict", "request_conflict");
		const archive = store.getSessionArchive(existing?.sessionId ?? candidate.sessionId);
		if (archive) {
			if (existing) return existing;
			throw new ApiProblem(409, `session_${archive.receipt.state}`, `session_${archive.receipt.state}`);
		}
		if (!isHostUnified && candidate.kind !== "create" && !store.getCheckoutReservation(candidate.sessionId)) {
			throw new ApiProblem(404, "unknown_session", "unknown_session");
		}
		let operation = existing;
		if (!operation) {
			let prepared;
			if (candidate.kind !== "create") {
				try {
					prepared = await executor.prepareOperation(candidate);
				} finally {
					reconcileObservations(await executor.observations(candidate.sessionId));
				}
			}
			const admitInput = { ...candidate, ...(prepared && {
				runId: prepared.runId, preparedTarget: prepared.target,
			}) };
			let admitted;
			try {
				admitted = store.admitOperation(admitInput);
			} catch (error) {
				if (isHostUnified && candidate.kind === "create" && error?.code === "workspace_busy"
					&& await reconcileStaleReservations() > 0) {
					admitted = store.admitOperation(admitInput);
				} else {
					throw error;
				}
			}
			operation = admitted.receipt;
			if (admitted.created) await afterApiCommit?.(operation);
		}
		// An archive can commit while the operation handoff is paused.
		const current = store.getOperation(operation) ?? operation;
		if (store.getSessionArchive(operation.sessionId)) return current;
		let observations;
		try {
			observations = await executor.enqueueOperation(handoff(current), pendingOperations(operation.sessionId));
		} catch (error) {
			reconcileObservations(await executor.observations(operation.sessionId));
			throw error;
		}
		reconcileObservations(observations);
		const evidence = observations.find((entry) => entry.generation === operation.generation
			&& entry.principalId === operation.principalId && entry.requestId === operation.requestId);
		const receipt = store.getOperation(operation) ?? operation;
		if (evidence?.retry || (receipt.kind === "stop" && receipt.state === "settled" && evidence?.code !== "abort_requested")) {
			throw new ApiProblem(409, evidence?.code ?? "handoff_conflict", evidence?.code ?? "handoff_conflict");
		}
		return evidence?.code ? { ...receipt, code: evidence.code } : receipt;
	}

	function handoff(operation) {
		return operation.kind === "create"
			? { ...operation, reservation: store.getCheckoutReservation(operation.sessionId) }
			: operation;
	}

	function pendingOperations(sessionId) {
		return store.listUnsettledOperations().filter((operation) => operation.generation === store.getGeneration()
			&& operation.kind !== "archive" && (sessionId === undefined || sessionId === operation.sessionId)).map(handoff);
	}

	function operationCandidate(input, kind, payload) {
		return { generation: input.generation, principalId: input.principalId, requestId: input.requestId,
			kind, target: input.sessionId, payload, sessionId: input.sessionId,
			runId: kind === "stop" ? payload.runId : input.runId, now: now() };
	}

	function reconcileObservations(observations) {
		for (const observation of observations) {
			if (observation.generation !== store.getGeneration()) continue;
			const receipt = store.getOperation(observation);
			if (!receipt || receipt.kind !== observation.kind || receipt.sessionId !== observation.sessionId || receipt.runId !== observation.runId) continue;
			if (receipt.state !== observation.state && !["archived", "cancelled", "settled", "interrupted"].includes(receipt.state)) {
				store.setOperationState(receipt, { state: observation.state }, observation.observedAt ?? now());
			}
		}
	}

	async function recoverOperations(options) {
		try {
			reconcileObservations(await executor.recoverOperations({ ...options, operations: pendingOperations() }));
		} catch (error) {
			reconcileObservations(error.operationObservations ?? []);
			throw error;
		}
	}

	async function reconcileStaleReservations() {
		if (!isHostUnified || typeof store.listCheckoutReservations !== "function") return 0;
		const reservations = store.listCheckoutReservations();
		if (reservations.length === 0) return 0;
		const sessions = await executor.listSessions({ includeArchived: true, hostAccess: true });
		const byId = new Map(sessions.map((session) => [session.sessionId, session]));
		const unsettled = store.listUnsettledOperations().filter((op) => op.generation === store.getGeneration());
		const inFlight = new Set(unsettled.filter((op) => op.kind === "create" || op.kind === "archive").map((op) => op.sessionId));
		let released = 0;
		for (const reservation of reservations) {
			if (inFlight.has(reservation.sessionId)) continue;
			const hostSession = byId.get(reservation.sessionId);
			if (!hostSession || hostSession.state === "archived") {
				if (store.releaseCheckoutReservation(reservation.sessionId)) released += 1;
			}
		}
		return released;
	}

	async function recover(options = {}) {
		const blockedSessions = await recoverArchives();
		await recoverOperations({ ...options, skipSessions: blockedSessions });
		if (isHostUnified) await reconcileStaleReservations();
	}

	function listSessions(options = {}) {
		const sessions = executor.listSessions(options);
		if (isHostUnified) return sessions;
		const filter = (rows) => rows.filter(({ sessionId }) => store.getCheckoutReservation(sessionId) || store.getSessionArchive(sessionId));
		return typeof sessions?.then === "function" ? sessions.then(filter) : filter(sessions);
	}
	function readTranscript(sessionId, options) { return executor.readTranscript(sessionId, options); }

	async function recoverArchives() {
		const operations = store.listUnsettledOperations().filter((operation) => operation.kind === "archive" && operation.generation === store.getGeneration());
		const blockedSessions = operations.map(({ sessionId }) => sessionId);
		for (const receipt of operations) {
			try {
				await reconcile(receipt);
			} catch (error) {
				if (error?.code !== "recovery_required" && error?.code !== "session_busy") throw error;
			}
		}
		for (const receipt of store.listTerminalArchiveSessionIds(store.getGeneration())
			.map((sessionId) => store.getSessionArchive(sessionId)?.receipt).filter(Boolean)) {
			await executor.publishArchiveTerminal?.(receipt);
		}
		return blockedSessions;
	}

	return { archive, create, followUp, stop, listSessions, readTranscript, recover };
}
