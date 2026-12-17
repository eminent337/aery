import { beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@aryee337/aery-core";
import { Settings } from "../src/config/settings";
import { formatTranscriptLines, TranscriptOverlayComponent } from "../src/modes/components/transcript-overlay";
import { initTheme } from "../src/modes/theme/theme";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

beforeAll(async () => {
	await Settings.init();
	await initTheme();
});

const SAMPLE_MESSAGES: AgentMessage[] = [
	{
		role: "user",
		content: [{ type: "text", text: "Check packages/tui/src/components/markdown.ts for math support." }],
		timestamp: 1,
	} as AgentMessage,
	{
		role: "assistant",
		content: [
			{ type: "text", text: "I inspected markdown.ts and added Unicode LaTeX rendering." },
			{ type: "toolCall", id: "t1", name: "read", arguments: { path: "packages/tui/src/components/markdown.ts" } },
		],
		timestamp: 2,
	} as AgentMessage,
	{
		role: "toolResult",
		toolCallId: "t1",
		toolName: "read",
		content: [{ type: "text", text: "export class Markdown { ... }" }],
		isError: false,
		timestamp: 3,
	} as AgentMessage,
];

describe("Phase 3 TUI: /transcript copy-mode overlay", () => {
	it("formats transcript lines across compact, hidden, and full tool modes", () => {
		const compact = formatTranscriptLines(SAMPLE_MESSAGES, "compact", 90);
		expect(compact.plainText).toContain("## You");
		expect(compact.plainText).toContain("## Aery");
		expect(compact.lastAssistantText).toBe("I inspected markdown.ts and added Unicode LaTeX rendering.");
		expect(compact.lines.some(l => l.text.includes("[tools: read(packages/tui/src/components/markdown.ts)]"))).toBe(true);
		expect(compact.lines.some(l => l.text.includes("export class Markdown"))).toBe(false);

		const hidden = formatTranscriptLines(SAMPLE_MESSAGES, "hidden", 90);
		expect(hidden.lines.some(l => l.role === "tool")).toBe(false);

		const full = formatTranscriptLines(SAMPLE_MESSAGES, "full", 90);
		expect(full.lines.some(l => l.text.includes("export class Markdown"))).toBe(true);
	});

	it("renders TranscriptOverlayComponent and supports search, tool-mode cycle, and close", () => {
		let closed = false;
		let renders = 0;
		const overlay = new TranscriptOverlayComponent(
			SAMPLE_MESSAGES,
			() => {
				closed = true;
			},
			() => {
				renders += 1;
			},
		);

		const initial = stripAnsi(overlay.render(100).join("\n"));
		expect(initial).toContain("Transcript · Copy Mode");
		expect(initial).toContain("❯ You");
		expect(initial).toContain("● Aery");

		// Cycle tool mode compact -> hidden
		overlay.handleInput("t");
		const afterToggle = stripAnsi(overlay.render(100).join("\n"));
		expect(afterToggle).toContain("Tools: hidden");

		// Search for "LaTeX"
		overlay.handleInput("/");
		for (const ch of "LaTeX") overlay.handleInput(ch);
		overlay.handleInput("\r");
		const afterSearch = stripAnsi(overlay.render(100).join("\n"));
		expect(afterSearch).toContain('Search: "LaTeX" (1/1)');

		expect(renders).toBeGreaterThanOrEqual(3);
		overlay.handleInput("q");
		expect(closed).toBe(true);
	});
});
