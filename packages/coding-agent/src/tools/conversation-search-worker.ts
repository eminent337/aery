import { type ExtractedDoc, type SearchResult, searchExtractedDocs } from "./conversation-search-core";

export interface ConversationSearchWorkerRequest {
	id: number;
	docs: ExtractedDoc[];
	query: string;
	maxResults: number;
}

export type ConversationSearchWorkerResponse =
	| { id: number; ok: true; results: SearchResult[] }
	| { id: number; ok: false; error: string };

declare const self: Worker;

self.onmessage = (event: MessageEvent<ConversationSearchWorkerRequest>) => {
	const msg = event.data;
	try {
		const results = searchExtractedDocs(msg.docs, msg.query, msg.maxResults);
		self.postMessage({ id: msg.id, ok: true, results } satisfies ConversationSearchWorkerResponse);
	} catch (err) {
		self.postMessage({
			id: msg.id,
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		} satisfies ConversationSearchWorkerResponse);
	}
};
