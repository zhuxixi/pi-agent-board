import { fstatSync, lstatSync, readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { ApiProblem, errorBody, SESSION_STATE_ACTIONS } from "./protocol.mjs";

// Only API-used operations cross this socket. A reservation travels in the
// create operation, including during recovery. Stores and PTY paths stay local.
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const id = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const session = (value) => record(value) && id(value.sessionId);
const operations = (value) => Array.isArray(value) && value.every(session);
const options = (value) => value === undefined || record(value);
const methods = new Map([
	["prepareOperation", ([candidate]) => session(candidate)],
	["enqueueOperation", ([operation, pending = []]) => session(operation) && operations(pending)],
	["observations", ([sessionId]) => id(sessionId)],
	["prepareArchive", ([input]) => session(input) && operations(input.operations ?? [])],
	["beginArchive", ([input]) => session(input) && record(input.receipt)],
	["reconcileArchive", ([input]) => session(input) && record(input.receipt)],
	["archiveEvidence", ([input]) => session(input)],
	["publishArchiveTerminal", ([receipt]) => session(receipt)],
	["recoverOperations", ([input = {}]) => record(input) && operations(input.operations ?? [])
		&& (input.resolveUnknown === undefined || id(input.resolveUnknown))],
	["listSessions", ([input]) => options(input) && (input?.sessionId === undefined || id(input.sessionId))],
	["readTranscript", ([sessionId, input]) => id(sessionId) && options(input)],
	["getSessionSnapshot", ([sessionId]) => id(sessionId)],
	["readEventsAfter", ([input]) => session(input) && (typeof input.cursor === "string" || input.cursor === null)],
	["resolveAllowedRepo", ([repoPath]) => typeof repoPath === "string" && repoPath.length > 0 && repoPath.length <= 4096 && !repoPath.includes("\0")],
	["resolveAllowedDir", ([dirPath, opts]) => typeof dirPath === "string" && dirPath.length > 0 && dirPath.length <= 4096 && !dirPath.includes("\0")
		&& (opts === undefined || (record(opts) && (opts.requireGitRepo === undefined || typeof opts.requireGitRepo === "boolean")))],
	["hostLaunchContext", ([input]) => options(input)
		&& (input?.cwd === undefined || (typeof input.cwd === "string" && input.cwd.length > 0 && input.cwd.length <= 4096 && !input.cwd.includes("\0")))],
	["listHostDirs", ([input]) => record(input)
		&& typeof input.prefix === "string" && input.prefix.length <= 4096 && !input.prefix.includes("\0")
		&& (input.limit === undefined || (Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 32))],
	["prewarmSession", ([sessionId]) => id(sessionId)],
	["setSessionState", ([sessionId, action]) => id(sessionId) && typeof action === "string" && SESSION_STATE_ACTIONS.includes(action)],
]);
const hostUnifiedOnlyMethods = new Set([
	"resolveAllowedRepo", "resolveAllowedDir", "hostLaunchContext", "listHostDirs", "setSessionState",
]);
// These calls run inside the API recovery coordinator, including archive-first recovery.
const recoveryMethods = new Set([
	"archiveEvidence", "prepareArchive", "beginArchive", "reconcileArchive", "publishArchiveTerminal", "recoverOperations",
]);
const MAX_LINE = 16 * 1024 * 1024;
const CALL_TIMEOUT_MS = 60_000;
const HEADER_TIMEOUT_MS = 5_000;
const MAX_BUFFERED_ATTACH = 512 * 1024;

export function checkExecutorSocket(path, apiUid) {
	const socket = lstatSync(path, { throwIfNoEntry: false });
	if (!socket?.isSocket() || (socket.mode & 0o7777) !== 0o600 || (apiUid !== undefined && socket.uid !== apiUid)) {
		throw new ApiProblem(503, "executor_socket_permissions", "executor_socket_permissions");
	}
}

export function systemdListenerFd(path, env = process.env) {
	const { LISTEN_PID, LISTEN_FDS } = env;
	for (const key of ["LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"]) delete env[key];
	// libuv adopts the descriptor with net.Server and uses CLOEXEC; also require
	// the activation descriptor to arrive CLOEXEC before any child is started.
	try {
		const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync("/proc/self/fdinfo/3", "utf8"));
		if (LISTEN_PID === String(process.pid) && LISTEN_FDS === "1" && flags && (parseInt(flags[1], 8) & 0o2000000)) {
			const descriptor = fstatSync(3, { bigint: true });
			const listening = readFileSync("/proc/net/unix", "utf8").split("\n").some((line) => {
				const match = /^\S+\s+\S+\s+\S+\s+00010000\s+0001\s+01\s+(\d+)\s+(.*)$/.exec(line);
				return match?.[1] === String(descriptor.ino) && match[2] === path;
			});
			if (descriptor.isSocket() && listening) return 3;
		}
	} catch { /* invalid descriptor */ }
	throw new Error("invalid_socket_activation");
}

