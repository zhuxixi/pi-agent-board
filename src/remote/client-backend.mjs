import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import https from "node:https";

/** Dashboard-facing HTTPS client for one authorized worker. */
export function createRemoteBackend({ baseUrl, certificate, ca, cacheDir }) {
	if (!baseUrl || !certificate || !cacheDir) throw new TypeError("baseUrl, certificate, and cacheDir are required");
	const url = new URL(baseUrl);
	if (url.protocol !== "https:") throw new TypeError("remote backend requires HTTPS");
	mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
	const snapshotPath = join(cacheDir, "sessions.json");
	const mutationPath = join(cacheDir, "mutations.json");
	const agent = new https.Agent({ cert: certificate.cert ?? certificate, key: certificate.key, ca, rejectUnauthorized: true, minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });
	let generation = null;
	let workerId = null;
	let connected = false;
	let snapshots = readJson(snapshotPath, {});
	let mutations = readJson(mutationPath, []);
	let workspacesCache = [];

	function save() {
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
		try {
			const result = await request("GET", "/v1/workspaces");
			workerId = result.workerId;
			if (generation && generation !== result.generation) {
				snapshots = {};
				for (const mutation of mutations) mutation.notice = "recovery_required";
			}
			generation = result.generation;
			workspacesCache = result.workspaces ?? [];
			for (const mutation of [...mutations]) {
				if (mutation.generation !== generation) {
					mutation.notice = "recovery_required";
					continue;
				}
				try {
					await sendMutation(mutation);
					mutations = mutations.filter((item) => item.requestId !== mutation.requestId);
				} catch (error) {
					mutation.notice = error.code === "needs_answer" ? "needs_answer" : error.code === "recovery_required" ? "recovery_required" : "outcome_unknown";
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
					snapshots[session.sessionId] = { snapshot: rowToSnapshot(row), cursor: saved?.cursor ?? null, stale: false };
					return row;
				}));
			}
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
			mutations = mutations.filter((item) => item.requestId !== requestId);
			if (kind === "create" && receipt.sessionId) return { ok: true, viewId: receipt.sessionId, receipt };
			return { ok: true, receipt };
		} catch (error) {
			mutation.notice = error.code === "needs_answer" ? "needs_answer" : error.code === "recovery_required" ? "recovery_required" : "outcome_unknown";
			if (error.code === "stale_worker_generation") mutation.notice = "recovery_required";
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
		stop: (id) => mutate("stop", id, { runId: snapshots[id]?.snapshot?.currentRunId ?? snapshots[id]?.snapshot?.runId }),
		archive: (id) => mutate("archive", id, {}),
		attachTarget: async (id) => {
			const target = await request("GET", `/v1/sessions/${encodeURIComponent(id)}`);
			return { url: new URL(`/v1/sessions/${encodeURIComponent(id)}/attach`, url).toString(), workerId, sessionId: id, workspaceId: target.session.workspaceId, generation };
		},
		refresh,
		isConnected: () => connected,
		close: () => agent.destroy(),
	};
}

function toRow(snapshot = {}, workerId, stale, fallbackId) {
	const id = snapshot.sessionId ?? fallbackId ?? "unknown";
	const state = snapshot.state && typeof snapshot.state === "object" ? snapshot.state : {};
	return {
		meta: { id, name: snapshot.name ?? id, remote: { workerId, workspaceId: snapshot.workspaceId }, sessionFile: "", repoCwd: snapshot.workspaceId ?? "" },
		state: { ...state, currentRunId: snapshot.currentRunId ?? snapshot.runId ?? state.currentRunId ?? null, lastAgentActivityAt: snapshot.updatedAt ?? null },
		alive: snapshot.alive ?? ["running", "active", "queued"].includes(typeof snapshot.state === "string" ? snapshot.state : state.state),
		hostAlive: snapshot.hostAlive ?? false,
		hostActive: snapshot.hostAlive ?? false,
		hostReady: snapshot.hostAlive ?? false,
		host: null,
		stale,
		latestAssistantPreview: snapshot.latestAssistantPreview ?? "",
		toolActivity: snapshot.toolActivity ?? null,
	};
}
function rowToSnapshot(row) {
	return { sessionId: row.meta.id, workspaceId: row.meta.remote?.workspaceId, name: row.meta.name, state: row.state, alive: row.alive, hostAlive: row.hostAlive, latestAssistantPreview: row.latestAssistantPreview, toolActivity: row.toolActivity };
}
function readJson(path, fallback) { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } }
