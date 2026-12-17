/**
 * Scrollable `/transcript` copy-mode overlay (inspired by Claude Code's transcript mode).
 *
 * Displays the session conversation in a clean, scrollable, searchable viewer with
 * 1-key clipboard copy (`y` current/latest assistant reply, `Y` full plain-text transcript)
 * and `t` to cycle tool detail mode (compact -> hidden -> full).
 */
import type { AgentMessage } from "@aryee337/aery-core";
import { type Component, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@aryee337/aery-tui";
import { copyToClipboard } from "../../utils/clipboard";
import { theme } from "../theme/theme";
import { bottomBorder, divider, row, topBorder } from "./overlay-box";

export type TranscriptToolMode = "compact" | "hidden" | "full";

export interface TranscriptLine {
	text: string;
	styled: string;
	turnIndex: number;
	role: "user" | "assistant" | "tool" | "system";
}

function extractTextBlocks(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
			parts.push(b.text);
		}
	}
	return parts.join("\n\n");
}

function extractToolCalls(content: unknown): Array<{ name: string; argsPreview: string }> {
	if (!Array.isArray(content)) return [];
	const calls: Array<{ name: string; argsPreview: string }> = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "toolCall" && typeof b.name === "string") {
			let argsPreview = "";
			if (b.arguments && typeof b.arguments === "object") {
				const argsObj = b.arguments as Record<string, unknown>;
				const primary =
					argsObj.path ?? argsObj.file_path ?? argsObj.command ?? argsObj.pattern ?? argsObj.query ?? argsObj.url;
				if (typeof primary === "string" && primary.trim()) {
					argsPreview = primary.trim().slice(0, 80);
				}
			}
			calls.push({ name: b.name, argsPreview });
		}
	}
	return calls;
}

/**
 * Format session messages into clean plain-text + styled transcript lines.
 */
export function formatTranscriptLines(
	messages: readonly AgentMessage[],
	toolMode: TranscriptToolMode = "compact",
	wrapWidth = 96,
): { lines: TranscriptLine[]; plainText: string; lastAssistantText: string } {
	const lines: TranscriptLine[] = [];
	const plainSections: string[] = [];
	let lastAssistantText = "";
	let turnIndex = 0;

	const pushWrapped = (
		rawText: string,
		role: TranscriptLine["role"],
		styler: (s: string) => string,
		tIdx: number,
	) => {
		for (const rawLine of rawText.split("\n")) {
			if (!rawLine) {
				lines.push({ text: "", styled: "", turnIndex: tIdx, role });
				continue;
			}
			const wrapped = wrapTextWithAnsi(rawLine, Math.max(20, wrapWidth));
			for (const w of wrapped) {
				lines.push({ text: w, styled: styler(w), turnIndex: tIdx, role });
			}
		}
	};

	for (const msg of messages) {
		if (msg.role === "user") {
			const text = extractTextBlocks(msg.content).trim();
			if (!text) continue;
			turnIndex += 1;
			if (lines.length > 0) lines.push({ text: "", styled: "", turnIndex, role: "user" });
			const header = "❯ You";
			lines.push({ text: header, styled: theme.bold(theme.fg("accent", header)), turnIndex, role: "user" });
			pushWrapped(text, "user", s => theme.fg("text", s), turnIndex);
			plainSections.push(`## You\n\n${text}`);
		} else if (msg.role === "assistant") {
			const text = extractTextBlocks(msg.content).trim();
			const toolCalls = extractToolCalls(msg.content);
			if (!text && (toolCalls.length === 0 || toolMode === "hidden")) continue;
			turnIndex += 1;
			if (lines.length > 0) lines.push({ text: "", styled: "", turnIndex, role: "assistant" });
			const header = "● Aery";
			lines.push({
				text: header,
				styled: theme.bold(theme.fg("success", header)),
				turnIndex,
				role: "assistant",
			});
			if (text) {
				pushWrapped(text, "assistant", s => theme.fg("text", s), turnIndex);
				lastAssistantText = text;
				plainSections.push(`## Aery\n\n${text}`);
			}
			if (toolCalls.length > 0 && toolMode !== "hidden") {
				const summary =
					toolMode === "compact"
						? `[tools: ${toolCalls.map(c => (c.argsPreview ? `${c.name}(${c.argsPreview})` : c.name)).join(", ")}]`
						: toolCalls.map(c => `• ${c.name}${c.argsPreview ? `: ${c.argsPreview}` : ""}`).join("\n");
				pushWrapped(summary, "tool", s => theme.fg("dim", s), turnIndex);
				if (toolMode === "full") {
					plainSections.push(summary);
				}
			}
		} else if (msg.role === "toolResult" && toolMode === "full") {
			const text = extractTextBlocks(msg.content).trim();
			if (!text) continue;
			const snippet = text.length > 600 ? `${text.slice(0, 600)}…` : text;
			const label = `↳ ${msg.toolName} result:`;
			lines.push({ text: label, styled: theme.fg("muted", label), turnIndex, role: "tool" });
			pushWrapped(snippet, "tool", s => theme.fg("dim", s), turnIndex);
		}
	}

	return {
		lines,
		plainText: plainSections.join("\n\n---\n\n"),
		lastAssistantText,
	};
}

