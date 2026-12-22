import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { recordCwdLaunch } from "../src/core/cwd-stats.mjs";
import {
	clampHostThinkingLevel,
	createHostLaunchContextProvider,
	extractCustomModels,
	mergeHostModels,
	parsePiListModelsOutput,
	resolveHostScopedModels,
	supportedHostThinkingLevels,
} from "../src/remote/host-launch-context.mjs";
import { ApiProblem } from "../src/remote/protocol.mjs";
import {
	listAllowedHostDirectories,
	resolveAllowedHostDirectory,
	workspaceKeyForDirectory,
} from "../src/remote/workspace-registry.mjs";

function assertApiProblem(fn, status, code) {
	try {
		fn();
	} catch (err) {
		assert.ok(err instanceof ApiProblem, `expected ApiProblem, got ${err}`);
		assert.equal(err.status, status, err.message);
		assert.equal(err.code, code, err.message);
		return;
	}
	assert.fail(`expected ApiProblem ${status} ${code}`);
}

test("Issue #346: resolveAllowedHostDirectory enforces [homeDir, ...allowedRoots] containment and symlink bounds", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-dir-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const homeDir = join(dir, "home");
	const allowedExtra = join(dir, "srv", "repos");
	const outsideDir = join(dir, "outside");
	const homeSub = join(homeDir, "notes");
	const extraSub = join(allowedExtra, "app");
	const fileInHome = join(homeDir, "README.md");
	mkdirSync(homeSub, { recursive: true });
	mkdirSync(extraSub, { recursive: true });
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(fileInHome, "hello\n");

	// Accept $HOME, non-Git subdir under $HOME, and subdir under allowedRoots.
	const resolvedHome = resolveAllowedHostDirectory(homeDir, { homeDir, allowedRoots: [allowedExtra] });
	assert.equal(resolvedHome.cwd, realpathSync(homeDir));
	assert.equal(resolvedHome.workspaceKey, workspaceKeyForDirectory(realpathSync(homeDir)));

	const resolvedSub = resolveAllowedHostDirectory(homeSub, { homeDir, allowedRoots: [allowedExtra] });
	assert.equal(resolvedSub.cwd, realpathSync(homeSub));
	assert.equal(resolvedSub.displayName, "notes");

	const resolvedExtra = resolveAllowedHostDirectory(extraSub, { homeDir, allowedRoots: [allowedExtra] });
	assert.equal(resolvedExtra.cwd, realpathSync(extraSub));

	// Accept canonical realpath even when configured homeDir is a symlink (macOS /var -> /private/var).
	if (process.platform !== "win32") {
		const symlinkHome = join(dir, "home-link");
		symlinkSync(homeDir, symlinkHome);
		const viaReal = resolveAllowedHostDirectory(realpathSync(homeSub), { homeDir: symlinkHome, allowedRoots: [] });
		assert.equal(viaReal.cwd, realpathSync(homeSub));

		// Reject symlink inside home escaping to outsideDir.
		const escapeLink = join(homeDir, "escape");
		symlinkSync(outsideDir, escapeLink);
		assertApiProblem(() => resolveAllowedHostDirectory(escapeLink, { homeDir, allowedRoots: [allowedExtra] }), 403, "forbidden");
	}

	// Reject outside path (403, even if non-existent -> no existence oracle).
	assertApiProblem(() => resolveAllowedHostDirectory(outsideDir, { homeDir, allowedRoots: [allowedExtra] }), 403, "forbidden");
	assertApiProblem(() => resolveAllowedHostDirectory(join(outsideDir, "nonexistent"), { homeDir, allowedRoots: [allowedExtra] }), 403, "forbidden");

	// Reject missing dir inside allowed root, file instead of dir, and malformed paths (400 invalid_cwd).
	assertApiProblem(() => resolveAllowedHostDirectory(join(homeDir, "missing"), { homeDir, allowedRoots: [allowedExtra] }), 400, "invalid_cwd");
	assertApiProblem(() => resolveAllowedHostDirectory(fileInHome, { homeDir, allowedRoots: [allowedExtra] }), 400, "invalid_cwd");
	assertApiProblem(() => resolveAllowedHostDirectory("relative/path", { homeDir, allowedRoots: [allowedExtra] }), 400, "invalid_cwd");
	assertApiProblem(() => resolveAllowedHostDirectory(`${homeDir}\0bad`, { homeDir, allowedRoots: [allowedExtra] }), 400, "invalid_cwd");
});

