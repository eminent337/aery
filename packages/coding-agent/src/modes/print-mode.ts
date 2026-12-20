/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `aery -p "prompt"` - text output
 * - `aery --mode json "prompt"` - JSON event stream
 */
import type { AssistantMessage, ImageContent } from "@aryee337/aery-ai";
import { logger, sanitizeText } from "@aryee337/aery-utils";
import type { AgentSession } from "../session/agent-session";
import { isSilentAbort } from "../session/messages";
import { initializeExtensions } from "./runtime-init";

async function resolvePrintModeMessage(
	raw: string,
): Promise<{ directOutput?: string; prompt?: string }> {
	const trimmed = raw.trim();
	if (trimmed === "/bot" || trimmed.startsWith("/bot ")) {
		const { executeBotCliCommand } = await import("../slash-commands/bot-command");
		const res = await executeBotCliCommand(trimmed.slice(4).trim(), { channel: "tui" });
		return res.followUpPrompt
			? { directOutput: res.text, prompt: res.followUpPrompt }
			: { directOutput: res.text };
	}
	if (trimmed.startsWith("@")) {
		const { routeBotMessage } = await import("../bots");
		const dispatched = await routeBotMessage(trimmed, { channel: "tui" });
		if (dispatched.matched) {
			return dispatched.handledDirectly
				? { directOutput: dispatched.response }
				: { prompt: dispatched.prompt };
		}
	}
	return { prompt: raw };
}

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<void> {
	const { mode, messages = [], initialMessage, initialImages } = options;

	// Emit session header for JSON mode
	if (mode === "json") {
		const header = session.sessionManager.getHeader();
		if (header) {
			process.stdout.write(`${JSON.stringify(header)}\n`);
		}
	}
	// Set up extensions for print mode (no UI, no command context)
	await initializeExtensions(session, {
		reportSendError: (action, err) => {
			process.stderr.write(
				`Extension ${action === "extension_send" ? "sendMessage" : "sendUserMessage"} failed: ${err.message}\n`,
			);
		},
		reportRuntimeError: err => {
			process.stderr.write(`Extension error (${err.extensionPath}): ${err.error}\n`);
		},
	});

	// Always subscribe to enable session persistence via _handleAgentEvent
	session.subscribe(event => {
		// In JSON mode, output all events
		if (mode === "json") {
			process.stdout.write(`${JSON.stringify(event)}\n`);
		}
	});

	// Send initial message with attachments (routing /bot and @bot handles first)
	let ranAnyPrompt = false;
	if (initialMessage !== undefined) {
		const resolved = await resolvePrintModeMessage(initialMessage);
		if (resolved.directOutput !== undefined) {
			if (mode === "json") {
				process.stdout.write(`${JSON.stringify({ type: "bot_direct_response", text: resolved.directOutput })}\n`);
			} else {
				process.stdout.write(`${resolved.directOutput}\n`);
			}
		}
		if (resolved.prompt !== undefined) {
			ranAnyPrompt = true;
			await logger.time("print:prompt:initial", () =>
				session.prompt(resolved.prompt!, { images: initialImages }),
			);
		}
	}

	// Send remaining messages
	for (const message of messages) {
		const resolved = await resolvePrintModeMessage(message);
		if (resolved.directOutput !== undefined) {
			if (mode === "json") {
				process.stdout.write(`${JSON.stringify({ type: "bot_direct_response", text: resolved.directOutput })}\n`);
			} else {
				process.stdout.write(`${resolved.directOutput}\n`);
			}
		}
		if (resolved.prompt !== undefined) {
			ranAnyPrompt = true;
			await logger.time("print:prompt:next", () => session.prompt(resolved.prompt!));
		}
	}

	// In text mode, output final response
	if (mode === "text" && ranAnyPrompt) {
		const state = session.state;
		const lastMessage = state.messages[state.messages.length - 1];

		if (lastMessage?.role === "assistant") {
			const assistantMsg = lastMessage as AssistantMessage;

			// Check for error/aborted — skip silent-abort (plan-mode compaction transition)
			if (
				(assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") &&
				!isSilentAbort(assistantMsg.errorMessage)
			) {
				const errorLine = sanitizeText(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
				const flushed = process.stderr.write(`${errorLine}\n`);
				if (flushed) {
					process.exit(1);
				} else {
					process.stderr.once("drain", () => process.exit(1));
				}
			}

			if (
				assistantMsg.errorMessage &&
				assistantMsg.stopReason !== "error" &&
				assistantMsg.stopReason !== "aborted"
			) {
				process.stderr.write(`${sanitizeText(assistantMsg.errorMessage)}\n`);
			}

			// Output text content
			for (const content of assistantMsg.content) {
				if (content.type === "text") {
					process.stdout.write(`${sanitizeText(content.text)}\n`);
				}
			}
		}
	}

	// Ensure stdout is fully flushed before returning
	// This prevents race conditions where the process exits before all output is written
	await new Promise<void>((resolve, reject) => {
		process.stdout.write("", err => {
			if (err) reject(err);
			else resolve();
		});
	});

	await session.dispose();
}
