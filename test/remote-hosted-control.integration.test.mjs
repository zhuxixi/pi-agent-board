import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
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
	const callbacks = new Map();
	return {
		setTimeout(callback) {
			const id = nextId++;
			jobs.set(id, callback);
			callbacks.set(id, callback);
			return id;
		},
		clearTimeout(id) {
			jobs.delete(id);
		},
		fire(id) {
			if (id !== undefined) {
				jobs.delete(id);
				callbacks.get(id)?.();
				return;
			}
			for (const [jobId, callback] of [...jobs]) {
				jobs.delete(jobId);
				callback();
			}
		},
		lastId() {
			return nextId - 1;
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

	await emitOwnedStart(pi, "work");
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
	await emitOwnedStart(pi, "work");
	await pi.emit("session_before_compact", { preparation: {} });
	await pi.emit("session_compact", { result: {} });
	// Pi can start another agent loop after agent_end without a new prompt.
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_start");
	await pi.emit("message_end", { message: { role: "assistant" } });
	await pi.emit("agent_end", { messages: [], willRetry: false });
	assert.equal(ctl.activeRun().phase, "active");
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctx.aborts.length, 0);
	assert.equal(ctl.activeRun(), null);
	assert.equal(observations.at(-1).payload.aborted, false);
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "next" })).code, "submitted");
	assert.ok(observations.some((observation) => observation.kind === "session_before_compact"));
	assert.ok(observations.some((observation) => observation.kind === "session_compact"));
	assert.ok(observations.some((observation) => observation.kind === "message_end"));
});

test("A04: start deadline is outcome_unknown and quarantines later matching work", async () => {
	const clock = fakeClock();
	const { pi, ctl, observations } = lifecycleControl({ clock, startDeadlineMs: 25 });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	assert.equal(clock.size(), 1);
	clock.fire();
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.equal(observations.at(-1).kind, "outcome_unknown");
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "retry" })).code, "run_pending");

	await emitOwnedStart(pi, "work");
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.equal(observations.at(-1).kind, "outcome_unknown");
});

test("A04: before_agent_start without agent_start still expires and quarantines the binding", async () => {
	const clock = fakeClock();
	const { pi, ctl, observations } = lifecycleControl({ clock });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await pi.emit("input", { text: "work", source: "extension" });
	await pi.emit("before_agent_start", { prompt: "work" });
	assert.equal(ctl.activeRun().phase, "submitted");
	clock.fire();
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.deepEqual(observations.at(-1).payload, { reason: "start_deadline" });
	await pi.emit("agent_start");
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "next" })).code, "run_pending");
});

test("A04: observed agent_start cancels the bounded start deadline", async () => {
	const clock = fakeClock();
	const { pi, ctl, observations } = lifecycleControl({ clock });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await emitOwnedStart(pi, "work");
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

	await emitOwnedStart(pi, "work");
	await pi.emit("agent_end", { messages: [] });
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

test("review critical 1: unrelated work cannot resolve or abort an unknown submission", async () => {
	const clock = fakeClock();
	const { ctx, pi, ctl } = lifecycleControl({ clock });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "bound prompt" });
	clock.fire();
	assert.equal(ctl.activeRun().phase, "outcome_unknown");

	await pi.emit("input", { text: "unrelated prompt", source: "interactive" });
	await pi.emit("before_agent_start", { prompt: "unrelated prompt" });
	await pi.emit("agent_start");
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.notEqual((await ctl.handle({ type: "abort", operationId: "stop", runId: "r1" })).code, "abort_requested");
	assert.equal(ctx.aborts.length, 0);
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
});

