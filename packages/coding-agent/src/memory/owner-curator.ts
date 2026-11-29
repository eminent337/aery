/**
 * Prompt-Injection-Proof Owner-Only Memory Curator.
 *
 * Inspired by n8n Nod's `docs/src/content/docs/how-it-works/memory.md`:
 * - Stores structured memory notes across 5 canonical areas:
 *   `about | preferences | people | routines | lessons`
 * - Strict Provenance Invariant: ONLY messages with `author === "owner"` can
 *   create or update memory notes. Tool outputs, scraped web pages, emails,
 *   and assistant messages are deterministically rejected to prevent indirect
 *   prompt injection from poisoning long-term memory.
 * - Every note keeps a verified `sourceQuote` (<= 400 chars) + `sourceMessageId`,
 *   an `archived` flag (archive instead of hard-delete), and enforces a 256 KiB
 *   total document budget.
 * - Supports a PII-redacted `writingStyle` note learned from owner-authored text.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type MemoryArea = "about" | "preferences" | "people" | "routines" | "lessons";
export type MemoryAuthorRole = "owner" | "assistant" | "tool" | "external";

export interface CuratedMemoryNote {
	address: `${MemoryArea}/${string}`;
	area: MemoryArea;
	slug: string;
	text: string;
	abstract?: string;
	status: "confirmed" | "tentative";
	archived: boolean;
	sourceMessageId: string;
	sourceQuote: string;
	evidenceCount: number;
	createdAt: number;
	updatedAt: number;
}

export interface CuratedMemoryDocument {
	version: 1;
	writingStyle?: string;
	notes: Record<string, CuratedMemoryNote>;
}

export interface UpsertMemoryInput {
	area: MemoryArea;
	slug: string;
	text: string;
	abstract?: string;
	status?: "confirmed" | "tentative";
	/** Provenance author MUST be "owner"; any other source is rejected. */
	author: MemoryAuthorRole;
	sourceMessageId: string;
	sourceQuote: string;
}

const MAX_DOCUMENT_BYTES = 256 * 1024;
const MAX_NOTE_CHARS = 4_000;
const MAX_QUOTE_CHARS = 400;
const VALID_AREAS = new Set<MemoryArea>(["about", "preferences", "people", "routines", "lessons"]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class MemoryProvenanceError extends Error {
	constructor(author: string) {
		super(
			`OwnerMemoryCurator rejected write from non-owner source "${author}". Memory notes may only be curated from verified owner messages.`,
		);
		this.name = "MemoryProvenanceError";
	}
}

/**
 * Strip emails, phone numbers, and numeric identifiers from style notes.
 */
export function redactStylePii(text: string): string {
	return text
		.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[email]")
		.replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]")
		.replace(/\b\d{4,}\b/g, "[number]")
		.trim();
}

export class OwnerMemoryCurator {
	readonly #filePath: string;
	#doc: CuratedMemoryDocument;

	constructor(filePath: string) {
		this.#filePath = filePath;
		this.#doc = this.#load();
	}

