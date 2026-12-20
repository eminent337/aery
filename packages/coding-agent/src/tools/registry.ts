import { logger } from "@aryee337/aery-utils";
import type { Settings } from "../config/settings";
import { EditTool } from "../edit";
import { checkPythonKernelAvailability } from "../eval/py/kernel";
import { GoalTool } from "../goals/tools/goal-tool";
import { TaskTool } from "../task";
import { AskQuestionTool } from "./ask-question";
import { AstEditTool } from "./ast-edit";
import { AstGrepTool } from "./ast-grep";
import { BashTool } from "./bash";
import {
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOL_NAME_SET,
	DEFAULT_ESSENTIAL_TOOL_NAMES,
	DISCOVERABLE_BUILTIN_SPECS,
	type DiscoverableBuiltinSpec,
} from "./builtin-manifest";
import { resolveEvalBackends } from "./eval-backends";
import { FindTool } from "./find";
import { InvokeSubagentTool } from "./invoke-subagent";
import { CallMcpTool } from "./mcp-lazy";
import { wrapToolWithMetaNotice } from "./output-meta";
import { EnterPlanModeTool, ExitPlanModeTool } from "./plan-mode";
import { ReadTool } from "./read";
import { createReportToolIssueTool, isAutoQaEnabled } from "./report-tool-issue";
import { ResolveTool } from "./resolve";
import { reportFindingTool } from "./review";
import { SearchTool } from "./search";
import { SearchToolBm25Tool } from "./search-tool-bm25";
import { SearchWebTool } from "./search-web";
import { TodoWriteTool } from "./todo-write";
import type {
	BuiltinToolLoadMode,
	ContextFileEntry,
	DiscoverableTool,
	LazyBuiltinToolLoader,
	ModelToolState,
	Tool,
	ToolFactory,
	ToolSession,
} from "./types";
import { WriteTool } from "./write";
import { YieldTool } from "./yield";

export {
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOL_NAME_SET,
	DEFAULT_ESSENTIAL_TOOL_NAMES,
	DISCOVERABLE_BUILTIN_SPECS,
	type DiscoverableBuiltinSpec,
};
export type * from "./types";

/**
 * Resolve the active essential built-in tool names from settings.
 * Returns `tools.essentialOverride` if non-empty (filtered to known built-ins),
 * otherwise `DEFAULT_ESSENTIAL_TOOL_NAMES`.
 */
export function computeEssentialBuiltinNames(settings: Settings): string[] {
	const override = settings.get("tools.essentialOverride") ?? [];
	const cleaned = override.map(name => name.trim()).filter(Boolean);
	if (cleaned.length > 0) {
		return cleaned.filter(name => BUILTIN_TOOL_NAME_SET.has(name));
	}
	return [...DEFAULT_ESSENTIAL_TOOL_NAMES];
}

function createAliasTool(aliasName: string, factory: ToolFactory): ToolFactory {
	return async (s: ToolSession) => {
		const tool = await factory(s);
		if (!tool) return null;
		if (tool.name === aliasName) return tool;
		return new Proxy(tool, {
			get(target, prop, receiver) {
				if (prop === "name") return aliasName;
				return Reflect.get(target, prop, receiver);
			},
		});
	};
}

function lazyExaTool(toolName: string): ToolFactory {
	return async (s: ToolSession) => {
		const [{ exaTools }, { CustomToolAdapter }] = await Promise.all([
			import("../exa"),
			import("../extensibility/custom-tools/wrapper"),
		]);
		const found = exaTools.find(t => t.name === toolName);
		if (!found) return null;
		return CustomToolAdapter.wrap(found, () => ({ cwd: s.cwd }) as any);
	};
}

const EXA_BUILTIN_TOOL_NAMES = [
	"exa_search",
	"exa_researcher_start",
	"exa_researcher_poll",
	"webset_create",
	"webset_list",
	"webset_get",
	"webset_update",
	"webset_delete",
	"webset_items_list",
	"webset_item_get",
	"webset_search_create",
	"webset_search_get",
	"webset_search_cancel",
	"webset_enrichment_create",
	"webset_enrichment_get",
	"webset_enrichment_update",
	"webset_enrichment_delete",
	"webset_enrichment_cancel",
	"webset_monitor_create",
] as const;

/**
 * Public callable factory map. Essential coding tools use direct synchronous factories;
 * all discoverable/specialized built-in tools dynamically import their modules on demand.
 */
export const BUILTIN_TOOLS: Record<string, ToolFactory> = {
	read: s => new ReadTool(s),
	read_file: async s => new (await import("./read-file")).ReadFileTool(s),
	bash: s => new BashTool(s),
	run_command: async s => new (await import("./run-command")).RunCommandTool(s),
	edit: s => new EditTool(s),
	edit_file: async s => new (await import("./edit-file")).EditFileTool(s),
	ast_grep: s => new AstGrepTool(s),
	ast_edit: s => new AstEditTool(s),
	render_mermaid: async s => new (await import("./render-mermaid")).RenderMermaidTool(s),
	ask: async s => (await import("./ask")).AskTool.createIf(s),
	debug: async s => (await import("./debug")).DebugTool.createIf(s),
	eval: async s => new (await import("./eval")).EvalTool(s),
	ssh: async s => (await import("./ssh")).loadSshTool(s),
	github: async s => (await import("./gh")).GithubTool.createIf(s),
	find: s => new FindTool(s),
	search: s => new SearchTool(s),
	lsp: async s => (await import("../lsp")).LspTool.createIf(s),
	graph: async () => new (await import("./graph")).GraphTool(),
	inspect_image: async s => new (await import("./inspect-image")).InspectImageTool(s),
	read_doc: async s => new (await import("./read-doc")).ReadDocTool(s),
	browser: async s => new (await import("./browser")).BrowserTool(s),
	vault: async () => new (await import("./vault")).VaultTool(),
	owner_memory: async () => new (await import("./owner-memory")).OwnerMemoryTool(),
	proactivity_watch: async () => new (await import("./proactivity-watch")).ProactivityWatchTool(),
	procedure_skills: async () => new (await import("./procedure-skills")).ProcedureSkillsTool(),
	personal_apps: async () => new (await import("./personal-apps")).PersonalAppsTool(),
	gmail: async s => new (await import("./gmail")).GmailTool(s),
	linkedin: async s => new (await import("./linkedin")).LinkedInTool(s),
	run_workflow: async s => new (await import("./run-workflow")).RunWorkflowTool(s),
	whatsapp: async s => new (await import("./whatsapp")).WhatsAppTool(s),
	checkpoint: async s => (await import("./checkpoint")).CheckpointTool.createIf(s),
	rewind: async s => (await import("./checkpoint")).RewindTool.createIf(s),
	grind: async s => new (await import("./grind")).GrindTool(s),
	task: s => TaskTool.create(s),
	job: async s => (await import("./job")).JobTool.createIf(s),
	irc: async s => (await import("./irc")).IrcTool.createIf(s),
	todo_write: s => new TodoWriteTool(s),
	context: async s => new (await import("./context-usage")).ContextUsageTool(s),
	search_tool_bm25: s => SearchToolBm25Tool.createIf(s),
	conversation_search: async s => (await import("./conversation-search")).ConversationSearchTool.createIf(s),
	web_search: async s => new (await import("../web/search")).WebSearchTool(s),
	search_web: s => new SearchWebTool(s),
	write: s => new WriteTool(s),
	write_file: async s => new (await import("./write-file")).WriteFileTool(s),
	memory_edit: async s => (await import("./memory-edit")).MemoryEditTool.createIf(s),
	retain: async s => (await import("./memory-retain")).MemoryRetainTool.createIf(s),
	recall: async s => (await import("./memory-recall")).MemoryRecallTool.createIf(s),
	reflect: async s => (await import("./memory-reflect")).MemoryReflectTool.createIf(s),
	memory_link: async s => (await import("./memory-link")).MemoryLinkTool.createIf(s),
	memory_related: async s => (await import("./memory-related")).MemoryRelatedTool.createIf(s),
	memory_recall: async s => (await import("./memory-progressive")).MemoryRecallTool.createIf(s),
	memory_search: async s => (await import("./memory-progressive")).MemorySearchTool.createIf(s),
	schedule: async s => (await import("./schedule")).ScheduleTool.createIf(s),
	send_input: async s => (await import("./send-input")).SendInputTool.createIf(s),
	terminal_pane: async s => (await import("./terminal-pane")).TerminalPaneTool.createIf(s),
	desktop_control: async s => (await import("./desktop-control")).DesktopControlTool.createIf(s),
	computer_use_teach: async s => (await import("./computer-use-teach")).ComputerUseTeachTool.createIf(s),
	quick_launcher: async s => (await import("./quick-launcher")).QuickLauncherTool.createIf(s),
	fast_file_search: async () => new (await import("./file-indexer")).FastFileSearchTool(),
	microvm_sandbox: async s => (await import("./microvm-sandbox")).MicrovmSandboxTool.createIf(s),
	desktop_emergency_stop: async s => (await import("./desktop-emergency-stop")).DesktopEmergencyStopTool.createIf(s),
	scheduled_task_watcher: async s => (await import("./scheduled-task-watcher")).ScheduledTaskWatcherTool.createIf(s),
	app_bridge: async () => (await import("./app-bridge")).AppBridgeTool.createIf(),
	take_screenshot: async s => (await import("./agy-computer-use")).TakeScreenshotTool.createIf(s),
	click_at: async s => (await import("./agy-computer-use")).ClickAtTool.createIf(s),
	move_cursor: async s => (await import("./agy-computer-use")).MoveCursorTool.createIf(s),
	type_text: async s => (await import("./agy-computer-use")).TypeTextTool.createIf(s),
	press_key: async s => (await import("./agy-computer-use")).PressKeyTool.createIf(s),
	drag_and_drop_at: async s => (await import("./agy-computer-use")).DragAndDropAtTool.createIf(s),
	scroll_at: async s => (await import("./agy-computer-use")).ScrollAtTool.createIf(s),
	clipboard_get: async s => (await import("./agy-computer-use")).ClipboardGetTool.createIf(s),
	clipboard_set: async s => (await import("./agy-computer-use")).ClipboardSetTool.createIf(s),
	display_info: async s => (await import("./agy-computer-use")).DisplayInfoTool.createIf(s),
	list_apps: async s => (await import("./agy-computer-use")).ListAppsTool.createIf(s),
	close_app: async s => (await import("./agy-computer-use")).CloseAppTool.createIf(s),
	gemini_computer_use: async s => (await import("./gemini-computer-use")).GeminiComputerUseTool.createIf(s),
	computer_use: createAliasTool("computer_use", async s => (await import("./gemini-computer-use")).GeminiComputerUseTool.createIf(s)),
	desktop_accessibility: async s => (await import("./desktop-accessibility")).DesktopAccessibilityTool.createIf(s),
	agent_desktop: createAliasTool(
		"agent_desktop",
		async s => (await import("./desktop-accessibility")).DesktopAccessibilityTool.createIf(s),
	),
	desktop_tree: createAliasTool(
		"desktop_tree",
		async s => (await import("./desktop-accessibility")).DesktopAccessibilityTool.createIf(s),
	),
	voice_control: async s => (await import("./voice-control")).VoiceControlTool.createIf(s),
	camera_control: async s => (await import("./camera-control")).CameraControlTool.createIf(s),
	search_context: async s => (await import("./search-context")).SearchContextTool.createIf(s),
	shadow_watch: async s => (await import("./shadow")).ShadowWatchTool.createIf(s),
	task_create: async () => new (await import("./task-tracker")).TaskCreateTool(),
	task_update: async () => new (await import("./task-tracker")).TaskUpdateTool(),
	task_stop: async () => new (await import("./task-tracker")).TaskStopTool(),
	bash_output: async s => (await import("./bash-output")).BashOutputTool.createIf(s),
	task_get: async () => new (await import("./task-tracker")).TaskGetTool(),
	task_list: async () => new (await import("./task-tracker")).TaskListTool(),
	enter_plan_mode: s => new EnterPlanModeTool(s),
	exit_plan_mode: s => new ExitPlanModeTool(s),
	enter_worktree: async s => new (await import("./worktree")).EnterWorktreeTool(s),
	exit_worktree: async s => new (await import("./worktree")).ExitWorktreeTool(s),
	pr_review: async s => new (await import("./pr-review")).PrReviewTool(s),
	set_model: async s => new (await import("./set-model")).SetModelTool(s),
	set_fast: async s => new (await import("./set-fast")).SetFastTool(s),
	advisor: async s => new (await import("./advisor")).AdvisorTool(s),
	battle_solve: async s => new (await import("./battle")).BattleTool(s),
	manage_task: async () => new (await import("./manage-task")).ManageTaskTool(),
	ask_question: s => new AskQuestionTool(s),
	manage_subagents: async () => new (await import("./manage-subagents")).ManageSubagentsTool(),
	define_subagent: async s => new (await import("./define-subagent")).DefineSubagentTool(s),
	invoke_subagent: s => new InvokeSubagentTool(s),
	send_message: async s => new (await import("./send-message")).SendMessageTool(s),
	call_external_agent: async s => new (await import("./external-agent")).CallExternalAgentTool(s),
	external_apps: async s => new (await import("./external-apps")).ExternalAppsTool(s),
	best_of_n: async () => new (await import("./best-of-n")).BestOfNTool(),
	multi_prompt_review: async () => new (await import("./multi-prompt-review")).MultiPromptReviewTool(),
	explore: async s => new (await import("./explore")).ExploreTool(s),
	daemon: async s => new (await import("./daemon")).DaemonTool(s),
	daemon_control: async s => new (await import("./daemon-control")).DaemonControlTool(s),
	handoff: async s => new (await import("./handoff")).HandoffTool(s),
	...Object.fromEntries(EXA_BUILTIN_TOOL_NAMES.map(name => [name, lazyExaTool(name)])),
	ai_show_model: async s => new (await import("./ai-autonomous-tools")).ShowModelTool(s),
	ai_show_usage: async s => new (await import("./ai-autonomous-tools")).ShowUsageTool(s),
	ai_show_tools: async s => new (await import("./ai-autonomous-tools")).ShowToolsTool(s),
	ai_show_session: async s => new (await import("./ai-autonomous-tools")).ShowSessionTool(s),
	ai_list_artifacts: async s => new (await import("./ai-autonomous-tools")).ListArtifactsTool(s),
	ai_switch_model: async s => new (await import("./ai-autonomous-tools")).SwitchModelTool(s),
	ai_toggle_fast: async s => new (await import("./ai-autonomous-tools")).ToggleFastTool(s),
	ai_toggle_plan: async s => new (await import("./ai-autonomous-tools")).TogglePlanTool(s),
	ai_toggle_advisor: async s => new (await import("./ai-autonomous-tools")).ToggleAdvisorTool(s),
	ai_retry_turn: async s => new (await import("./ai-autonomous-tools")).RetryTurnTool(s),
	ai_shake_context: async s => new (await import("./ai-autonomous-tools")).ShakeContextTool(s),
	ai_fork_session: async s => new (await import("./ai-autonomous-tools")).ForkSessionTool(s),
	ai_rename_session: async s => new (await import("./ai-autonomous-tools")).RenameSessionTool(s),
	ai_toggle_vim: async () => new (await import("./ai-autonomous-tools")).ToggleVimTool(),
	ai_marketplace: async s => new (await import("./ai-autonomous-tools")).MarketplaceTool(s),
	ai_btw: async s => new (await import("./ai-autonomous-tools")).BtwTool(s),
	ai_auto_research: async () => new (await import("./ai-autonomous-tools")).AutoResearchTool(),
	ai_show_goal: async s => new (await import("./ai-autonomous-tools")).ShowGoalTool(s),
	ai_list_cron: async s => new (await import("./ai-autonomous-tools")).ListCronTool(s),
	ai_list_mcp: async s => new (await import("./ai-autonomous-tools")).ListMcpTool(s),
	ai_list_plugins: async s => new (await import("./ai-autonomous-tools")).ListPluginsTool(s),
	ai_list_schedule: async s => new (await import("./ai-autonomous-tools")).ListScheduleTool(s),
	ai_goal: async s => new (await import("./ai-autonomous-tools")).GoalModeTool(s),
	ai_autonomous: async s => new (await import("./ai-autonomous-tools")).AutonomousModeTool(s),
	ai_loop: async () => new (await import("./ai-autonomous-tools")).LoopModeTool(),
	ai_cron_manage: async s => new (await import("./ai-autonomous-tools")).CronManageTool(s),
	ai_mcp_manage: async s => new (await import("./ai-autonomous-tools")).McpManageTool(s),
	ai_plugin_manage: async s => new (await import("./ai-autonomous-tools")).PluginManageTool(s),
	ai_refine: async s => new (await import("./ai-autonomous-tools")).RefineTool(s),
	ai_force_tool: async s => new (await import("./ai-autonomous-tools")).ForceToolTool(s),
	ai_review: async s => new (await import("./ai-autonomous-tools")).ReviewTool(s),
	ai_green: async s => new (await import("./ai-autonomous-tools")).GreenTool(s),
	ai_commit: async s => new (await import("./ai-autonomous-tools")).CommitTool(s),
	ai_commit_push_pr: async s => new (await import("./ai-autonomous-tools")).CommitPushPrTool(s),
	ai_diff: async s => new (await import("./ai-autonomous-tools")).DiffTool(s),
	ai_autoresearch_cmd: async s => new (await import("./ai-autonomous-tools")).AutoresearchCmdTool(s),
	ai_thinking_steps: async s => new (await import("./ai-autonomous-tools")).ThinkingStepsTool(s),
	ai_eval_stats: async s => new (await import("./ai-autonomous-tools")).EvalStatsTool(s),
	ai_execute_slash: async s => new (await import("./ai-autonomous-tools")).ExecuteSlashTool(s),
	ai_tan: async s => new (await import("./ai-autonomous-tools")).TanTool(s),
	ai_omfg: async s => new (await import("./ai-autonomous-tools")).OmfgTool(s),
	ai_ferment: async s => new (await import("./ai-autonomous-tools")).FermentTool(s),
	ai_export_dump: async s => new (await import("./ai-autonomous-tools")).ExportDumpTool(s),
	ai_copy: async s => new (await import("./ai-autonomous-tools")).CopyTool(s),
	ai_schedule_manage: async s => new (await import("./ai-autonomous-tools")).ScheduleManageTool(s),
	ai_swarm_watch: async () => new (await import("./ai-autonomous-tools")).SwarmWatchTool(),
	render_widget: async s => new (await import("./render-widget")).RenderWidgetTool(s),
	colab: async s => new (await import("./colab")).ColabTool(s),
	bot: async s => new (await import("./bot")).BotTool(s),
	call_mcp_tool: s => new CallMcpTool(s),
	list_resources: async s => new (await import("./mcp-lazy")).ListMcpResourcesTool(s),
	read_resource: async s => new (await import("./mcp-lazy")).ReadMcpResourceTool(s),
	swarm: async s => new (await import("./swarm-tools")).SwarmTool(s),
	post_message: async s => new (await import("./swarm-tools")).PostMessageTool(s),
	read_board: async s => new (await import("./swarm-tools")).ReadBoardTool(s),
	swarm_wait: async s => new (await import("./swarm-tools")).SwarmWaitTool(s),
	ai_browser: async s => new (await import("./ai-autonomous-tools")).BrowserModeTool(s),
	ai_ssh: async s => new (await import("./ai-autonomous-tools")).SSHManageTool(s),
	ai_connect: async s => new (await import("./ai-autonomous-tools")).ConnectTool(s),
	ai_changelog: async s => new (await import("./ai-autonomous-tools")).ChangelogTool(s),
};

export const HIDDEN_TOOLS: Record<string, ToolFactory> = {
	yield: s => new YieldTool(s),
	report_finding: () => reportFindingTool,
	report_tool_issue: s => createReportToolIssueTool(s),
	resolve: s => new ResolveTool(s),
	goal: s => new GoalTool(s),
};

export type ToolName = keyof typeof BUILTIN_TOOLS;

export interface CreateSessionToolsOptions {
	toolNames?: string[];
	eagerDiscoverable?: boolean;
	persistedDiscoveredNames?: readonly string[];
}

export interface CreateSessionToolsResult {
	tools: Tool[];
	lazyLoaders: Map<string, LazyBuiltinToolLoader>;
}

/**
 * Create tools from BUILTIN_TOOLS registry, optionally deferring discoverable built-ins into lazy loaders
 * so discovery-enabled sessions avoid importing 170+ specialized tool modules at startup.
 */
export async function createSessionTools(
	session: ToolSession,
	options: CreateSessionToolsOptions = {},
): Promise<CreateSessionToolsResult> {
	const toolNames = options.toolNames;
	const includeYield = session.requireYieldTool === true;
	const enableLsp = session.enableLsp ?? true;
	let requestedTools =
		toolNames && toolNames.length > 0 ? [...new Set(toolNames.map(name => name.toLowerCase()))] : undefined;
	const goalEnabled = session.settings.get("goal.enabled");
	const goalModeActive = goalEnabled && session.getGoalModeState?.()?.enabled === true;
	if (goalModeActive && requestedTools && !requestedTools.includes("goal")) {
		requestedTools = [...requestedTools, "goal"];
	}
	const backends = resolveEvalBackends(session);
	const allowPython = backends.python;
	const allowJs = backends.js;
	const skipPythonPreflight = session.skipPythonPreflight === true;

	// Resolve effective tool discovery mode upfront so we know whether discoverable tools can be lazy.
	const toolsDiscoveryMode = session.settings.get("tools.discoveryMode");
	let effectiveDiscoveryMode: "off" | "mcp-only" | "all";
	if (toolsDiscoveryMode === "off") {
		const contextWindow = session.getContextUsage?.()?.contextWindow;
		if (contextWindow && contextWindow <= 64_000) {
			effectiveDiscoveryMode = "all";
		} else {
			effectiveDiscoveryMode = session.settings.get("mcp.discoveryMode") ? "mcp-only" : "off";
		}
	} else if (toolsDiscoveryMode === "mcp-only") {
		effectiveDiscoveryMode = "mcp-only";
	} else {
		effectiveDiscoveryMode = "all";
	}
	const discoveryActive = effectiveDiscoveryMode !== "off";
	const eagerDiscoverable = options.eagerDiscoverable ?? effectiveDiscoveryMode !== "all";

	// Determine whether `eval` will actually be constructed now (skip Python preflight if lazy!).
	const essentialNamesForPreflight = new Set([
		...computeEssentialBuiltinNames(session.settings),
		...(options.persistedDiscoveredNames ?? []),
		...(requestedTools ?? []),
	]);
	const evalWillLoadEagerly =
		requestedTools !== undefined ? requestedTools.includes("eval") : eagerDiscoverable || essentialNamesForPreflight.has("eval");

	let pythonAvailable = true;
	if (!skipPythonPreflight && allowPython && !allowJs && evalWillLoadEagerly) {
		const availability = await logger.time("createTools:pythonCheck", checkPythonKernelAvailability, session.cwd);
		pythonAvailable = availability.ok;
		if (!availability.ok) {
			logger.warn("Python kernel unavailable and JS backend disabled; eval will be unavailable", {
				reason: availability.reason,
			});
		}
	}

	const effectivePythonAllowed = allowPython && pythonAvailable;
	const allowEval = effectivePythonAllowed || allowJs;

	// Auto-include AST counterparts when their text-based sibling is present
	if (requestedTools) {
		if (
			requestedTools.includes("search") &&
			!requestedTools.includes("ast_grep") &&
			session.settings.get("astGrep.enabled")
		) {
			requestedTools.push("ast_grep");
		}
		if (
			requestedTools.includes("edit") &&
			!requestedTools.includes("ast_edit") &&
			session.settings.get("astEdit.enabled")
		) {
			requestedTools.push("ast_edit");
		}
		if (["hindsight", "mnemopi"].includes(session.settings.get("memory.backend") ?? "")) {
			for (const name of ["recall", "retain", "reflect"]) {
				if (!requestedTools.includes(name)) requestedTools.push(name);
			}
		}
	}

	const allTools: Record<string, ToolFactory> = { ...BUILTIN_TOOLS, ...HIDDEN_TOOLS };
	const isToolAllowed = (name: string) => {
		if (name === "goal") return goalEnabled && goalModeActive;
		if (name === "lsp") return enableLsp && session.settings.get("lsp.enabled");
		if (name === "bash") return true;
		if (name === "eval") return allowEval;
		if (name === "debug") return session.settings.get("debug.enabled");
		if (name === "todo_write") return !includeYield && session.settings.get("todo.enabled");
		if (name === "find") return session.settings.get("find.enabled");
		if (name === "search") return session.settings.get("search.enabled");
		if (name.startsWith("exa_")) return session.settings.get("exa.enabled") !== false;
		if (name === "github") return session.settings.get("github.enabled");
		if (name === "ast_grep") return session.settings.get("astGrep.enabled");
		if (name === "ast_edit") return session.settings.get("astEdit.enabled");
		if (name === "render_mermaid") return session.settings.get("renderMermaid.enabled");
		if (name === "inspect_image") return session.settings.get("inspect_image.enabled");
		if (name === "web_search") return session.settings.get("web_search.enabled");
		if (name === "search_tool_bm25") return discoveryActive;
		if (name === "browser") return session.settings.get("browser.enabled");
		if (name === "checkpoint" || name === "rewind") return session.settings.get("checkpoint.enabled");
		if (name === "irc") return session.settings.get("irc.enabled");
		if (name === "camera_control") return session.settings.get("camera.enabled") !== false;
		if (name === "retain" || name === "recall" || name === "reflect") {
			return ["hindsight", "mnemopi"].includes(session.settings.get("memory.backend") ?? "");
		}
		if (name === "memory_recall" || name === "memory_search") {
			return session.settings.get("memory.progressive.enabled") !== false;
		}
		if (name === "task") {
			const maxDepth = session.settings.get("task.maxRecursionDepth") ?? 2;
			const currentDepth = session.taskDepth ?? 0;
			return maxDepth < 0 || currentDepth < maxDepth;
		}
		return true;
	};
	if (includeYield && requestedTools && !requestedTools.includes("yield")) {
		requestedTools.push("yield");
	}

	const lazyLoaders = new Map<string, LazyBuiltinToolLoader>();
	let baseEntries: Array<readonly [string, ToolFactory]>;

	if (requestedTools !== undefined) {
		const filteredRequestedTools = requestedTools.filter(name => name in allTools && isToolAllowed(name));
		baseEntries = filteredRequestedTools
			.filter(name => name !== "resolve")
			.map(name => [name, allTools[name]] as const);
	} else if (eagerDiscoverable) {
		baseEntries = [
			...Object.entries(BUILTIN_TOOLS)
				.filter(([name]) => isToolAllowed(name))
				.map(([name, factory]) => [name, factory] as const),
			...(includeYield ? ([["yield", HIDDEN_TOOLS.yield]] as const) : []),
			...(goalModeActive ? ([["goal", HIDDEN_TOOLS.goal]] as const) : []),
		];
	} else {
		const eagerSet = new Set<string>([
			...computeEssentialBuiltinNames(session.settings),
			...(options.persistedDiscoveredNames ?? []).filter(name => !name.startsWith("mcp__")),
		]);
		const eagerBuiltinEntries: Array<readonly [string, ToolFactory]> = [];
		for (const [name, factory] of Object.entries(BUILTIN_TOOLS)) {
			if (!isToolAllowed(name)) continue;
			if (eagerSet.has(name) || !(name in DISCOVERABLE_BUILTIN_SPECS)) {
				eagerBuiltinEntries.push([name, factory] as const);
			} else {
				const spec = DISCOVERABLE_BUILTIN_SPECS[name];
				const descriptor: DiscoverableTool = {
					name: spec.name,
					label: spec.label,
					summary: spec.summary,
					source: "builtin",
					schemaKeys: spec.schemaKeys ?? [],
				};
				lazyLoaders.set(name, {
					name,
					descriptor,
					load: async () => {
						const tool = await logger.time(`createTools:${name}`, factory, session);
						return tool ? wrapToolWithMetaNotice(tool) : null;
					},
				});
			}
		}
		baseEntries = [
			...eagerBuiltinEntries,
			...(includeYield ? ([["yield", HIDDEN_TOOLS.yield]] as const) : []),
			...(goalModeActive ? ([["goal", HIDDEN_TOOLS.goal]] as const) : []),
		];
	}

	const baseResults = await Promise.all(
		baseEntries.map(async ([name, factory]) => {
			const tool = await logger.time(`createTools:${name}`, factory as ToolFactory, session);
			return tool ? wrapToolWithMetaNotice(tool) : null;
		}),
	);
	const tools = baseResults.filter((r): r is Tool => r !== null);
	if (!tools.some(tool => tool.name === "resolve")) {
		const resolveTool = await logger.time("createTools:resolve", HIDDEN_TOOLS.resolve, session);
		if (resolveTool) {
			tools.push(wrapToolWithMetaNotice(resolveTool));
		}
	}

	const autoQA = isAutoQaEnabled(session.settings);
	if (autoQA && !tools.some(t => t.name === "report_tool_issue")) {
		const activeBuiltinNames = [
			...new Set([
				...tools
					.map(t => t.name)
					.filter(name => (name in BUILTIN_TOOLS || name in HIDDEN_TOOLS) && name !== "report_tool_issue"),
				...lazyLoaders.keys(),
			]),
		];
		const qaTool = createReportToolIssueTool(session, activeBuiltinNames);
		if (qaTool) {
			tools.push(wrapToolWithMetaNotice(qaTool));
		}
	}

	return { tools, lazyLoaders };
}

/**
 * Backwards-compatible factory helper returning all requested (or all enabled) built-in tools eagerly.
 */
export async function createTools(session: ToolSession, toolNames?: string[]): Promise<Tool[]> {
	const result = await createSessionTools(session, { toolNames, eagerDiscoverable: true });
	return result.tools;
}
