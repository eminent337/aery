import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import * as piUtils from "@aryee337/aery-utils";

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const CONTROL_OR_BIDI_PATTERN = /[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;
const UNSAFE_URL_CHARS_PATTERN = /["'`$|;<>\\\s]/;

export interface ValidatedOpenTarget {
	kind: "url" | "path";
	value: string;
}

/**
 * Validate a URL or local path before passing it to an OS opener (`xdg-open`, `open`, `rundll32`).
 * - Rejects control/Unicode bidi format characters.
 * - For URLs (any scheme other than a Windows drive letter): enforces `http:` / `https:`,
 *   rejects embedded credentials (`user:pass@`), and rejects unencoded shell/whitespace metacharacters.
 * - For local file paths: returns the sanitized path (prefixing `./` if relative and starting with `-`).
 */
export function validateOpenTarget(urlOrPath: string): ValidatedOpenTarget {
	if (typeof urlOrPath !== "string") {
		throw new Error("Open target must be a string.");
	}
	if (CONTROL_OR_BIDI_PATTERN.test(urlOrPath)) {
		throw new Error("Open target contains disallowed control or Unicode format characters.");
	}
	const trimmed = urlOrPath.trim();
	if (!trimmed) {
		throw new Error("Open target cannot be empty.");
	}

	if (URL_SCHEME_PATTERN.test(trimmed) && !WINDOWS_DRIVE_PATTERN.test(trimmed)) {
		if (UNSAFE_URL_CHARS_PATTERN.test(trimmed)) {
			throw new Error("URL contains disallowed unencoded metacharacters or whitespace.");
		}
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error(`Invalid URL: ${trimmed}`);
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			throw new Error(`Disallowed URL scheme "${parsed.protocol}"; only http and https URLs are permitted.`);
		}
		if (parsed.username || parsed.password) {
			throw new Error("URLs with embedded credentials are not permitted.");
		}
		return { kind: "url", value: parsed.toString() };
	}

	const safePath = !path.isAbsolute(trimmed) && trimmed.startsWith("-") ? `./${trimmed}` : trimmed;
	return { kind: "path", value: safePath };
}

function getExistingWslLocalPath(urlOrPath: string): string | undefined {
	if (
		process.platform !== "linux" ||
		!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) ||
		!piUtils.$which("wslview")
	) {
		return undefined;
	}

	try {
		const localPath = urlOrPath.startsWith("file://")
			? url.fileURLToPath(urlOrPath)
			: URL_SCHEME_PATTERN.test(urlOrPath) && !WINDOWS_DRIVE_PATTERN.test(urlOrPath)
				? undefined
				: path.resolve(urlOrPath);
		if (!localPath || !fs.existsSync(localPath)) return undefined;

		const result = Bun.spawnSync(["wslpath", "-w", localPath], { stdout: "pipe", stderr: "ignore" });
		if (result.exitCode !== 0) return undefined;

		return result.stdout.toString().trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Open a URL or file path in the default browser/application. Best-effort, never throws. */
export function openPath(urlOrPath: string): void {
	let target: string;
	try {
		target = validateOpenTarget(urlOrPath).value;
	} catch (err) {
		piUtils.logger.warn("Blocked unsafe openPath target", { error: String(err) });
		return;
	}

	let cmd: string[];
	switch (process.platform) {
		case "darwin":
			cmd = ["open", target];
			break;
		case "win32":
			cmd = ["rundll32", "url.dll,FileProtocolHandler", target];
			break;
		default: {
			const wslPath = getExistingWslLocalPath(target);
			cmd = wslPath ? ["wslview", wslPath] : ["xdg-open", target];
			break;
		}
	}
	try {
		Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	} catch {
		// Best-effort: browser opening is non-critical
	}
}
