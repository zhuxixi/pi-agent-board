/**
 * Host launch-context discovery for host-unified remote boards (issue #346).
 *
 * Reads the remote workstation's favorite cwds, Pi settings, custom models
 * metadata (strictly excluding credentials), and cached `pi --list-models`
 * catalog without importing `@earendil-works/pi-coding-agent` so `runner/*.mjs`
 * stays free of unbundled Pi package dependencies.
 */
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { ensureCwdStatsSeeded, rankedCwdCandidates } from "../core/cwd-stats.mjs";
import { sanitizeTerminalText, THINKING_LEVELS } from "./protocol.mjs";
import { hostAllowedRoots, resolveAllowedHostDirectory } from "./workspace-registry.mjs";

const execFileAsync = promisify(execFile);
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const FAILED_CATALOG_RETRY_MS = 30 * 1000;
const LIST_MODELS_TIMEOUT_MS = 8_000;
const LIST_MODELS_MAX_BUFFER = 2 * 1024 * 1024;
const MAX_FAVORITES = 64;

/** @param {unknown} value */
function isThinkingLevel(value) {
	return typeof value === "string" && THINKING_LEVELS.includes(value);
}

/** @param {string|undefined|null} value */
function normalizeThinking(value) {
	return isThinkingLevel(value) ? value : undefined;
}

/** @param {{ provider?: string, id?: string }|null|undefined} a @param {{ provider?: string, id?: string }|null|undefined} b */
function sameModel(a, b) {
	return Boolean(a && b && a.provider === b.provider && a.id === b.id);
}

/** @param {{ reasoning?: boolean, thinkingLevelMap?: Record<string, string|null> }|null|undefined} model */
export function supportedHostThinkingLevels(model) {
	if (!model?.reasoning) return ["off"];
	const map = model.thinkingLevelMap ?? {};
	const levels = THINKING_LEVELS.filter((level) => map[level] !== null);
	return levels.length ? levels : [...THINKING_LEVELS];
}

/**
 * Clamp a requested thinking level to the model's supported set.
 * @param {{ reasoning?: boolean, thinkingLevelMap?: Record<string, string|null> }|null|undefined} model
 * @param {string|null|undefined} requested
 * @param {string=} fallback
 */
export function clampHostThinkingLevel(model, requested, fallback = "off") {
	const supported = supportedHostThinkingLevels(model);
	if (requested && supported.includes(requested)) return requested;
	if (supported.includes(fallback)) return fallback;
	return supported[0] ?? "off";
}

/**
 * Parse tabular stdout emitted by `pi --list-models`.
 * Expected columns: `provider  model  context  max-out  thinking  images`.
 * @param {string} stdout
 */
export function parsePiListModelsOutput(stdout) {
	if (typeof stdout !== "string" || !stdout.trim()) return [];
	const models = [];
	const seen = new Set();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		if (/^provider\s+model\b/i.test(line)) continue;
		if (/^[-=]+$/.test(line)) continue;
		const parts = line.split(/\s+/);
		if (parts.length < 2) continue;
		const provider = sanitizeTerminalText(parts[0]).trim();
		const id = sanitizeTerminalText(parts[1]).trim();
		if (!provider || !id || /\s/.test(provider) || /\s/.test(id)) continue;
		const key = `${provider}/${id}`.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const thinkingRaw = parts.length >= 5 ? parts[4].toLowerCase() : "";
		models.push({
			provider,
			id,
			reasoning: thinkingRaw === "yes" || thinkingRaw === "true",
		});
	}
	return models;
}

/**
 * Extract strictly non-secret model metadata (`id`, `name`, `reasoning`,
 * `thinkingLevelMap`) from Pi's `models.json`. Credentials (`apiKey`,
 * `headers`, `baseUrl`, etc.) are never read or returned.
 * @param {unknown} modelsJson
 */
