import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";

import { appendDiagnostic, appendDiagnosticOnce } from "../core/diagnostics.mjs";
import { assistantText, truncate } from "../core/heuristics.mjs";
import { probeHost } from "../core/host-probe.mjs";
import { tryAcquireOwnedViewLock } from "../core/locks.mjs";
import { followUpQueuePath, hostPath, hostedControlEndpoint, metaPath, sessionFilePath, statePath } from "../core/paths.mjs";
import { captureStartToken, currentProcessIdentity, isAlive } from "../core/pid.mjs";
import { readProcessStartToken } from "../core/process-identity-probe.mjs";
import { parseSessionText } from "../core/session-view.mjs";
import { addToRoster, createView, loadRow, readHost, readMeta, readRoster, updateOwnedHost } from "../core/store.mjs";
import { openLocalAttachChannel } from "./attach-relay.mjs";
import { createHostLaunchContextProvider } from "./host-launch-context.mjs";
import { computeSnapshotFingerprint, projectLocalRowToSnapshot, resolveSessionWorkspaceId, syntheticPtyRunId } from "./host-projection.mjs";
import { ApiProblem, sanitizeTerminalText, SESSION_STATE_ACTIONS } from "./protocol.mjs";
import { activeRun, archiveAdmission, decideAdmission, emptyQueue, reduceQueue, requiresRecovery, sameOperation } from "./queue-machine.mjs";
import {
	hostAllowedRoots,
	listAllowedHostDirectories,
	PILOT_MAX_WRITERS,
	planDynamicWorktree,
	planWorktree,
	provisionWorktree,
	resolveAllowedHostDirectory,
	resolveAllowedRepoPath,
} from "./workspace-registry.mjs";

const START_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_MS = 500;
const MAX_TRANSCRIPT_READ_BYTES = 4 * 1024 * 1024;
const DEFAULT_ATTACH_WAKE_TIMEOUT_MS = 15_000;
const DEFAULT_HOST_SYNC_INTERVAL_MS = 500;

