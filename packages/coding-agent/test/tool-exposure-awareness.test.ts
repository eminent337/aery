import { describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { DEFAULT_ESSENTIAL_TOOL_NAMES, computeEssentialBuiltinNames } from "../src/tools/index";
import { buildSystemPrompt } from "../src/system-prompt";
import { WriteTool } from "../src/tools/write";
import { SearchTool } from "../src/tools/search";
import { FindTool } from "../src/tools/find";
import { AstGrepTool } from "../src/tools/ast-grep";
import { AstEditTool } from "../src/tools/ast-edit";
import { RunCommandTool } from "../src/tools/run-command";
import { InvokeSubagentTool } from "../src/tools/invoke-subagent";
import { TaskTool } from "../src/task/index";

describe("Tool Exposure & Model Awareness Parity", () => {
	it("eagerly declares all core engineering tools in DEFAULT_ESSENTIAL_TOOL_NAMES", () => {
		const coreTools = [
			"read",
			"read_file",
			"write",
			"write_file",
			"edit",
			"edit_file",
			"bash",
			"run_command",
			"search",
			"find",
			"ast_grep",
			"ast_edit",
			"task",
			"invoke_subagent",
			"define_subagent",
			"manage_subagents",
			"send_message",
			"manage_task",
			"schedule",
			"run_workflow",
			"ask_question",
			"ask",
			"enter_plan_mode",
			"exit_plan_mode",
			"enter_worktree",
			"exit_worktree",
			"search_web",
			"send_input",
		];

		for (const tool of coreTools) {
			expect(DEFAULT_ESSENTIAL_TOOL_NAMES).toContain(tool);
		}
	});

	it("marks core development and execution tools with loadMode essential", async () => {
		const mockSession: any = {
			cwd: process.cwd(),
			settings: Settings.isolated({}),
			isToolDiscoveryEnabled: () => false,
		};

		expect(new WriteTool(mockSession).loadMode).toBe("essential");
		expect(new SearchTool(mockSession).loadMode).toBe("essential");
		expect(new FindTool(mockSession).loadMode).toBe("essential");
		expect(new AstGrepTool(mockSession).loadMode).toBe("essential");
		expect(new AstEditTool(mockSession).loadMode).toBe("essential");
		expect(new RunCommandTool(mockSession).loadMode).toBe("essential");
		expect(new InvokeSubagentTool(mockSession).loadMode).toBe("essential");
		const taskTool = await TaskTool.create(mockSession);
		expect(taskTool.loadMode).toBe("essential");
	});

	it("renders active tool inventory and capability guidelines in the system prompt", async () => {
		const mockTools = new Map<string, any>([
			["read", { name: "read", label: "Read", summary: "Read file contents", description: "Read file" }],
			["write", { name: "write", label: "Write", summary: "Write file contents", description: "Write file" }],
			["search", { name: "search", label: "Search", summary: "Search file contents", description: "Search file" }],
			["find", { name: "find", label: "Find", summary: "Find files by glob", description: "Find files" }],
			["task", { name: "task", label: "Task", summary: "Spawn subagent tasks", description: "Spawn task" }],
		]);

		const toolNames = ["read", "write", "search", "find", "task"];
		const result = await buildSystemPrompt({
			cwd: process.cwd(),
			tools: mockTools,
			toolNames,
			skills: [],
		});

		const fullPrompt = result.systemPrompt.join("\n");

		// Inventory section with summaries must be visible to model
		expect(fullPrompt).toContain("## Inventory of Available Tools");
		expect(fullPrompt).toContain("- `read`: Read file contents");
		expect(fullPrompt).toContain("- `write`: Write file contents");
		expect(fullPrompt).toContain("- `search`: Search file contents");
		expect(fullPrompt).toContain("- `find`: Find files by glob");
		expect(fullPrompt).toContain("- `task`: Spawn subagent tasks");

		// Tool Priority and specific tool guidelines must be enabled
		expect(fullPrompt).toContain("file create/overwrite");
		expect(fullPrompt).toContain("regex search");
		expect(fullPrompt).toContain("file globbing");
		expect(fullPrompt).toContain("Eager Tasks & Subagent Delegation");
	});
});
