/**
 * AskQuestionTool — Multiple-choice Interactive Interview Tool.
 *
 * Ported from Google Antigravity (agy). Presents structured multiple-choice
 * questions to the user with automatic recommendation tagging and multi-select.
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import type { ToolSession } from "./index";

const questionItemSchema = z.object({
	question: z.string().describe("The question, without 'select all that apply' or similar; the UI adds that."),
	options: z
		.array(z.string())
		.describe(
			"Answers to choose from, unnumbered and without an 'Other' option. Put a recommended answer first, prefixed with '(Recommended)'.",
		),
	is_multi_select: z.boolean().optional().describe("Whether the user can select several options."),
});

const askQuestionSchema = z.object({
	questions: z.array(questionItemSchema).min(1).describe("List of questions to ask."),
});

export type AskQuestionParams = z.infer<typeof askQuestionSchema>;

export class AskQuestionTool implements AgentTool<typeof askQuestionSchema> {
	readonly name = "ask_question";
	readonly approval = "read" as const;
	readonly label = "Ask Question";
	readonly description =
		"Ask the user one or more multiple-choice questions, e.g. to clarify requirements, and wait for the answers. Don't use it for trivial yes/no questions; ask those in plain text.";
	readonly parameters = askQuestionSchema;
	readonly strict = true;
	readonly loadMode = "essential";
	readonly summary = "Multiple-choice interactive questionnaire tool ported from agy";

	constructor(readonly _session?: ToolSession) {}

	static createIf(session: ToolSession): AskQuestionTool | null {
		return new AskQuestionTool(session);
	}

	async execute(
		_toolCallId: string,
		params: AskQuestionParams,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult> {
		const results: Array<{ question: string; answers: string[] }> = [];
		const interactiveUi = context?.hasUI && context.ui ? context.ui : null;

		for (const q of params.questions) {
			if (interactiveUi) {
				const OTHER_LABEL = "Other (type your own)...";
				const DONE_LABEL = "✓ Done selecting";

				if (q.is_multi_select) {
					const selected = new Set<string>();
					while (true) {
						const menuItems = [
							...q.options.map(opt => `${selected.has(opt) ? "[x]" : "[ ]"} ${opt}`),
							OTHER_LABEL,
							DONE_LABEL,
						];
						const choice = await interactiveUi.select(`${q.question} (select all that apply)`, menuItems, {
							signal,
						});
						if (choice === undefined || choice === DONE_LABEL) {
							break;
						}
						if (choice === OTHER_LABEL) {
							const custom = await interactiveUi.editor(
								q.question,
								"",
								signal ? { signal } : undefined,
								{ promptStyle: true },
							);
							if (custom?.trim()) selected.add(custom.trim());
							continue;
						}
						const raw = choice.replace(/^\[[ x]\]\s+/, "");
						if (selected.has(raw)) {
							selected.delete(raw);
						} else {
							selected.add(raw);
						}
					}
					const picked = Array.from(selected).map(a => a.replace(/^\(Recommended\)\s*/, ""));
					results.push({
						question: q.question,
						answers: picked.length > 0 ? picked : ["(cancelled)"],
					});
					continue;
				}

				const choice = await interactiveUi.select(q.question, [...q.options, OTHER_LABEL], { signal });
				if (choice === undefined) {
					results.push({ question: q.question, answers: ["(cancelled)"] });
				} else if (choice === OTHER_LABEL) {
					const custom = await interactiveUi.editor(
						q.question,
						"",
						signal ? { signal } : undefined,
						{ promptStyle: true },
					);
					results.push({
						question: q.question,
						answers: [custom?.trim() || "(cancelled)"],
					});
				} else {
					results.push({
						question: q.question,
						answers: [choice.replace(/^\(Recommended\)\s*/, "")],
					});
				}
				continue;
			}

			// In automated/headless contexts without a TUI, auto-select recommended or first option
			const recommended = q.options.find(opt => opt.startsWith("(Recommended)") || opt.includes("(Recommended)"));
			const defaultAnswer = recommended ?? q.options[0] ?? "Option 1";
			results.push({
				question: q.question,
				answers: [defaultAnswer.replace(/^\(Recommended\)\s*/, "")],
			});
		}

		const formattedText = results
			.map(r => `**Question:** ${r.question}\n**Selected Answer(s):** ${r.answers.join(", ")}`)
			.join("\n\n");

		return {
			content: [{ type: "text", text: `User answers received:\n\n${formattedText}` }],
			details: { answers: results },
		};
	}
}