export function extractCustomModels(modelsJson) {
	const map = new Map();
	if (!modelsJson || typeof modelsJson !== "object" || Array.isArray(modelsJson)) return map;
	const providers = /** @type {Record<string, unknown>} */ (modelsJson).providers;
	if (!providers || typeof providers !== "object" || Array.isArray(providers)) return map;
	for (const [rawProvider, cfg] of Object.entries(providers)) {
		const provider = sanitizeTerminalText(rawProvider).trim();
		if (!provider || !cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
		const list = /** @type {Record<string, unknown>} */ (cfg).models;
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const entry = /** @type {Record<string, unknown>} */ (item);
			const id = typeof entry.id === "string" ? sanitizeTerminalText(entry.id).trim() : "";
			if (!id) continue;
			const name = typeof entry.name === "string" ? sanitizeTerminalText(entry.name).trim() : "";
			const thinkingLevelMap = sanitizeThinkingLevelMap(entry.thinkingLevelMap);
			const key = `${provider}/${id}`.toLowerCase();
			map.set(key, {
				provider,
				id,
				...(name ? { name } : {}),
				...(typeof entry.reasoning === "boolean" ? { reasoning: entry.reasoning } : {}),
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
			});
		}
	}
	return map;
}

function sanitizeThinkingLevelMap(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	/** @type {Record<string, string|null>} */
	const out = {};
	let hasEntries = false;
	for (const level of THINKING_LEVELS) {
		if (!Object.hasOwn(raw, level)) continue;
		const value = raw[level];
		if (value === null) {
			out[level] = null;
			hasEntries = true;
		} else if (typeof value === "string") {
			out[level] = sanitizeTerminalText(value).trim();
			hasEntries = true;
		}
	}
	return hasEntries ? out : null;
}

/**
 * Merge live CLI model rows with custom `models.json` metadata. When CLI
 * discovery fails (`cliFailed === true`), synthesize fallback entries from
 * `settings.json` (`defaultProvider`/`defaultModel` and literal `provider/id`
 * `enabledModels` patterns) so remote selection remains usable.
 */
export function mergeHostModels(cliModels, customModelsMap, { globalSettings = null, projectSettings = null, cliFailed = false } = {}) {
	const merged = [];
	const seen = new Set();

	for (const item of Array.isArray(cliModels) ? cliModels : []) {
		if (!item?.provider || !item?.id) continue;
		const key = `${item.provider}/${item.id}`.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const custom = customModelsMap?.get(key);
		merged.push({
			provider: item.provider,
			id: item.id,
			...(custom?.name ? { name: custom.name } : {}),
			reasoning: typeof custom?.reasoning === "boolean" ? custom.reasoning : Boolean(item.reasoning),
			...(custom?.thinkingLevelMap ? { thinkingLevelMap: custom.thinkingLevelMap } : {}),
		});
	}

	if (customModelsMap instanceof Map) {
		for (const [key, custom] of customModelsMap.entries()) {
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({
				provider: custom.provider,
				id: custom.id,
				...(custom.name ? { name: custom.name } : {}),
				reasoning: typeof custom.reasoning === "boolean" ? custom.reasoning : false,
				...(custom.thinkingLevelMap ? { thinkingLevelMap: custom.thinkingLevelMap } : {}),
			});
		}
	}

	if (cliFailed || merged.length === 0) {
		const fallbackRefs = collectSettingsModelRefs(globalSettings, projectSettings);
		for (const { provider, id } of fallbackRefs) {
			const key = `${provider}/${id}`.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({ provider, id, reasoning: true });
		}
	}

	return merged;
}

