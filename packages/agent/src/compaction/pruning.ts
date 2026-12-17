/**
 * Tool output pruning utilities for compaction.
 */

import type { ToolResultMessage } from "@aryee337/aery-ai";
import type { AgentMessage } from "../types";
import { estimateTokens } from "./compaction";
import type { SessionEntry, SessionMessageEntry } from "./entries";
import {
	collectToolCallsById,
	isOcrToolResult,
	isProtectedToolResult,
	isSkillReadToolResult,
	OCR_PROTECTED_RECENT_COUNT,
	type ProtectedToolMatcher,
} from "./tool-protection";

export interface PruneConfig {
	/** Keep the most recent tool output tokens intact. */
	protectTokens: number;
	/** Only prune if total savings meets this threshold. */
	minimumSavings: number;
	/** Tool-result protection matchers. String entries protect every result from that tool; predicates may inspect the paired tool call. */
	protectedTools: ProtectedToolMatcher[];
}

export const DEFAULT_PRUNE_CONFIG: PruneConfig = {
	protectTokens: 40_000,
	minimumSavings: 20_000,
	protectedTools: ["skill", isSkillReadToolResult],
};

/**
 * Lighter pruning budget for proactive pre-compaction microCompact (inspired by
 * Claude Code's microcompact and AGY's StepCompactionConfig). Reclaims stale
 * large tool outputs before full compaction is ever needed while keeping the
 * latest ~12K tokens of tool results intact.
 */
export const MICROCOMPACT_PRUNE_CONFIG: PruneConfig = {
	protectTokens: 12_000,
	minimumSavings: 4_000,
	protectedTools: ["skill", isSkillReadToolResult],
};

const ESTIMATED_TOKENS_PER_INLINE_IMAGE = 1_600;

/**
 * Prune older inline `{ type: "image" }` blocks from tool results while keeping
 * the most recent `keepRecentImages` images intact (mirroring AGY's
 * `StepCompactionConfig.maxInlineFrames`). Preserves any text/OCR blocks in the
 * same tool result so context is never lost.
 */
export function pruneOldInlineImages(entries: SessionEntry[], keepRecentImages = 2): PruneResult {
	let imagesKept = 0;
	let prunedCount = 0;
	let tokensSaved = 0;
	const keepLimit = Math.max(0, keepRecentImages);

	for (let i = entries.length - 1; i >= 0; i--) {
		const message = getToolResultMessage(entries[i]);
		if (!message || !Array.isArray(message.content)) continue;

		let modified = false;
		const nextContent: typeof message.content = [];
		// Walk blocks in reverse order inside the message to keep newest first
		const keptFlags = new Array<boolean>(message.content.length).fill(true);
		for (let b = message.content.length - 1; b >= 0; b--) {
			const block = message.content[b];
			if (block && typeof block === "object" && block.type === "image") {
				if (imagesKept < keepLimit) {
					imagesKept++;
				} else {
					keptFlags[b] = false;
					modified = true;
					prunedCount++;
					tokensSaved += ESTIMATED_TOKENS_PER_INLINE_IMAGE;
				}
			}
		}

		if (!modified) continue;
		for (let b = 0; b < message.content.length; b++) {
			if (keptFlags[b]) {
				nextContent.push(message.content[b]);
			} else {
				nextContent.push({ type: "text", text: "[Earlier image pruned to save context]" });
			}
		}
		message.content = nextContent;
	}

	return { prunedCount, tokensSaved };
}

export interface PruneResult {
	prunedCount: number;
	tokensSaved: number;
}

function createPrunedNotice(tokens: number): string {
	return `[Output truncated - ${tokens} tokens]`;
}

function getToolResultMessage(entry: SessionEntry): ToolResultMessage | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message as AgentMessage;
	if (message.role !== "toolResult") return undefined;
	return message as ToolResultMessage;
}

function estimatePrunedSavings(tokens: number): number {
	const noticeTokens = Math.ceil(createPrunedNotice(tokens).length / 4);
	return Math.max(0, tokens - noticeTokens);
}

export interface MessagePruneConfig {
	/** Max tokens for user messages (backward walk). 0 = disabled. */
	userBudget: number;
	/** Max tokens for assistant messages (backward walk). 0 = disabled. */
	assistantBudget: number;
	/** Chars per token estimate. Default: 4. */
	charsPerToken: number;
}

