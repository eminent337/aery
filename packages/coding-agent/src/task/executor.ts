/**
 * In-process execution for subagents.
 *
 * Runs each subagent on the main thread and forwards AgentEvents for progress tracking.
 */

import * as fs from "node:fs/promises";
import path from "node:path";
import type { AgentEvent, AgentIdentity, AgentTelemetryConfig, ThinkingLevel } from "@aryee337/aery-core";
import { recordHandoff, resolveTelemetry } from "@aryee337/aery-core";
import { formatDuration, logger, prompt, untilAborted } from "@aryee337/aery-utils";
import { ModelRegistry } from "../config/model-registry";
import { resolveModelOverrideWithAuthFallback } from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import { Settings } from "../config/settings";
import { SETTINGS_SCHEMA, type SettingPath } from "../config/settings-schema";
import type { CustomTool } from "../extensibility/custom-tools/types";
import { runExtensionCompact, runExtensionSetModel } from "../extensibility/extensions/compact-handler";
import { getSessionSlashCommands } from "../extensibility/extensions/get-commands-handler";
import { buildSkillPromptMessage, type Skill } from "../extensibility/skills";
import type { HindsightSessionState } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { callTool } from "../mcp/client";
import type { MCPManager } from "../mcp/manager";
import type { MnemopiSessionState } from "../mnemopi/state";
import subagentSystemPromptTemplate from "../prompts/system/subagent-system-prompt.md" with { type: "text" };
import submitReminderTemplate from "../prompts/system/subagent-yield-reminder.md" with { type: "text" };
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { AgentRegistry } from "../registry/agent-registry";
import { createAgentSession, discoverAuthStorage } from "../sdk";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import type { ArtifactManager } from "../session/artifacts";
import type { AuthStorage } from "../session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "../session/messages";
import { SessionManager } from "../session/session-manager";
import { truncateTail } from "../session/streaming-output";
import type { ContextFileEntry } from "../tools";
import { normalizeSchema } from "../tools/jtd-to-json-schema";
import { buildOutputValidator, summarizeValidationFailure } from "../tools/output-schema-validator";

import { type ReportFindingDetails, toReviewFinding } from "../tools/review";
import { ToolAbortError } from "../tools/tool-errors";
import type { EventBus } from "../utils/event-bus";
import * as git from "../utils/git";
import { buildNamedToolChoice } from "../utils/tool-choice";
import type { WorkspaceTree } from "../workspace-tree";
import { subprocessToolRegistry } from "./subprocess-tool-registry";
import {
	type AgentDefinition,
	type AgentProgress,
	MAX_OUTPUT_BYTES,
	MAX_OUTPUT_LINES,
	type ReviewFinding,
	type SingleResult,
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	type TaskToolDetails,
} from "./types";

const MCP_CALL_TIMEOUT_MS = 60_000;

/** Agent event types to forward for progress tracking. */
const agentEventTypes = new Set<AgentEvent["type"]>([
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
]);

const isAgentEvent = (event: AgentSessionEvent): event is AgentEvent =>
	agentEventTypes.has(event.type as AgentEvent["type"]);

function normalizeModelPatterns(value: string | string[] | undefined): string[] {
	if (!value) return [];
	if (Array.isArray(value)) {
		return value.map(entry => entry.trim()).filter(Boolean);
	}
	return value
		.split(",")
		.map(entry => entry.trim())
		.filter(Boolean);
}

function renderIrcPeerRoster(selfId: string): string {
	const peers = AgentRegistry.global()
		.list()
		.filter(ref => ref.id !== selfId && (ref.status === "running" || ref.status === "idle"));
	if (peers.length === 0) return "- (no other live agents)";
	return peers.map(peer => `- \`${peer.id}\` - ${peer.displayName} (${peer.kind}, ${peer.status})`).join("\n");
}

function withAbortTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
	if (signal?.aborted) {
		return Promise.reject(new ToolAbortError());
	}

	const { promise: wrappedPromise, resolve, reject } = Promise.withResolvers<T>();
	let settled = false;
	const timeoutId = setTimeout(() => {
		if (settled) return;
		settled = true;
		reject(new Error(`MCP tool call timed out after ${timeoutMs}ms`));
	}, timeoutMs);

	const onAbort = () => {
		if (settled) return;
		settled = true;
		clearTimeout(timeoutId);
		reject(new ToolAbortError());
	};

	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true });
	}

	promise.then(resolve, reject).finally(() => {
		if (signal) signal.removeEventListener("abort", onAbort);
		clearTimeout(timeoutId);
	});

	return wrappedPromise;
}

function getReportFindingKey(value: unknown): string | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const title = typeof record.title === "string" ? record.title : null;
	const filePath = typeof record.file_path === "string" ? record.file_path : null;
	const lineStart = typeof record.line_start === "number" ? record.line_start : null;
	const lineEnd = typeof record.line_end === "number" ? record.line_end : null;
	const priority = typeof record.priority === "string" ? record.priority : null;
	if (!title || !filePath || lineStart === null || lineEnd === null) {
		return null;
	}
	return `${filePath}:${lineStart}:${lineEnd}:${priority ?? ""}:${title}`;
}

/** Options for subagent execution */
export interface ExecutorOptions {
	cwd: string;
	worktree?: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	context?: string;
	description?: string;
	index: number;
	id: string;
	modelOverride?: string | string[];
	/**
	 * Active model selector of the parent session, used as an auth-aware fallback
	 * if the resolved subagent model has no working credentials. See #985.
	 */
	parentActiveModelPattern?: string;
	thinkingLevel?: ThinkingLevel;
	outputSchema?: unknown;
	/** Parent task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	enableLsp?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	sessionFile?: string | null;
	resumeSession?: AgentSession;
	persistArtifacts?: boolean;
	artifactsDir?: string;
	/** Path to parent conversation context file */
	contextFile?: string;
	eventBus?: EventBus;
	contextFiles?: ContextFileEntry[];
	skills?: Skill[];
	promptTemplates?: PromptTemplate[];
	workspaceTree?: WorkspaceTree;
	mcpManager?: MCPManager;
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	settings?: Settings;
	/** Override local:// protocol options so subagent shares parent's local:// root */
	localProtocolOptions?: LocalProtocolOptions;
	/**
	 * Parent session's ArtifactManager. Subagent adopts it so artifact IDs are
	 * unique across the whole agent tree and all artifacts land in the parent's
	 * artifacts directory (no per-subagent subdir).
	 */
	parentArtifactManager?: ArtifactManager;
	parentHindsightSessionState?: HindsightSessionState;
	parentMnemopiSessionState?: MnemopiSessionState;
	/** Parent agent's eval executor session id. Subagents reuse it so eval state is shared. */
	parentEvalSessionId?: string;
	/**
	 * Parent agent's OpenTelemetry configuration. When defined, the subagent's
	 * loop is started with the same tracer/hooks but its own agent identity
	 * stamped, so its `invoke_agent` / `chat` / `execute_tool` spans appear as
	 * a sub-tree under the parent's active `execute_tool task` span. A
	 * `handoff` span is emitted on dispatch to mark the parent → subagent
	 * transition explicitly.
	 */
	parentTelemetry?: AgentTelemetryConfig;
	/** Skills to autoload via sendCustomMessage before the first prompt */
	autoloadSkills?: Skill[];
	/**
	 * Subagent execution mode: 'isolated' (fast dispatch) or 'team' (collaborative swarm).
	 */
	mode?: "isolated" | "team";
	/**
	 * When true, run a `tsc --noEmit` / `cargo check` compile gate in the
	 * subagent's workspace after a successful run. Opt-in (default off) because
	 * a whole-repo type error or a missing toolchain would otherwise fail
	 * otherwise-successful runs, and every code subagent would pay the cost.
	 */
	subagentCompileCheck?: boolean;
}

function parseStringifiedJson(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed) return value;
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return value;
	try {
		return JSON.parse(trimmed);
	} catch {
		return value;
	}
}

function previewOffendingData(value: unknown, maxLength = 500): string {
	let serialized: string;
	try {
		serialized = JSON.stringify(value) ?? "null";
	} catch {
		serialized = String(value);
	}
	return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
}

