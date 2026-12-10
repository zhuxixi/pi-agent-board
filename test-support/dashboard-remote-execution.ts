import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createRemoteBackend } from "../src/remote/client-backend.mjs";
import { DashboardComponent } from "../src/ui/dashboard.ts";

const { sessionId, runId, root, ...config } = JSON.parse(process.argv[2]);
const tui: any = { terminal: { rows: 40, cols: 120, columns: 120, write() {} }, requestRender() {} };
const theme: any = { fg: (_c: string, text: string) => text, bold: (text: string) => text, bg: (_c: string, text: string) => text, italic: (text: string) => text, strikethrough: (text: string) => text };
const service: any = {
	rows: () => [], row: () => null, getLaunchPrefs: () => null,
	stop: () => assert.fail("remote Stop called the local service"),
	archive: () => assert.fail("remote archive called the local service"),
	markVisited: () => assert.fail("remote transcript called the local service"),
};
let backend = createRemoteBackend(config);
let dashboard: DashboardComponent | undefined;
const results: unknown[] = [];
const mount = () => new DashboardComponent(tui, theme, {} as never, (result) => results.push(result), {
	service, remoteBackend: backend as never, root, defaultCwd: root, availableModels: [], currentModel: null, currentThinkingLevel: "off",
});
const render = () => dashboard!.render(120).join("\n");
async function waitFor(predicate: () => unknown) {
	for (let i = 0; i < 300; i++) {
		if (predicate()) return;
		await sleep(15);
	}
	assert.fail(`Timed out waiting for Dashboard state:\n${render()}`);
}

try {
	await backend.refresh();
	dashboard = mount();
	await waitFor(() => backend.rows().find((row) => row.meta.id === sessionId)?.state.currentRunId === runId);
	dashboard.refresh();
	dashboard.handleInput("l");
	assert.deepEqual(results, [{ action: "attach", viewId: sessionId, stopFirst: false, remote: true, rowKey: `remote:worker-a:${sessionId}` }]);
	dashboard.handleInput("\x13"); // Ctrl+s
	await waitFor(() => render().includes("Stopping…"));
	await waitFor(() => backend.rows().some((row) => row.meta.id === sessionId && !row.alive && row.hostAlive));
	dashboard.refresh();
	dashboard.handleInput("x");
	dashboard.handleInput("y");
	await waitFor(() => backend.rows().some((row) => row.meta.id === sessionId && row.meta.archived));
	dashboard.dispose();
	await backend.close();

	// A fresh cache must rediscover the archive from the worker catalog alone.
	backend = createRemoteBackend({ ...config, cacheDir: `${config.cacheDir}-fresh` });
	await backend.refresh();
	dashboard = mount();
	const archived = backend.rows().find((row) => row.meta.id === sessionId);
	assert.equal(archived?.meta.archived, true);
	assert.equal(archived?.state.semanticState, "completed");
	assert.equal(archived?.hostAlive, false);
	assert.match(render(), /DONE/);
	dashboard.handleInput("v");
	await waitFor(() => render().includes("Saved transcript after archive"));
	assert.match(render(), /archived session/);
	assert.equal(results.length, 1);
} finally {
	dashboard?.dispose();
	await backend.close();
}
