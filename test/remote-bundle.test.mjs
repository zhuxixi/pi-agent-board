import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
			if (specifier === "node:sqlite" || /\\/remote\\/(?:server\\/|(?:admission-service|attach-relay|authz|executor-adapter|executor-handoff|host-projection|hosted-control-server|http-api|receipt-store|request-store|worker-config|workspace-registry)\\.)|\\/runner\\/remote-(?:api|executor)\\./.test(specifier)) {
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
