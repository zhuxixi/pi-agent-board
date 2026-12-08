import { ApiProblem, requestFingerprint } from "./protocol.mjs";

/** API-owned archive admission, receipt reconciliation, and reservation release. */
export function createAdmissionService({ store, executor, now = Date.now }) {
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
		if (!reservation) throw new ApiProblem(404, "unknown_session", "unknown_session");
		const prepared = await executor.prepareArchive({ ...input, reservation });
		if (!prepared) throw new ApiProblem(409, "session_busy", "session_busy");
		const admitted = store.admitArchive(candidate, prepared);
		await executor.hooks?.afterApiCommit?.(admitted);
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
			const prepared = await executor.prepareArchive({ sessionId: receipt.sessionId, discardQueued: receipt.payload.discardQueued === true });
			const begun = await executor.beginArchive({ requestId: receipt.requestId, sessionId: receipt.sessionId, receipt, reservation, cancelled: cancelled ?? [], hostInstanceId: hostInstanceId ?? prepared?.hostInstanceId });
			if (begun?.retry) throw new ApiProblem(409, "recovery_required", "recovery_required");
			return completeIfVerified(receipt, begun);
		}
		const reconciled = await executor.reconcileArchive({ requestId: receipt.requestId, sessionId: receipt.sessionId, receipt, reservation });
		if (reconciled?.retry) throw new ApiProblem(409, "recovery_required", "recovery_required");
		return completeIfVerified(receipt, reconciled);
	}

	async function completeIfVerified(receipt, evidence) {
		evidence ??= await executor.archiveEvidence({ requestId: receipt.requestId, sessionId: receipt.sessionId });
		if (!evidence?.fence || !evidence.exit) return store.getOperation(receipt) ?? receipt;
		const completed = store.completeArchive(receipt, { fence: evidence.fence, exit: evidence.exit, now: now() });
		executor.publishArchiveTerminal?.(completed);
		return completed;
	}

	async function recoverArchives() {
		const operations = store.listUnsettledOperations().filter((operation) => operation.kind === "archive");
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
			executor.publishArchiveTerminal?.(receipt);
		}
		return blockedSessions;
	}

	return { archive, recoverArchives };
}
