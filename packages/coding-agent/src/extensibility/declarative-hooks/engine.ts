/**
 * Declarative Hooks Engine (`hooks.json`).
 *
 * Implements the Google Antigravity hooks specification, enabling teams to enforce
 * pre-tool validation, post-tool linting, session initialization, and lifecycle monitoring.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	DeclarativeHookDef,
	DeclarativeLifecycleEvent,
	HookExecResult,
	HookHandlerConfig,
	HooksJsonFile,
	LifecycleHookResult,
	PostToolGateResult,
	PreToolGateResult,
} from "./types";

export class DeclarativeHooksEngine {
	private hookDefs = new Map<string, DeclarativeHookDef>();

	public static getInstance(): DeclarativeHooksEngine {
		const key = Symbol.for("aery.declarativeHooksEngine.instance");
		if (!(globalThis as any)[key]) {
			(globalThis as any)[key] = new DeclarativeHooksEngine();
		}
		return (globalThis as any)[key];
	}

	public clear(): void {
		this.hookDefs.clear();
	}

	/**
	 * Fast-path check so hot paths avoid serializing payloads when no matching hooks exist.
	 */
	public hasHooksFor(event: keyof DeclarativeHookDef): boolean {
		for (const def of this.hookDefs.values()) {
			if (def.enabled === false) continue;
			const handlers = def[event];
			if (Array.isArray(handlers) && handlers.length > 0) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Register an in-memory declarative hook definition.
	 */
	public registerHook(name: string, def: DeclarativeHookDef): void {
		if (def.enabled !== false) {
			this.hookDefs.set(name, def);
		}
	}

	/**
	 * Loads hooks from standard locations:
	 * 1. <workspace>/.agents/hooks.json
	 * 2. <workspace>/.aery/hooks.json
	 * 3. ~/.aery/hooks.json
	 * 4. ~/.gemini/config/hooks.json
	 */
	public async loadFromWorkspace(workspaceDir?: string): Promise<string[]> {
		const candidates: string[] = [
			path.join(os.homedir(), ".aery", "hooks.json"),
			path.join(os.homedir(), ".gemini", "config", "hooks.json"),
		];

		if (workspaceDir) {
			candidates.unshift(path.join(workspaceDir, ".agents", "hooks.json"));
			candidates.unshift(path.join(workspaceDir, ".aery", "hooks.json"));
		}

		const loadedFiles: string[] = [];

		for (const filePath of candidates) {
			if (fs.existsSync(filePath)) {
				try {
					const content = await fs.promises.readFile(filePath, "utf-8");
					const parsed = JSON.parse(content) as HooksJsonFile;
					for (const [name, def] of Object.entries(parsed)) {
						this.registerHook(name, def);
					}
					loadedFiles.push(filePath);
				} catch (err) {
					console.error(`Failed to load hooks.json at ${filePath}:`, err);
				}
			}
		}

		return loadedFiles;
	}

	private getPluginEnv(def: DeclarativeHookDef): Record<string, string> {
		const env: Record<string, string> = {};
		if (def.pluginRoot) {
			env.PLUGIN_ROOT = def.pluginRoot;
			const pluginId = def.pluginId ?? path.basename(def.pluginRoot);
			const pluginData = path.join(os.homedir(), ".aery", "plugin-data", pluginId);
			env.PLUGIN_DATA = pluginData;
			try {
				fs.mkdirSync(pluginData, { recursive: true });
			} catch {}
		}
		return env;
	}

	/**
	 * Matches tool names against hook matcher patterns.
	 * Supports aliases like run_command <-> bash and edit_file <-> edit.
	 */
	public matches(matcher: string, toolName: string): boolean {
		if (!matcher || matcher === "*") return true;

		const targets = matcher
			.split(/[,|]/)
			.map(s => s.trim().toLowerCase())
			.filter(Boolean);

		const normalizedTool = toolName.toLowerCase();
		const equivalentNames = new Set<string>([normalizedTool]);

		if (normalizedTool === "run_command" || normalizedTool === "bash") {
			equivalentNames.add("run_command");
			equivalentNames.add("bash");
		}
		if (normalizedTool === "edit" || normalizedTool === "edit_file") {
			equivalentNames.add("edit");
			equivalentNames.add("edit_file");
		}
		if (normalizedTool === "write" || normalizedTool === "write_file") {
			equivalentNames.add("write");
			equivalentNames.add("write_file");
		}
		if (normalizedTool === "read" || normalizedTool === "read_file") {
			equivalentNames.add("read");
			equivalentNames.add("read_file");
		}

		for (const target of targets) {
			if (target === "*") return true;
			for (const eq of equivalentNames) {
				if (target === eq) return true;
				// Simple wildcard support e.g. "git*" or "edit*"
				if (target.includes("*")) {
					const regex = new RegExp(`^${target.replace(/\*/g, ".*")}$`, "i");
					if (regex.test(eq)) return true;
				}
			}
		}

		return false;
	}

	/**
	 * Executes SessionStart hooks.
	 */
	public async executeSessionStart(workspaceDir: string): Promise<void> {
		for (const def of this.hookDefs.values()) {
			if (def.enabled === false || !def.SessionStart) continue;
			for (const handler of def.SessionStart) {
				await this.runHandler(handler, workspaceDir, {
					AERY_EVENT: "SessionStart",
					AGY_EVENT: "SessionStart",
					AERY_WORKSPACE: workspaceDir,
					AGY_WORKSPACE: workspaceDir,
				});
			}
		}
	}

	/**
	 * Executes PreToolUse hooks. Non-zero exit code halts tool execution.
	 */
	public async executePreToolUse(
		toolName: string,
		toolParams: unknown,
		workspaceDir: string,
		lastUserInput?: string,
	): Promise<PreToolGateResult> {
		const inputJson = typeof toolParams === "string" ? toolParams : JSON.stringify(toolParams ?? {});
		const stdinPayload = JSON.stringify({
			tool: toolName,
			input: typeof toolParams === "string" ? toolParams : (toolParams ?? {}),
			lastUserInput: lastUserInput || "",
		});

		for (const [hookName, def] of this.hookDefs.entries()) {
			if (def.enabled === false || !def.PreToolUse) continue;

			for (const group of def.PreToolUse) {
				if (!this.matches(group.matcher, toolName)) continue;

				for (const handler of group.hooks) {
					const result = await this.runHandler(
						handler,
						workspaceDir,
						{
							...this.getPluginEnv(def),
							AERY_EVENT: "PreToolUse",
							AGY_EVENT: "PreToolUse",
							AERY_TOOL_NAME: toolName,
							AGY_TOOL_NAME: toolName,
							AERY_TOOL_INPUT: inputJson,
							AGY_TOOL_INPUT: inputJson,
							AERY_LAST_USER_INPUT: lastUserInput || "",
							AGY_LAST_USER_INPUT: lastUserInput || "",
							AERY_WORKSPACE: workspaceDir,
							AGY_WORKSPACE: workspaceDir,
						},
						stdinPayload,
					);

					if (!result.success) {
						return {
							allowed: false,
							reason: `Hook '${hookName}' blocked tool '${toolName}': ${result.stderr.trim() || result.stdout.trim() || `Exit code ${result.exitCode}`}`,
							stdout: result.stdout,
							stderr: result.stderr,
						};
					}
				}
			}
		}

		return { allowed: true };
	}

	/**
	 * Executes PostToolUse hooks. Collects any output or warnings.
	 */
	public async executePostToolUse(
		toolName: string,
		toolParams: unknown,
		toolResult: unknown,
		workspaceDir: string,
		lastUserInput?: string,
	): Promise<PostToolGateResult> {
		const inputJson = typeof toolParams === "string" ? toolParams : JSON.stringify(toolParams ?? {});
		const outputText = typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult ?? {});
		const stdinPayload = JSON.stringify({
			tool: toolName,
			input: typeof toolParams === "string" ? toolParams : (toolParams ?? {}),
			output: toolResult,
			lastUserInput: lastUserInput || "",
		});

		const warnings: string[] = [];

		for (const [hookName, def] of this.hookDefs.entries()) {
			if (def.enabled === false || !def.PostToolUse) continue;

			for (const group of def.PostToolUse) {
				if (!this.matches(group.matcher, toolName)) continue;

				for (const handler of group.hooks) {
					const result = await this.runHandler(
						handler,
						workspaceDir,
						{
							...this.getPluginEnv(def),
							AERY_EVENT: "PostToolUse",
							AGY_EVENT: "PostToolUse",
							AERY_TOOL_NAME: toolName,
							AGY_TOOL_NAME: toolName,
							AERY_TOOL_INPUT: inputJson,
							AGY_TOOL_INPUT: inputJson,
							AERY_TOOL_OUTPUT: outputText,
							AGY_TOOL_OUTPUT: outputText,
							AERY_LAST_USER_INPUT: lastUserInput || "",
							AGY_LAST_USER_INPUT: lastUserInput || "",
							AERY_WORKSPACE: workspaceDir,
							AGY_WORKSPACE: workspaceDir,
						},
						stdinPayload,
					);

					if (!result.success && (result.stderr || result.stdout)) {
						warnings.push(
							`Hook '${hookName}' warning on '${toolName}': ${(result.stderr || result.stdout).trim()}`,
						);
					}
				}
			}
		}

		return { warnings };
	}

	/**
	 * Executes PostToolUseFailure hooks when a tool throws or aborts with an error.
	 */
	public async executePostToolUseFailure(
		toolName: string,
		toolParams: unknown,
		errorMessage: string,
		workspaceDir: string,
		lastUserInput?: string,
	): Promise<PostToolGateResult> {
		if (!this.hasHooksFor("PostToolUseFailure")) {
			return { warnings: [] };
		}
		const inputJson = typeof toolParams === "string" ? toolParams : JSON.stringify(toolParams ?? {});
		const stdinPayload = JSON.stringify({
			event: "PostToolUseFailure",
			tool: toolName,
			input: typeof toolParams === "string" ? toolParams : (toolParams ?? {}),
			error: errorMessage,
			lastUserInput: lastUserInput || "",
		});
		const warnings: string[] = [];

		for (const [hookName, def] of this.hookDefs.entries()) {
			if (def.enabled === false || !def.PostToolUseFailure) continue;
			for (const group of def.PostToolUseFailure) {
				if (!this.matches(group.matcher, toolName)) continue;
				for (const handler of group.hooks) {
					const result = await this.runHandler(
						handler,
						workspaceDir,
						{
							...this.getPluginEnv(def),
							AERY_EVENT: "PostToolUseFailure",
							AGY_EVENT: "PostToolUseFailure",
							AERY_TOOL_NAME: toolName,
							AGY_TOOL_NAME: toolName,
							AERY_TOOL_INPUT: inputJson,
							AGY_TOOL_INPUT: inputJson,
							AERY_TOOL_ERROR: errorMessage,
							AERY_LAST_USER_INPUT: lastUserInput || "",
							AERY_WORKSPACE: workspaceDir,
							AGY_WORKSPACE: workspaceDir,
						},
						stdinPayload,
					);
					if (!result.success && (result.stderr || result.stdout)) {
						warnings.push(
							`Hook '${hookName}' warning on failed '${toolName}': ${(result.stderr || result.stdout).trim()}`,
						);
					}
				}
			}
		}

		return { warnings };
	}

	/**
	 * Executes a general declarative lifecycle event (SessionEnd, UserPromptSubmit,
	 * PreCompact, PostCompact, SubagentStart, SubagentStop, WorktreeCreate, WorktreeRemove, etc.).
	 */
	public async executeLifecycleEvent(
		event: DeclarativeLifecycleEvent,
		workspaceDir: string,
		extraEnv?: Record<string, string>,
		stdinPayload?: string,
		options?: { blockOnFailure?: boolean },
	): Promise<LifecycleHookResult> {
		if (!this.hasHooksFor(event)) {
			return { allowed: true, warnings: [] };
		}
		const warnings: string[] = [];
		const payload =
			stdinPayload ??
			JSON.stringify({
				event,
				workspace: workspaceDir,
				...(extraEnv ?? {}),
			});

		for (const [hookName, def] of this.hookDefs.entries()) {
			if (def.enabled === false) continue;
			const handlers = def[event];
			if (!handlers || handlers.length === 0) continue;

			for (const handler of handlers) {
				const result = await this.runHandler(
					handler,
					workspaceDir,
					{
						...this.getPluginEnv(def),
						...(extraEnv ?? {}),
						AERY_EVENT: event,
						AGY_EVENT: event,
						AERY_WORKSPACE: workspaceDir,
						AGY_WORKSPACE: workspaceDir,
					},
					payload,
				);
				if (!result.success) {
					const detail = result.stderr.trim() || result.stdout.trim() || `Exit code ${result.exitCode}`;
					if (options?.blockOnFailure) {
						return {
							allowed: false,
							reason: `Hook '${hookName}' blocked '${event}': ${detail}`,
							warnings,
						};
					}
					warnings.push(`Hook '${hookName}' warning on '${event}': ${detail}`);
				}
			}
		}

		return { allowed: true, warnings };
	}

	/**
	 * Executes PreInvocation hooks.
	 */
	public async executePreInvocation(workspaceDir: string): Promise<void> {
		for (const def of this.hookDefs.values()) {
			if (def.enabled === false || !def.PreInvocation) continue;
			for (const handler of def.PreInvocation) {
				await this.runHandler(handler, workspaceDir, {
					...this.getPluginEnv(def),
					AERY_EVENT: "PreInvocation",
					AGY_EVENT: "PreInvocation",
					AERY_WORKSPACE: workspaceDir,
				});
			}
		}
	}

	/**
	 * Executes PostInvocation hooks.
	 */
	public async executePostInvocation(workspaceDir: string): Promise<void> {
		for (const def of this.hookDefs.values()) {
			if (def.enabled === false || !def.PostInvocation) continue;
			for (const handler of def.PostInvocation) {
				await this.runHandler(handler, workspaceDir, {
					...this.getPluginEnv(def),
					AERY_EVENT: "PostInvocation",
					AGY_EVENT: "PostInvocation",
					AERY_WORKSPACE: workspaceDir,
				});
			}
		}
	}

	/**
	 * Executes Stop hooks on session teardown.
	 * Passes continuation_active to prevent recursion loops in verification hooks.
	 */
	public async executeStop(
		workspaceDir: string,
		options?: { continuationActive?: boolean; lastUserInput?: string },
	): Promise<void> {
		const continuationActive = options?.continuationActive ?? false;
		const stopPayload = JSON.stringify({
			event: "Stop",
			continuation_active: continuationActive,
			workspace: workspaceDir,
			last_user_input: options?.lastUserInput ?? "",
		});

		for (const def of this.hookDefs.values()) {
			if (def.enabled === false || !def.Stop) continue;
			for (const handler of def.Stop) {
				await this.runHandler(
					handler,
					workspaceDir,
					{
						...this.getPluginEnv(def),
						AERY_EVENT: "Stop",
						AGY_EVENT: "Stop",
						AERY_WORKSPACE: workspaceDir,
						AGY_WORKSPACE: workspaceDir,
						AERY_CONTINUATION_ACTIVE: continuationActive ? "true" : "false",
						AGY_CONTINUATION_ACTIVE: continuationActive ? "true" : "false",
					},
					stopPayload,
				);
			}
		}
	}

	private async runHandler(
		handler: HookHandlerConfig,
		cwd: string,
		envAdditions: Record<string, string>,
		stdinData?: string,
	): Promise<HookExecResult> {
		const timeoutMs = (handler.timeout ?? 15) * 1000;

		return new Promise<HookExecResult>(resolve => {
			const env = { ...process.env, ...envAdditions };
			let stdout = "";
			let stderr = "";

			const child = spawn("bash", ["-c", handler.command], {
				cwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});

			const timer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {}
				resolve({
					success: false,
					stdout,
					stderr: `${stderr}\nHook timed out after ${handler.timeout ?? 15}s`,
					exitCode: 124,
				});
			}, timeoutMs);
			timer.unref?.();

			if (stdinData && child.stdin) {
				try {
					child.stdin.write(stdinData);
					child.stdin.end();
				} catch {}
			}

			child.stdout?.on("data", chunk => {
				stdout += chunk.toString();
			});

			child.stderr?.on("data", chunk => {
				stderr += chunk.toString();
			});

			child.on("close", code => {
				clearTimeout(timer);
				resolve({
					success: code === 0,
					stdout,
					stderr,
					exitCode: code ?? 1,
				});
			});

			child.on("error", err => {
				clearTimeout(timer);
				resolve({
					success: false,
					stdout,
					stderr: err.message,
					exitCode: 1,
				});
			});
		});
	}
}