test("review critical 2: socket rejects stale command and hello identities before abort", async (t) => {
	const { ctx, pi, control } = reviewControl(t);
	const channel = await reviewChannel(control.endpointPath, t);
	await channel.hello();
	channel.send({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await waitFor(() => channel.messages.some((message) => message.operationId === "o1" && message.code === "submitted"));
	await emitOwnedStart(pi, "work");

	channel.send({ type: "abort", operationId: "stale-command", runId: "r1", instanceId: "old-host" });
	const stale = await waitFor(() => channel.messages.find((message) => message.operationId === "stale-command"));
	assert.equal(stale.code, "stale_host");
	assert.equal(ctx.aborts.length, 0);

	channel.send({ type: "hello", instanceId: "old-host" });
	await waitFor(() => channel.messages.some((message) => message.code === "stale_host" && !message.operationId));
	channel.send({ type: "abort", operationId: "after-stale-hello", runId: "r1", instanceId: "h1" });
	const unbound = await waitFor(() => channel.messages.find((message) => message.operationId === "after-stale-hello"));
	assert.equal(unbound.code, "hello_required");
	assert.equal(ctx.aborts.length, 0);
});

test("review important 1: reducer requires host identity and never reopens settlement", () => {
	const bound = reduceRunObservation(null, { kind: "submitted", runId: "r1", hostInstanceId: "h1" });
	const active = reduceRunObservation(bound, { kind: "agent_start", runId: "r1", hostInstanceId: "h1" });
	const settled = reduceRunObservation(active, { kind: "agent_settled", runId: "r1", hostInstanceId: "h1", payload: { aborted: false } });
	assert.equal(reduceRunObservation(settled, { kind: "agent_end", runId: "r1", hostInstanceId: "h1" }), settled);
	assert.equal(reduceRunObservation(settled, { kind: "start_deadline", runId: "r1", hostInstanceId: "h1" }), settled);
	assert.equal(reduceRunObservation(settled, { kind: "submitted", runId: "r1", hostInstanceId: "h1" }), settled);
	assert.equal(reduceRunObservation(active, { kind: "agent_start", runId: "r1" }), active);
	assert.equal(reduceRunObservation(active, { kind: "agent_settled", runId: "r1", payload: { aborted: true } }), active);
	assert.equal(reduceRunObservation(active, { kind: "agent_end", hostInstanceId: "h1" }), active);
	const next = reduceRunObservation(settled, { kind: "submitted", runId: "r2", hostInstanceId: "h1" });
	assert.equal(next.runId, "r2");
	assert.equal(next.phase, "submitted");
});

test("review important 2: late send rejection cannot change the next run or clear its timer", async () => {
	const clock = fakeClock();
	const ctx = fakePiContext();
	let rejectFirst;
	const { pi, ctl } = lifecycleControl({
		ctx,
		clock,
		sendUserMessage: (text) => {
			ctx.sendUserMessage(text);
			if (text === "one") return new Promise((_, reject) => {
				rejectFirst = reject;
			});
			return undefined;
		},
	});
	const first = ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "one" });
	await emitOwnedStart(pi, "one");
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: false });
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "two" })).code, "submitted");
	assert.equal(ctl.activeRun().runId, "r2");
	assert.equal(ctl.activeRun().phase, "submitted");
	assert.equal(clock.size(), 1);

	rejectFirst(new Error("late rejection"));
	assert.equal((await first).code, "outcome_unknown");
	assert.equal(ctl.activeRun().runId, "r2");
	assert.equal(ctl.activeRun().phase, "submitted");
	assert.equal(clock.size(), 1);
});

test("review important 3: split UTF-8 prompts survive the socket decoder", async (t) => {
	const { ctx, control } = reviewControl(t);
	const channel = await reviewChannel(control.endpointPath, t);
	await channel.hello();
	const text = "work \uD83E\uDD80 \uD83E\uDD80 \uD83E\uDD80";
	const payload = Buffer.from(`${JSON.stringify({ type: "submit", operationId: "o1", runId: "r1", text })}\n`, "utf8");
	// Split inside a multi-byte character rather than at a JavaScript boundary.
	const marker = Buffer.from("\uD83E\uDD80");
	const markerIndex = payload.indexOf(marker);
	channel.socket.write(payload.subarray(0, markerIndex + 1));
	await new Promise((resolve) => setTimeout(resolve, 5));
	channel.socket.write(payload.subarray(markerIndex + 1));
	await waitFor(() => channel.messages.some((message) => message.operationId === "o1" && message.code === "submitted"));
	assert.equal(ctx.prompts[0].text, text);
});

