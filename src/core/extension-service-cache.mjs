/**
 * Per-extension service cache for the Pi entry point (issue #354).
 *
 * Reuses one service instance while `cwd` is unchanged, proxying live
 * `availableModels` through the most recent `ExtensionContext`. Only the first
 * construction in a non-hosted top-level session schedules screen-log GC;
 * hosted children and subsequent cwd-change rebuilds pass
 * `scheduleScreenLogGc: false` so high-frequency events never trigger repeated
 * full-disk sweeps or wipe per-service caches (`noticeProbeMemo`,
 * `desyncThrottle`, `inflightAttachResolvers`).
 */

/**
 * @template TService
 * @param {{
 *   isHostedChild: boolean,
 *   createService: (opts: {
 *     defaultCwd: string,
 *     availableModels: () => Array<{ provider: string, id: string }> | undefined,
 *     scheduleScreenLogGc: boolean,
 *   }) => TService,
 * }} opts
 * @returns {{
 *   get: (ctx: { cwd: string, modelRegistry?: { getAvailable: () => Array<{ provider: string, id: string }> } }) => TService,
 *   reset: () => void,
 * }}
 */
export function createExtensionServiceCache(opts) {
	const { isHostedChild, createService } = opts;
	/** @type {TService|null} */
	let cachedService = null;
	/** @type {string|null} */
	let cachedCwd = null;
	/** @type {{ cwd: string, modelRegistry?: { getAvailable: () => Array<{ provider: string, id: string }> } }|null} */
	let latestCtx = null;
	let gcScheduled = Boolean(isHostedChild);

	const availableModels = () => {
		try {
			return latestCtx?.modelRegistry?.getAvailable();
		} catch {
			return undefined;
		}
	};

	return {
		get(ctx) {
			latestCtx = ctx;
			const cwd = ctx.cwd;
			if (cachedService !== null && cachedCwd === cwd) {
				return cachedService;
			}
			const scheduleScreenLogGc = !gcScheduled;
			const service = createService({
				defaultCwd: cwd,
				availableModels,
				scheduleScreenLogGc,
			});
			gcScheduled = true;
			cachedCwd = cwd;
			cachedService = service;
			return service;
		},
		reset() {
			cachedService = null;
			cachedCwd = null;
			latestCtx = null;
		},
	};
}
