import { describe, expect, it } from "bun:test";
import type { SessionEntry } from "@aryee337/aery-core/compaction/entries";
import {
	MICROCOMPACT_PRUNE_CONFIG,
	pruneOldInlineImages,
	pruneToolOutputs,
} from "@aryee337/aery-core/compaction/pruning";
import { SETTINGS_SCHEMA } from "../src/config/settings-schema";

function makeToolResultEntry(id: string, toolName: string, content: unknown[]): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "toolResult",
			toolCallId: `call_${id}`,
			toolName,
			content,
			isError: false,
			timestamp: Date.now(),
		},
	} as unknown as SessionEntry;
}

describe("Context memory threshold & automatic micro-pruning", () => {
	it("defaults compaction.thresholdPercent to 55", () => {
		expect(SETTINGS_SCHEMA["compaction.thresholdPercent"].default).toBe(55);
	});

	it("pruneOldInlineImages keeps newest 2 inline images and prunes older ones while preserving text", () => {
		const entries: SessionEntry[] = [
			makeToolResultEntry("1", "browser", [
				{ type: "text", text: "Screenshot 1 OCR text" },
				{ type: "image", data: "AAA", mimeType: "image/png" },
			]),
			makeToolResultEntry("2", "browser", [
				{ type: "text", text: "Screenshot 2 OCR text" },
				{ type: "image", data: "BBB", mimeType: "image/png" },
			]),
			makeToolResultEntry("3", "browser", [
				{ type: "text", text: "Screenshot 3 OCR text" },
				{ type: "image", data: "CCC", mimeType: "image/png" },
			]),
			makeToolResultEntry("4", "browser", [
				{ type: "text", text: "Screenshot 4 OCR text" },
				{ type: "image", data: "DDD", mimeType: "image/png" },
			]),
		];

		const res = pruneOldInlineImages(entries, 2);
		expect(res.prunedCount).toBe(2);
		expect(res.tokensSaved).toBeGreaterThanOrEqual(3200);

		// Oldest two images pruned, text preserved
		const msg1 = (entries[0] as any).message;
		const msg2 = (entries[1] as any).message;
		expect(msg1.content[0]).toEqual({ type: "text", text: "Screenshot 1 OCR text" });
		expect(msg1.content[1]).toEqual({ type: "text", text: "[Earlier image pruned to save context]" });
		expect(msg2.content[1]).toEqual({ type: "text", text: "[Earlier image pruned to save context]" });

		// Newest two images kept intact
		const msg3 = (entries[2] as any).message;
		const msg4 = (entries[3] as any).message;
		expect(msg3.content[1].type).toBe("image");
		expect(msg4.content[1].type).toBe("image");
	});

	it("MICROCOMPACT_PRUNE_CONFIG prunes old large tool outputs while protecting recent 12K tokens", () => {
		const chunk = "function processRecord(index: number, value: string): string { return `${index}:${value}`; }\n";
		const bigOld = chunk.repeat(400); // ~36 KB realistic code (~9K tokens)
		const bigRecent = chunk.repeat(650); // ~59 KB realistic code (~14K tokens)
		const entries: SessionEntry[] = [
			makeToolResultEntry("old1", "read", [{ type: "text", text: bigOld }]),
			makeToolResultEntry("recent1", "read", [{ type: "text", text: bigRecent }]),
		];

		const res = pruneToolOutputs(entries, MICROCOMPACT_PRUNE_CONFIG);
		expect(res.prunedCount).toBe(1);
		expect(res.tokensSaved).toBeGreaterThan(4_000);
		expect((entries[0] as any).message.content[0].text).toContain("[Output truncated");
		expect((entries[1] as any).message.content[0].text).toBe(bigRecent);
	});
});