test("Issue #346: listAllowedHostDirectories browses inside bounds, expands ~, and never leaks outside paths", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-list-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const homeDir = join(dir, "home");
	const allowedExtra = join(dir, "srv", "repos");
	const outsideDir = join(dir, "secret-outside");
	mkdirSync(join(homeDir, "alpha"), { recursive: true });
	mkdirSync(join(homeDir, "beta-proj"), { recursive: true });
	mkdirSync(join(homeDir, "beta-docs"), { recursive: true });
	mkdirSync(join(allowedExtra, "gamma"), { recursive: true });
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(join(homeDir, "not-a-dir.txt"), "x");

	if (process.platform !== "win32") {
		symlinkSync(outsideDir, join(homeDir, "beta-escape"));
	}

	const realHome = realpathSync(homeDir);
	const realExtra = realpathSync(allowedExtra);

	// Tilde expands to host homeDir and lists its children (skipping files and escaping symlinks).
	const fromTilde = listAllowedHostDirectories("~", { homeDir, allowedRoots: [allowedExtra] });
	assert.deepEqual(fromTilde, [
		realHome,
		join(realHome, "alpha"),
		join(realHome, "beta-docs"),
		join(realHome, "beta-proj"),
	]);

	// Fragment filtering matches only allowed dirs.
	const filtered = listAllowedHostDirectories("~/beta", { homeDir, allowedRoots: [allowedExtra] });
	assert.deepEqual(filtered, [
		join(realHome, "beta-docs"),
		join(realHome, "beta-proj"),
	]);

	// Trailing slash on an existing directory lists that directory and its children.
	mkdirSync(join(homeDir, "beta-proj", "nested"), { recursive: true });
	const withTrailingSlash = listAllowedHostDirectories("~/beta-proj/", { homeDir, allowedRoots: [allowedExtra] });
	assert.deepEqual(withTrailingSlash, [
		join(realHome, "beta-proj"),
		join(realHome, "beta-proj", "nested"),
	]);

	// Outside prefix leaks nothing.
	assert.deepEqual(listAllowedHostDirectories(outsideDir, { homeDir, allowedRoots: [allowedExtra] }), []);

	// Parent prefix of an allowed root surfaces the allowed root without enumerating siblings.
	const rootPrefix = listAllowedHostDirectories(join(dir, "srv"), { homeDir, allowedRoots: [allowedExtra] });
	assert.deepEqual(rootPrefix, [realExtra]);
});