function tryParseJsonOutput(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function extractCompletionData(parsed: unknown): unknown {
	if (!parsed || typeof parsed !== "object") return parsed;
	const record = parsed as Record<string, unknown>;
	if ("data" in record) {
		return record.data;
	}
	return parsed;
}

function normalizeCompleteData(data: unknown, reportFindings?: ReviewFinding[]): unknown {
	let normalized = parseStringifiedJson(data ?? null);
	if (
		Array.isArray(reportFindings) &&
		reportFindings.length > 0 &&
		normalized &&
		typeof normalized === "object" &&
		!Array.isArray(normalized)
	) {
		const record = normalized as Record<string, unknown>;
		if (!("findings" in record)) {
			normalized = { ...record, findings: reportFindings };
		}
	}
	return normalized;
}

function resolveFallbackCompletion(rawOutput: string, outputSchema: unknown): { data: unknown } | null {
	const parsed = tryParseJsonOutput(rawOutput);
	if (parsed === undefined) return null;
	const candidate = parseStringifiedJson(extractCompletionData(parsed));
	if (candidate === undefined) return null;
	const { validator, error } = buildOutputValidator(outputSchema);
	if (error) return null;
	if (validator && !validator.validate(candidate).success) return null;
	return { data: candidate };
}

export interface YieldItem {
	data?: unknown;
	status?: "success" | "aborted";
	error?: string;
}

interface FinalizeSubprocessOutputArgs {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	doneAborted: boolean;
	signalAborted: boolean;
	yieldItems?: YieldItem[];
	reportFindings?: ReviewFinding[];
	outputSchema: unknown;
}

interface FinalizeSubprocessOutputResult {
	rawOutput: string;
	exitCode: number;
	stderr: string;
	abortedViaYield: boolean;
	hasYield: boolean;
}

export const SUBAGENT_WARNING_NULL_YIELD = "SYSTEM WARNING: Subagent called yield with null data.";
export const SUBAGENT_WARNING_MISSING_YIELD =
	"SYSTEM WARNING: Subagent exited without calling yield tool after 3 reminders.";

/** Build a schema_violation outcome - surfaced as a non-zero exit so callers treat it as a failure. */
function buildSchemaViolationOutcome(
	failure: { message: string; missingRequired: string[] },
	data: unknown,
): { rawOutput: string; stderr: string; exitCode: number } {
	const missing = failure.missingRequired;
	const headline =
		missing.length > 0
			? `schema_violation: missing required fields: ${missing.join(", ")}`
			: `schema_violation: ${failure.message}`;
	const payload = {
		error: "schema_violation",
		message: failure.message,
		missingRequired: missing,
		data: previewOffendingData(data),
	};
	let rawOutput: string;
	try {
		rawOutput = JSON.stringify(payload, null, 2);
	} catch {
		rawOutput = `{"error":"schema_violation","message":${JSON.stringify(headline)}}`;
	}
	return { rawOutput, stderr: headline, exitCode: 1 };
}

export function finalizeSubprocessOutput(args: FinalizeSubprocessOutputArgs): FinalizeSubprocessOutputResult {
	let { rawOutput, exitCode, stderr } = args;
	const { yieldItems, reportFindings, doneAborted, signalAborted, outputSchema } = args;
	let abortedViaYield = false;
	const hasYield = Array.isArray(yieldItems) && yieldItems.length > 0;

	if (hasYield) {
		const lastYield = yieldItems[yieldItems.length - 1];
		if (lastYield?.status === "aborted") {
			abortedViaYield = true;
			exitCode = 0;
			stderr = lastYield.error || "Subagent aborted task";
			try {
				rawOutput = JSON.stringify({ aborted: true, error: lastYield.error }, null, 2);
			} catch {
				rawOutput = `{"aborted":true,"error":"${lastYield.error || "Unknown error"}"}`;
			}
		} else {
			const submitData = lastYield?.data;
			if (submitData === null || submitData === undefined) {
				rawOutput = rawOutput ? `${SUBAGENT_WARNING_NULL_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_NULL_YIELD;
			} else {
				const completeData = normalizeCompleteData(submitData, reportFindings);
				const { validator, error: schemaError } = buildOutputValidator(outputSchema);
				if (schemaError) {
					rawOutput = `{"error":"schema_violation","message":"invalid output schema: ${schemaError.replace(/"/g, '\\"')}"}`;
					stderr = `schema_violation: invalid output schema: ${schemaError}`;
					exitCode = 1;
				} else {
					const result = validator?.validate(completeData) ?? { success: true as const };
					if (!result.success) {
						const summary = summarizeValidationFailure(result, completeData, validator?.requiredFields ?? []);
						const outcome = buildSchemaViolationOutcome(summary, completeData);
						rawOutput = outcome.rawOutput;
						stderr = outcome.stderr;
						exitCode = outcome.exitCode;
					} else {
						try {
							rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
						} catch (err) {
							const errorMessage = err instanceof Error ? err.message : String(err);
							rawOutput = `{"error":"Failed to serialize yield data: ${errorMessage}"}`;
						}
						exitCode = 0;
						stderr = "";
					}
				}
			}
		}
	} else {
		const allowFallback = exitCode === 0 && !doneAborted && !signalAborted;
		const { normalized: normalizedSchema, error: schemaError } = normalizeSchema(outputSchema);
		const hasOutputSchema = normalizedSchema !== undefined && !schemaError;
		const fallback = allowFallback ? resolveFallbackCompletion(rawOutput, outputSchema) : null;
		if (fallback) {
			const completeData = normalizeCompleteData(fallback.data, reportFindings);
			const { validator } = buildOutputValidator(outputSchema);
			const result = validator?.validate(completeData) ?? { success: true as const };
			if (!result.success) {
				const summary = summarizeValidationFailure(result, completeData, validator?.requiredFields ?? []);
				const outcome = buildSchemaViolationOutcome(summary, completeData);
				rawOutput = outcome.rawOutput;
				stderr = outcome.stderr;
				exitCode = outcome.exitCode;
			} else {
				try {
					rawOutput = JSON.stringify(completeData, null, 2) ?? "null";
				} catch (err) {
					const errorMessage = err instanceof Error ? err.message : String(err);
					rawOutput = `{"error":"Failed to serialize fallback completion: ${errorMessage}"}`;
				}
				exitCode = 0;
				stderr = "";
			}
		} else if (!hasOutputSchema && allowFallback && rawOutput.trim().length > 0) {
			exitCode = 0;
			stderr = "";
		} else if (exitCode === 0) {
			const hasRawOutput = rawOutput.trim().length > 0;
			rawOutput = rawOutput ? `${SUBAGENT_WARNING_MISSING_YIELD}\n\n${rawOutput}` : SUBAGENT_WARNING_MISSING_YIELD;
			if (hasOutputSchema || !hasRawOutput) {
				exitCode = 1;
				stderr = SUBAGENT_WARNING_MISSING_YIELD;
			}
		}
	}

	return { rawOutput, exitCode, stderr, abortedViaYield, hasYield };
}

/**
 * Extract a short preview from tool args for display.
 */
function extractToolArgsPreview(args: Record<string, unknown>): string {
	// Priority order for preview
	const previewKeys = ["command", "file_path", "path", "pattern", "query", "url", "task", "prompt"];

	if (args.op && typeof args.op === "string") {
		const op = args.op;
		if (op === "send") {
			const to = typeof args.to === "string" ? args.to : "?";
			const msg = typeof args.message === "string" ? args.message : "";
			return `to:${to} "${msg.slice(0, 35)}"`;
		}
		if (op === "wait") {
			const from = typeof args.from === "string" ? args.from : "*";
			return `from:${from}`;
		}
		return op;
	}

	for (const key of previewKeys) {
		if (args[key] && typeof args[key] === "string") {
			const value = args[key] as string;
			return value.length > 60 ? `${value.slice(0, 59)}…` : value;
		}
	}

	return "";
}

function getNumberField(record: Record<string, unknown>, key: string): number | undefined {
	if (!Object.hasOwn(record, key)) return undefined;
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstNumberField(record: Record<string, unknown>, keys: string[]): number | undefined {
	for (const key of keys) {
		const value = getNumberField(record, key);
		if (value !== undefined) return value;
	}
	return undefined;
}

/**
 * Tokens for progress display: input + output + cacheWrite per turn.
 *
 * Deliberately excludes cacheRead. With prompt caching, cacheRead in each turn
 * equals the full cached context (potentially hundreds of KB), so summing it
 * across all turns produces a cumulative total that is N×context_size - far
 * larger than the context window and misleading as a "work done" metric.
 * cacheWrite is kept because each byte is written once, not repeated per turn.
 * The cost segment handles billing; dedicated cache_read/cache_write segments
 * handle cache-specific monitoring.
 */
function getUsageTokens(usage: unknown): number {
	if (!usage || typeof usage !== "object") return 0;
	const record = usage as Record<string, unknown>;

	const input = firstNumberField(record, ["input", "input_tokens", "inputTokens"]) ?? 0;
	const output = firstNumberField(record, ["output", "output_tokens", "outputTokens"]) ?? 0;
	const cacheWrite = firstNumberField(record, ["cacheWrite", "cache_write", "cacheWriteTokens"]) ?? 0;
	const computed = input + output + cacheWrite;
	if (computed > 0) return computed;
	// Fallback for providers that only surface a pre-summed total without individual
	// field breakdown. This total includes cacheRead, but returning it is still better
	// than silently showing 0 for those providers.
	return firstNumberField(record, ["totalTokens", "total_tokens"]) ?? 0;
}

/**
 * Create proxy tools that reuse the parent's MCP connections.
 */
export function createMCPProxyTools(mcpManager: MCPManager): CustomTool[] {
	return mcpManager.getTools().map(tool => {
		const mcpTool = tool as { mcpToolName?: string; mcpServerName?: string };
		return {
			name: tool.name,
			label: tool.label ?? tool.name,
			description: tool.description ?? "",
			parameters: tool.parameters,
			execute: async (_toolCallId, params, _onUpdate, _ctx, signal) => {
				if (signal?.aborted) {
					throw new ToolAbortError();
				}
				const serverName = mcpTool.mcpServerName ?? "";
				const mcpToolName = mcpTool.mcpToolName ?? "";
				try {
					const result = await withAbortTimeout(
						(async () => {
							const connection = await mcpManager.waitForConnection(serverName);
							return callTool(connection, mcpToolName, params as Record<string, unknown>, { signal });
						})(),
						MCP_CALL_TIMEOUT_MS,
						signal,
					);
					return {
						content: (result.content ?? []).map(item =>
							item.type === "text"
								? { type: "text" as const, text: item.text ?? "" }
								: { type: "text" as const, text: JSON.stringify(item) },
						),
						details: { serverName, mcpToolName, isError: result.isError },
					};
				} catch (error) {
					if (error instanceof ToolAbortError) {
						throw error;
					}
					return {
						content: [
							{
								type: "text" as const,
								text: `MCP error: ${error instanceof Error ? error.message : String(error)}`,
							},
						],
						details: { serverName, mcpToolName, isError: true },
					};
				}
			},
		};
	});
}

export function createSubagentSettings(baseSettings: Settings): Settings {
	const snapshot: Partial<Record<SettingPath, unknown>> = {};
	for (const key of Object.keys(SETTINGS_SCHEMA) as SettingPath[]) {
		snapshot[key] = baseSettings.get(key);
	}
	return Settings.isolated(
		{
			...snapshot,
			"async.enabled": false,
			"bash.autoBackground.enabled": false,

			// Subagents run headless - there is no UI to confirm prompts against, so
			// the parent task approval is the authorization boundary. Use yolo mode
			// to preserve unattended subagent execution. User `tools.approval` policies still apply.
			"tools.approvalMode": "yolo",
		},
		{ storage: baseSettings.getStorage() },
	);
}

/**
 * Run a compiler validation (`tsc --noEmit` / `cargo check`) in `workspaceDir`
 * and return the compiler's combined stdout+stderr on failure, or `undefined`
 * when compilation passes. The check is bounded by a timeout so a stuck
 * `bunx` install prompt or long `cargo check` cannot wedge the parent.
 *
 * If the compiler cannot be spawned at all (missing toolchain, bad cwd), the
 * check is treated as "unable to verify" and returns `undefined` - we never
 * mask a successful agent run with a checker that couldn't even start.
 */
async function runCompileCheck(
	kind: "tsc" | "cargo",
	workspaceDir: string,
	signal?: AbortSignal,
	timeoutMs = 120_000,
): Promise<string | undefined> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const combined = (sig?: AbortSignal) => (sig ? AbortSignal.any([timeout, sig]) : timeout);

	let proc: ReturnType<typeof Bun.spawn>;
	try {
		if (kind === "tsc") {
			// Prefer the workspace's own tsc so the check reflects local @types;
			// fall back to `bunx --no-install` to avoid a network fetch.
			const localTsc = path.join(workspaceDir, "node_modules", ".bin", "tsc");
			let tscExists = false;
			try {
				tscExists = (await fs.stat(localTsc)).isFile();
			} catch {
				tscExists = false;
			}
			const tscArgs = tscExists ? [localTsc, "--noEmit"] : ["bunx", "tsc", "--noEmit", "--no-install"];
			proc = Bun.spawn(tscArgs, { cwd: workspaceDir, stdout: "pipe", stderr: "pipe", signal: combined(signal) });
		} else {
			proc = Bun.spawn(["cargo", "check"], {
				cwd: workspaceDir,
				stdout: "pipe",
				stderr: "pipe",
				signal: combined(signal),
			});
		}
		// Bun.spawn with stdout/stderr set to "pipe" returns a ReadableStream, but typings allow number/undefined.
		// We cast to ReadableStream<Uint8Array> to satisfy TypeScript without using 'any'.
		const stdoutText = await new Response(proc.stdout as unknown as ReadableStream<Uint8Array>).text();
		const stderrText = await new Response(proc.stderr as unknown as ReadableStream<Uint8Array>).text();
		await proc.exited;
		if (proc.exitCode === 0) return undefined;
		const label = kind === "tsc" ? "TypeScript compilation check failed:" : "Cargo check failed:";
		return `${label}\n${stdoutText}\n${stderrText}`.trim();
	} catch (err) {
		// Spawn failed (command not found, bad cwd, aborted, timed out) - the
		// checker itself couldn't run, so do not fail the agent on its account.
		logger.warn(`Subagent ${kind} compile check could not run`, { error: String(err) });
		return undefined;
	}
}

