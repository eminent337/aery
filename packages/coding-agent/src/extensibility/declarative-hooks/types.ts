/**
 * Declarative Lifecycle Hooks Types.
 *
 * Modeled after Google Antigravity (agy) hooks.json specification.
 * Allows repository and global hooks to execute commands at key agent lifecycle stages.
 */

export interface HookHandlerConfig {
	type?: "command";
	/** Shell command or script path to execute */
	command: string;
	/** Timeout in seconds (default: 15) */
	timeout?: number;
}

export interface GroupedHookConfig {
	/** Tool name matcher pattern (e.g. "bash", "run_command", "edit*", "*") */
	matcher: string;
	/** List of hook handlers to execute */
	hooks: HookHandlerConfig[];
}

export interface DeclarativeHookDef {
	/** Whether this hook definition is active (default: true) */
	enabled?: boolean;
	/** Optional plugin root directory if this hook was defined by a plugin */
	pluginRoot?: string;
	/** Optional plugin identifier for persistent data namespace */
	pluginId?: string;
	/** Handlers running once on session start */
	SessionStart?: HookHandlerConfig[];
	/** Handlers running once on session disposal */
	SessionEnd?: HookHandlerConfig[];
	/** Handlers running right before a user prompt is submitted to the model */
	UserPromptSubmit?: HookHandlerConfig[];
	/** Handlers running before a tool executes; non-zero exit aborts tool */
	PreToolUse?: GroupedHookConfig[];
	/** Handlers running after a tool executes */
	PostToolUse?: GroupedHookConfig[];
	/** Handlers running when a tool throws or fails */
	PostToolUseFailure?: GroupedHookConfig[];
	/** Handlers running before context compaction runs */
	PreCompact?: HookHandlerConfig[];
	/** Handlers running after context compaction finishes */
	PostCompact?: HookHandlerConfig[];
	/** Handlers running when a subagent starts */
	SubagentStart?: HookHandlerConfig[];
	/** Handlers running when a subagent completes */
	SubagentStop?: HookHandlerConfig[];
	/** Handlers running when an isolated git worktree is created/entered */
	WorktreeCreate?: HookHandlerConfig[];
	/** Handlers running when an isolated git worktree is exited/removed */
	WorktreeRemove?: HookHandlerConfig[];
	/** Handlers running before model invocation */
	PreInvocation?: HookHandlerConfig[];
	/** Handlers running after turn completes */
	PostInvocation?: HookHandlerConfig[];
	/** Handlers running on session teardown */
	Stop?: HookHandlerConfig[];
}

export type DeclarativeLifecycleEvent =
	| "SessionStart"
	| "SessionEnd"
	| "UserPromptSubmit"
	| "PreCompact"
	| "PostCompact"
	| "SubagentStart"
	| "SubagentStop"
	| "WorktreeCreate"
	| "WorktreeRemove"
	| "PreInvocation"
	| "PostInvocation";

export interface LifecycleHookResult {
	allowed: boolean;
	reason?: string;
	warnings: string[];
}

export type HooksJsonFile = Record<string, DeclarativeHookDef>;

export interface HookExecResult {
	success: boolean;
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface PreToolGateResult {
	allowed: boolean;
	reason?: string;
	stdout?: string;
	stderr?: string;
}

export interface PostToolGateResult {
	warnings: string[];
	stdout?: string;
	stderr?: string;
}