/** Own remote host launch, queue dispatch, and reconciliation for one worker. */
export function createExecutorAdapter({
	root, service, receipts, registry, workerId, now = Date.now, hooks = {},
	hostedControlFactory = readHostedHello, hostedExchange = exchangeHostedControl,
	executorStore, generation = executorStore?.getGeneration(),
	mode = "isolated-worker", allowedRoots = [], maxWritersLimit = PILOT_MAX_WRITERS,
	hostHomeDir = homedir(), agentDir, piCommand = "pi", hostLaunchContextProvider = null,
	attachWakeTimeoutMs = DEFAULT_ATTACH_WAKE_TIMEOUT_MS,
	hostSyncIntervalMs = DEFAULT_HOST_SYNC_INTERVAL_MS,
}) {
	root = resolve(root);
	const isHostUnified = mode === "host-unified";
	const normalizedHostHomeDir = (() => {
		if (typeof hostHomeDir !== "string" || !hostHomeDir) return null;
		try { return realpathSync(hostHomeDir); } catch { return resolve(hostHomeDir); }
	})();
	const launchContextProvider = hostLaunchContextProvider ?? (isHostUnified
		? createHostLaunchContextProvider({ root, homeDir: hostHomeDir, agentDir, allowedRoots, piCommand, now })
		: null);
	const hostSyncState = new Map();
	const receiptFor = (requestId) => receipts.receiptFor(requestId);
	let closeAttachChannel = null;
	const attachChannels = new Map();
	const prewarmingSessions = new Set();
	function setAttachCloser(closer) {
		closeAttachChannel = closer;
		return () => { if (closeAttachChannel === closer) closeAttachChannel = null; };
	}

	function matchingView({ sessionId, workspaceId, worktreePath }, includeArchived = false) {
		const meta = readMeta(root, sessionId);
		return meta?.id === sessionId && (includeArchived || !meta.archived) && meta.remote?.workspaceId === workspaceId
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

	async function ensureReservedSession(input) {
		const existing = receiptFor(input.requestId);
		if (existing) return launchResult(existing);
		const lock = tryAcquireQueueLock(input.sessionId);
		if (!lock.acquired) throw problem("session_busy");
		try {
			return await ensureReservedSessionLocked(input);
		} finally {
			lock.lease.release();
		}
	}

	async function ensureReservedSessionLocked({ requestId, sessionId, runId, workspaceId, reservation, payload, hostInstanceId = randomUUID(), onHostLaunch }) {
		if (executorStore) requireStores();
		const existing = receiptFor(requestId);
		if (existing) return launchResult(existing);
		if (archiveBlock(sessionId)) throw problem("session_archiving");
		const plan = planWorktree({ root, registry, workspaceId, sessionId });
		if (!reservation || reservation.sessionId !== sessionId || reservation.requestId !== requestId || reservation.runId !== runId || reservation.workspaceId !== workspaceId
			|| reservation.worktreePath !== plan.worktreePath) {
			throw new ApiProblem(409, "reservation_missing", "reservation_missing: create has no matching checkout reservation");
		}
		if (typeof workerId !== "string" || !workerId) throw new Error("Executor workerId is required");

		const { receipt, created } = receipts.claim({ ...reservation, hostInstanceId, claimedAt: now() });
		if (!created) return launchResult(receipt);
		await hooks.afterClaim?.(receipt);
		return startReservedSession(receipt, plan, onHostLaunch, payload);
	}

	async function startReservedSession(receipt, plan, onHostLaunch, payload = null) {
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
					defaultModel: payload?.model ?? null,
					defaultThinking: payload?.thinkingLevel ?? null,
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
			const launchedHost = readHost(root, sessionId);
			if (launchedHost?.instanceId === receipt.hostInstanceId) onHostLaunch?.(launchedHost);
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
			const lock = tryAcquireQueueLock(receipt.sessionId);
			if (!lock.acquired) continue;
			try {
				const current = receiptFor(receipt.requestId);
				if (current.phase !== receipt.phase || archiveBlock(receipt.sessionId)) continue;
				const verified = matchingView(receipt) && await verifyHost(receipt) === "ready";
				reconciled.push(receipts.transition(receipt, verified ? "ready" : "unresolved", verified ? null : "host_unverified"));
			} finally {
				lock.lease.release();
			}
		}
		return reconciled;
	}

	function requireStores(requestGeneration = generation) {
		if (!generation || !executorStore || generation !== executorStore.getGeneration()) {
			throw problem("recovery_required");
		}
		if (requestGeneration !== generation) throw problem("stale_worker_generation");
	}

	function readQueue(sessionId) {
		const saved = executorStore.getExecutorQueue(sessionId);
		if (saved && saved.generation !== generation) throw problem("recovery_required");
		return saved?.queue ?? emptyQueue(sessionId);
	}

	function rememberHostProcesses(queue, host) {
		if (!host) return queue;
		const processes = {
			runner: spawnedProcess(host, "runner"),
			child: spawnedProcess(host, "child"),
		};
		if (!processes.runner && !processes.child) return queue;
		return changeQueue(queue, { type: "host_processes", hostInstanceId: host.instanceId, processes });
	}

	function changeQueue(queue, event) {
		requireStores();
		const { sessionId, observations: legacyEvidence = [], ...state } = queue;
		const observation = event.type === "observation" ? event.observation : null;
		if (observation) {
			if (!queue.entries.some((entry) => entry.kind !== "stop" && entry.runId === observation.runId
				&& entry.hostInstanceId === observation.hostInstanceId)) return queue;
			if (legacyEvidence.some(({ observationId }) => observationId === observation.observationId)
				|| executorStore.hasHostedObservation(generation, sessionId, observation.observationId)) return queue;
		}
		const previous = Object.hasOwn(queue, "observations") ? { sessionId, ...state } : queue;
		const next = reduceQueue(previous, event);
		if (next === previous && !observation) return queue;
		const snapshot = executorStore.getSessionSnapshot(sessionId)?.snapshot;
		const message = observation?.kind === "message_end" ? observation.payload?.message : null;
		const preview = message?.role === "assistant" && assistantText(message);
		executorStore.commitExecutorQueue({ generation, queue: next,
			observations: observation ? [...legacyEvidence, observation] : legacyEvidence,
			event: { sessionId, kind: event.type, now: now(), payload: progressSnapshot(next, {
				generation, archive: snapshot?.archive, latestAssistantPreview: preview || snapshot?.latestAssistantPreview,
				latestObservation: observation ? summarizeObservation(observation) : snapshot?.latestObservation,
				toolActivity: observation?.kind === "tool_execution_start" ? observation.payload?.toolName : snapshot?.toolActivity,
			}, readHost(root, sessionId)) },
		});
		return next;
	}

	function collectOperations(queue, operations) {
		for (const operation of operations) {
			if (operation.generation !== generation || operation.sessionId !== queue.sessionId) continue;
			if (queue.entries.some((entry) => sameOperation(entry, operation))) continue;
			if (operation.state !== "queued") throw problem("recovery_required");
			const code = operation.kind !== "create" && preparationProblem(queue, operation);
			if (code) {
				queue = changeQueue(queue, { type: "enqueue", operation: { ...operation, state: "settled", code, retry: true } });
			} else {
				queue = changeQueue(queue, { type: "enqueue", operation });
			}
		}
		return queue;
	}

	function observations(sessionId) {
		requireStores();
		if (isHostUnified) {
			return executorStore.listHostOperationsBySession(generation, sessionId)
				.map((entry) => entry.observation)
				.filter((obs) => obs && typeof obs === "object" && obs.kind !== "archive");
		}
		return readQueue(sessionId).entries.map(({ generation, principalId, requestId, kind, sessionId, runId, state, code, retry }) => ({
			generation, principalId, requestId, kind, sessionId, runId, state, code, retry, observedAt: now(),
		}));
	}

	function archiveBlock(sessionId, queue) {
		if ((queue ?? (executorStore && readQueue(sessionId)))?.archiveFence) return "session_archiving";
	}

	function preparationProblem(queue, operation) {
		const run = activeRun(queue);
		const target = operation.preparedTarget;
		const hostInstanceId = queue.hostInstanceId;
		if (operation.kind === "stop" && (!run || run.runId !== operation.payload.runId)) return "stale_run";
		if ((target || operation.kind === "stop") && hostInstanceId && !queue.interrupted
			&& readHost(root, queue.sessionId)?.instanceId !== hostInstanceId) return "stale_host";
		if (target && target.hostInstanceId !== hostInstanceId) return "stale_host";
		if (target && target.runId !== (run?.runId ?? null)) return "stale_run";
		if (operation.kind === "stop" && operation.state === "queued" && !target) return "stale_host";
		return decideAdmission({ recoveryRequired: requiresRecovery(queue), interrupted: queue.interrupted,
			needsAnswer: queue.dialogIds.length > 0 }, { kind: operation.kind, resumeInterrupted: operation.payload.resumeInterrupted }).problem?.code;
	}

	function matchesHostStopRunId(row, expectedRunId) {
		if (!row || typeof expectedRunId !== "string" || !expectedRunId) return false;
		if (!row.alive && !row.hostActive) return false;
		if (row.state?.currentRunId && row.state.currentRunId === expectedRunId) return true;
		const synthetic = row.hostActive && row.host?.instanceId ? syntheticPtyRunId(row.host.instanceId) : null;
		const busy = row.alive || ["working", "queued", "needs_input"].includes(row.state?.semanticState);
		return Boolean(synthetic && busy && synthetic === expectedRunId);
	}

	function hostNeedsAnswer(row) {
		return row?.state?.needsInput === true
			|| row?.state?.semanticState === "needs_input"
			|| (row?.state?.pendingQuestions?.length ?? 0) > 0;
	}

	async function resolveAllowedRepo(repoPath) {
		if (!isHostUnified) throw new ApiProblem(403, "forbidden", "forbidden");
		return resolveAllowedRepoPath(repoPath, allowedRoots);
	}

	async function resolveAllowedDir(dirPath, opts = {}) {
		if (!isHostUnified) throw new ApiProblem(403, "forbidden", "forbidden");
		if (opts?.requireGitRepo === true) {
			return resolveAllowedRepoPath(dirPath, hostAllowedRoots({ homeDir: hostHomeDir, allowedRoots }));
		}
		return resolveAllowedHostDirectory(dirPath, { homeDir: hostHomeDir, allowedRoots });
	}

	async function hostLaunchContext(input = {}) {
		if (!isHostUnified || !launchContextProvider) throw new ApiProblem(403, "forbidden", "forbidden");
		return launchContextProvider.getContext(input);
	}

	async function listHostDirs(input = {}) {
		if (!isHostUnified) throw new ApiProblem(403, "forbidden", "forbidden");
		const suggestions = listAllowedHostDirectories(input?.prefix ?? "", {
			homeDir: hostHomeDir,
			allowedRoots,
			limit: input?.limit,
		});
		return { suggestions };
	}

	async function executeHostOperation(operation) {
		requireStores(operation.generation);
		const existing = executorStore.getHostOperation(operation);
		if (existing?.observation) return existing.observation;

		const recordObservation = (state, code, retry = false) => {
			const observedAt = now();
			const observation = {
				generation: operation.generation,
				principalId: operation.principalId,
				requestId: operation.requestId,
				kind: operation.kind,
				sessionId: operation.sessionId,
				runId: operation.runId,
				state,
				...(code ? { code } : {}),
				...(retry ? { retry: true } : {}),
				observedAt,
			};
			executorStore.putHostOperation({
				generation: operation.generation,
				principalId: operation.principalId,
				requestId: operation.requestId,
				sessionId: operation.sessionId,
				kind: operation.kind,
				state,
				code: code ?? null,
				observation,
				now: observedAt,
			});
			return observation;
		};

		if (operation.kind === "create") {
			const reservation = operation.reservation;
			if (!reservation && typeof operation.payload?.cwd === "string" && operation.payload.cwd && operation.payload.worktree !== true) {
				const resolved = resolveAllowedHostDirectory(operation.payload.cwd, { homeDir: hostHomeDir, allowedRoots });
				const res = await service.dispatchInDirectory({
					viewId: operation.sessionId,
					prompt: operation.payload.prompt,
					cwd: resolved.cwd,
					model: operation.payload.model ?? null,
					thinkingLevel: operation.payload.thinkingLevel ?? null,
					origin: {
						kind: "remote",
						workerId,
						workspaceId: operation.target,
						principalId: operation.principalId,
					},
				});
				if (!res?.ok) {
					throw new ApiProblem(503, "pty_launch_failed", res?.error ?? "dispatch_failed");
				}
				const obs = recordObservation("observed", null, false);
				syncHostSessionSnapshot(operation.sessionId, { force: true });
				return obs;
			}
			if (!reservation || reservation.sessionId !== operation.sessionId || reservation.requestId !== operation.requestId || reservation.runId !== operation.runId) {
				throw new ApiProblem(409, "reservation_missing", "reservation_missing: create has no matching checkout reservation");
			}
			let plan;
			if (Object.hasOwn(registry, operation.target)) {
				plan = planWorktree({ root, registry, workspaceId: operation.target, sessionId: operation.sessionId, maxWritersLimit, mode });
			} else if (typeof operation.payload?.repoRoot === "string" && operation.payload.repoRoot) {
				plan = planDynamicWorktree({
					root,
					repoRoot: operation.payload.repoRoot,
					workspaceKey: operation.target,
					sessionId: operation.sessionId,
					maxWriters: maxWritersLimit,
					maxWritersLimit,
				});
			} else {
				throw problem("recovery_required");
			}
			if (reservation.worktreePath !== plan.worktreePath) {
				throw new ApiProblem(409, "reservation_missing", "reservation_missing: worktree path mismatch");
			}
			await provisionWorktree(plan);
			const res = await service.dispatchInWorktree({
				viewId: operation.sessionId,
				prompt: operation.payload.prompt,
				worktreePath: plan.worktreePath,
				repoCwd: plan.baseCheckout,
				repoRoot: plan.baseCheckout,
				model: operation.payload.model ?? null,
				thinkingLevel: operation.payload.thinkingLevel ?? null,
				origin: {
					kind: "remote",
					workerId,
					workspaceId: operation.target,
					principalId: operation.principalId,
				},
			});
			if (!res?.ok) {
				throw new ApiProblem(503, "pty_launch_failed", res?.error ?? "dispatch_failed");
			}
			const obs = recordObservation("observed", null, false);
			syncHostSessionSnapshot(operation.sessionId, { force: true });
			return obs;
		}

		if (operation.kind === "follow_up") {
			const row = loadRow(root, operation.sessionId);
			if (!row) return recordObservation("settled", "unknown_session", true);
			if (row.meta.archived || isArchivePending(operation.sessionId)) return recordObservation("settled", "session_archived", true);
			if (hostNeedsAnswer(row)) return recordObservation("settled", "needs_answer", true);
			const res = await service.reply(operation.sessionId, operation.payload.prompt, { delivery: "auto", kind: "reply" });
			if (!res?.ok) {
				if (/pending question/i.test(res?.error ?? "")) return recordObservation("settled", "needs_answer", true);
				if (/not found/i.test(res?.error ?? "")) return recordObservation("settled", "unknown_session", true);
				if (/archived/i.test(res?.error ?? "")) return recordObservation("settled", "session_archived", true);
				throw new ApiProblem(503, "executor_error", res?.error ?? "reply_failed");
			}
			const obs = recordObservation("observed", null, false);
			syncHostSessionSnapshot(operation.sessionId, { force: true });
			return obs;
		}

		if (operation.kind === "stop") {
			const row = loadRow(root, operation.sessionId);
			if (!row || row.meta.archived || !matchesHostStopRunId(row, operation.payload.runId)) {
				return recordObservation("settled", "stale_run", true);
			}
			const res = service.stop(operation.sessionId);
			if (!res?.ok) {
				return recordObservation("settled", "stale_run", true);
			}
			const obs = recordObservation("settled", "abort_requested", false);
			syncHostSessionSnapshot(operation.sessionId, { force: true });
			return obs;
		}

		throw problem("recovery_required");
	}

	async function prepareOperation(candidate) {
		if (isHostUnified) {
			const prepared = await withQueueLock(candidate.sessionId, async () => {
				requireStores(candidate.generation);
				const row = loadRow(root, candidate.sessionId);
				if (!row) throw new ApiProblem(404, "unknown_session", "unknown_session");
				if (row.meta.archived || isArchivePending(candidate.sessionId)) throw problem("session_archived");
				if (candidate.kind === "follow_up") {
					if (hostNeedsAnswer(row)) throw problem("needs_answer");
					return {
						runId: randomUUID(),
						target: { runId: row.state?.currentRunId ?? null, hostInstanceId: row.hostActive ? (row.host?.instanceId ?? null) : null },
					};
				}
				if (candidate.kind === "stop") {
					if (!matchesHostStopRunId(row, candidate.payload?.runId)) throw problem("stale_run");
					return {
						runId: candidate.payload.runId,
						target: { runId: candidate.payload.runId, hostInstanceId: row.hostActive ? (row.host?.instanceId ?? null) : null },
					};
				}
				throw problem("recovery_required");
			});
			if (!prepared) throw problem("session_busy");
			return prepared;
		}
		const prepared = await withQueueLock(candidate.sessionId, async () => {
			requireStores(candidate.generation);
			const queue = await reconcileQueue(readQueue(candidate.sessionId));
			if (archiveBlock(candidate.sessionId, queue)) throw problem("session_archiving");
			const code = preparationProblem(queue, candidate);
			if (code) throw problem(code);
			const runId = activeRun(queue)?.runId ?? null;
			return { runId: candidate.kind === "stop" ? runId : randomUUID(), target: { runId, hostInstanceId: queue.hostInstanceId } };
		});
		if (!prepared) throw problem("session_busy");
		return prepared;
	}

	async function enqueueOperation(operation, operations = []) {
		if (isHostUnified) {
			const result = await withQueueLock(operation.sessionId, async () => {
				requireStores(operation.generation);
				const pending = operations.some((entry) => sameOperation(entry, operation)) ? operations : [...operations, operation];
				const observed = [];
				for (const entry of pending) {
					if (entry.generation !== generation || entry.sessionId !== operation.sessionId) continue;
					observed.push(await executeHostOperation(entry));
				}
				return observed.length ? observed : observations(operation.sessionId);
			});
			if (!result) throw problem("session_busy");
			return result;
		}
		const result = await withQueueLock(operation.sessionId, async () => {
			requireStores(operation.generation);
			let queue = readQueue(operation.sessionId);
			if (archiveBlock(operation.sessionId, queue)) throw problem("session_archiving");
			queue = await reconcileQueue(queue);
			const pending = operations.some((entry) => sameOperation(entry, operation)) ? operations : [...operations, operation];
			queue = collectOperations(queue, pending);
			await dispatch(queue);
			return observations(operation.sessionId);
		});
		if (!result) throw problem("session_busy");
		return result;
	}

	async function prepareArchive({ sessionId, discardQueued = false, reservation, operations = [] }) {
		if (isHostUnified) {
			return withQueueLock(sessionId, async () => {
				const row = loadRow(root, sessionId);
				if (!row) throw new ApiProblem(404, "unknown_session", "unknown_session");
				if (row.meta.archived) throw problem("session_archived");
				const queuedCount = row.followUps?.queuedCount ?? 0;
				if (queuedCount > 0 && discardQueued !== true) throw problem("session_busy");
				return {
					hostInstanceId: row.hostActive ? (row.host?.instanceId ?? null) : null,
					cancelled: [],
				};
			});
		}
		const pendingView = fileAbsent(metaPath(root, sessionId));
		if (!reservation || (!pendingView && !matchingView(reservation, true))) throw new ApiProblem(404, "unknown_session", "unknown_session");
		return withQueueLock(sessionId, async () => {
			let hostedBusy = false;
			let queue = await reconcileQueue(readQueue(sessionId), false, (hello) => {
				hostedBusy = ["run_pending", "session_busy", "pending_messages"].includes(hello?.code);
			});
			if (queue.archiveFence) throw problem("session_archiving");
			queue = collectOperations(queue, operations);
			const { code, cancelled = [] } = archiveAdmission(queue, discardQueued, hostedBusy);
			if (code) throw problem(code);
			if (!queue.hostInstanceId) throw problem("recovery_required");
			return { hostInstanceId: queue.hostInstanceId, cancelled };
		});
	}

	async function beginArchive({ requestId, sessionId, receipt, reservation, cancelled, hostInstanceId }) {
		if (isHostUnified) {
			return withQueueLock(sessionId, async () => {
				requireStores(receipt.generation);
				const existing = executorStore.getHostOperation(receipt);
				if (existing?.observation?.fence && existing.observation.exit) {
					syncHostSessionSnapshot(sessionId, { force: true });
					return existing.observation;
				}
				await closeArchiveAttach({ sessionId, requestId });
				if (receipt.payload?.discardQueued === true) {
					service.clearFollowUps?.(sessionId);
				}
				const row = loadRow(root, sessionId);
				if (row && !row.meta.archived) {
					// Preserve any worktree directory and session JSONL on disk; archive only stops the host/runner and sets meta.archived.
					await service.archive(sessionId);
				}
				const normalizedHostId = hostInstanceId ?? null;
				const verifiedAt = now();
				const evidence = {
					fence: {
						sessionId,
						generation: receipt.generation,
						principalId: receipt.principalId,
						requestId,
						hostInstanceId: normalizedHostId,
					},
					exit: {
						hostInstanceId: normalizedHostId,
						verifiedAt,
					},
				};
				executorStore.putHostOperation({
					generation: receipt.generation,
					principalId: receipt.principalId,
					requestId,
					sessionId,
					kind: "archive",
					state: "archived",
					code: null,
					observation: evidence,
					now: verifiedAt,
				});
				syncHostSessionSnapshot(sessionId, { force: true });
				return evidence;
			});
		}
		return withQueueLock(sessionId, async () => {
			requireStores(receipt.generation);
			let hostedBusy = false;
			let queue = await reconcileQueue(readQueue(sessionId), false, (hello) => {
				hostedBusy = ["run_pending", "session_busy", "pending_messages"].includes(hello?.code);
			});
			if (!queue.archiveFence) {
				const eligible = archiveAdmission(queue, receipt.payload.discardQueued === true, hostedBusy);
				const admittedCancelled = cancelled ?? [];
				const admittedQueued = queue.entries.filter((entry) => entry.kind === "follow_up" && entry.state === "queued");
				const sameCancelled = (eligible.cancelled ?? []).every((candidate) => admittedCancelled.some((item) => sameOperation(item, candidate)))
					&& admittedCancelled.every((item) => queue.entries.some((entry) => sameOperation(entry, item)
						&& (entry.state === "cancelled" || admittedQueued.some((candidate) => sameOperation(candidate, item)))));
				if (eligible.code || !sameCancelled || queue.hostInstanceId !== hostInstanceId) {
					appendDiagnosticOnce(root, sessionId, { level: "warn", code: "archive_admission_retry", message: "Archive admission changed before executor fencing", details: { requestId } }, { match: ["requestId"] });
					return { retry: true };
				}
				const fence = { sessionId, generation: receipt.generation, principalId: receipt.principalId, requestId, hostInstanceId };
				queue = changeQueue(queue, { type: "archive_fence", fence, cancelled: admittedCancelled });
			}
			if (!sameOperation(queue.archiveFence, receipt) || queue.archiveFence.hostInstanceId !== hostInstanceId) throw problem("recovery_required");
			publishArchiveTransition(receipt, queue, "archiving");
			return reconcileArchiveExecutor({ receipt, reservation });
		});
	}

	async function reconcileArchive({ requestId, sessionId, receipt, reservation, hostInstanceId = null }) {
		if (isHostUnified) {
			const existing = await archiveEvidence({ requestId, sessionId });
			if (existing?.fence && existing.exit) return existing;
			return beginArchive({ requestId, sessionId, receipt, reservation, cancelled: [], hostInstanceId: hostInstanceId ?? null });
		}
		return withQueueLock(sessionId, async () => {
			requireStores(receipt.generation);
			let queue = readQueue(sessionId);
			if (!queue.archiveFence) return { retry: true };
			return reconcileArchiveExecutor({ receipt, reservation, requestId });
		});
	}

	async function archiveEvidence({ requestId, sessionId }) {
		if (isHostUnified) {
			requireStores();
			const match = executorStore.listHostOperationsBySession(generation, sessionId)
				.find((entry) => entry.kind === "archive" && entry.requestId === requestId);
			return match?.observation ?? {};
		}
		const queue = readQueue(sessionId);
		if (queue.archiveFence?.requestId !== requestId) return {};
		return { fence: queue.archiveFence, exit: queue.archiveExit };
	}

	async function reconcileArchiveExecutor({ receipt, reservation, requestId = receipt.requestId }) {
		const { sessionId } = receipt;
		let queue = readQueue(sessionId);
		if (!queue.archiveFence || queue.archiveFence.requestId !== requestId) return { retry: true };
		const hostInstanceId = queue.archiveFence.hostInstanceId;
		if (!queue.archiveAttachClosed && await closeArchiveAttach({ sessionId, requestId })) {
			queue = changeQueue(queue, { type: "archive_attach_closed" });
		}
		if (!queue.archiveExit) {
			const host = readHost(root, sessionId);
			if (host?.viewId === sessionId && host.instanceId === hostInstanceId && matchingView(reservation)) {
				if (host.state === "alive") queue = rememberHostProcesses(queue, host);
				service.requestHostStop(sessionId, hostInstanceId, "remote_archive");
				const stopping = readHost(root, sessionId);
				const processes = queue.hostProcesses.find((entry) => entry.hostInstanceId === hostInstanceId);
				if (stopping?.instanceId === hostInstanceId && await verifyHostLoss(sessionId, stopping, queue)
					&& matchesRetainedProcesses(readHost(root, sessionId), processes)) {
					queue = changeQueue(queue, { type: "archive_exit", exit: { ...processes, verifiedAt: now() } });
				}
			}
		}
		publishArchiveTransition(receipt, queue, "archiving");
		if (!queue.archiveExit) appendDiagnosticOnce(root, sessionId, {
			level: "warn", code: "archive_shutdown_unverified", message: "Waiting for verified remote runner and Pi exit",
			details: { hostInstanceId, requestId },
		}, { match: ["hostInstanceId", "requestId"] });
		return { fence: queue.archiveFence, exit: queue.archiveExit };
	}

	async function closeArchiveAttach({ sessionId, requestId }) {
		for (const channel of attachChannels.get(sessionId) ?? []) channel.close(4001, "session archived");
		closeAttachChannel?.(sessionId);
		await hooks.closeAttach?.({ sessionId, requestId, destination: "workspace_list" });
		return true;
	}

	function viewMtimeKey(sessionId) {
		const paths = [
			metaPath(root, sessionId),
			statePath(root, sessionId),
			hostPath(root, sessionId),
			followUpQueuePath(root, sessionId),
		];
		return paths.map((filePath) => {
			const stat = statSync(filePath, { throwIfNoEntry: false });
			return stat ? `${stat.mtimeMs}:${stat.size}` : "0:0";
		}).join("|");
	}

	function syncHostSessionSnapshot(sessionId, { force = false } = {}) {
		requireStores();
		const currentTime = now();
		const mtimeKey = viewMtimeKey(sessionId);
		const cached = hostSyncState.get(sessionId);
		if (!force && cached && cached.mtimeKey === mtimeKey && (currentTime - cached.checkedAt) < hostSyncIntervalMs) {
			return executorStore.getSessionSnapshot(sessionId);
		}
		const row = loadRow(root, sessionId);
		if (!row) {
			hostSyncState.delete(sessionId);
			return executorStore.getSessionSnapshot(sessionId);
		}
		const workspaceId = resolveSessionWorkspaceId(row.meta, registry);
		const snapshot = projectLocalRowToSnapshot(row, {
			workerId, workspaceId, generation, registry, hostHomeDir: normalizedHostHomeDir,
		});
		const fingerprint = computeSnapshotFingerprint(snapshot);
		const existing = executorStore.getSessionSnapshot(sessionId);
		const previousFingerprint = cached?.fingerprint ?? (existing?.snapshot ? computeSnapshotFingerprint(existing.snapshot) : null);
		if (!existing || previousFingerprint !== fingerprint) {
			executorStore.appendSessionEvent({
				sessionId,
				kind: snapshot.state === "archived" ? "archived" : "session_updated",
				payload: snapshot,
				now: currentTime,
			});
		}
		hostSyncState.set(sessionId, { checkedAt: currentTime, mtimeKey, fingerprint });
		return executorStore.getSessionSnapshot(sessionId);
	}

	function listSessions({ includeArchived = false, workspaceIds, hostAccess = false, includeHostPaths = false, sessionId: targetSessionId } = {}) {
		requireStores();
		const views = readRoster(root).views;
		const candidateIds = targetSessionId !== undefined
			? (views.includes(targetSessionId) ? [targetSessionId] : [])
			: views;
		if (isHostUnified) {
			const emitHostPaths = hostAccess === true || includeHostPaths === true;
			const allowedWorkspaces = hostAccess === true || workspaceIds === undefined ? null : new Set(workspaceIds);
			return candidateIds.flatMap((sessionId) => {
				const meta = readMeta(root, sessionId);
				if (!meta) return [];
				const workspaceId = resolveSessionWorkspaceId(meta, registry);
				if (allowedWorkspaces && !allowedWorkspaces.has(workspaceId)) return [];
				if (meta.archived && includeArchived !== true) return [];
				const current = syncHostSessionSnapshot(sessionId);
				const snapshot = current?.snapshot;
				const state = snapshot?.archive?.state ?? (meta.archived ? "archived" : "current");
				if (state === "archived" && includeArchived !== true) return [];
				return [{
					sessionId,
					workspaceId,
					name: meta.name,
					state,
					sessionFile: meta.sessionFile,
					hostInstanceId: snapshot?.queue?.hostInstanceId ?? null,
					latestAssistantPreview: snapshot?.latestAssistantPreview ?? null,
					repoDisplayLabel: snapshot?.repoDisplayLabel,
					...(emitHostPaths && snapshot?.hostCwd ? { hostCwd: snapshot.hostCwd } : {}),
					...(emitHostPaths && snapshot?.hostHomeDir ? { hostHomeDir: snapshot.hostHomeDir } : {}),
					origin: snapshot?.origin,
					worktreeMode: snapshot?.worktreeMode,
					updatedAt: snapshot?.updatedAt ?? (Number.isFinite(meta.updatedAt) ? meta.updatedAt : (Number.isFinite(meta.createdAt) ? meta.createdAt : null)),
					createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : null,
				}];
			});
		}
		const allowedWorkspaces = workspaceIds === undefined ? null : new Set(workspaceIds);
		return candidateIds.flatMap((sessionId) => {
			const meta = readMeta(root, sessionId);
			if (meta?.remote?.workerId !== workerId || (allowedWorkspaces && !allowedWorkspaces.has(meta.remote.workspaceId))) return [];
			const snapshot = executorStore.getSessionSnapshot(sessionId)?.snapshot;
			const state = snapshot?.archive?.state ?? (readQueue(sessionId).archiveFence ? "archiving" : (meta.archived ? "archived" : "current"));
			if (state === "archived" && includeArchived !== true) return [];
			return [{
				sessionId,
				workspaceId: meta.remote.workspaceId,
				name: meta.name,
				state,
				sessionFile: meta.sessionFile,
				hostInstanceId: snapshot?.queue?.hostInstanceId,
				latestAssistantPreview: snapshot?.latestAssistantPreview ?? null,
				updatedAt: snapshot?.updatedAt ?? (Number.isFinite(meta.updatedAt) ? meta.updatedAt : (Number.isFinite(meta.createdAt) ? meta.createdAt : null)),
				createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : null,
			}];
		});
	}

	function readTranscript(sessionId, { workspaceId, hostAccess = false } = {}) {
		if (isHostUnified) {
			const meta = readMeta(root, sessionId);
			if (!meta) return null;
			if (!hostAccess && workspaceId !== undefined && resolveSessionWorkspaceId(meta, registry) !== workspaceId) return null;
			return readBoundedSessionView(meta.sessionFile);
		}
		const session = listSessions({ includeArchived: true, sessionId, ...(workspaceId !== undefined && { workspaceIds: [workspaceId] }) })
			.find((entry) => entry.sessionId === sessionId);
		return session ? readBoundedSessionView(session.sessionFile) : null;
	}

	function publishArchiveTransition(receipt, queue, state) {
		const { generation, principalId, requestId, sessionId } = receipt;
		const snapshot = executorStore.getSessionSnapshot(sessionId)?.snapshot;
		// Session snapshots outlive progress retention; do not re-emit an already-recorded archive transition after published_events ages out.
		if (snapshot?.archive?.requestId === requestId && (snapshot.archive.state === state || snapshot.archive.state === "archived")) return;
		const { observations = [], ...durableQueue } = queue;
		executorStore.commitExecutorQueue({ generation, queue: durableQueue, observations,
			eventKey: JSON.stringify(["archive", generation, principalId, requestId, sessionId, state]),
			event: {
				sessionId, kind: state, now: state === "archiving" ? receipt.createdAt : receipt.updatedAt,
				payload: progressSnapshot(queue, { ...snapshot, generation, archive: { state, requestId } }, readHost(root, sessionId)),
			},
		});
	}

	function tryAcquireQueueLock(sessionId) {
		return tryAcquireOwnedViewLock(root, sessionId, "remote-queue", { identity: currentProcessIdentity() });
	}

	async function withQueueLock(sessionId, work) {
		const lock = tryAcquireQueueLock(sessionId);
		if (!lock.acquired) return null;
		try {
			requireStores();
			return await work();
		} finally {
			lock.lease.release();
		}
	}

	async function recoverOperations({ resolveUnknown, skipSessions = [], operations = [] } = {}) {
		requireStores();
		const excluded = new Set(skipSessions);
		if (isHostUnified) {
			const evidence = [];
			const bySession = new Map();
			for (const op of operations) {
				if (op.generation !== generation || excluded.has(op.sessionId)) continue;
				const list = bySession.get(op.sessionId) ?? [];
				list.push(op);
				bySession.set(op.sessionId, list);
			}
			for (const [sessionId, sessionOps] of bySession) {
				try {
					const observed = await withQueueLock(sessionId, async () => {
						const out = [];
						for (const op of sessionOps) out.push(await executeHostOperation(op));
						return out;
					});
					if (observed) evidence.push(...observed);
				} catch (error) {
					error.operationObservations = [...evidence, ...observations(sessionId)];
					throw error;
				}
			}
			return evidence;
		}
		const sessions = new Set(operations.map(({ sessionId }) => sessionId));
		for (const { sessionId } of receipts.listReconcilable()) sessions.add(sessionId);
		if (resolveUnknown) sessions.add(resolveUnknown);
		const evidence = [];
		for (const sessionId of sessions) {
			if (excluded.has(sessionId)) continue;
			try {
				const observed = await withQueueLock(sessionId, async () => {
					let queue = readQueue(sessionId);
					if (!queue.archiveFence) {
						queue = await reconcileQueue(queue, sessionId === resolveUnknown);
						queue = collectOperations(queue, operations.filter((operation) => operation.sessionId === sessionId));
						await dispatch(queue);
					}
					return observations(sessionId);
				});
				if (observed) evidence.push(...observed);
			} catch (error) {
				// Launch and handoff exceptions can follow a durable queue write.
				error.operationObservations = [...evidence, ...observations(sessionId)];
				throw error;
			}
		}
		return evidence;
	}

	async function reconcileQueue(queue, resolveUnknown = false, onHello) {
		queue = await reconcileExpectedHost(queue, resolveUnknown);
		if (queue.expectedHostInstanceId && queue.expectedHostInstanceId !== queue.hostInstanceId) return queue;
		const { sessionId, hostInstanceId } = queue;
		if (!hostInstanceId || queue.interrupted) {
			if (resolveUnknown && queue.interrupted && requiresRecovery(queue)) {
				return changeQueue(queue, { type: "host_lost", resolve: true });
			}
			return queue;
		}
		const host = readHost(root, sessionId);
		if (host?.instanceId !== hostInstanceId) {
			return changeQueue(queue, { type: "host_verification_lost", code: "host_unverified" });
		}
		// Terminal hosts may still have a runner that's shutting down. Only
		// proven loss releases a quarantined handoff or authorizes replacement.
		if (await verifyHostLoss(sessionId, host, queue)) return changeQueue(queue, { type: "host_lost", resolve: resolveUnknown });
		const { queue: observed, hello } = await contactHosted(queue);
		onHello?.(hello);
		queue = quarantineClaims(observed, "handoff_unverified");
		if (resolveUnknown && requiresRecovery(queue)) service.requestHostStop(sessionId, hostInstanceId, "remote_recovery");
		return queue;
	}

	async function reconcileExpectedHost(queue, resolveUnknown) {
		const { sessionId, hostInstanceId, expectedHostInstanceId } = queue;
		if (!expectedHostInstanceId || expectedHostInstanceId === hostInstanceId) return queue;
		const host = readHost(root, sessionId);
		if (!host && fileAbsent(hostPath(root, sessionId)) && hostInstanceId === null) {
			const create = queue.entries.find((entry) => entry.kind === "create" && entry.state === "queued");
			const reservation = create?.reservation;
			// expect_host is written before the launch journal claim, and that claim
			// precedes every launch side effect. No host file plus no matching claim is
			// therefore the one pending state that can safely retry the same launch.
			// A malformed host file also makes readHost null, so absence of the file
			// itself is checked before writing the journal claim.
			if (create && reservation?.requestId === create.requestId && reservation.runId === create.runId
				&& !receiptFor(create.requestId)) return changeQueue(queue, { type: "retry_preclaim_launch" });
		}
		if (host?.instanceId === expectedHostInstanceId) {
			queue = rememberHostProcesses(queue, host);
			if (await verifyHostLoss(sessionId, host, queue)) {
				return changeQueue(queue, { type: "host_lost", resolve: resolveUnknown });
			}
			if (await verifyHost({ sessionId, hostInstanceId: expectedHostInstanceId }) === "ready") {
				queue = rememberHostProcesses(queue, readHost(root, sessionId));
				return changeQueue(queue, { type: "bind_host", hostInstanceId: expectedHostInstanceId });
			}
		}
		return changeQueue(queue, { type: "expected_host_unverified", code: "host_unverified" });
	}

	function quarantineClaims(queue, code) {
		for (const entry of queue.entries) {
			if (entry.state === "claimed") {
				queue = changeQueue(queue, { type: "result", operation: entry, state: "outcome_unknown", code });
			}
		}
		return queue;
	}

	async function contactHosted(queue, command) {
		const { sessionId, hostInstanceId } = queue;
		const host = readHost(root, sessionId);
		if (host?.instanceId === hostInstanceId) queue = rememberHostProcesses(queue, host);
		if (!hostIsLive(host) || host.instanceId !== hostInstanceId || host.viewId !== sessionId || !await verifyLiveIdentity(host)) return { queue };
		const current = readHost(root, sessionId);
		if (!sameHostProcesses(current, host) || !hostIsLive(current)) return { queue };
		requireStores();
		const received = [];
		const exchange = await hostedExchange({
			viewId: sessionId, instanceId: hostInstanceId,
			endpointPath: hostedControlEndpoint(root, sessionId, hostInstanceId), timeoutMs: HELLO_TIMEOUT_MS,
			command, onObservation: command ? (observation) => { received.push(observation); } : consume,
		});
		if (command?.type === "submit" && (exchange?.result?.code === "submitted" || received.some(({ kind }) => kind === "submitted"))) {
			const entry = activeRun(queue);
			await hooks.afterSubmit?.(entry);
		}
		for (const observation of received) consume(observation);
		return { queue, ...exchange };

		function consume(observation) {
			if (observation.type !== "observation" || observation.hostInstanceId !== hostInstanceId
				|| typeof observation.observationId !== "string") return false;
			queue = changeQueue(queue, { type: "observation", observation });
			return queue.observations?.some(({ observationId }) => observationId === observation.observationId)
				|| executorStore.hasHostedObservation(generation, sessionId, observation.observationId);
		}
	}

	async function dispatch(queue) {
		if (requiresRecovery(queue) || archiveBlock(queue.sessionId, queue)) return;
		for (const stop of queue.entries.filter(({ kind, state }) => kind === "stop" && state === "queued")) {
			const run = activeRun(queue);
			if (!run || run.runId !== stop.runId || run.hostInstanceId !== queue.hostInstanceId
				|| stop.preparedTarget?.hostInstanceId !== queue.hostInstanceId
				|| readHost(root, queue.sessionId)?.instanceId !== queue.hostInstanceId) {
				queue = changeQueue(queue, { type: "claim", operation: stop, hostInstanceId: queue.hostInstanceId });
				queue = changeQueue(queue, { type: "result", operation: stop, state: "settled", code: "stale_run" });
			} else {
				queue = await handoff(queue, stop, "abort");
			}
			if (requiresRecovery(queue)) return;
		}
		if (activeRun(queue) || queue.dialogIds.length > 0) return;
		const next = queue.entries.find(({ kind, state }) => kind !== "stop" && state === "queued");
		if (!next) return;
		if (!queue.hostInstanceId && next.kind === "create") {
			const reservation = next.reservation;
			if (!reservation || reservation.requestId !== next.requestId || reservation.runId !== next.runId) throw problem("recovery_required");
			const hostInstanceId = queue.expectedHostInstanceId ?? receiptFor(next.requestId)?.hostInstanceId ?? randomUUID();
			queue = changeQueue(queue, { type: "expect_host", hostInstanceId });
			const launch = await ensureReservedSessionLocked({
				...next, workspaceId: next.target, reservation, hostInstanceId,
				onHostLaunch(host) { queue = rememberHostProcesses(queue, host); },
			});
			const host = readHost(root, queue.sessionId);
			if (host?.instanceId === hostInstanceId) queue = rememberHostProcesses(queue, host);
			if (launch.status !== "ready" && await verifyHost({ sessionId: queue.sessionId, hostInstanceId }) !== "ready") {
				return changeQueue(queue, { type: "expected_host_unverified", code: "host_unverified" });
			}
			queue = changeQueue(queue, { type: "bind_host", hostInstanceId });
		}
		if (queue.interrupted) {
			if (next.payload.resumeInterrupted !== true) return;
			queue = await replaceHost(queue);
			if (queue.interrupted) return;
		}
		const { queue: observed, hello } = await contactHosted(queue);
		if (hello?.ready === true && hello.type === "hello" && hello.instanceId === queue.hostInstanceId
			&& hello.viewId === queue.sessionId && !requiresRecovery(observed)) await handoff(observed, next, "submit");
	}

	async function handoff(queue, operation, type) {
		if (archiveBlock(queue.sessionId)) return queue;
		queue = changeQueue(queue, { type: "claim", operation, hostInstanceId: queue.hostInstanceId });
		await hooks.afterClaim?.(queue.entries.find((entry) => sameOperation(entry, operation)));
		const { queue: observed, result } = await contactHosted(queue, {
			type, operationId: operation.requestId, runId: operation.runId, instanceId: queue.hostInstanceId,
			...(type === "submit" && { text: operation.payload.prompt }),
		});
		let state = "outcome_unknown";
		let code = "handoff_unverified";
		if (result?.operationId === operation.requestId && result.runId === operation.runId) {
			code = result.code;
			if (type === "submit" && code === "submitted") state = "submitted";
			if (type === "submit" && ["session_busy", "pending_messages", "not_ready"].includes(code)) state = "queued";
			if (type === "abort" && ["abort_requested", "stale_run", "stale_host", "run_not_active"].includes(code)) state = "settled";
		}
		return changeQueue(observed, { type: "result", operation, state, code });
	}

	async function verifyHostLoss(sessionId, host, queue) {
		if (host.viewId !== sessionId || !["alive", "stopping", "exited", "failed"].includes(host.state)) return false;
		const spawned = queue.hostProcesses?.find((entry) => entry.hostInstanceId === host.instanceId);
		if (!spawned?.runner || !spawned?.child) return false;
		const runnerPid = spawned.runner.pid;
		const childPid = spawned.child.pid;
		if (!await spawnedProcessDead(spawned.runner) || !await spawnedProcessDead(spawned.child)) return false;
		const terminal = host.state === "exited" || host.state === "failed";
		if (terminal) return true;
		let verified = false;
		updateOwnedHost(root, sessionId, host.instanceId, (current) => {
			if (!sameHostProcesses(current, host) || current.state !== host.state || isAlive(runnerPid) || isAlive(childPid)) return current;
			verified = true;
			return { ...current, state: "failed", endedAt: now(), error: "Remote runner and Pi child exited" };
		});
		if (verified) appendDiagnostic(root, sessionId, {
			source: "service", code: "remote_host_lost", message: "Verified remote runner and Pi child exits",
			details: { hostInstanceId: host.instanceId, runnerPid, childPid },
		});
		return verified;
	}

	async function replaceHost(queue) {
		const { sessionId } = queue;
		if (archiveBlock(sessionId)) return queue;
		if (!queue.replacementHostId) queue = changeQueue(queue, { type: "plan_replacement", hostInstanceId: randomUUID() });
		const { replacementHostId } = queue;
		const host = readHost(root, sessionId);
		if (host?.instanceId !== replacementHostId) {
			const lock = tryAcquireOwnedViewLock(root, sessionId, "host-start", { identity: currentProcessIdentity() });
			if (!lock.acquired) return queue;
			try {
				const current = readHost(root, sessionId);
				const file = hostPath(root, sessionId);
				if (current) {
					if (current.instanceId !== queue.hostInstanceId || !["failed", "exited"].includes(current.state)
						|| !await verifyHostLoss(sessionId, current, queue)) return queue;
					const confirmed = readHost(root, sessionId);
					if (!sameHostProcesses(confirmed, current) || confirmed.state !== current.state) return queue;
					renameSync(file, `${file}.${queue.hostInstanceId}.terminal`);
				} else if (existsSync(file) || !existsSync(`${file}.${queue.hostInstanceId}.terminal`)) {
					return queue;
				}
			} finally {
				lock.lease.release();
			}
			queue = changeQueue(queue, { type: "expect_host", hostInstanceId: replacementHostId });
			const launch = await service.launchReservedHost(sessionId, replacementHostId);
			if (!launch.ok) return changeQueue(queue, { type: "expected_host_unverified", code: "host_unverified" });
		}
		queue = changeQueue(queue, { type: "expect_host", hostInstanceId: replacementHostId });
		const launchedHost = readHost(root, sessionId);
		if (launchedHost?.instanceId === replacementHostId) queue = rememberHostProcesses(queue, launchedHost);
		const status = await waitForHost({ sessionId, hostInstanceId: replacementHostId });
		return changeQueue(queue, status === "ready"
			? { type: "bind_host", hostInstanceId: replacementHostId }
			: { type: "expected_host_unverified", code: "host_unverified" });
	}

	function isArchivePending(sessionId) {
		if (isHostUnified) {
			return Boolean(archiveBlock(sessionId) || readMeta(root, sessionId)?.archived);
		}
		return Boolean(archiveBlock(sessionId));
	}

	function resolveAttachTargetSync(sessionId) {
		const meta = readMeta(root, sessionId);
		const host = readHost(root, sessionId);
		if (!meta || meta.archived || (!isHostUnified && meta.remote?.workerId !== workerId)
			|| !host || host.viewId !== sessionId || !host.instanceId || !host.socketPath
			|| !hostIsLive(host) || isArchivePending(sessionId)) return null;
		return { kind: "pty", socketPath: host.socketPath, instanceId: host.instanceId };
	}

	async function resolveAttachTarget(sessionId) {
		const target = resolveAttachTargetSync(sessionId);
		if (!target) return { kind: "missing" };
		const host = readHost(root, sessionId);
		if (!host || !await verifyLiveIdentity(host)) return { kind: "missing" };
		// A busy Pi can still take terminal input, including answers to questions.
		const probe = await probeHost(target.socketPath, { expectedViewId: sessionId, expectedInstanceId: target.instanceId });
		const current = resolveAttachTargetSync(sessionId);
		if (!probe.ready || current?.instanceId !== target.instanceId || current.socketPath !== target.socketPath
			|| !sameHostProcesses(readHost(root, sessionId), host)) return { kind: "missing" };
		return target;
	}

	function attachChannelHandle(sessionId, target) {
		const local = openLocalAttachChannel({ executor: { resolveAttachTargetSync, isArchivePending }, sessionId, target });
		const channels = attachChannels.get(sessionId) ?? new Set();
		attachChannels.set(sessionId, channels);
		channels.add(local);
		function remove() {
			channels.delete(local);
			if (!channels.size) attachChannels.delete(sessionId);
		}
		return {
			start({ data, close }) { local.start({ data, close(code, reason) { remove(); close(code, reason); } }); },
			write: local.write,
			end: local.end,
			destroy() { remove(); local.destroy(); },
		};
	}

	async function openAttachChannel(sessionId, hostInstanceId) {
		if (isHostUnified) {
			if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
				|| (hostInstanceId !== null && hostInstanceId !== undefined && typeof hostInstanceId !== "string")) {
				throw new ApiProblem(403, "attach_unavailable", "attach_unavailable");
			}
			const meta = readMeta(root, sessionId);
			if (!meta || meta.archived || isArchivePending(sessionId)) {
				throw new ApiProblem(403, "attach_unavailable", "attach_unavailable");
			}
			let target = await resolveAttachTarget(sessionId);
			if (target.kind !== "pty" || (hostInstanceId && target.instanceId !== hostInstanceId)) {
				if (typeof service?.resolveAttachTarget !== "function") {
					throw new ApiProblem(503, "attach_unavailable", "attach_unavailable");
				}
				const resolved = await service.resolveAttachTarget(sessionId, { timeoutMs: attachWakeTimeoutMs });
				if (isArchivePending(sessionId)) {
					throw new ApiProblem(403, "attach_unavailable", "attach_unavailable");
				}
				if (resolved?.kind !== "pty" || !resolved.socketPath || !resolved.instanceId) {
					throw new ApiProblem(503, "attach_unavailable", "attach_unavailable");
				}
				target = await resolveAttachTarget(sessionId);
				if (target.kind !== "pty" || target.instanceId !== resolved.instanceId || target.socketPath !== resolved.socketPath) {
					throw new ApiProblem(503, "attach_unavailable", "attach_unavailable");
				}
				syncHostSessionSnapshot(sessionId, { force: true });
			}
			return attachChannelHandle(sessionId, target);
		}
		if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || typeof hostInstanceId !== "string") {
			throw new ApiProblem(403, "attach_unavailable", "attach_unavailable");
		}
		const target = await resolveAttachTarget(sessionId);
		if (target.instanceId !== hostInstanceId || readQueue(sessionId).hostInstanceId !== hostInstanceId
			|| resolveAttachTargetSync(sessionId)?.instanceId !== hostInstanceId) {
			throw new ApiProblem(403, "attach_unavailable", "attach_unavailable");
		}
		return attachChannelHandle(sessionId, target);
	}

	async function prewarmSession(sessionId) {
		if (!isHostUnified) return { ok: true, state: "skipped" };
		if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
			throw new ApiProblem(400, "invalid_session_id", "invalid_session_id");
		}
		const meta = readMeta(root, sessionId);
		if (!meta || meta.archived || isArchivePending(sessionId)) {
			return { ok: false, state: "skipped" };
		}
		const existing = resolveAttachTargetSync(sessionId);
		if (existing?.kind === "pty") {
			return { ok: true, state: "alive" };
		}
		const row = loadRow(root, sessionId);
		if (!row || row.hostActive || row.alive || ["working", "queued", "needs_input"].includes(row.state?.semanticState)) {
			return { ok: true, state: "skipped" };
		}
		if (typeof service?.prewarmHost !== "function") {
			return { ok: true, state: "skipped" };
		}
		if (prewarmingSessions.has(sessionId)) {
			return { ok: true, state: "prewarming" };
		}
		prewarmingSessions.add(sessionId);
		void Promise.resolve(service.prewarmHost(sessionId))
			.then(() => { syncHostSessionSnapshot(sessionId, { force: true }); })
			.catch(() => {})
			.finally(() => { prewarmingSessions.delete(sessionId); });
		return { ok: true, state: "prewarming" };
	}

	async function setSessionState(sessionId, action) {
		if (!isHostUnified) {
			throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
		}
		if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
			throw new ApiProblem(400, "invalid_session_id", "invalid_session_id");
		}
		if (typeof action !== "string" || !SESSION_STATE_ACTIONS.includes(action)) {
			throw new ApiProblem(400, "invalid_payload", "invalid_payload");
		}
		const result = await withQueueLock(sessionId, async () => {
			requireStores();
			const meta = readMeta(root, sessionId);
			if (!meta) throw new ApiProblem(404, "unknown_session", "unknown_session");
			if (isArchivePending(sessionId)) throw problem("session_archiving");
			if (meta.archived) throw problem("session_archived");
			const fn = action === "hold"
				? service?.holdView
				: action === "resume"
					? service?.clearHoldView
					: service?.markCompleted;
			if (typeof fn !== "function") {
				throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
			}
			const res = await fn(sessionId);
			if (!res?.ok) throw mapServiceStateError(res);
			const current = syncHostSessionSnapshot(sessionId, { force: true });
			return {
				ok: true,
				state: current?.snapshot?.state ?? null,
				cursor: current?.cursor ?? null,
				snapshot: current?.snapshot ?? null,
			};
		});
		if (!result) throw problem("session_busy");
		return result;
	}

	return {
		ensureReservedSession, receiptFor, reconcileReservedViews, prepareOperation, enqueueOperation,
		prepareArchive, beginArchive, reconcileArchive, archiveEvidence,
		publishArchiveTerminal(receipt) {
			if (isHostUnified) {
				syncHostSessionSnapshot(receipt.sessionId, { force: true });
				return;
			}
			const queue = readQueue(receipt.sessionId);
			publishArchiveTransition(receipt, queue, "archived");
		},
		getSessionSnapshot(sessionId) {
			if (isHostUnified) {
				return syncHostSessionSnapshot(sessionId);
			}
			const current = executorStore.getSessionSnapshot(sessionId);
			if (current?.snapshot.queue && !current.snapshot.projectionVersion) {
				return { ...current, snapshot: projectLegacySnapshot(current.snapshot, readHost(root, sessionId)) };
			}
			return current;
		},
		readEventsAfter(input) {
			if (isHostUnified) {
				syncHostSessionSnapshot(input.sessionId);
				return executorStore.readEventsAfter({ ...input, limit: 32 });
			}
			// Bound the IPC reply as well as each SSE frame. The next poll resumes
			// from the last event actually written, including after backpressure.
			const replay = executorStore.readEventsAfter({ ...input, limit: 32 });
			return { ...replay, events: replay.events.map((event) => event.payload.queue && !event.payload.projectionVersion
				? { ...event, payload: projectLegacySnapshot(event.payload) } : event) };
		},
		listSessions, readTranscript, resolveAllowedRepo, resolveAllowedDir, hostLaunchContext, listHostDirs, prewarmSession, setSessionState, recoverOperations, observations, openAttachChannel,
		warmLaunchContext: () => (isHostUnified && typeof launchContextProvider?.warm === "function" ? launchContextProvider.warm() : Promise.resolve(null)),
		hostedObservations: (sessionId) => readQueue(sessionId).observations ?? executorStore.listHostedObservations(generation, sessionId),
		resolveAttachTarget, resolveAttachTargetSync, isArchivePending, setAttachCloser,
	};
}

