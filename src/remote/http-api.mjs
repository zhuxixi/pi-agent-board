import { randomUUID } from "node:crypto";
import https from "node:https";
import { isAbsolute } from "node:path";
import { ATTACH_UPGRADE_PATH, createAttachRelay } from "./attach-relay.mjs";
import { createAdmissionService } from "./admission-service.mjs";

import { ApiProblem, errorBody, parseRequest, sanitizeTerminalText, THINKING_LEVELS } from "./protocol.mjs";
import { PILOT_MAX_WRITERS, planDynamicWorktree, planWorktree } from "./workspace-registry.mjs";

const MAX_BODY_BYTES = 512 * 1024;
const MAX_CONNECTIONS = 128;
const MAX_STREAMS = 64;
const MAX_SSE_WRITE_BYTES = 256 * 1024;
const MAX_TRANSCRIPT_ENTRIES = 20;
const MAX_TRANSCRIPT_TEXT_BYTES = 16 * 1024;
const MAX_PREVIEW_CONCURRENCY = 16;
const POLL_MS = 50;
const HEARTBEAT_MS = 15_000;

/** HTTPS/mTLS transport for protocol v1. WebSocket upgrades go to the attach relay. */
export function createRemoteApi({
	store, executor, admission = null, recover = null, registry, authorizer, tls,
	clock = Date.now, workerId = null, root = process.cwd(), attachRelay = null,
	mode = "isolated-worker", maxWritersLimit = PILOT_MAX_WRITERS,
}) {
	if (!store || !executor || !registry || !authorizer || !tls) throw new TypeError("Remote API dependencies are required");
	admission ??= executor.prepareArchive ? createAdmissionService({ store, executor, now: clock, mode }) : null;
	if (store.getSessionSnapshot === undefined || store.readEventsAfter === undefined) {
		throw new TypeError("The composed store must expose the executor progress log");
	}
	const recoveryReady = Promise.resolve().then(() => recover?.());
	const sockets = new Set();
	const authenticatedSockets = new Map();
	const streams = new Set();
	const server = https.createServer({
		key: tls.key,
		cert: tls.cert,
		ca: tls.ca,
		requestCert: true,
		rejectUnauthorized: true,
		minVersion: "TLSv1.3",
		maxVersion: "TLSv1.3",
		honorCipherOrder: true,
		highWaterMark: 64 * 1024,
	}, (req, res) => {
		handle(req, res).catch((error) => sendProblem(res, error));
	});
	server.maxConnections = MAX_CONNECTIONS;
	server.headersTimeout = 10_000;
	server.requestTimeout = 15_000;
	server.timeout = 0;
	const relayExecutor = admission ? {
		...executor,
		listSessions: admission.listSessions,
		isArchivePending: (sessionId) => Boolean(store.getSessionArchive(sessionId)) || executor.isArchivePending?.(sessionId),
	} : executor;
	const relay = attachRelay ?? ((executor.openAttachChannel || executor.resolveAttachTarget) ? createAttachRelay({ authorizer, executor: relayExecutor }) : null);
	const relayUpgrade = (req, socket, head) => {
		if (ATTACH_UPGRADE_PATH.test(req.url ?? "")) {
			recoveryReady.then(() => relay.handleUpgrade(req, socket, head)).catch(() => socket.destroy());
		} else socket.destroy();
	};
	if (relay) server.on("upgrade", relayUpgrade);
	const removeAttachCloser = relay && executor.setAttachCloser?.((sessionId) => relay.closeSession(sessionId));
	server.on("connection", (socket) => {
		if (sockets.size >= MAX_CONNECTIONS) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("secureConnection", (socket) => {
		const fingerprint = peerFingerprint(socket);
		if (fingerprint) {
			authenticatedSockets.set(socket, fingerprint);
			socket.once("close", () => authenticatedSockets.delete(socket));
		}
	});

	const unsubscribe = authorizer.onRevocation?.((notice) => {
		for (const stream of [...streams]) {
			if (matchesRevocation(stream, notice)) closeStream(stream);
		}
		if (notice.workspaceId === undefined) {
			for (const [socket, fingerprint] of authenticatedSockets) {
				if (!socket.destroyed && fingerprint === notice.certificateFingerprint) socket.destroy();
			}
		}
	}) ?? (() => {});

	async function handle(req, res) {
		await recoveryReady;
		res.setHeader("content-security-policy", "default-src 'none'");
		res.setHeader("x-content-type-options", "nosniff");
		const certificateFingerprint = peerFingerprint(req.socket);
		if (!certificateFingerprint) throw new ApiProblem(403, "forbidden", "forbidden");
		// Authenticate the certificate before parsing a body or consulting any
		// non-grant state. Scoped routes make a second authorization check below.
		let principal = authorizer.authorize({ certificateFingerprint });
		const body = req.method === "POST" ? await readJsonBody(req) : undefined;
		const request = parseRequest({
			method: req.method,
			path: req.url,
			headers: req.headers,
			body,
			expectedGeneration: store.getGeneration(),
		});
		const context = { certificateFingerprint, principal, request };

		switch (request.kind) {
			case "list_workspaces":
				return sendJson(res, 200, listWorkspaces(context));
			case "list_workspace_sessions": {
				authorize(context, { workspaceId: request.params.workspaceId });
				const includeHostPaths = hasHostPathAccess(context);
				const sessions = await (admission ?? executor).listSessions({
					workspaceIds: [request.params.workspaceId],
					...(includeHostPaths ? { includeHostPaths: true } : {}),
				});
				return sendJson(res, 200, { sessions: await mapBounded(sessions, MAX_PREVIEW_CONCURRENCY, (session) => sessionWithPreview(session, { includeHostPaths })) });
			}
			case "host_launch_context":
				return await hostLaunchContext(context, res);
			case "host_dirs":
				return await hostDirs(context, res);
			case "list_sessions": {
				const includeHostPaths = hasHostPathAccess(context);
				const sessions = await authorizedSessions(context, request.query.includeArchived === "true");
				return sendJson(res, 200, { sessions: await mapBounded(sessions, MAX_PREVIEW_CONCURRENCY, (session) => sessionWithPreview(session, { includeHostPaths })) });
			}
			case "create":
				return await createSession(context, res);
			case "get_session": {
				const session = await findAuthorizedSession(context, true);
				const current = await store.getSessionSnapshot(session.sessionId);
				const includeHostPaths = hasHostPathAccess(context);
				const pub = publicSession(session, { includeHostPaths });
				return sendJson(res, 200, {
					session: pub,
					cursor: current?.cursor ?? null,
					snapshot: current ? sanitizeForWire(current.snapshot, { allowHostPaths: includeHostPaths }) : sanitizeForWire(pub, { allowHostPaths: includeHostPaths }),
				});
			}
			case "transcript":
				return transcript(context, res);
			case "events":
				return events(context, req, res);
			case "follow_up":
			case "stop":
			case "archive":
				return await mutateSession(context, res);
			case "prewarm": {
				const session = await findAuthorizedSession(context, false);
				if (typeof executor.prewarmSession !== "function") {
					return sendJson(res, 200, { ok: true, state: "skipped" });
				}
				const result = await executor.prewarmSession(session.sessionId);
				return sendJson(res, 202, {
					ok: result?.ok !== false,
					state: typeof result?.state === "string" ? result.state : "prewarming",
				});
			}
			case "set_session_state": {
				if (mode !== "host-unified" || typeof executor.setSessionState !== "function") {
					throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
				}
				const session = await findAuthorizedSession(context, false);
				const includeHostPaths = hasHostPathAccess(context);
				const result = await executor.setSessionState(session.sessionId, request.payload.action);
				if (!result || result.ok !== true) {
					throw new ApiProblem(500, "internal_error", "internal_error");
				}
				const snapshot = result.snapshot
					? sanitizeForWire(result.snapshot, { allowHostPaths: includeHostPaths })
					: null;
				return sendJson(res, 200, {
					ok: true,
					state: typeof result.state === "string" ? sanitizeTerminalText(result.state) : (snapshot?.state ?? null),
					cursor: typeof result.cursor === "string" ? result.cursor : null,
					...(snapshot ? { snapshot } : {}),
				});
			}
			case "get_operation":
				return operation(context, res);
			case "attach":
				if (!relay) throw new ApiProblem(501, "attach_unavailable", "attach_unavailable");
				await findAuthorizedSession(context, false);
				res.setHeader("upgrade", "websocket");
				throw new ApiProblem(426, "upgrade_required", "upgrade_required");
			default:
				throw new ApiProblem(404, "unknown_route", "unknown_route");
		}
	}

	function hasHostPathAccess(context) {
		return mode === "host-unified" && authorizer.hasHostAccess?.(context.certificateFingerprint) === true;
	}

	function requireHostUnifiedAccess(context) {
		if (!hasHostPathAccess(context)) {
			throw new ApiProblem(403, "forbidden", "forbidden");
		}
	}

	async function hostLaunchContext(context, res) {
		requireHostUnifiedAccess(context);
		if (typeof executor.hostLaunchContext !== "function") {
			throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
		}
		const rawCwd = context.request.query.cwd;
		const input = {};
		if (rawCwd !== undefined && rawCwd !== "") {
			if (Buffer.byteLength(rawCwd, "utf8") > 4096 || rawCwd.includes("\0") || !isAbsolute(rawCwd)) {
				throw new ApiProblem(400, "invalid_cwd", "invalid_cwd");
			}
			input.cwd = rawCwd;
		}
		const raw = await executor.hostLaunchContext(input);
		return sendJson(res, 200, sanitizeHostLaunchContext(raw));
	}

	async function hostDirs(context, res) {
		requireHostUnifiedAccess(context);
		if (typeof executor.listHostDirs !== "function") {
			throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
		}
		const prefix = context.request.query.prefix ?? "";
		if (Buffer.byteLength(prefix, "utf8") > 4096 || prefix.includes("\0")) {
			throw new ApiProblem(400, "invalid_payload", "invalid_payload");
		}
		let limit = 12;
		if (context.request.query.limit !== undefined && context.request.query.limit !== "") {
			const parsed = Number(context.request.query.limit);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 32) {
				throw new ApiProblem(400, "invalid_payload", "invalid_payload");
			}
			limit = parsed;
		}
		const result = await executor.listHostDirs({ prefix, limit });
		const suggestions = Array.isArray(result?.suggestions)
			? result.suggestions.filter((item) => typeof item === "string" && item.length > 0).map(sanitizeTerminalText)
			: [];
		return sendJson(res, 200, { suggestions });
	}

	async function createSession(context, res) {
		const { request } = context;
		const sessionId = randomUUID();
		const runId = randomUUID();
		let workspaceId = request.target;
		let repoRoot = null;
		let directCwd = null;
		let useWorktree = false;
		let plan = null;
		if (request.payload.cwd !== undefined) {
			requireHostUnifiedAccess(context);
			if (typeof executor.resolveAllowedDir !== "function") {
				throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
			}
			if (request.payload.worktree === true) {
				const resolved = await executor.resolveAllowedDir(request.payload.cwd, { requireGitRepo: true });
				workspaceId = resolved.workspaceKey;
				repoRoot = resolved.repoRoot;
				useWorktree = true;
				plan = planDynamicWorktree({
					root,
					repoRoot,
					workspaceKey: workspaceId,
					sessionId,
					maxWriters: maxWritersLimit,
					maxWritersLimit,
				});
			} else {
				const resolved = await executor.resolveAllowedDir(request.payload.cwd, { requireGitRepo: false });
				workspaceId = resolved.workspaceKey;
				directCwd = resolved.cwd;
			}
		} else if (request.payload.repoPath !== undefined) {
			requireHostUnifiedAccess(context);
			if (typeof executor.resolveAllowedRepo !== "function") {
				throw new ApiProblem(501, "unsupported_operation", "unsupported_operation");
			}
			const resolved = await executor.resolveAllowedRepo(request.payload.repoPath);
			workspaceId = resolved.workspaceKey;
			repoRoot = resolved.repoRoot;
			plan = planDynamicWorktree({
				root,
				repoRoot,
				workspaceKey: workspaceId,
				sessionId,
				maxWriters: maxWritersLimit,
				maxWritersLimit,
			});
		} else {
			authorize(context, { workspaceId });
			plan = planWorktree({ root, registry, workspaceId, sessionId, maxWritersLimit, mode });
		}
		const model = request.payload.model;
		const thinkingLevel = request.payload.thinkingLevel;
		const receipt = admission
			? await admission.create({
				generation: request.generation,
				principalId: context.principal.principalId,
				requestId: request.requestId,
				workspaceId,
				...(repoRoot ? { repoRoot } : {}),
				...(directCwd ? { cwd: directCwd } : {}),
				...(useWorktree ? { worktree: true } : {}),
				...(model ? { model } : {}),
				...(thinkingLevel ? { thinkingLevel } : {}),
				prompt: request.payload.prompt,
				sessionId,
				runId,
				reservation: plan ? { workspaceId, worktreePath: plan.worktreePath, maxWriters: plan.maxWriters } : null,
			})
			: await legacyCreate({ request, principal: context.principal, sessionId, runId, plan, store, executor, recover, clock });
		return sendJson(res, 202, publicReceipt(receipt));
	}

	async function mutateSession(context, res) {
		const { request } = context;
		const session = await findAuthorizedSession(context, true);
		const input = {
			generation: request.generation,
			principalId: context.principal.principalId,
			requestId: request.requestId,
			sessionId: session.sessionId,
			...request.payload,
		};
		let receipt;
		if (request.kind === "follow_up") receipt = admission ? await admission.followUp(input) : await executor.enqueueFollowUp(input);
		else if (request.kind === "stop") receipt = admission ? await admission.stop(input) : await executor.requestStop(input);
		else {
			receipt = admission ? await admission.archive(input) : await executor.archiveSession(input);
			if (!removeAttachCloser && ["archiving", "archived"].includes(receipt?.state)) relay?.closeSession(session.sessionId);
		}
		if (!receipt) throw new ApiProblem(500, "internal_error", "internal_error");
		return sendJson(res, 202, publicReceipt(receipt));
	}

	async function operation(context, res) {
		const { request } = context;
		const hostAccess = authorizer.hasHostAccess?.(context.certificateFingerprint) === true;
		const workspaceIds = authorizer.workspaceIds(context.certificateFingerprint);
		const sessions = await authorizedSessions(context, true, workspaceIds);
		const receipt = store.getScopedOperation({
			generation: request.generation,
			principalId: context.principal.principalId,
			requestId: request.requestId,
			workspaceIds,
			sessionIds: sessions.map(({ sessionId }) => sessionId),
			allowAnyCreateTarget: hostAccess,
		});
		const notFound = () => new ApiProblem(404, "operation_not_found", "operation_not_found");
		if (!receipt) throw notFound();
		const scope = receipt.kind === "create"
			? { workspaceId: receipt.target }
			: sessions.find(({ sessionId }) => sessionId === receipt.sessionId);
		if (!scope) throw notFound();
		try {
			const principal = authorize(context, { workspaceId: scope.workspaceId, sessionId: scope.sessionId });
			if (principal.principalId !== receipt.principalId) throw notFound();
		} catch (error) {
			if (error instanceof ApiProblem && error.status === 403) throw notFound();
			throw error;
		}
		return sendJson(res, 200, publicReceipt(receipt));
	}

	async function transcript(context, res) {
		const session = await findAuthorizedSession(context, true);
		const hostAccess = authorizer.hasHostAccess?.(context.certificateFingerprint) === true;
		const view = await (admission ?? executor).readTranscript(session.sessionId, { workspaceId: session.workspaceId, hostAccess });
		if (!view) throw new ApiProblem(404, "unknown_session", "unknown_session");
		if (view.error && view.error !== "Session file not created yet.") {
			throw new ApiProblem(503, "transcript_unavailable", "transcript_unavailable");
		}
		const eligible = (view.items ?? []).filter(({ role }) => role === "user" || role === "assistant");
		let truncated = view.truncated === true || eligible.length > MAX_TRANSCRIPT_ENTRIES;
		const entries = eligible.slice(-MAX_TRANSCRIPT_ENTRIES).map((item) => {
			const text = truncateText(sanitizeTerminalText(item.text), MAX_TRANSCRIPT_TEXT_BYTES);
			if (text.truncated) truncated = true;
			return { id: String(item.id ?? ""), role: item.role, text: text.value, timestamp: String(item.timestamp ?? "") };
		});
		return sendJson(res, 200, { sessionId: session.sessionId, entries, truncated });
	}

	function listWorkspaces(context) {
		const workspaces = [];
		for (const [workspaceId, workspace] of Object.entries(registry)) {
			try {
				authorize(context, { workspaceId });
			} catch (error) {
				if (error instanceof ApiProblem && error.status === 403) continue;
				throw error;
			}
			workspaces.push({
				workspaceId,
				displayName: sanitizeTerminalText(workspace.displayName ?? workspace.name ?? workspaceId),
				capabilities: Array.isArray(workspace.capabilities) ? workspace.capabilities.filter((item) => typeof item === "string").map(sanitizeTerminalText) : ["sessions", "events", "transcript"],
			});
		}
		const hostAccess = authorizer.hasHostAccess?.(context.certificateFingerprint) === true;
		return {
			workerId,
			generation: store.getGeneration(),
			workspaces,
			...(mode === "host-unified" ? { mode, hostAccess } : {}),
		};
	}

	async function sessionWithPreview(session, { includeHostPaths = false } = {}) {
		if (Object.hasOwn(session, "latestAssistantPreview")) return publicSession(session, { includeHostPaths });
		const snapshot = (await store.getSessionSnapshot(session.sessionId))?.snapshot;
		return publicSession({ ...session, latestAssistantPreview: snapshot?.latestAssistantPreview }, { includeHostPaths });
	}

	async function authorizedSessions(context, includeArchived, workspaceIds = authorizer.workspaceIds(context.certificateFingerprint), sessionId) {
		const hostAccess = authorizer.hasHostAccess?.(context.certificateFingerprint) === true;
		return (await (admission ?? executor).listSessions({
			includeArchived,
			...(hostAccess ? { hostAccess: true } : { workspaceIds }),
			...(sessionId !== undefined ? { sessionId } : {}),
		})).filter((session) => {
			authorize(context, { workspaceId: session.workspaceId, sessionId: session.sessionId });
			return true;
		});
	}

	async function findAuthorizedSession(context, includeArchived) {
		const targetSessionId = context.request.params.sessionId;
		const session = (await authorizedSessions(context, includeArchived, undefined, targetSessionId))
			.find(({ sessionId }) => sessionId === targetSessionId);
		if (!session) throw new ApiProblem(403, "forbidden", "forbidden");
		authorize(context, { workspaceId: session.workspaceId, sessionId: session.sessionId });
		return session;
	}

	function authorize(context, target) {
		context.principal = authorizer.authorize({ certificateFingerprint: context.certificateFingerprint, ...target });
		return context.principal;
	}

	async function events(context, req, res) {
		const session = await findAuthorizedSession(context, true);
		if (streams.size >= MAX_STREAMS) throw new ApiProblem(429, "connection_limit", "connection_limit");
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		const stream = {
			certificateFingerprint: context.certificateFingerprint,
			principalId: context.principal.principalId,
			workspaceId: session.workspaceId,
			sessionId: session.sessionId,
			session,
			res,
			cursor: null,
			baselineSent: false,
			closed: false,
			blocked: false,
			polling: false,
			slowTimer: null,
			pollTimer: null,
			heartbeatTimer: null,
		};
		streams.add(stream);
		res.once("close", () => closeStream(stream));
		try {
			const initialCursor = context.request.query.after ?? req.headers["last-event-id"];
			if (initialCursor) {
				const replay = await store.readEventsAfter({ sessionId: session.sessionId, cursor: initialCursor });
				if (replay.resetRequired) await freshSnapshot(stream, session);
				else {
					stream.cursor = initialCursor;
					stream.baselineSent = true;
					for (const event of replay.events) if (!writeUpdate(stream, event)) break;
					if (replay.events.length === 0 && !stream.closed) writeStream(stream, ": heartbeat\n\n");
				}
			} else {
				await freshSnapshot(stream, session);
			}
		} catch {
			closeStream(stream);
		}
		if (stream.closed) return;
		stream.pollTimer = setInterval(() => pollStream(stream, session), POLL_MS);
		stream.heartbeatTimer = setInterval(() => {
			if (!stream.closed) writeStream(stream, ": heartbeat\n\n");
		}, HEARTBEAT_MS);
		stream.pollTimer.unref();
		stream.heartbeatTimer.unref();
	}

	async function pollStream(stream, session) {
		if (stream.closed || stream.blocked || stream.polling) return;
		stream.polling = true;
		try {
			authorizer.authorize({ certificateFingerprint: stream.certificateFingerprint, workspaceId: stream.workspaceId, sessionId: stream.sessionId });
			if (!stream.baselineSent) {
				await freshSnapshot(stream, session);
				return;
			}
			const replay = await store.readEventsAfter({ sessionId: stream.sessionId, cursor: stream.cursor });
			if (stream.closed || stream.blocked) return;
			if (replay.resetRequired) {
				await freshSnapshot(stream, session);
				return;
			}
			for (const event of replay.events) {
				if (!writeUpdate(stream, event)) return;
			}
			clearTimeout(stream.slowTimer);
			stream.slowTimer = null;
		} catch {
			closeStream(stream);
		} finally {
			stream.polling = false;
		}
	}

	async function freshSnapshot(stream, session) {
		const current = await store.getSessionSnapshot(stream.sessionId);
		if (stream.closed || stream.blocked) return;
		const allowHostPaths = mode === "host-unified" && authorizer.hasHostAccess?.(stream.certificateFingerprint) === true;
		const snapshot = current?.snapshot ?? publicSession(session, { includeHostPaths: allowHostPaths });
		const cursor = current?.cursor ?? null;
		writeStream(stream, sseFrame("snapshot", cursor, { sessionId: stream.sessionId, cursor, snapshot: sanitizeForWire(snapshot, { allowHostPaths }) }));
		if (!stream.closed) {
			stream.cursor = cursor;
			stream.baselineSent = true;
		}
	}

	function writeUpdate(stream, event) {
		const allowHostPaths = mode === "host-unified" && authorizer.hasHostAccess?.(stream.certificateFingerprint) === true;
		writeStream(stream, sseFrame("session_updated", event.cursor, {
			sessionId: stream.sessionId,
			cursor: event.cursor,
			snapshot: sanitizeForWire(event.payload, { allowHostPaths }),
		}));
		if (stream.closed) return false;
		// A false return from ServerResponse.write() still accepts the bytes. Move
		// the durable replay cursor, then pause further writes until drain.
		stream.cursor = event.cursor;
		return !stream.blocked;
	}

	function writeStream(stream, text) {
		if (stream.closed || stream.blocked || stream.res.destroyed || stream.res.writableEnded) return false;
		if (Buffer.byteLength(text) > MAX_SSE_WRITE_BYTES) {
			closeStream(stream);
			return false;
		}
		const accepted = stream.res.write(text);
		if (!accepted) {
			stream.blocked = true;
			if (!stream.slowTimer) {
				stream.slowTimer = setTimeout(() => closeStream(stream), 2_000);
				stream.slowTimer.unref();
			}
			stream.res.once("drain", () => {
				stream.blocked = false;
				setImmediate(() => pollStream(stream, stream.session));
			});
		}
		return accepted;
	}

	function closeStream(stream) {
		if (stream.closed) return;
		stream.closed = true;
		clearInterval(stream.pollTimer);
		clearInterval(stream.heartbeatTimer);
		clearTimeout(stream.slowTimer);
		streams.delete(stream);
		stream.res.destroy();
		stream.res.socket?.destroy();
	}

	async function close() {
		unsubscribe();
		removeAttachCloser?.();
		if (relay) server.off("upgrade", relayUpgrade);
		relay?.close();
		for (const stream of [...streams]) closeStream(stream);
		for (const socket of sockets) socket.destroy();
		if (!server.listening) return;
		await new Promise((resolve) => server.close(resolve));
	}

	return { server, close, attachRelay: relay, recoveryReady };
}

async function legacyCreate({ request, principal, sessionId, runId, plan, store, executor, recover, clock }) {
	const admitted = store.admitOperation({
		generation: request.generation, principalId: principal.principalId, requestId: request.requestId,
		kind: request.kind, target: request.target,
		payload: {
			prompt: request.payload.prompt,
			...(request.payload.model ? { model: request.payload.model } : {}),
			...(request.payload.thinkingLevel ? { thinkingLevel: request.payload.thinkingLevel } : {}),
		},
		sessionId, runId, now: clock(),
		reservation: { workspaceId: request.target, worktreePath: plan.worktreePath, maxWriters: plan.maxWriters },
	});
	await (recover ?? executor.recoverOperations.bind(executor))({ resolveUnknown: admitted.receipt.sessionId });
	return store.getOperation(admitted.receipt) ?? admitted.receipt;
}

function sanitizeHostLaunchContext(raw) {
	const favorites = Array.isArray(raw?.favorites)
		? raw.favorites
			.filter((entry) => entry && typeof entry.path === "string" && entry.path.length > 0)
			.slice(0, 64)
			.map((entry) => ({
				path: sanitizeTerminalText(entry.path),
				count: Number.isFinite(entry.count) && entry.count > 0 ? Math.floor(entry.count) : 0,
			}))
		: [];
	const allowedRoots = Array.isArray(raw?.allowedRoots)
		? raw.allowedRoots.filter((item) => typeof item === "string" && item.length > 0).map(sanitizeTerminalText)
		: [];
	const choices = Array.isArray(raw?.choices)
		? raw.choices
			.filter((choice) => choice?.model && typeof choice.model.provider === "string" && typeof choice.model.id === "string")
			.slice(0, 500)
			.map((choice) => {
				const model = {
					provider: sanitizeTerminalText(choice.model.provider),
					id: sanitizeTerminalText(choice.model.id),
					...(typeof choice.model.name === "string" && choice.model.name ? { name: sanitizeTerminalText(choice.model.name) } : {}),
					reasoning: Boolean(choice.model.reasoning),
				};
				if (choice.model.thinkingLevelMap && typeof choice.model.thinkingLevelMap === "object" && !Array.isArray(choice.model.thinkingLevelMap)) {
					const map = {};
					let hasEntries = false;
					for (const level of THINKING_LEVELS) {
						if (!Object.hasOwn(choice.model.thinkingLevelMap, level)) continue;
						const val = choice.model.thinkingLevelMap[level];
						if (val === null || typeof val === "string") {
							map[level] = val === null ? null : sanitizeTerminalText(val);
							hasEntries = true;
						}
					}
					if (hasEntries) model.thinkingLevelMap = map;
				}
				return {
					model,
					...(typeof choice.thinkingLevel === "string" && THINKING_LEVELS.includes(choice.thinkingLevel)
						? { thinkingLevel: choice.thinkingLevel }
						: {}),
				};
			})
		: [];
	const thinkingOptions = Array.isArray(raw?.thinkingOptions)
		? raw.thinkingOptions.filter((level) => typeof level === "string" && THINKING_LEVELS.includes(level))
		: ["off"];
	return {
		homeDir: typeof raw?.homeDir === "string" ? sanitizeTerminalText(raw.homeDir) : "",
		defaultCwd: typeof raw?.defaultCwd === "string" ? sanitizeTerminalText(raw.defaultCwd) : "",
		allowedRoots,
		favorites,
		defaultModel: typeof raw?.defaultModel === "string" && raw.defaultModel ? sanitizeTerminalText(raw.defaultModel) : null,
		defaultThinking: typeof raw?.defaultThinking === "string" && THINKING_LEVELS.includes(raw.defaultThinking) ? raw.defaultThinking : "off",
		scopeSource: raw?.scopeSource === "scoped" ? "scoped" : "all",
		choices,
		thinkingOptions: thinkingOptions.length ? thinkingOptions : ["off"],
	};
}

function publicSession(session, { includeHostPaths = false } = {}) {
	return {
		sessionId: session.sessionId,
		workspaceId: session.workspaceId,
		name: sanitizeTerminalText(session.name),
		state: session.state,
		...(typeof session.latestAssistantPreview === "string" && { latestAssistantPreview: sanitizeTerminalText(session.latestAssistantPreview) }),
		...(typeof session.repoDisplayLabel === "string" && session.repoDisplayLabel && { repoDisplayLabel: sanitizeTerminalText(session.repoDisplayLabel) }),
		...(includeHostPaths && typeof session.hostCwd === "string" && session.hostCwd && { hostCwd: sanitizeTerminalText(session.hostCwd) }),
		...(includeHostPaths && typeof session.hostHomeDir === "string" && session.hostHomeDir && { hostHomeDir: sanitizeTerminalText(session.hostHomeDir) }),
		...(session.origin !== undefined && { origin: sanitizeForWire(session.origin) }),
		...(session.worktreeMode !== undefined && { worktreeMode: session.worktreeMode === "worktree" ? "worktree" : "off" }),
		...(typeof session.updatedAt === "number" && Number.isFinite(session.updatedAt) && { updatedAt: session.updatedAt }),
		...(typeof session.createdAt === "number" && Number.isFinite(session.createdAt) && { createdAt: session.createdAt }),
	};
}

function publicReceipt(receipt) {
	return {
		generation: receipt.generation,
		principalId: receipt.principalId,
		requestId: receipt.requestId,
		kind: receipt.kind,
		target: receipt.target,
		sessionId: receipt.sessionId,
		runId: receipt.runId,
		state: receipt.state,
		createdAt: receipt.createdAt,
		updatedAt: receipt.updatedAt,
		...(receipt.code !== undefined && { code: receipt.code }),
	};
}

const ALWAYS_STRIPPED_WIRE_KEYS = new Set(["sessionFile", "worktreePath", "baseCheckout", "path", "paths"]);
const HOST_PATH_WIRE_KEYS = new Set(["hostCwd", "hostHomeDir"]);

function sanitizeForWire(value, options = {}, depth = 0) {
	const allowHostPaths = options?.allowHostPaths === true;
	if (typeof value === "string") return sanitizeTerminalText(value);
	if (Array.isArray(value)) return depth >= 16 ? [] : value.slice(0, 1000).map((item) => sanitizeForWire(item, options, depth + 1));
	if (value && typeof value === "object") {
		if (depth >= 16) return null;
		const out = {};
		for (const [key, item] of Object.entries(value)) {
			if (ALWAYS_STRIPPED_WIRE_KEYS.has(key)) continue;
			if (!allowHostPaths && HOST_PATH_WIRE_KEYS.has(key)) continue;
			out[key] = sanitizeForWire(item, options, depth + 1);
		}
		return out;
	}
	return value;
}

async function mapBounded(items, concurrency, fn) {
	if (items.length === 0) return [];
	const results = new Array(items.length);
	let next = 0;
	const workerCount = Math.min(Math.max(1, concurrency), items.length);
	await Promise.all(Array.from({ length: workerCount }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await fn(items[index], index);
		}
	}));
	return results;
}

