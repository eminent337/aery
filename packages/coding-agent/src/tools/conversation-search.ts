/**
 * Conversation search - BM25 search over the active session's transcript.
 *
 * Offloads large-transcript BM25 scoring (messages.length >= 20 or forceWorker)
 * to a dedicated Bun Worker with clean synchronous fallback on worker error.
 */

import type { AgentMessage, AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { untilAborted } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import conversationSearchDescription from "../prompts/tools/conversation-search.md" with { type: "text" };
import { loadSessionMessagesReadOnly } from "../session/session-manager";
import {
	bm25Score,
	type ExtractedDoc,
	extractSnippet,
	type SearchResult,
	searchExtractedDocs,
	tokenize,
} from "./conversation-search-core";
import type { ConversationSearchWorkerResponse } from "./conversation-search-worker";
import type { ToolSession } from "./index";

const WORKER_OFFLOAD_THRESHOLD = 20;

const conversationSearchSchema = z.object({
	query: z.string().describe("Natural language search query"),
	maxResults: z.number().int().min(1).max(50).optional().describe("Max results to return (default 10)"),
	forceWorker: z.boolean().optional().describe("Force off-thread Worker execution even on small transcripts"),
});

export type ConversationSearchParams = z.infer<typeof conversationSearchSchema>;

/** Extract plain text from an AgentMessage for indexing. */
function extractMessageText(msg: AgentMessage): string {
	switch (msg.role) {
		case "bashExecution":
			return `${msg.command}\n${msg.output}`;
		case "pythonExecution":
			return `${msg.code}\n${msg.output}`;
		case "fileMention":
			return msg.files.map(f => `${f.path}\n${f.content}`).join("\n");
		case "branchSummary":
		case "compactionSummary":
			return msg.summary ?? "";
		default: {
			const content = (msg as { content?: unknown }).content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return "";
			const parts: string[] = [];
			for (const block of content) {
				if (block && typeof block === "object" && "type" in block && "text" in block) {
					parts.push((block as { text: string }).text);
				}
			}
			return parts.join("\n");
		}
	}
}

function messagesToExtractedDocs(messages: AgentMessage[]): ExtractedDoc[] {
	return messages.map((msg, i) => ({
		turn: i,
		role: msg.role,
		text: extractMessageText(msg),
	}));
}

function searchMessages(messages: AgentMessage[], query: string, maxResults: number): SearchResult[] {
	return searchExtractedDocs(messagesToExtractedDocs(messages), query, maxResults);
}

async function runWorkerSearch(
	docs: ExtractedDoc[],
	query: string,
	maxResults: number,
	signal?: AbortSignal,
): Promise<SearchResult[]> {
	if (typeof Worker === "undefined") {
		return searchExtractedDocs(docs, query, maxResults);
	}
	if (signal?.aborted) {
		throw new Error("Aborted");
	}
	return new Promise<SearchResult[]>((resolve, reject) => {
		let worker: Worker | null = null;
		let settled = false;
		const cleanup = () => {
			signal?.removeEventListener("abort", onAbort);
			if (worker) {
				try {
					worker.terminate();
				} catch {}
				worker = null;
			}
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error("Aborted"));
		};
		try {
			worker = new Worker(new URL("./conversation-search-worker.ts", import.meta.url).href);
			worker.onmessage = (event: MessageEvent<ConversationSearchWorkerResponse>) => {
				if (settled) return;
				settled = true;
				cleanup();
				const msg = event.data;
				if (msg.ok) resolve(msg.results);
				else reject(new Error(msg.error));
			};
			worker.onerror = err => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err instanceof Error ? err : new Error("Conversation search worker error"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			worker.postMessage({ id: 1, docs, query, maxResults });
		} catch (err) {
			settled = true;
			cleanup();
			reject(err);
		}
	});
}

export class ConversationSearchTool implements AgentTool<typeof conversationSearchSchema> {
	readonly name = "conversation_search";
	readonly approval = "read" as const;
	readonly label = "ConvSearch";
	readonly description = conversationSearchDescription;
	readonly parameters = conversationSearchSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "BM25 search over the active session's conversation transcript";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ConversationSearchTool | null {
		return new ConversationSearchTool(session);
	}

	async execute(_id: string, params: ConversationSearchParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const sessionFile = this.session.getSessionFile();
			if (!sessionFile) {
				return {
					content: [{ type: "text", text: "No session file available for conversation search." }],
					details: { error: "no_session_file" },
				};
			}

			const messages = await loadSessionMessagesReadOnly(sessionFile);
			if (messages.length === 0) {
				return {
					content: [{ type: "text", text: "Conversation is empty — no messages to search." }],
					details: { totalMessages: 0 },
				};
			}

			const maxResults = params.maxResults ?? 10;
			const docs = messagesToExtractedDocs(messages);
			const shouldOffload = Boolean(params.forceWorker) || messages.length >= WORKER_OFFLOAD_THRESHOLD;
			let results: SearchResult[];
			let usedWorker = false;
			if (shouldOffload) {
				try {
					results = await runWorkerSearch(docs, params.query, maxResults, signal);
					usedWorker = true;
				} catch (err) {
					if (signal?.aborted) throw err;
					results = searchExtractedDocs(docs, params.query, maxResults);
				}
			} else {
				results = searchExtractedDocs(docs, params.query, maxResults);
			}

			if (results.length === 0) {
				return {
					content: [
						{ type: "text", text: `No results found for '${params.query}' in ${messages.length} messages.` },
					],
					details: { totalMessages: messages.length, results: 0, usedWorker },
				};
			}

			const lines: string[] = [
				`## Search Results for '${params.query}'\n\nFound ${results.length} match(es) across ${messages.length} messages:\n`,
			];
			for (const result of results) {
				lines.push(`**Message ${result.turn} (${result.role}, score ${result.score.toFixed(2)}):**`);
				lines.push(`${result.snippet}\n`);
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					totalMessages: messages.length,
					results: results.length,
					topScore: results[0]?.score ?? 0,
					usedWorker,
				},
			};
		});
	}
}

export { bm25Score, extractMessageText, extractSnippet, searchExtractedDocs, searchMessages, tokenize };