export class RecoveryOutcomeUnknown extends ApiProblem {
	constructor() { super(503, "outcome_unknown", "outcome_unknown"); }
}

export function createExecutorClient({ path, generation, workerId = generation, apiUid = process.geteuid(), callTimeoutMs = CALL_TIMEOUT_MS }) {
	const sockets = new Set();
	let closed = false;
	const client = Object.fromEntries([...methods.keys()].map((method) => [method, (...args) => call(method, args)]));

	async function request(method, args) {
		if (closed) throw unavailable();
		checkExecutorSocket(path, apiUid);
		const socket = createConnection(path);
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
		const timer = setTimeout(() => socket.destroy(new ApiProblem(503, "executor_timeout", "executor_timeout")), callTimeoutMs);
		let awaitingRecoveryReply = false;
		if (recoveryMethods.has(method)) {
			socket.once("connect", () => {
				// Once the queued write can reach the executor, the FIFO needs
				// its reply for proof of completion.
				awaitingRecoveryReply = true;
				clearTimeout(timer);
			});
		}
		try {
			const reader = readLines(socket);
			writeLine(socket, { generation, workerId, method, args });
			const { value } = await reader.next();
			if (value?.ok === true) return { socket, reader, result: value.result };
			if (value?.ok !== false || !Number.isInteger(value.status) || typeof value.code !== "string") throw unavailable();
			awaitingRecoveryReply = false;
			const error = new ApiProblem(value.status, value.code, value.code);
			error.operationObservations = value.operationObservations;
			throw error;
		} catch (error) {
			socket.destroy();
			if (awaitingRecoveryReply) throw new RecoveryOutcomeUnknown();
			throw error instanceof ApiProblem ? error : unavailable();
		} finally { clearTimeout(timer); }
	}

	async function call(method, args) {
		const { socket, result } = await request(method, args);
		socket.destroy();
		return result;
	}

	return Object.assign(client, {
		checkGeneration: () => call("checkGeneration", []),
		async openAttachChannel(sessionId, hostInstanceId) {
			const { socket, reader } = await request("openAttachChannel", [sessionId, hostInstanceId ?? null]);
			return {
				start({ data, close }) {
					void (async () => {
						try {
							for await (const frame of reader) {
								if (typeof frame.data === "string") data(frame.data);
								else if ([1000, 1008, 1009, 1011, 4001].includes(frame.code)) return close(frame.code, frame.reason);
								else break;
							}
						} catch { /* dropped internal connection is reconnectable */ }
						close(1012, "executor disconnected");
					})();
				},
				write(data) { writeAttach(socket, { data }); },
				end() {
					socket.end();
					socket.setTimeout(2500, () => socket.destroy());
				},
				destroy() { socket.destroy(); },
			};
		},
		close() {
			closed = true;
			for (const socket of sockets) socket.destroy();
		},
	});
}

