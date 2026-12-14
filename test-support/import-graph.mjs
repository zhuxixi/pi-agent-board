/**
 * Static import-graph walker for tests (issue #314).
 *
 * Starts at one source file and follows relative static `import ... from` /
 * `export ... from` specifiers recursively. Type-only imports/exports and
 * dynamic `import()` calls are not evaluated at module load, so they are
 * ignored. A `.js` specifier resolves to its `.ts` or `.mjs` sibling the way
 * the TypeScript loader does; extensionless specifiers try `.ts`, `.mjs`, then
 * `.js`.
 *
 * No production code imports this module; it exists so the local-startup test
 * can assert what the extension's static graph actually reaches.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import ts from "typescript";

const RESOLVE_EXTENSIONS = [".ts", ".mjs", ".js"];

function scriptKind(file) {
	if (file.endsWith(".ts")) return ts.ScriptKind.TS;
	if (file.endsWith(".mts")) return ts.ScriptKind.MTS;
	if (file.endsWith(".cts")) return ts.ScriptKind.CTS;
	if (file.endsWith(".tsx")) return ts.ScriptKind.TSX;
	return ts.ScriptKind.JS;
}

/** Non-empty and every binding is type-only: `import { type A }` is erased,
 *  while an empty `import {}` still evaluates the target module. */
function hasOnlyTypeBindings(bindings) {
	return bindings.length > 0 && bindings.every((binding) => binding.isTypeOnly);
}

function isTypeOnlyNamedBindings(named) {
	return ts.isNamedImports(named) && hasOnlyTypeBindings(named.elements);
}

/** @returns {string[]} module specifiers evaluated when the file loads */
function runtimeSpecifiers(file, source) {
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file));
	const specifiers = [];
	for (const statement of parsed.statements) {
		if (ts.isImportDeclaration(statement)) {
			const clause = statement.importClause;
			if (clause?.isTypeOnly) continue;
			if (clause && !clause.name && clause.namedBindings && isTypeOnlyNamedBindings(clause.namedBindings)) continue;
			specifiers.push(statement.moduleSpecifier.text);
			continue;
		}
		if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
			if (statement.isTypeOnly) continue;
			if (statement.exportClause && ts.isNamedExports(statement.exportClause) && hasOnlyTypeBindings(statement.exportClause.elements)) continue;
			specifiers.push(statement.moduleSpecifier.text);
		}
	}
	return specifiers;
}

function resolvesToFile(path) {
	try {
		return existsSync(path) && statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Resolve one relative specifier from a source file. Throws on a miss. */
export function resolveImport(fromFile, specifier) {
	const base = resolve(dirname(fromFile), specifier);
	if (resolvesToFile(base)) return base;
	if (specifier.endsWith(".js")) {
		const stem = base.slice(0, -3);
		for (const extension of [".ts", ".mjs"]) {
			if (resolvesToFile(stem + extension)) return stem + extension;
		}
	}
	if (!extname(specifier)) {
		for (const extension of RESOLVE_EXTENSIONS) {
			if (resolvesToFile(base + extension)) return base + extension;
		}
		const index = resolve(base, "index.ts");
		if (resolvesToFile(index)) return index;
	}
	throw new Error(`cannot resolve ${JSON.stringify(specifier)} from ${fromFile}`);
}

function isRelative(specifier) {
	return specifier.startsWith("./") || specifier.startsWith("../");
}

/**
 * @param {string} entryPath
 * @returns {{ files: string[], bareSpecifiers: string[] }}
 */
export function collectStaticImportGraph(entryPath) {
	const files = [];
	const bareSpecifiers = new Set();
	const visited = new Set();
	const queue = [resolve(entryPath)];
	while (queue.length > 0) {
		const file = queue.shift();
		if (visited.has(file)) continue;
		visited.add(file);
		files.push(file);
		for (const specifier of runtimeSpecifiers(file, readFileSync(file, "utf8"))) {
			if (isRelative(specifier)) queue.push(resolveImport(file, specifier));
			else if (!specifier.startsWith("node:")) bareSpecifiers.add(specifier);
		}
	}
	return { files, bareSpecifiers: [...bareSpecifiers].sort() };
}
