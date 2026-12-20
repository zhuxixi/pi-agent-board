import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createRemoteBackend } from "./client-backend.mjs";

/** Load explicitly configured remote client credentials from private files. */
export function createConfiguredRemoteBackend({ env = process.env, root = process.cwd(), cacheDir } = {}) {
	const baseUrl = env.AGENT_BOARD_REMOTE_URL;
	if (!baseUrl) return { backend: null, error: null };
	const caPath = env.AGENT_BOARD_REMOTE_CA_FILE;
	const certPath = env.AGENT_BOARD_REMOTE_CERT_FILE;
	const keyPath = env.AGENT_BOARD_REMOTE_KEY_FILE;
	if (!caPath || !certPath || !keyPath) return { backend: null, error: "Remote mode configured but CA, client certificate, and private key file paths are required." };
	try {
		for (const path of [certPath, keyPath]) {
			const mode = statSync(path).mode & 0o777;
			if ((mode & 0o077) !== 0) throw new Error("client identity files must not be accessible by group or others");
		}
		statSync(caPath);
		const ca = readFileSync(caPath);
		const certificate = { cert: readFileSync(certPath), key: readFileSync(keyPath) };
		const remoteLabel = typeof env.AGENT_BOARD_REMOTE_LABEL === "string" && env.AGENT_BOARD_REMOTE_LABEL.trim()
			? env.AGENT_BOARD_REMOTE_LABEL.trim()
			: null;
		const backend = createRemoteBackend({ baseUrl, certificate, ca, cacheDir: env.AGENT_BOARD_REMOTE_CACHE_DIR || cacheDir || join(root, "remote-client"), workerIdFallback: env.AGENT_BOARD_REMOTE_WORKER_ID || null, remoteLabel });
		return { backend, error: null };
	} catch {
		return { backend: null, error: "Remote mode configuration is invalid or credential files are unreadable; local mode remains available." };
	}
}
