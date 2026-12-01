import { describe, expect, it } from "bun:test";
import { AgentRegistry } from "../../registry/agent-registry";
import { normalizeAskArgs, normalizeAskOptions } from "../ask";
import { AskQuestionTool } from "../ask-question";
import { ManageSubagentsTool } from "../manage-subagents";

describe("AskQuestionTool & ManageSubagentsTool (ported from agy)", () => {
	it("AskQuestionTool formats questions and parses recommended answers", async () => {
		const tool = new AskQuestionTool();
		const result = await tool.execute("call-1", {
			questions: [
				{
					question: "Which database engine should we target?",
					options: ["(Recommended) SQLite / LibSQL", "PostgreSQL", "DuckDB"],
					is_multi_select: false,
				},
			],
		});

		expect((result.content[0] as any).text).toContain("Which database engine should we target?");
		expect((result.content[0] as any).text).toContain("SQLite / LibSQL");
		expect((result.details as any)?.answers[0].answers).toEqual(["SQLite / LibSQL"]);
	});

	it("AskQuestionTool invokes interactive TUI select menu when context.hasUI is true", async () => {
		const tool = new AskQuestionTool();
		const prompts: Array<{ title: string; options: string[] }> = [];
		const result = await tool.execute(
			"call-ui-1",
			{
				questions: [
					{
						question: "Which Gmail account should I use?",
						options: ["(Recommended) personal@gmail.com", "work@company.com"],
						is_multi_select: false,
					},
				],
			},
			undefined,
			undefined,
			{
				hasUI: true,
				ui: {
					select: async (title: string, options: string[]) => {
						prompts.push({ title, options });
						return "work@company.com";
					},
					editor: async () => undefined,
				},
			} as any,
		);

		expect(prompts).toHaveLength(1);
		expect(prompts[0].title).toBe("Which Gmail account should I use?");
		expect(prompts[0].options).toContain("work@company.com");
		expect(prompts[0].options).toContain("Other (type your own)...");
		expect((result.details as any)?.answers[0].answers).toEqual(["work@company.com"]);
	});

	it("ManageSubagentsTool lists, kills, and kill_all subagents via AgentRegistry", async () => {
		const registry = AgentRegistry.global();
		registry.register({
			id: "subagent-test-1",
			displayName: "QA Subagent",
			kind: "sub",
			session: {
				abort: async () => {},
			} as any,
		});

		const tool = new ManageSubagentsTool();

		// Test list
		const listRes = await tool.execute("call-list", { Action: "list" });
		expect((listRes.content[0] as any).text).toContain("subagent-test-1");
		expect((listRes.content[0] as any).text).toContain("QA Subagent");

		// Test kill single
		const killRes = await tool.execute("call-kill", {
			Action: "kill",
			ConversationIds: ["subagent-test-1"],
		});
		expect((killRes.content[0] as any).text).toContain("Killed subagents: subagent-test-1");

		// Register second subagent and test kill_all
		registry.register({
			id: "subagent-test-2",
			displayName: "Researcher Subagent",
			kind: "sub",
			session: {
				abort: async () => {},
			} as any,
		});

		const killAllRes = await tool.execute("call-kill-all", { Action: "kill_all" });
		expect((killAllRes.content[0] as any).text).toContain("Terminated all");
	});

	it("normalizeAskArgs and normalizeAskOptions handle flat single-question payloads with JSON-stringified options", () => {
		const rawOptions = JSON.stringify([
			{ description: "~1.4 MB", label: "DAS_Science_Mock_Revision_Guide.pdf" },
			{ description: "~1.2 MB", label: "DAS_Science_Revision_Drill.pdf" },
		]);
		expect(normalizeAskOptions(rawOptions)).toHaveLength(2);

		const normalized = normalizeAskArgs({
			question: "Which file should I send to your WhatsApp?",
			options: rawOptions,
			recommended: "0",
		}) as { questions: Array<{ id: string; question: string; options: Array<{ label: string }>; recommended: number }> };

		expect(normalized.questions).toHaveLength(1);
		expect(normalized.questions[0].id).toBe("q1");
		expect(normalized.questions[0].recommended).toBe(0);
		expect(normalized.questions[0].options[0].label).toBe("DAS_Science_Mock_Revision_Guide.pdf");
	});
});