/**
 * Run a single agent in-process.
 */
export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {
	const {
		cwd,
		agent,
		task,
		assignment,
		index,
		id,
		worktree,
		modelOverride,
		thinkingLevel,
		outputSchema,
		enableLsp,
		signal,
		onProgress,
	} = options;
	const startTime = Date.now();

	// Initialize progress
	const progress: AgentProgress = {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		status: "running",
		task,
		assignment,
		description: options.description,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		modelOverride,
	};

	// Check if already aborted
	if (signal?.aborted) {
		return {
			index,
			id,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			description: options.description,
			exitCode: 1,
			output: "",
			stderr: "Cancelled before start",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			modelOverride,
			error: "Cancelled before start",
			aborted: true,
			abortReason: "Cancelled before start",
		};
	}

	// Set up artifact paths and write input file upfront if artifacts dir provided
	let subtaskSessionFile: string | undefined;
	if (options.artifactsDir) {
		subtaskSessionFile = path.join(options.artifactsDir, `${id}.jsonl`);
	}

	const settings = options.settings ?? Settings.isolated();
	const subagentSettings = createSubagentSettings(settings);
	const maxRecursionDepth = settings.get("task.maxRecursionDepth") ?? 2;
	const maxRuntimeMs = Math.max(0, Math.trunc(Number(settings.get("task.maxRuntimeMs") ?? 0) || 0));
	const parentDepth = options.taskDepth ?? 0;
	const childDepth = parentDepth + 1;
	const atMaxDepth = maxRecursionDepth >= 0 && childDepth >= maxRecursionDepth;

	// Add tools if specified
	let toolNames: string[] | undefined;
	if (agent.tools && agent.tools.length > 0) {
		toolNames = agent.tools;
		// Auto-include task tool if spawns defined but task not in tools
		if (agent.spawns !== undefined && !toolNames.includes("task") && !atMaxDepth) {
			toolNames = [...toolNames, "task"];
		}
	} else {
		// Default to standard subset
		toolNames = ["read", "bash", "edit", "write", "grep", "find", "ls"];
		if (agent.spawns !== undefined && !atMaxDepth) {
			toolNames.push("task");
		}
	}

	const EXCLUDED_TOOL_NAMES = [
		"invoke_subagent",
		"mcp_manage",
		"ttsr_manage",
		"ttsr_clear",
		"ttsr_revert",
		"shadow_watch",
	];
	toolNames = toolNames.filter(name => !EXCLUDED_TOOL_NAMES.includes(name));

	if (atMaxDepth && toolNames?.includes("task")) {
		toolNames = toolNames.filter(name => name !== "task");
	}
	// IRC is always available; the COOP prompt section advertises it, so a restricted
	// whitelist must still carry `irc` for the subagent to actually use it.
	if (toolNames && !toolNames.includes("irc")) {
		toolNames = [...toolNames, "irc"];
	}
	if (toolNames?.includes("exec")) {
		const allowEvalPy = settings.get("eval.py") ?? true;
		const allowEvalJs = settings.get("eval.js") ?? true;
		const expanded = toolNames.filter(name => name !== "exec");
		if (allowEvalPy || allowEvalJs) expanded.push("eval");
		expanded.push("bash");
		toolNames = Array.from(new Set(expanded));
	}

	const modelPatterns = normalizeModelPatterns(modelOverride ?? agent.model);
	const sessionFile = subtaskSessionFile ?? null;
	const spawnsEnv = atMaxDepth
		? ""
		: agent.spawns === undefined
			? ""
			: agent.spawns === "*"
				? "*"
				: agent.spawns.join(",");

	const lspEnabled = enableLsp ?? true;
	const ircEnabled = subagentSettings.get("irc.enabled") === true;
	const contextFileForPrompt = ircEnabled ? undefined : options.contextFile;
	const skipPythonPreflight = Array.isArray(toolNames) && !toolNames.includes("eval");

	const outputChunks: string[] = [];
	const finalOutputChunks: string[] = [];
	const RECENT_OUTPUT_TAIL_BYTES = 8 * 1024;
	let recentOutputTail = "";
	let tailLastLineRepresentable = false;
	let stderr = "";
	let resolved = false;
	type AbortReason = "signal" | "terminate" | "timeout";
	let abortSent = false;
	let abortReason: AbortReason | undefined;
	let runtimeLimitExceeded = false;
	const listenerController = new AbortController();
	const listenerSignal = listenerController.signal;
	const abortController = new AbortController();
	const abortSignal = abortController.signal;
	let activeSession: AgentSession | null = null;
	let unsubscribe: (() => void) | null = null;
	let yieldCalled = false;

	// Accumulate usage incrementally from message_end events (no memory for streaming events)
	const accumulatedUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let hasUsage = false;

	const requestAbort = (reason: AbortReason) => {
		if (reason === "timeout") {
			runtimeLimitExceeded = true;
		}
		if (abortSent) {
			if (reason === "signal" && abortReason !== "signal" && abortReason !== "timeout") {
				abortReason = "signal";
			}
			return;
		}
		if (resolved) return;
		abortSent = true;
		abortReason = reason;
		abortController.abort();
		if (activeSession) {
			void activeSession.abort();
		}
	};

	// Handle abort signal
	const onAbort = () => {
		if (!resolved) requestAbort("signal");
	};
	if (signal) {
		signal.addEventListener("abort", onAbort, { once: true, signal: listenerSignal });
	}

	// Wall-clock hard limit. Defense-in-depth for the case where a provider stream
	// hang escapes the inference-layer watchdog (see openai-completions
	// `isOpenAICompletionsProgressChunk`). Disabled by default; set
	// `task.maxRuntimeMs > 0` to cap each subagent's lifetime.
	let runtimeTimeoutId: NodeJS.Timeout | undefined;
	if (maxRuntimeMs > 0) {
		runtimeTimeoutId = setTimeout(() => {
			if (!resolved) {
				logger.warn("Subagent runtime limit exceeded; aborting", {
					id,
					agent: agent.name,
					maxRuntimeMs,
					options,
				});
				requestAbort("timeout");
			}
		}, maxRuntimeMs);
	}

	const resolveSignalAbortReason = (): string => {
		const reason = signal?.reason;
		if (reason instanceof Error) {
			const message = reason.message.trim();
			if (message.length > 0) return message;
		} else if (typeof reason === "string") {
			const message = reason.trim();
			if (message.length > 0) return message;
		}
		return "Cancelled by caller";
	};
	const resolveAbortReasonText = (): string => {
		if (runtimeLimitExceeded) {
			return `Subagent runtime limit exceeded (task.maxRuntimeMs=${maxRuntimeMs})`;
		}
		return resolveSignalAbortReason();
	};
	const PROGRESS_COALESCE_MS = 150;
	let lastProgressEmitMs = 0;
	let progressTimeoutId: NodeJS.Timeout | null = null;

	const emitProgressNow = () => {
		progress.durationMs = Date.now() - startTime;
		onProgress?.({ ...progress });
		if (options.eventBus) {
			options.eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				index,
				agent: agent.name,
				agentSource: agent.source,
				task,
				assignment,
				progress: { ...progress },
				sessionFile: subtaskSessionFile,
			});
		}
		lastProgressEmitMs = Date.now();
	};

	const scheduleProgress = (flush = false) => {
		if (flush) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		const now = Date.now();
		const elapsed = now - lastProgressEmitMs;
		if (lastProgressEmitMs === 0 || elapsed >= PROGRESS_COALESCE_MS) {
			if (progressTimeoutId) {
				clearTimeout(progressTimeoutId);
				progressTimeoutId = null;
			}
			emitProgressNow();
			return;
		}
		if (progressTimeoutId) return;
		progressTimeoutId = setTimeout(() => {
			progressTimeoutId = null;
			emitProgressNow();
		}, PROGRESS_COALESCE_MS - elapsed);
	};

	const getMessageContent = (message: unknown): unknown => {
		if (message && typeof message === "object" && "content" in message) {
			return (message as { content?: unknown }).content;
		}
		return undefined;
	};

	const getMessageUsage = (message: unknown): unknown => {
		if (message && typeof message === "object" && "usage" in message) {
			return (message as { usage?: unknown }).usage;
		}
		return undefined;
	};

	const updateRecentOutputLines = () => {
		const lines = recentOutputTail.split("\n");
		const filtered = lines.filter(line => line.trim());
		progress.recentOutput = filtered.slice(-8).reverse();
		// The tail's last raw segment (after its final newline) is "represented"
		// in recentOutput only when it trims non-empty - an empty/whitespace-only
		// trailing segment is filtered out, so recentOutput[0] is then the line
		// before it, not the tail's true last line.
		tailLastLineRepresentable = lines[lines.length - 1].trim().length > 0;
	};

	const appendRecentOutputTail = (text: string) => {
		if (!text) return;
		recentOutputTail += text;
		const truncated = recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES;
		if (truncated) {
			recentOutputTail = recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES);
		}
		// Fast path: a token without a newline only extends the current last line.
		// This runs on every text_delta token (hundreds/thousands per second while
		// streaming), so skip re-splitting the whole (up to 8KB) tail unless the line
		// structure actually changed. Requires no truncation AND the tail's last line
		// already represented (trims non-empty) - otherwise boundaries shift and a
		// full recompute is required. Appending to a non-empty line keeps it non-empty,
		// so the flag stays valid across consecutive fast-path tokens.
		if (truncated || text.includes("\n") || !tailLastLineRepresentable || progress.recentOutput.length === 0) {
			updateRecentOutputLines();
		} else {
			progress.recentOutput = [progress.recentOutput[0] + text, ...progress.recentOutput.slice(1)];
		}
	};

	const replaceRecentOutputFromContent = (content: unknown[]) => {
		recentOutputTail = "";
		tailLastLineRepresentable = false;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const record = block as { type?: unknown; text?: unknown };
			if (record.type !== "text" || typeof record.text !== "string") continue;
			if (!record.text) continue;
			recentOutputTail += record.text;
			if (recentOutputTail.length > RECENT_OUTPUT_TAIL_BYTES) {
				recentOutputTail = recentOutputTail.slice(-RECENT_OUTPUT_TAIL_BYTES);
			}
		}
		updateRecentOutputLines();
	};

	const resetRecentOutput = () => {
		recentOutputTail = "";
		tailLastLineRepresentable = false;
		progress.recentOutput = [];
	};

	const processEvent = (event: AgentEvent) => {
		if (resolved) return;

		if (options.eventBus) {
			options.eventBus.emit(TASK_SUBAGENT_EVENT_CHANNEL, {
				index,
				agent: agent.name,
				agentSource: agent.source,
				task,
				assignment,
				event,
			});
		}

		const now = Date.now();
		let flushProgress = false;

		switch (event.type) {
			case "message_start":
				if (event.message?.role === "assistant") {
					resetRecentOutput();
				}
				break;

			case "tool_execution_start": {
				progress.toolCount++;
				progress.currentTool = event.toolName;
				progress.currentToolArgs = extractToolArgsPreview(
					(event as { toolArgs?: Record<string, unknown> }).toolArgs || event.args || {},
				);
				progress.currentToolStartMs = now;
				const intent = event.intent?.trim();
				if (intent) {
					progress.lastIntent = intent;
				}
				// Reset any prior in-flight task snapshot so we don't show stale
				// nested progress when the agent enters a fresh `task` call.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}
				break;
			}

			case "tool_execution_end": {
				if (progress.currentTool) {
					progress.recentTools.unshift({
						tool: progress.currentTool,
						args: progress.currentToolArgs || "",
						endMs: now,
					});
					// Keep only last 5
					if (progress.recentTools.length > 5) {
						progress.recentTools.pop();
					}
				}
				progress.currentTool = undefined;
				progress.currentToolArgs = undefined;
				progress.currentToolStartMs = undefined;
				// The finalized TaskToolDetails will be captured below into
				// `extractedToolData.task`; drop the in-flight snapshot so the
				// renderer doesn't double-count it against the final entry.
				if (event.toolName === "task") {
					progress.inflightTaskDetails = undefined;
				}

				// Check for registered subagent tool handler
				const handler = subprocessToolRegistry.getHandler(event.toolName);
				const eventArgs = (event as { args?: Record<string, unknown> }).args ?? {};
				if (handler) {
					// Extract data using handler
					if (handler.extractData) {
						const data = handler.extractData({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						});
						if (data !== undefined) {
							progress.extractedToolData = progress.extractedToolData || {};
							const existing = progress.extractedToolData[event.toolName] || [];
							const findingKey = event.toolName === "report_finding" ? getReportFindingKey(data) : null;
							if (findingKey) {
								const existingIndex = existing.findIndex(item => getReportFindingKey(item) === findingKey);
								if (existingIndex >= 0) {
									existing[existingIndex] = data;
								} else {
									existing.push(data);
								}
							} else {
								existing.push(data);
							}
							progress.extractedToolData[event.toolName] = existing;
							if (event.toolName === "yield") {
								yieldCalled = true;
							}
						}
					}

					// Check if handler wants to terminate the session
					if (
						handler.shouldTerminate?.({
							toolName: event.toolName,
							toolCallId: event.toolCallId,
							args: eventArgs,
							result: event.result,
							isError: event.isError,
						})
					) {
						requestAbort("terminate");
					}
				}
				flushProgress = true;
				break;
			}

			case "tool_execution_update": {
				// Surface nested-subagent progress mid-flight. The child task
				// tool emits incremental `onUpdate` calls carrying its current
				// `TaskToolDetails` (results + progress); we stash the latest
				// snapshot so the parent UI can render the in-flight subtree
				// without waiting for the call to finish.
				if (event.toolName === "task") {
					const partial = (event as { partialResult?: { details?: unknown } }).partialResult;
					const details = partial && typeof partial === "object" ? partial.details : undefined;
					if (details && typeof details === "object" && "results" in (details as TaskToolDetails)) {
						progress.inflightTaskDetails = details as TaskToolDetails;
						flushProgress = true;
					}
				}
				break;
			}

			case "message_update": {
				if (event.message?.role !== "assistant") break;
				const assistantEvent = (
					event as AgentEvent & {
						assistantMessageEvent?: { type?: string; delta?: string };
					}
				).assistantMessageEvent;
				if (assistantEvent?.type === "text_delta" && typeof assistantEvent.delta === "string") {
					appendRecentOutputTail(assistantEvent.delta);
					break;
				}
				if (assistantEvent && assistantEvent.type !== "text_delta") {
					break;
				}
				const updateContent =
					getMessageContent(event.message) || (event as AgentEvent & { content?: unknown }).content;
				if (updateContent && Array.isArray(updateContent)) {
					replaceRecentOutputFromContent(updateContent);
				}
				break;
			}

			case "message_end": {
				// Extract text from assistant and toolResult messages (not user prompts)
				const role = event.message?.role;
				if (role === "assistant") {
					const messageContent =
						getMessageContent(event.message) || (event as AgentEvent & { content?: unknown }).content;
					if (messageContent && Array.isArray(messageContent)) {
						for (const block of messageContent) {
							if (block.type === "text" && block.text) {
								outputChunks.push(block.text);
							}
						}
					}
				}
				// Extract and accumulate usage (prefer message.usage, fallback to event.usage)
				const messageUsage = getMessageUsage(event.message) || (event as AgentEvent & { usage?: unknown }).usage;
				if (messageUsage && typeof messageUsage === "object") {
					// Only count assistant messages (not tool results, etc.)
					if (role === "assistant") {
						const usageRecord = messageUsage as Record<string, unknown>;
						const costRecord = (messageUsage as { cost?: Record<string, unknown> }).cost;
						hasUsage = true;
						accumulatedUsage.input += getNumberField(usageRecord, "input") ?? 0;
						accumulatedUsage.output += getNumberField(usageRecord, "output") ?? 0;
						accumulatedUsage.cacheRead += getNumberField(usageRecord, "cacheRead") ?? 0;
						accumulatedUsage.cacheWrite += getNumberField(usageRecord, "cacheWrite") ?? 0;
						accumulatedUsage.totalTokens += getNumberField(usageRecord, "totalTokens") ?? 0;
						if (costRecord) {
							accumulatedUsage.cost.input += getNumberField(costRecord, "input") ?? 0;
							accumulatedUsage.cost.output += getNumberField(costRecord, "output") ?? 0;
							accumulatedUsage.cost.cacheRead += getNumberField(costRecord, "cacheRead") ?? 0;
							accumulatedUsage.cost.cacheWrite += getNumberField(costRecord, "cacheWrite") ?? 0;
							accumulatedUsage.cost.total += getNumberField(costRecord, "total") ?? 0;
							progress.cost = accumulatedUsage.cost.total;
						}
					}
					// Accumulate tokens for progress display
					progress.tokens += getUsageTokens(messageUsage);
					// Track latest per-turn context size so the UI can show
					// "current context", not just cumulative billing volume.
					if (role === "assistant") {
						const perTurnTotal = getNumberField(messageUsage as Record<string, unknown>, "totalTokens");
						if (perTurnTotal !== undefined && perTurnTotal > 0) {
							progress.contextTokens = perTurnTotal;
						}
					}
				}
				break;
			}

			case "agent_end":
				// Extract final content from assistant messages only (not user prompts)
				if (event.messages && Array.isArray(event.messages)) {
					for (const msg of event.messages) {
						if ((msg as { role?: string })?.role !== "assistant") continue;
						const messageContent = getMessageContent(msg);
						if (messageContent && Array.isArray(messageContent)) {
							for (const block of messageContent) {
								if (block.type === "text" && block.text) {
									finalOutputChunks.push(block.text);
								}
							}
						}
					}
				}
				flushProgress = true;
				break;
		}

		scheduleProgress(flushProgress);
	};

	const runSubagent = async (): Promise<{
		exitCode: number;
		error?: string;
		aborted?: boolean;
		abortReason?: string;
		durationMs: number;
	}> => {
		const sessionAbortController = new AbortController();
		let exitCode = 0;
		let error: string | undefined;
		let aborted = false;
		let abortReasonText: string | undefined;
		const checkAbort = () => {
			if (abortSignal.aborted) {
				aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
				if (aborted) {
					abortReasonText ??= resolveAbortReasonText();
				}
				exitCode = 1;
				throw new ToolAbortError();
			}
		};
		const awaitAbortable = async <T>(promise: Promise<T>): Promise<T> => {
			checkAbort();
			const { promise: abortPromise, reject } = Promise.withResolvers<never>();
			const onAbort = () => {
				try {
					checkAbort();
				} catch (err) {
					reject(err);
				}
			};
			abortSignal.addEventListener("abort", onAbort, { once: true });
			try {
				return await Promise.race([promise, abortPromise]);
			} finally {
				abortSignal.removeEventListener("abort", onAbort);
			}
		};

		let reviveSession: (() => Promise<AgentSession>) | null = null;
		try {
			checkAbort();
			// Pin authStorage to modelRegistry.authStorage - mirrors the createAgentSession invariant.
			const registryFromParent = options.modelRegistry !== undefined;
			const modelRegistry =
				options.modelRegistry ??
				new ModelRegistry(options.authStorage ?? (await awaitAbortable(discoverAuthStorage())));
			const authStorage = modelRegistry.authStorage;
			if (options.authStorage && options.authStorage !== authStorage) {
				throw new Error(
					"options.authStorage and options.modelRegistry.authStorage must be the same instance when both are provided",
				);
			}
			checkAbort();
			if (!registryFromParent) {
				await awaitAbortable(modelRegistry.refresh());
			} else {
				logger.debug("runSubagent: reusing parent modelRegistry; skipping refresh");
			}
			checkAbort();

			const {
				model,
				thinkingLevel: resolvedThinkingLevel,
				explicitThinkingLevel,
				authFallbackUsed,
			} = await awaitAbortable(
				resolveModelOverrideWithAuthFallback(
					modelPatterns,
					options.parentActiveModelPattern,
					modelRegistry,
					settings,
				),
			);
			if (authFallbackUsed && model) {
				logger.warn("Subagent model has no working credentials; falling back to parent session model", {
					requested: modelPatterns,
					parentModel: options.parentActiveModelPattern,
					resolvedProvider: model.provider,
					resolvedModel: model.id,
				});
			}
			if (model?.contextWindow && model.contextWindow > 0) {
				progress.contextWindow = model.contextWindow;
			}
			if (model) {
				progress.resolvedModel = explicitThinkingLevel
					? `${model.provider}/${model.id}:${resolvedThinkingLevel}`
					: `${model.provider}/${model.id}`;
			}
			const effectiveThinkingLevel = explicitThinkingLevel
				? resolvedThinkingLevel
				: (thinkingLevel ?? resolvedThinkingLevel);

			const sessionManager = sessionFile
				? await awaitAbortable(SessionManager.open(sessionFile))
				: SessionManager.inMemory(worktree ?? cwd);
			if (options.parentArtifactManager) {
				sessionManager.adoptArtifactManager(options.parentArtifactManager);
			}

			const mcpProxyTools = options.mcpManager ? createMCPProxyTools(options.mcpManager) : [];
			const enableMCP = !options.mcpManager;

			// Derive subagent-scoped telemetry from the parent's config so the
			// child loop's spans nest under the parent's active execute_tool span
			// (OTEL context propagation handles parent linkage automatically),
			// carry the subagent's own agent identity, and use the subagent's
			// own session id for `gen_ai.conversation.id`.
			const subagentAgentIdentity: AgentIdentity | undefined = options.parentTelemetry
				? { id, name: agent.name, description: agent.description }
				: undefined;
			const subagentTelemetry: AgentTelemetryConfig | undefined =
				options.parentTelemetry && subagentAgentIdentity
					? {
							...options.parentTelemetry,
							agent: subagentAgentIdentity,
							// Clear parent's conversationId; the child loop falls back to
							// its own AgentLoopConfig.sessionId.
							conversationId: undefined,
						}
					: undefined;

			if (options.parentTelemetry && subagentAgentIdentity) {
				const parentTelemetryHandle = resolveTelemetry(
					options.parentTelemetry,
					options.parentTelemetry.conversationId,
				);
				recordHandoff(parentTelemetryHandle, {
					fromAgent: options.parentTelemetry.agent,
					toAgent: subagentAgentIdentity,
				});
			}

			const { normalized: normalizedOutputSchema } = normalizeSchema(outputSchema);

			const { session } = await awaitAbortable(
				createAgentSession({
					cwd: worktree ?? cwd,
					authStorage,
					modelRegistry,
					settings: subagentSettings,
					model,
					thinkingLevel: effectiveThinkingLevel,
					toolNames,
					outputSchema,
					requireYieldTool: true,
					contextFiles: options.contextFiles,
					skills: options.skills,
					promptTemplates: options.promptTemplates,
					workspaceTree: options.workspaceTree,
					systemPrompt: defaultPrompt => {
						const subagentPrompt = prompt.render(subagentSystemPromptTemplate, {
							agent: agent.systemPrompt,
							context: options.context?.trim() ?? "",
							worktree: worktree ?? "",
							outputSchema: normalizedOutputSchema,
							contextFile: contextFileForPrompt,
							ircPeers: ircEnabled ? renderIrcPeerRoster(id) : "",
							ircSelfId: ircEnabled ? id : "",
							toolGuidance: toolNames ? buildToolGuidance(toolNames) : "",
							teamMode: options.mode === "team",
						});
						const result = [...defaultPrompt];
						result.splice(Math.max(0, result.length - 1), 0, subagentPrompt);
						return result;
					},
					sessionManager,
					hasUI: false,
					spawns: spawnsEnv,
					taskDepth: childDepth,
					parentHindsightSessionState: options.parentHindsightSessionState,
					parentMnemopiSessionState: options.parentMnemopiSessionState,
					parentTaskPrefix: id,
					agentId: id,
					agentDisplayName: options.description || agent.name || id,
					enableLsp: lspEnabled,
					skipPythonPreflight,
					enableMCP,
					mcpManager: options.mcpManager,
					customTools: mcpProxyTools.length > 0 ? mcpProxyTools : undefined,
					localProtocolOptions: options.localProtocolOptions,
					telemetry: subagentTelemetry,
					parentEvalSessionId: options.parentEvalSessionId,
					eventBus: options.eventBus,
				}),
			);

			activeSession = session;

			const installRegistryStatusSync = (target: AgentSession): void => {
				target.subscribe(event => {
					if (event.type === "agent_start") {
						AgentRegistry.global().setStatus(id, "running");
					} else if (event.type === "agent_end") {
						AgentRegistry.global().setStatus(id, "idle");
					}
				});
			};
			installRegistryStatusSync(session);
			if (sessionFile !== null && worktree === undefined) {
				reviveSession = async () => {
					const reopened = await SessionManager.open(sessionFile);
					if (options.parentArtifactManager) {
						reopened.adoptArtifactManager(options.parentArtifactManager);
					}
					const { session: revived } = await createAgentSession({
						cwd: worktree ?? cwd,
						authStorage,
						modelRegistry,
						settings: subagentSettings,
						model,
						thinkingLevel: effectiveThinkingLevel,
						toolNames,
						outputSchema,
						requireYieldTool: true,
						contextFiles: options.contextFiles,
						skills: options.skills,
						promptTemplates: options.promptTemplates,
						workspaceTree: options.workspaceTree,
						systemPrompt: defaultPrompt => {
							const subagentPrompt = prompt.render(subagentSystemPromptTemplate, {
								agent: agent.systemPrompt,
								context: options.context?.trim() ?? "",
								worktree: worktree ?? "",
								outputSchema: normalizedOutputSchema,
								contextFile: contextFileForPrompt,
								ircPeers: ircEnabled ? renderIrcPeerRoster(id) : "",
								ircSelfId: ircEnabled ? id : "",
								toolGuidance: toolNames ? buildToolGuidance(toolNames) : "",
								teamMode: options.mode === "team",
							});
							const result = [...defaultPrompt];
							result.splice(Math.max(0, result.length - 1), 0, subagentPrompt);
							return result;
						},
						sessionManager: reopened,
						hasUI: false,
						spawns: spawnsEnv,
						taskDepth: childDepth,
						parentHindsightSessionState: options.parentHindsightSessionState,
						parentMnemopiSessionState: options.parentMnemopiSessionState,
						parentTaskPrefix: id,
						agentId: id,
						agentDisplayName: options.description || agent.name || id,
						enableLsp: lspEnabled,
						skipPythonPreflight,
						enableMCP,
						mcpManager: options.mcpManager,
						customTools: mcpProxyTools.length > 0 ? mcpProxyTools : undefined,
						localProtocolOptions: options.localProtocolOptions,
						telemetry: subagentTelemetry,
						parentEvalSessionId: options.parentEvalSessionId,
						eventBus: options.eventBus,
					});
					installRegistryStatusSync(revived);
					return revived;
				};
			}

			// Emit lifecycle start event
			if (options.eventBus) {
				options.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id,
					agent: agent.name,
					agentSource: agent.source,
					description: options.description,
					status: "started",
					sessionFile: subtaskSessionFile,
					index,
				});
			}

			const subagentToolNames = session.getActiveToolNames();
			const parentOwnedToolNames = new Set(["todo_write"]);
			const filteredSubagentTools = subagentToolNames.filter(name => !parentOwnedToolNames.has(name));
			if (filteredSubagentTools.length !== subagentToolNames.length) {
				await awaitAbortable(session.setActiveToolsByName(filteredSubagentTools));
			}

			session.sessionManager.appendSessionInit({
				systemPrompt: session.agent.state.systemPrompt.join("\n\n"),
				task,
				tools: session.getActiveToolNames(),
				outputSchema,
			});

			abortSignal.addEventListener(
				"abort",
				() => {
					void session.abort();
				},
				{ once: true, signal: sessionAbortController.signal },
			);
			// Defensive: if the wall-clock timer (or external signal) fired during
			// the awaited setup above, the listener registration races the dispatch
			// and may not observe the already-fired abort event. Mirror it manually.
			if (abortSignal.aborted) {
				void session.abort();
			}

			const extensionRunner = session.extensionRunner;
			const pendingExtensionMessages: Promise<void>[] = [];
			if (extensionRunner) {
				extensionRunner.initialize(
					{
						sendMessage: (message, options) => {
							const sendPromise = session.sendCustomMessage(message, options).catch(e => {
								logger.error("Extension sendMessage failed", {
									error: e instanceof Error ? e.message : String(e),
								});
							});
							pendingExtensionMessages.push(sendPromise);
						},
						sendUserMessage: (content, options) => {
							const sendPromise = session.sendUserMessage(content, options).catch(e => {
								logger.error("Extension sendUserMessage failed", {
									error: e instanceof Error ? e.message : String(e),
								});
							});
							pendingExtensionMessages.push(sendPromise);
						},
						appendEntry: (customType, data) => {
							session.sessionManager.appendCustomEntry(customType, data);
						},
						setLabel: (targetId, label) => {
							session.sessionManager.appendLabelChange(targetId, label);
						},
						getActiveTools: () => session.getActiveToolNames(),
						getAllTools: () => session.getAllToolNames(),
						setActiveTools: (toolNames: string[]) =>
							session.setActiveToolsByName(toolNames.filter(name => !parentOwnedToolNames.has(name))),
						getCommands: () => getSessionSlashCommands(session),
						setModel: model => runExtensionSetModel(session, model),
						getThinkingLevel: () => session.thinkingLevel,
						setThinkingLevel: level => session.setThinkingLevel(level),
						getSessionName: () => session.sessionManager.getSessionName(),
						setSessionName: async name => {
							await session.sessionManager.setSessionName(name, "user");
						},
					},
					{
						getModel: () => session.model,
						isIdle: () => !session.isStreaming,
						abort: () => session.abort(),
						hasPendingMessages: () => session.queuedMessageCount > 0,
						shutdown: () => {},
						getContextUsage: () => session.getContextUsage(),
						getSystemPrompt: () => session.systemPrompt,
						compact: instructionsOrOptions => runExtensionCompact(session, instructionsOrOptions),
					},
				);
				extensionRunner.onError(err => {
					logger.error("Extension error", { path: err.extensionPath, error: err.error });
				});
				await awaitAbortable(extensionRunner.emit({ type: "session_start" }));
				while (pendingExtensionMessages.length > 0) {
					await awaitAbortable(Promise.all(pendingExtensionMessages.splice(0)));
				}
			}

			const MAX_YIELD_RETRIES = 3;
			unsubscribe = session.subscribe(event => {
				if (event.type === "auto_retry_start") {
					progress.retryState = {
						attempt: event.attempt,
						maxAttempts: event.maxAttempts,
						delayMs: event.delayMs,
						errorMessage: event.errorMessage,
						startedAtMs: Date.now(),
					};
					progress.retryFailure = undefined;
					scheduleProgress(true);
					return;
				}
				if (event.type === "auto_retry_end") {
					const attempt = progress.retryState?.attempt ?? event.attempt;
					progress.retryState = undefined;
					if (!event.success) {
						progress.retryFailure = {
							attempt,
							errorMessage: event.finalError ?? "Auto-retry failed",
						};
					}
					scheduleProgress(true);
					return;
				}
				if (isAgentEvent(event)) {
					try {
						processEvent(event);
					} catch (err) {
						logger.error("Subagent event processing failed", {
							error: err instanceof Error ? err.message : String(err),
						});
						requestAbort("terminate");
					}
				}
			});

			checkAbort();
			// Autoload skills via sendCustomMessage (same mechanic as /skill:<name>)
			if (options.autoloadSkills?.length) {
				for (const skill of options.autoloadSkills) {
					const { message } = await buildSkillPromptMessage(skill, "");
					await session.sendCustomMessage(
						{
							customType: SKILL_PROMPT_MESSAGE_TYPE,
							content: message,
							display: false,
							details: { name: skill.name, path: skill.filePath },
						},
						{ triggerTurn: false },
					);
				}
			}
			await awaitAbortable(session.prompt(task, { attribution: "agent" }));
			await awaitAbortable(session.waitForIdle());

			const reminderToolChoice = buildNamedToolChoice("yield", session.model);

			let retryCount = 0;
			while (!yieldCalled && retryCount < MAX_YIELD_RETRIES && !abortSignal.aborted) {
				// Skip reminders when the model returned a terminal error (e.g.
				// rate-limit cap hit, auth failure). Re-prompting would just
				// hit the same wall, multiplying the failure noise without
				// any chance of producing a yield.
				const lastBeforeReminder = session.getLastAssistantMessage();
				if (lastBeforeReminder?.stopReason === "error") break;
				try {
					retryCount++;
					const reminder = prompt.render(submitReminderTemplate, {
						retryCount,
						maxRetries: MAX_YIELD_RETRIES,
					});

					const isFinalRetry = retryCount >= MAX_YIELD_RETRIES;
					await awaitAbortable(
						session.prompt(reminder, {
							attribution: "agent",
							...(isFinalRetry && reminderToolChoice ? { toolChoice: reminderToolChoice } : {}),
						}),
					);
					await awaitAbortable(session.waitForIdle());
				} catch (err) {
					if (abortSignal.aborted || err instanceof ToolAbortError) {
						// Benign control-flow exit - user cancel (^C) or compaction aborting
						// pending operations both surface here as ToolAbortError. The outer
						// catch and finally already mark the run aborted; logging at ERROR
						// would spam operator dashboards with non-failures.
						logger.debug("Subagent prompt aborted", {
							reason: abortReason ?? "signal",
						});
					} else {
						logger.error("Subagent prompt failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}
			}

			await awaitAbortable(session.waitForIdle());
			if (!yieldCalled && !abortSignal.aborted) {
				exitCode = 0;
			}

			const lastAssistant = session.getLastAssistantMessage();
			if (lastAssistant) {
				if (lastAssistant.stopReason === "aborted") {
					aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
					if (aborted) {
						abortReasonText ??= resolveAbortReasonText();
					}
					exitCode = 1;
				} else if (lastAssistant.stopReason === "error") {
					exitCode = 1;
					error ??= lastAssistant.errorMessage || "Subagent failed";
				}
			}
		} catch (err) {
			exitCode = 1;
			if (!abortSignal.aborted) {
				error = err instanceof Error ? err.stack || err.message : String(err);
			}
		} finally {
			if (abortSignal.aborted) {
				aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
				if (aborted) {
					abortReasonText ??= resolveAbortReasonText();
				}
				if (exitCode === 0) exitCode = 1;
			}
			sessionAbortController.abort();
			if (unsubscribe) {
				try {
					unsubscribe();
				} catch {
					// Ignore unsubscribe errors
				}
				unsubscribe = null;
			}
			if (activeSession) {
				const session = activeSession;
				activeSession = null;
				const registry = AgentRegistry.global();
				const agentIdleTtlMs = Math.trunc(Number(settings.get("task.agentIdleTtlMs" as any) ?? 420_000) || 0);

				if (aborted) {
					registry.setStatus(id, "aborted");
					try {
						await untilAborted(AbortSignal.timeout(5000), () => session.dispose());
					} catch {}
				} else if (worktree !== undefined) {
					registry.setStatus(id, "parked");
					try {
						await untilAborted(AbortSignal.timeout(5000), () => session.dispose());
					} catch {}
					registry.detachSession(id);
				} else {
					registry.setStatus(id, "idle");
					AgentLifecycleManager.global().adopt(id, {
						idleTtlMs: agentIdleTtlMs,
						revive: reviveSession ?? undefined,
					});
				}
			}
		}

		return {
			exitCode,
			error,
			aborted,
			abortReason: aborted ? abortReasonText : undefined,
			durationMs: Date.now() - startTime,
		};
	};

	const done = await runSubagent();
	resolved = true;
	listenerController.abort();
	if (runtimeTimeoutId !== undefined) {
		clearTimeout(runtimeTimeoutId);
		runtimeTimeoutId = undefined;
	}

	if (progressTimeoutId) {
		clearTimeout(progressTimeoutId);
		progressTimeoutId = null;
	}

	let exitCode = done.exitCode;
	if (done.error) {
		stderr = done.error;
	}

	// Use final output if available, otherwise accumulated output
	let rawOutput = finalOutputChunks.length > 0 ? finalOutputChunks.join("") : outputChunks.join("");
	if (!rawOutput && recentOutputTail) {
		rawOutput = recentOutputTail;
	} else if (!rawOutput && progress.recentOutput.length > 0) {
		rawOutput = progress.recentOutput.join("\n");
	}

	// Subagent Observability: Always emit a diagnostic trace when a subagent is
	// cancelled or aborted. We populate rawOutput (if empty) AND append to stderr
	// so the trace is guaranteed to display in both the TUI renderer and task summary.
	if (done.aborted || signal?.aborted) {
		const diagnosticLines: string[] = [];
		if (progress.currentTool) {
			const elapsed = progress.currentToolStartMs
				? formatDuration(Math.max(0, Date.now() - progress.currentToolStartMs))
				: "unknown";
			diagnosticLines.push(
				`Blocked In-Flight Tool: ${progress.currentTool}(${progress.currentToolArgs || ""}) [running for ${elapsed}]`,
			);
		}
		if (progress.recentTools.length > 0) {
			diagnosticLines.push(
				"Recent Completed Tool Calls:\n" +
					progress.recentTools
						.map(
							t =>
								`  - ${t.tool}(${t.args || ""}) [finished ${formatDuration(Math.max(0, Date.now() - t.endMs))} ago]`,
						)
						.join("\n"),
			);
		}
		if (progress.lastIntent) {
			diagnosticLines.push(`Last Agent Intent: ${progress.lastIntent}`);
		}
		diagnosticLines.push(`Total Tools Executed Before Cancel: ${progress.toolCount}`);
		if (progress.toolCount === 0 && !progress.currentTool) {
			diagnosticLines.push(
				"Agent made no tool calls - it likely hung during LLM generation or was cancelled before its first action.",
			);
		}
		const diagnosticTrace = `[Subagent Diagnostic Trace]\n${diagnosticLines.join("\n")}`;
		if (!rawOutput) {
			rawOutput = diagnosticTrace;
		}
		stderr = stderr ? `${stderr}\n\n${diagnosticTrace}` : diagnosticTrace;
	}
	const yieldItems = progress.extractedToolData?.yield as YieldItem[] | undefined;
	const reportFindingDetails = progress.extractedToolData?.report_finding as ReportFindingDetails[] | undefined;
	const reportFindings: ReviewFinding[] | undefined = reportFindingDetails?.map(toReviewFinding);
	const finalized = finalizeSubprocessOutput({
		rawOutput,
		exitCode,
		stderr,
		doneAborted: Boolean(done.aborted),
		signalAborted: Boolean(signal?.aborted),
		yieldItems,
		reportFindings,
		outputSchema,
	});
	rawOutput = finalized.rawOutput;
	exitCode = finalized.exitCode;
	stderr = finalized.stderr;

	if (exitCode === 0 && !done.aborted && !signal?.aborted) {
		// Opt-in compile gate. Default OFF: a whole-repo type error or a missing
		// toolchain would otherwise fail otherwise-successful runs, and every
		// code subagent would pay the check cost. Only run when explicitly
		// enabled via the task.subagentCompileCheck setting (or the option).
		const compileCheckEnabled =
			options.subagentCompileCheck ?? options.settings?.get("task.subagentCompileCheck") ?? false;
		if (compileCheckEnabled) {
			const workspaceDir = worktree ?? cwd;
			try {
				const hasTsConfig = await fs
					.stat(path.join(workspaceDir, "tsconfig.json"))
					.then(s => s.isFile())
					.catch(() => false);
				const hasCargoToml = await fs
					.stat(path.join(workspaceDir, "Cargo.toml"))
					.then(s => s.isFile())
					.catch(() => false);

				const failure = hasTsConfig
					? await runCompileCheck("tsc", workspaceDir, signal)
					: hasCargoToml
						? await runCompileCheck("cargo", workspaceDir, signal)
						: undefined;
				if (failure) {
					exitCode = 1;
					stderr = failure;
				}
			} catch (err) {
				logger.warn("Subagent compilation check failed to run", { error: String(err) });
			}
		}
	}

	const lastYield = yieldItems?.[yieldItems.length - 1];
	const yieldAbortReason = lastYield?.status === "aborted" ? lastYield.error || "Subagent aborted task" : undefined;
	const { abortedViaYield, hasYield } = finalized;
	const { content: truncatedOutput, truncated } = truncateTail(rawOutput, {
		maxBytes: MAX_OUTPUT_BYTES,
		maxLines: MAX_OUTPUT_LINES,
	});

	// Write output artifact (input and jsonl already written in real-time)
	// Compute output metadata for agent:// URL integration
	let outputMeta: { lineCount: number; charCount: number } | undefined;
	let outputPath: string | undefined;
	if (options.artifactsDir) {
		outputPath = path.join(options.artifactsDir, `${id}.md`);
		try {
			await Bun.write(outputPath, rawOutput);
			outputMeta = {
				lineCount: rawOutput.split("\n").length,
				charCount: rawOutput.length,
			};
		} catch {
			// Non-fatal
		}
	}

	// Update final progress. A wall-clock timeout always wins: if the runtime
	// limit fired we report aborted/failed regardless of whether a yield landed
	// while we were tearing the session down. The yield data is still surfaced
	// to the caller via `progress.extractedToolData`, but the exit status must
	// reflect the timeout so on-call doesn't mistake a stuck run for success.
	if (runtimeLimitExceeded && exitCode === 0) {
		exitCode = 1;
	}
	const wasAborted =
		runtimeLimitExceeded || abortedViaYield || (!hasYield && (done.aborted || signal?.aborted || false));
	const finalAbortReason = wasAborted
		? runtimeLimitExceeded
			? resolveAbortReasonText()
			: abortedViaYield
				? yieldAbortReason
				: (done.abortReason ?? (signal?.aborted ? resolveSignalAbortReason() : resolveAbortReasonText()))
		: undefined;
	progress.status = wasAborted ? "aborted" : exitCode === 0 ? "completed" : "failed";
	scheduleProgress(true);

	// Emit lifecycle end event after finalization so yield status is reflected
	if (options.eventBus) {
		options.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			agent: agent.name,
			agentSource: agent.source,
			description: options.description,
			status: progress.status as "completed" | "failed" | "aborted",
			sessionFile: subtaskSessionFile,
			index,
		});
	}

	return {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		task,
		assignment,
		description: options.description,
		lastIntent: progress.lastIntent,
		exitCode,
		output: truncatedOutput,
		stderr,
		truncated: Boolean(truncated),
		durationMs: Date.now() - startTime,
		tokens: progress.tokens,
		contextTokens: progress.contextTokens,
		contextWindow: progress.contextWindow,
		modelOverride,
		resolvedModel: progress.resolvedModel,
		error: exitCode !== 0 && stderr ? stderr : undefined,
		aborted: wasAborted,
		abortReason: finalAbortReason,
		usage: hasUsage ? accumulatedUsage : undefined,
		outputPath,
		extractedToolData: progress.extractedToolData,
		retryFailure: progress.retryFailure,
		outputMeta,
	};
}

export async function runSubprocessWithQa(
	options: ExecutorOptions,
	agents: AgentDefinition[],
	originalAssignment: string,
): Promise<SingleResult> {
	let currentAssignment = originalAssignment;
	let currentOptions = { ...options };
	let attempts = 0;
	const maxAttempts = 3;

	while (attempts < maxAttempts) {
		attempts++;
		const result = await runSubprocess(currentOptions);
		if (result.exitCode !== 0 || result.aborted) {
			const verificationGateEnabled = options.settings?.get("task.verificationGate" as any) !== false;
			if (
				verificationGateEnabled &&
				!result.aborted &&
				attempts < maxAttempts &&
				result.stderr &&
				(result.stderr.includes("compilation check failed") ||
					result.stderr.includes("Cargo check failed") ||
					result.stderr.includes("TypeScript compilation check failed") ||
					result.stderr.includes("check failed:"))
			) {
				currentAssignment = `${originalAssignment}\n\n[VERIFICATION GATE FAILED (Attempt ${attempts}/${maxAttempts})]\n${result.stderr}\n\nPlease correct the errors and verify that the implementation compiles and passes cleanly.`;
				currentOptions = {
					...options,
					assignment: currentAssignment,
					task: currentAssignment,
				};
				continue;
			}
			return result;
		}

		const workspacePath = options.worktree ?? options.cwd;
		const qaReviewEnabled = options.settings?.get("task.autoReview" as any) === true;
		if (!qaReviewEnabled) {
			return result;
		}

		const hasChanges = await git.diff.has(workspacePath).catch(() => false);
		if (!hasChanges) {
			return result;
		}

		if (options.agent.name === "spec-reviewer" || options.agent.name === "reviewer") {
			return result;
		}

		// 1. Run spec-reviewer
		const specAgent = agents.find(a => a.name === "spec-reviewer");
		if (specAgent) {
			const specOptions: ExecutorOptions = {
				...options,
				id: `${options.id}-spec-review-${attempts}`,
				agent: specAgent,
				assignment: `Review this diff against the task: "${originalAssignment}"`,
				task: `Review this diff against the task: "${originalAssignment}"`,
				outputSchema: specAgent.output,
			};
			const specResult = await runSubprocess(specOptions);
			if (specResult.exitCode === 0 && !specResult.aborted) {
				const yieldItems = specResult.extractedToolData?.yield as any[] | undefined;
				const specData = yieldItems?.[yieldItems.length - 1]?.data as
					| { overall_correctness: string; explanation: string }
					| undefined;
				if (specData && specData.overall_correctness !== "correct") {
					currentAssignment = `${originalAssignment}\n\n[SPEC COMPLIANCE FEEDBACK (Attempt ${attempts})]\nThe spec compliance reviewer rejected the changes with the following explanation:\n${specData.explanation}\n\nPlease correct the implementation.`;
					currentOptions = {
						...options,
						assignment: currentAssignment,
						task: currentAssignment,
					};
					continue;
				}
			}
		}

		// 2. Run code-quality reviewer
		const qualityAgent = agents.find(a => a.name === "reviewer");
		if (qualityAgent) {
			const qualityOptions: ExecutorOptions = {
				...options,
				id: `${options.id}-quality-review-${attempts}`,
				agent: qualityAgent,
				assignment: "Review the quality of this diff",
				task: "Review the quality of this diff",
				outputSchema: qualityAgent.output,
			};
			const qualityResult = await runSubprocess(qualityOptions);
			if (qualityResult.exitCode === 0 && !qualityResult.aborted) {
				const yieldItems = qualityResult.extractedToolData?.yield as any[] | undefined;
				const qualityData = yieldItems?.[yieldItems.length - 1]?.data as
					| { overall_correctness: string; explanation: string }
					| undefined;
				if (qualityData && qualityData.overall_correctness !== "correct") {
					const findingsText = (qualityResult.extractedToolData?.report_finding ?? [])
						.map((f: any) => `- [P${f.priority}] ${f.title}: ${f.body}`)
						.join("\n");
					currentAssignment = `${originalAssignment}\n\n[CODE QUALITY FEEDBACK (Attempt ${attempts})]\nThe code quality reviewer rejected the changes with the following feedback:\n${qualityData.explanation}\n\nFindings:\n${findingsText}\n\nPlease correct the implementation.`;
					currentOptions = {
						...options,
						assignment: currentAssignment,
						task: currentAssignment,
					};
					continue;
				}
			}
		}

		return result;
	}

	return {
		...options,
		exitCode: 1,
		output: "",
		stderr: `QA Review loop failed: Exceeded maximum retry limit of ${maxAttempts} without passing reviews.`,
		truncated: false,
		durationMs: 0,
		tokens: 0,
		error: `QA Review loop failed: Exceeded maximum retry limit of ${maxAttempts} without passing reviews.`,
		retryFailure: true,
	} as any;
}

