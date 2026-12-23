// Issue #324: unit tests for the supervised hosted frame-witness reconnect lifecycle.
import assert from "node:assert/strict";
import test from "node:test";

import { createHostedFrameWitnessSupervisor } from "../src/core/hosted-frame-witness.mjs";

const TOKEN_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function fakeScheduler() {
	const pending = [];
	let nextId = 1;
	let now = 0;
	return {
		pending,
		timeout(fn, ms) {
			const handle = nextId++;
			pending.push({ handle, fn, ms, due: now + ms });
			return handle;
		},
		clear(handle) {
			const i = pending.findIndex((p) => p.handle === handle);
			if (i >= 0) pending.splice(i, 1);
		},
		fireOne(at) {
			now = at;
			const due = pending.filter((p) => p.due <= at).sort((a, b) => a.due - b.due)[0];
			if (!due) return null;
			this.clear(due.handle);
			due.fn();
			return due;
		},
	};
}

function fakeSocket() {
	const sent = [];
	const handlers = {};
	return {
		sent,
		destroyed: false,
		listenersRemoved: false,
		unrefed: false,
		throwOnWrite: false,
		write(line) {
			if (this.throwOnWrite) throw new Error("EPIPE");
			sent.push(line);
		},
		destroy() {
			this.destroyed = true;
		},
		removeAllListeners() {
			this.listenersRemoved = true;
			for (const key of Object.keys(handlers)) delete handlers[key];
		},
		unref() {
			this.unrefed = true;
		},
		on(event, fn) {
			handlers[event] = fn;
		},
		emit(event, arg) {
			handlers[event]?.(arg);
		},
	};
}

function createFakeUi({ mode = "fullscreen", hasFocusApi = true, failMarker = false } = {}) {
	const written = [];
	class FakeTerminal {
		get columns() {
			return 80;
		}
		get rows() {
			return 24;
		}
		write(text) {
			if (failMarker && text.startsWith("\u001bP>")) throw new Error("marker boom");
			written.push(text);
		}
		hideCursor() {}
		showCursor() {}
		start() {}
		stop() {}
	}
	const terminal = new FakeTerminal();
	const widgets = new Map();
	const renderRequests = [];
	const tui = {
		mode,
		terminal,
		focus: { id: "editor" },
		...(hasFocusApi ? { getFocusedComponent() { return this.focus; } } : {}),
		hasOverlay: () => false,
		requestRender(force) {
			renderRequests.push(force);
		},
	};
	const ui = {
		setWidget(key, factory, options) {
			const prev = widgets.get(key);
			prev?.component?.dispose?.();
			widgets.set(key, { component: factory(tui, {}), options });
		},
	};
	return { terminal, written, widgets, tui, ui, renderRequests };
}

test("issue #324: supervisor connects, enables, forwards intent, and reconnects with a fresh reporter after socket drop", () => {
	const sched = fakeScheduler();
	const { ui, terminal, renderRequests } = createFakeUi();
	const first = fakeSocket();
	const second = fakeSocket();
	const sockets = [first, second];
	let connects = 0;

	const supervisor = createHostedFrameWitnessSupervisor({
		connect: () => sockets[connects++],
		sessionEpoch: 1,
		ui,
		scheduler: sched,
		initialBackoffMs: 500,
		maxBackoffMs: 5000,
	});
	supervisor.start();
	assert.equal(connects, 1);
	assert.equal(first.unrefed, true);

	first.emit("connect");
	assert.deepEqual(JSON.parse(first.sent[0]), {
		type: "hello",
		clientId: "frame-reporter",
		frameWitness: { protocol: 1, sessionEpoch: 1 },
	});
	first.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_1, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
	const firstReporter = supervisor.currentReporter();
	assert.equal(firstReporter.state, "enabled");
	assert.notEqual(Object.getOwnPropertyDescriptor(terminal, "write"), undefined, "own shadows installed");

	// Intents are forwarded to the active reporter.
	first.emit("data", `${JSON.stringify({ type: "frame_witness_intent", instanceId: "inst-1", requestId: "fw-1", geometryRevision: 1, cols: 100, rows: 30 })}\n`);
	assert.equal(renderRequests.length, 1);

	// Socket drops -> dead reporter is disposed cleanly (shadows restored), reconnect scheduled at 500ms.
	first.emit("close");
	assert.equal(firstReporter.state, "disposed", "dropped reporter is disposed and never re-armed");
	assert.equal(first.destroyed, true);
	assert.equal(Object.getOwnPropertyDescriptor(terminal, "write"), undefined, "shadows restored during drop");
	assert.equal(sched.pending.length, 1);
	assert.equal(sched.pending[0].ms, 500);

	// Reconnect creates a brand-new AttachFrameReporter instance and re-enables cleanly.
	sched.fireOne(500);
	assert.equal(connects, 2);
	second.emit("connect");
	assert.deepEqual(JSON.parse(second.sent[0]), {
		type: "hello",
		clientId: "frame-reporter",
		frameWitness: { protocol: 1, sessionEpoch: 1 },
	});
	second.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_2, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
	const secondReporter = supervisor.currentReporter();
	assert.notEqual(secondReporter, firstReporter, "reconnect constructs a fresh reporter instance");
	assert.equal(secondReporter.state, "enabled");
	assert.notEqual(Object.getOwnPropertyDescriptor(terminal, "write"), undefined, "own shadows reinstalled");

	supervisor.stop("session-shutdown");
	assert.equal(secondReporter.state, "disposed");
	assert.equal(second.destroyed, true);
	assert.deepEqual(JSON.parse(second.sent.at(-1)), { type: "frame_witness_bye", reason: "session-shutdown" });
	assert.equal(sched.pending.length, 0);
});