test("review important 3: command rejections become socket errors without unhandled rejection", async (t) => {
	const { pi, control } = reviewControl(t, {
		abort: () => {
			throw new Error("abort failed");
		},
	});
	const channel = await reviewChannel(control.endpointPath, t);
	await channel.hello();
	channel.send({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await waitFor(() => channel.messages.some((message) => message.operationId === "o1" && message.code === "submitted"));
	await emitOwnedStart(pi, "work");
	channel.send({ type: "abort", operationId: "stop", runId: "r1" });
	const result = await waitFor(() => channel.messages.find((message) => message.operationId === "stop"));
	assert.equal(result.code, "internal_error");
});

test("review important 4: bind collision cleanup preserves the other server's endpoint", async () => {
	const directory = mkdtempSync(join(tmpdir(), "remote-hosted-collision-"));
	const endpointPath = join(directory, "control.sock");
	const other = createServer();
	let control;
	try {
		other.listen(endpointPath);
		await once(other, "listening");
		const ctx = fakePiContext();
		const pi = fakePiApi(ctx);
		control = installHostedControl(pi, {
			viewId: "v1",
			instanceId: "h1",
			context: ctx,
			endpointPath,
			onObservation: () => {},
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		control.close();
		assert.equal(existsSync(endpointPath), true);
	} finally {
		control?.close();
		if (other.listening) await new Promise((resolve) => other.close(resolve));
		rmSync(directory, { recursive: true, force: true });
	}
});

test("review important 3: JSON null is rejected without dropping the connection", async (t) => {
	const { control } = reviewControl(t);
	const channel = await reviewChannel(control.endpointPath, t);
	await waitFor(() => channel.messages.some((message) => message.type === "hello"));
	channel.socket.write("null\n");
	await waitFor(() => channel.messages.some((message) => message.code === "invalid_message"));
	await channel.hello();
	assert.equal(channel.messages.at(-1).type, "hello");
});

test("review R2 critical: identical extension text cannot reassociate an unknown run", async () => {
	const clock = fakeClock();
	const { ctx, pi, ctl } = lifecycleControl({ clock });
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "identical" });
	clock.fire();
	assert.equal(ctl.activeRun().phase, "outcome_unknown");

	await emitOwnedStart(pi, "identical");
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.notEqual((await ctl.handle({ type: "abort", operationId: "stop", runId: "r1" })).code, "abort_requested");
	assert.equal(ctx.aborts.length, 0);
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
});

test("review R2 reducer: settled tombstones survive later runs and unknown is terminal", () => {
	const r1 = reduceRunObservation(null, { kind: "submitted", runId: "r1", hostInstanceId: "h1" });
	const r1Active = reduceRunObservation(r1, { kind: "agent_start", runId: "r1", hostInstanceId: "h1" });
	const r1Settled = reduceRunObservation(r1Active, { kind: "agent_settled", runId: "r1", hostInstanceId: "h1", payload: { aborted: false } });
	const r2 = reduceRunObservation(r1Settled, { kind: "submitted", runId: "r2", hostInstanceId: "h1" });
	const r2Active = reduceRunObservation(r2, { kind: "agent_start", runId: "r2", hostInstanceId: "h1" });
	const r2Settled = reduceRunObservation(r2Active, { kind: "agent_settled", runId: "r2", hostInstanceId: "h1", payload: { aborted: false } });
	assert.equal(reduceRunObservation(r2Settled, { kind: "submitted", runId: "r1", hostInstanceId: "h1" }), r2Settled);
	assert.equal(reduceRunObservation(r2Settled, { kind: "agent_end", runId: "r1", hostInstanceId: "h1" }), r2Settled);
	const unknown = reduceRunObservation(r2, { kind: "start_deadline", runId: "r2", hostInstanceId: "h1" });
	assert.equal(reduceRunObservation(unknown, { kind: "agent_start", runId: "r2", hostInstanceId: "h1" }), unknown);
});

test("review R4 reducer: active quarantine is identity-fenced and final", () => {
	const identity = { runId: "r1", hostInstanceId: "h1" };
	const submitted = reduceRunObservation(null, { ...identity, kind: "submitted" });
	const active = reduceRunObservation(submitted, { ...identity, kind: "agent_start" });
	assert.equal(reduceRunObservation(active, { ...identity, kind: "start_deadline" }), active);
	assert.equal(reduceRunObservation(active, { ...identity, kind: "outcome_unknown", hostInstanceId: "other" }), active);
	const unknown = reduceRunObservation(active, { ...identity, kind: "outcome_unknown" });
	assert.deepEqual(unknown, { ...identity, phase: "outcome_unknown", aborted: null });
	assert.equal(reduceRunObservation(unknown, { ...identity, kind: "agent_settled" }), unknown);
	assert.equal(reduceRunObservation(unknown, { ...identity, kind: "submitted", runId: "r2" }), unknown);
});

test("review R2 attempts: stale rejection and timeout cannot touch a same-ID attempt", async () => {
	const clock = fakeClock();
	const ctx = fakePiContext();
	let rejectFirst;
	const { pi, ctl } = lifecycleControl({
		ctx,
		clock,
		sendUserMessage: (text) => {
			ctx.sendUserMessage(text);
			if (text === "one") return new Promise((_, reject) => {
				rejectFirst = reject;
			});
			return undefined;
		},
	});
	const first = ctl.handle({ type: "submit", operationId: "o1", runId: "same-run", text: "one" });
	const firstTimeout = clock.lastId();
	await emitOwnedStart(pi, "one");
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: false });
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "same-run", text: "two" })).code, "submitted");
	assert.equal(clock.size(), 1);

	clock.fire(firstTimeout);
	rejectFirst(new Error("late rejection"));
	assert.equal((await first).code, "outcome_unknown");
	assert.equal(ctl.activeRun().runId, "same-run");
	assert.equal(ctl.activeRun().phase, "submitted");
	assert.equal(clock.size(), 1);
});

