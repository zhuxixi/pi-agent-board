// Uses the real component with the TUI/render seam from pty-attach-restart-scenario.ts.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { dashboardAttachLoop } from "../src/commands/agent-board.ts";
import { TERMINAL_FRAME_VERSION } from "../src/core/terminal-attach-protocol.mjs";
import { createRemoteApi } from "../src/remote/http-api.mjs";
import { openAttachTransport } from "../src/remote/client-attach-transport.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";
import { PtyAttachComponent, type PtyAttachResult } from "../src/ui/pty-attach.ts";
import { remoteTlsCertificates } from "./remote-tls.mjs";

async function waitFor(label: string, predicate: () => boolean) {
	for (let i = 0; i < 400; i++) {
		if (predicate()) return;
		await sleep(10);
	}
	assert.fail(`Timed out waiting for ${label}`);
}

const cleanup: Array<() => void> = [];
const { tls, clients: { operator, outsider } } = remoteTlsCertificates({ after: (fn: () => void) => cleanup.push(fn) }, ["operator", "outsider"]);
const dir = mkdtempSync(join(tmpdir(), "remote-attach-"));
const endpoint = join(dir, "host.sock");
const ask = "Question: type yes";
const live = "Live after snapshot";
const answer = "Answer accepted café";
const mouse = "\x1b[<64;4;3M";
const received: Array<Record<string, unknown>> = [];
const peers = new Set<import("node:net").Socket>();
let lastSeq = 0;
let finishAnswer: (() => void) | undefined;
let archiving = false;
let closeAdmittedAttach: ((id: string) => void) | undefined;
let api: ReturnType<typeof createRemoteApi>;
let component: PtyAttachComponent | undefined;
let port = 0;
const clientTls = { ...operator, ca: tls.ca, servername: "localhost" };
const url = () => `wss://127.0.0.1:${port}/v1/sessions/session/attach`;

