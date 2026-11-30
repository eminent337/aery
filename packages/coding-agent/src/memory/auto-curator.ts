/**
 * Automatic Owner-Only Memory Curation & Prompt Index Builder.
 *
 * Extracts explicit owner directives ("remember that...", "I prefer...",
 * "always use...", "from now on...") strictly from verified owner messages
 * and persists them through `OwnerMemoryCurator`.
 */

import * as crypto from "node:crypto";
import { type CuratedMemoryNote, type MemoryArea, OwnerMemoryCurator } from "./owner-curator";

interface ExtractionRule {
	area: MemoryArea;
	pattern: RegExp;
}

const EXTRACTION_RULES: ExtractionRule[] = [
	{ area: "preferences", pattern: /\b(?:i prefer|my preference is|please always|always use|never use)\s+([^.!?\n]{4,240})/i },
	{ area: "routines", pattern: /\b(?:every (?:morning|day|week|monday|friday)|my routine is|from now on)\s+([^.!?\n]{4,240})/i },
	{ area: "people", pattern: /\bremember that\s+([A-Z][a-z]+[^.!?\n]{4,240})/i },
	{ area: "about", pattern: /\bremember(?:\s+that)?\s+([^.!?\n]{4,240})/i },
];

function slugify(text: string): string {
	const base = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	if (base.length >= 3) return base;
	return `note-${crypto.createHash("sha1").update(text).digest("hex").slice(0, 8)}`;
}

/**
 * Curate explicit owner directives from a verified owner message.
 * Returns any newly saved or updated memory notes.
 */
export function curateOwnerMessage(
	curator: OwnerMemoryCurator,
	ownerMessageText: string,
	messageId: string,
): CuratedMemoryNote[] {
	const trimmed = ownerMessageText.trim();
	if (!trimmed || trimmed.startsWith("/")) return [];

	const saved: CuratedMemoryNote[] = [];
	const seenSlugs = new Set<string>();

	for (const rule of EXTRACTION_RULES) {
		const match = rule.pattern.exec(trimmed);
		if (!match) continue;
		const extracted = match[1]?.trim();
		if (!extracted || extracted.length < 4) continue;
		const slug = slugify(extracted);
		if (seenSlugs.has(slug)) continue;
		seenSlugs.add(slug);
		const note = curator.upsertNote({
			area: rule.area,
			slug,
			text: extracted,
			author: "owner",
			sourceMessageId: messageId,
			sourceQuote: trimmed.slice(0, 400),
		});
		saved.push(note);
		break;
	}

	return saved;
}

/**
 * Build a compact prompt section for curated owner memory, or empty string if none.
 */
export function buildOwnerMemoryPromptSection(filePath: string): string {
	const curator = new OwnerMemoryCurator(filePath);
	const index = curator.renderPromptIndex();
	if (!index) return "";
	return `<owner_memory>\n${index}\n</owner_memory>`;
}