function progressSnapshot(queue, { generation, archive, latestAssistantPreview, latestObservation, toolActivity }, host) {
	const active = activeRun(queue);
	const queued = queue.entries.filter(({ kind, state }) => kind === "follow_up" && state === "queued");
	const recoveryRequired = requiresRecovery(queue);
	const hostActive = !queue.interrupted && !queue.archiveFence && host?.viewId === queue.sessionId
		&& (host.instanceId === queue.hostInstanceId || host.instanceId === queue.expectedHostInstanceId)
		&& ["starting", "alive", "stopping"].includes(host.state);
	const hostAlive = hostActive && hostIsLive(host) && [[host.runnerPid, host.runnerIdentity], [host.childPid, host.childIdentity]]
		.every(([pid, identity]) => !identity || (identity.pid === pid && (!identity.startToken || captureStartToken(pid) === identity.startToken)));
	const entry = ({ kind, state, requestId, runId, hostInstanceId, code }) => ({
		kind: progressText(kind), state: progressText(state), requestId: progressText(requestId), runId: progressText(runId),
		hostInstanceId: progressText(hostInstanceId), code: progressText(code),
	});
	return {
		projectionVersion: 1, generation: progressText(generation), sessionId: queue.sessionId,
		activeRun: active ? entry(active) : null, hostAlive, hostActive,
		queue: {
			hostInstanceId: progressText(queue.hostInstanceId), recoveryRequired, interrupted: queue.interrupted,
			needsAnswer: queue.dialogIds.length > 0,
			queuedFollowUpCount: queued.length, lastQueuedPreview: progressText(queued.at(-1)?.payload?.prompt, 120),
			entries: queue.entries.slice(-16).map(entry),
		},
		...(archive && { archive: { state: progressText(archive.state), requestId: progressText(archive.requestId) } }),
		latestAssistantPreview: progressText(latestAssistantPreview, 240), toolActivity: progressText(toolActivity),
		latestObservation: latestObservation ?? null,
	};
}

