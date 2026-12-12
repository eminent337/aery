import { describe, expect, it } from "bun:test";
import { ProcessTerminal, TERMINAL_EXIT_RESET_SEQUENCE } from "../src/terminal";

describe("Terminal exit cleanup", () => {
	it("TERMINAL_EXIT_RESET_SEQUENCE disables mouse tracking, focus reporting, paste, kitty, modifyOtherKeys, and restores cursor", () => {
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1000l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1002l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1003l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1006l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1015l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?1004l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?2004l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?2031l");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[<u");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[>4;0m");
		expect(TERMINAL_EXIT_RESET_SEQUENCE).toContain("\x1b[?25h");
	});

	it("ProcessTerminal.stop() emits mouse tracking, focus reporting, and bracketed paste disable sequences", () => {
		const writes: string[] = [];
		const origWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string | Uint8Array) => {
			writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		}) as typeof process.stdout.write;

		try {
			const term = new ProcessTerminal();
			term.stop();
		} finally {
			process.stdout.write = origWrite;
		}

		const combined = writes.join("");
		expect(combined).toContain("\x1b[?1000l");
		expect(combined).toContain("\x1b[?1006l");
		expect(combined).toContain("\x1b[?1004l");
		expect(combined).toContain("\x1b[?2004l");
		expect(combined).toContain("\x1b[?2031l");
	});
});
