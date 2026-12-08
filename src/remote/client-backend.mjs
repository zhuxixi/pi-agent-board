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
				snapshots = {};
				for (const mutation of mutations) { mutation.notice = "recovery_required"; mutation.payload = null; }
				save();
			}
			generation = result.generation;
			writeFileSync(join(cacheDir, "worker.json"), JSON.stringify({ generation, workerId }), { mode: 0o600 });
			workspacesCache = result.workspaces ?? [];
			for (const mutation of [...mutations]) {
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
			const sessions = [];
			for (const workspace of workspacesCache) {
				const list = await request("GET", `/v1/workspaces/${encodeURIComponent(workspace.workspaceId)}/sessions`);
				sessions.push(...(list.sessions ?? []).map((session) => {
					const saved = snapshots[session.sessionId];
					const snapshot = { ...(saved?.snapshot ?? {}), ...session };
					const row = toRow(snapshot, workerId, false);
					const latest = snapshots[session.sessionId] ?? saved;
					row.stale = latest?.stale === true;
					const authoritative = latest?.eventAuthoritative === true ? latest.snapshot : null;
					snapshots[session.sessionId] = { snapshot: authoritative ?? rowToSnapshot(row), cursor: latest?.cursor ?? null, stale: latest?.stale === true, eventAuthoritative: latest?.eventAuthoritative === true };
					ensureStream(session.sessionId);
					return row;
				}));
			}
			for (const id of Object.keys(snapshots)) if (!sessions.some((row) => row.meta.id === id)) { delete snapshots[id]; closeStream(id); }
			connected = true;
			save();
			return sessions;
		} catch (error) {
			connected = false;
			for (const entry of Object.values(snapshots)) entry.stale = true;
			save();
			return Object.entries(snapshots).map(([id, entry]) => toRow(entry.snapshot, workerId, true, id));
		}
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
					try { const data = JSON.parse(dataLine); const current = snapshots[id] ?? { snapshot: {} }; current.snapshot = data.snapshot; current.cursor = data.cursor ?? null; current.stale = false; current.eventAuthoritative = true; snapshots[id] = current; connected = true; save(); } catch {}
				}
			});
		});
		req.on("error", lost);
	}
	function scheduleReconnect(id, stream) {
		if (closed || stream.retryTimer) return;
		stream.retryTimer = setTimeout(() => { retryTimers.delete(stream.retryTimer); stream.retryTimer = null; if (!closed && snapshots[id]) ensureStream(id); }, 1000);
		retryTimers.add(stream.retryTimer);
		stream.retryTimer.unref?.();
	}
	function closeStream(id) { const stream = streams.get(id); if (!stream) return; stream.closed = true; clearTimeout(stream.retryTimer); retryTimers.delete(stream.retryTimer); streams.delete(id); stream.response?.destroy(); stream.req.destroy(); }
	function applyReceipt(mutation, receipt) {
		if (receipt.state === "needs_answer") mutation.notice = "needs_answer";
		else if (receipt.state === "recovery_required") mutation.notice = "recovery_required";
		else if (receipt.state === "outcome_unknown") mutation.notice = "outcome_unknown";
		else if (["queued", "running"].includes(receipt.state)) mutation.notice = "queued";
		else if (["observed", "completed", "archived", "cancelled", "rejected"].includes(receipt.state)) mutations = mutations.filter((item) => item.requestId !== mutation.requestId);
		mutation.payload = null;
		save();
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
		save();
		try {
			const receipt = await sendMutation(mutation);
			if (["queued", "running", "outcome_unknown", "needs_answer", "recovery_required"].includes(receipt.state)) {
				mutation.payload = null;
				mutation.notice = receipt.state === "running" ? "queued" : receipt.state;
			} else mutations = mutations.filter((item) => item.requestId !== requestId);
			save();
			if (["outcome_unknown", "needs_answer", "recovery_required"].includes(receipt.state)) return { ok: false, error: receipt.state, receipt };
		if (receipt.state === "queued" || receipt.state === "running") return { ok: true, queued: true, receipt };
		if (receipt.state === "observed") return kind === "archive" ? { ok: true, receipt } : { ok: true, sent: true, receipt };
			if (kind === "create" && receipt.sessionId) return { ok: true, viewId: receipt.sessionId, receipt };
			return { ok: true, receipt };
		} catch (error) {
			mutation.notice = error.code === "needs_answer" ? "needs_answer" : error.code === "recovery_required" || error.code === "stale_worker_generation" ? "recovery_required" : error.code === "outcome_unknown" || error.status === undefined ? "outcome_unknown" : "rejected";
			mutation.payload = null;
			save();
			return { ok: false, error: mutation.notice };
		}
	}
	return {
		rows: () => { void refresh(); return Object.entries(snapshots).map(([id, item]) => toRow(item.snapshot, workerId, item.stale === true, id)); },
		workspaces: async () => { await refresh(); return workspacesCache; },
		dispatch: async (text, opts = {}) => {
			if (!generation) await refresh();
			if (!opts.workspaceId) return { ok: false, error: "Select a workspace" };
			return mutate("create", null, { workspaceId: opts.workspaceId, prompt: text });
		},
		reply: (id, text) => mutate("follow_up", id, { prompt: text }),
		stop: (id) => {
			const snapshot = snapshots[id]?.snapshot ?? {};
			const queue = snapshot.queue ?? snapshot.state?.queue ?? {};
			const active = (queue.entries ?? []).find((entry) => entry.kind !== "stop" && ["claimed", "submitted"].includes(entry.state) && entry.runId && entry.hostInstanceId);
			const runId = active?.runId ?? snapshot.currentRunId ?? snapshot.runId ?? snapshot.state?.currentRunId ?? snapshot.state?.runId;
			return mutate("stop", id, { runId });
		},
		archive: (id) => mutate("archive", id, {}),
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

function toRow(snapshot = {}, workerId, stale, fallbackId) {
	const id = snapshot.sessionId ?? fallbackId ?? "unknown";
	const state = snapshot.state && typeof snapshot.state === "object" ? snapshot.state : {};
	const rawState = typeof snapshot.state === "string" ? snapshot.state : state.semanticState ?? state.state;
	const stateName = ({ running: "working", active: "working", current: "idle", waiting: "needs_input", error: "failed", done: "completed" })[rawState] ?? rawState;
	return {
		meta: { id, name: snapshot.name ?? id, remote: { workerId, workspaceId: snapshot.workspaceId }, sessionFile: "", repoCwd: snapshot.workspaceId ?? "" },
		state: projectState(snapshot, state, stateName),
		alive: snapshot.alive ?? ["running", "active", "queued", "working"].includes(typeof snapshot.state === "string" ? snapshot.state : state.state),
		hostAlive: snapshot.hostAlive ?? false,
		hostActive: snapshot.hostAlive ?? false,
		hostReady: snapshot.hostAlive ?? false,
		host: null,
		stale,
		latestAssistantPreview: snapshot.latestAssistantPreview ?? "",
		toolActivity: snapshot.toolActivity ?? state.toolActivity ?? projectState(snapshot, state, stateName).toolActivity ?? null,
	};
}
function projectState(snapshot, state, stateName) {
	const queue = snapshot.queue ?? state.queue ?? {};
	const entries = Array.isArray(queue.entries) ? queue.entries : [];
	const active = entries.find((entry) => entry.kind !== "stop" && ["claimed", "submitted"].includes(entry.state));
	const queued = entries.filter((entry) => entry.state === "queued" && entry.kind === "follow_up");
	const needsAnswer = queue.needsAnswer === true || queue.needsAnswerPrompt === true || (queue.dialogIds?.length ?? 0) > 0;
	const semanticState = queue.recoveryRequired ? "failed" : needsAnswer ? "needs_input" : active ? "working" : queued.length ? "queued" : stateName;
	const currentRunId = active?.runId ?? snapshot.currentRunId ?? snapshot.runId ?? state.currentRunId ?? state.runId ?? null;
	const toolEvent = (queue.observations ?? []).findLast?.((event) => event.kind === "tool_execution_start");
	const toolActivity = snapshot.toolActivity ?? state.toolActivity ?? active?.toolActivity ?? toolEvent?.payload?.toolName ?? null;
	const lastQueuedPreview = queued.at(-1)?.payload?.prompt?.slice(0, 120) ?? null;
	return { ...state, semanticState, summary: snapshot.latestAssistantPreview ?? state.summary ?? semanticState ?? "", toolActivity, queue, followUps: { ...(state.followUps ?? {}), queuedCount: queued.length, lastQueuedPreview }, queuedFollowUpCount: queued.length, currentRunId, hostInstanceId: active?.hostInstanceId ?? queue.hostInstanceId ?? null, lastAgentActivityAt: snapshot.updatedAt ?? state.lastAgentActivityAt ?? null };
}
function rowToSnapshot(row) {
	return { sessionId: row.meta.id, workspaceId: row.meta.remote?.workspaceId, name: row.meta.name, state: row.state, currentRunId: row.state?.currentRunId, alive: row.alive, hostAlive: row.hostAlive, latestAssistantPreview: row.latestAssistantPreview, toolActivity: row.toolActivity };
}
function readJson(path, fallback) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } }
