#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const piPackage = "@earendil-works/pi-coding-agent";
const bundleFiles = ["src", "runner", "deploy", "index.ts", "LICENSE", "tsconfig.json"];
const USAGE = "Usage on Linux: node scripts/build-remote-bundle.mjs [--host-native] [--stage-only] <new-release-directory>";
export const HOST_NATIVE_RUNTIME_PACKAGES = Object.freeze(["@xterm/headless", "node-pty", "ws"]);
export const HOST_NATIVE_SMOKE_IMPORTS = Object.freeze(["./runner/remote-api.mjs", "./runner/remote-executor.mjs"]);
export const HOST_NATIVE_MIN_NODE_MAJOR = 22;

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);

/** Pure CLI argument parser for build-remote-bundle.mjs. */
export function parseBundleArgs(argv) {
	if (!Array.isArray(argv)) throw new Error(USAGE);
	let stageOnly = false;
	let hostNative = false;
	const positionals = [];
	for (const arg of argv) {
		if (arg === "--stage-only") {
			if (stageOnly) throw new Error(USAGE);
			stageOnly = true;
		} else if (arg === "--host-native") {
			if (hostNative) throw new Error(USAGE);
			hostNative = true;
		} else if (typeof arg === "string" && arg.startsWith("-")) {
			throw new Error(`Unknown option: ${arg}. ${USAGE}`);
		} else if (typeof arg === "string" && arg.length > 0) {
			positionals.push(arg);
		} else {
			throw new Error(USAGE);
		}
	}
	if (positionals.length !== 1) throw new Error(USAGE);
	return { stageOnly, hostNative, outputDir: positionals[0] };
}

/** Pure manifest builder for both isolated-worker (default) and host-native bundles. */
export function buildBundleManifest({ hostNative, boardRevision, boardVersion, platform, arch, nodeVersion, pins }) {
	const resolvedNodeVersion = hostNative ? nodeVersion : pins.nodeVersion;
	return {
		version: 1,
		mode: hostNative ? "host-native" : "isolated-worker",
		boardRevision,
		boardVersion,
		platform,
		arch,
		nodeVersion: resolvedNodeVersion,
		nodeEntryPoint: "bin/node",
		pi: hostNative
			? null
			: {
				package: piPackage,
				version: pins.dependencies[piPackage],
				entryPoint: `node_modules/${piPackage}/dist/bundle/cli.js`,
			},
		nodePtyVersion: pins.dependencies["node-pty"],
		entryPoints: { api: "runner/remote-api.mjs", executor: "runner/remote-executor.mjs" },
		extension: "src/index.ts",
	};
}

/** Pure package.json builder for the staged release directory. */
export function buildBundlePackageJson({ hostNative, boardVersion, nodeVersion, pins }) {
	if (hostNative) {
		const dependencies = {};
		for (const pkg of HOST_NATIVE_RUNTIME_PACKAGES) {
			const version = pins.dependencies?.[pkg];
			if (!version) throw new Error(`Missing runtime dependency pin for ${pkg}`);
			dependencies[pkg] = version;
		}
		return {
			name: "pi-agent-board-remote-worker",
			version: boardVersion,
			private: true,
			type: "module",
			engines: { node: `>=${nodeVersion}` },
			dependencies,
		};
	}
	return {
		name: "pi-agent-board-remote-worker",
		version: boardVersion,
		private: true,
		type: "module",
		engines: { node: pins.nodeVersion },
		dependencies: { ...pins.dependencies },
		devDependencies: { ...pins.devDependencies },
	};
}

/** Entry guard so tests can import pure helpers without triggering CLI execution. */
export function isMain(metaUrl, argv1 = process.argv[1]) {
	if (!argv1) return false;
	try { return pathToFileURL(realpathSync(argv1)).href === metaUrl; } catch { return false; }
}

/** Build a release bundle directory on Linux. */
export function buildRemoteBundle(argv, {
	platform = process.platform,
	arch = process.arch,
	nodeVersion = process.versions.node,
	execPath = process.execPath,
	repoDir = repo,
	execFileSyncImpl = execFileSync,
} = {}) {
	if (platform !== "linux") throw new Error(USAGE);
	const { stageOnly, hostNative, outputDir } = parseBundleArgs(argv);
	const output = resolve(outputDir);
	const { version: boardVersion, remoteWorkerBundle: pins } = readJson(join(repoDir, "package.json"));
	if (!stageOnly) {
		if (hostNative) {
			const major = Number.parseInt(String(nodeVersion).split(".")[0], 10);
			if (!Number.isInteger(major) || major < HOST_NATIVE_MIN_NODE_MAJOR) {
				throw new Error(`Host-native bundle requires Node >=${HOST_NATIVE_MIN_NODE_MAJOR} (found ${nodeVersion})`);
			}
		} else if (nodeVersion !== pins.nodeVersion) {
			throw new Error(`Build with Node ${pins.nodeVersion}`);
		}
	}
	const git = (...args) => execFileSyncImpl("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
	const boardRevision = git("rev-parse", "HEAD");
	if (!stageOnly && git("status", "--porcelain", "--untracked-files=all", "--", "package.json", ...bundleFiles)) {
		throw new Error("Commit the bundle sources before building a release");
	}
	const manifest = buildBundleManifest({ hostNative, boardRevision, boardVersion, platform, arch, nodeVersion, pins });
	const bundlePkg = buildBundlePackageJson({ hostNative, boardVersion, nodeVersion, pins });

	// Never overwrite a release or a persistent state directory.
	mkdirSync(dirname(output), { recursive: true });
	mkdirSync(output);
	try {
		if (stageOnly) {
			for (const path of bundleFiles) cpSync(join(repoDir, path), join(output, path), { recursive: true });
		} else {
			const archive = execFileSyncImpl("git", ["archive", boardRevision, "--", ...bundleFiles], { cwd: repoDir, maxBuffer: 16 * 1024 * 1024 });
			execFileSyncImpl("tar", ["-xf", "-", "-C", output], { input: archive });
		}
		writeJson(join(output, "package.json"), bundlePkg);
		mkdirSync(join(output, "bin"));
		if (!hostNative) {
			writeFileSync(join(output, "bin/pi"), `#!/bin/sh\nset -eu\nbundle=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$bundle/bin/node" "$bundle/${manifest.pi.entryPoint}" "$@"\n`, { mode: 0o755 });
		}
		if (!stageOnly) {
			// Dereference symlinks (e.g. nvm/mise shims under a 0750 home directory)
			// so pi-board-api can execute the bundled Node binary directly.
			const bundledNode = join(output, manifest.nodeEntryPoint);
			cpSync(realpathSync(execPath), bundledNode);
			chmodSync(bundledNode, 0o755);
			const env = { ...process.env, PATH: `${join(output, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` };
			const npm = (args) => execFileSyncImpl("npm", args, { cwd: output, env, stdio: "inherit" });
			if (hostNative) {
				npm(["install", "--omit=dev", "--no-audit", "--no-fund"]);
				const smokeTargets = [...HOST_NATIVE_RUNTIME_PACKAGES, ...HOST_NATIVE_SMOKE_IMPORTS];
				execFileSyncImpl(
					bundledNode,
					["--input-type=module", "-e", `await Promise.all(${JSON.stringify(smokeTargets)}.map((name) => import(name)))`],
					{ cwd: output, stdio: "inherit" },
				);
			} else {
				npm(["install", "--include=dev", "--no-audit", "--no-fund"]);
				// Resolve TypeScript against the worker's own Pi types, not this checkout's.
				execFileSyncImpl(bundledNode, ["node_modules/typescript/bin/tsc", "--noEmit"], { cwd: output, stdio: "inherit" });
				npm(["prune", "--omit=dev", "--no-audit", "--no-fund"]);
				const version = execFileSyncImpl(join(output, "bin/pi"), ["--version"], { env, encoding: "utf8" }).trim();
				if (version !== manifest.pi.version) throw new Error(`Installed Pi ${version} differs from ${manifest.pi.version}`);
			}
		}
		writeJson(join(output, "manifest.json"), manifest);
		return manifest;
	} catch (error) {
		rmSync(output, { recursive: true, force: true });
		throw error;
	}
}

if (isMain(import.meta.url)) {
	try { buildRemoteBundle(process.argv.slice(2)); }
	catch (error) {
		console.error(`remote bundle: ${error.message}`);
		process.exitCode = 1;
	}
}
