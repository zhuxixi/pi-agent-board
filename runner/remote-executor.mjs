import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createService } from "../src/runtime/service.mjs";
import { createExecutorAdapter } from "../src/remote/executor-adapter.mjs";
import { checkExecutorSocket, createExecutorHandoff, systemdListenerFd } from "../src/remote/executor-handoff.mjs";
import { openReceiptStore } from "../src/remote/receipt-store.mjs";
import { openRequestStore } from "../src/remote/request-store.mjs";
import { isMain, readWorkerConfig, reportWorkerError, requireStoreGeneration } from "../src/remote/worker-config.mjs";

async function main() {
	const { boardRoot: root, executorDatabasePath, executorSocketPath, registry, generation, workerId, piCommand } = readWorkerConfig();
	const fd = systemdListenerFd(executorSocketPath);
	checkExecutorSocket(executorSocketPath);
	// The Board service spawns runners using process.env. They need neither the
	// worker config nor the activation environment consumed above.
	delete process.env.AGENT_BOARD_REMOTE_WORKER_CONFIG;
	mkdirSync(root, { recursive: true });
	const executorStore = openRequestStore(executorDatabasePath);
	let receipts;
	let handoff;
	try {
		requireStoreGeneration(executorStore, generation);
		receipts = openReceiptStore(executorDatabasePath);
		const service = createService({
			root, defaultCwd: root, piCommand, piArgsPrefix: [],
			ptyRunnerScript: fileURLToPath(new URL("./pty-runner.mjs", import.meta.url)),
			runnerScript: fileURLToPath(new URL("./job-runner.mjs", import.meta.url)),
		});
		const executor = createExecutorAdapter({ root, service, receipts, registry, workerId, generation, executorStore });
		handoff = createExecutorHandoff({ executor, generation, workerId });
		await new Promise((resolve, reject) => {
			handoff.server.once("error", reject);
			handoff.server.listen({ fd }, resolve);
		});
	} catch (error) {
		await handoff?.close();
		receipts?.close();
		executorStore.close();
		throw error;
	}
	let closing = false;
	const close = async () => {
		if (closing) return;
		closing = true;
		await handoff.close();
		receipts.close();
		executorStore.close();
	};
	for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => close().catch((error) => reportWorkerError("remote-executor", error)));
}

if (isMain(import.meta.url)) await main().catch((error) => reportWorkerError("remote-executor", error));
