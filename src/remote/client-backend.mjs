import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import https from "node:https";

/** Dashboard-facing HTTPS client for one authorized worker. */
export function createRemoteBackend({ baseUrl, certificate, ca, cacheDir, workerIdFallback = null }) {
	if (!baseUrl || !certificate || !cacheDir) throw new TypeError("baseUrl, certificate, and cacheDir are required");
	const url = new URL(baseUrl);
	if (url.protocol !== "https:") throw new TypeError("remote backend requires HTTPS");
	mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	const snapshotPath = join(cacheDir, "sessions.json");
	const mutationPath = join(cacheDir, "mutations.json");
	const agent = new https.Agent({ cert: certificate.cert ?? certificate, key: certificate.key, ca, rejectUnauthorized: true, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });
	const workerCache = readJson(join(cacheDir, "worker.json"), {});
	let generation = workerCache.generation ?? null;
	let workerId = workerCache.workerId || workerIdFallback;
	let connected = false;
	let snapshots = readJson(snapshotPath, {});
	let mutations = readJson(mutationPath, []);
	let workspacesCache = [];
	let refreshing = null;
	let closed = false;
	const streams = new Map();
	const sending = new Set();
	const retryTimers = new Set();

	function save() {
		if (closed) return;
		writeFileSync(snapshotPath, JSON.stringify(snapshots), { mode: 0o600 });
		writeFileSync(mutationPath, JSON.stringify(mutations), { mode: 0o600 });
	}
	function request(method, path, body, headers = {}) {
		return new Promise((resolve, reject) => {
			const req = https.request(new URL(path, url), { method, agent, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (res) => {
				const chunks = [];
				res.on("data", (chunk) => chunks.push(chunk));
				res.on("end", () => {
					let result;
					try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { result = {}; }
					if (res.statusCode < 200 || res.statusCode >= 300) {
						const error = new Error(result.code ?? `remote_http_${res.statusCode}`);
						error.status = res.statusCode;
						error.code = result.code;
						reject(error);
					} else resolve(result);
				});
			});
			req.on("error", reject);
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
			if (generation && generation !== result.generation) {
				for (const id of streams.keys()) closeStream(id);
				snapshots = {};
				for (const mutation of mutations) { mutation.notice = "recovery_required"; mutation.payload = null; }
				save();
			}
			generation = result.generation;
			writeFileSync(join(cacheDir, "worker.json"), JSON.stringify({ generation, workerId }), { mode: 0o600 });
			workspacesCache = result.workspaces ?? [];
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
					mutation.notice = error.code === "needs_answer" ? "needs_answer" : error.code === "recovery_required" || error.code === "stale_worker_generation" ? "recovery_required" : error.code === "outcome_unknown" || error.status === undefined ? "outcome_unknown" : "rejected";
					save();
				}
			}
			save();
			const list = await request("GET", "/v1/sessions?includeArchived=true");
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
			// Only the complete authorized catalog can evict an archived row.
			for (const id of Object.keys(snapshots)) if (!seen.has(id)) { delete snapshots[id]; closeStream(id); }
			connected = true;
			save();
		} catch (error) {
			connected = false;
			for (const entry of Object.values(snapshots)) entry.stale = true;
			save();
		}
		return cachedRows();
	}
	function cachedRows() {
		return Object.entries(snapshots).map(([id, entry]) => toRow(entry, workerId, id));
	}
	function ensureStream(id) {
		if (streams.has(id)) return;
		const entry = snapshots[id];
		let path = `/v1/sessions/${encodeURIComponent(id)}/events`;
		if (entry?.cursor) path += `?after=${encodeURIComponent(entry.cursor)}`;
		const req = https.get(new URL(path, url), { agent, headers: entry?.cursor ? { "Last-Event-ID": entry.cursor } : {} });
		const stream = { req, response: null, buffer: "", closed: false, retryTimer: null, lost: false };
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
		req.on("socket", (socket) => socket.once("close", lost));
		req.on("response", (res) => {
			stream.response = res;
			res.socket?.once("close", lost);
			if (res.statusCode !== 200) { lost(); return; }
			res.setEncoding("utf8");
			res.on("aborted", lost);
			res.on("end", lost);
			res.on("close", lost);
			res.on("data", (chunk) => {
				stream.buffer += chunk;
				for (let end; (end = stream.buffer.indexOf("\n\n")) >= 0;) {
					const frame = stream.buffer.slice(0, end); stream.buffer = stream.buffer.slice(end + 2);
					const event = frame.split("\n").find((line) => line.startsWith("event: "))?.slice(7);
					const dataLine = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
					if (!dataLine || !["snapshot", "session_updated"].includes(event)) continue;
					try { const data = JSON.parse(dataLine); const current = snapshots[id] ?? { snapshot: {} }; current.snapshot = data.snapshot; current.cursor = data.cursor ?? null; current.stale = false; snapshots[id] = current; connected = true; save(); } catch {}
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
	function closeStream(id) { const stream = streams.get(id); if (!stream) return; stream.closed = true; clearTimeout(stream.retryTimer); retryTimers.delete(stream.retryTimer); streams.delete(id); stream.response?.destroy(); stream.req.destroy(); }
	function applyReceipt(mutation, receipt) {
		const outcome = receiptOutcome(receipt.state);
		mutation.payload = null;
		if (outcome.pending) mutation.notice = outcome.pending;
		else mutations = mutations.filter((item) => item.requestId !== mutation.requestId);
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
		const mutation = { requestId, generation, kind, sessionId: id, payload, notice: null };
		mutations.push(mutation);
		sending.add(requestId);
		save();
		try {
			const receipt = await sendMutation(mutation);
			const outcome = applyReceipt(mutation, receipt);
			if (outcome.error) return { ok: false, error: outcome.error, receipt };
			if (kind === "create" && receipt.sessionId) return { ok: true, viewId: receipt.sessionId, receipt };
			if (outcome.pending && kind === "follow_up") return { ok: true, queued: true, receipt };
			if (outcome.observed && kind !== "archive") return { ok: true, sent: true, receipt };
			return { ok: true, receipt };
		} catch (error) {
			mutation.notice = error.code === "needs_answer" ? "needs_answer" : error.code === "recovery_required" || error.code === "stale_worker_generation" ? "recovery_required" : error.code === "outcome_unknown" || error.status === undefined ? "outcome_unknown" : "rejected";
			mutation.payload = null;
			save();
			return { ok: false, error: mutation.notice };
		} finally {
			sending.delete(requestId);
		}
	}
	return {
		rows: () => { void refresh(); return cachedRows(); },
		workspaces: async () => { await refresh(); return workspacesCache; },
		dispatch: async (text, opts = {}) => {
			if (!generation) await refresh();
			if (!opts.workspaceId) return { ok: false, error: "Select a workspace" };
			return mutate("create", null, { workspaceId: opts.workspaceId, prompt: text });
		},
		reply: (id, text) => mutate("follow_up", id, { prompt: text }),
		stop: (id, expectedRunId) => {
			const entry = snapshots[id];
			const runId = expectedRunId ?? (entry && toRow(entry, workerId, id).state.currentRunId);
			return runId ? mutate("stop", id, { runId }) : Promise.resolve({ ok: false, error: "No active remote run to stop" });
		},
		archive: (id) => mutate("archive", id, {}),
		transcript: async (id) => {
			const { entries, truncated } = await request("GET", `/v1/sessions/${encodeURIComponent(id)}/transcript`);
			return {
				header: null, error: null, truncated: truncated === true,
				items: (entries ?? []).map(({ id, role, text, timestamp }) => ({ id, role, text, timestamp, label: role === "user" ? "you" : "agent", entryType: "message" })),
			};
		},
		attachTarget: async (id) => {
			const target = await request("GET", `/v1/sessions/${encodeURIComponent(id)}`);
			return { url: new URL(`/v1/sessions/${encodeURIComponent(id)}/attach`, url).toString(), workerId, sessionId: id, workspaceId: target.session.workspaceId, generation };
		},
		attachTls: () => ({ cert: certificate.cert ?? certificate, key: certificate.key, ca, rejectUnauthorized: true, servername: url.hostname }),
		refresh,
		isConnected: () => connected,
		unresolvedOperations: () => mutations.map(({ requestId, kind, sessionId, notice, generation }) => ({ requestId, kind, sessionId, notice, generation })),
		async close() { closed = true; for (const timer of retryTimers) clearTimeout(timer); retryTimers.clear(); for (const id of [...streams.keys()]) closeStream(id); agent.destroy(); if (refreshing) await refreshing.catch(() => {}); },
	};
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

function toRow(entry, workerId, id) {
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
		: needsAnswer ? "needs_input" : active ? "working" : queuedCount ? "queued" : stateName;
	const currentRunId = archived ? null : active?.runId ?? snapshot.currentRunId ?? snapshot.runId ?? state.currentRunId ?? state.runId ?? null;
	const toolEvent = (queue.observations ?? []).findLast((event) => event.kind === "tool_execution_start");
	const toolActivity = snapshot.toolActivity ?? state.toolActivity ?? active?.toolActivity ?? snapshot.latestObservation?.toolName ?? toolEvent?.payload?.toolName ?? null;
	const latestAssistantPreview = snapshot.latestAssistantPreview ?? catalog?.latestAssistantPreview;
	const workspaceId = catalog?.workspaceId ?? snapshot.workspaceId;
	return {
		meta: { id, name: catalog?.name ?? snapshot.name ?? id, archived, remote: { workerId, workspaceId }, sessionFile: "", repoCwd: workspaceId ?? "" },
		state: { ...state, semanticState, summary: (archived ? ["Archived", latestAssistantPreview].filter(Boolean).join(" · ")
			: queue.interrupted ? "Interrupted" : latestAssistantPreview ?? state.summary ?? semanticState) ?? "", toolActivity, queue,
			followUps: { ...state.followUps, queuedCount, lastQueuedPreview: queue.lastQueuedPreview ?? queued.at(-1)?.payload?.prompt?.slice(0, 120) ?? null },
			queuedFollowUpCount: queuedCount, currentRunId, hostInstanceId: active?.hostInstanceId ?? queue.hostInstanceId ?? null,
			lastAgentActivityAt: snapshot.updatedAt ?? state.lastAgentActivityAt ?? null },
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
function readJson(path, fallback) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } }
