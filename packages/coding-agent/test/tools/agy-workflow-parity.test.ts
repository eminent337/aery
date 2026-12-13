import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Type from "@sinclair/typebox";
import { createAgentSession, SessionManager, Settings } from "../../src";
import { BUILTIN_SUBAGENTS, getBuiltinSubagentDefinition } from "../../src/registry/builtin-subagents";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { collectSubagentDiff, SubagentRunner } from "../../src/registry/subagent-runner";
import { SwarmWatchTool } from "../../src/tools/ai-autonomous-tools";
import { DEFAULT_ESSENTIAL_TOOL_NAMES, type ToolSession } from "../../src/tools/index";
import { InvokeSubagentTool } from "../../src/tools/invoke-subagent";
import { LinkedInTool } from "../../src/tools/linkedin";
import { OwnerMemoryTool } from "../../src/tools/owner-memory";
import { PersonalAppsTool } from "../../src/tools/personal-apps";
import { EnterPlanModeTool, ExitPlanModeTool } from "../../src/tools/plan-mode";
import { ProactivityWatchTool } from "../../src/tools/proactivity-watch";
import { ProcedureSkillsTool } from "../../src/tools/procedure-skills";
import { RunCommandTool } from "../../src/tools/run-command";
import { TodoWriteTool } from "../../src/tools/todo-write";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockToolSession(
	cwd: string,
	overrides: Partial<ToolSession> = {},
): {
	session: ToolSession;
	planState: { enabled: boolean };
	modelCalls: Array<{ model: string; persist?: boolean }>;
} {
	const planState = { enabled: false };
	const modelCalls: Array<{ model: string; persist?: boolean }> = [];
	let currentModel = "google/gemini-2.5-flash";

	const session = {
		cwd,
		hasUI: false,
		getPlanModeState: () => planState as any,
		getModelState: () => ({
			currentModel,
			available: ["google/gemini-2.5-flash", "anthropic/claude-opus-4"],
			roles: ["default", "plan"],
		}),
		setModel: async (params: { model: string; persist?: boolean }) => {
			modelCalls.push({ model: params.model, persist: params.persist });
			const resolved = params.model === "plan" ? "anthropic/claude-opus-4" : params.model;
			currentModel = resolved;
			return { applied: resolved, persisted: Boolean(params.persist), nextTurn: true };
		},
		...overrides,
	} as unknown as ToolSession;

	return { session, planState, modelCalls };
}

describe("AGY Workflow Parity Upgrades", () => {
	const tmpDirs: string[] = [];

	afterEach(() => {
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("marks todo_write essential and demotes redundant built-in tools to discoverable", () => {
		const { session } = makeMockToolSession(os.tmpdir());
		const todoTool = new TodoWriteTool(session);
		expect(todoTool.loadMode).toBe("essential");
		expect(DEFAULT_ESSENTIAL_TOOL_NAMES).toContain("todo_write");
		expect(DEFAULT_ESSENTIAL_TOOL_NAMES).toContain("enter_plan_mode");
		expect(DEFAULT_ESSENTIAL_TOOL_NAMES).toContain("exit_plan_mode");
		expect(DEFAULT_ESSENTIAL_TOOL_NAMES).toContain("invoke_subagent");
		expect(DEFAULT_ESSENTIAL_TOOL_NAMES).not.toContain("run_command");

		expect(new RunCommandTool(session).loadMode).toBe("discoverable");
		expect(new ProactivityWatchTool(path.join(os.tmpdir(), "obs.db")).loadMode).toBe("discoverable");
		expect(new ProcedureSkillsTool(path.join(os.tmpdir(), "proc.json")).loadMode).toBe("discoverable");
		expect(new PersonalAppsTool().loadMode).toBe("discoverable");
		expect(new OwnerMemoryTool(path.join(os.tmpdir(), "owner.json")).loadMode).toBe("discoverable");
		expect(new LinkedInTool().loadMode).toBe("discoverable");
		expect(new SwarmWatchTool().loadMode).toBe("discoverable");
	});

	it("switches to the configured plan model role on enter_plan_mode, restores on exit_plan_mode, and saves under session cwd", async () => {
		const workDir = makeTempDir("aery-plan-cwd-");
		tmpDirs.push(workDir);

		const { session, planState, modelCalls } = makeMockToolSession(workDir);
		const enterTool = new EnterPlanModeTool(session);
		const exitTool = new ExitPlanModeTool(session);

		const enterResult = await enterTool.execute("tc-enter", { focus: "Auth refactor" });
		expect(planState.enabled).toBe(true);
		expect(enterResult.details?.active).toBe(true);
		expect(enterResult.details?.model).toBe("anthropic/claude-opus-4");
		expect(modelCalls).toEqual([{ model: "plan", persist: false }]);

		const exitResult = await exitTool.execute("tc-exit", {
			title: "Auth Refactor Plan",
			plan: "## Steps\n1. Update auth token check\n2. Run unit tests",
		});
		expect(planState.enabled).toBe(false);
		expect(exitResult.details?.restoredModel).toBe("google/gemini-2.5-flash");
		expect(modelCalls).toEqual([
			{ model: "plan", persist: false },
			{ model: "google/gemini-2.5-flash", persist: false },
		]);

		const savedPath = exitResult.details?.planPath;
		expect(savedPath).toBeTruthy();
		expect(savedPath!.startsWith(path.join(workDir, ".aery", "plans"))).toBe(true);
		expect(fs.existsSync(savedPath!)).toBe(true);
		expect(fs.readFileSync(savedPath!, "utf8")).toContain("Update auth token check");
		expect((exitResult.content[0] as { text: string }).text).toContain("2-strike rule");
		expect((exitResult.content[0] as { text: string }).text).toContain("verifier");
	});

	it("skips model switching cleanly when no plan model role is configured", async () => {
		const workDir = makeTempDir("aery-plan-norole-");
		tmpDirs.push(workDir);

		const { session, modelCalls } = makeMockToolSession(workDir, {
			getModelState: () => ({
				currentModel: "google/gemini-2.5-flash",
				available: ["google/gemini-2.5-flash"],
				roles: ["default"],
			}),
		});

		const enterTool = new EnterPlanModeTool(session);
		const exitTool = new ExitPlanModeTool(session);
		const enterResult = await enterTool.execute("tc-enter-2", {});
		expect(enterResult.details?.model).toBeUndefined();
		const exitResult = await exitTool.execute("tc-exit-2", { plan: "Step 1" });
		expect(exitResult.details?.restoredModel).toBeUndefined();
		expect(modelCalls).toEqual([]);
	});

	it("defines the read-only verifier subagent and collects real git diffs in SubagentRunner", async () => {
		const verifierDef = getBuiltinSubagentDefinition("verifier");
		expect(verifierDef).toBeDefined();
		expect(BUILTIN_SUBAGENTS.verifier.typeName).toBe("verifier");
		expect(verifierDef!.tools).toContain("read");
		expect(verifierDef!.tools).toContain("bash");
		expect(verifierDef!.tools).toContain("search");
		expect(verifierDef!.tools).toContain("send_message");
		expect(verifierDef!.tools).not.toContain("edit");
		expect(verifierDef!.tools).not.toContain("write");
		expect(verifierDef!.tools).not.toContain("write_file");
		expect(verifierDef!.tools).not.toContain("ast_edit");

		const invokeTool = new InvokeSubagentTool();
		expect(invokeTool.description).toContain("'verifier'");

		const repoDir = makeTempDir("aery-diff-repo-");
		tmpDirs.push(repoDir);
		execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.email", "test@aery.local"], { cwd: repoDir, stdio: "ignore" });
		execFileSync("git", ["config", "user.name", "Aery Test"], { cwd: repoDir, stdio: "ignore" });
		fs.writeFileSync(path.join(repoDir, "calc.ts"), "export const add = (a: number, b: number) => a - b;\n", "utf8");
		execFileSync("git", ["add", "calc.ts"], { cwd: repoDir, stdio: "ignore" });
		execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

		// No diff when clean
		expect(await collectSubagentDiff(undefined, repoDir)).toBeUndefined();

		// Modify tracked file -> real git diff HEAD collected
		fs.writeFileSync(path.join(repoDir, "calc.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
		const diff = await collectSubagentDiff(undefined, repoDir);
		expect(diff).toBeDefined();
		expect(diff!).toContain("calc.ts");
		expect(diff!).toContain("+export const add = (a: number, b: number) => a + b;");

		// Ensure mock subagent completion with a real repo diff runs cleanly without throwing
		const registry = new AgentRegistry();
		const runner = new SubagentRunner(registry);
		const parentMessages: string[] = [];
		registry.register({
			id: "main",
			displayName: "Main",
			kind: "main",
			session: {
				async sendCustomMessage(msg: { content: string }) {
					parentMessages.push(msg.content);
				},
			} as any,
			sessionFile: null,
			status: "idle",
		});

		const launched = await runner.launchMock({
			TypeName: "verifier",
			Role: "Test Verifier",
			Prompt: "Verify calc.ts change",
			cwd: repoDir,
			parentId: "main",
		});
		expect(launched.conversationId).toContain("test-verifier");

		// Wait briefly for fire-and-forget runBackgroundExecution to notify parent
		const deadline = Date.now() + 3000;
		while (parentMessages.length === 0 && Date.now() < deadline) {
			await new Promise(resolve => setTimeout(resolve, 25));
		}
		expect(parentMessages.length).toBe(1);
		expect(parentMessages[0]).toContain("Subagent completed execution");
	});

	it("keeps active tools lean (<40) in createAgentSession while exposing todo_write, plan-execute, and verifier guidance", async () => {
		const workDir = makeTempDir("aery-session-lean-");
		tmpDirs.push(workDir);

		const settings = Settings.isolated({
			"tools.discoveryMode": "all",
		});
		const dummyExtension = (pi: { registerTool: (tool: any) => void }) => {
			pi.registerTool({
				name: "dummy_extension_tool",
				label: "Dummy Extension Tool",
				description: "An extension tool that should stay discoverable until activated",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text" as const, text: "ok" }] };
				},
			});
		};

		const { session } = await createAgentSession({
			cwd: workDir,
			agentDir: workDir,
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [dummyExtension as any],
			customTools: [
				{
					name: "explicit_sdk_custom_tool",
					label: "Explicit SDK Tool",
					description: "Explicitly supplied SDK custom tool",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text" as const, text: "ok" }] };
					},
				},
			],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const activeNames = session.getActiveToolNames();
			expect(activeNames.length).toBeLessThan(40);
			expect(activeNames).toContain("todo_write");
			expect(activeNames).toContain("enter_plan_mode");
			expect(activeNames).toContain("exit_plan_mode");
			expect(activeNames).toContain("invoke_subagent");
			expect(activeNames).toContain("search_tool_bm25");
			expect(activeNames).not.toContain("swarm");
			expect(activeNames).toContain("explicit_sdk_custom_tool");

			expect(activeNames).not.toContain("run_command");
			expect(activeNames).not.toContain("linkedin");
			expect(activeNames).not.toContain("ai_swarm_watch");
			expect(activeNames).not.toContain("proactivity_watch");
			expect(activeNames).not.toContain("procedure_skills");
			expect(activeNames).not.toContain("personal_apps");
			expect(activeNames).not.toContain("owner_memory");
			expect(activeNames).not.toContain("dummy_extension_tool");

			// System prompt reflects AGY plan-execute, todo_write, and independent verifier guidance
			const prompt = Array.isArray(session.systemPrompt)
				? session.systemPrompt.join("\n")
				: (session.systemPrompt ?? "");
			expect(prompt).toContain("todo_write");
			expect(prompt).toContain("enter_plan_mode");
			expect(prompt).toContain("2-strike rule");
			expect(prompt).toContain('TypeName: "verifier"');

			// Demoted built-in and extension tools remain discoverable via search_tool_bm25
			const bm25Tool = session.agent.state.tools.find(t => t.name === "search_tool_bm25");
			expect(bm25Tool).toBeDefined();
			const searchRes = await bm25Tool!.execute("bm25-1", { query: "dummy_extension_tool swarm linkedin run_command" });
			const searchText = (searchRes.content[0] as { text: string }).text;
			expect(searchText).toContain("dummy_extension_tool");
		} finally {
			await session.dispose();
		}
	}, 60_000);
});
