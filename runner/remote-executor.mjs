import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createService } from "../src/runtime/service.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { checkExecutorSocket, createExecutorHandoff, systemdListenerFd } from "../src/remote/executor-handoff.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { isMain, readWorkerConfig, reportWorkerError, requireStoreGeneration } from "../src/remote/worker-config.mjs";

export const DEFAULT_PROGRESS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_PROGRESS_MAX_PER_SESSION = 1000;
export const DEFAULT_PROGRESS_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** Periodically expire retained progress, hosted observations, and publication keys. */
export function startProgressRetention(store, {
	intervalMs = DEFAULT_PROGRESS_RETENTION_INTERVAL_MS,
	maxAgeMs = DEFAULT_PROGRESS_MAX_AGE_MS,
	maxPerSession = DEFAULT_PROGRESS_MAX_PER_SESSION,
	now = Date.now,
} = {}) {
	const sweep = () => {
		try {
			store.expireProgress({ now: now(), maxAgeMs, maxPerSession });
		} catch {
			// Best-effort retention must never crash a live executor.
		}
	};
	sweep();
	const timer = setInterval(sweep, intervalMs);
	timer.unref?.();
	return {
		sweep,
		stop() {
			clearInterval(timer);
		},
	};
}

async function main() {
	const {
		mode, allowedRoots, maxWritersLimit, boardRoot: root, executorDatabasePath,
		executorSocketPath, registry, generation, workerId, piCommand,
	} = readWorkerConfig();
	const fd = systemdListenerFd(executorSocketPath);
	checkExecutorSocket(executorSocketPath);
	// The Board service spawns runners using process.env. They need neither the
	// worker config nor the activation environment consumed above.
	delete process.env.AGENT_BOARD_REMOTE_WORKER_CONFIG;
	mkdirSync(root, { recursive: true });
	mkdirSync(dirname(executorDatabasePath), { recursive: true });
	const executorStore = openRequestStore(executorDatabasePath, { mode, maxWritersLimit });
	let receipts;
	let handoff;
	let retention;
	try {
		requireStoreGeneration(executorStore, generation);
		receipts = openReceiptStore(executorDatabasePath);
		retention = startProgressRetention(executorStore);
		const service = createService({
			root, defaultCwd: root, piCommand, piArgsPrefix: [],
			ptyRunnerScript: fileURLToPath(new URL("./pty-runner.mjs", import.meta.url)),
			runnerScript: fileURLToPath(new URL("./job-runner.mjs", import.meta.url)),
			...(mode === "host-unified" ? {
				titleRunnerScript: fileURLToPath(new URL("./title-runner.mjs", import.meta.url)),
				autoStateRunnerScript: fileURLToPath(new URL("./state-runner.mjs", import.meta.url)),
			} : {}),
		});
		const executor = createExecutorAdapter({
			root, service, receipts, registry, workerId, generation, executorStore,
			mode, allowedRoots, maxWritersLimit, piCommand,
		});
		handoff = createExecutorHandoff({ executor, generation, workerId, mode });
		await new Promise((resolve, reject) => {
			handoff.server.once("error", reject);
			handoff.server.listen({ fd }, resolve);
		});
		if (mode === "host-unified") void executor.warmLaunchContext?.();
	} catch (error) {
		retention?.stop();
		await handoff?.close();
		receipts?.close();
		executorStore.close();
		throw error;
	}
	let closing = false;
	const close = async () => {
		if (closing) return;
		closing = true;
		retention?.stop();
		await handoff.close();
		receipts.close();
		executorStore.close();
	};
	for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => close().catch((error) => reportWorkerError("remote-executor", error)));
}

if (isMain(import.meta.url)) await main().catch((error) => reportWorkerError("remote-executor", error));
