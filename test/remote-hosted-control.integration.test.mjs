import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	createHostedControlCore,
	installHostedControl,
	registerHostedControlLifecycle,
} from "../src/remote/hosted-control-server.ts";
import { reduceRunObservation } from "../src/remote/run-lifecycle.mjs";
import { fakePiApi, fakePiContext, fakeService } from "../test-support/remote-fakes.mjs";

const ENTRY = fileURLToPath(new URL("../src/index.ts", import.meta.url));

function lifecycleControl(options = {}) {
	const ctx = options.ctx ?? fakePiContext();
	const pi = fakePiApi(ctx);
	const observations = [];
	const ctl = createHostedControlCore(ctx, {
		instanceId: "h1",
		clock: options.clock ?? fakeClock(),
		onObservation: (observation) => {
			observations.push(observation);
		},
		...options,
	});
	registerHostedControlLifecycle(pi, ctl);
	return { ctx, pi, ctl, observations };
}

function fakeClock() {
	let nextId = 1;
	const jobs = new Map();
	return {
		setTimeout(callback) {
			const id = nextId++;
			jobs.set(id, callback);
			return id;
		},
		clearTimeout(id) {
			jobs.delete(id);
		},
		fire() {
			for (const [id, callback] of [...jobs]) {
				jobs.delete(id);
				callback();
			}
		},
		size() {
			return jobs.size;
		},
	};
}

test("A04: agent_end is progress, settled is terminal, stale stop cannot abort", async () => {
	const { ctx, pi, ctl, observations } = lifecycleControl();
	assert.equal((await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" })).code, "submitted");
	assert.equal(ctl.activeRun().runId, "r1");
	assert.equal(ctx.pendingPrompts(), 1);

	await pi.emit("agent_start");
	await pi.emit("agent_end", { messages: [], willRetry: true });
	assert.equal(ctl.activeRun().phase, "active");
	assert.equal((await ctl.handle({ type: "abort", operationId: "o2", runId: "other" })).code, "stale_run");
	assert.equal((await ctl.handle({ type: "abort", operationId: "o3", runId: "r1", instanceId: "other-host" })).code, "stale_host");
	assert.equal(ctx.aborts.length, 0);

	assert.equal((await ctl.handle({ type: "abort", operationId: "o4", runId: "r1", instanceId: "h1" })).code, "abort_requested");
	assert.equal(ctx.aborts.length, 1);
	await pi.emit("agent_settled", { aborted: true });
	assert.equal(ctl.activeRun(), null);
	assert.equal(ctx.pendingPrompts(), 0);
	assert.equal(observations.at(-1).kind, "agent_settled");
	assert.equal(observations.at(-1).runId, "r1");
	assert.equal(observations.at(-1).payload.aborted, true);
	assert.equal((await ctl.handle({ type: "abort", operationId: "o5", runId: "r1" })).code, "stale_run");
	assert.equal(ctx.aborts.length, 1);
});

test("A04: submission binds identity before Pi and admits one idle pending prompt", async () => {
	let boundAtPrompt = null;
	let ctl;
	const ctx = fakePiContext({
		onPrompt: () => {
			boundAtPrompt = { ...ctl.activeRun() };
		},
	});
	({ ctl } = lifecycleControl({ ctx }));
	ctx.setIdle(false);
	assert.equal((await ctl.handle({ type: "submit", operationId: "busy", runId: "busy", text: "no" })).code, "session_busy");
	assert.equal(ctx.prompts.length, 0);

	ctx.setIdle(true);
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	assert.deepEqual(boundAtPrompt, { runId: "r1", hostInstanceId: "h1", phase: "submitted", aborted: null });
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "second" })).code, "run_pending");
	assert.deepEqual(ctx.prompts.map((prompt) => prompt.text), ["work"]);
});

test("A04: natural settlement and compaction retain one run identity", async () => {
	const { ctx, pi, ctl, observations } = lifecycleControl();
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await pi.emit("agent_start");
	await pi.emit("session_before_compact", { preparation: {} });
	await pi.emit("session_compact", { result: {} });
	await pi.emit("message_end", { message: { role: "assistant" } });
	await pi.emit("agent_end", { messages: [], willRetry: false });
	assert.equal(ctl.activeRun().phase, "active");
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctx.aborts.length, 0);
	assert.equal(ctl.activeRun(), null);
	assert.equal(observations.at(-1).payload.aborted, false);
	assert.ok(observations.some((observation) => observation.kind === "session_before_compact"));
	assert.ok(observations.some((observation) => observation.kind === "session_compact"));
	assert.ok(observations.some((observation) => observation.kind === "message_end"));
});

test("A04: start deadline is outcome_unknown and a later matching observation resolves it", async () => {
	const clock = fakeClock();
	const { pi, ctl, observations } = lifecycleControl({ clock, startDeadlineMs: 25 });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	assert.equal(clock.size(), 1);
	clock.fire();
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.equal(observations.at(-1).kind, "outcome_unknown");
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "retry" })).code, "run_pending");

	await pi.emit("agent_start");
	assert.equal(ctl.activeRun().phase, "active");
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun(), null);
	assert.equal(observations.at(-1).kind, "agent_settled");
});

