/**
 * Live Voice Call Context Carryover.
 *
 * Inspired by Antigravity App v2.36.0:
 * - Captures spoken user and assistant turns during a live voice call.
 * - When a voice call ends before an explicit handoff, renders a concise
 *   `<voice_call_context>` summary block so the local text conversation
 *   remembers what was discussed.
 */

export interface VoiceTranscriptTurn {
	speaker: "user" | "assistant";
	text: string;
	timestamp: number;
}

export class VoiceContextCarryoverBuffer {
	readonly #turns: VoiceTranscriptTurn[] = [];
	readonly #maxTurns: number;
	readonly #maxChars: number;

	constructor(options?: { maxTurns?: number; maxChars?: number }) {
		this.#maxTurns = options?.maxTurns ?? 40;
		this.#maxChars = options?.maxChars ?? 6_000;
	}

	record(speaker: "user" | "assistant", text: string, timestamp = Date.now()): void {
		const cleaned = text.trim();
		if (!cleaned) return;
		this.#turns.push({ speaker, text: cleaned, timestamp });
		if (this.#turns.length > this.#maxTurns) {
			this.#turns.splice(0, this.#turns.length - this.#maxTurns);
		}
	}

	get count(): number {
		return this.#turns.length;
	}

	/**
	 * Build the handoff context block for injection into the text conversation
	 * and clear the buffer so it is carried over exactly once.
	 */
	flushCarryoverMessage(): string | null {
		if (this.#turns.length === 0) return null;
		const lines = this.#turns.map(t => `${t.speaker === "user" ? "User" : "Assistant"}: ${t.text}`);
		this.#turns.length = 0;

		let body = lines.join("\n");
		if (body.length > this.#maxChars) {
			body = `...[earlier voice turns truncated]\n${body.slice(-this.#maxChars)}`;
		}
		return [
			"<voice_call_context>",
			"The user just ended a live voice call. Carry forward this spoken context seamlessly:",
			body,
			"</voice_call_context>",
		].join("\n");
	}
}
