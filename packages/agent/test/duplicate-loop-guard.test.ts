import { describe, expect, it } from "bun:test";
import type { Message } from "@aryee337/aery-ai";
import { createMockModel } from "@aryee337/aery-ai/providers/mock";
import { agentLoop } from "@aryee337/aery-core/agent-loop";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool } from "@aryee337/aery-core/types";
import * as z from "zod/v4";
import { createUserMessage } from "./helpers";

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
}

describe("agentLoop duplicateThreshold loop guard", () => {
	it("injects a steering warning on threshold and stops loop if repeated again", async () => {
		let execCount = 0;
		const params = z.object({ cmd: z.string() });
		const echoTool: AgentTool<typeof params> = {
			name: "echo",
			label: "Echo",
			description: "Echo command",
			parameters: params,
			execute: async () => {
				execCount += 1;
				return {
					content: [{ type: "text", text: "same failure output" }],
					details: {},
				};
			},
		};

		const context: AgentContext = {
			systemPrompt: ["Test"],
			messages: [],
			tools: [echoTool],
		};

		// Model emits the exact same tool call 5 times in a row
		const repeatedCall = {
			content: [{ type: "toolCall" as const, id: "tc", name: "echo", arguments: { cmd: "fail" } }],
			stopReason: "toolUse" as const,
		};
		const mock = createMockModel({
			responses: [repeatedCall, repeatedCall, repeatedCall, repeatedCall, repeatedCall],
		});
		const config: AgentLoopConfig = {
			model: mock.model,
			convertToLlm: identityConverter,
			duplicateThreshold: 2,
		};

		const stream = agentLoop([createUserMessage("Run")], context, config, undefined, mock.stream);
		for await (const _event of stream) {
			// drain
		}
		const messages = await stream.result();

		// Turn 1 (count=1), Turn 2 (count=2 -> steering injected), Turn 3 (count=3 -> hard stop)
		expect(execCount).toBe(3);
		const warning = messages.find(
			m =>
				m.role === "user" &&
				Array.isArray(m.content) &&
				m.content.some(b => b.type === "text" && b.text.includes("Duplicate tool-call loop detected")),
		);
		expect(warning).toBeDefined();
	});
});