test("A04: observed agent_start cancels the bounded start deadline", async () => {
	const clock = fakeClock();
	const { pi, ctl, observations } = lifecycleControl({ clock });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await pi.emit("agent_start");
	assert.equal(clock.size(), 0);
	clock.fire();
	assert.equal(ctl.activeRun().phase, "active");
	assert.equal(observations.some((observation) => observation.kind === "outcome_unknown"), false);
});

test("A04: observations are retained until adapter acknowledgement", async () => {
	const { pi, ctl } = lifecycleControl();
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	const submitted = ctl.pendingObservations().find((observation) => observation.kind === "submitted");
	assert.ok(submitted);
	assert.equal((await ctl.handle({ type: "ack", observationId: "missing" })).code, "unknown_observation");
	assert.ok(ctl.pendingObservations().some((observation) => observation.observationId === submitted.observationId));
	assert.equal((await ctl.handle({ type: "ack", observationId: submitted.observationId })).code, "acknowledged");
	assert.equal(ctl.pendingObservations().some((observation) => observation.observationId === submitted.observationId), false);

	await pi.emit("agent_start");
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun(), null);
	assert.ok(ctl.pendingObservations().some((observation) => observation.kind === "agent_settled"));
});

test("run lifecycle reducer is identity-fenced and treats only settled as terminal", () => {
	const bound = reduceRunObservation(null, { kind: "submitted", runId: "r1", hostInstanceId: "h1" });
	assert.deepEqual(bound, { runId: "r1", hostInstanceId: "h1", phase: "submitted", aborted: null });
	const active = reduceRunObservation(bound, { kind: "agent_end", runId: "r1", hostInstanceId: "h1", payload: { willRetry: true } });
	assert.equal(active.phase, "active");
	assert.equal(reduceRunObservation(active, { kind: "agent_settled", runId: "other", hostInstanceId: "h1", payload: { aborted: true } }), active);
	assert.equal(reduceRunObservation(active, { kind: "agent_settled", runId: "r1", hostInstanceId: "other", payload: { aborted: true } }), active);
	assert.deepEqual(reduceRunObservation(active, { kind: "agent_settled", runId: "r1", hostInstanceId: "h1", payload: { aborted: false } }), {
		runId: "r1",
		hostInstanceId: "h1",
		phase: "settled",
		aborted: false,
	});
});

test("A04: dedicated socket requires host hello and acknowledges retained observations", async (t) => {
	const directory = mkdtempSync(join(tmpdir(), "remote-hosted-control-"));
	const ctx = fakePiContext();
	const pi = fakePiApi(ctx);
	let apiPrompts = 0;
	const sendUserMessage = pi.sendUserMessage;
	pi.sendUserMessage = (text) => {
		apiPrompts += 1;
		sendUserMessage(text);
	};
	const control = installHostedControl(pi, {
		viewId: "v1",
		instanceId: "h1",
		context: ctx,
		endpointPath: join(directory, "control.sock"),
		onObservation: () => {},
	});
	const socket = createConnection(control.endpointPath);
	const messages = [];
	let buffer = "";
	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line) messages.push(JSON.parse(line));
			newline = buffer.indexOf("\n");
		}
	});
	t.after(() => {
		socket.destroy();
		control.close();
		rmSync(directory, { recursive: true, force: true });
	});

	await waitFor(() => messages.some((message) => message.type === "hello"));
	socket.write(`${JSON.stringify({ type: "hello", instanceId: "other-host" })}\n`);
	await waitFor(() => messages.some((message) => message.code === "stale_host"));
	socket.write(`${JSON.stringify({ type: "hello", instanceId: "h1" })}\n`);
	await waitFor(() => messages.filter((message) => message.type === "hello").length >= 2);
	socket.write(`${JSON.stringify({ type: "submit", operationId: "o1", runId: "r1", text: "work" })}\n`);
	await waitFor(() => messages.some((message) => message.operationId === "o1" && message.code === "submitted"));
	const submitted = await waitFor(() => messages.find((message) => message.type === "observation" && message.kind === "submitted"));
	socket.write(`${JSON.stringify({ type: "ack", observationId: submitted.observationId })}\n`);
	await waitFor(() => messages.some((message) => message.code === "acknowledged" && message.observationId === submitted.observationId));
	assert.deepEqual(ctx.prompts.map((prompt) => prompt.text), ["work"]);
	assert.equal(apiPrompts, 1, "the installer uses pi.sendUserMessage, not a context-only fake seam");
});

test("A04: remote load hook requires both child flags and bypasses legacy agent_end", () => {
	const source = readFileSync(ENTRY, "utf8");
	assert.match(source, /AGENT_BOARD_CHILD === "1"\s*&&\s*process\.env\.AGENT_BOARD_REMOTE_WORKER === "1"/);
	assert.match(source, /pi\.on\("agent_end"[\s\S]*?if \(!isRemoteWorkerChild\)/);
});

test("remote fake service exposes PTY availability without launching", async () => {
	const unavailable = fakeService({ ptyAvailable: false });
	assert.deepEqual(await unavailable.ensureReservedSession({ viewId: "v1" }), { ok: false, error: "pty_unavailable" });
	assert.equal(unavailable.launches.length, 1);
	const available = fakeService();
	assert.equal((await available.ensureReservedSession({ viewId: "v1", worktreePath: "/work" })).hostInstanceId, "h1");
});

async function waitFor(find, timeoutMs = 2_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = find();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail("timed out waiting for socket message");
}