function collectSettingsModelRefs(globalSettings, projectSettings) {
	const refs = [];
	for (const settings of [projectSettings, globalSettings]) {
		if (!settings || typeof settings !== "object") continue;
		const provider = typeof settings.defaultProvider === "string" ? sanitizeTerminalText(settings.defaultProvider).trim() : "";
		const modelId = typeof settings.defaultModel === "string" ? sanitizeTerminalText(settings.defaultModel).trim() : "";
		if (provider && modelId && !/\s/.test(provider) && !/\s/.test(modelId)) {
			refs.push({ provider, id: modelId });
		}
		if (Array.isArray(settings.enabledModels)) {
			for (const rawPattern of settings.enabledModels) {
				if (typeof rawPattern !== "string") continue;
				const trimmed = sanitizeTerminalText(rawPattern).trim();
				if (!trimmed || hasGlob(trimmed)) continue;
				const cleaned = stripTrailingThinkingSuffix(trimmed);
				const slash = cleaned.indexOf("/");
				if (slash <= 0 || slash >= cleaned.length - 1) continue;
				const p = cleaned.slice(0, slash).trim();
				const id = cleaned.slice(slash + 1).trim();
				if (p && id && !/\s/.test(p) && !/\s/.test(id)) refs.push({ provider: p, id });
			}
		}
	}
	return refs;
}

function stripTrailingThinkingSuffix(pattern) {
	const colonIdx = pattern.lastIndexOf(":");
	if (colonIdx === -1) return pattern;
	const suffix = pattern.slice(colonIdx + 1);
	return isThinkingLevel(suffix) ? pattern.slice(0, colonIdx) : pattern;
}

/**
 * Resolve scoped model choices and default model/thinking matching Pi's
 * SettingsManager hierarchy (project `<cwd>/.pi/settings.json` overrides
 * global `~/.pi/agent/settings.json`).
 */
export function resolveHostScopedModels({ availableModels = [], globalSettings = null, projectSettings = null } = {}) {
	const patterns = Array.isArray(projectSettings?.enabledModels)
		? projectSettings.enabledModels
		: (Array.isArray(globalSettings?.enabledModels) ? globalSettings.enabledModels : null);
	const defaultProvider = nonEmptyString(projectSettings?.defaultProvider) ?? nonEmptyString(globalSettings?.defaultProvider);
	const defaultModelId = nonEmptyString(projectSettings?.defaultModel) ?? nonEmptyString(globalSettings?.defaultModel);
	const preferredModel = defaultProvider && defaultModelId
		? findExactModelReferenceMatch(`${defaultProvider}/${defaultModelId}`, availableModels) ?? null
		: null;
	const rawDefaultThinking = normalizeThinking(projectSettings?.defaultThinkingLevel)
		?? normalizeThinking(globalSettings?.defaultThinkingLevel)
		?? "off";

	const scoped = resolveScopedModels(patterns, availableModels);
	const fallbackChoices = sortModels(availableModels, preferredModel).map((model) => ({ model }));
	const choices = scoped.length ? scoped : fallbackChoices;
	const scopeSource = scoped.length ? "scoped" : "all";
	const selectedChoice = preferredModel ? choices.find((choice) => sameModel(choice.model, preferredModel)) : undefined;
	const selectedModel = selectedChoice?.model ?? choices[0]?.model ?? preferredModel ?? null;
	const thinkingBase = selectedChoice?.thinkingLevel ?? rawDefaultThinking;
	const defaultThinking = clampHostThinkingLevel(selectedModel, thinkingBase, rawDefaultThinking);

	return {
		choices: choices.map((choice) => ({
			model: sanitizeModelDto(choice.model),
			...(choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}),
		})),
		selectedModel: selectedModel ? sanitizeModelDto(selectedModel) : null,
		defaultModel: selectedModel ? `${sanitizeTerminalText(selectedModel.provider)}/${sanitizeTerminalText(selectedModel.id)}` : null,
		defaultThinking,
		thinkingOptions: supportedHostThinkingLevels(selectedModel),
		scopeSource,
	};
}

function sanitizeModelDto(model) {
	return {
		provider: sanitizeTerminalText(model.provider),
		id: sanitizeTerminalText(model.id),
		...(model.name ? { name: sanitizeTerminalText(model.name) } : {}),
		reasoning: Boolean(model.reasoning),
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
	};
}