export function createExecutorHandoff({ executor, generation, workerId = generation, mode = "isolated-worker" }) {
	const isHostUnified = mode === "host-unified";
	const sockets = new Set();
	const pending = new Set();
	let recoveryTail = Promise.resolve();
	const server = createServer({ allowHalfOpen: true }, (socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.once("close", () => sockets.delete(socket));
		const work = serve(socket).finally(() => pending.delete(work));
		pending.add(work);
	});
	server.maxConnections = 256;

	async function serve(socket) {
		const timer = setTimeout(() => socket.destroy(), HEADER_TIMEOUT_MS);
		let channel;
		try {
			const reader = readLines(socket);
			const { value } = await reader.next();
			clearTimeout(timer);
			if (socket.destroyed) return;
			if (value?.generation !== generation) throw new ApiProblem(409, "worker_generation_mismatch", "worker_generation_mismatch");
			if (value.workerId !== workerId) throw new ApiProblem(409, "executor_identity_mismatch", "executor_identity_mismatch");
			const { method, args } = value;
			if (!Array.isArray(args) || args.length > 2) throw badRequest();
			if (method === "checkGeneration" && args.length === 0) {
				return endLine(socket, { ok: true, result: generation });
			}
			if (method === "openAttachChannel" && args.length === 2) {
				channel = await executor.openAttachChannel(...args);
				if (socket.destroyed) return;
				writeLine(socket, { ok: true });
				channel.start({ data: (data) => writeAttach(socket, { data }), close: (code, reason) => endLine(socket, { code, reason }) });
				for await (const frame of reader) {
					if (typeof frame?.data !== "string" || Buffer.byteLength(frame.data) > 128 * 1024) throw badRequest();
					channel.write(frame.data);
				}
				await channel.end();
				return;
			}
			if (!methods.get(method)?.(args)) throw badRequest();
			if (hostUnifiedOnlyMethods.has(method) && !isHostUnified) {
				throw new ApiProblem(403, "forbidden", "forbidden");
			}
			const invoke = () => executor[method](...args);
			let result;
			if (recoveryMethods.has(method)) {
				// A replacement API reaches recovery through this queue. A lost
				// socket does not stop work that the executor has already started.
				const recovery = recoveryTail.then(() => { if (!socket.destroyed) return invoke(); });
				recoveryTail = recovery.catch(() => {});
				result = await recovery;
			} else {
				result = await invoke();
			}
			if (method === "listSessions") {
				result = result.map(({ sessionId, workspaceId, state, name, hostInstanceId, latestAssistantPreview, repoDisplayLabel, hostCwd, hostHomeDir, origin, worktreeMode, updatedAt, createdAt }) => ({
					sessionId, workspaceId, state, name, hostInstanceId,
					...(latestAssistantPreview !== undefined && { latestAssistantPreview }),
					...(repoDisplayLabel !== undefined && { repoDisplayLabel }),
					...(isHostUnified && typeof hostCwd === "string" && hostCwd && { hostCwd }),
					...(isHostUnified && typeof hostHomeDir === "string" && hostHomeDir && { hostHomeDir }),
					...(origin !== undefined && { origin }),
					...(worktreeMode !== undefined && { worktreeMode }),
					...(typeof updatedAt === "number" && Number.isFinite(updatedAt) && { updatedAt }),
					...(typeof createdAt === "number" && Number.isFinite(createdAt) && { createdAt }),
				}));
			}
			endLine(socket, { ok: true, result });
		} catch (error) {
			if (!socket.destroyed && !socket.writableEnded) {
				const { status, code } = errorBody(error);
				try { endLine(socket, { ok: false, status, code, operationObservations: error.operationObservations }); }
				catch { socket.destroy(); }
			}
		} finally {
			clearTimeout(timer);
			channel?.destroy();
			if (!socket.writableEnded) socket.destroy();
		}
	}

	return { server, async close() {
		const drained = new Promise((resolve) => server.close(resolve));
		for (const socket of sockets) socket.destroy();
		await drained;
		await Promise.all(pending);
	} };
}

async function* readLines(socket) {
	socket.setEncoding("utf8");
	let buffer = "";
	for await (const chunk of socket) {
		buffer += chunk;
		let end;
		while ((end = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			if (Buffer.byteLength(line) > MAX_LINE) throw badRequest();
			yield JSON.parse(line);
		}
		if (Buffer.byteLength(buffer) > MAX_LINE) throw badRequest();
	}
}

function encode(value) {
	const line = JSON.stringify(value) + "\n";
	if (Buffer.byteLength(line) > MAX_LINE) throw new ApiProblem(503, "executor_message_limit", "executor_message_limit");
	return line;
}
function writeLine(socket, value) { socket.write(encode(value)); }
function endLine(socket, value) { if (!socket.writableEnded && !socket.destroyed) socket.end(encode(value)); }
function writeAttach(socket, value) {
	if (socket.writableEnded || socket.destroyed) return;
	if (socket.writableLength + Buffer.byteLength(value.data) > MAX_BUFFERED_ATTACH) socket.destroy();
	else writeLine(socket, value);
}
function badRequest() { return new ApiProblem(400, "invalid_executor_request", "invalid_executor_request"); }
function unavailable() { return new ApiProblem(503, "executor_unavailable", "executor_unavailable"); }
