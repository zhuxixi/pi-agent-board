#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const piPackage = "@earendil-works/pi-coding-agent";
const bundleFiles = ["src", "runner", "deploy", "index.ts", "LICENSE", "tsconfig.json"];
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);

function main(args) {
	const stageOnly = args[0] === "--stage-only";
	if (stageOnly) args.shift();
	if (process.platform !== "linux" || args.length !== 1) {
		throw new Error("Usage on Linux: node scripts/build-remote-bundle.mjs [--stage-only] <new-release-directory>");
	}
	const output = resolve(args[0]);
	const { version: boardVersion, remoteWorkerBundle: pins } = readJson(join(repo, "package.json"));
	if (!stageOnly && process.versions.node !== pins.nodeVersion) throw new Error(`Build with Node ${pins.nodeVersion}`);
	const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	const boardRevision = git("rev-parse", "HEAD");
	if (!stageOnly && git("status", "--porcelain", "--untracked-files=all", "--", "package.json", ...bundleFiles)) {
		throw new Error("Commit the bundle sources before building a release");
	}
	const manifest = {
		version: 1, boardRevision, boardVersion, platform: process.platform, arch: process.arch,
		nodeVersion: pins.nodeVersion, nodeEntryPoint: "bin/node",
		pi: { package: piPackage, version: pins.dependencies[piPackage], entryPoint: `node_modules/${piPackage}/dist/bundle/cli.js` },
		nodePtyVersion: pins.dependencies["node-pty"],
		entryPoints: { api: "runner/remote-api.mjs", executor: "runner/remote-executor.mjs" },
		extension: "src/index.ts",
	};

	// Never overwrite a release or a persistent state directory.
	mkdirSync(dirname(output), { recursive: true });
	mkdirSync(output);
	try {
		if (stageOnly) {
			for (const path of bundleFiles) cpSync(join(repo, path), join(output, path), { recursive: true });
		} else {
			const archive = execFileSync("git", ["archive", boardRevision, "--", ...bundleFiles], { cwd: repo, maxBuffer: 16 * 1024 * 1024 });
			execFileSync("tar", ["-xf", "-", "-C", output], { input: archive });
		}
		writeJson(join(output, "package.json"), {
			name: "pi-agent-board-remote-worker", version: boardVersion, private: true, type: "module",
			engines: { node: manifest.nodeVersion }, dependencies: pins.dependencies, devDependencies: pins.devDependencies,
		});
		mkdirSync(join(output, "bin"));
		writeFileSync(join(output, "bin/pi"), `#!/bin/sh\nset -eu\nbundle=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)\nexec "$bundle/bin/node" "$bundle/${manifest.pi.entryPoint}" "$@"\n`, { mode: 0o755 });
		if (!stageOnly) {
			cpSync(process.execPath, join(output, manifest.nodeEntryPoint));
			const env = { ...process.env, PATH: `${join(output, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` };
			const npm = (args) => execFileSync("npm", args, { cwd: output, env, stdio: "inherit" });
			npm(["install", "--include=dev", "--no-audit", "--no-fund"]);
			// Resolve TypeScript against the worker's own Pi types, not this checkout's.
			execFileSync(join(output, manifest.nodeEntryPoint), ["node_modules/typescript/bin/tsc", "--noEmit"], { cwd: output, stdio: "inherit" });
			npm(["prune", "--omit=dev", "--no-audit", "--no-fund"]);
			const version = execFileSync(join(output, "bin/pi"), ["--version"], { env, encoding: "utf8" }).trim();
			if (version !== manifest.pi.version) throw new Error(`Installed Pi ${version} differs from ${manifest.pi.version}`);
		}
		writeJson(join(output, "manifest.json"), manifest);
	} catch (error) {
		rmSync(output, { recursive: true, force: true });
		throw error;
	}
}

try { main(process.argv.slice(2)); }
catch (error) {
	console.error(`remote bundle: ${error.message}`);
	process.exitCode = 1;
}
