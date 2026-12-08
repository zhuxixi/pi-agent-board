import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { createService } from "../src/runtime/service.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createAdmissionService } from "../src/remote/admission-service.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { createRemoteApi } from "../src/remote/http-api.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";

/**
 * Thin worker composition root. Configuration, certificates, and registry
 * entries are supplied by the worker launcher; request handlers remain fully
 * injectable for the transport integration tests.
 */
export function runRemoteApi({
	root, workerId, registry, tls, generation, clock = Date.now,
	store: injectedStore, executorStore,
	receipts: injectedReceipts, service: injectedService,
	executor: injectedExecutor, authorizer: injectedAuthorizer,
} = {}) {
	if (typeof root !== "string" || !root || typeof workerId !== "string" || !workerId || !registry || !tls || !executorStore) {
		throw new TypeError("root, workerId, registry, tls, and the existing executorStore are required");
	}
	root = resolve(root);
	mkdirSync(root, { recursive: true });
	const store = injectedStore ?? openRequestStore(join(root, "remote-api.sqlite"));
	const receipts = injectedReceipts ?? openReceiptStore(join(root, "remote-executor.sqlite"));
	try {
		const activeGeneration = store.getGeneration() || executorStore.getGeneration() || generation || randomUUID();
		if (generation !== undefined && activeGeneration !== generation) throw new Error("Worker generation does not match persistent state");
		if (!store.getGeneration()) store.setGeneration(activeGeneration);
		if (!executorStore.getGeneration()) executorStore.setGeneration(activeGeneration);
		if (store.getGeneration() !== executorStore.getGeneration()) throw new Error("API and executor generations differ");
		const authorizer = injectedAuthorizer ?? createAuthorizer({ store });
		const service = injectedService ?? createService({ root });
		const executor = injectedExecutor ?? createExecutorAdapter({
			root, service, store, receipts, registry, workerId, now: clock, executorStore, generation: activeGeneration,
		});
		const admission = createAdmissionService({ store, executor, now: clock });
		const executorRecovery = executor.recoverOperations.bind(executor);
		const recover = async (options) => {
			const blockedSessions = await admission.recoverArchives();
			await executorRecovery({ ...options, skipSessions: blockedSessions });
		};
		const coordinatedExecutor = { ...executor, recoverOperations: recover };
		// R13: progress methods come only from the executor's queue log. All
		// receipt, reservation, and grant methods remain those of the API ledger.
		const composedStore = {
			...store,
			getSessionSnapshot: executorStore.getSessionSnapshot,
			readEventsAfter: executorStore.readEventsAfter,
		};
		const api = createRemoteApi({ store: composedStore, executor: coordinatedExecutor, admission, recover, registry, authorizer, tls, clock, workerId, root });
		return {
			...api,
			executor: coordinatedExecutor,
			executorAdapter: executor,
			admission,
			recover,
			authorizer,
			store,
			executorStore,
			receipts,
			async close() {
				await api.close();
				if (!injectedStore) store.close();
				if (!injectedReceipts) receipts.close();
			},
		};
	} catch (error) {
		if (!injectedStore) store.close();
		if (!injectedReceipts) receipts.close();
		throw error;
	}
}
