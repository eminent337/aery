import { describe, expect, it } from "bun:test";
import { convertToLlm } from "@aryee337/aery/session/messages";
import { isValidImageData } from "@aryee337/aery/utils/image-loading";
import type { Message } from "@aryee337/aery-ai";
import { inferCopilotInitiator } from "@aryee337/aery-ai/providers/github-copilot-headers";
import type { AgentMessage } from "@aryee337/aery-core";

function expectAttribution(message: Message | undefined, expected: "user" | "agent" | undefined): void {
	expect(message).toBeDefined();
	if (!message) return;
	if (message.role === "assistant") {
		throw new Error("Assistant messages do not expose attribution");
	}
	expect(message.attribution).toBe(expected);
}

describe("convertToLlm custom message mapping", () => {
	it("uses async-result attribution without special role mapping", () => {
		const messages: AgentMessage[] = [
			{
				role: "custom",
				customType: "async-result",
				content: "Background task completed",
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			},
		];

		const converted = convertToLlm(messages);

		expect(converted).toHaveLength(1);
		expect(converted[0]?.role).toBe("user");
		expectAttribution(converted[0], "agent");
		expect(inferCopilotInitiator(converted)).toBe("agent");
	});

	it("preserves missing attribution for legacy custom messages", () => {
		const messages: AgentMessage[] = [
			{
				role: "custom",
				customType: "skill-prompt",
				content: "Run this skill with my arguments",
				display: true,
				timestamp: Date.now(),
			},
		];

		const converted = convertToLlm(messages);

		expect(converted).toHaveLength(1);
		expect(converted[0]?.role).toBe("user");
		expectAttribution(converted[0], undefined);
		expect(inferCopilotInitiator(converted)).toBe("user");
	});

	it("uses explicit agent attribution for custom messages", () => {
		const messages: AgentMessage[] = [
			{
				role: "custom",
				customType: "ttsr-injection",
				content: "<system-reminder>Read file</system-reminder>",
				display: false,
				attribution: "agent",
				timestamp: Date.now(),
			},
		];

		const converted = convertToLlm(messages);

		expect(converted).toHaveLength(1);
		expect(converted[0]?.role).toBe("user");
		expectAttribution(converted[0], "agent");
		expect(inferCopilotInitiator(converted)).toBe("agent");
	});

	it("allows custom messages to opt into user attribution", () => {
		const messages: AgentMessage[] = [
			{
				role: "custom",
				customType: "skill-prompt",
				content: "Run this skill with my arguments",
				display: true,
				attribution: "user",
				timestamp: Date.now(),
			},
		];

		const converted = convertToLlm(messages);

		expect(converted).toHaveLength(1);
		expect(converted[0]?.role).toBe("user");
		expectAttribution(converted[0], "user");
		expect(inferCopilotInitiator(converted)).toBe("user");
	});
});

describe("corrupted image validation and sanitization", () => {
	// Minimal valid 1x1 transparent PNG
	const VALID_PNG_B64 =
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
	const TRUNCATED_PNG_B64 = VALID_PNG_B64.slice(0, 64);

	it("validates PNG and JPEG markers and strips truncated images in convertToLlm", () => {
		expect(isValidImageData(VALID_PNG_B64, "image/png")).toBe(true);
		expect(isValidImageData(TRUNCATED_PNG_B64, "image/png")).toBe(false);

		const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString(
			"base64",
		);
		const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString(
			"base64",
		);
		expect(isValidImageData(validJpeg, "image/jpeg")).toBe(true);
		expect(isValidImageData(truncatedJpeg, "image/jpeg")).toBe(false);

		const messages: AgentMessage[] = [
			{
				role: "toolResult",
				toolCallId: "tc-valid",
				toolName: "read",
				isError: false,
				timestamp: Date.now(),
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", mimeType: "image/png", data: VALID_PNG_B64 },
				],
			},
			{
				role: "toolResult",
				toolCallId: "tc-broken",
				toolName: "read",
				isError: false,
				timestamp: Date.now(),
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", mimeType: "image/png", data: TRUNCATED_PNG_B64 },
				],
			},
		];

		const converted = convertToLlm(messages);
		expect(converted).toHaveLength(2);
		expect(converted[0]?.content).toEqual([
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", mimeType: "image/png", data: VALID_PNG_B64 },
		]);
		expect(converted[1]?.content).toEqual([
			{ type: "text", text: "Read image file [image/png]" },
			{
				type: "text",
				text: "[Omitted corrupted or truncated image (image/png) from session history]",
			},
		]);
	});
});
