import type { TextContent, ToolResultMessage } from "@aryee337/aery-ai";
import type { AgentMessage } from "../types";
import type { SessionEntry, SessionMessageEntry } from "./entries";
import { collectToolCallsById } from "./tool-protection";

export interface SupersededReadPruneResult {
	prunedCount: number;
	estimatedTokensSaved: number;
}

export interface SupersededReadOptions {
	/** Minimum content length in characters for a read result to be pruned. Default: 120. */
	minContentChars?: number;
}

/**
 * Normalizes a file path for comparison (strips leading ./ and trailing slashes).
 */
function normalizePathForComparison(p: string): string {
	let normalized = p.trim().replace(/\\/g, "/");
	if (normalized.startsWith("./")) {
		normalized = normalized.slice(2);
	}
	while (normalized.endsWith("/") && normalized.length > 1) {
		normalized = normalized.slice(0, -1);
	}
	return normalized;
}

/**
 * Retroactively prunes earlier `read` tool results in the session history
 * when a file has been modified by `write` or `edit`.
 *
 * This eliminates obsolete "dead state" copies of files that have since been
 * changed, saving tokens and preventing the model from attending to stale code.
 */
export function pruneSupersededReads(
	entries: SessionEntry[],
	modifiedPath: string,
	options: SupersededReadOptions = {},
): SupersededReadPruneResult {
	if (!modifiedPath || entries.length === 0) {
		return { prunedCount: 0, estimatedTokensSaved: 0 };
	}

	const targetPath = normalizePathForComparison(modifiedPath);
	const minChars = options.minContentChars ?? 120;
	const toolCalls = collectToolCallsById(entries);

	let prunedCount = 0;
	let totalCharsSaved = 0;

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const messageEntry = entry as SessionMessageEntry;
		const message = messageEntry.message as AgentMessage;
		if (message.role !== "toolResult") continue;

		const toolResult = message as ToolResultMessage;
		if (toolResult.toolName !== "read") continue;

		const call = toolCalls.get(toolResult.toolCallId);
		if (!call) continue;

		const callArgs = call.arguments as Record<string, unknown> | undefined;
		const readPath = typeof callArgs?.path === "string" ? callArgs.path : undefined;
		if (!readPath) continue;

		// Strip selectors like :50-100 or :raw for matching
		const bareReadPath = readPath.split(":")[0] ?? readPath;
		if (normalizePathForComparison(bareReadPath) !== targetPath) continue;

		// Check if content is substantial enough to prune
		const textBlocks = toolResult.content.filter((c): c is TextContent => c.type === "text");
		const currentText = textBlocks.map(c => c.text).join("\n");

		if (currentText.length < minChars || currentText.startsWith("[read superseded")) {
			continue;
		}

		const replacementText = `[read of ${bareReadPath} superseded by subsequent modification]`;
		const saved = Math.max(0, currentText.length - replacementText.length);
		totalCharsSaved += saved;
		prunedCount++;

		// Mutate tool result content to the compact replacement
		toolResult.content = [{ type: "text", text: replacementText }];
	}

	return {
		prunedCount,
		estimatedTokensSaved: Math.ceil(totalCharsSaved / 4),
	};
}
