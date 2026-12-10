// Executed under the real node-pty host by the two-process integration test.
import { appendFileSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { installHostedControl } from "../src/remote/hosted-control-server.ts";
import { fakePiApi, fakePiContext } from "./remote-fakes.mjs";

const emit = (event) => appendFileSync(process.env.REMOTE_TEST_LOG, `${JSON.stringify(event)}\n`);
const fds = (pid) => readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
	try { return [readlinkSync(`/proc/${pid}/fd/${fd}`)]; } catch { return []; }
});
const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
const columns = ["LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES", "AGENT_BOARD_REMOTE_WORKER_CONFIG"];
emit({ kind: "boot", cwd: process.cwd(), sessionFile, activationEnv: columns.filter((key) => key in process.env),
	runner: fds(process.ppid), child: fds(process.pid) });
let active;
let count = 0;
const context = fakePiContext({ onPrompt(text) {
	active = text;
	emit({ kind: "prompt", text });
	process.stdout.write(`Remote question for ${text}\r\n`);
	const id = `message-${++count}`;
	appendFileSync(sessionFile, JSON.stringify({ type: "message", id, parentId: count === 1 ? null : `message-${count - 1}`,
		timestamp: new Date().toISOString(), message: { role: "user", content: text } }) + "\n");
	void start(text);
}, abort() {
	emit({ kind: "abort", text: active });
	void settle(true);
} });
const pi = fakePiApi(context);
const control = installHostedControl(pi, {
	viewId: process.env.AGENT_BOARD_VIEW_ID,
	instanceId: process.env.AGENT_BOARD_REMOTE_INSTANCE_ID,
	context,
	endpointPath: process.env.AGENT_BOARD_REMOTE_CONTROL_SOCKET,
});
async function start(text) {
	await pi.emit("input", { text, source: "extension" });
	await pi.emit("before_agent_start", { prompt: text });
	await pi.emit("agent_start");
}
async function settle(aborted) {
	if (active === undefined) return;
	const text = active;
	active = undefined;
	await pi.emit("agent_end");
	await pi.emit("agent_settled", { aborted });
	emit({ kind: "settled", text });
}
let cursor = 0;
const timer = setInterval(() => {
	const lines = readFileSync(process.env.REMOTE_TEST_COMMAND, "utf8").trim().split("\n");
	while (cursor < lines.length && lines[cursor]) {
		if (lines[cursor++] === active) void settle(false);
	}
}, 25);
process.stdin.setRawMode(true);
process.stdin.on("data", (bytes) => {
	if (bytes.toString() === "yes\r") {
		emit({ kind: "input", text: "yes" });
		process.stdout.write("Answer accepted café\r\n");
	}
});
process.on("SIGTERM", () => { clearInterval(timer); control.close(); process.exit(0); });