test("review R2 socket: invalid identifiers receive safe bounded errors before dispatch", async (t) => {
	const { ctx, pi, control } = reviewControl(t);
	const channel = await reviewChannel(control.endpointPath, t);
	await channel.hello();
	channel.send({ type: "submit", operationId: "o1", runId: "r1", text: "work" });
	await waitFor(() => channel.messages.some((message) => message.operationId === "o1" && message.code === "submitted"));
	await emitOwnedStart(pi, "work");

	const deepOperationId = `${"[".repeat(10_000)}"deep"${"]".repeat(10_000)}`;
	channel.socket.write(`{"type":"abort","operationId":${deepOperationId},"runId":"r1"}\n`);
	await waitFor(() => channel.messages.some((message) => message.code === "invalid_message"));
	channel.send({ type: "abort", operationId: "too-long", runId: "r".repeat(129) });
	await waitFor(() => channel.messages.filter((message) => message.code === "invalid_message").length >= 2);
	assert.equal(ctx.aborts.length, 0);
	await channel.hello();
});

test("review R4: overlapping prompt quarantines the run before an idle settlement", async () => {
	const { ctx, pi, ctl, observations } = lifecycleControl();
	await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "owned" });
	await emitOwnedStart(pi, "owned");
	assert.equal(ctx.isIdle(), false);
	await pi.emit("before_agent_start", { prompt: "unrelated" });
	const atOverlap = ctl.activeRun();
	const quarantine = observations.at(-1);
	const stopWhileBusy = await ctl.handle({ type: "abort", operationId: "stop-busy", runId: "r1" });

	// Pi's finally resets the session-active flag even though the overlapping
	// prompt was rejected and the original loop has yet to emit agent_end.
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctx.isIdle(), true);
	assert.equal(ctx.hasPendingMessages(), false);
	assert.equal(ctx.pendingPrompts(), 1);
	assert.equal(observations.some((observation) => observation.kind === "agent_settled"), false);
	assert.deepEqual(atOverlap, { runId: "r1", hostInstanceId: "h1", phase: "outcome_unknown", aborted: null });
	assert.equal(quarantine.kind, "outcome_unknown");
	assert.equal(quarantine.runId, "r1");
	assert.equal(quarantine.hostInstanceId, "h1");
	assert.deepEqual(quarantine.payload, { reason: "unexpected_prompt_lifecycle", event: "before_agent_start" });
	assert.deepEqual(ctl.activeRun(), atOverlap);
	assert.equal(stopWhileBusy.code, "outcome_unknown");
	assert.equal((await ctl.handle({ type: "abort", operationId: "stop-idle", runId: "r1" })).code, "outcome_unknown");
	assert.equal(ctx.aborts.length, 0);
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "next" })).code, "run_pending");

	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctx.pendingPrompts(), 0);
	assert.deepEqual(ctl.activeRun(), atOverlap);
	assert.equal(observations.at(-1), quarantine);
	assert.equal((await ctl.handle({ type: "submit", operationId: "o3", runId: "r3", text: "later" })).code, "run_pending");
	assert.deepEqual(ctx.prompts.map((prompt) => prompt.text), ["owned"]);
});

