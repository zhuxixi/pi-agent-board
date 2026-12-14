import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { openAttachTransport } from "../src/remote/client-attach-transport.mjs";
import { PtyAttachComponent, type PtyAttachResult } from "../src/ui/pty-attach.ts";

const [base, portFile, caPath, certPath, keyPath] = process.argv.slice(2);
const tls = { ca: readFileSync(caPath), cert: readFileSync(certPath), key: readFileSync(keyPath), servername: "localhost" };
const tui = { terminal: { rows: 24, cols: 80, columns: 80, write() {} }, requestRender() {} };
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
let outcome: PtyAttachResult | undefined;
let lastCursor: number | undefined;
let reconnects = 0;
const component = new PtyAttachComponent(tui as never, theme, {} as never, (value) => { outcome = value; }, {
	title: "Remote attach",
	transportFactory: () => {
		const port = readFileSync(portFile, "utf8");
		const transport = openAttachTransport({ url: `wss://127.0.0.1:${port}${base}/attach`, tls });
		const original = transport.write;
		transport.write = (data) => {
			for (const line of String(data).trim().split("\n")) {
				const frame = JSON.parse(line);
				if (frame.type === "subscribe_terminal" && frame.sinceSeq != null) {
					lastCursor = frame.sinceSeq;
					reconnects++;
				}
			}
			return original(data);
		};
		return transport as never;
	},
});
async function waitFor(check: () => boolean, label: string) {
	for (let i = 0; i < 800; i++) {
		if (check()) return;
		await sleep(15);
	}
	assert.fail(`waiting for ${label}`);
}
const renders = (text: string) => component.render(80).join("\n").includes(text);
try {
	await waitFor(() => renders("Remote question for first"), "real host snapshot");
	component.handleInput("yes\r");
	await waitFor(() => renders("Answer accepted café"), "input through proxy");
	console.log("answered");
	await waitFor(() => reconnects > 0 && typeof lastCursor === "number" && renders("Answer accepted café"), "cursor replay after API restart");
	console.log(`reconnected ${lastCursor}`);
	await waitFor(() => outcome?.action === "closed", "4001 archive closure");
	console.log("archived");
} finally {
	component.dispose();
}