test("issue #324: supervisor retries with capped exponential backoff and resets backoff after successful enable", () => {
	const sched = fakeScheduler();
	const { ui } = createFakeUi();
	let attempts = 0;
	let nextSocket = null;
	const supervisor = createHostedFrameWitnessSupervisor({
		connect: () => {
			attempts += 1;
			if (!nextSocket) throw new Error("ENOENT");
			const s = nextSocket;
			nextSocket = null;
			return s;
		},
		sessionEpoch: 1,
		ui,
		scheduler: sched,
		initialBackoffMs: 500,
		maxBackoffMs: 5000,
	});
	supervisor.start();
	assert.equal(attempts, 1);

	let t = 0;
	for (const expectedGap of [500, 1000, 2000, 4000, 5000, 5000]) {
		assert.equal(sched.pending[0].ms, expectedGap);
		const before = attempts;
		sched.fireOne(t + expectedGap);
		assert.equal(attempts, before + 1);
		t += expectedGap;
	}

	// Server recovers -> enable resets backoff back to initialBackoffMs (500ms).
	const recovered = fakeSocket();
	nextSocket = recovered;
	sched.fireOne(t + 5000);
	t += 5000;
	recovered.emit("connect");
	recovered.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_1, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
	assert.equal(supervisor.currentReporter().state, "enabled");

	// A later socket error uses the reset 500ms initial backoff, not 5000ms.
	recovered.emit("error");
	assert.equal(sched.pending.length, 1);
	assert.equal(sched.pending[0].ms, 500);
	supervisor.stop("test");
	assert.equal(sched.pending.length, 0);
});

test("issue #324: onUnavailable marker failure and unsupported negotiation stop permanently without reconnecting", () => {
	// 1. Marker write failure triggers onUnavailable -> permanently stopped, no reconnect timer.
	{
		const sched = fakeScheduler();
		const { ui, terminal, widgets } = createFakeUi({ failMarker: true });
		const sock = fakeSocket();
		const supervisor = createHostedFrameWitnessSupervisor({
			connect: () => sock,
			sessionEpoch: 1,
			ui,
			scheduler: sched,
		});
		supervisor.start();
		sock.emit("connect");
		sock.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_1, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
		// Trigger a real render + write so the marker write throws and fires onUnavailable.
		void terminal.columns;
		void terminal.rows;
		widgets.get("agent-board-frame-witness").component.render(80);
		terminal.write("\u001b[?2026h\u001b[1;1Hhi\u001b[?2026l");
		assert.equal(sock.destroyed, true, "unavailable reporter destroys socket");
		assert.equal(sched.pending.length, 0, "marker failure must not schedule reconnect");
		assert.equal(supervisor.currentReporter(), null);
	}

	// 2. Old/incompatible runner returning unsupported protocol stops without reconnecting.
	{
		const sched = fakeScheduler();
		const { ui } = createFakeUi();
		const sock = fakeSocket();
		const supervisor = createHostedFrameWitnessSupervisor({
			connect: () => sock,
			sessionEpoch: 1,
			ui,
			scheduler: sched,
		});
		supervisor.start();
		sock.emit("connect");
		sock.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 99, token: TOKEN_1, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
		assert.equal(sock.destroyed, true);
		assert.equal(sched.pending.length, 0, "unsupported runner must not trigger reconnect loop");
	}
});

test("issue #324: explicit stop cancels pending reconnect timer and is idempotent", () => {
	const sched = fakeScheduler();
	const { ui } = createFakeUi();
	const sock = fakeSocket();
	const supervisor = createHostedFrameWitnessSupervisor({
		connect: () => sock,
		sessionEpoch: 1,
		ui,
		scheduler: sched,
	});
	supervisor.start();
	supervisor.start(); // idempotent
	sock.emit("close");
	assert.equal(sched.pending.length, 1);
	supervisor.stop("session-shutdown");
	supervisor.stop("session-shutdown");
	assert.equal(sched.pending.length, 0);
	assert.equal(supervisor.currentReporter(), null);
});

test("issue #324: unsupported TUI focus API stops permanently and socket write errors trigger reconnect", () => {
	// 1. TUI without getFocusedComponent() makes reporter unsupported -> stop without reconnecting.
	{
		const sched = fakeScheduler();
		const { ui } = createFakeUi({ hasFocusApi: false });
		const sock = fakeSocket();
		const supervisor = createHostedFrameWitnessSupervisor({
			connect: () => sock,
			sessionEpoch: 1,
			ui,
			scheduler: sched,
		});
		supervisor.start();
		sock.emit("connect");
		sock.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_1, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
		assert.equal(sock.destroyed, true);
		assert.equal(sched.pending.length, 0, "unsupported TUI stops without reconnect loop");
	}

	// 2. Write throw during announce schedules reconnect and ignores malformed JSON lines.
	{
		const sched = fakeScheduler();
		const { ui } = createFakeUi();
		const first = fakeSocket();
		first.throwOnWrite = true;
		const second = fakeSocket();
		let calls = 0;
		const supervisor = createHostedFrameWitnessSupervisor({
			connect: () => (++calls === 1 ? first : second),
			sessionEpoch: 1,
			ui,
			scheduler: sched,
		});
		supervisor.start();
		first.emit("connect"); // announce() writes -> throws -> schedules reconnect
		assert.equal(first.destroyed, true);
		assert.equal(sched.pending.length, 1);
		sched.fireOne(500);
		second.emit("connect");
		second.emit("data", "not-json\n");
		second.emit("data", `${JSON.stringify({ type: "frame_witness_enable", protocol: 1, token: TOKEN_2, instanceId: "inst-1", sessionEpoch: 1 })}\n`);
		assert.equal(supervisor.currentReporter().state, "enabled");
		supervisor.stop("test");
	}
});
