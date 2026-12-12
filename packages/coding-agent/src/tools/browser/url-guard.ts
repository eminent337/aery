/**
 * Browser navigation URL safety guard.
 *
 * Ensures headless/attached browser navigation only opens explicit web origins
 * (`http:`, `https:`, or `about:blank`) and rejects dangerous schemes (`file:`,
 * `javascript:`, `data:`, `chrome:`, `chrome-extension:`, `view-source:`, etc.),
 * control/Unicode bidi characters, and embedded URL credentials.
 */

import { ToolError } from "../tool-errors";

const BROWSER_CONTROL_OR_BIDI_PATTERN = /[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

export function assertSafeBrowserUrl(rawUrl: string): void {
	if (typeof rawUrl !== "string") {
		throw new ToolError("Browser navigation URL must be a string.");
	}
	if (BROWSER_CONTROL_OR_BIDI_PATTERN.test(rawUrl)) {
		throw new ToolError("Browser URL contains disallowed control or Unicode format characters.");
	}
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new ToolError("Browser navigation URL cannot be empty.");
	}
	if (trimmed === "about:blank") {
		return;
	}

	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new ToolError(`Invalid browser navigation URL: ${trimmed}`);
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new ToolError(
			`Disallowed browser URL scheme "${parsed.protocol}". Only http:, https:, and about:blank are allowed.`,
		);
	}
	if (parsed.username || parsed.password) {
		throw new ToolError("Browser navigation URLs with embedded credentials are not permitted.");
	}
}
