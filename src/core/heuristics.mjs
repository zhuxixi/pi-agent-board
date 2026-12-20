/**
 * Pure text heuristics: extracting assistant text, detecting questions/blockers,
 * summarizing tool calls, and formatting relative times. No I/O, fully unit-tested.
 */

/**
 * Join the text content blocks of an assistant message into a single string.
 * Accepts the message object as emitted in JSON mode (`message.content` is an array
 * of `{type,...}` blocks, or, defensively, a plain string).
 * @param {any} message
 * @returns {string}
 */
export function assistantText(message) {
	if (!message) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/**
 * Extract text from a pi AgentToolResult object
 * ({ content: [{ type: "text", text }, ...], details, ... }), or, defensively,
 * a plain string. Unknown-shaped objects yield "" — never "[object Object]"
 * (issue #41; mirrors pi's own convertToolResultOutput join("\n") semantics).
 * @param {any} result
 * @returns {string}
 */
export function toolResultText(result) {
	if (result == null) return "";
	if (typeof result === "string") return result;
	if (typeof result !== "object") return String(result);
	const content = result.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

/**
 * Collect tool-call blocks from an assistant message.
 * @param {any} message
 * @returns {Array<{name:string, arguments:Record<string,any>}>}
 */
export function toolCalls(message) {
	const content = message?.content;
	if (!Array.isArray(content)) return [];
	return content
		.filter((b) => b && b.type === "toolCall")
		.map((b) => ({ name: b.name, arguments: b.arguments ?? {} }));
}

const QUESTION_PHRASES = [
	"need your input",
	"need some input",
	"which option",
	"should i",
	"shall i",
	"please confirm",
	"could you confirm",
	"can you confirm",
	"let me know",
	"do you want",
	"would you like",
	"how would you like",
	"what would you like",
	"which one",
	"please clarify",
	"can you clarify",
	"waiting for your",
];

/**
 * Decide whether the latest assistant text is asking the user a question / is blocked,
 * and extract the question sentence if so.
 * @param {string} text
 * @returns {{ needsInput: boolean, question: string|null }}
 */
export function detectNeedsInput(text) {
	const trimmed = (text || "").trim();
	if (!trimmed) return { needsInput: false, question: null };

	const lower = trimmed.toLowerCase();
	const sentences = splitSentences(trimmed);
	const last = sentences[sentences.length - 1] ?? trimmed;

	// Strongest signal: the message ends on a question mark.
	if (/\?\s*$/.test(trimmed)) {
		const q = [...sentences].reverse().find((s) => s.includes("?")) ?? last;
		return { needsInput: true, question: q.trim() };
	}

	for (const phrase of QUESTION_PHRASES) {
		if (lower.includes(phrase)) {
			const hit = sentences.find((s) => s.toLowerCase().includes(phrase)) ?? last;
			return { needsInput: true, question: hit.trim() };
		}
	}

	return { needsInput: false, question: null };
}

/**
 * Split text into sentences (rough; good enough for previews/blocker extraction).
 * @param {string} text
 * @returns {string[]}
 */
export function splitSentences(text) {
	return (text || "")
		.replace(/\s+/g, " ")
		.trim()
		.split(/(?<=[.!?])\s+/)
		.map((s) => s.trim())
		.filter(Boolean);
}

/**
 * First sentence (or first line) of an assistant message, for compact previews.
 * @param {string} text
 * @returns {string}
 */
export function firstSentence(text) {
	const sentences = splitSentences(text);
	return sentences[0] ?? "";
}

const PATH_KEYS = ["file_path", "path", "filePath", "file", "filename"];

/**
 * Best-effort target path from a tool call's arguments.
 * @param {Record<string,any>} args
 * @returns {string|null}
 */
export function toolPath(args) {
	if (!args || typeof args !== "object") return null;
	for (const k of PATH_KEYS) {
		if (typeof args[k] === "string" && args[k]) return args[k];
	}
	if (typeof args.pattern === "string" && args.pattern) return args.pattern;
	return null;
}

/**
 * Human one-liner for an in-progress tool call, e.g. "Editing src/auth.ts".
 * @param {string} name
 * @param {Record<string,any>} args
 * @returns {string}
 */
export function toolSummary(name, args) {
	const p = toolPath(args);
	const base = p ? baseName(p) : null;
	switch (name) {
		case "edit":
			return base ? `Editing ${base}` : "Editing files";
		case "write":
			return base ? `Writing ${base}` : "Writing files";
		case "read":
			return base ? `Reading ${base}` : "Reading files";
		case "ls":
			return base ? `Listing ${base}` : "Listing files";
		case "find":
			return p ? `Finding ${p}` : "Finding files";
		case "grep":
			return p ? `Searching /${p}/` : "Searching";
		case "bash": {
			const cmd = typeof args?.command === "string" ? args.command.trim() : "";
			if (!cmd) return "Running command";
			const kind = classifyCommand(cmd);
			if (kind === "test") return "Running tests";
			if (kind === "build") return "Building";
			if (kind === "lint") return "Linting";
			if (kind === "git") return `git ${cmd.replace(/^git\s+/, "").split(/\s+/)[0] ?? ""}`.trim();
			return `Running ${truncate(cmd, 32)}`;
		}
		default:
			return base ? `${capitalize(name)} ${base}` : capitalize(name);
	}
}

/**
 * Classify a shell command for review evidence.
 * @param {string} command
 * @returns {"test"|"build"|"lint"|"git"|"install"|"other"}
 */
export function classifyCommand(command) {
	const cmd = String(command || "").trim();
	if (!cmd) return "other";
	if (/\b(test|vitest|jest|pytest|go test|cargo test|npm test|pnpm test|yarn test)\b/.test(cmd)) return "test";
	if (/\b(build|tsc|webpack|vite build|make|cargo build|go build)\b/.test(cmd)) return "build";
	if (/\b(lint|eslint|biome|ruff|clippy)\b/.test(cmd)) return "lint";
	if (/^(git|gh)\b/.test(cmd)) return "git";
	if (/\b(npm install|npm ci|pnpm install|yarn install|bun install)\b/.test(cmd)) return "install";
	return "other";
}

/** @param {string} command @param {number} [n] */
export function commandPreview(command, n = 120) {
	return truncate(String(command || "").replace(/\s+/g, " ").trim(), n);
}

/**
 * Detect file mutation operations from tool name/args.
 * @param {string} name
 * @param {Record<string,any>} args
 * @returns {{ path:string, action:"edited"|"written"|"deleted"|"unknown" }|null}
 */
export function toolFileOperation(name, args) {
	const p = toolPath(args);
	if (!p) return null;
	if (["edit", "multi_edit", "apply_patch"].includes(name)) return { path: p, action: "edited" };
	if (["write", "create_file"].includes(name)) return { path: p, action: "written" };
	if (["delete", "rm", "remove_file"].includes(name)) return { path: p, action: "deleted" };
	return null;
}

/** @param {string} p */
export function baseName(p) {
	const parts = String(p).split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? p;
}

/** @param {string} s */
function capitalize(s) {
	return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

const LONE_HIGH_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g;
const LONE_LOW_SURROGATE_RE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** @param {string} s */
function stripLoneSurrogates(s) {
	if (!s) return s;
	return s.replace(LONE_HIGH_SURROGATE_RE, "").replace(LONE_LOW_SURROGATE_RE, "");
}

/**
 * Truncate to `n` chars with an ellipsis (counts characters, not display width).
 * The budget `n` is in UTF-16 units. The cut never splits a surrogate pair
 * (it backs off one unit when it would), and lone surrogates in the input are
 * stripped from the result — a lone surrogate renders as U+FFFD, whose
 * terminal width can disagree with the computed width and misalign rows.
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
export function truncate(s, n) {
	const str = String(s ?? "");
	if (str.length <= n) return stripLoneSurrogates(str);
	let end = Math.max(0, n - 1);
	const lastUnit = str.charCodeAt(end - 1);
	const nextUnit = str.charCodeAt(end);
	if (lastUnit >= 0xd800 && lastUnit <= 0xdbff && nextUnit >= 0xdc00 && nextUnit <= 0xdfff) end -= 1;
	return `${stripLoneSurrogates(str.slice(0, end))}…`;
}

const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CSI_SEQUENCE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const OTHER_ESCAPE_RE = /\x1b./g;

/**
 * Last non-empty visible line of a raw terminal log chunk: strips OSC/CSI/ESC
 * escape sequences, resolves per-line carriage-return overwrites (progress
 * bars / boot spinners), and returns the final remaining line truncated to
 * `maxLen`. Used to attribute a failed child's exit reason from screen.log
 * into host.json (issue #90). Returns null for empty/all-invisible input.
 * @param {string|null|undefined} text
 * @param {number} [maxLen]
 * @returns {string|null}
 */
export function lastVisibleLogLine(text, maxLen = 200) {
	if (!text) return null;
	const visible = String(text)
		.replace(OSC_SEQUENCE_RE, "")
		.replace(CSI_SEQUENCE_RE, "")
		.replace(OTHER_ESCAPE_RE, "")
		// A \r directly before \n is a line terminator (CRLF), not an overwrite
		// marker — normalize it away so the line content survives.
		.replace(/\r\n/g, "\n");
	const lines = visible.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		// Trailing \r chars are line-terminator junk (PTY ONLCR + the program's own
		// CRLF stack up as \r\r\n) — drop them, then resolve interior \r overwrites.
		const cleaned = lines[i].replace(/\r+$/, "");
		const cr = cleaned.lastIndexOf("\r");
		const line = (cr >= 0 ? cleaned.slice(cr + 1) : cleaned).trim();
		if (line) return truncate(line, maxLen);
	}
	return null;
}

/**
 * Compact relative age, e.g. "10s", "2m", "3h", "4d".
 * @param {number} fromMs
 * @param {number} [nowMs]
 * @returns {string}
 */
export function relativeTime(fromMs, nowMs = Date.now()) {
	if (typeof fromMs !== "number" || !Number.isFinite(fromMs) || typeof nowMs !== "number" || !Number.isFinite(nowMs)) return "—";
	const diff = Math.max(0, nowMs - fromMs);
	const s = Math.floor(diff / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h`;
	const d = Math.floor(h / 24);
	return `${d}d`;
}
