import type { ToolChoice } from "@aryee337/aery-ai";
import type { AgentTelemetryConfig, AgentTool } from "@aryee337/aery-core";
import { logger } from "@aryee337/aery-utils";
import type { InMemorySnapshotStore } from "@aryee337/hashline";
import type { AutonomousRuntime } from "../autonomous";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import { EditTool } from "../edit";
import { checkPythonKernelAvailability } from "../eval/py/kernel";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import type { GoalModeState, GoalRuntime } from "../goals";
import { GoalTool } from "../goals/tools/goal-tool";
import type { HindsightSessionState } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { LspTool } from "../lsp";
import type { MCPManager } from "../mcp";
import type { MnemopiSessionState } from "../mnemopi/state";
import type { PlanModeState } from "../plan-mode/state";
import type { AgentRegistry } from "../registry/agent-registry";
import type { ArtifactManager } from "../session/artifacts";
import type { ClientBridge } from "../session/client-bridge";
import type { CustomMessage } from "../session/messages";
import type { ShakeMode, ShakeResult } from "../session/shake-types";
import type { ToolChoiceQueue } from "../session/tool-choice-queue";
import { TaskTool } from "../task";
import type { AgentOutputManager } from "../task/output-manager";
import type { DiscoverableTool, DiscoverableToolSearchIndex } from "../tool-discovery/tool-index";
import type { EventBus } from "../utils/event-bus";
import { WebSearchTool } from "../web/search";
import type { WorkspaceTree } from "../workspace-tree";
import { AdvisorTool } from "./advisor";
import {
	ClickAtTool,
	ClipboardGetTool,
	ClipboardSetTool,
	CloseAppTool,
	DisplayInfoTool,
	DragAndDropAtTool,
	ListAppsTool,
	MoveCursorTool,
	PressKeyTool,
	ScrollAtTool,
	TakeScreenshotTool,
	TypeTextTool,
} from "./agy-computer-use";
import { AppBridgeTool } from "./app-bridge";
import { AskTool } from "./ask";
import { AskQuestionTool } from "./ask-question";
import { AstEditTool } from "./ast-edit";
import { AstGrepTool } from "./ast-grep";
import { BashTool } from "./bash";
import { BashOutputTool } from "./bash-output";
import { BattleTool } from "./battle";
import { BestOfNTool } from "./best-of-n";
import { BrowserTool } from "./browser";
import { OwnerMemoryTool } from "./owner-memory";
import { PersonalAppsTool } from "./personal-apps";
import { GmailTool } from "./gmail";
import { LinkedInTool } from "./linkedin";
import { ColabTool } from "./colab";
import { RunWorkflowTool } from "./run-workflow";
import { WhatsAppTool } from "./whatsapp";
import { ProactivityWatchTool } from "./proactivity-watch";
import { ProcedureSkillsTool } from "./procedure-skills";
import { VaultTool } from "./vault";
import { CameraControlTool } from "./camera-control";
import { type CheckpointState, CheckpointTool, RewindTool } from "./checkpoint";
import { ComputerUseTeachTool } from "./computer-use-teach";
import { ContextUsageTool } from "./context-usage";
import { ConversationSearchTool } from "./conversation-search";
import { DaemonTool } from "./daemon";
import { DaemonControlTool } from "./daemon-control";
import { DebugTool } from "./debug";
import { DefineSubagentTool } from "./define-subagent";
import { DesktopAccessibilityTool } from "./desktop-accessibility";
import { DesktopControlTool } from "./desktop-control";
import { DesktopEmergencyStopTool } from "./desktop-emergency-stop";
import { EditFileTool } from "./edit-file";
import { EvalTool } from "./eval";
import { resolveEvalBackends } from "./eval-backends";
import { ExploreTool } from "./explore";
import { CallExternalAgentTool } from "./external-agent";
import { ExternalAppsTool } from "./external-apps";
import { FastFileSearchTool } from "./file-indexer";
import { FindTool } from "./find";
import { GeminiComputerUseTool } from "./gemini-computer-use";
import { GithubTool } from "./gh";
import { GraphTool } from "./graph";
import { GrindTool } from "./grind";
import { HandoffTool } from "./handoff";
import { InspectImageTool } from "./inspect-image";
import { CallMcpTool, ListMcpResourcesTool, ReadMcpResourceTool } from "./mcp-lazy";
import { RenderWidgetTool } from "./render-widget";
import { PostMessageTool, ReadBoardTool, SwarmTool, SwarmWaitTool } from "./swarm-tools";
import { InvokeSubagentTool } from "./invoke-subagent";
import { IrcTool } from "./irc";
import { JobTool } from "./job";
import { ManageSubagentsTool } from "./manage-subagents";
import { ManageTaskTool } from "./manage-task";
import { MemoryEditTool } from "./memory-edit";
import { MemoryLinkTool } from "./memory-link";
import { MemoryRecallTool, MemorySearchTool } from "./memory-progressive";
import { MemoryRecallTool as LegacyRecallTool } from "./memory-recall";
import { MemoryReflectTool } from "./memory-reflect";
import { MemoryRelatedTool } from "./memory-related";
import { MemoryRetainTool } from "./memory-retain";
import { MicrovmSandboxTool } from "./microvm-sandbox";
import { MultiPromptReviewTool } from "./multi-prompt-review";
import { wrapToolWithMetaNotice } from "./output-meta";
import { EnterPlanModeTool, ExitPlanModeTool } from "./plan-mode";
import { PrReviewTool } from "./pr-review";
import { EnterWorktreeTool, ExitWorktreeTool } from "./worktree";
import { QuickLauncherTool } from "./quick-launcher";
import { ReadTool } from "./read";
import { ReadDocTool } from "./read-doc";
import { ReadFileTool } from "./read-file";
import { RenderMermaidTool } from "./render-mermaid";
import { createReportToolIssueTool, isAutoQaEnabled } from "./report-tool-issue";
import { ResolveTool } from "./resolve";
import { reportFindingTool } from "./review";
import { RunCommandTool } from "./run-command";
import { ScheduleTool } from "./schedule";
import { ScheduledTaskWatcherTool } from "./scheduled-task-watcher";
import { SearchTool } from "./search";
import { SearchContextTool } from "./search-context";
import { SearchToolBm25Tool } from "./search-tool-bm25";
import { SearchWebTool } from "./search-web";
import { SendInputTool } from "./send-input";
import { SendMessageTool } from "./send-message";
import { SetFastTool } from "./set-fast";
import { SetModelTool } from "./set-model";
import { ShadowWatchTool } from "./shadow";
import { loadSshTool } from "./ssh";
import { TaskCreateTool, TaskGetTool, TaskListTool, TaskStopTool, TaskUpdateTool } from "./task-tracker";
import { TerminalPaneTool } from "./terminal-pane";
import { type TodoPhase, TodoWriteTool } from "./todo-write";
import { VoiceControlTool } from "./voice-control";
import { WriteTool } from "./write";
import { WriteFileTool } from "./write-file";
import { YieldTool } from "./yield";

// Exa MCP tools (22 tools)

export * from "../edit";
export * from "../exa";
export * from "./desktop-accessibility";

import { exaTools } from "../exa";
import { CustomToolAdapter } from "../extensibility/custom-tools/wrapper";
import {
	AutonomousModeTool,
	AutoResearchTool,
	AutoresearchCmdTool,
	BrowserModeTool,
	BtwTool,
	ChangelogTool,
	CommitPushPrTool,
	CommitTool,
	ConnectTool,
	CopyTool,
	CronManageTool,
	DiffTool,
	EvalStatsTool,
	ExecuteSlashTool,
	ExportDumpTool,
	FermentTool,
	ForceToolTool,
	ForkSessionTool,
	GoalModeTool,
	GreenTool,
	ListArtifactsTool,
	ListCronTool,
	ListMcpTool,
	ListPluginsTool,
	ListScheduleTool,
	LoopModeTool,
	MarketplaceTool,
	McpManageTool,
	OmfgTool,
	PluginManageTool,
	RefineTool,
	RenameSessionTool,
	RetryTurnTool,
	ReviewTool,
	ScheduleManageTool,
	ShakeContextTool,
	ShowGoalTool,
	ShowModelTool,
	SwarmWatchTool,
	ShowSessionTool,
	ShowToolsTool,
	ShowUsageTool,
	SSHManageTool,
	SwitchModelTool,
	TanTool,
	ThinkingStepsTool,
	ToggleAdvisorTool,
	ToggleFastTool,
	TogglePlanTool,
	ToggleVimTool,
} from "./ai-autonomous-tools";

export type * from "../exa/types";
export * from "../goals";
export * from "../lsp";
export * from "../session/streaming-output";
export * from "../task";
export * from "../web/search";
export * from "./advisor";
export * from "./agy-computer-use";
export * from "./ask";
export * from "./ast-edit";
export * from "./ast-grep";
export * from "./bash";
export * from "./bash-output";
export * from "./best-of-n";
export * from "./browser";
export * from "./camera-control";
export * from "./checkpoint";
export * from "./conversation-search";
export * from "./debug";
export * from "./define-subagent";
export * from "./desktop-control";
export * from "./eval";
export * from "./eval-backends";
export * from "./explore";
export * from "./find";
export * from "./gemini-computer-use";
export * from "./gh";
export * from "./graph";
export * from "./grind";
export * from "./handoff";
export * from "./image-gen";
export * from "./inspect-image";
export * from "./invoke-subagent";
export * from "./irc";
export * from "./job";
export * from "./memory-edit";
export * from "./memory-link";
export {
	createMemoryRecallTool,
	createMemorySearchTool,
	formatObservationMarkdown,
	formatSearchObservationItem,
	formatSearchResultsMarkdown,
	MemoryRecallTool as ProgressiveMemoryRecallTool,
	type MemorySearchParams,
	MemorySearchTool,
	memoryRecallSchema as progressiveMemoryRecallSchema,
	memorySearchSchema,
	type ProgressiveMemoryRecallParams,
} from "./memory-progressive";
export * from "./memory-recall";
export * from "./memory-reflect";
export * from "./memory-related";
export * from "./memory-retain";
export * from "./multi-prompt-review";
export * from "./plan-mode";
export * from "./read";
export * from "./read-file";
export * from "./render-mermaid";
export * from "./swarm-tools";
export * from "./report-tool-issue";
export * from "./resolve";
export * from "./review";
export * from "./run-command";
export * from "./schedule";
export * from "./screen-buffer";
export * from "./search";
export * from "./search-context";
export * from "./search-tool-bm25";
export * from "./search-web";
export * from "./send-input";
export * from "./send-message";
export * from "./set-fast";
export * from "./set-model";
export * from "./shadow";
export * from "./ssh";
export * from "./task-tracker";
export * from "./terminal-pane";
export * from "./todo-write";
export * from "./tts";
export * from "./voice-control";
export * from "./write";
export * from "./write-file";
export * from "./yield";

/** Tool type (AgentTool from aery-ai) */
export type Tool = AgentTool<any, any, any>;

export type ContextFileEntry = {
	path: string;
	content: string;
	depth?: number;
};

export type {
	DiscoverableTool,
	DiscoverableToolSearchIndex,
	DiscoverableToolSearchResult,
	DiscoverableToolSource,
} from "../tool-discovery/tool-index";

/** Model state exposed to the set_model tool. */
export interface ModelToolState {
	/** Current active model as "provider/id". */
	currentModel?: string;
	/** All available models as "provider/id". */
	available: string[];
	/** Known role ids (default, smol, slow, vision, plan, designer, commit, task, advisor, …). */
	roles: string[];
}

export interface SetModelParams {
	/** Model id, "provider/id", or a role name to switch to that role's model. */
	model: string;
	/** Optional role to persist the assignment under (settings.setModelRole). */
	role?: string;
	/** Whether to persist the switch to settings (default false = session-scoped). */
	persist?: boolean;
}

export interface SetModelResult {
	/** Applied model as "provider/id". */
	applied: string;
	/** Role the model was assigned to, if any. */
	role?: string;
	/** Whether the assignment was persisted to settings. */
	persisted: boolean;
	/** Whether the switch takes effect on the next turn (context preserved). */
	nextTurn: boolean;
}

/** Fast-mode state exposed to the set_fast tool. */
export interface FastModeToolState {
	/** Whether fast mode is enabled as a setting (any scoped/unscoped tier). */
	enabled: boolean;
	/** Whether fast mode is actually active for the current model's provider. */
	active: boolean;
	/** The configured service tier, if any. */
	serviceTier?: string;
	/** Current active model as "provider/id". */
	model?: string;
}

/** Advisor state exposed to the advisor tool. */
export interface AdvisorToolState {
	/** Whether the advisor.enabled setting is set. */
	configured: boolean;
	/** Whether an advisor agent is actually running. */
	active: boolean;
	/** Formatted status line (from formatAdvisorStatus). */
	status: string;
	/** Advisor transcript as text, or null when inactive. */
	history: string | null;
}

/** Handoff state exposed to the handoff tool. */
export interface HandoffToolState {
	/** Whether a handoff generation is already in progress. */
	isGenerating: boolean;
	/** Count of user/assistant messages in the session (minimum for handoff). */
	messageCount: number;
	/** Text of the most recent visible handoff message, if any. */
	lastHandoffText?: string;
}

export interface HandoffToolResult {
	document: string;
	savedPath?: string;
}

/** Session context for tool factories */
export interface ToolSession {
	/** Current working directory */
	cwd: string;
	/** Whether UI is available */
	hasUI: boolean;
	/** Skip Python kernel availability check and warmup */
	skipPythonPreflight?: boolean;
	/** Pre-loaded context files (AGENTS.md, etc) */
	contextFiles?: ContextFileEntry[];
	/** Pre-loaded workspace tree (forwarded to subagents to skip re-scanning) */
	workspaceTree?: WorkspaceTree;
	/** Pre-loaded skills */
	skills?: Skill[];
	/** Pre-loaded prompt templates */
	promptTemplates?: PromptTemplate[];
	/** Whether LSP integrations are enabled */
	enableLsp?: boolean;
	/** Whether an edit-capable tool is available in this session (controls hashline output) */
	hasEditTool?: boolean;
	/** Event bus for tool/extension communication */
	eventBus?: EventBus;
	/** Output schema for structured completion (subagents) */
	outputSchema?: unknown;
	/** Whether to include the yield tool by default */
	requireYieldTool?: boolean;
	/** Task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	/** Get shared eval executor session ID. Subagents inherit this to share JS/Python state. */
	getEvalSessionId?: () => string | null;
	/** Get session file */
	getSessionFile: () => string | null;
	/** Get eval kernel owner ID for session-scoped retained-kernel cleanup. */
	getEvalKernelOwnerId?: () => string | null;
	/** Reject new eval (python or js) work once session disposal has started. */
	assertEvalExecutionAllowed?: () => void;
	/** Track tool-owned eval work so session disposal can await/abort it like direct session eval runs. */
	trackEvalExecution?<T>(execution: Promise<T>, abortController: AbortController): Promise<T>;
	/** Get session ID */
	getSessionId?: () => string | null;
	/** Get Hindsight runtime state for this agent session. */
	getHindsightSessionState?: () => HindsightSessionState | undefined;
	/** Get current context usage (window size, used tokens, percent) for this session. */
	getContextUsage?: () => ContextUsage | undefined;
	/** Get current model state (active model, available models, known roles) for the set_model tool. */
	getModelState?: () => ModelToolState | undefined;
	/** Apply a model switch. Resolves role names and model ids, validates, and applies (session-scoped or persisted). */
	setModel?: (params: SetModelParams) => Promise<SetModelResult>;
	/** Get fast-mode state: configured setting + whether it is actually active for the current model. */
	getFastModeState?: () => FastModeToolState | undefined;
	/** Enable/disable fast mode (priority service tier). */
	setFastMode?: (enabled: boolean) => void;
	/** Get advisor state: setting + runtime active + status text. Pass `history: true` to also render the transcript (expensive). */
	getAdvisorState?: (options?: { compact?: boolean; history?: boolean }) => AdvisorToolState | undefined;
	/** Enable/disable the advisor runtime. Returns the new active state. */
	setAdvisorEnabled?: (enabled: boolean) => boolean;
	/** Get handoff state: generating flag, message count, last handoff text. */
	getHandoffState?: () => HandoffToolState | undefined;
	/** Execute a session handoff (destructive: new session, resets the agent). */
	handoff?: (
		customInstructions: string,
		options?: { autoTriggered?: boolean; signal?: AbortSignal },
	) => Promise<HandoffToolResult | undefined>;
	/** Get Mnemopi runtime state for this agent session. */
	getMnemopiSessionState?: () => MnemopiSessionState | undefined;
	/** Agent identity used for IRC routing. Returns the registry id (e.g. "Main", "AuthLoader"). */
	getAgentId?: () => string | null;
	/** Look up a registered tool by name (used by the eval js backend's tool bridge). */
	getToolByName?: (name: string) => AgentTool | undefined;
	/** Agent registry for IRC routing across live sessions. */
	agentRegistry?: AgentRegistry;
	/** Get artifacts directory for artifact:// URLs */
	getArtifactsDir?: () => string | null;
	/** Get the ArtifactManager backing this session (shared across parent + subagents). */
	getArtifactManager?: () => ArtifactManager | null;
	/** Allocate a new artifact path and ID for session-scoped truncated output. */
	allocateOutputArtifact?: (toolType: string) => Promise<{ id?: string; path?: string }>;
	/** Get session spawns */
	getSessionSpawns: () => string | null;
	/** Get resolved model string if explicitly set for this session */
	getModelString?: () => string | undefined;
	/** Get the current session model string, regardless of how it was chosen */
	getActiveModelString?: () => string | undefined;
	/** Whether the active model can see images (vision-capable). Undefined when unknown. */
	supportsVision?: () => boolean | undefined;
	/** Auth storage for passing to subagents (avoids re-discovery) */
	authStorage?: import("../session/auth-storage").AuthStorage;
	/** Model registry for passing to subagents (avoids re-discovery) */
	modelRegistry?: import("../config/model-registry").ModelRegistry;
	/** Agent output manager for unique agent:// IDs across task invocations */
	agentOutputManager?: AgentOutputManager;
	/** MCP manager visible to subagents without relying on the process-global singleton. */
	mcpManager?: MCPManager;
	/** Local protocol root to propagate to nested subagents and eval-created agents. */
	localProtocolOptions?: LocalProtocolOptions;
	/** Settings instance for passing to subagents */
	settings: Settings;
	/** Plan mode state (if active) */
	getPlanModeState?: () => PlanModeState | undefined;
	/** Goal mode state (if active or paused) */
	getGoalModeState?: () => GoalModeState | undefined;
	/** Goal runtime for the active agent session. */
	getGoalRuntime?: () => GoalRuntime | undefined;
	/** Get cumulative session usage statistics (input/output tokens, cost). */
	getUsageStatistics?: () => import("../session/session-manager").UsageStatistics;
	/** Current per-turn token budget {total, spent, hard} for the eval `budget` helper. */
	getTurnBudget?: () => { total: number | null; spent: number; hard: boolean };
	/** Record output tokens consumed by an eval-spawned subagent toward the current turn budget. */
	recordEvalSubagentUsage?: (output: number) => void;
	/** Bridge to the connected client (e.g. ACP editor host). Tools should route fs/terminal/permission requests through this when available. */
	getClientBridge?: () => ClientBridge | undefined;
	/** Get compact conversation context for subagents (excludes tool results, system prompts) */
	getCompactContext?: () => string;
	/** Get cached todo phases for this session. */
	getTodoPhases?: () => TodoPhase[];
	/** Replace cached todo phases for this session. */
	setTodoPhases?: (phases: TodoPhase[]) => void;
	/** Whether MCP tool discovery is active for this session. */
	isMCPDiscoveryEnabled?: () => boolean;
	/** Get MCP tools activated by prior search_tool_bm25 calls. */
	getSelectedMCPToolNames?: () => string[];
	/** Merge MCP tool selections into the active session tool set. */
	activateDiscoveredMCPTools?: (toolNames: string[]) => Promise<string[]>;
	// ── Generic tool discovery (unified — covers built-in + MCP + extension) ──
	/** Whether any form of tool discovery is active (tools.discoveryMode !== "off" or mcp.discoveryMode). */
	isToolDiscoveryEnabled?: () => boolean;
	/** Get all hidden-but-discoverable tools for search_tool_bm25 prompts. */
	getDiscoverableTools?: (filter?: {
		source?: import("../tool-discovery/tool-index").DiscoverableToolSource;
	}) => DiscoverableTool[];
	/** Get the cached generic discoverable search index. */
	getDiscoverableToolSearchIndex?: () => DiscoverableToolSearchIndex;
	/** Get tool names activated by prior search_tool_bm25 calls (all sources). */
	getSelectedDiscoveredToolNames?: () => string[];
	/** Merge tool selections into the active session tool set. */
	activateDiscoveredTools?: (toolNames: string[]) => Promise<string[]>;
	/** Send a custom message into the session's conversation (e.g. a steer message from a tool). */
	sendCustomMessage?: (
		message: { customType: string; content: unknown; display?: boolean; details?: unknown; attribution?: string },
		options?: { deliverAs?: "steer" | "followUp" | "nextTurn"; triggerTurn?: boolean },
	) => Promise<void>;
	/** The tool-choice queue used to force forthcoming tool invocations and carry invocation handlers. */
	getToolChoiceQueue?(): ToolChoiceQueue;
	/** Build a model-provider-specific ToolChoice that targets the named tool, or undefined if unsupported. */
	buildToolChoice?(toolName: string): ToolChoice | undefined;
	/** Steer a hidden custom message into the conversation (e.g. a preview reminder). */
	steer?(message: { customType: string; content: string; details?: unknown }): void;
	/** Peek the currently in-flight tool-choice queue directive's invocation handler. Used by the `resolve` tool to dispatch to the pending action. */
	peekQueueInvoker?(): ((input: unknown) => Promise<unknown> | unknown) | undefined;
	/** Peek the long-lived "standing" resolve handler registered by a mode (e.g. plan mode).
	 *  Consulted by the `resolve` tool as a fallback when no queue invoker is in flight,
	 *  letting modes accept `resolve` invocations without forcing the tool choice every turn. */
	peekStandingResolveHandler?(): ((input: unknown) => Promise<unknown> | unknown) | undefined;
	/** Register or clear the standing resolve handler. Passing `null` clears it. */
	setStandingResolveHandler?(handler: ((input: unknown) => Promise<unknown> | unknown) | null): void;
	/** Get active checkpoint state if any. */
	getCheckpointState?: () => CheckpointState | undefined;
	/** Set or clear active checkpoint state. */
	setCheckpointState?: (state: CheckpointState | null) => void;
	/** Session manager backing this session */
	sessionManager?: import("../session/session-manager").SessionManager;
	/** Checkpoint coordinator for this session */
	checkpointCoordinator?: import("../checkpoint/session-checkpoint-coordinator").SessionCheckpointCoordinator;
	/** Git checkpoint service for this session */
	gitCheckpointService?: import("@aryee337/aery-core/checkpoint").GitCheckpointService;
	/** Progressive cross-session memory coordinator */
	progressiveMemoryCoordinator?: import("../memory/progressive-memory-coordinator").ProgressiveMemoryCoordinator;

	/** Per-session snapshot store of file contents as last shown to the model
	 *  by `read`/`search`. Used by hashline anchor-stale recovery to
	 *  reconstruct the version the model authored anchors against when the
	 *  file changed out-of-band. Lazily initialized by `getFileSnapshotStore`. */
	fileSnapshotStore?: InMemorySnapshotStore;

	/** Per-session log of unresolved git merge conflict regions surfaced by
	 *  `read`. Each entry gets a stable id N referenced by `write conflict://N`
	 *  to splice the recorded region with replacement content. Lazily initialized
	 *  by `getConflictHistory`. */
	conflictHistory?: import("./conflict-detect").ConflictHistory;

	/** Per-session ledger of post-edit LSP diagnostics already surfaced to the
	 *  model for each file. Lazily initialized by `getDiagnosticsLedger`. */
	diagnosticsLedger?: import("../lsp/diagnostics-ledger").DiagnosticsLedger;

	/** Queue a hidden message to be injected at the next agent turn. */
	queueDeferredMessage?(message: CustomMessage): void;
	/** Get the active OpenTelemetry config so subagent dispatch can forward
	 *  the parent's tracer/hooks with the subagent's own identity stamped. */
	getTelemetry?: () => AgentTelemetryConfig | undefined;
	/** Start a new session (clears messages). Returns false if cancelled by hook. */
	newSession?: (options?: { parentSession?: string; drop?: boolean }) => Promise<boolean>;
	/** Fork the current session, optionally into a target directory. */
	fork?: (options?: {
		targetCwd?: string;
		title?: string;
		messageIndex?: number;
	}) => Promise<boolean | { oldSessionFile: string; newSessionFile: string; newSessionId: string; newCwd: string }>;
	/** Retry the last failed assistant turn. */
	retry?: () => Promise<boolean>;
	/** Drop heavy content from context (mode: elide|images|thinking). */
	shake?: (mode: ShakeMode, opts?: { signal?: AbortSignal }) => Promise<ShakeResult | undefined>;
	/** Sweep ephemeral live_eye images from history (kept: newest glance only semantics live in the session). */
	/** Sweep ephemeral live_eye images from history (kept: newest glance only semantics live in the session). */
	dropLiveEyeImages?: () => Promise<number>;
	/** Sweep superseded live-verify frames from history (newest verify frame only). */
	dropLiveVerifyImages?: () => Promise<number>;
	/** Sweep superseded live-watch OCR steers (keep ~latest watch read only). */
	dropLiveWatchImages?: () => Promise<number>;
	/** Export session to HTML. Returns output path. */
	exportToHtml?: (outputPath?: string) => Promise<string>;
	/** Get the autonomous execution runtime for this session. */
	getAutonomousRuntime?: () => AutonomousRuntime;
	/** Set plan mode state. */
	setPlanModeState?: (state: PlanModeState | undefined) => void;
	/** Set a display name for the current session. */
	setSessionName?: (name: string, source?: "auto" | "user") => Promise<boolean>;
	/** Drop the current session and start a new one. */
	dropSession?: () => Promise<boolean>;
	/** Commit the current session record for later resume. */
	commitSession?: () => Promise<void>;
	/** Resume a different session by id/file-prefix. Returns the target session id, or an error plus candidate session summaries when no match. */
	resumeSession?: (sessionArg: string) => Promise<
		| { ok: true; sessionId: string; title?: string; cwd?: string }
		| {
				ok: false;
				error: string;
				candidates?: Array<{ id: string; title?: string; cwd?: string; modified?: string }>;
		  }
	>;
	/** List sessions available for resume (id, title, cwd, modified). */
	listResumableSessions?: () => Promise<Array<{ id: string; title?: string; cwd?: string; modified?: string }>>;
	/** Move the current session to a different working directory. */
	moveSession?: (newCwd: string) => Promise<{ ok: boolean; error?: string }>;
	/** Reload plugin/registry state (slash commands, hooks, tools, agents, MCP). Mirrors the ACP session reload. */
	reloadPlugins?: () => Promise<{ ok: boolean; error?: string }>;
	/** Get the current session display name, if any. */
	getSessionName?: () => string | undefined;
	/** Force the next turn to use the named tool (used by /force). */
	setForcedToolChoice?: (toolName: string) => void;
	/** Copy text to the system clipboard. Returns a description of what was copied, or undefined when unavailable. */
	copyToClipboard?: (mode: "last" | "code" | "all" | "cmd") => Promise<{ ok: boolean; text?: string; error?: string }>;
	/** Run an ephemeral side-channel model completion (used by /btw and /omfg). Returns the reply text. */
	runEphemeralTurn?: (prompt: string) => Promise<{ ok: boolean; reply?: string; error?: string }>;
	/** Forge a TTSR rule from a complaint. Returns whether a rule was created and its name. */
	forgeTtsrRule?: (complaint: string) => Promise<{ ok: boolean; ruleName?: string; error?: string }>;
	/** Set browser display mode (headless/visible/toggle). */
	setBrowserMode?: (mode: string) => Promise<{ ok: boolean; mode?: string; error?: string }>;
	/** Get the absolute agent config directory (rule files live under <agentDir>/rules). */
	getAgentDir?: () => string | undefined;
	/** Trigger a scheduled run immediately. */
	triggerSchedule?: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
	/** Execute a slash command by line (e.g. "/commit", "/review", "/eval-stats"). */
	executeSlashCommand?: (commandLine: string) => Promise<{ ok: boolean; output?: string; error?: string }>;
	runRefine?: (params: {
		action: "run" | "rollback";
		global?: boolean;
		resultId?: string;
		instructions?: string;
	}) => Promise<{
		ok: boolean;
		message?: string;
		error?: string;
	}>;
	/** Start autonomous work with an objective (backs /tan and /ferment). Returns the resulting state id. */
	startAutonomousWork?: (objective: string) => Promise<{ ok: boolean; stateId?: string; error?: string }>;
}

export type ToolFactory = (session: ToolSession) => Tool | null | Promise<Tool | null>;

export type BuiltinToolLoadMode = "essential" | "discoverable";

/** Default essential tool names when tools.essentialOverride is empty. */
export const DEFAULT_ESSENTIAL_TOOL_NAMES: readonly string[] = [
	"read",
	"edit",
	"write",
	"search",
	"find",
	"bash",
	"todo_write",
	"ask_question",
	"enter_plan_mode",
	"exit_plan_mode",
	"task",
	"invoke_subagent",
	"run_workflow",
	"search_web",
	"search_tool_bm25",
	"ast_grep",
	"ast_edit",
	"desktop_control",
	"browser",
	"render_widget",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
] as const;

/**
 * Resolve the active essential built-in tool names from settings.
 * Returns `tools.essentialOverride` if non-empty (filtered to known built-ins),
 * otherwise `DEFAULT_ESSENTIAL_TOOL_NAMES`.
 */
export function computeEssentialBuiltinNames(settings: Settings): string[] {
	const override = settings.get("tools.essentialOverride") ?? [];
	const cleaned = override.map(name => name.trim()).filter(Boolean);
	if (cleaned.length > 0) {
		return cleaned.filter(name => name in BUILTIN_TOOLS);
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

/**
 * Public callable factory map. External callers may invoke `BUILTIN_TOOLS.read(session)` or
 * `BUILTIN_TOOLS[name](session)` to construct a tool directly.
 */
export const BUILTIN_TOOLS: Record<string, ToolFactory> = {
	read: s => new ReadTool(s),
	read_file: s => new ReadFileTool(s),
	bash: s => new BashTool(s),
	run_command: s => new RunCommandTool(s),
	edit: s => new EditTool(s),
	edit_file: s => new EditFileTool(s),
	ast_grep: s => new AstGrepTool(s),
	ast_edit: s => new AstEditTool(s),
	render_mermaid: s => new RenderMermaidTool(s),
	ask: AskTool.createIf,
	debug: DebugTool.createIf,
	eval: s => new EvalTool(s),
	ssh: loadSshTool,
	github: GithubTool.createIf,
	find: s => new FindTool(s),
	search: s => new SearchTool(s),
	lsp: LspTool.createIf,
	graph: () => new GraphTool(),
	inspect_image: s => new InspectImageTool(s),
	read_doc: s => new ReadDocTool(s),
	browser: s => new BrowserTool(s),
	vault: () => new VaultTool(),
	owner_memory: () => new OwnerMemoryTool(),
	proactivity_watch: () => new ProactivityWatchTool(),
	procedure_skills: () => new ProcedureSkillsTool(),
	personal_apps: () => new PersonalAppsTool(),
	gmail: s => new GmailTool(s),
	linkedin: s => new LinkedInTool(s),
	run_workflow: s => new RunWorkflowTool(s),
	whatsapp: s => new WhatsAppTool(s),
	checkpoint: CheckpointTool.createIf,
	rewind: RewindTool.createIf,
	grind: s => new GrindTool(s),
	task: s => TaskTool.create(s),
	job: JobTool.createIf,
	irc: IrcTool.createIf,
	todo_write: s => new TodoWriteTool(s),
	context: s => new ContextUsageTool(s),
	search_tool_bm25: SearchToolBm25Tool.createIf,
	conversation_search: ConversationSearchTool.createIf,
	web_search: s => new WebSearchTool(s),
	search_web: s => new SearchWebTool(s),
	write: s => new WriteTool(s),
	write_file: s => new WriteFileTool(s),
	memory_edit: MemoryEditTool.createIf,
	retain: MemoryRetainTool.createIf,
	recall: LegacyRecallTool.createIf,
	reflect: MemoryReflectTool.createIf,
	memory_link: MemoryLinkTool.createIf,
	memory_related: MemoryRelatedTool.createIf,
	memory_recall: MemoryRecallTool.createIf,
	memory_search: MemorySearchTool.createIf,
	schedule: ScheduleTool.createIf,
	send_input: SendInputTool.createIf,
	terminal_pane: TerminalPaneTool.createIf,
	desktop_control: DesktopControlTool.createIf,
	computer_use_teach: ComputerUseTeachTool.createIf,
	quick_launcher: QuickLauncherTool.createIf,
	fast_file_search: () => new FastFileSearchTool(),
	microvm_sandbox: MicrovmSandboxTool.createIf,
	desktop_emergency_stop: DesktopEmergencyStopTool.createIf,
	scheduled_task_watcher: ScheduledTaskWatcherTool.createIf,
	app_bridge: AppBridgeTool.createIf,
	take_screenshot: TakeScreenshotTool.createIf,
	click_at: ClickAtTool.createIf,
	move_cursor: MoveCursorTool.createIf,
	type_text: TypeTextTool.createIf,
	press_key: PressKeyTool.createIf,
	drag_and_drop_at: DragAndDropAtTool.createIf,
	scroll_at: ScrollAtTool.createIf,
	clipboard_get: ClipboardGetTool.createIf,
	clipboard_set: ClipboardSetTool.createIf,
	display_info: DisplayInfoTool.createIf,
	list_apps: ListAppsTool.createIf,
	close_app: CloseAppTool.createIf,
	gemini_computer_use: GeminiComputerUseTool.createIf,
	computer_use: createAliasTool("computer_use", GeminiComputerUseTool.createIf),
	desktop_accessibility: DesktopAccessibilityTool.createIf,
	agent_desktop: createAliasTool("agent_desktop", DesktopAccessibilityTool.createIf),
	desktop_tree: createAliasTool("desktop_tree", DesktopAccessibilityTool.createIf),
	voice_control: VoiceControlTool.createIf,
	camera_control: CameraControlTool.createIf,
	search_context: SearchContextTool.createIf,
	shadow_watch: ShadowWatchTool.createIf,
	task_create: () => new TaskCreateTool(),
	task_update: () => new TaskUpdateTool(),
	task_stop: () => new TaskStopTool(),
	bash_output: BashOutputTool.createIf,
	task_get: () => new TaskGetTool(),
	task_list: () => new TaskListTool(),
	enter_plan_mode: s => new EnterPlanModeTool(s),
	exit_plan_mode: s => new ExitPlanModeTool(s),
	enter_worktree: s => new EnterWorktreeTool(s),
	exit_worktree: s => new ExitWorktreeTool(s),
	pr_review: s => new PrReviewTool(s),
	set_model: s => new SetModelTool(s),
	set_fast: s => new SetFastTool(s),
	advisor: s => new AdvisorTool(s),
	battle_solve: s => new BattleTool(s),
	manage_task: () => new ManageTaskTool(),
	ask_question: s => new AskQuestionTool(s),
	manage_subagents: () => new ManageSubagentsTool(),
	define_subagent: s => new DefineSubagentTool(s),
	invoke_subagent: s => new InvokeSubagentTool(s),
	send_message: s => new SendMessageTool(s),
	call_external_agent: s => new CallExternalAgentTool(s),
	external_apps: s => new ExternalAppsTool(s),
	best_of_n: () => new BestOfNTool(),
	multi_prompt_review: () => new MultiPromptReviewTool(),
	explore: s => new ExploreTool(s),
	daemon: s => new DaemonTool(s),
	daemon_control: s => new DaemonControlTool(s),
	handoff: s => new HandoffTool(s),
	...Object.fromEntries(
		exaTools.map(tool => [
			tool.name,
			(s: ToolSession) => CustomToolAdapter.wrap(tool, () => ({ cwd: s.cwd }) as any),
		]),
	),
	// AI-autonomous tools (convert slash commands to agent-callable tools)
	ai_show_model: s => new ShowModelTool(s),
	ai_show_usage: s => new ShowUsageTool(s),
	ai_show_tools: s => new ShowToolsTool(s),
	ai_show_session: s => new ShowSessionTool(s),
	ai_list_artifacts: s => new ListArtifactsTool(s),
	ai_switch_model: s => new SwitchModelTool(s),
	ai_toggle_fast: s => new ToggleFastTool(s),
	ai_toggle_plan: s => new TogglePlanTool(s),
	ai_toggle_advisor: s => new ToggleAdvisorTool(s),
	ai_retry_turn: s => new RetryTurnTool(s),
	ai_shake_context: s => new ShakeContextTool(s),
	ai_fork_session: s => new ForkSessionTool(s),
	ai_rename_session: s => new RenameSessionTool(s),
	ai_toggle_vim: () => new ToggleVimTool(),
	ai_marketplace: s => new MarketplaceTool(s),
	ai_btw: s => new BtwTool(s),
	ai_auto_research: () => new AutoResearchTool(),
	// New AI-autonomous tools
	ai_show_goal: s => new ShowGoalTool(s),
	ai_list_cron: s => new ListCronTool(s),
	ai_list_mcp: s => new ListMcpTool(s),
	ai_list_plugins: s => new ListPluginsTool(s),
	ai_list_schedule: s => new ListScheduleTool(s),
	ai_goal: s => new GoalModeTool(s),
	ai_autonomous: s => new AutonomousModeTool(s),
	ai_loop: () => new LoopModeTool(),
	ai_cron_manage: s => new CronManageTool(s),
	ai_mcp_manage: s => new McpManageTool(s),
	ai_plugin_manage: s => new PluginManageTool(s),
	ai_refine: s => new RefineTool(s),
	ai_force_tool: s => new ForceToolTool(s),
	ai_review: s => new ReviewTool(s),
	ai_green: s => new GreenTool(s),
	ai_commit: s => new CommitTool(s),
	ai_commit_push_pr: s => new CommitPushPrTool(s),
	ai_diff: s => new DiffTool(s),
	ai_autoresearch_cmd: s => new AutoresearchCmdTool(s),
	ai_thinking_steps: s => new ThinkingStepsTool(s),
	ai_eval_stats: s => new EvalStatsTool(s),
	ai_execute_slash: s => new ExecuteSlashTool(s),
	ai_tan: s => new TanTool(s),
	ai_omfg: s => new OmfgTool(s),
	ai_ferment: s => new FermentTool(s),
	ai_export_dump: s => new ExportDumpTool(s),
	ai_copy: s => new CopyTool(s),
	ai_schedule_manage: s => new ScheduleManageTool(s),
	ai_swarm_watch: () => new SwarmWatchTool(),
	render_widget: s => new RenderWidgetTool(s),
	colab: s => new ColabTool(s),
	call_mcp_tool: s => new CallMcpTool(s),
	list_resources: s => new ListMcpResourcesTool(s),
	read_resource: s => new ReadMcpResourceTool(s),
	swarm: s => new SwarmTool(s),
	post_message: s => new PostMessageTool(s),
	read_board: s => new ReadBoardTool(s),
	swarm_wait: s => new SwarmWaitTool(s),
	ai_browser: s => new BrowserModeTool(s),
	ai_ssh: s => new SSHManageTool(s),
	ai_connect: s => new ConnectTool(s),
	ai_changelog: s => new ChangelogTool(s),
};

export const HIDDEN_TOOLS: Record<string, ToolFactory> = {
	yield: s => new YieldTool(s),
	report_finding: () => reportFindingTool,
	report_tool_issue: s => createReportToolIssueTool(s),
	resolve: s => new ResolveTool(s),
	goal: s => new GoalTool(s),
};

export type ToolName = keyof typeof BUILTIN_TOOLS;

/**
 * Create tools from BUILTIN_TOOLS registry.
 */
export async function createTools(session: ToolSession, toolNames?: string[]): Promise<Tool[]> {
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
	// Eval tool is enabled if EITHER backend is reachable. We only need to know
	// whether python is reachable when JS is disabled — otherwise allowEval is
	// already true and the python-availability check can be deferred to first
	// invocation of the python backend (already handled inside the executor).
	let pythonAvailable = true;
	if (
		!skipPythonPreflight &&
		allowPython &&
		!allowJs &&
		(requestedTools === undefined || requestedTools.includes("eval"))
	) {
		const availability = await logger.time("createTools:pythonCheck", checkPythonKernelAvailability, session.cwd);
		pythonAvailable = availability.ok;
		if (!availability.ok) {
			logger.warn("Python kernel unavailable and JS backend disabled; eval will be unavailable", {
				reason: availability.reason,
			});
		}
	}

	const effectivePythonAllowed = allowPython && pythonAvailable;
	// Eval is exposed whenever any backend is reachable. The python backend may
	// be unreachable, in which case eval dispatches exclusively to js.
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
	// Resolve effective tool discovery mode.
	// tools.discoveryMode takes precedence; mcp.discoveryMode is a back-compat alias for "mcp-only".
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
		// "auto" or "all"
		effectiveDiscoveryMode = "all";
	}
	const discoveryActive = effectiveDiscoveryMode !== "off";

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
		// search_tool_bm25 is allowed when either legacy mcp.discoveryMode or new tools.discoveryMode is active.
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

	const filteredRequestedTools = requestedTools?.filter(name => name in allTools && isToolAllowed(name));
	const baseEntries =
		filteredRequestedTools !== undefined
			? filteredRequestedTools.filter(name => name !== "resolve").map(name => [name, allTools[name]] as const)
			: [
					...Object.entries(BUILTIN_TOOLS)
						.filter(([name]) => isToolAllowed(name))
						.map(([name, factory]) => [name, factory] as const),
					...(includeYield ? ([["yield", HIDDEN_TOOLS.yield]] as const) : []),
					...(goalModeActive ? ([["goal", HIDDEN_TOOLS.goal]] as const) : []),
				];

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

	// Auto-inject report_tool_issue when autoqa is enabled (env or setting).
	// Injected unconditionally into every agent, regardless of requested tool list.
	const autoQA = isAutoQaEnabled(session.settings);
	if (autoQA && !tools.some(t => t.name === "report_tool_issue")) {
		// Build the enum from tools we just constructed via BUILTIN_TOOLS / HIDDEN_TOOLS.
		// Extension overrides (e.g. a user's custom `bash`) get added later by
		// other code paths, so they're absent here — exactly what we want; MCP /
		// extension tools never end up in the report enum.
		const activeBuiltinNames = tools
			.map(t => t.name)
			.filter(name => (name in BUILTIN_TOOLS || name in HIDDEN_TOOLS) && name !== "report_tool_issue");
		const qaTool = createReportToolIssueTool(session, activeBuiltinNames);
		if (qaTool) {
			tools.push(wrapToolWithMetaNotice(qaTool));
		}
	}

	return tools;
}
