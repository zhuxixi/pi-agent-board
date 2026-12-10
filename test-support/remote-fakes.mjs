/** In-memory Pi context used by the hosted-control integration tests. */
export function fakePiContext(options = {}) {
	let idle = true;
	let isIdleImpl = options.isIdle ?? (() => idle);
	let agentLoopActive = false;
	let pendingMessages = false;
	const prompts = [];
	const aborts = [];
	const lifecycle = [];
	const ctx = {
		prompts,
		aborts,
		lifecycle,
		isIdle() {
			return isIdleImpl();
		},
		abort() {
			aborts.push({ runId: options.activeRunId?.() ?? null });
			options.abort?.();
		},
		sendUserMessage(text) {
			prompts.push({ text, settled: false });
			idle = false;
			options.onPrompt?.(text);
		},
		pendingPrompts() {
			return prompts.filter((prompt) => !prompt.settled).length;
		},
		hasPendingMessages() {
			return pendingMessages;
		},
		setPendingMessages(value) {
			pendingMessages = value;
		},
		setIdle(value) {
			idle = value;
			isIdleImpl = () => idle;
		},
		recordLifecycle(event) {
			lifecycle.push(event);
			if (event.type === "agent_start") {
				idle = false;
				agentLoopActive = true;
			}
			if (event.type === "agent_end") agentLoopActive = false;
			if (event.type === "agent_settled") {
				// Pi resets its session-active flag before notifying extensions, even
				// when a rejected overlapping prompt leaves the agent loop active.
				idle = true;
				if (!agentLoopActive) {
					for (const prompt of prompts) prompt.settled = true;
				}
			}
		},
	};
	return ctx;
}

/** Capture real extension registrations and dispatch events to those handlers. */
export function fakePiApi(ctx) {
	const handlers = new Map();
	return {
		on(name, handler) {
			const registered = handlers.get(name) ?? [];
			registered.push(handler);
			handlers.set(name, registered);
			return () => {
				const current = handlers.get(name) ?? [];
				handlers.set(name, current.filter((candidate) => candidate !== handler));
			};
		},
		sendUserMessage(text) {
			ctx.sendUserMessage(text);
		},
		registeredEvents() {
			return [...handlers.keys()];
		},
		async emit(type, payload = {}) {
			const event = { type, ...payload };
			for (const handler of [...(handlers.get(type) ?? [])]) {
				await handler(event, ctx);
			}
		},
	};
}

/** Owned-launch stub for the remote worker task; it never spawns a process. */
export function fakeService({ ptyAvailable = true } = {}) {
	const launches = [];
	return {
		launches,
		ptyAvailable,
		ptySupport() {
			return { available: ptyAvailable };
		},
		async ensureReservedSession(input = {}) {
			launches.push(input);
			if (!ptyAvailable) return { ok: false, error: "pty_unavailable" };
			return {
				ok: true,
				status: "started",
				hostInstanceId: input.instanceId ?? "h1",
				worktreePath: input.worktreePath ?? input.cwd ?? "/fake-worktree",
			};
		},
	};
}
