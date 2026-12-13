/**
 * Owner-Only Curated Memory Tool (`owner_memory`).
 *
 * Exposes read/search/index/archive operations over `~/.aery/agent/owner-memory.json`.
 * Consistent with Nod's prompt-injection-proof memory invariant, the agent can
 * read and search curated owner notes, while writes remain strictly gated to
 * verified owner-authored messages via `OwnerMemoryCurator`.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils/dirs";
import * as z from "zod/v4";
import { type MemoryArea, OwnerMemoryCurator } from "../memory/owner-curator";

const OwnerMemoryParamsSchema = z.object({
	action: z.enum(["index", "list", "find", "archive"]).describe("Action: index, list, find, or archive"),
	area: z.enum(["about", "preferences", "people", "routines", "lessons"]).optional().describe("Optional memory area filter"),
	query: z.string().optional().describe("Keyword query for find"),
	address: z.string().optional().describe("Note address (area/slug) for archive"),
});

export class OwnerMemoryTool implements AgentTool<typeof OwnerMemoryParamsSchema> {
	readonly name = "owner_memory";
	readonly label = "Owner Memory";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Query and manage owner profile facts, preferences, and persistent personal memory";
	readonly description =
		"Read, search, or archive verified owner-curated memory notes (about, preferences, people, routines, lessons). External tool output can never write to owner memory.";
	readonly parameters = OwnerMemoryParamsSchema;

	readonly #filePath: string;

	constructor(filePath?: string) {
		this.#filePath = filePath ?? path.join(getAgentDir(), "owner-memory.json");
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof OwnerMemoryParamsSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const curator = new OwnerMemoryCurator(this.#filePath);

		if (params.action === "index") {
			const rendered = curator.renderPromptIndex();
			return {
				content: [{ type: "text", text: rendered || "No curated owner memory notes yet." }],
				details: { count: curator.listNotes().length },
			};
		}

		if (params.action === "list") {
			const notes = curator.listNotes({ area: params.area as MemoryArea | undefined });
			if (notes.length === 0) {
				return {
					content: [{ type: "text", text: "No matching curated owner memory notes." }],
					details: { count: 0 },
				};
			}
			const lines = notes.map(
				n => `- ${n.address} [${n.status}, evidence=${n.evidenceCount}]: ${n.text}`,
			);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: notes.length },
			};
		}

		if (params.action === "find") {
			const query = params.query?.trim() ?? "";
			const matches = curator.findNotes(query);
			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: `No curated owner memory notes matched "${query}".` }],
					details: { count: 0 },
				};
			}
			const lines = matches.map(n => `- ${n.address}: ${n.text} (source quote: "${n.sourceQuote}")`);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { count: matches.length },
			};
		}

		if (!params.address) {
			return {
				content: [{ type: "text", text: "Error: 'address' (area/slug) is required for archive." }],
				details: { error: "missing_address" },
			};
		}
		const archived = curator.archiveNote(params.address);
		return {
			content: [
				{
					type: "text",
					text: archived
						? `Archived owner memory note "${params.address}".`
						: `Owner memory note "${params.address}" not found.`,
				},
			],
			details: { archived, address: params.address },
		};
	}
}