export class TranscriptOverlayComponent implements Component {
	#messages: readonly AgentMessage[];
	#toolMode: TranscriptToolMode = "compact";
	#scrollOffset = 0;
	#initializedScroll = false;
	#searchQuery = "";
	#editingSearch = false;
	#matchLines: number[] = [];
	#currentMatchIdx = -1;
	#statusNotice = "";
	#lastWidth = 96;
	#cachedLines: TranscriptLine[] = [];
	#cachedPlainText = "";
	#cachedLastAssistant = "";
	#onClose: () => void;
	#onRequestRender: () => void;

	constructor(messages: readonly AgentMessage[], onClose: () => void, onRequestRender: () => void) {
		this.#messages = messages;
		this.#onClose = onClose;
		this.#onRequestRender = onRequestRender;
		this.#rebuild(96);
	}

	#rebuild(innerWidth: number): void {
		this.#lastWidth = innerWidth;
		const formatted = formatTranscriptLines(this.#messages, this.#toolMode, innerWidth);
		this.#cachedLines = formatted.lines;
		this.#cachedPlainText = formatted.plainText;
		this.#cachedLastAssistant = formatted.lastAssistantText;
		this.#recomputeMatches();
	}

	#recomputeMatches(): void {
		this.#matchLines = [];
		this.#currentMatchIdx = -1;
		const q = this.#searchQuery.trim().toLowerCase();
		if (!q) return;
		for (let i = 0; i < this.#cachedLines.length; i++) {
			if (this.#cachedLines[i].text.toLowerCase().includes(q)) {
				this.#matchLines.push(i);
			}
		}
		if (this.#matchLines.length > 0) {
			this.#currentMatchIdx = 0;
			this.#scrollOffset = Math.max(0, this.#matchLines[0] - 2);
		}
	}

	#copyText(text: string, label: string): void {
		if (!text.trim()) {
			this.#statusNotice = `Nothing to copy for ${label}`;
			this.#onRequestRender();
			return;
		}
		const lineCount = text.split("\n").length;
		this.#statusNotice = `Copied ${label} (${lineCount} line${lineCount === 1 ? "" : "s"})`;
		void copyToClipboard(text).catch(() => {
			this.#statusNotice = "Clipboard copy failed";
			this.#onRequestRender();
		});
		this.#onRequestRender();
	}

	handleInput(data: string): void {
		if (this.#editingSearch) {
			if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.#editingSearch = false;
				this.#onRequestRender();
				return;
			}
			if (matchesKey(data, "backspace")) {
				this.#searchQuery = this.#searchQuery.slice(0, -1);
				this.#recomputeMatches();
				this.#onRequestRender();
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.#searchQuery = "";
				this.#recomputeMatches();
				this.#onRequestRender();
				return;
			}
			if (data.length === 1 && data >= " " && data <= "~") {
				this.#searchQuery += data;
				this.#recomputeMatches();
				this.#onRequestRender();
			}
			return;
		}

		if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) {
			this.#onClose();
			return;
		}

		if (data === "/") {
			this.#editingSearch = true;
			this.#statusNotice = "";
			this.#onRequestRender();
			return;
		}

		if (data === "t") {
			this.#toolMode =
				this.#toolMode === "compact" ? "hidden" : this.#toolMode === "hidden" ? "full" : "compact";
			this.#rebuild(this.#lastWidth);
			this.#scrollOffset = Math.min(this.#scrollOffset, Math.max(0, this.#cachedLines.length - 10));
			this.#statusNotice = `Tools: ${this.#toolMode}`;
			this.#onRequestRender();
			return;
		}

		if (data === "y") {
			this.#copyText(this.#cachedLastAssistant, "latest Aery reply");
			return;
		}

		if (data === "Y") {
			this.#copyText(this.#cachedPlainText, "full transcript");
			return;
		}

		if (data === "n" && this.#matchLines.length > 0) {
			this.#currentMatchIdx = (this.#currentMatchIdx + 1) % this.#matchLines.length;
			this.#scrollOffset = Math.max(0, this.#matchLines[this.#currentMatchIdx] - 2);
			this.#onRequestRender();
			return;
		}

		if (data === "N" && this.#matchLines.length > 0) {
			this.#currentMatchIdx = (this.#currentMatchIdx - 1 + this.#matchLines.length) % this.#matchLines.length;
			this.#scrollOffset = Math.max(0, this.#matchLines[this.#currentMatchIdx] - 2);
			this.#onRequestRender();
			return;
		}

		const maxScroll = Math.max(0, this.#cachedLines.length - 10);
		if (matchesKey(data, "down") || data === "j") {
			this.#scrollOffset = Math.min(maxScroll, this.#scrollOffset + 1);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 1);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.#scrollOffset = Math.min(maxScroll, this.#scrollOffset + 14);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 14);
			this.#onRequestRender();
			return;
		}
		if (data === "g") {
			this.#scrollOffset = 0;
			this.#onRequestRender();
			return;
		}
		if (data === "G") {
			this.#scrollOffset = maxScroll;
			this.#onRequestRender();
		}
	}

	invalidate(): void {
		// Rebuilt dynamically on width change
	}

	render(width: number): string[] {
		const boxWidth = Math.max(40, width);
		const innerWidth = Math.max(20, boxWidth - 4);
		if (innerWidth !== this.#lastWidth) {
			this.#rebuild(innerWidth);
		}

		const totalRows = Math.max(16, (process.stdout.rows || 34) - 4);
		const bodyHeight = Math.max(8, totalRows - 6);
		if (!this.#initializedScroll) {
			this.#scrollOffset = Math.max(0, this.#cachedLines.length - bodyHeight);
			this.#initializedScroll = true;
		}

		const out: string[] = [];
		out.push(topBorder(boxWidth, "Transcript · Copy Mode"));

		const modeBadge = theme.fg("muted", `Tools: ${this.#toolMode}`);
		const searchStatus = this.#editingSearch
			? theme.fg("accent", `Search: ${this.#searchQuery}▎`)
			: this.#searchQuery
				? theme.fg(
						"accent",
						`Search: "${this.#searchQuery}" (${this.#matchLines.length === 0 ? "0 matches" : `${this.#currentMatchIdx + 1}/${this.#matchLines.length}`})`,
					)
				: this.#statusNotice
					? theme.fg("success", this.#statusNotice)
					: theme.fg("dim", "Press / to search · y copy reply · Y copy all");
		out.push(row(`${modeBadge}  ${theme.fg("dim", "│")}  ${searchStatus}`, boxWidth));
		out.push(divider(boxWidth));

		if (this.#cachedLines.length === 0) {
			out.push(row(theme.fg("muted", "No conversation messages in this session yet."), boxWidth));
			for (let i = 1; i < bodyHeight; i++) out.push(row("", boxWidth));
		} else {
			const matchSet = new Set(this.#matchLines);
			const activeMatchLine = this.#currentMatchIdx >= 0 ? this.#matchLines[this.#currentMatchIdx] : -1;
			const slice = this.#cachedLines.slice(this.#scrollOffset, this.#scrollOffset + bodyHeight);
			for (let idx = 0; idx < slice.length; idx++) {
				const absIdx = this.#scrollOffset + idx;
				const entry = slice[idx];
				let rendered = truncateToWidth(entry.styled, innerWidth);
				if (absIdx === activeMatchLine) {
					rendered = theme.inverse(truncateToWidth(entry.text, innerWidth));
				} else if (matchSet.has(absIdx)) {
					rendered = theme.fg("warning", truncateToWidth(entry.text, innerWidth));
				}
				out.push(row(rendered, boxWidth));
			}
			for (let pad = slice.length; pad < bodyHeight; pad++) {
				out.push(row("", boxWidth));
			}
		}

		out.push(divider(boxWidth));
		const scrollPct =
			this.#cachedLines.length <= bodyHeight
				? "100%"
				: `${Math.min(100, Math.round(((this.#scrollOffset + bodyHeight) / this.#cachedLines.length) * 100))}%`;
		const footer = this.#editingSearch
			? theme.fg("dim", "Type search query · Ctrl+U clear · Enter/Esc done")
			: theme.fg("dim", `↑/↓ scroll (${scrollPct}) · g/G top/end · / search · n/N match · t tools · y/Y copy · Esc/q close`);
		out.push(row(footer, boxWidth));
		out.push(bottomBorder(boxWidth));
		return out;
	}
}
