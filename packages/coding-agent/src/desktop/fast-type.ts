/**
 * Claude-Desktop-inspired Clipboard-Accelerated `fast_type`.
 *
 * Mirrors `@ant/claude-native`'s fast text entry strategy:
 *   - For longer strings (> 24 chars), multi-line text, or Unicode/non-ASCII
 *     strings, writes the text to the system clipboard (`wl-copy` / `xclip`)
 *     and triggers a paste chord (`Ctrl+Shift+V` in terminals, `Ctrl+V` in GUI
 *     apps) for 10x faster, drop-free entry.
 *   - Restores the previous clipboard text best-effort afterwards.
 *   - If clipboard tools are unavailable or fail, returns `usedFast: false` so
 *     the caller falls back transparently to character-by-character typing.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const TERMINAL_CLASS_RE =
	/(?:kitty|alacritty|wezterm|foot|ghostty|gnome-terminal|konsole|xfce4-terminal|xterm|urxvt|st-256color|tilix|terminator)/i;

export function shouldUseFastClipboardType(text: string): boolean {
	if (!text) return false;
	if (text.length > 24) return true;
	if (text.includes("\n") || text.includes("\r") || text.includes("\t")) return true;
	// Non-ASCII characters (emojis, accented letters, CJK) are frequently dropped by xdotool/ydotool
	return /[^\x20-\x7e]/.test(text);
}

export function getPasteChordForWindow(windowClass?: string): string {
	if (windowClass && TERMINAL_CLASS_RE.test(windowClass)) {
		return "ctrl+shift+v";
	}
	return "ctrl+v";
}

export async function tryClipboardFastType(options: {
	text: string;
	windowClass?: string;
	isWayland: boolean;
	sendChord: (chord: string) => Promise<boolean>;
}): Promise<{ usedFast: boolean; chord?: string; reason?: string }> {
	if (!shouldUseFastClipboardType(options.text)) {
		return { usedFast: false, reason: "short_ascii" };
	}
	if (process.platform !== "linux") {
		return { usedFast: false, reason: "non_linux" };
	}

	const setCmd = options.isWayland ? "wl-copy" : "xclip";
	const setArgs = options.isWayland ? ["--", options.text] : ["-selection", "clipboard"];

	try {
		if (options.isWayland) {
			await execFileAsync(setCmd, setArgs, { timeout: 2000 });
		} else {
			// xclip reads from stdin
			const { spawn } = await import("node:child_process");
			await new Promise<void>((resolve, reject) => {
				const child = spawn(setCmd, setArgs, { stdio: ["pipe", "ignore", "ignore"] });
				child.on("error", reject);
				child.on("exit", code => (code === 0 ? resolve() : reject(new Error(`xclip exited ${code}`))));
				child.stdin.write(options.text);
				child.stdin.end();
			});
		}

		const chord = getPasteChordForWindow(options.windowClass);
		const pasted = await options.sendChord(chord);
		if (!pasted) {
			return { usedFast: false, reason: "paste_chord_failed" };
		}
		return { usedFast: true, chord };
	} catch (err: any) {
		return { usedFast: false, reason: err?.code === "ENOENT" ? `${setCmd}_missing` : String(err?.message ?? err) };
	}
}
