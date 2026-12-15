import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { createService } from "../src/runtime/service.mjs";
import { createAuthorizer } from "../src/remote/authz.mjs";
import { createAdmissionService } from "../src/remote/admission-service.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { createExecutorClient, RecoveryOutcomeUnknown } from "../src/remote/executor-handoff.mjs";
import { createRemoteApi } from "../src/remote/http-api.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { isMain, readWorkerConfig, reportWorkerError, requireStoreGeneration } from "../src/remote/worker-config.mjs";
import { HOST_UNIFIED_DEFAULT_MAX_WRITERS, PILOT_MAX_WRITERS } from "../src/remote/workspace-registry.mjs";

/** The injectable composition also supports a local adapter for legacy test fixtures. */
export function runRemoteApi({
	root, workerId, registry, tls, generation, clock = Date.now,
	store: injectedStore, executorStore,
	receipts: injectedReceipts, service: injectedService,
	executor: injectedExecutor, authorizer: injectedAuthorizer, afterApiCommit, recoveryIntervalMs,
	onUnresolvedRecovery,
	mode = "isolated-worker", allowedRoots = [], maxWritersLimit,
} = {}) {
	if (typeof root !== "string" || !root || !workerId || !registry || !tls
		|| (!executorStore && !(injectedExecutor && injectedStore && generation))) {
		throw new TypeError("root, workerId, registry, tls, and the existing executorStore or a remote executor with an API store and generation are required");
	}
	root = resolve(root);
	const resolvedMaxWritersLimit = maxWritersLimit ?? (mode === "host-unified" ? HOST_UNIFIED_DEFAULT_MAX_WRITERS : PILOT_MAX_WRITERS);
	if (!injectedStore || (executorStore && !injectedReceipts)) mkdirSync(root, { recursive: true });
	const store = injectedStore ?? openRequestStore(join(root, "remote-api.sqlite"), { mode, maxWritersLimit: resolvedMaxWritersLimit });
	let receipts = injectedReceipts;
	try {
		if (executorStore && !receipts) receipts = openReceiptStore(join(root, "remote-executor.sqlite"));
		const activeGeneration = generation ?? (store.getGeneration() || executorStore?.getGeneration() || randomUUID());
		requireStoreGeneration(store, activeGeneration);
		if (executorStore) requireStoreGeneration(executorStore, activeGeneration);
		const authorizer = injectedAuthorizer ?? createAuthorizer({ store });
		const executor = injectedExecutor ?? createExecutorAdapter({
			root, service: injectedService ?? createService({ root }), receipts, registry, workerId, now: clock,
			executorStore, generation: activeGeneration, mode, allowedRoots, maxWritersLimit: resolvedMaxWritersLimit,
		});
		const admission = createAdmissionService({ store, executor, now: clock, afterApiCommit, mode });
		const coordinator = recoveryIntervalMs === undefined ? null : coordinateAdmission(admission, recoveryIntervalMs, onUnresolvedRecovery);
		const recover = coordinator?.recover ?? admission.recover;
		const composedStore = {
			...store,
			getSessionSnapshot: executor.getSessionSnapshot.bind(executor),
			readEventsAfter: executor.readEventsAfter.bind(executor),
		};
		const api = createRemoteApi({ store: composedStore, executor, admission: coordinator?.admission ?? admission,
			recover, registry, authorizer, tls, clock, workerId, root, mode, maxWritersLimit: resolvedMaxWritersLimit });
		coordinator?.start(api.recoveryReady);
		return {
			...api, executor, executorAdapter: executor, admission: coordinator?.admission ?? admission,
			recover, authorizer, store, executorStore, receipts,
			async close() {
				// Drain queued admissions before closing sockets so clients receive 503 outcome_unknown.
				await coordinator?.close();
				await api.close();
				if (!injectedStore) store.close();
				if (!injectedReceipts) receipts?.close();
			},
		};
	} catch (error) {
		if (!injectedStore) store.close();
		if (!injectedReceipts) receipts?.close();
		throw error;
	}
}

