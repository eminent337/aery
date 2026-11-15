import { describe, expect, it } from "bun:test";
import type { ToolResultMessage } from "@aryee337/aery-ai";
import type { SessionEntry, SessionMessageEntry } from "../src/compaction/entries";
import { pruneSupersededReads } from "../src/compaction/superseded-reads";

describe("pruneSupersededReads", () => {
	it("prunes earlier read tool results for the modified file", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-15T12:00:00Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_read_1",
							name: "read",
							arguments: { path: "src/utils/math.ts" },
						},
					],
				},
			} as SessionMessageEntry,
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-11-15T12:00:01Z",
				message: {
					role: "toolResult",
					toolCallId: "call_read_1",
					toolName: "read",
					content: [
						{
							type: "text",
							text: "export function add(a: number, b: number) {\n  // 200 lines of original code\n  return a + b;\n}\n".repeat(
								10,
							),
						},
					],
				} as ToolResultMessage,
			} as SessionMessageEntry,
		];

		const result = pruneSupersededReads(entries, "src/utils/math.ts");
		expect(result.prunedCount).toBe(1);
		expect(result.estimatedTokensSaved).toBeGreaterThan(50);

		const updatedResult = (entries[1] as SessionMessageEntry).message as ToolResultMessage;
		expect(updatedResult.content[0]?.text).toContain("[read of src/utils/math.ts superseded");
	});

	it("ignores reads of unrelated files", () => {
		const entries: SessionEntry[] = [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-15T12:00:00Z",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "call_read_2",
							name: "read",
							arguments: { path: "src/other.ts" },
						},
					],
				},
			} as SessionMessageEntry,
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-11-15T12:00:01Z",
				message: {
					role: "toolResult",
					toolCallId: "call_read_2",
					toolName: "read",
					content: [{ type: "text", text: "export const other = 1;\n".repeat(20) }],
				} as ToolResultMessage,
			} as SessionMessageEntry,
		];

		const result = pruneSupersededReads(entries, "src/utils/math.ts");
		expect(result.prunedCount).toBe(0);
		expect(result.estimatedTokensSaved).toBe(0);
	});
});