function nonEmptyString(value) {
	if (typeof value !== "string") return null;
	const trimmed = sanitizeTerminalText(value).trim();
	return trimmed || null;
}

function sortModels(models, current) {
	return [...models].sort((a, b) => {
		const aCurrent = sameModel(a, current);
		const bCurrent = sameModel(b, current);
		if (aCurrent && !bCurrent) return -1;
		if (!aCurrent && bCurrent) return 1;
		const providerCmp = a.provider.localeCompare(b.provider);
		return providerCmp !== 0 ? providerCmp : a.id.localeCompare(b.id);
	});
}

function resolveScopedModels(patterns, availableModels) {
	const available = Array.isArray(availableModels) ? availableModels : [];
	if (!patterns?.length) return [];
	const scoped = [];
	for (const rawPattern of patterns) {
		const pattern = String(rawPattern || "").trim();
		if (!pattern) continue;
		if (hasGlob(pattern)) {
			const colonIdx = pattern.lastIndexOf(":");
			let globPattern = pattern;
			let thinkingLevel;
			if (colonIdx !== -1) {
				const suffix = pattern.slice(colonIdx + 1);
				if (isThinkingLevel(suffix)) {
					thinkingLevel = suffix;
					globPattern = pattern.slice(0, colonIdx);
				}
			}
			const matches = available.filter((model) => matchGlob(`${model.provider}/${model.id}`, globPattern) || matchGlob(model.id, globPattern));
			for (const model of matches) pushUnique(scoped, { model, thinkingLevel });
			continue;
		}
		const parsed = parseModelPattern(pattern, available);
		if (parsed.model) pushUnique(scoped, { model: parsed.model, thinkingLevel: parsed.thinkingLevel });
	}
	return scoped;
}

function pushUnique(choices, choice) {
	if (!choices.find((entry) => sameModel(entry.model, choice.model))) choices.push(choice);
}

function hasGlob(pattern) {
	return /[*?[]/.test(pattern);
}

function matchGlob(text, glob) {
	try {
		return new RegExp(`^${globToRegExp(glob)}$`, "i").test(text);
	} catch {
		return false;
	}
}

function globToRegExp(glob) {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i];
		if (ch === "*") {
			out += ".*";
			continue;
		}
		if (ch === "?") {
			out += ".";
			continue;
		}
		if (ch === "[") {
			const end = glob.indexOf("]", i + 1);
			if (end > i) {
				out += glob.slice(i, end + 1);
				i = end;
				continue;
			}
		}
		out += ch.replace(/[|\\{}()[\]^$+*?.]/g, "\\$&");
	}
	return out;
}

function isAlias(id) {
	if (id.endsWith("-latest")) return true;
	return !/-\d{8}$/.test(id);
}

function findExactModelReferenceMatch(modelReference, availableModels) {
	const trimmed = modelReference.trim();
	if (!trimmed) return undefined;
	const lower = trimmed.toLowerCase();
	const canonicalMatches = availableModels.filter((model) => `${model.provider}/${model.id}`.toLowerCase() === lower);
	if (canonicalMatches.length === 1) return canonicalMatches[0];
	if (canonicalMatches.length > 1) return undefined;
	const slashIndex = trimmed.indexOf("/");
	if (slashIndex !== -1) {
		const provider = trimmed.slice(0, slashIndex).trim();
		const modelId = trimmed.slice(slashIndex + 1).trim();
		if (provider && modelId) {
			const providerMatches = availableModels.filter((model) => model.provider.toLowerCase() === provider.toLowerCase() && model.id.toLowerCase() === modelId.toLowerCase());
			if (providerMatches.length === 1) return providerMatches[0];
			if (providerMatches.length > 1) return undefined;
		}
	}
	const idMatches = availableModels.filter((model) => model.id.toLowerCase() === lower);
	return idMatches.length === 1 ? idMatches[0] : undefined;
}

