import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import https from "node:https";
import { sanitizeTerminalText } from "./protocol.mjs";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_MUTATION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_MUTATIONS = 64;
const UNRESOLVED_HTTP_CODES = new Set(["needs_answer", "recovery_required", "stale_worker_generation", "outcome_unknown"]);

/** Dashboard-facing HTTPS client for one authorized worker. */
export function createRemoteBackend({
	baseUrl,
	certificate,
	ca,
	cacheDir,
	workerIdFallback = null,
	remoteLabel = null,
	requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
	streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	mutationTtlMs = DEFAULT_MUTATION_TTL_MS,
	maxMutations = DEFAULT_MAX_MUTATIONS,
	now = Date.now,
}) {
	if (!baseUrl || !certificate || !cacheDir) throw new TypeError("baseUrl, certificate, and cacheDir are required");
	const url = new URL(baseUrl);
	if (url.protocol !== "https:") throw new TypeError("remote backend requires HTTPS");
	mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	const snapshotPath = join(cacheDir, "sessions.json");
	const mutationPath = join(cacheDir, "mutations.json");
	const agent = new https.Agent({
		cert: certificate.cert ?? certificate,
		key: certificate.key,
		ca,
		rejectUnauthorized: true,
		minVersion: "TLSv1.3",
		maxVersion: "TLSv1.3",
		keepAlive: true,
	});
	const workerCache = readJson(join(cacheDir, "worker.json"), {});
	let generation = workerCache.generation ?? null;
	let workerId = workerCache.workerId || workerIdFallback;
	let workerMode = typeof workerCache.mode === "string" && workerCache.mode ? workerCache.mode : null;
	let workerHostAccess = workerCache.hostAccess === true;
	const remoteHostLabel = typeof remoteLabel === "string" && remoteLabel.trim()
		? sanitizeTerminalText(remoteLabel).trim().slice(0, 32) || null
		: null;
	let prewarmSupported = true;
	let hostContextSupported = true;
	let connected = false;
	let lastError = null;
	let snapshots = readJson(snapshotPath, {});
	let mutations = readJson(mutationPath, []);
	let workspacesCache = [];
	let refreshing = null;
	let closed = false;
	const streams = new Map();
	const sending = new Set();
	const retryTimers = new Set();

	function pruneMutations() {
		const cutoff = now() - mutationTtlMs;
		mutations = mutations.filter((item) => !Number.isFinite(item.createdAt) || item.createdAt >= cutoff);
		if (mutations.length > maxMutations) mutations = mutations.slice(-maxMutations);
	}
	function removeMutation(requestId) {
		mutations = mutations.filter((item) => item.requestId !== requestId);
	}
	pruneMutations();

	function save() {
		if (closed) return;
		pruneMutations();
		try {
			writeFileSync(snapshotPath, JSON.stringify(snapshots), { mode: 0o600 });
			writeFileSync(mutationPath, JSON.stringify(mutations), { mode: 0o600 });
		} catch {
			/* best-effort local cache persistence; never crash the extension host */
		}
	}
	function request(method, path, body, headers = {}) {
		return new Promise((resolve, reject) => {
			let settled = false;
			let timer = null;
			const finish = (fn, value) => {
				if (settled) return;
				settled = true;
				if (timer !== null) clearTimeout(timer);
				fn(value);
			};
			const timeoutError = () => {
				const error = new Error("remote_request_timeout");
				error.code = "remote_request_timeout";
				return error;
			};
			const req = https.request(new URL(path, url), {
				method,
				agent,
				timeout: requestTimeoutMs,
				headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
			}, (res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("error", (error) => finish(reject, error));
				res.on("aborted", () => finish(reject, new Error("remote_response_aborted")));
				res.on("end", () => {
					let result;
					try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { result = {}; }
					if (res.statusCode < 200 || res.statusCode >= 300) {
						const error = new Error(result.code ?? `remote_http_${res.statusCode}`);
						error.status = res.statusCode;
						error.code = result.code;
						finish(reject, error);
					} else finish(resolve, result);
				});
			});
			req.on("timeout", () => req.destroy(timeoutError()));
			req.on("error", (error) => finish(reject, error));
			if (Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0) {
				timer = setTimeout(() => req.destroy(timeoutError()), requestTimeoutMs);
				timer.unref?.();
			}
			if (body !== undefined) req.write(JSON.stringify(body));
			req.end();
		});
	}
	async function refresh() {
		if (refreshing) return refreshing;
		refreshing = refreshNow().finally(() => { refreshing = null; });
		return refreshing;
	}
	async function refreshNow() {
		try {
			const result = await request("GET", "/v1/workspaces");
			if (typeof result.workerId === "string" && result.workerId) workerId = result.workerId;
			workerMode = typeof result.mode === "string" && result.mode ? result.mode : null;
			workerHostAccess = workerMode === "host-unified" && result.hostAccess === true;
			if (generation && generation !== result.generation) {
				for (const id of streams.keys()) closeStream(id);
				snapshots = {};
				for (const mutation of mutations) { mutation.notice = "recovery_required"; mutation.payload = null; }
				save();
			}
			generation = result.generation;
			writeFileSync(
				join(cacheDir, "worker.json"),
				JSON.stringify({
					generation,
					workerId,
					...(workerMode ? { mode: workerMode } : {}),
					...(workerHostAccess ? { hostAccess: true } : {}),
				}),
				{ mode: 0o600 },
			);
			workspacesCache = result.workspaces ?? [];
			pruneMutations();
			for (const mutation of [...mutations]) {
				if (sending.has(mutation.requestId)) continue;
				if (mutation.generation !== generation) {
					mutation.notice = "recovery_required";
					mutation.payload = null;
					save();
					continue;
				}
				try {
					if (mutation.payload === null) {
						const receipt = await request("GET", `/v1/operations/${encodeURIComponent(mutation.requestId)}`, undefined, { "Board-Worker-Generation": generation });
						applyReceipt(mutation, receipt);
						continue;
					}
					const receipt = await sendMutation(mutation);
					applyReceipt(mutation, receipt);
				} catch (error) {
					if (isTerminalRejection(error, mutation.payload === null)) {
						removeMutation(mutation.requestId);
					} else {
						mutation.notice = mutationErrorNotice(error);
					}
					save();
				}
			}
			save();
			const includeArchived = workerMode !== "host-unified";
			const list = await request("GET", includeArchived ? "/v1/sessions?includeArchived=true" : "/v1/sessions");
			const seen = new Set();
			for (const session of list.sessions ?? []) {
				const id = session.sessionId;
				seen.add(id);
				const entry = snapshots[id] ?? { snapshot: {}, cursor: null, stale: false };
				entry.catalog = session;
				snapshots[id] = entry;
				if (isArchived(entry)) { entry.stale = false; closeStream(id); }
				else ensureStream(id);
			}
			// Only the complete authorized catalog can evict a removed or archived row.
			for (const id of Object.keys(snapshots)) if (!seen.has(id)) { delete snapshots[id]; closeStream(id); }
			connected = true;
			lastError = null;
			save();
		} catch (error) {
			connected = false;
			lastError = formatRefreshError(error, now());
			for (const entry of Object.values(snapshots)) entry.stale = true;
			save();
		}
		return cachedRows();
	}
	function cachedRows() {
		return Object.entries(snapshots).map(([id, entry]) => toRow(entry, workerId, id, remoteHostLabel));
	}
	function ensureStream(id) {
		if (streams.has(id)) return;
		const entry = snapshots[id];
		const resumeCursor = entry?.cursor ?? null;
		let path = `/v1/sessions/${encodeURIComponent(id)}/events`;
		if (resumeCursor) path += `?after=${encodeURIComponent(resumeCursor)}`;
		const req = https.get(new URL(path, url), { agent, headers: resumeCursor ? { "Last-Event-ID": resumeCursor } : {} });
		const stream = { req, response: null, buffer: "", closed: false, retryTimer: null, idleTimer: null, lost: false };
		streams.set(id, stream);
		const lost = () => {
			if (stream.closed || stream.lost || closed) return;
			stream.lost = true;
			if (snapshots[id]) snapshots[id].stale = true;
			connected = false;
			save();
			closeStream(id);
			scheduleReconnect(id, stream);
		};
		const armIdleTimer = () => {
			if (stream.idleTimer) clearTimeout(stream.idleTimer);
			if (!Number.isFinite(streamIdleTimeoutMs) || streamIdleTimeoutMs <= 0) return;
			stream.idleTimer = setTimeout(lost, streamIdleTimeoutMs);
			stream.idleTimer.unref?.();
		};
		armIdleTimer();
		req.on("socket", (socket) => socket.once("close", lost));
		req.on("response", (res) => {
			stream.response = res;
			res.socket?.once("close", lost);
			if (res.statusCode !== 200) { lost(); return; }
			armIdleTimer();
			res.setEncoding("utf8");
			res.on("aborted", lost);
			res.on("end", lost);
			res.on("close", lost);
			res.on("data", (chunk) => {
				armIdleTimer();
				stream.buffer += chunk;
				for (let end; (end = stream.buffer.indexOf("\n\n")) >= 0;) {
					const frame = stream.buffer.slice(0, end); stream.buffer = stream.buffer.slice(end + 2);
					const lines = frame.split("\n").map((line) => line.replace(/\r$/, ""));
					if (lines.length > 0 && lines.every((line) => line.startsWith(":"))) {
						// A comment frame (e.g. `: heartbeat`) on a resumed stream confirms the
						// server verified `after=<cursor>` with no newer events; recover stale
						// without advancing cursor (unless a catalog refresh error is active).
						if (!lastError && snapshots[id]?.stale && snapshots[id]?.cursor) {
							snapshots[id].stale = false;
							connected = true;
							save();
						}
						continue;
					}
					const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
					const dataLine = lines.find((line) => line.startsWith("data: "))?.slice(6);
					if (!dataLine || !["snapshot", "session_updated"].includes(event)) continue;
					try {
						const data = JSON.parse(dataLine);
						const current = snapshots[id] ?? { snapshot: {} };
						current.snapshot = data.snapshot;
						current.cursor = data.cursor ?? null;
						current.stale = false;
						snapshots[id] = current;
						if (isArchived(current)) {
							closeStream(id);
							if (workerMode === "host-unified") delete snapshots[id];
						}
						if (!lastError) connected = true;
						save();
					} catch {}
				}
			});
		});
		req.on("error", lost);
	}
	function scheduleReconnect(id, stream) {
		if (closed || stream.retryTimer) return;
		stream.retryTimer = setTimeout(() => { retryTimers.delete(stream.retryTimer); stream.retryTimer = null; if (!closed && snapshots[id] && !isArchived(snapshots[id])) ensureStream(id); }, 1000);
		retryTimers.add(stream.retryTimer);
		stream.retryTimer.unref?.();
	}
	function closeStream(id) { const stream = streams.get(id); if (!stream) return; stream.closed = true; clearTimeout(stream.retryTimer); clearTimeout(stream.idleTimer); retryTimers.delete(stream.retryTimer); streams.delete(id); stream.response?.destroy(); stream.req.destroy(); }
	function applyReceipt(mutation, receipt) {
		const outcome = receiptOutcome(receipt.state);
		mutation.payload = null;
		if (outcome.pending) mutation.notice = outcome.pending;
		else removeMutation(mutation.requestId);
		save();
		return outcome;
	}
	async function sendMutation(mutation) {
		const { requestId, generation: requestGeneration, kind, sessionId, payload } = mutation;
		const path = kind === "create" ? "/v1/sessions" : `/v1/sessions/${encodeURIComponent(sessionId)}/${kind === "follow_up" ? "follow-ups" : kind}`;
		return request("POST", path, payload, { "Idempotency-Key": requestId, "Board-Worker-Generation": requestGeneration ?? "" });
	}
	async function mutate(kind, id, payload) {
		const requestId = randomUUID();
		const mutation = { requestId, generation, kind, sessionId: id, payload, notice: null, createdAt: now() };
		mutations.push(mutation);
		sending.add(requestId);
		save();
		try {
			const receipt = await sendMutation(mutation);
			const outcome = applyReceipt(mutation, receipt);
			if (outcome.error) return { ok: false, error: outcome.error, receipt };
			if (kind === "create" && receipt.sessionId) {
				return {
					ok: true,
					viewId: receipt.sessionId,
					...(workerId ? { rowKey: `remote:${workerId}:${receipt.sessionId}` } : {}),
					receipt,
				};
			}
			if (outcome.pending && kind === "follow_up") return { ok: true, queued: true, receipt };
			if (outcome.observed && kind !== "archive") return { ok: true, sent: true, receipt };
			return { ok: true, receipt };
		} catch (error) {
			const notice = mutationErrorNotice(error);
			if (isTerminalRejection(error, false)) {
				removeMutation(requestId);
			} else {
				mutation.notice = notice;
				mutation.payload = null;
			}
			save();
			return { ok: false, error: notice };
		} finally {
			sending.delete(requestId);
		}
	}
	return {
		rows: () => { void refresh(); return cachedRows(); },
		workspaces: async () => { await refresh(); return workspacesCache; },
		mode: () => workerMode,
		hasHostAccess: () => workerMode === "host-unified" && workerHostAccess === true,
		hostLabel: () => remoteHostLabel ?? workerId ?? null,
		hostLaunchContext: async (cwd) => {
			if (!generation) await refresh();
			if (closed || workerMode !== "host-unified" || !workerHostAccess || !hostContextSupported) {
				return { supported: false, context: null };
			}
			const query = typeof cwd === "string" && cwd.trim() ? `?cwd=${encodeURIComponent(cwd.trim())}` : "";
			try {
				const context = await request("GET", `/v1/host/launch-context${query}`);
				return { supported: true, context };
			} catch (error) {
				if (error?.status === 404 || error?.status === 405 || error?.status === 501) {
					hostContextSupported = false;
					return { supported: false, context: null };
				}
				if (error?.status === 403) {
					return { supported: false, context: null };
				}
				return { supported: true, context: null, error: formatRefreshError(error, now()).message };
			}
		},
		listHostDirs: async (prefix, limit = 12) => {
			if (!generation) await refresh();
			if (closed || workerMode !== "host-unified" || !workerHostAccess || !hostContextSupported) {
				return { supported: false, suggestions: [] };
			}
			const rawPrefix = typeof prefix === "string" ? prefix : "";
			const cappedLimit = Math.min(32, Math.max(1, Number.isInteger(limit) ? limit : 12));
			try {
				const res = await request("GET", `/v1/host/dirs?prefix=${encodeURIComponent(rawPrefix)}&limit=${cappedLimit}`);
				const suggestions = Array.isArray(res?.suggestions)
					? res.suggestions.filter((item) => typeof item === "string" && item.length > 0)
					: [];
				return { supported: true, suggestions };
			} catch (error) {
				if (error?.status === 404 || error?.status === 405 || error?.status === 501) {
					hostContextSupported = false;
					return { supported: false, suggestions: [] };
				}
				return { supported: error?.status !== 403, suggestions: [] };
			}
		},
		dispatch: async (text, opts = {}) => {
			if (!generation) await refresh();
			const prefs = {
				...(typeof opts.model === "string" && opts.model ? { model: opts.model } : {}),
				...(typeof opts.thinkingLevel === "string" && opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
			};
			if (opts.cwd) {
				return mutate("create", null, {
					cwd: opts.cwd,
					prompt: text,
					...(opts.worktree === true ? { worktree: true } : {}),
					...prefs,
				});
			}
			if (opts.repoPath) return mutate("create", null, { repoPath: opts.repoPath, prompt: text, ...prefs });
			if (!opts.workspaceId) return { ok: false, error: "Select a workspace" };
			return mutate("create", null, { workspaceId: opts.workspaceId, prompt: text, ...prefs });
		},
		reply: (id, text) => mutate("follow_up", id, { prompt: text }),
		stop: (id, expectedRunId) => {
			const entry = snapshots[id];
			const runId = expectedRunId ?? (entry && toRow(entry, workerId, id, remoteHostLabel).state.currentRunId);
			return runId ? mutate("stop", id, { runId }) : Promise.resolve({ ok: false, error: "No active remote run to stop" });
		},
		prewarmHost: async (id) => {
			if (closed || !connected || !prewarmSupported || workerMode !== "host-unified") {
				return { ok: false, skipped: true };
			}
			const entry = snapshots[id];
			if (!entry || isArchived(entry)) return { ok: false, skipped: true };
			const row = toRow(entry, workerId, id, remoteHostLabel);
			if (row.hostActive || row.hostAlive || row.alive) return { ok: true, state: "alive" };
			try {
				const res = await request("POST", `/v1/sessions/${encodeURIComponent(id)}/prewarm`, {});
				return { ok: res?.ok !== false, state: res?.state ?? "prewarming" };
			} catch (error) {
				if (error?.status === 404 || error?.status === 405) prewarmSupported = false;
				return { ok: false };
			}
		},
		archive: (id, opts = {}) => mutate("archive", id, opts?.discardQueued === true ? { discardQueued: true } : {}),
		transcript: async (id) => {
			const { entries, truncated } = await request("GET", `/v1/sessions/${encodeURIComponent(id)}/transcript`);
			return {
				header: null, error: null, truncated: truncated === true,
				items: (entries ?? []).map(({ id, role, text, timestamp }) => ({ id, role, text, timestamp, label: role === "user" ? "you" : "agent", entryType: "message" })),
			};
		},
		attachTarget: async (id) => {
			const entry = snapshots[id];
			const cachedWorkspaceId = entry?.snapshot?.workspaceId ?? entry?.catalog?.workspaceId ?? null;
			if (connected && workerId && generation && cachedWorkspaceId && !entry?.stale && !isArchived(entry)) {
				return {
					url: new URL(`/v1/sessions/${encodeURIComponent(id)}/attach`, url).toString(),
					workerId,
					sessionId: id,
					workspaceId: cachedWorkspaceId,
					generation,
					...(remoteHostLabel ? { hostLabel: remoteHostLabel } : {}),
				};
			}
			const target = await request("GET", `/v1/sessions/${encodeURIComponent(id)}`);
			return {
				url: new URL(`/v1/sessions/${encodeURIComponent(id)}/attach`, url).toString(),
				workerId,
				sessionId: id,
				workspaceId: target.session.workspaceId,
				generation,
				...(remoteHostLabel ? { hostLabel: remoteHostLabel } : {}),
			};
		},
		attachTls: () => ({ cert: certificate.cert ?? certificate, key: certificate.key, ca, rejectUnauthorized: true, servername: url.hostname }),
		refresh,
		isConnected: () => connected,
		lastError: () => (lastError ? { ...lastError } : null),
		unresolvedOperations: () => mutations.map(({ requestId, kind, sessionId, notice, generation }) => ({ requestId, kind, sessionId, notice, generation })),
		async close() { closed = true; for (const timer of retryTimers) clearTimeout(timer); retryTimers.clear(); for (const id of [...streams.keys()]) closeStream(id); agent.destroy(); if (refreshing) await refreshing.catch(() => {}); },
	};
}

function formatRefreshError(error, at) {
	const status = Number.isInteger(error?.status) ? error.status : null;
	const rawCode = typeof error?.code === "string" && error.code ? error.code : null;
	const code = rawCode ? sanitizeTerminalText(rawCode).slice(0, 80) : null;
	const message = status !== null
		? (code && code !== `remote_http_${status}` ? `${code} (HTTP ${status})` : `HTTP ${status}`)
		: (code ?? "connection_failed");
	return { code: code ?? (status !== null ? `remote_http_${status}` : "connection_failed"), status, message, at };
}

function mutationErrorNotice(error) {
	if (error.code === "needs_answer") return "needs_answer";
	if (error.code === "recovery_required" || error.code === "stale_worker_generation") return "recovery_required";
	if (error.code === "outcome_unknown" || error.status === undefined || error.status >= 500) return "outcome_unknown";
	return "rejected";
}

function isTerminalRejection(error, isReceiptLookup) {
	if (isReceiptLookup && (error.status === 404 || error.code === "operation_not_found")) return true;
	return Number.isInteger(error.status) && error.status >= 400 && error.status < 500 && !UNRESOLVED_HTTP_CODES.has(error.code);
}

function receiptOutcome(state) {
	switch (state) {
		case "queued": case "running": case "claimed": case "submitted":
			return { pending: "queued" };
		case "archiving":
			return { pending: "archiving" };
		case "observed": case "completed": case "settled": case "archived":
			return { observed: true };
		case "interrupted": case "cancelled": case "rejected":
			return { error: state };
		case "needs_answer": case "recovery_required": case "outcome_unknown":
			return { pending: state, error: state };
		default:
			return { pending: "outcome_unknown", error: "outcome_unknown" };
	}
}

function isArchived({ snapshot, catalog }) {
	return catalog?.state === "archived" || snapshot.archive?.state === "archived" || snapshot.state === "archived";
}

function toRow(entry, workerId, id, hostLabel = null) {
	const { snapshot, catalog, stale } = entry;
	const archived = isArchived(entry);
	const state = snapshot.state && typeof snapshot.state === "object" ? snapshot.state : {};
	const rawState = snapshot.archive?.state ?? (typeof snapshot.state === "string" ? snapshot.state : state.semanticState ?? state.state) ?? catalog?.state;
	const stateName = ({ running: "working", active: "working", current: "idle", archiving: "idle", waiting: "needs_input", error: "failed", done: "completed" })[rawState] ?? rawState;
	const queue = snapshot.queue ?? state.queue ?? {};
	const entries = Array.isArray(queue.entries) ? queue.entries : [];
	const active = Object.hasOwn(snapshot, "activeRun") ? snapshot.activeRun
		: entries.find((item) => item.kind !== "stop" && ["claimed", "submitted"].includes(item.state));
	const queued = entries.filter((item) => item.kind === "follow_up" && item.state === "queued");
	const queuedCount = archived ? 0 : queue.queuedFollowUpCount ?? queued.length;
	const needsAnswer = queue.needsAnswer === true || queue.needsAnswerPrompt === true || (queue.dialogIds?.length ?? 0) > 0;
	const semanticState = archived ? "completed" : queue.recoveryRequired || queue.interrupted ? "failed"
		: needsAnswer ? "needs_input" : active ? "working" : stateName === "holding" ? "holding" : queuedCount ? "queued" : stateName;
	const currentRunId = archived ? null : active?.runId ?? snapshot.currentRunId ?? snapshot.runId ?? state.currentRunId ?? state.runId ?? null;
	const toolEvent = (queue.observations ?? []).findLast((event) => event.kind === "tool_execution_start");
	const toolActivity = snapshot.toolActivity ?? state.toolActivity ?? active?.toolActivity ?? snapshot.latestObservation?.toolName ?? toolEvent?.payload?.toolName ?? null;
	const latestAssistantPreview = snapshot.latestAssistantPreview ?? catalog?.latestAssistantPreview;
	const workspaceId = catalog?.workspaceId ?? snapshot.workspaceId;
	const displayLabel = snapshot.repoDisplayLabel ?? catalog?.repoDisplayLabel ?? workspaceId ?? "";
	const hostCwd = nonEmptyWireString(snapshot.hostCwd) ?? nonEmptyWireString(catalog?.hostCwd) ?? null;
	const hostHomeDir = nonEmptyWireString(snapshot.hostHomeDir) ?? nonEmptyWireString(catalog?.hostHomeDir) ?? null;
	const isUnregisteredHostDir = workspaceId === "host-local" && hostCwd !== null;
	const repoCwd = isUnregisteredHostDir ? hostCwd : displayLabel;
	const cwd = hostCwd ?? displayLabel;
	const worktreeMode = (snapshot.worktreeMode ?? catalog?.worktreeMode) === "worktree" ? "worktree" : undefined;
	const updatedAt = finiteTimestamp(snapshot.updatedAt)
		?? finiteTimestamp(state.lastActivityAt)
		?? finiteTimestamp(state.updatedAt)
		?? finiteTimestamp(catalog?.updatedAt)
		?? finiteTimestamp(catalog?.createdAt);
	const createdAt = finiteTimestamp(snapshot.createdAt)
		?? finiteTimestamp(catalog?.createdAt);
	return {
		meta: {
			id,
			name: catalog?.name ?? snapshot.name ?? id,
			archived,
			remote: {
				workerId,
				workspaceId,
				...(hostLabel ? { hostLabel } : {}),
				...(hostCwd ? { cwd: hostCwd } : {}),
				...(hostHomeDir ? { homeDir: hostHomeDir } : {}),
			},
			sessionFile: "",
			cwd,
			repoCwd,
			...(worktreeMode ? { worktreeMode } : {}),
			...(updatedAt !== null ? { updatedAt } : {}),
			...(createdAt !== null ? { createdAt } : {}),
		},
		state: { ...state, semanticState, summary: (archived ? ["Archived", latestAssistantPreview].filter(Boolean).join(" · ")
			: queue.interrupted ? "Interrupted" : latestAssistantPreview ?? state.summary ?? semanticState) ?? "", toolActivity, queue,
			followUps: { ...state.followUps, queuedCount, lastQueuedPreview: queue.lastQueuedPreview ?? queued.at(-1)?.payload?.prompt?.slice(0, 120) ?? null },
			queuedFollowUpCount: queuedCount, currentRunId, hostInstanceId: active?.hostInstanceId ?? queue.hostInstanceId ?? null,
			lastActivityAt: updatedAt ?? finiteTimestamp(state.lastActivityAt),
			lastAgentActivityAt: updatedAt ?? finiteTimestamp(state.lastAgentActivityAt) },
		alive: !archived && (Object.hasOwn(snapshot, "activeRun") ? Boolean(active && snapshot.hostAlive)
			: snapshot.alive ?? Boolean(active || ["running", "active", "working"].includes(rawState))),
		hostAlive: !archived && snapshot.hostAlive === true,
		hostActive: !archived && (snapshot.hostActive ?? snapshot.hostAlive ?? false),
		hostReady: !archived && snapshot.hostAlive === true,
		host: null,
		stale: stale === true,
		latestAssistantPreview: latestAssistantPreview ?? "",
		toolActivity,
	};
}
function finiteTimestamp(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyWireString(value) {
	if (typeof value !== "string") return null;
	const cleaned = sanitizeTerminalText(value).trim();
	return cleaned || null;
}

function readJson(path, fallback) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } }
