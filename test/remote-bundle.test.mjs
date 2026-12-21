import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
	buildBundleManifest,
	buildBundlePackageJson,
	buildRemoteBundle,
	HOST_NATIVE_RUNTIME_PACKAGES,
	HOST_NATIVE_SMOKE_IMPORTS,
	isMain,
	parseBundleArgs,
} from "../scripts/build-remote-bundle.mjs";
import { collectStaticImportGraph } from "../test-support/import-graph.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const loadJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const install = "/opt/pi-agent-board-remote";

test("A08: staged worker bundle records its pins and installs the guarded worker entry points", { skip: process.platform !== "linux" }, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-bundle-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const stage = join(dir, "release");
	execFileSync(process.execPath, [join(repo, "scripts/build-remote-bundle.mjs"), "--stage-only", stage], { cwd: repo });
	// Smoke the staged CLIs without a registry fetch. The full builder does the
	// separate typecheck with the installed Pi pin.
	symlinkSync(join(repo, "node_modules"), join(stage, "node_modules"), "dir");
	const configName = "AGENT_BOARD_REMOTE_WORKER_CONFIG";
	const env = { ...process.env };
	for (const name of [configName, "LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"]) delete env[name];
	const config = {
		generation: "pilot-test", workerId: "pilot-worker",
		boardRoot: join(dir, "executor/board"), apiDatabasePath: join(dir, "api/api.sqlite"),
		executorDatabasePath: join(dir, "executor/executor.sqlite"), executorSocketPath: join(dir, "executor.sock"),
		api: { host: "127.0.0.1", port: 8443 },
		tls: { caPath: join(dir, "api/ca.pem"), certPath: join(dir, "api/server.pem"), keyPath: join(dir, "api/server.key") },
		workspaces: [{ id: "pilot", baseCheckout: join(dir, "executor/repo"), defaultBranch: "main", maxWriters: 3 }],
		grants: [{ certificateFingerprint: "a".repeat(64), principalId: "laptop-pilot", workspaceIds: ["pilot"] }],
	};
	const worker = loadJson(join(stage, "manifest.json"));
	assert.equal(worker.version, 1);
	assert.equal(worker.boardRevision, execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim());
	assert.equal(worker.nodeVersion, "22.23.4");
	assert.deepEqual(worker.pi, { package: "@earendil-works/pi-coding-agent", version: "1.8.0", entryPoint: "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" });
	assert.deepEqual(worker.entryPoints, { api: "runner/remote-api.mjs", executor: "runner/remote-executor.mjs" });
	assert.equal(worker.extension, "src/index.ts");
	assert.equal(loadJson(join(stage, "package.json")).dependencies[worker.pi.package], worker.pi.version);
	assert.deepEqual(loadJson(join(stage, "deploy/pi-settings.json")).defaultTools, ["read", "bash", "edit", "write"]);
	assert.ok(loadJson(join(stage, "deploy/pi-settings.json")).extensions.includes(`${install}/${worker.extension}`));
	for (const path of [worker.extension, "bin/pi", ...Object.values(worker.entryPoints)]) assert.ok(existsSync(join(stage, path)), path);
	for (const [role, entry] of Object.entries(worker.entryPoints)) {
		const unit = readFileSync(join(stage, `deploy/pi-agent-board-remote-${role}.service`), "utf8");
		assert.ok(unit.includes(`ExecStart=${install}/${worker.nodeEntryPoint} ${install}/${entry}\n`));
		assert.ok(unit.includes(`User=pi-board-${role}\n`));
		assert.ok(unit.includes(`Group=pi-board-${role}\n`));
		assert.ok(unit.includes(`StateDirectory=pi-board-${role}\n`));
		assert.match(unit, /^EnvironmentFile=\/etc\/pi-agent-board-remote\/worker\.env$/m);
		assert.match(unit, /^KillMode=control-group$/m);
		assert.match(unit, /^Restart=on-failure$/m);
		const run = (extra = {}) => spawnSync(process.execPath, [entry], { cwd: stage, env: { ...env, ...extra }, encoding: "utf8", timeout: 5_000 });
		const missing = run();
		assert.equal(missing.status, 1, missing.stderr || String(missing.error));
		assert.ok(missing.stderr.includes(`${role}: invalid_worker_config`), missing.stderr);
		const configured = run({ [configName]: JSON.stringify(config) });
		assert.equal(configured.status, 1, configured.stderr || String(configured.error));
		const startupError = role === "api" ? "executor_socket_permissions" : "invalid_socket_activation";
		assert.ok(configured.stderr.includes(`${role}: ${startupError}`), configured.stderr);
	}
	const socket = readFileSync(join(stage, "deploy/pi-agent-board-remote-executor.socket"), "utf8");
	assert.match(socket, /^ListenStream=\/run\/pi-agent-board-remote\/executor\.sock$/m);
	assert.match(socket, /^SocketUser=pi-board-api$/m);
	assert.match(socket, /^SocketMode=0600$/m);
});