/**
 * Prune old user/assistant messages when separate budgets are exceeded.
 * Walks backward from newest, keeping most recent messages within budget.
 * Tool results and other message types are not affected.
 *
 * Ported from Freebuff's context-pruner backward-walk algorithm.
 */
export function pruneMessages(entries: SessionEntry[], config: MessagePruneConfig): PruneResult {
	if (config.userBudget <= 0 && config.assistantBudget <= 0) {
		return { prunedCount: 0, tokensSaved: 0 };
	}

	const cpt = config.charsPerToken || 4;
	let userTokens = 0;
	let assistantTokens = 0;
	let prunedCount = 0;
	let tokensSaved = 0;
	let cutoffIndex = 0;

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const msg = entry.message as any;
		if (!msg.content) continue;
		const text =
			typeof msg.content === "string"
				? msg.content
				: Array.isArray(msg.content)
					? msg.content
							.filter((p: any) => p.type === "text")
							.map((p: any) => p.text ?? "")
							.join("")
					: "";
		const tokens = Math.ceil(text.length / cpt);

		if (msg.role === "user") {
			if (config.userBudget > 0 && userTokens + tokens > config.userBudget) {
				cutoffIndex = i + 1;
				break;
			}
			userTokens += tokens;
		} else if (msg.role === "assistant") {
			if (config.assistantBudget > 0 && assistantTokens + tokens > config.assistantBudget) {
				cutoffIndex = i + 1;
				break;
			}
			assistantTokens += tokens;
		}
	}

	for (let i = cutoffIndex - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const msg = entry.message as any;
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		if (!msg.content) continue;
		const text =
			typeof msg.content === "string"
				? msg.content
				: Array.isArray(msg.content)
					? msg.content
							.filter((p: any) => p.type === "text")
							.map((p: any) => p.text ?? "")
							.join("")
					: "";
		const tokens = Math.ceil(text.length / cpt);
		if (tokens <= 0) continue;

		msg.content = `[Pruned — ~${tokens} tokens]`;
		tokensSaved += tokens;
		prunedCount++;
	}

	return { prunedCount, tokensSaved };
}

export function pruneToolOutputs(entries: SessionEntry[], config: PruneConfig = DEFAULT_PRUNE_CONFIG): PruneResult {
	let accumulatedTokens = 0;
	let tokensSaved = 0;
	let prunedCount = 0;

	const candidates: Array<{ entry: SessionMessageEntry; tokens: number }> = [];
	const toolCallsById = collectToolCallsById(entries);
	let ocrProtectedSeen = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const message = getToolResultMessage(entry);
		if (!message) continue;

		const tokens = estimateTokens(message as AgentMessage);
		const toolCall = toolCallsById.get(message.toolCallId);
		let isProtected = isProtectedToolResult(message, toolCall, config.protectedTools);
		// Newest-N OCR protection: the most recent eye/screenshot/verify text
		// layers survive pruning even past the token budget, because the temp
		// image file is already deleted — the text is the only copy. Older OCR
		// results still prune normally; the watch transcript is the archive.
		if (!isProtected && ocrProtectedSeen < OCR_PROTECTED_RECENT_COUNT) {
			if (isOcrToolResult({ toolResult: message, toolCall })) {
				isProtected = true;
				ocrProtectedSeen++;
			}
		}

		if (message.prunedAt !== undefined) {
			accumulatedTokens += tokens;
			continue;
		}

		if (accumulatedTokens < config.protectTokens || isProtected) {
			accumulatedTokens += tokens;
			continue;
		}

		candidates.push({ entry: entry as SessionMessageEntry, tokens });
		accumulatedTokens += tokens;
	}

	for (const candidate of candidates) {
		tokensSaved += estimatePrunedSavings(candidate.tokens);
	}

	if (tokensSaved < config.minimumSavings || candidates.length === 0) {
		return { prunedCount: 0, tokensSaved: 0 };
	}

	const prunedAt = Date.now();
	for (const candidate of candidates) {
		const message = candidate.entry.message as ToolResultMessage;
		message.content = [{ type: "text", text: createPrunedNotice(candidate.tokens) }];
		message.prunedAt = prunedAt;
		prunedCount++;
	}

	return { prunedCount, tokensSaved };
}