function truncateText(value, maxBytes) {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return { value, truncated: false };
	let end = Math.min(value.length, maxBytes);
	while (end > 0 && Buffer.byteLength(value.slice(0, end), "utf8") > maxBytes) end--;
	if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
	return { value: value.slice(0, end), truncated: true };
}

function sseFrame(event, id, data) {
	return `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function peerFingerprint(socket) {
	try {
		const certificate = socket.getPeerCertificate?.();
		return certificate?.fingerprint256?.replaceAll(":", "").toLowerCase() ?? null;
	} catch {
		return null;
	}
}

function matchesRevocation(stream, notice) {
	if (notice.workspaceId !== undefined && notice.workspaceId !== stream.workspaceId) return false;
	if (notice.certificateFingerprint !== undefined) return notice.certificateFingerprint === stream.certificateFingerprint;
	return notice.principalId === stream.principalId;
}

async function readJsonBody(req) {
	const length = Number(req.headers["content-length"] ?? 0);
	if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
		req.destroy();
		throw new ApiProblem(413, "payload_too_large", "payload_too_large");
	}
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) throw new ApiProblem(413, "payload_too_large", "payload_too_large");
		chunks.push(chunk);
	}
	if (size === 0) return {};
	return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res, status, body) {
	if (res.destroyed || res.writableEnded) return;
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
	res.end(text);
}

function sendProblem(res, error) {
	if (res.destroyed || res.writableEnded) return;
	const problem = errorBody(error);
	// Stable codes are safe diagnostics. Internal messages can contain local
	// paths or provider/tool text and are deliberately not put on the wire.
	sendJson(res, problem.status, { code: problem.code, message: problem.code });
}
