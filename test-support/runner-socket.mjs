import { createConnection } from "node:net";

/**
 * Open a control/client socket against the runner with an `error` handler
 * installed, so a peer reset (runner cleanup) is absorbed instead of
 * crashing the test process (issue #311).
 * @param {...any} args - forwarded to `createConnection`.
 * @returns {import("node:net").Socket}
 */
export function openSocket(...args) {
	const socket = createConnection(...args);
	socket.on("error", () => { /* peer reset is expected during runner cleanup */ });
	return socket;
}