function progressText(value, limit = 128) {
	return typeof value === "string" ? truncate(sanitizeTerminalText(value), limit) : null;
}

function summarizeObservation({ kind, runId, hostInstanceId, payload }) {
	return {
		kind: progressText(kind), runId: progressText(runId), hostInstanceId: progressText(hostInstanceId),
		...(typeof payload?.toolName === "string" && { toolName: progressText(payload.toolName) }),
		...(kind === "agent_settled" && { aborted: payload?.aborted === true }),
	};
}

function projectLegacySnapshot(snapshot, host) {
	const observation = snapshot.queue.observations?.at(-1);
	const toolActivity = snapshot.queue.observations?.findLast(({ kind }) => kind === "tool_execution_start")?.payload?.toolName;
	return progressSnapshot(snapshot.queue, { ...snapshot, toolActivity, latestObservation: observation && summarizeObservation(observation) }, host);
}

function readBoundedSessionView(sessionFile) {
	if (!sessionFile || !existsSync(sessionFile)) return { header: null, items: [], error: "Session file not created yet." };
	try {
		const size = statSync(sessionFile).size;
		const length = Math.min(size, MAX_TRANSCRIPT_READ_BYTES);
		let text;
		if (length === size) {
			text = readFileSync(sessionFile, "utf8");
		} else {
			const descriptor = openSync(sessionFile, "r");
			try {
				const buffer = Buffer.allocUnsafe(length);
				const bytesRead = readSync(descriptor, buffer, 0, length, size - length);
				text = buffer.subarray(0, bytesRead).toString("utf8");
			} finally {
				closeSync(descriptor);
			}
			const firstNewline = text.indexOf("\n");
			text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
		}
		return { ...parseSessionText(text), truncated: length !== size };
	} catch (error) {
		return { header: null, items: [], error: `Couldn't read session: ${error instanceof Error ? error.message : String(error)}` };
	}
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

function problem(code) {
	return new ApiProblem(409, code, code);
}

/** Map a local service state-command failure onto a stable remote ApiProblem. */
export function mapServiceStateError(res) {
	const message = typeof res?.error === "string" ? res.error : "";
	if (/active run|busy/i.test(message)) {
		return new ApiProblem(409, "session_busy", "session_busy");
	}
	if (/unknown session|not found/i.test(message)) {
		return new ApiProblem(404, "unknown_session", "unknown_session");
	}
	return new ApiProblem(503, "state_command_failed", "state_command_failed");
}

function fileAbsent(path) {
	try {
		lstatSync(path);
		return false;
	} catch (error) {
		return /** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT";
	}
}

function spawnedProcess(host, role) {
	const identity = host[`${role}Identity`];
	const pid = host[`${role}Pid`] ?? identity?.pid;
	if (!Number.isSafeInteger(pid) || pid <= 0 || (identity && identity.pid !== pid)) return null;
	return { pid, startToken: identity?.startToken ?? null };
}

async function spawnedProcessDead(identity) {
	if (!Number.isSafeInteger(identity?.pid) || identity.pid <= 0) return false;
	if (!isAlive(identity.pid)) return true;
	if (!identity.startToken) return false;
	const currentToken = await readProcessStartToken(identity.pid);
	return currentToken != null && currentToken !== identity.startToken;
}

function matchesRetainedProcesses(host, processes) {
	return host?.instanceId === processes.hostInstanceId && ["runner", "child"].every((role) => {
		const identity = host[`${role}Identity`];
		const pid = host[`${role}Pid`] ?? identity?.pid;
		const retained = processes[role];
		return (pid == null || pid === retained.pid) && (!identity || identity.pid === retained.pid)
			&& (!identity?.startToken || !retained.startToken || identity.startToken === retained.startToken);
	});
}

function sameHostProcesses(current, expected) {
	return current?.viewId === expected.viewId && current.instanceId === expected.instanceId
		&& ["runner", "child"].every((role) => current[`${role}Pid`] === expected[`${role}Pid`]
			&& current[`${role}Identity`]?.pid === expected[`${role}Identity`]?.pid
			&& current[`${role}Identity`]?.startToken === expected[`${role}Identity`]?.startToken);
}

async function verifyLiveIdentity(host) {
	for (const [pid, identity] of [[host.runnerPid, host.runnerIdentity], [host.childPid, host.childIdentity]]) {
		if (identity && (identity.pid !== pid || (identity.startToken && await readProcessStartToken(pid) !== identity.startToken))) return false;
	}
	return true;
}

/** Read retained observations before returning a probe result or handing work to Pi. */
function exchangeHostedControl({ viewId, instanceId, endpointPath, timeoutMs, command, onObservation }) {
	return new Promise((resolve, reject) => {
		const socket = createConnection(endpointPath);
		const decoder = new StringDecoder("utf8");
		const timer = setTimeout(() => finish(), timeoutMs);
		let buffer = "";
		let hellos = 0;
		let hello;
		let finished = false;
		const send = (message) => socket.write(`${JSON.stringify(message)}\n`);
		const bind = () => send({ type: "hello", instanceId });
		function finish(result, error) {
			if (finished) return;
			finished = true;
			clearTimeout(timer);
			socket.destroy();
			if (error) reject(error);
			else resolve({ hello, result });
		}
		socket.once("error", () => finish());
		socket.once("close", () => finish());
		socket.once("connect", bind);
		socket.on("data", (chunk) => {
			buffer += decoder.write(chunk);
			while (!finished) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) {
					if (buffer.length > 1024 * 1024) finish();
					return;
				}
				let message;
				try {
					message = JSON.parse(buffer.slice(0, newline));
				} catch {
					return finish();
				}
				buffer = buffer.slice(newline + 1);
				if (message?.type === "hello") {
					if (message.viewId !== viewId || message.instanceId !== instanceId) return finish();
					hellos += 1;
					if (hellos === 1) continue; // Initial greeting precedes the bound hello.
					if (hellos === 2) {
						if (command) send(command);
						else bind(); // Its reply arrives after the first hello's replay.
					} else {
						hello = message;
						finish();
					}
				} else if (message?.type === "observation" && hellos >= 2) {
					try {
						if (onObservation(message) === true) send({ type: "ack", observationId: message.observationId });
					} catch (error) {
						finish(null, error);
					}
				} else if (message?.type === "result" && (message.operationId === command?.operationId
					|| (message.code === "stale_host" && hellos === 1))) {
					finish(message);
				}
			}
		});
	});
}
