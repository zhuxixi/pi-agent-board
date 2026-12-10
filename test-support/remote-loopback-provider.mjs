import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

export const promptToStop = "A10 first turn: retry then stop";
export const promptToComplete = "A10 second turn: finish naturally";
export const completion = "A10 natural completion";

// Loaded by Pi before the Board extension's session_start handler. The test
// can see Pi running under node-pty while the actual hosted socket is still absent.
export default function checkpoint(pi) {
	const { A10_CHECKPOINT, A10_RELEASE } = process.env;
	pi.on("session_start", async (_event, ctx) => {
		appendFileSync(A10_CHECKPOINT, JSON.stringify({ pid: process.pid, cwd: ctx.cwd, tty: process.stdin.isTTY === true }) + "\n");
		const deadline = Date.now() + 12_000;
		while (!existsSync(A10_RELEASE) && Date.now() < deadline) await sleep(20);
		if (!existsSync(A10_RELEASE)) process.exit(70);
	});
}

export async function startLoopbackProvider(t) {
	const requests = [];
	const errors = [];
	const server = createServer((req, res) => {
		void respond(req, res).catch((error) => {
			errors.push(error);
			res.writeHead(400).end();
		});
	});
	t.after(async () => {
		const closed = new Promise((resolve) => server.close(resolve));
		server.closeAllConnections();
		await closed;
		assert.deepEqual(errors, [], "unexpected loopback requests");
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return { requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };

	async function respond(req, res) {
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/v1/chat/completions");
		assert.equal(req.headers.authorization, "Bearer a10-fixture-only");
		const body = [];
		for await (const chunk of req) body.push(chunk);
		const { messages, model, stream } = JSON.parse(Buffer.concat(body));
		assert.equal(model, "a10");
		assert.equal(stream, true);
		const content = messages.findLast(({ role }) => role === "user")?.content;
		const prompt = typeof content === "string" ? content : content?.map(({ text }) => text).join("");
		const previous = requests.filter((item) => item.prompt === prompt).length;
		assert.ok(prompt === promptToStop ? previous < 2 : prompt === promptToComplete && previous === 0, `unexpected prompt or retry: ${prompt}`);
		const request = { prompt, closed: false };
		requests.push(request);
		if (prompt === promptToStop && previous === 0) {
			res.writeHead(503, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Service unavailable (A10 retry)" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.flushHeaders();
		if (prompt === promptToStop) {
			// The retried request remains open until Pi aborts the stream.
			res.once("close", () => { request.closed = true; });
			return;
		}
		const chunk = { id: "a10-completion", object: "chat.completion.chunk", created: 1, model };
		res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: completion }, finish_reason: null }] })}\n\n`);
		res.end(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
	}
}