test("Issue #346: model parsers and scoped model resolver strip secrets and match Pi semantics", () => {
	const cliModels = parsePiListModelsOutput([
		"provider            model                     context  max-out  thinking  images",
		"deepseek            deepseek-flash            1M       384K     yes       yes",
		"deepseek            deepseek-v4-pro           1M       384K     yes       no",
		"openai              gpt-4o-mini               128K     16K      no        yes",
		"deepseek            deepseek-flash            1M       384K     yes       yes",
	].join("\n"));
	assert.deepEqual(cliModels, [
		{ provider: "deepseek", id: "deepseek-flash", reasoning: true },
		{ provider: "deepseek", id: "deepseek-v4-pro", reasoning: true },
		{ provider: "openai", id: "gpt-4o-mini", reasoning: false },
	]);

	const custom = extractCustomModels({
		providers: {
			ollama: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "SUPER-SECRET-KEY-12345",
				headers: { Authorization: "Bearer TOP-SECRET" },
				models: [
					{
						id: "glm-5.3:cloud",
						name: "GLM 5.3 Cloud",
						reasoning: true,
						thinkingLevelMap: { off: "none", low: "low", max: null, bogus: "ignored" },
					},
				],
			},
		},
	});
	assert.equal(custom.size, 1);
	const glm = custom.get("ollama/glm-5.3:cloud");
	assert.deepEqual(glm, {
		provider: "ollama",
		id: "glm-5.3:cloud",
		name: "GLM 5.3 Cloud",
		reasoning: true,
		thinkingLevelMap: { off: "none", low: "low", max: null },
	});
	assert.equal(JSON.stringify([...custom.values()]).includes("SECRET"), false);

	const merged = mergeHostModels(cliModels, custom);
	assert.equal(merged.length, 4);
	assert.deepEqual(supportedHostThinkingLevels(glm), ["off", "minimal", "low", "medium", "high", "xhigh"]);
	assert.equal(clampHostThinkingLevel(glm, "max", "high"), "high");

	const scoped = resolveHostScopedModels({
		availableModels: merged,
		globalSettings: {
			defaultProvider: "deepseek",
			defaultModel: "deepseek-flash",
			defaultThinkingLevel: "max",
			enabledModels: ["deepseek/deepseek-flash:high", "ollama/*"],
		},
	});
	assert.equal(scoped.scopeSource, "scoped");
	assert.equal(scoped.defaultModel, "deepseek/deepseek-flash");
	assert.equal(scoped.defaultThinking, "high");
	assert.deepEqual(scoped.choices.map((c) => `${c.model.provider}/${c.model.id}`), [
		"deepseek/deepseek-flash",
		"ollama/glm-5.3:cloud",
	]);

	// Project settings override global enabledModels and defaultThinkingLevel.
	const projectScoped = resolveHostScopedModels({
		availableModels: merged,
		globalSettings: {
			defaultProvider: "deepseek",
			defaultModel: "deepseek-flash",
			defaultThinkingLevel: "max",
			enabledModels: ["deepseek/deepseek-flash"],
		},
		projectSettings: {
			enabledModels: ["openai/gpt-4o-mini"],
			defaultThinkingLevel: "high",
		},
	});
	assert.equal(projectScoped.defaultModel, "openai/gpt-4o-mini");
	assert.equal(projectScoped.defaultThinking, "off");
	assert.deepEqual(projectScoped.thinkingOptions, ["off"]);

	// CLI failure falls back cleanly to settings.json entries.
	const fallback = mergeHostModels([], new Map(), {
		cliFailed: true,
		globalSettings: {
			defaultProvider: "deepseek",
			defaultModel: "deepseek-flash",
			enabledModels: ["zai-coding-cn/glm-5.4:max", "provider/*"],
		},
	});
	assert.deepEqual(fallback.map((m) => `${m.provider}/${m.id}`), [
		"deepseek/deepseek-flash",
		"zai-coding-cn/glm-5.4",
	]);
});

test("Issue #346: createHostLaunchContextProvider caches CLI models, invalidates on mtime, filters favorites, and respects project cwd", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-ctx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const boardRoot = join(dir, "board");
	const homeDir = join(dir, "home");
	const agentDir = join(homeDir, ".pi", "agent");
	const projA = join(homeDir, "proj-a");
	const projB = join(homeDir, "proj-b");
	const outside = join(dir, "outside");
	mkdirSync(boardRoot, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(projB, ".pi"), { recursive: true });
	mkdirSync(projA, { recursive: true });
	mkdirSync(outside, { recursive: true });

	const settingsFile = join(agentDir, "settings.json");
	writeFileSync(settingsFile, JSON.stringify({
		defaultProvider: "deepseek",
		defaultModel: "deepseek-flash",
		defaultThinkingLevel: "max",
		enabledModels: ["deepseek/deepseek-flash", "zai-coding-cn/glm-5.4"],
	}));
	writeFileSync(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			deepseek: { apiKey: "SENSITIVE-KEY-DO-NOT-EMIT", models: [] },
		},
	}));
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ deepseek: { key: "SENSITIVE-AUTH-TOKEN" } }));
	writeFileSync(join(projB, ".pi", "settings.json"), JSON.stringify({
		enabledModels: ["zai-coding-cn/glm-5.4"],
		defaultThinkingLevel: "medium",
	}));

	recordCwdLaunch(boardRoot, projA);
	recordCwdLaunch(boardRoot, projA);
	recordCwdLaunch(boardRoot, projB);
	recordCwdLaunch(boardRoot, outside);

	let cliCalls = 0;
	const provider = createHostLaunchContextProvider({
		root: boardRoot,
		homeDir,
		agentDir,
		allowedRoots: [],
		execFileImpl: async () => {
			cliCalls += 1;
			return {
				stdout: [
					"provider       model          context  max-out  thinking  images",
					"deepseek       deepseek-flash 1M       384K     yes       yes",
					"zai-coding-cn  glm-5.4        200K     32K      yes       no",
				].join("\n"),
			};
		},
	});

	const ctx1 = await provider.getContext();
	assert.equal(cliCalls, 1);
	assert.equal(ctx1.homeDir, realpathSync(homeDir));
	assert.equal(ctx1.defaultCwd, realpathSync(projA));
	assert.deepEqual(ctx1.favorites, [
		{ path: realpathSync(projA), count: 2 },
		{ path: realpathSync(projB), count: 1 },
		{ path: realpathSync(homeDir), count: 0 },
	]);
	assert.equal(ctx1.defaultModel, "deepseek/deepseek-flash");
	assert.equal(ctx1.defaultThinking, "max");
	assert.equal(JSON.stringify(ctx1).includes("SENSITIVE"), false);

	// Second call hits cache and applies project-specific scoping for projB.
	const ctxB = await provider.getContext({ cwd: projB });
	assert.equal(cliCalls, 1);
	assert.equal(ctxB.defaultCwd, realpathSync(projB));
	assert.equal(ctxB.defaultModel, "zai-coding-cn/glm-5.4");
	assert.equal(ctxB.defaultThinking, "medium");

	// Bumping settings.json mtime invalidates cache.
	const future = new Date(Date.now() + 10_000);
	utimesSync(settingsFile, future, future);
	await provider.getContext();
	assert.equal(cliCalls, 2);

	// Disallowed cwd is rejected with 403 forbidden.
	await assert.rejects(
		() => provider.getContext({ cwd: outside }),
		(err) => err instanceof ApiProblem && err.status === 403 && err.code === "forbidden",
	);
});

