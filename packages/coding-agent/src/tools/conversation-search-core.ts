export interface SearchResult {
	turn: number;
	role: string;
	score: number;
	snippet: string;
}

export interface ExtractedDoc {
	turn: number;
	role: string;
	text: string;
}

/** Build a term-frequency map from a document. */
export function termFrequency(text: string): Map<string, number> {
	const tf = new Map<string, number>();
	const tokens = text.toLowerCase().match(/[\w]+/g);
	if (!tokens) return tf;
	for (const token of tokens) {
		tf.set(token, (tf.get(token) ?? 0) + 1);
	}
	return tf;
}

/**
 * Standard Okapi BM25 scoring.
 */
export function bm25Score(
	queryTerms: string[],
	docTf: Map<string, number>,
	docLen: number,
	avgdl: number,
	idfCache: Map<string, number>,
	k1 = 1.2,
	b = 0.75,
): number {
	let score = 0;
	for (const term of queryTerms) {
		const f = docTf.get(term) ?? 0;
		if (f === 0) continue;
		const cached = idfCache.get(term);
		if (cached === undefined) continue;
		const numerator = f * (k1 + 1);
		const denominator = f + k1 * (1 - b + b * (docLen / avgdl));
		score += cached * (numerator / denominator);
	}
	return score;
}

function idf(term: string, docTfs: Map<string, number>[], docCount: number): number {
	let docsWithTerm = 0;
	for (const tf of docTfs) {
		if (tf.has(term)) docsWithTerm++;
	}
	return Math.log(1 + (docCount - docsWithTerm + 0.5) / (docsWithTerm + 0.5));
}

/** Extract a snippet around the first occurrence of any query term. */
export function extractSnippet(text: string, queryTerms: string[], radius = 60): string {
	const lower = text.toLowerCase();
	let firstPos = -1;
	for (const term of queryTerms) {
		const pos = lower.indexOf(term);
		if (pos !== -1 && (firstPos === -1 || pos < firstPos)) {
			firstPos = pos;
		}
	}
	if (firstPos === -1) {
		return text.slice(0, radius * 2).trim();
	}
	const start = Math.max(0, firstPos - radius);
	const end = Math.min(text.length, firstPos + radius);
	let snippet = text.slice(start, end).trim();
	if (start > 0) snippet = `...${snippet}`;
	if (end < text.length) snippet = `${snippet}...`;
	return snippet;
}

/** Tokenize a query for BM25 scoring. */
export function tokenize(text: string): string[] {
	return text.toLowerCase().match(/[\w]+/g) ?? [];
}

/** Execute BM25 ranking over already-extracted plain-text documents. */
export function searchExtractedDocs(docs: ExtractedDoc[], query: string, maxResults: number): SearchResult[] {
	const queryTerms = tokenize(query);
	if (queryTerms.length === 0 || docs.length === 0) return [];

	const docTfs: Map<string, number>[] = [];
	let totalLen = 0;

	for (const doc of docs) {
		docTfs.push(termFrequency(doc.text));
		totalLen += doc.text.length;
	}

	const avgdl = totalLen / docs.length || 1;
	const docCount = docs.length;
	const idfCache = new Map<string, number>();
	for (const term of queryTerms) {
		idfCache.set(term, idf(term, docTfs, docCount));
	}

	const results: SearchResult[] = [];
	for (let i = 0; i < docs.length; i++) {
		const score = bm25Score(queryTerms, docTfs[i], docs[i].text.length, avgdl, idfCache);
		if (score > 0) {
			results.push({
				turn: docs[i].turn,
				role: docs[i].role,
				score,
				snippet: extractSnippet(docs[i].text, queryTerms),
			});
		}
	}

	results.sort((a, b) => b.score - a.score);
	return results.slice(0, maxResults);
}