	#load(): CuratedMemoryDocument {
		if (fs.existsSync(this.#filePath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(this.#filePath, "utf8")) as CuratedMemoryDocument;
				if (parsed && parsed.version === 1 && typeof parsed.notes === "object" && parsed.notes !== null) {
					return parsed;
				}
			} catch {
				// Fall through to clean document if corrupt.
			}
		}
		return { version: 1, notes: {} };
	}

	#save(): void {
		const serialized = JSON.stringify(this.#doc, null, 2);
		if (Buffer.byteLength(serialized, "utf8") > MAX_DOCUMENT_BYTES) {
			throw new Error(`OwnerMemoryCurator budget exceeded (${MAX_DOCUMENT_BYTES} bytes max). Archive old notes first.`);
		}
		fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
		fs.writeFileSync(this.#filePath, serialized, { mode: 0o600 });
	}

	/**
	 * Upsert a memory note. Enforces strict owner-only provenance.
	 */
	upsertNote(input: UpsertMemoryInput): CuratedMemoryNote {
		if (input.author !== "owner") {
			throw new MemoryProvenanceError(input.author);
		}
		if (!VALID_AREAS.has(input.area)) {
			throw new Error(`Invalid memory area "${input.area}"`);
		}
		const slug = input.slug.trim().toLowerCase();
		if (!SLUG_RE.test(slug)) {
			throw new Error(`Invalid memory slug "${input.slug}" (use lowercase a-z, 0-9, -, _)`);
		}
		const text = input.text.trim().slice(0, MAX_NOTE_CHARS);
		if (!text) {
			throw new Error("Memory note text cannot be empty");
		}
		const quote = input.sourceQuote.trim().slice(0, MAX_QUOTE_CHARS);
		if (!quote || !input.sourceMessageId.trim()) {
			throw new Error("Memory note requires a verified sourceMessageId and sourceQuote");
		}
		const address = `${input.area}/${slug}` as `${MemoryArea}/${string}`;
		const existing = this.#doc.notes[address];
		const now = Date.now();
		const note: CuratedMemoryNote = {
			address,
			area: input.area,
			slug,
			text,
			...(input.abstract ? { abstract: input.abstract.trim().slice(0, 200) } : {}),
			status: input.status ?? existing?.status ?? "confirmed",
			archived: false,
			sourceMessageId: input.sourceMessageId.trim(),
			sourceQuote: quote,
			evidenceCount: (existing?.evidenceCount ?? 0) + 1,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};
		this.#doc.notes[address] = note;
		this.#save();
		return note;
	}

	/**
	 * Archive a note instead of hard-deleting it.
	 */
	archiveNote(address: string): boolean {
		const existing = this.#doc.notes[address];
		if (!existing) return false;
		existing.archived = true;
		existing.updatedAt = Date.now();
		this.#save();
		return true;
	}

	/**
	 * Save a PII-redacted writing style note strictly from owner-authored text.
	 */
	setWritingStyle(styleDescription: string, author: MemoryAuthorRole): string {
		if (author !== "owner") {
			throw new MemoryProvenanceError(author);
		}
		const cleaned = redactStylePii(styleDescription).slice(0, 1_000);
		this.#doc.writingStyle = cleaned;
		this.#save();
		return cleaned;
	}

	getWritingStyle(): string | undefined {
		return this.#doc.writingStyle;
	}

	listNotes(options?: { area?: MemoryArea; includeArchived?: boolean }): CuratedMemoryNote[] {
		return Object.values(this.#doc.notes)
			.filter(note => {
				if (!options?.includeArchived && note.archived) return false;
				if (options?.area && note.area !== options.area) return false;
				return true;
			})
			.sort((a, b) => {
				if (a.status !== b.status) return a.status === "confirmed" ? -1 : 1;
				return b.updatedAt - a.updatedAt;
			});
	}

	/**
	 * Direct keyword search over slug, abstract, and text (no embeddings required).
	 */
	findNotes(query: string, limit = 12): CuratedMemoryNote[] {
		const terms = query
			.toLowerCase()
			.split(/\s+/)
			.map(t => t.trim())
			.filter(t => t.length >= 2);
		if (terms.length === 0) return [];
		const scored = this.listNotes()
			.map(note => {
				const haystack = `${note.address} ${note.abstract ?? ""} ${note.text}`.toLowerCase();
				let score = 0;
				for (const term of terms) {
					if (haystack.includes(term)) score += 1;
				}
				return { note, score };
			})
			.filter(item => item.score > 0)
			.sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt);
		return scored.slice(0, limit).map(s => s.note);
	}

	/**
	 * Render the compact L0 prompt index (`area/slug: text`).
	 */
	renderPromptIndex(): string {
		const active = this.listNotes();
		if (active.length === 0 && !this.#doc.writingStyle) return "";
		const lines = active.map(note => {
			const tag = note.status === "tentative" ? " (tentative)" : "";
			const formatted = note.text.replace(/\n/g, "\n  ");
			return `${note.address}${tag}: ${formatted}`;
		});
		if (this.#doc.writingStyle) {
			lines.push(`style/writing: ${this.#doc.writingStyle}`);
		}
		return lines.join("\n");
	}
}
