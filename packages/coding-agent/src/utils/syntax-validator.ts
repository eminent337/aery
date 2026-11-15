/**
 * In-memory pre-flight syntax validator ported from Claude Code (OXC pattern).
 * Catches syntax errors (unclosed braces, truncated blocks, invalid syntax)
 * before files are written to disk.
 */

export interface SyntaxValidationResult {
	valid: boolean;
	error?: string;
	line?: number;
	column?: number;
}

/**
 * Validate syntax in-memory for TypeScript, JavaScript, and JSON.
 * Gracefully permits unsupported formats (.md, .txt, .py, etc.).
 */
export function validateSyntax(filePath: string, content: string): SyntaxValidationResult {
	const ext = filePath.slice(filePath.lastIndexOf(".")).toLowerCase();

	// 1. JSON files
	if (ext === ".json") {
		try {
			JSON.parse(content);
			return { valid: true };
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			return { valid: false, error: `Invalid JSON syntax: ${message}` };
		}
	}

	// 2. TypeScript / JavaScript files (using native Bun.Transpiler)
	const isTs = ext === ".ts" || ext === ".mts" || ext === ".cts";
	const isTsx = ext === ".tsx";
	const isJs = ext === ".js" || ext === ".mjs" || ext === ".cjs";
	const isJsx = ext === ".jsx";

	if (isTs || isTsx || isJs || isJsx) {
		const loader = isTsx ? "tsx" : isJsx ? "jsx" : isTs ? "ts" : "js";
		try {
			const transpiler = new Bun.Transpiler({ loader });
			transpiler.transformSync(content);
			return { valid: true };
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			return { valid: false, error: `Syntax error in ${ext} code: ${message}` };
		}
	}

	// 3. Other languages pass through
	return { valid: true };
}
