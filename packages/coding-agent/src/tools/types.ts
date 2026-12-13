import type { ToolChoice } from "@aryee337/aery-ai";
import type { AgentTelemetryConfig, AgentTool } from "@aryee337/aery-core";
import type { InMemorySnapshotStore } from "@aryee337/hashline";
import type { AutonomousRuntime } from "../autonomous";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import type { ContextUsage } from "../extensibility/extensions/types";
import type { Skill } from "../extensibility/skills";
import type { GoalModeState, GoalRuntime } from "../goals";
import type { HindsightSessionState } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import type { MCPManager } from "../mcp";
import type { MnemopiSessionState } from "../mnemopi/state";
import type { PlanModeState } from "../plan-mode/state";
import type { AgentRegistry } from "../registry/agent-registry";
import type { ArtifactManager } from "../session/artifacts";
import type { ClientBridge } from "../session/client-bridge";
import type { CustomMessage } from "../session/messages";
import type { ShakeMode, ShakeResult } from "../session/shake-types";
import type { ToolChoiceQueue } from "../session/tool-choice-queue";
import type { AgentOutputManager } from "../task/output-manager";
import type { DiscoverableTool, DiscoverableToolSearchIndex, DiscoverableToolSource } from "../tool-discovery/tool-index";
import type { EventBus } from "../utils/event-bus";
import type { WorkspaceTree } from "../workspace-tree";
import type { CheckpointState } from "./checkpoint";
import type { TodoPhase } from "./todo-write";

/** Tool type (AgentTool from aery-core) */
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
	/** Known role ids (default, smol, slow, vision, plan, designer, commit, task, advisor, ...). */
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
	/** Whether any form of tool discovery is active (tools.discoveryMode !== "off" or mcp.discoveryMode). */
	isToolDiscoveryEnabled?: () => boolean;
	/** Get all hidden-but-discoverable tools for search_tool_bm25 prompts. */
	getDiscoverableTools?: (filter?: { source?: DiscoverableToolSource }) => DiscoverableTool[];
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
	/** Peek the long-lived "standing" resolve handler registered by a mode (e.g. plan mode). */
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
	fileSnapshotStore?: InMemorySnapshotStore;
	conflictHistory?: import("./conflict-detect").ConflictHistory;
	diagnosticsLedger?: import("../lsp/diagnostics-ledger").DiagnosticsLedger;
	queueDeferredMessage?(message: CustomMessage): void;
	getTelemetry?: () => AgentTelemetryConfig | undefined;
	newSession?: (options?: { parentSession?: string; drop?: boolean }) => Promise<boolean>;
	fork?: (options?: {
		targetCwd?: string;
		title?: string;
		messageIndex?: number;
	}) => Promise<boolean | { oldSessionFile: string; newSessionFile: string; newSessionId: string; newCwd: string }>;
	retry?: () => Promise<boolean>;
	shake?: (mode: ShakeMode, opts?: { signal?: AbortSignal }) => Promise<ShakeResult | undefined>;
	dropLiveEyeImages?: () => Promise<number>;
	dropLiveVerifyImages?: () => Promise<number>;
	dropLiveWatchImages?: () => Promise<number>;
	exportToHtml?: (outputPath?: string) => Promise<string>;
	getAutonomousRuntime?: () => AutonomousRuntime;
	setPlanModeState?: (state: PlanModeState | undefined) => void;
	setSessionName?: (name: string, source?: "auto" | "user") => Promise<boolean>;
	dropSession?: () => Promise<boolean>;
	commitSession?: () => Promise<void>;
	resumeSession?: (sessionArg: string) => Promise<
		| { ok: true; sessionId: string; title?: string; cwd?: string }
		| {
				ok: false;
				error: string;
				candidates?: Array<{ id: string; title?: string; cwd?: string; modified?: string }>;
		  }
	>;
	listResumableSessions?: () => Promise<Array<{ id: string; title?: string; cwd?: string; modified?: string }>>;
	moveSession?: (newCwd: string) => Promise<{ ok: boolean; error?: string }>;
	reloadPlugins?: () => Promise<{ ok: boolean; error?: string }>;
	getSessionName?: () => string | undefined;
	setForcedToolChoice?: (toolName: string) => void;
	copyToClipboard?: (mode: "last" | "code" | "all" | "cmd") => Promise<{ ok: boolean; text?: string; error?: string }>;
	runEphemeralTurn?: (prompt: string) => Promise<{ ok: boolean; reply?: string; error?: string }>;
	forgeTtsrRule?: (complaint: string) => Promise<{ ok: boolean; ruleName?: string; error?: string }>;
	setBrowserMode?: (mode: string) => Promise<{ ok: boolean; mode?: string; error?: string }>;
	getAgentDir?: () => string | undefined;
	triggerSchedule?: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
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
	startAutonomousWork?: (objective: string) => Promise<{ ok: boolean; stateId?: string; error?: string }>;
}

export type ToolFactory = (session: ToolSession) => Tool | null | Promise<Tool | null>;

export type BuiltinToolLoadMode = "essential" | "discoverable";

export interface LazyBuiltinToolLoader {
	name: string;
	descriptor: DiscoverableTool;
	load: () => Promise<Tool | null>;
}