for (const [description, event, payload] of [
	["identical extension input", "input", { text: "owned", source: "extension" }],
	["identical before_agent_start", "before_agent_start", { prompt: "owned" }],
	["a second agent_start before agent_end", "agent_start", {}],
	["agent_settled before agent_end", "agent_settled", { aborted: false }],
]) {
	test(`review R4: ${description} quarantines an active binding`, async () => {
		const { pi, ctl, observations } = lifecycleControl();
		await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "owned" });
		await emitOwnedStart(pi, "owned");
		await pi.emit(event, payload);
		assert.equal(ctl.activeRun()?.phase, "outcome_unknown");
		assert.equal(observations.at(-1).kind, "outcome_unknown");
	});
}

for (const [description, event, payload] of [
	["a second input before before_agent_start", "input", { text: "owned", source: "extension" }],
	["a mismatched before_agent_start", "before_agent_start", { prompt: "unrelated" }],
	["agent_start before before_agent_start", "agent_start", {}],
	["message_start before agent_start", "message_start", { message: { role: "user" } }],
]) {
	test(`review R4: ${description} quarantines a submitted binding`, async () => {
		const clock = fakeClock();
		const { pi, ctl, observations } = lifecycleControl({ clock });
		await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "owned" });
		await pi.emit("input", { text: "owned", source: "extension" });
		await pi.emit(event, payload);
		assert.equal(ctl.activeRun().phase, "outcome_unknown");
		assert.equal(clock.size(), 0);
		assert.equal(observations.at(-1).kind, "outcome_unknown");
	});
}

test("review R5: an idle session with pre-existing queued messages refuses submission", async () => {
	const clock = fakeClock();
	const { ctx, ctl } = lifecycleControl({ clock });
	const submit = { type: "submit", operationId: "o1", runId: "r1", text: "work" };
	ctx.setPendingMessages(true);
	assert.equal(ctx.isIdle(), true);
	assert.deepEqual(await ctl.handle(submit), {
		type: "result", operationId: "o1", runId: "r1", code: "pending_messages",
	});
	assert.equal(ctl.activeRun(), null);
	assert.deepEqual(ctx.prompts, []);
	assert.deepEqual(ctl.pendingObservations(), []);
	assert.equal(clock.size(), 0);

	ctx.setPendingMessages(false);
	assert.equal((await ctl.handle(submit)).code, "submitted");
});