const host = createServer((socket) => {
	peers.add(socket);
	socket.setEncoding("utf8");
	socket.on("error", () => {});
	socket.on("close", () => peers.delete(socket));
	let buffer = "";
	const encode = (frame: object) => JSON.stringify(frame) + "\n";
	const send = (frame: object) => socket.write(encode(frame));
	const output = (data: string) => send({ type: "output", seq: ++lastSeq, data });
	socket.on("data", (chunk) => {
		buffer += chunk;
		for (let end; (end = buffer.indexOf("\n")) >= 0;) {
			const msg = JSON.parse(buffer.slice(0, end));
			buffer = buffer.slice(end + 1);
			received.push(msg);
			switch (msg.type) {
				case "hello":
					send({ type: "hello", generation: "host-gen", editorEmpty: true });
					break;
				case "subscribe_terminal":
					if (msg.sinceSeq === lastSeq) {
						output(`Reconnected at cursor ${lastSeq}\r\n`);
						break;
					}
					send({ type: "snapshot_begin", generation: "host-gen", cols: 80, rows: 22, snapshotSeq: lastSeq });
					send({ type: "snapshot_frame", frameVersion: TERMINAL_FRAME_VERSION, data: `\x1b[2J\x1b[H${ask}\r\n` });
					send({ type: "snapshot_end", nextSeq: lastSeq + 1, scrollbackLines: 0 });
					break;
				case "input":
					if (msg.data === "yes\r") {
						const bytes = Buffer.from(encode({ type: "output", seq: ++lastSeq, data: `${answer}\r\n` }));
						const split = bytes.indexOf(Buffer.from("é")) + 1;
						// Send the second half only after the client sees the first half.
						finishAnswer = () => socket.write(bytes.subarray(split));
						socket.write(bytes.subarray(0, split));
					} else if (msg.data === "enable-alt") output("\x1b[?1049hAlternate screen");
					break;
				case "detach": socket.end(); break;
			}
		}
	});
	// The test controls when live bytes arrive so it can verify the snapshot alone first.
	sendLive = () => output(`${live}\r\n`);
});
let sendLive: () => void;
const target = { kind: "pty", socketPath: endpoint, instanceId: "host-1" };
const session = { sessionId: "session", workspaceId: "demo", name: "Remote question", state: "current" };
const executor = {
	listSessions: () => [{ ...session, state: archiving ? "archiving" : "current" }],
	isArchivePending: () => archiving,
	resolveAttachTarget: async () => target,
	resolveAttachTargetSync: () => target,
	setAttachCloser(close: (id: string) => void) {
		closeAdmittedAttach = close;
		return () => { closeAdmittedAttach = undefined; };
	},
};
const authorizer = {
	authorize({ certificateFingerprint }: { certificateFingerprint: string }) {
		if (certificateFingerprint !== operator.fingerprint) throw new Error("forbidden");
		return { principalId: "operator" };
	},
};
async function startApi() {
	api = createRemoteApi({ store: { getSessionSnapshot() {}, readEventsAfter() {} }, executor, registry: {}, authorizer, tls });
	api.server.listen(port, "127.0.0.1");
	await once(api.server, "listening");
	port = (api.server.address() as import("node:net").AddressInfo).port;
}
const tui = { terminal: { rows: 24, cols: 80, columns: 80, write() {} }, requestRender() {} };
const passthrough = (_c: string, text: string) => text;
const theme = { fg: passthrough, bg: passthrough, bold: (text: string) => text, italic: (text: string) => text };
let outcome: PtyAttachResult | undefined;
function mountAttach() {
	outcome = undefined;
	component = new PtyAttachComponent(tui as never, theme, {} as never, (value) => { outcome = value; }, {
		title: session.name,
		transportFactory: () => {
			const transport = openAttachTransport({ url: url(), tls: clientTls });
			transport.on("data", (chunk: Buffer) => {
				if (finishAnswer && chunk.includes("Answer accepted caf")) {
					finishAnswer();
					finishAnswer = undefined;
				}
			});
			return transport as never;
		},
	});
	return component;
}
const render = () => component!.render(tui.terminal.cols).join("\n");

