import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { logger, untilAborted } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import { getCachedMemoryHealth, searchAllMemoryScopes } from "../memory/memory-health";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";

const memoryRecallSchema = z.object({
	query: z.string().describe("natural language search query"),
});

export type MemoryRecallParams = z.infer<typeof memoryRecallSchema>;

export class MemoryRecallTool implements AgentTool<typeof memoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	readonly description = recallDescription;
	readonly parameters = memoryRecallSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		const backend = session.settings.get("memory.backend");
		if (backend !== "hindsight" && backend !== "mnemopi") return null;
		return new MemoryRecallTool(session);
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const backend = this.session.settings.get("memory.backend");
			const cwd = this.session.cwd ?? process.cwd();
			const [crossScopeHits, healthReport] = await Promise.all([
				searchAllMemoryScopes(params.query, cwd, { limit: 6 }).catch(() => []),
				getCachedMemoryHealth(cwd).catch(() => null),
			]);
			const crossScopeBlock =
				crossScopeHits.length > 0
					? `\n\nCross-scope MEMORY.md matches (${crossScopeHits.length}):\n${crossScopeHits
							.map(h => `- [${h.scope}:${h.source}] ${h.fact}`)
							.join("\n")}`
					: "";
			const healthBlock =
				healthReport && healthReport.warnings.length > 0
					? `\n\n_health_warnings:\n${healthReport.warnings.map(w => `- ${w}`).join("\n")}`
					: "";

			if (backend === "mnemopi") {
				const state = this.session.getMnemopiSessionState?.();
				if (!state) {
					throw new Error("Mnemopi backend is not initialised for this session.");
				}
				try {
					const results = state.recallResultsScoped(params.query);
					if (results.length === 0) {
						return {
							content: [
								{
									type: "text",
									text: crossScopeHits.length > 0
										? `Found ${crossScopeHits.length} cross-scope memories:${crossScopeBlock}${healthBlock}`
										: `No relevant memories found.${healthBlock}`,
								},
							],
							details: { crossScopeHits: crossScopeHits.length, healthWarnings: healthReport?.warnings ?? [] },
						};
					}
					const formatted = state.formatScopedRecallWithIds(results);
					return {
						content: [
							{
								type: "text",
								text: `Found ${results.length} relevant ${results.length === 1 ? "memory" : "memories"} (as of ${formatCurrentTime()} UTC):\n\n${formatted}${crossScopeBlock}${healthBlock}`,
							},
						],
						details: { crossScopeHits: crossScopeHits.length, healthWarnings: healthReport?.warnings ?? [] },
					};
				} catch (err) {
					logger.warn("recall failed", { backend: "mnemopi", bank: state.config.bank, error: String(err) });
					throw err instanceof Error ? err : new Error(String(err));
				}
			}

			const state = this.session.getHindsightSessionState?.();
			if (!state) {
				throw new Error("Hindsight backend is not initialised for this session.");
			}

			try {
				const response = await state.client.recall(state.bankId, params.query, {
					budget: state.config.recallBudget,
					maxTokens: state.config.recallMaxTokens,
					types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
					tags: state.recallTags,
					tagsMatch: state.recallTagsMatch,
				});
				const results = response.results ?? [];
				if (results.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: crossScopeHits.length > 0
									? `Found ${crossScopeHits.length} cross-scope memories:${crossScopeBlock}${healthBlock}`
									: `No relevant memories found.${healthBlock}`,
							},
						],
						details: { crossScopeHits: crossScopeHits.length, healthWarnings: healthReport?.warnings ?? [] },
					};
				}
				const formatted = formatMemories(results);
				return {
					content: [
						{
							type: "text",
							text: `Found ${results.length} relevant ${results.length === 1 ? "memory" : "memories"} (as of ${formatCurrentTime()} UTC):\n\n${formatted}${crossScopeBlock}${healthBlock}`,
						},
					],
					details: { crossScopeHits: crossScopeHits.length, healthWarnings: healthReport?.warnings ?? [] },
				};
			} catch (err) {
				logger.warn("recall failed", { bankId: state.bankId, error: String(err) });
				throw err instanceof Error ? err : new Error(String(err));
			}
		});
	}
}