test("A08: local startup imports neither SQLite nor worker-only modules", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-local-import-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const typescript = createRequire(import.meta.url).resolve("typescript");
	const loader = join(dir, "local-loader.mjs");
	// Transpile on the local Pi baseline (Pi 1.1.0 requires Node >=22.19.0).
	// Use the real installed local Pi modules and require no native TS flags.
	writeFileSync(loader, `
		import ts from ${JSON.stringify(typescript)};
		import { readFileSync } from "node:fs";
		export async function resolve(specifier, context, next) {
			if (specifier === "node:sqlite" || /\\/remote\\/(?:server\\/|(?:admission-service|attach-relay|authz|executor-adapter|executor-handoff|host-launch-context|host-projection|hosted-control-server|http-api|receipt-store|request-store|worker-config|workspace-registry)\\.)|\\/runner\\/remote-(?:api|executor)\\./.test(specifier)) {
				throw new Error("Local startup imported a worker dependency: " + specifier);
			}
			try { return await next(specifier, context); }
			catch (error) {
				if (!specifier.startsWith(".") || !specifier.endsWith(".js") || error.code !== "ERR_MODULE_NOT_FOUND") throw error;
				return next(specifier.slice(0, -3) + ".ts", context);
			}
		}
		export function load(url, context, next) {
			if (!url.endsWith(".ts")) return next(url, context);
			return { format: "module", shortCircuit: true, source: ts.transpileModule(readFileSync(new URL(url), "utf8"),
				{ compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText };
		}
	`);
	const entry = new URL("../index.ts", import.meta.url).href;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
		import { register } from "node:module";
		import assert from "node:assert/strict";
		register(${JSON.stringify(loader)}, import.meta.url);
		const { default: extension } = await import(${JSON.stringify(entry)});
		assert.equal(typeof extension, "function");
	`], { encoding: "utf8", timeout: 20_000 });
	assert.equal(result.status, 0, result.stderr || String(result.error));
});

test("A9: parseBundleArgs, buildBundleManifest, and buildBundlePackageJson enforce mode rules", () => {
	const bundleUrl = new URL("../scripts/build-remote-bundle.mjs", import.meta.url);
	assert.equal(isMain(bundleUrl.href), false);
	assert.equal(isMain(bundleUrl.href, fileURLToPath(bundleUrl)), true);
	assert.deepEqual(parseBundleArgs(["dist/out"]), { stageOnly: false, hostNative: false, outputDir: "dist/out" });
	assert.deepEqual(parseBundleArgs(["--host-native", "dist/out"]), { stageOnly: false, hostNative: true, outputDir: "dist/out" });
	assert.deepEqual(parseBundleArgs(["--stage-only", "--host-native", "dist/out"]), { stageOnly: true, hostNative: true, outputDir: "dist/out" });
	assert.deepEqual(parseBundleArgs(["--host-native", "--stage-only", "dist/out"]), { stageOnly: true, hostNative: true, outputDir: "dist/out" });
	for (const bad of [[], ["--host-native"], ["--unknown", "out"], ["--host-native", "--host-native", "out"], ["a", "b"]]) {
		assert.throws(() => parseBundleArgs(bad), /Usage on Linux/);
	}

	const pins = loadJson(join(repo, "package.json")).remoteWorkerBundle;
	const nativeManifest = buildBundleManifest({
		hostNative: true,
		boardRevision: "deadbeef",
		boardVersion: "0.14.0",
		platform: "linux",
		arch: "x64",
		nodeVersion: "24.22.1",
		pins,
	});
	assert.equal(nativeManifest.mode, "host-native");
	assert.equal(nativeManifest.nodeVersion, "24.22.1");
	assert.equal(nativeManifest.pi, null);
	assert.equal(nativeManifest.nodeEntryPoint, "bin/node");

	const nativePkg = buildBundlePackageJson({ hostNative: true, boardVersion: "0.14.0", nodeVersion: "24.22.1", pins });
	assert.deepEqual(Object.keys(nativePkg.dependencies).sort(), [...HOST_NATIVE_RUNTIME_PACKAGES].sort());
	assert.equal(nativePkg.devDependencies, undefined);
	assert.equal(nativePkg.engines.node, ">=24.22.1");

	const isolatedManifest = buildBundleManifest({
		hostNative: false,
		boardRevision: "deadbeef",
		boardVersion: "0.14.0",
		platform: "linux",
		arch: "x64",
		nodeVersion: "24.22.1",
		pins,
	});
	assert.equal(isolatedManifest.mode, "isolated-worker");
	assert.equal(isolatedManifest.nodeVersion, pins.nodeVersion);
	assert.equal(isolatedManifest.pi.version, pins.dependencies["@earendil-works/pi-coding-agent"]);
});

test("A9: --host-native bundle stages templates, dereferences 0755 bin/node, skips Pi pin, and preserves isolated-worker Node pin", { skip: process.platform !== "linux" }, (t) => {
	const dir = mkdtempSync(join(tmpdir(), "ab-host-native-bundle-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));

	// 1. CLI --host-native --stage-only produces a host-native manifest, runtime-only package.json, and templates.
	const stage = join(dir, "stage-native");
	execFileSync(process.execPath, [join(repo, "scripts/build-remote-bundle.mjs"), "--host-native", "--stage-only", stage], { cwd: repo });
	const manifest = loadJson(join(stage, "manifest.json"));
	assert.equal(manifest.mode, "host-native");
	assert.equal(manifest.nodeVersion, process.versions.node);
	assert.equal(manifest.pi, null);
	assert.equal(existsSync(join(stage, "bin/pi")), false, "host-native bundle uses host pi instead of shipping bin/pi");
	const stagedPkg = loadJson(join(stage, "package.json"));
	assert.deepEqual(Object.keys(stagedPkg.dependencies).sort(), [...HOST_NATIVE_RUNTIME_PACKAGES].sort());
	assert.equal(stagedPkg.devDependencies, undefined);

	// Verify host-unified systemd and tunnel templates are bundled with expected safety constraints.
	const execTemplate = readFileSync(join(stage, "deploy/pi-agent-board-remote-executor-host-unified.service.template"), "utf8");
	assert.match(execTemplate, /^User=__HOST_USER__$/m);
	assert.match(execTemplate, /^Group=__HOST_GROUP__$/m);
	assert.match(execTemplate, /^Environment=PI_CODING_AGENT_DIR=__HOST_HOME__\/\.pi\/agent$/m);
	assert.match(execTemplate, /^ExecStart=\/opt\/pi-agent-board-remote\/bin\/node \/opt\/pi-agent-board-remote\/runner\/remote-executor\.mjs$/m);
	assert.match(execTemplate, /^Requires=pi-agent-board-remote-executor\.socket$/m);
	assert.equal(execTemplate.includes("StateDirectory=pi-board-executor"), false);

	const tunnelTemplate = readFileSync(join(stage, "deploy/pi-agent-board-remote-tunnel.service.template"), "utf8");
	assert.match(tunnelTemplate, /-R 127\.0\.0\.1:__RELAY_PORT__:127\.0\.0\.1:__LOCAL_API_PORT__/);
	assert.match(tunnelTemplate, /ExitOnForwardFailure=yes/);
	assert.match(tunnelTemplate, /ServerAliveInterval=30/);
	assert.match(tunnelTemplate, /IdentitiesOnly=yes/);
	assert.match(tunnelTemplate, /StrictHostKeyChecking=yes/);
	assert.match(tunnelTemplate, /^Restart=always$/m);

	// Smoke guarded entry points with an isolated node_modules containing ONLY the
	// host-native runtime packages (no @earendil-works/*) to mirror real deployment.
	const isolatedModules = join(stage, "node_modules");
	mkdirSync(isolatedModules, { recursive: true });
	for (const pkg of HOST_NATIVE_RUNTIME_PACKAGES) {
		const target = join(isolatedModules, pkg);
		mkdirSync(dirname(target), { recursive: true });
		symlinkSync(join(repo, "node_modules", pkg), target, "dir");
	}
	const smokeImport = spawnSync(
		process.execPath,
		["--input-type=module", "-e", `await Promise.all(${JSON.stringify([...HOST_NATIVE_RUNTIME_PACKAGES, ...HOST_NATIVE_SMOKE_IMPORTS])}.map((name) => import(name)))`],
		{ cwd: stage, encoding: "utf8", timeout: 10_000 },
	);
	assert.equal(smokeImport.status, 0, smokeImport.stderr || String(smokeImport.error));
	const configName = "AGENT_BOARD_REMOTE_WORKER_CONFIG";
	const env = { ...process.env };
	for (const name of [configName, "LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"]) delete env[name];
	const hostConfig = {
		mode: "host-unified",
		generation: "host-test",
		workerId: "7700k-test",
		boardRoot: join(dir, "host/board"),
		apiDatabasePath: join(dir, "api/api.sqlite"),
		executorDatabasePath: join(dir, "host/executor.sqlite"),
		executorSocketPath: join(dir, "executor.sock"),
		allowedRoots: [join(dir, "repos")],
		maxWritersLimit: 16,
		api: { host: "127.0.0.1", port: 8443 },
		tls: { caPath: join(dir, "api/ca.pem"), certPath: join(dir, "api/server.pem"), keyPath: join(dir, "api/server.key") },
		workspaces: [],
		grants: [{ certificateFingerprint: "b".repeat(64), principalId: "laptop-owner", workspaceIds: [], hostAccess: true }],
	};
	for (const [role, entry] of Object.entries(manifest.entryPoints)) {
		const res = spawnSync(process.execPath, [entry], {
			cwd: stage,
			env: { ...env, [configName]: JSON.stringify(hostConfig) },
			encoding: "utf8",
			timeout: 5_000,
		});
		assert.equal(res.status, 1, res.stderr || String(res.error));
		const expected = role === "api" ? "executor_socket_permissions" : "invalid_socket_activation";
		assert.ok(res.stderr.includes(`${role}: ${expected}`), res.stderr);
	}

	// 2. Non-staged --host-native dereferences a symlinked Node binary to a 0755 regular file and installs only runtime deps.
	const fakeNodeReal = join(dir, "fake-node-real");
	const fakeNodeLink = join(dir, "fake-node-link");
	writeFileSync(fakeNodeReal, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	symlinkSync(fakeNodeReal, fakeNodeLink);

	const fullOut = join(dir, "full-native");
	const calls = [];
	const fakeExec = (cmd, args, opts) => {
		calls.push({ cmd, args, cwd: opts?.cwd });
		if (cmd === "git" && args[0] === "rev-parse") return "abc123def456\n";
		if (cmd === "git" && args[0] === "status") return "";
		if (cmd === "git" && args[0] === "archive") return Buffer.from("archive");
		if (cmd === "tar") return "";
		return "";
	};
	const built = buildRemoteBundle(["--host-native", fullOut], {
		platform: "linux",
		arch: "x64",
		nodeVersion: "24.22.1",
		execPath: fakeNodeLink,
		repoDir: repo,
		execFileSyncImpl: fakeExec,
	});
	assert.equal(built.mode, "host-native");
	assert.equal(built.nodeVersion, "24.22.1");
	const nodeStat = lstatSync(join(fullOut, "bin/node"));
	assert.equal(nodeStat.isSymbolicLink(), false, "bin/node must be dereferenced from host symlink");
	assert.equal(nodeStat.isFile(), true);
	assert.equal(nodeStat.mode & 0o777, 0o755);
	assert.ok(calls.some((c) => c.cmd === "npm" && c.args.includes("--omit=dev")));
	assert.equal(calls.some((c) => c.cmd === "npm" && c.args.includes("--include=dev")), false);
	assert.ok(calls.some((c) => c.cmd === join(fullOut, "bin/node") && c.args.includes("--input-type=module") && c.args.some((arg) => arg.includes("./runner/remote-api.mjs") && arg.includes("./runner/remote-executor.mjs"))));

	// 3. Version guards: --host-native rejects Node < 22, while default isolated-worker still requires pinned Node 22.23.4.
	assert.throws(
		() => buildRemoteBundle(["--host-native", join(dir, "old-node")], {
			platform: "linux", nodeVersion: "20.18.0", execPath: fakeNodeReal, repoDir: repo, execFileSyncImpl: fakeExec,
		}),
		/Host-native bundle requires Node >=22/,
	);
	assert.throws(
		() => buildRemoteBundle([join(dir, "wrong-pin")], {
			platform: "linux", nodeVersion: "24.22.1", execPath: fakeNodeReal, repoDir: repo, execFileSyncImpl: fakeExec,
		}),
		/Build with Node 22\.23\.4/,
	);

	// 4. Failure during build removes the partial output directory, while an already-existing directory is preserved untouched.
	const failedOut = join(dir, "failed-native");
	assert.throws(
		() => buildRemoteBundle(["--host-native", failedOut], {
			platform: "linux",
			nodeVersion: "24.22.1",
			execPath: fakeNodeReal,
			repoDir: repo,
			execFileSyncImpl: (cmd, args, opts) => {
				if (cmd === "npm") throw new Error("simulated npm failure");
				return fakeExec(cmd, args, opts);
			},
		}),
		/simulated npm failure/,
	);
	assert.equal(existsSync(failedOut), false, "failed build cleans up partial release directory");
	assert.throws(
		() => buildRemoteBundle(["--host-native", "--stage-only", fullOut], { platform: "linux", repoDir: repo }),
		/EEXIST/,
	);
	assert.equal(existsSync(join(fullOut, "manifest.json")), true, "existing release directory must never be overwritten or removed");
});

test("A9: every runner/*.mjs static import graph stays within host-native runtime packages (no @earendil-works/*)", () => {
	const allowed = new Set(HOST_NATIVE_RUNTIME_PACKAGES);
	const runnerDir = join(repo, "runner");
	const runners = readdirSync(runnerDir).filter((name) => name.endsWith(".mjs")).sort();
	assert.ok(runners.includes("remote-api.mjs") && runners.includes("remote-executor.mjs"));
	for (const name of runners) {
		const graph = collectStaticImportGraph(join(runnerDir, name));
		const disallowed = graph.bareSpecifiers.filter((spec) => !allowed.has(spec));
		assert.deepEqual(
			disallowed,
			[],
			`runner/${name} must not statically import unbundled packages (found: ${disallowed.join(", ")})`,
		);
	}
});
