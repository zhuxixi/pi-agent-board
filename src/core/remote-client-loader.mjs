/**
 * Lazy loaders for remote-only client modules.
 *
 * Local mode must not evaluate anything under `src/remote/`: the configured
 * client loads the HTTPS backend, and the attach transport loads `ws`. Both
 * modules are therefore imported dynamically only when their feature is used.
 * Import failures degrade to a non-secret error instead of breaking the
 * extension.
 */

const REMOTE_CONFIG_ERROR = "Remote mode could not be loaded; local mode remains available.";
const REMOTE_ATTACH_ERROR = "Remote attach transport unavailable; local mode remains available.";

/**
 * @typedef {Object} RemoteConfig
 * @property {any} backend
 * @property {string|null} error
 */

/**
 * Load the configured remote backend once, on first use by `/agent-board`.
 * Without `AGENT_BOARD_REMOTE_URL` the importer is never called and local mode
 * stays untouched.
 * @param {{
 *   env?: Record<string, string|undefined>,
 *   root?: string,
 *   importConfig?: () => Promise<{ createConfiguredRemoteBackend: (options: { env: Record<string, string|undefined>, root: string }) => RemoteConfig }>,
 * }} [options]
 * @returns {{ load: () => Promise<RemoteConfig>, close: () => Promise<void> }}
 */
export function createRemoteConfigLoader({ env = process.env, root = process.cwd(), importConfig = () => import("../remote/client-config.mjs") } = {}) {
	/** @type {Promise<RemoteConfig>|null} */
	let pending = null;
	/** @type {Promise<void>|null} */
	let closing = null;
	return {
		load() {
			if (!env.AGENT_BOARD_REMOTE_URL) return Promise.resolve({ backend: null, error: null });
			pending ??= importConfig()
				.then(({ createConfiguredRemoteBackend }) => createConfiguredRemoteBackend({ env, root }))
				.catch(() => ({ backend: null, error: REMOTE_CONFIG_ERROR }));
			return pending;
		},
		close() {
			if (!pending) return Promise.resolve();
			// `pending` stays memoized for the loader's lifetime; the closure is
			// memoized separately so repeated shutdown calls stay idempotent.
			closing ??= (async () => {
				const config = await pending.catch(() => null);
				await config?.backend?.close?.();
			})();
			return closing;
		},
	};
}

/**
 * Build a transport factory for a remote attach after `attachTarget` resolves.
 * The attach transport module (and `ws`) is loaded at this point, never during
 * extension startup.
 * @param {{ url: string, tls: unknown }} target
 * @param {() => Promise<{ openAttachTransport: (options: { url: string, tls: unknown }) => unknown }>} [loadTransport]
 * @returns {Promise<() => unknown>}
 */
export async function createRemoteAttachTransportFactory({ url, tls }, loadTransport = () => import("../remote/client-attach-transport.mjs")) {
	let transportModule;
	try {
		transportModule = await loadTransport();
	} catch {
		throw new Error(REMOTE_ATTACH_ERROR);
	}
	return () => transportModule.openAttachTransport({ url, tls });
}
