/**
 * Proactivity Change-Only Watch Tool (`proactivity_watch`).
 *
 * Backed by `ProactivityObserver` (`~/.aery/agent/observer.db`). Allows
 * scheduled/background checks to record snapshots and report ONLY when
 * observed content genuinely changes.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils/dirs";
import * as z from "zod/v4";
import { ProactivityObserver } from "../cron/proactivity-observer";

const ProactivityWatchParamsSchema = z.object({
	action: z.enum(["register", "observe", "list", "remove"]).describe("Action: register, observe, list, or remove"),
	id: z.string().optional().describe("Unique watch source ID (e.g. price-watch)"),
	name: z.string().optional().describe("Human-readable source name (for register)"),
	description: z.string().optional().describe("Optional description (for register)"),
	snapshot: z.string().optional().describe("Observed text snapshot to compare against baseline (for observe)"),
});

export class ProactivityWatchTool implements AgentTool<typeof ProactivityWatchParamsSchema> {
	readonly name = "proactivity_watch";
	readonly label = "Proactivity Watch";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Configure and inspect proactive triggers, recurring watches, and observation rules";
	readonly description =
		"Register and check change-only watched sources. Suppresses noisy alerts when content is unchanged and reports only real changes.";
	readonly parameters = ProactivityWatchParamsSchema;

	readonly #dbPath: string;

	constructor(dbPath?: string) {
		this.#dbPath = dbPath ?? path.join(getAgentDir(), "observer.db");
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof ProactivityWatchParamsSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const observer = new ProactivityObserver(this.#dbPath);
		try {
			if (params.action === "list") {
				const sources = observer.listSources();
				if (sources.length === 0) {
					return {
						content: [{ type: "text", text: "No watched sources registered." }],
						details: { count: 0 },
					};
				}
				const lines = sources.map(
					s => `- [${s.id}] ${s.name}: checks=${s.checkCount}, changes=${s.changeCount}`,
				);
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { count: sources.length, sources },
				};
			}

			if (!params.id) {
				return {
					content: [{ type: "text", text: `Error: 'id' is required for ${params.action}.` }],
					details: { error: "missing_id" },
				};
			}

			if (params.action === "register") {
				const source = observer.registerSource(params.id, params.name ?? params.id, params.description);
				return {
					content: [{ type: "text", text: `Registered watched source "${source.id}" (${source.name}).` }],
					details: { source },
				};
			}

			if (params.action === "remove") {
				const removed = observer.removeSource(params.id);
				return {
					content: [
						{
							type: "text",
							text: removed ? `Removed watched source "${params.id}".` : `Watched source "${params.id}" not found.`,
						},
					],
					details: { removed },
				};
			}

			if (params.snapshot === undefined) {
				return {
					content: [{ type: "text", text: "Error: 'snapshot' is required for observe." }],
					details: { error: "missing_snapshot" },
				};
			}
			const outcome = observer.observe(params.id, params.snapshot);
			const summary = outcome.isInitialBaseline
				? `Baseline recorded for "${outcome.sourceName}" (no alert emitted).`
				: outcome.changed
					? `CHANGE DETECTED for "${outcome.sourceName}":\nPrevious: ${outcome.previousSnapshot}\nCurrent: ${outcome.currentSnapshot}`
					: `No change for "${outcome.sourceName}" (alert suppressed).`;
			return {
				content: [{ type: "text", text: summary }],
				details: { ...outcome },
			};
		} finally {
			observer.close();
		}
	}
}