try {
	host.listen(endpoint);
	await once(host, "listening");
	await startApi();
	const attached = mountAttach();
	await waitFor("snapshot question", () => render().includes(ask));
	assert.equal(render().includes(live), false);
	sendLive!();
	await waitFor("rendered live output after the question", () => render().includes(live));
	assert.ok(render().indexOf(ask) < render().indexOf(live));
	attached.handleInput("yes\r");
	await waitFor("answer with split UTF-8 decoded", () => render().includes(answer));
	assert.ok(received.some((frame) => frame.type === "input" && frame.data === "yes\r"));
	attached.handleInput("enable-alt");
	await waitFor("alternate screen", () => render().includes("Alternate screen"));
	assert.deepEqual(attached.handleMouse({ x: 3, y: 3, screenX: 3, screenY: 3, width: 80, height: 22, shift: false, alt: false, ctrl: false, type: "wheel", button: "none", wheelDelta: -1 }), { handled: true, render: false });
	tui.terminal.cols = tui.terminal.columns = 90;
	render();
	await waitFor("mouse and resize frames", () => received.some((frame) => frame.type === "input" && frame.data === mouse)
		&& received.some((frame) => frame.type === "resize" && frame.cols === 90 && frame.rows === 22));

	const droppedCursor = lastSeq;
	for (const socket of peers) socket.destroy();
	await waitFor("live render after channel drop", () => render().includes(`Reconnected at cursor ${droppedCursor}`));
	assert.ok(received.some((frame) => frame.type === "subscribe_terminal" && frame.sinceSeq === droppedCursor));

	const restartCursor = lastSeq;
	await api.close();
	await startApi();
	await waitFor("live render after API restart", () => render().includes(`Reconnected at cursor ${restartCursor}`));
	assert.ok(received.some((frame) => frame.type === "subscribe_terminal" && frame.sinceSeq === restartCursor));
	assert.equal(outcome, undefined);
	attached.handleInput("\x1b[1;5D");
	assert.deepEqual(outcome, { action: "detached" });
	await waitFor("delivered detach", () => received.some((frame) => frame.type === "detach"));
	attached.dispose();

	const denied = new WebSocket(url(), { ...outsider, ca: tls.ca, servername: "localhost" });
	const [error] = await once(denied, "error");
	assert.match(error.message, /403/);

	// Drive the command's dashboard and attach callbacks with the actual components.
	const calls: string[] = [];
	const remoteRows = [session, { ...session, sessionId: "neighbor", name: "Neighbor" }].map(({ sessionId, name }) => ({
		meta: { id: sessionId, name, remote: { workerId: "worker", workspaceId: "demo" }, sessionFile: "", repoCwd: dir, createdAt: 1 },
		state: { semanticState: "working", summary: name }, alive: true, hostActive: false,
	}));
	const service = { root: dir, rows: () => [], getRoot: () => dir, reconcile: async () => {}, getLaunchPrefs: () => null };
	const backend = {
		rows: () => remoteRows,
		async stop(id: string) { calls.push(`stop ${id}`); return { ok: true }; },
		async attachTarget(id: string) { calls.push(`target ${id}`); return { url: url() }; },
		attachTls: () => clientTls,
		async archive(id: string) { calls.push(`archive ${id}`); remoteRows.shift(); return { ok: true }; },
	};
	let opens = 0;
	let archiveFromWorker = true;
	const ctx = {
		cwd: dir, sessionManager: { getSessionFile: () => undefined }, modelRegistry: { getAvailable: () => [] },
		ui: {
			setWorkingVisible() {}, setTitle() {}, setHeader() {}, setFooter() {},
			notify(message: string) { assert.fail(message); },
			async custom(factory: Function) {
				let decision: unknown;
				const view = factory(tui, theme, {}, (value: unknown) => { decision = value; });
				try {
					if (view instanceof PtyAttachComponent) {
						await waitFor("command attach snapshot", () => view.render(90).join("\n").includes(ask));
						if (archiveFromWorker) {
							archiving = true;
							closeAdmittedAttach!(session.sessionId);
							await waitFor("archive closes the command attach view", () => (decision as PtyAttachResult)?.action === "closed");
						} else {
							view.handleInput("\x18");
							view.handleInput("y");
						}
					} else {
						assert.ok(view instanceof DashboardComponent);
						if (++opens === 1) {
							view.handleInput("\x1b[C");
							view.handleInput("y");
						} else {
							if (archiveFromWorker) {
								assert.ok(archiving);
							} else {
								assert.equal((view as any).selectedId, "remote:worker:neighbor");
								assert.match(view.render(90).join("\n"), /Deleted "Remote question"/);
							}
							view.handleInput("\x1b");
						}
					}
					assert.ok(decision, "custom overlay returned a result");
					return decision;
				} finally {
					view.dispose();
				}
			},
		},
	};
	await dashboardAttachLoop(ctx as never, service as never, dir, "remote:worker:session", undefined, backend as never);
	assert.equal(opens, 2, "worker archive reopens the dashboard");
	assert.deepEqual(calls, ["stop session", "target session"]);

	archiveFromWorker = archiving = false;
	opens = 0;
	calls.length = 0;
	await dashboardAttachLoop(ctx as never, service as never, dir, "remote:worker:session", undefined, backend as never);
	assert.deepEqual(calls, ["stop session", "target session", "archive session"]);
} finally {
	component?.dispose();
	await api?.close();
	for (const socket of peers) socket.destroy();
	await new Promise<void>((resolve) => host.close(() => resolve()));
	rmSync(dir, { recursive: true, force: true });
	for (const fn of cleanup) fn();
}
