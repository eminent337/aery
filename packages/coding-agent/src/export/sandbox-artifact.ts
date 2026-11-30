/**
 * Sandboxed Interactive HTML Artifact Viewer Builder.
 *
 * Inspired by n8n Nod's artifact safety invariant:
 * - Renders untrusted generated HTML strictly inside a `srcdoc` iframe with
 *   `sandbox="allow-scripts"` (NO `allow-same-origin`) and a strict no-network
 *   Content Security Policy so generated reports/charts cannot exfiltrate data
 *   or touch the parent app DOM.
 */

export const ARTIFACT_NO_NETWORK_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";

function escapeHtmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

/**
 * Wrap raw generated HTML with a strict no-network CSP `<meta>` header.
 */
export function buildSandboxedArtifactDocument(rawHtml: string, title = "Aery Artifact"): string {
	const safeTitle = escapeHtmlAttr(title);
	const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_NO_NETWORK_CSP}">`;
	if (/<head[\s>]/i.test(rawHtml)) {
		return rawHtml.replace(/<head([^>]*)>/i, `<head$1>\n  ${cspMeta}`);
	}
	return [
		"<!DOCTYPE html>",
		'<html lang="en">',
		"<head>",
		'  <meta charset="utf-8">',
		`  ${cspMeta}`,
		`  <title>${safeTitle}</title>`,
		"</head>",
		"<body>",
		rawHtml,
		"</body>",
		"</html>",
	].join("\n");
}

/**
 * Build a safe host iframe tag using `srcdoc` + `sandbox="allow-scripts"` (no same-origin).
 */
export function buildSandboxedArtifactIframe(rawHtml: string, title = "Aery Artifact"): string {
	const doc = buildSandboxedArtifactDocument(rawHtml, title);
	return `<iframe title="${escapeHtmlAttr(title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(doc)}" style="width:100%;height:100%;border:0;"></iframe>`;
}
