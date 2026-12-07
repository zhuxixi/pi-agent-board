import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { tryAcquireOwnedViewLock } from "../core/locks.mjs";
import { hostPath, hostedControlEndpoint, metaPath, sessionFilePath, statePath } from "../core/paths.mjs";
import { currentProcessIdentity, isAlive } from "../core/pid.mjs";
import { readProcessStartToken } from "../core/process-identity-probe.mjs";
import { addToRoster, createView, readHost, readMeta } from "../core/store.mjs";
import { ApiProblem } from "./protocol.mjs";
import { planWorktree, provisionWorktree } from "./workspace-registry.mjs";

const START_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_MS = 500;

/** Execute an already admitted create without submitting its first prompt. */
export function createExecutorAdapter({
	root, service, store, receipts, registry, workerId, now = Date.now, hooks = {},
	hostedControlFactory = readHostedHello,
}) {
	root = resolve(root);
	const receiptFor = (requestId) => receipts.receiptFor(requestId);

	function matchingView({ sessionId, workspaceId, worktreePath }) {
		const meta = readMeta(root, sessionId);
		return meta?.id === sessionId && !meta.archived && meta.remote?.workspaceId === workspaceId
			&& meta.remote.workerId === workerId && meta.cwd === worktreePath && meta.worktreePath === worktreePath
			&& meta.sessionFile === sessionFilePath(root, sessionId);
	}

	async function verifyHost({ sessionId, hostInstanceId }) {
		const host = readHost(root, sessionId);
		if (!host || host.viewId !== sessionId || host.instanceId !== hostInstanceId) return "unresolved";
		if (host.state === "failed" || host.state === "exited") return "failed";
		if (host.state === "starting") return "pending";
		if (!hostIsLive(host)) return "unresolved";
		for (const [pid, identity] of [[host.runnerPid, host.runnerIdentity], [host.childPid, host.childIdentity]]) {
			if (identity && (identity.pid !== pid || (identity.startToken && await readProcessStartToken(pid) !== identity.startToken))) {
				return "unresolved";
			}
		}
		let hello;
		try {
			hello = await hostedControlFactory({
				viewId: sessionId,
				instanceId: hostInstanceId,
				endpointPath: hostedControlEndpoint(root, sessionId, hostInstanceId),
				timeoutMs: HELLO_TIMEOUT_MS,
			});
		} catch {
			return "unresolved";
		}
		if (!hello) return "pending";
		if (hello.type !== "hello" || hello.viewId !== sessionId || hello.instanceId !== hostInstanceId) return "unresolved";
		if (hello.code === "run_pending") return "unresolved";
		const current = readHost(root, sessionId);
		if (!hostIsLive(current) || current.viewId !== sessionId || current.instanceId !== hostInstanceId
			|| current.runnerPid !== host.runnerPid || current.childPid !== host.childPid) return "unresolved";
		return hello.ready === true ? "ready" : "pending";
	}

	async function waitForHost(receipt) {
		const deadline = performance.now() + START_TIMEOUT_MS;
		while (performance.now() < deadline) {
			const status = await verifyHost(receipt);
			if (status !== "pending") return status;
			await sleep(50);
		}
		return "unresolved";
	}

	async function ensureReservedSession({ requestId, sessionId, runId, workspaceId }) {
		const existing = receiptFor(requestId);
		if (existing) return launchResult(existing);
		const plan = planWorktree({ root, registry, workspaceId, sessionId });
		const reservation = store.getCheckoutReservation(sessionId);
		if (!reservation || reservation.requestId !== requestId || reservation.runId !== runId || reservation.workspaceId !== workspaceId
			|| reservation.worktreePath !== plan.worktreePath) {
			throw new ApiProblem(409, "reservation_missing", "reservation_missing: create has no matching checkout reservation");
		}
		if (typeof workerId !== "string" || !workerId) throw new Error("Executor workerId is required");

		const { receipt, created } = receipts.claim({ ...reservation, hostInstanceId: randomUUID(), claimedAt: now() });
		if (!created) return launchResult(receipt);
		const lock = tryAcquireOwnedViewLock(root, sessionId, "remote-reservation", { identity: currentProcessIdentity() });
		if (!lock.acquired) return launchResult(receipt);
		try {
			const current = receiptFor(requestId);
			if (current.phase !== "claimed") return launchResult(current);
			await hooks.afterClaim?.(receipt);
			return await startReservedSession(receipt, plan);
		} finally {
			lock.lease.release();
		}
	}

	async function startReservedSession(receipt, plan) {
		const { sessionId, workspaceId } = receipt;
		let launchAttempted = false;
		try {
			if (existsSync(hostPath(root, sessionId)) || (existsSync(metaPath(root, sessionId)) && !matchingView(receipt))) {
				return launchResult(receipts.transition(receipt, "unresolved", "view_ownership_unverified"));
			}
			if (!existsSync(metaPath(root, sessionId)) || !existsSync(statePath(root, sessionId))) {
				createView(root, {
					id: sessionId, name: sessionId, cwd: plan.worktreePath, repoCwd: plan.baseCheckout,
					repoRoot: plan.baseCheckout, worktreeMode: "worktree", worktreePath: plan.worktreePath,
					remote: { workspaceId, workerId }, preserveExisting: true,
				});
			} else {
				addToRoster(root, sessionId);
			}
			await provisionWorktree(plan);
			launchAttempted = true;
			const launch = await service.launchReservedHost(sessionId, receipt.hostInstanceId);
			if (!launch.ok) {
				launchAttempted = false;
				throw new ApiProblem(503, launch.code, `${launch.code}: ${launch.error}`);
			}
			const status = await waitForHost(receipt);
			if (status === "failed") {
				launchAttempted = false;
				throw new ApiProblem(503, "pty_launch_failed", "pty_launch_failed: reserved PTY host exited before readiness");
			}
			return launchResult(receipts.transition(receipt, status, status === "unresolved" ? "host_unverified" : null));
		} catch (error) {
			receipts.transition(receipt, launchAttempted ? "unresolved" : "failed", error.code ?? "executor_error");
			throw error;
		}
	}

	async function reconcileReservedViews() {
		const reconciled = [];
		for (const receipt of receipts.listReconcilable()) {
			const lock = tryAcquireOwnedViewLock(root, receipt.sessionId, "remote-reservation", { identity: currentProcessIdentity() });
			if (!lock.acquired) continue;
			try {
				const current = receiptFor(receipt.requestId);
				if (current.phase !== receipt.phase) continue;
				const verified = matchingView(receipt) && await verifyHost(receipt) === "ready";
				reconciled.push(receipts.transition(receipt, verified ? "ready" : "unresolved", verified ? null : "host_unverified"));
			} finally {
				lock.lease.release();
			}
		}
		return reconciled;
	}

	return { ensureReservedSession, receiptFor, reconcileReservedViews, hooks };
}

function hostIsLive(host) {
	return host?.state === "alive" && host.readyAt != null && isAlive(host.runnerPid) && isAlive(host.childPid);
}

function launchResult({ hostInstanceId, worktreePath, phase }) {
	return { hostInstanceId, worktreePath, status: phase };
}

/** Bind to the hosted-control instance and read its response to our hello. */
function readHostedHello({ instanceId, endpointPath, timeoutMs }) {
	return new Promise((resolve) => {
		const socket = createConnection(endpointPath);
		const timer = setTimeout(() => finish(null), timeoutMs);
		let buffer = "";
		let greetingReceived = false;
		function finish(result) {
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		}
		socket.once("error", () => finish(null));
		socket.once("close", () => finish(null));
		socket.once("connect", () => socket.write(`${JSON.stringify({ type: "hello", instanceId })}\n`));
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > 128 * 1024) return finish(null);
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				let message;
				try {
					message = JSON.parse(buffer.slice(0, newline));
				} catch {
					return finish(null);
				}
				buffer = buffer.slice(newline + 1);
				if (message?.type !== "hello" || message.instanceId !== instanceId || greetingReceived) return finish(message);
				greetingReceived = true;
			}
		});
	});
}