test("Issue #351: createHostLaunchContextProvider serves stale-while-revalidate on TTL expiry and supports warm()", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-swr-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const boardRoot = join(dir, "board");
	const homeDir = join(dir, "home");
	const agentDir = join(homeDir, ".pi", "agent");
	mkdirSync(boardRoot, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		defaultProvider: "deepseek",
		defaultModel: "deepseek-flash",
	}));

	let nowMs = 1_750_000_000_000;
	let cliCalls = 0;
	let failNextCli = false;
	let releaseSecondCall;
	const secondCallGate = new Promise((resolve) => { releaseSecondCall = resolve; });
	const provider = createHostLaunchContextProvider({
		root: boardRoot,
		homeDir,
		agentDir,
		cacheTtlMs: 60_000,
		now: () => nowMs,
		execFileImpl: async () => {
			cliCalls += 1;
			if (failNextCli) throw new Error("transient cli failure");
			if (cliCalls === 1) {
				return {
					stdout: [
						"provider  model           context  max-out  thinking  images",
						"deepseek  deepseek-flash  1M       384K     yes       yes",
					].join("\n"),
				};
			}
			if (cliCalls === 2) await secondCallGate;
			return {
				stdout: [
					"provider  model           context  max-out  thinking  images",
					"deepseek  deepseek-flash  1M       384K     yes       yes",
					"deepseek  deepseek-v5     1M       384K     yes       yes",
				].join("\n"),
			};
		},
	});

	// warm() pre-populates the catalog so the first getContext() hits cache immediately.
	await provider.warm();
	assert.equal(cliCalls, 1);
	const first = await provider.getContext();
	assert.equal(cliCalls, 1);
	assert.deepEqual(first.choices.map((c) => c.model.id), ["deepseek-flash"]);

	// After TTL expires with unchanged config mtimes, getContext() returns cached catalog
	// immediately (does not wait for secondCallGate) and kicks off background refresh.
	nowMs += 61_000;
	const staleHit = await provider.getContext();
	assert.equal(cliCalls, 2);
	assert.deepEqual(staleHit.choices.map((c) => c.model.id), ["deepseek-flash"]);

	// Once the background refresh completes, subsequent getContext() serves the refreshed models.
	releaseSecondCall();
	await new Promise((r) => setTimeout(r, 10));
	const refreshed = await provider.getContext();
	assert.equal(cliCalls, 2);
	assert.deepEqual(refreshed.choices.map((c) => c.model.id), ["deepseek-flash", "deepseek-v5"]);

	// Failed SWR refresh retains good catalog and backs off for FAILED_CATALOG_RETRY_MS (30s).
	nowMs += 61_000;
	failNextCli = true;
	const retained = await provider.getContext();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(cliCalls, 3);
	assert.deepEqual(retained.choices.map((c) => c.model.id), ["deepseek-flash", "deepseek-v5"]);
	// Within 30s back-off window, repeat getContext() must NOT re-spawn CLI.
	nowMs += 5_000;
	await provider.getContext();
	assert.equal(cliCalls, 3);
	// After 30s back-off window elapses, SWR retries cleanly.
	failNextCli = false;
	nowMs += 30_000;
	await provider.getContext();
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(cliCalls, 4);
});
