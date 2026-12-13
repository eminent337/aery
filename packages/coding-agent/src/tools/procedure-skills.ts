/**
 * Self-Learning Procedure Skills Tool (`procedure_skills`).
 *
 * Allows Aery to save, search, and repair reusable PII-stripped multi-step
 * workflows in `~/.aery/agent/procedures.json`.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils/dirs";
import * as z from "zod/v4";
import { ProcedureCurator } from "../memory/procedure-curator";

const ProcedureSkillsParamsSchema = z.object({
	action: z.enum(["save", "find", "list", "remove"]).describe("Action: save, find, list, or remove"),
	id: z.string().optional().describe("Procedure slug ID (for save/remove)"),
	name: z.string().optional().describe("Procedure name (for save)"),
	domain: z.string().optional().describe("Optional site/app domain"),
	description: z.string().optional().describe("What this procedure accomplishes"),
	query: z.string().optional().describe("Search query (for find)"),
	steps: z
		.array(z.object({ action: z.string(), target: z.string().optional(), notes: z.string().optional() }))
		.optional()
		.describe("Ordered workflow steps (for save)"),
});

export class ProcedureSkillsTool implements AgentTool<typeof ProcedureSkillsParamsSchema> {
	readonly name = "procedure_skills";
	readonly label = "Procedure Skills";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Learn, list, and replay reusable procedural workflows and user routines";
	readonly description =
		"Save, search, and auto-repair reusable multi-step web/app workflows (automatically stripped of personal data).";
	readonly parameters = ProcedureSkillsParamsSchema;

	readonly #filePath: string;

	constructor(filePath?: string) {
		this.#filePath = filePath ?? path.join(getAgentDir(), "procedures.json");
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof ProcedureSkillsParamsSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const curator = new ProcedureCurator(this.#filePath);

		if (params.action === "list") {
			const procs = curator.list(params.domain);
			if (procs.length === 0) {
				return { content: [{ type: "text", text: "No learned procedures saved yet." }], details: { count: 0 } };
			}
			const lines = procs.map(
				p => `- [${p.id}] ${p.name} (v${p.version}, ${p.steps.length} steps${p.domain ? `, ${p.domain}` : ""}): ${p.description}`,
			);
			return { content: [{ type: "text", text: lines.join("\n") }], details: { count: procs.length } };
		}

		if (params.action === "find") {
			const matches = curator.find(params.query ?? "");
			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: `No learned procedures matched "${params.query ?? ""}".` }],
					details: { count: 0 },
				};
			}
			const text = matches
				.map(
					p =>
						`### ${p.name} [${p.id} v${p.version}]\n${p.description}\n${p.steps.map(s => `${s.order}. ${s.action}${s.target ? ` (${s.target})` : ""}`).join("\n")}`,
				)
				.join("\n\n");
			return { content: [{ type: "text", text }], details: { count: matches.length } };
		}

		if (params.action === "remove") {
			if (!params.id) {
				return { content: [{ type: "text", text: "Error: 'id' is required for remove." }], details: { error: "missing_id" } };
			}
			const removed = curator.remove(params.id);
			return {
				content: [{ type: "text", text: removed ? `Removed procedure "${params.id}".` : `Procedure "${params.id}" not found.` }],
				details: { removed },
			};
		}

		if (!params.id || !params.name || !params.steps?.length) {
			return {
				content: [{ type: "text", text: "Error: 'id', 'name', and 'steps' are required for save." }],
				details: { error: "missing_fields" },
			};
		}
		const saved = curator.saveProcedure({
			id: params.id,
			name: params.name,
			domain: params.domain,
			description: params.description ?? params.name,
			steps: params.steps,
		});
		return {
			content: [
				{
					type: "text",
					text: `Saved learned procedure "${saved.id}" v${saved.version} (${saved.steps.length} steps, PII stripped).`,
				},
			],
			details: { procedure: saved },
		};
	}
}