function tryMatchModel(modelPattern, availableModels) {
	const exact = findExactModelReferenceMatch(modelPattern, availableModels);
	if (exact) return exact;
	const lower = modelPattern.toLowerCase();
	const matches = availableModels.filter((model) => model.id.toLowerCase().includes(lower) || model.name?.toLowerCase().includes(lower));
	if (!matches.length) return undefined;
	const aliases = matches.filter((model) => isAlias(model.id));
	const dated = matches.filter((model) => !isAlias(model.id));
	if (aliases.length) return aliases.sort((a, b) => b.id.localeCompare(a.id))[0];
	return dated.sort((a, b) => b.id.localeCompare(a.id))[0];
}

function parseModelPattern(pattern, availableModels) {
	const exact = tryMatchModel(pattern, availableModels);
	if (exact) return { model: exact, thinkingLevel: undefined };
	const lastColon = pattern.lastIndexOf(":");
	if (lastColon === -1) return { model: undefined, thinkingLevel: undefined };
	const prefix = pattern.slice(0, lastColon);
	const suffix = pattern.slice(lastColon + 1);
	if (isThinkingLevel(suffix)) {
		const result = parseModelPattern(prefix, availableModels);
		if (result.model) return { model: result.model, thinkingLevel: suffix };
		return result;
	}
	return parseModelPattern(prefix, availableModels);
}

