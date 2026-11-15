import { describe, expect, it } from "bun:test";
import { convertMessages } from "../src/providers/google-shared";
import type { AssistantMessage, Context, Model, UserMessage } from "../src/types";

describe("Google Gemini Thinking Redaction (AGY GetThinkingRedacted Pattern)", () => {
	const model: Model<"google-gemini-cli"> = {
		id: "gemini-3.8-flash-high",
		name: "Gemini 3.8 Flash (High)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};

	it("preserves thinking block on single assistant message (current turn)", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "List files" }],
					timestamp: Date.now(),
				} as UserMessage,
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "I will use bash tool to list files." },
						{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
					],
					api: "google-gemini-cli",
					provider: "google-antigravity",
					model: "gemini-3.8-flash-high",
					usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: Date.now(),
				} as AssistantMessage,
			],
		};

		const contents = convertMessages(model, context);
		expect(contents.length).toBeGreaterThanOrEqual(2);
		expect(contents[1].role).toBe("model");
		// Current assistant message retains thinking
		const thinkingPart = contents[1].parts.find(p => "thought" in p && p.thought === true);
		expect(thinkingPart).toBeDefined();
		expect((thinkingPart as any).text).toBe("I will use bash tool to list files.");
	});

	it("redacts past thinking text from historical turns while preserving tool calls and signatures", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: "First turn" }],
					timestamp: 1000,
				} as UserMessage,
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Turn 1 massive thinking block with thousands of tokens...", thinkingSignature: "c2lnMQ==" },
						{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" }, thoughtSignature: "c2lnMQ==" },
					],
					api: "google-gemini-cli",
					provider: "google-antigravity",
					model: "gemini-3.8-flash-high",
					usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 1001,
				} as AssistantMessage,
				{
					role: "toolResult",
					toolCallId: "call_1",
					toolName: "read",
					content: [{ type: "text", text: "file content" }],
					isError: false,
					timestamp: 1002,
				},
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Turn 2 current thinking block.", thinkingSignature: "c2lnMg==" },
						{ type: "toolCall", id: "call_2", name: "edit", arguments: { path: "a.txt" }, thoughtSignature: "c2lnMg==" },
					],
					api: "google-gemini-cli",
					provider: "google-antigravity",
					model: "gemini-3.8-flash-high",
					usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "toolUse",
					timestamp: 1003,
				} as AssistantMessage,
			],
		};

		const contents = convertMessages(model, context);
		expect(contents.length).toBeGreaterThanOrEqual(4);

		// Turn 1 model message: thinking text MUST be redacted
		const turn1Model = contents[1];
		expect(turn1Model.role).toBe("model");
		const turn1Thinking = turn1Model.parts.find(p => "thought" in p && p.thought === true);
		expect(turn1Thinking).toBeUndefined(); // Redacted!
		// But tool call with signature MUST be preserved
		const turn1Func = turn1Model.parts.find(p => "functionCall" in p);
		expect(turn1Func).toBeDefined();
		expect((turn1Func as any).functionCall.name).toBe("read");
		expect((turn1Func as any).thoughtSignature).toBe("c2lnMQ==");

		// Turn 2 model message (current/latest assistant): thinking is preserved
		const turn2Model = contents[3];
		expect(turn2Model.role).toBe("model");
		const turn2Thinking = turn2Model.parts.find(p => "thought" in p && p.thought === true);
		expect(turn2Thinking).toBeDefined();
		expect((turn2Thinking as any).text).toBe("Turn 2 current thinking block.");
	});
});