test("A04: ordered settlement while Pi remains non-idle retains the quarantined run", async () => {
	let idle = true;
	const ctx = fakePiContext({ isIdle: () => idle });
	const { pi, ctl, observations } = lifecycleControl({ ctx });
	assert.equal((await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "work" })).code, "submitted");
	await emitOwnedStart(pi, "work");
	idle = false;
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctx.isIdle(), false);
	assert.equal(ctx.hasPendingMessages(), false);
	assert.equal(ctl.activeRun()?.runId, "r1");
	assert.equal(ctl.activeRun()?.phase, "outcome_unknown");
	assert.deepEqual(observations.at(-1).payload, { reason: "session_busy", event: "agent_settled" });
	assert.equal(observations.some(({ kind }) => kind === "agent_settled"), false);
	idle = true;
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "next" })).code, "run_pending");
});

test("review R5: ordered settlement with queued messages quarantines the run", async () => {
	const { ctx, pi, ctl, observations } = lifecycleControl();
	assert.equal((await ctl.handle({ type: "submit", operationId: "o1", runId: "r1", text: "owned" })).code, "submitted");
	await emitOwnedStart(pi, "owned");
	ctx.setPendingMessages(true);
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: true });
	assert.equal(ctx.isIdle(), true);
	assert.equal(ctx.hasPendingMessages(), true);
	assert.deepEqual(ctl.activeRun(), { runId: "r1", hostInstanceId: "h1", phase: "outcome_unknown", aborted: null });
	const quarantine = observations.at(-1);
	assert.equal(quarantine.kind, "outcome_unknown");
	assert.equal(quarantine.runId, "r1");
	assert.equal(quarantine.hostInstanceId, "h1");
	assert.deepEqual(quarantine.payload, { reason: "pending_messages", event: "agent_settled" });
	assert.ok(ctl.pendingObservations().includes(quarantine));
	assert.equal(observations.some((observation) => observation.kind === "agent_settled"), false);
	assert.equal((await ctl.handle({ type: "submit", operationId: "o2", runId: "r2", text: "next" })).code, "run_pending");

	ctx.setPendingMessages(false);
	await emitOwnedStart(pi, "owned");
	assert.equal(ctx.isIdle(), false);
	assert.equal((await ctl.handle({ type: "abort", operationId: "stop", runId: "r1" })).code, "outcome_unknown");
	assert.deepEqual(ctx.aborts, []);
	await pi.emit("agent_end", { messages: [] });
	await pi.emit("agent_settled", { aborted: false });
	assert.equal(ctl.activeRun().phase, "outcome_unknown");
	assert.equal(observations.at(-1), quarantine);
	assert.equal((await ctl.handle({ type: "submit", operationId: "o3", runId: "r3", text: "later" })).code, "run_pending");
	assert.deepEqual(ctx.prompts.map((prompt) => prompt.text), ["owned"]);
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

function reviewControl(t, contextOptions = {}) {
	const directory = mkdtempSync(join(tmpdir(), "remote-hosted-review-"));
	const ctx = fakePiContext(contextOptions);
	const pi = fakePiApi(ctx);
	const control = installHostedControl(pi, {
		viewId: "v1",
		instanceId: "h1",
		context: ctx,
		endpointPath: join(directory, "control.sock"),
		onObservation: () => {},
	});
	t.after(() => {
		control.close();
		rmSync(directory, { recursive: true, force: true });
	});
	return { ctx, pi, control };
}

async function reviewChannel(endpointPath, t) {
	const socket = createConnection(endpointPath);
	const messages = [];
	let buffer = "";
	socket.on("error", () => {});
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
	t.after(() => socket.destroy());
	await waitFor(() => messages.some((message) => message.type === "hello"));
	return {
		socket,
		messages,
		send(message) {
			socket.write(`${JSON.stringify(message)}\n`);
		},
		async hello() {
			const count = messages.filter((message) => message.type === "hello").length;
			socket.write(`${JSON.stringify({ type: "hello", instanceId: "h1" })}\n`);
			await waitFor(() => messages.filter((message) => message.type === "hello").length > count);
		},
	};
}

async function emitOwnedStart(pi, text) {
	await pi.emit("input", { text, source: "extension" });
	await pi.emit("before_agent_start", { prompt: text });
	await pi.emit("agent_start");
}

async function waitFor(find, timeoutMs = 2_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = find();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	assert.fail("timed out waiting for socket message");
}