function readJsonSafe(filePath) {
	try {
		return JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
}

function fileMtimeKey(filePath) {
	try {
		return String(Math.trunc(statSync(filePath).mtimeMs));
	} catch {
		return "0";
	}
}

/**
 * Create a cached host launch-context provider for one `host-unified` executor.
 * Discovers favorite directories, host `$HOME`/`allowedRoots`, and live models
 * scoped to either the host default or a requested remote `cwd`.
 */
export function createHostLaunchContextProvider({
	root,
	homeDir = homedir(),
	agentDir = process.env.PI_CODING_AGENT_DIR || join(homeDir, ".pi", "agent"),
	allowedRoots = [],
	piCommand = "pi",
	execFileImpl = execFileAsync,
	cacheTtlMs = DEFAULT_CACHE_TTL_MS,
	now = Date.now,
} = {}) {
	let cachedCatalog = null;
	let inFlightCatalog = null;

	function configStamp() {
		// Stat only — never read auth.json contents.
		return [
			fileMtimeKey(join(agentDir, "settings.json")),
			fileMtimeKey(join(agentDir, "models.json")),
			fileMtimeKey(join(agentDir, "auth.json")),
		].join(":");
	}

	function refreshCliModels(stamp) {
		if (inFlightCatalog) return inFlightCatalog;
		inFlightCatalog = (async () => {
			let cliModels = [];
			let cliFailed = false;
			try {
				const res = await execFileImpl(piCommand, ["--list-models"], {
					timeout: LIST_MODELS_TIMEOUT_MS,
					maxBuffer: LIST_MODELS_MAX_BUFFER,
				});
				cliModels = parsePiListModelsOutput(typeof res === "string" ? res : (res?.stdout ?? ""));
				if (cliModels.length === 0) cliFailed = true;
			} catch {
				cliFailed = true;
			}
			const finishedAt = now();
			const next = { stamp, fetchedAt: finishedAt, lastFailedAt: null, cliModels, cliFailed };
			// Do not replace a good catalog with a transient CLI failure when config has not changed;
			// stamp lastFailedAt so SWR backs off for FAILED_CATALOG_RETRY_MS instead of respawning on every call.
			if (!cliFailed || !cachedCatalog || cachedCatalog.stamp !== stamp || cachedCatalog.cliFailed) {
				cachedCatalog = next;
			} else {
				cachedCatalog = { ...cachedCatalog, lastFailedAt: finishedAt };
			}
			return next;
		})().finally(() => {
			inFlightCatalog = null;
		});
		return inFlightCatalog;
	}

	async function loadCliModels() {
		const stamp = configStamp();
		const ts = now();
		if (cachedCatalog && cachedCatalog.stamp === stamp) {
			const age = ts - cachedCatalog.fetchedAt;
			if (!cachedCatalog.cliFailed) {
				if (age < cacheTtlMs) return cachedCatalog;
				// Stale-while-revalidate: return warm catalog immediately and refresh in background,
				// respecting FAILED_CATALOG_RETRY_MS when the last background refresh failed.
				if (cachedCatalog.lastFailedAt === null || ts - cachedCatalog.lastFailedAt >= FAILED_CATALOG_RETRY_MS) {
					void refreshCliModels(stamp);
				}
				return cachedCatalog;
			}
			if (age < FAILED_CATALOG_RETRY_MS) return cachedCatalog;
		}
		return refreshCliModels(stamp);
	}

	function warm() {
		return loadCliModels().catch(() => null);
	}

	function resolveRealHome() {
		try {
			return realpathSync(homeDir);
		} catch {
			return homeDir;
		}
	}

	function collectFavorites(realHome) {
		ensureCwdStatsSeeded(root);
		const ranked = rankedCwdCandidates(root);
		const favorites = [];
		const seen = new Set();
		for (const entry of ranked) {
			if (favorites.length >= MAX_FAVORITES) break;
			try {
				const resolved = resolveAllowedHostDirectory(entry.path, { homeDir, allowedRoots });
				if (seen.has(resolved.cwd)) continue;
				seen.add(resolved.cwd);
				favorites.push({
					path: resolved.cwd,
					count: Number.isFinite(entry.count) && entry.count > 0 ? Math.floor(entry.count) : 0,
				});
			} catch {
				// Skip missing directories or paths outside [homeDir, ...allowedRoots].
			}
		}
		if (realHome && !seen.has(realHome)) {
			try {
				const resolved = resolveAllowedHostDirectory(realHome, { homeDir, allowedRoots });
				favorites.push({ path: resolved.cwd, count: 0 });
			} catch {
				// Home may be absent in isolated test fixtures that only configure allowedRoots.
			}
		}
		return favorites;
	}

	async function getContext({ cwd } = {}) {
		let requestedCwd = null;
		if (cwd !== undefined && cwd !== null && cwd !== "") {
			requestedCwd = resolveAllowedHostDirectory(cwd, { homeDir, allowedRoots }).cwd;
		}
		const realHome = resolveRealHome();
		const normalizedRoots = hostAllowedRoots({ homeDir, allowedRoots });
		const realAllowedRoots = [];
		const seenRoots = new Set();
		for (const entry of normalizedRoots) {
			try {
				const real = realpathSync(entry);
				if (!seenRoots.has(real)) {
					seenRoots.add(real);
					realAllowedRoots.push(real);
				}
			} catch {
				// Skip missing roots.
			}
		}

		const favorites = collectFavorites(realHome);
		const defaultCwd = requestedCwd
			?? favorites.find((entry) => entry.count > 0)?.path
			?? favorites[0]?.path
			?? realHome
			?? realAllowedRoots[0]
			?? "";

		const globalSettings = readJsonSafe(join(agentDir, "settings.json"));
		const projectSettings = defaultCwd ? readJsonSafe(join(defaultCwd, ".pi", "settings.json")) : null;
		const customModelsMap = extractCustomModels(readJsonSafe(join(agentDir, "models.json")));
		const catalog = await loadCliModels();
		const availableModels = mergeHostModels(catalog.cliModels, customModelsMap, {
			globalSettings,
			projectSettings,
			cliFailed: catalog.cliFailed,
		});
		const modelContext = resolveHostScopedModels({
			availableModels,
			globalSettings,
			projectSettings,
		});

		return {
			homeDir: realHome,
			defaultCwd,
			allowedRoots: realAllowedRoots,
			favorites,
			defaultModel: modelContext.defaultModel,
			defaultThinking: modelContext.defaultThinking,
			scopeSource: modelContext.scopeSource,
			choices: modelContext.choices,
			thinkingOptions: modelContext.thinkingOptions,
		};
	}

	return { getContext, warm };
}
