/**
 * TUI Scroll Position Indicator & Clean Markdown Heading Renderer.
 *
 * Inspired by Antigravity CLI v1.5.12:
 * - Formats `↓ N lines · M turns` when the user is scrolled up above the
 *   bottom of the conversation (`null` when anchored at bottom).
 * - Strips raw `##` to `######` Markdown heading prefixes into clean styled
 *   heading text.
 */

export function formatScrollIndicator(linesBelow: number, turnsBelow = 0): string | null {
	if (!Number.isFinite(linesBelow) || linesBelow <= 0) return null;
	const linesPart = `${Math.floor(linesBelow)} ${Math.floor(linesBelow) === 1 ? "line" : "lines"}`;
	if (Number.isFinite(turnsBelow) && turnsBelow > 0) {
		const turnsPart = `${Math.floor(turnsBelow)} ${Math.floor(turnsBelow) === 1 ? "turn" : "turns"}`;
		return `↓ ${linesPart} · ${turnsPart}`;
	}
	return `↓ ${linesPart}`;
}

/**
 * Strip raw ATX Markdown heading markers (`#` through `######`) from headings
 * outside fenced code blocks so headings display cleanly without raw `##` prefixes.
 */
export function stripRawMarkdownHeadingMarkers(markdown: string): string {
	let inFence = false;
	return markdown
		.split("\n")
		.map(line => {
			if (/^\s*```/.test(line)) {
				inFence = !inFence;
				return line;
			}
			if (inFence) return line;
			const match = /^(\s*)#{1,6}\s+(.*)$/.exec(line);
			return match ? `${match[1]}${match[2].replace(/\s+#+\s*$/, "")}` : line;
		})
		.join("\n");
}