export interface ResumeExecutorOptions {
	session: AgentSession;
	id: string;
	agent: AgentDefinition;
	task: string;
	assignment?: string;
	description?: string;
	index: number;
	parentToolCallId?: string;
	outputSchema?: unknown;
	signal?: AbortSignal;
	onProgress?: (progress: AgentProgress) => void;
	eventBus?: EventBus;
	settings?: Settings;
	artifactsDir?: string;
}

export function buildToolGuidance(toolNames: string[]): string {
	const names = new Set(toolNames);
	const lines: string[] = [];
	if (names.has("read")) lines.push("- Use the read tool instead of cat/head/tail");
	if (names.has("edit")) lines.push("- Use the edit tool instead of sed/awk");
	if (names.has("write")) lines.push("- Use the write tool instead of echo/heredoc");
	if (names.has("find")) lines.push("- Use the find tool instead of bash find/ls for file search");
	if (names.has("grep")) lines.push("- Use the grep tool instead of bash grep/rg for content search");
	return lines.join("\n");
}

export async function resumeSubprocess(options: ResumeExecutorOptions): Promise<SingleResult> {
	const { session, id, agent, task, assignment, index, signal, onProgress } = options;
	const startTime = Date.now();

	if (signal?.aborted) {
		return {
			index,
			id,
			agent: agent.name,
			agentSource: agent.source,
			task,
			assignment,
			description: options.description,
			exitCode: 1,
			output: "",
			stderr: "Cancelled before start",
			truncated: false,
			durationMs: 0,
			tokens: 0,
			error: "Cancelled before start",
			aborted: true,
			abortReason: "Cancelled before start",
		};
	}

	const progress: AgentProgress = {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		status: "running",
		task,
		assignment,
		description: options.description,
		lastIntent: undefined,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};

	let unsubscribe: (() => void) | null = null;
	const sessionAbortController = new AbortController();
	const abortSignal = signal
		? AbortSignal.any([signal, sessionAbortController.signal])
		: sessionAbortController.signal;

	let exitCode = 1;
	let aborted = false;
	let abortReason: string | undefined;
	let abortReasonText: string | undefined;
	let yieldCalled = false;
	const runtimeLimitExceeded = false;
	let truncatedOutput = "";
	const stderr = "";
	const truncated = false;
	let hasUsage = false;
	const accumulatedUsage: any = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const outputMeta: any = undefined;

	const scheduleProgress = (immediate = false) => {
		if (onProgress) onProgress(progress);
	};

	const checkAbort = () => {
		if (abortSignal.aborted) {
			const err = new Error("Aborted");
			err.name = "AbortError";
			throw err;
		}
	};

	const requestAbort = (reason: string) => {
		abortReason = reason;
		sessionAbortController.abort();
	};

	const awaitAbortable = async <T>(promise: Promise<T>): Promise<T> => {
		checkAbort();
		const { promise: abortPromise, reject } = Promise.withResolvers<never>();
		const onAbort = () => {
			try {
				checkAbort();
			} catch (err) {
				reject(err);
			}
		};
		abortSignal.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([promise, abortPromise]);
		} finally {
			abortSignal.removeEventListener("abort", onAbort);
		}
	};

	if (options.eventBus) {
		options.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			agent: agent.name,
			parentToolCallId: options.parentToolCallId,
			agentSource: agent.source,
			description: options.description,
			status: "started",
			index,
		});
	}

	try {
		const MAX_YIELD_RETRIES = 3;
		unsubscribe = session.subscribe(event => {
			if (event.type === "auto_retry_start") {
				progress.retryState = {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
					startedAtMs: Date.now(),
				};
				progress.retryFailure = undefined;
				scheduleProgress(true);
				return;
			}
			if (event.type === "auto_retry_end") {
				const attempt = progress.retryState?.attempt ?? event.attempt;
				progress.retryState = undefined;
				if (!event.success) {
					progress.retryFailure = {
						attempt,
						errorMessage: event.finalError ?? "Auto-retry failed",
					};
				}
				scheduleProgress(true);
				return;
			}
			if (isAgentEvent(event)) {
				try {
					if (event.type === "agent_start") {
						progress.status = "running";
						scheduleProgress(true);
					} else if (event.type === "agent_end") {
						progress.status = aborted ? "aborted" : exitCode === 0 ? "completed" : "failed";
						scheduleProgress(true);
					} else if (event.type === "tool_execution_start") {
						progress.toolCount++;
						progress.currentTool = event.toolName;
						progress.currentToolArgs = event.args;
						progress.currentToolStartMs = Date.now();
						scheduleProgress(true);
					} else if (event.type === "tool_execution_end") {
						const argsToUse = progress.currentToolArgs;
						progress.currentTool = undefined;
						progress.currentToolArgs = undefined;
						progress.currentToolStartMs = undefined;
						if (event.toolName === "yield") {
							yieldCalled = true;
							try {
								const parsed = typeof argsToUse === "string" ? JSON.parse(argsToUse) : argsToUse;
								if (parsed && typeof parsed === "object" && "data" in parsed) {
									const data = parsed.data;
									truncatedOutput = typeof data === "string" ? data : JSON.stringify(data, null, 2);
								} else {
									truncatedOutput = JSON.stringify(argsToUse);
								}
							} catch {
								truncatedOutput = JSON.stringify(argsToUse);
							}
						} else {
							progress.recentTools.unshift({
								tool: event.toolName,
								args: typeof argsToUse === "string" ? argsToUse : JSON.stringify(argsToUse),
								endMs: Date.now(),
							});
							if (progress.recentTools.length > 5) progress.recentTools.pop();
						}
						scheduleProgress();
					} else if (event.type === "message_end") {
						if (event.message && event.message.role === "assistant") {
							const messageUsage = (event.message as any).usage;
							if (messageUsage && typeof messageUsage === "object") {
								hasUsage = true;
								accumulatedUsage.input += messageUsage.input ?? 0;
								accumulatedUsage.output += messageUsage.output ?? 0;
								accumulatedUsage.cacheRead += messageUsage.cacheRead ?? 0;
								accumulatedUsage.cacheWrite += messageUsage.cacheWrite ?? 0;

								const usageTokens =
									(messageUsage.input ?? 0) + (messageUsage.output ?? 0) + (messageUsage.cacheWrite ?? 0);
								progress.tokens += usageTokens;
								progress.contextTokens = messageUsage.totalTokens;
							}
						}
						scheduleProgress();
					}
				} catch {
					requestAbort("terminate");
				}
			}
		});

		checkAbort();
		await awaitAbortable(session.prompt(task, { attribution: "agent" }));
		await awaitAbortable(session.waitForIdle());

		// const reminderToolChoice = undefined; // We skip reminderToolChoice logic for simplicity or rebuild it if needed

		let retryCount = 0;
		while (!yieldCalled && retryCount < MAX_YIELD_RETRIES && !abortSignal.aborted) {
			const lastBeforeReminder = session.getLastAssistantMessage();
			if (lastBeforeReminder?.stopReason === "error") break;
			try {
				retryCount++;
				const reminder = prompt.render(submitReminderTemplate, {
					retryCount,
					maxRetries: MAX_YIELD_RETRIES,
				});

				// const isFinalRetry = retryCount >= MAX_YIELD_RETRIES;
				await awaitAbortable(
					session.prompt(reminder, {
						attribution: "agent",
					}),
				);
				await awaitAbortable(session.waitForIdle());
			} catch (err) {
				if (abortSignal.aborted || err instanceof ToolAbortError) {
					// ignore
				} else {
					// ignore
				}
			}
		}

		await awaitAbortable(session.waitForIdle());
		if (!yieldCalled && !abortSignal.aborted) {
			exitCode = 0;
		}

		const lastAssistant = session.getLastAssistantMessage();
		if (lastAssistant) {
			if (lastAssistant.stopReason === "aborted") {
				aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
				exitCode = 1;
			} else if (lastAssistant.stopReason === "error") {
				exitCode = 1;
			}
		}
	} catch {
		exitCode = 1;
	} finally {
		if (abortSignal.aborted) {
			aborted = abortReason === "signal" || runtimeLimitExceeded || abortReason === undefined;
			if (exitCode === 0) exitCode = 1;
		}
		sessionAbortController.abort();
		if (unsubscribe) {
			try {
				unsubscribe();
			} catch {}
			unsubscribe = null;
		}
		AgentRegistry.global().setStatus(id, "idle");
	}

	return {
		index,
		id,
		agent: agent.name,
		agentSource: agent.source,
		task,
		assignment,
		description: options.description,
		lastIntent: progress.lastIntent,
		exitCode,
		output: truncatedOutput,
		stderr,
		truncated: Boolean(truncated),
		durationMs: Date.now() - startTime,
		tokens: progress.tokens,
		contextTokens: progress.contextTokens,
		contextWindow: progress.contextWindow,
		error: exitCode !== 0 && stderr ? stderr : undefined,
		aborted,
		abortReason: aborted ? abortReasonText : undefined,
		usage: hasUsage ? accumulatedUsage : undefined,
		extractedToolData: progress.extractedToolData,
		retryFailure: progress.retryFailure,
		outputMeta,
	};
}