function coordinateAdmission(admission, intervalMs, onUnresolvedRecovery) {
	let tail = Promise.resolve();
	let queued = 0;
	let timer;
	let closed = false;
	let unresolvedRecovery;
	function schedule(work) {
		if (closed) return Promise.reject(new Error("API is closing"));
		queued++;
		const result = tail.then(() => {
			if (unresolvedRecovery) throw unresolvedRecovery;
			return work();
		});
		tail = result.catch((error) => {
			if (error instanceof RecoveryOutcomeUnknown) {
				// No further admission until a replacement API reconciles on startup.
				const first = !unresolvedRecovery;
				unresolvedRecovery = error;
				clearInterval(timer);
				if (first && onUnresolvedRecovery) {
					// Defer past tail settlement so a callback calling close() cannot deadlock on tail.
					setImmediate(() => onUnresolvedRecovery(error));
				}
			}
		}).finally(() => queued--);
		return result;
	}
	const recover = (options) => schedule(() => admission.recover(options));
	const coordinated = { ...admission, recover };
	for (const method of ["create", "followUp", "stop", "archive"]) {
		coordinated[method] = (input) => schedule(() => admission[method](input));
	}
	return {
		admission: coordinated,
		recover,
		start(ready) {
			void ready.then(() => {
				if (closed) return;
				timer = setInterval(() => {
					if (queued === 0) void recover().catch(() => {});
				}, intervalMs).unref();
			}, () => {});
		},
		async close() {
			closed = true;
			clearInterval(timer);
			await tail;
		},
	};
}

async function main() {
	const {
		mode, allowedRoots, maxWritersLimit, boardRoot, registry, tls: tlsPaths,
		api, executorSocketPath, apiDatabasePath, generation, workerId, grants, recoveryIntervalMs,
	} = readWorkerConfig();
	const executor = createExecutorClient({ path: executorSocketPath, generation, workerId });
	await executor.checkGeneration();
	const tls = { ca: readFileSync(tlsPaths.caPath), cert: readFileSync(tlsPaths.certPath), key: readFileSync(tlsPaths.keyPath) };
	const store = openRequestStore(apiDatabasePath, { mode, maxWritersLimit });
	let worker;
	let shuttingDown = null;
	const close = () => (shuttingDown ??= (async () => {
		await worker?.close();
		executor.close();
		store.close();
	})());
	const onUnresolvedRecovery = (error) => {
		reportWorkerError("remote-api", error);
		// Exit non-zero after draining in-flight responses so systemd Restart=on-failure spawns a replacement.
		const forceExit = setTimeout(() => process.exit(1), 5_000).unref();
		void close().catch((closeError) => reportWorkerError("remote-api", closeError)).finally(() => {
			clearTimeout(forceExit);
			process.exitCode = 1;
		});
	};
	try {
		requireStoreGeneration(store, generation);
		const authorizer = createAuthorizer({ store });
		const configured = new Set(grants.map((grant) => authorizer.grant(grant).certificateFingerprint));
		for (const { certificateFingerprint } of store.listGrants()) {
			if (!configured.has(certificateFingerprint)) authorizer.revoke(certificateFingerprint);
		}
		worker = runRemoteApi({
			root: boardRoot, workerId, registry, tls, generation, store, executor, authorizer, recoveryIntervalMs, onUnresolvedRecovery,
			mode, allowedRoots, maxWritersLimit,
		});
		await worker.recoveryReady;
		await new Promise((resolve, reject) => {
			worker.server.once("error", reject);
			worker.server.listen(api.port, api.host, resolve);
		});
	} catch (error) {
		await close();
		throw error;
	}
	console.info(`remote-api: listening on port ${worker.server.address().port}`);
	for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => close().catch((error) => reportWorkerError("remote-api", error)));
}

if (isMain(import.meta.url)) await main().catch((error) => reportWorkerError("remote-api", error));
