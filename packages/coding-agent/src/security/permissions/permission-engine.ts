/**
 * Fine-Grained Permission & Workspace Trust Engine.
 *
 * Implements Google Antigravity-style declarative access control lists (ACLs):
 * - command(...) allow/deny rules
 * - file_read / file_write paths with allowNonWorkspaceAccess boundary enforcement
 * - mcp(...) tool access rules
 * - trustedWorkspaces isolation
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ParsedPermissionRule, PermissionAction, PermissionEvaluationResult, WorkspaceTrustConfig } from "./types";

export class PermissionEngine {
	private static instance?: PermissionEngine;
	private rules: ParsedPermissionRule[] = [];
	private trustedWorkspaces: string[] = [];
	private allowNonWorkspaceAccess = true;

	constructor(config?: WorkspaceTrustConfig) {
		if (config) {
			this.configure(config);
		}
	}

	public static getInstance(): PermissionEngine {
		const key = Symbol.for("aery.permissionEngine.instance");
		if (!(globalThis as any)[key]) {
			(globalThis as any)[key] = new PermissionEngine();
		}
		return (globalThis as any)[key];
	}

	public configure(config: WorkspaceTrustConfig): void {
		this.rules = [];
		this.trustedWorkspaces = (config.trustedWorkspaces || []).map(p => path.resolve(p));
		this.allowNonWorkspaceAccess = config.allowNonWorkspaceAccess ?? true;

		if (config.permissions?.deny) {
			for (const r of config.permissions.deny) {
				const parsed = this.parseRule(r, "deny");
				if (parsed) this.rules.push(parsed);
			}
		}

		if (config.permissions?.allow) {
			for (const r of config.permissions.allow) {
				const parsed = this.parseRule(r, "allow");
				if (parsed) this.rules.push(parsed);
			}
		}
	}

	public clear(): void {
		this.rules = [];
		this.trustedWorkspaces = [];
		this.allowNonWorkspaceAccess = true;
	}

	/**
	 * Fast-path check indicating whether any permission rules or workspace boundary
	 * restrictions are currently active.
	 */
	public hasRestrictions(): boolean {
		return this.rules.length > 0 || !this.allowNonWorkspaceAccess;
	}

	/**
	 * Load permission ACLs from standard workspace/global files if present:
	 * 1. <workspace>/.aery/permissions.json
	 * 2. <workspace>/.agents/permissions.json
	 * 3. ~/.aery/permissions.json
	 */
	public async loadFromWorkspace(workspaceDir?: string): Promise<string[]> {
		const candidates: string[] = [path.join(os.homedir(), ".aery", "permissions.json")];
		if (workspaceDir) {
			candidates.unshift(path.join(workspaceDir, ".agents", "permissions.json"));
			candidates.unshift(path.join(workspaceDir, ".aery", "permissions.json"));
		}

		const loadedFiles: string[] = [];
		const mergedAllow: string[] = [];
		const mergedDeny: string[] = [];
		const mergedTrusted: string[] = [];
		let allowNonWorkspace: boolean | undefined;

		for (const filePath of candidates) {
			if (!fs.existsSync(filePath)) continue;
			try {
				const raw = await fs.promises.readFile(filePath, "utf8");
				const parsed = JSON.parse(raw) as WorkspaceTrustConfig;
				if (!parsed || typeof parsed !== "object") continue;
				if (Array.isArray(parsed.permissions?.allow)) mergedAllow.push(...parsed.permissions.allow);
				if (Array.isArray(parsed.permissions?.deny)) mergedDeny.push(...parsed.permissions.deny);
				if (Array.isArray(parsed.trustedWorkspaces)) mergedTrusted.push(...parsed.trustedWorkspaces);
				if (typeof parsed.allowNonWorkspaceAccess === "boolean") {
					allowNonWorkspace = parsed.allowNonWorkspaceAccess;
				}
				loadedFiles.push(filePath);
			} catch {
				// Ignore malformed permissions.json rather than crashing startup
			}
		}

		if (loadedFiles.length > 0) {
			this.configure({
				trustedWorkspaces: mergedTrusted,
				allowNonWorkspaceAccess: allowNonWorkspace ?? true,
				permissions: {
					allow: mergedAllow,
					deny: mergedDeny,
				},
			});
		}

		return loadedFiles;
	}

	/**
	 * Checks if a command execution is allowed.
	 */
	public checkCommand(rawCommand: string): PermissionEvaluationResult {
		const cmd = rawCommand.trim();

		// 1. Deny rules have top priority
		for (const rule of this.rules) {
			if (rule.action === "command" && rule.effect === "deny") {
				if (this.matchCommand(rule.pattern, cmd)) {
					return {
						allowed: false,
						reason: `Command blocked by explicit deny rule: ${rule.raw}`,
						matchedRule: rule,
					};
				}
			}
		}

		// 2. Allow rules (if any exist for commands)
		const allowRules = this.rules.filter(r => r.action === "command" && r.effect === "allow");
		if (allowRules.length === 0) {
			// No explicit allow restrictions, allowed by default
			return { allowed: true };
		}

		for (const rule of allowRules) {
			if (this.matchCommand(rule.pattern, cmd)) {
				return {
					allowed: true,
					matchedRule: rule,
				};
			}
		}

		return {
			allowed: false,
			reason: `Command does not match any allowed command grants (e.g. command(...))`,
		};
	}

	/**
	 * Checks if reading or writing a file is allowed under workspace boundary policy.
	 */
	public checkFileAccess(
		targetPath: string,
		mode: "read" | "write",
		activeWorkspace?: string,
	): PermissionEvaluationResult {
		const resolvedTarget = path.resolve(targetPath);
		const action: PermissionAction = mode === "write" ? "file_write" : "file_read";

		// 1. Workspace boundary check if allowNonWorkspaceAccess is false
		if (!this.allowNonWorkspaceAccess) {
			const inActiveWorkspace = activeWorkspace && resolvedTarget.startsWith(path.resolve(activeWorkspace));
			const inTrustedWorkspace = this.trustedWorkspaces.some(w => resolvedTarget.startsWith(w));

			if (!inActiveWorkspace && !inTrustedWorkspace) {
				return {
					allowed: false,
					reason: `Access to '${targetPath}' denied: non-workspace path access is disabled by security policy.`,
				};
			}
		}

		// 2. Deny rules
		for (const rule of this.rules) {
			if (rule.action === action && rule.effect === "deny") {
				if (this.matchPath(rule.pattern, resolvedTarget)) {
					return {
						allowed: false,
						reason: `File ${mode} blocked by explicit deny rule: ${rule.raw}`,
						matchedRule: rule,
					};
				}
			}
		}

		// 3. Allow rules
		const allowRules = this.rules.filter(r => r.action === action && r.effect === "allow");
		if (allowRules.length === 0) {
			return { allowed: true };
		}

		for (const rule of allowRules) {
			if (this.matchPath(rule.pattern, resolvedTarget)) {
				return { allowed: true, matchedRule: rule };
			}
		}

		return {
			allowed: false,
			reason: `File ${mode} on '${targetPath}' is not permitted by allow rules.`,
		};
	}

	/**
	 * Checks if an MCP tool call is allowed.
	 */
	public checkMcp(serverName: string, toolName: string): PermissionEvaluationResult {
		const target = `${serverName}/${toolName}`;

		// 1. Deny rules
		for (const rule of this.rules) {
			if (rule.action === "mcp" && rule.effect === "deny") {
				if (this.matchMcp(rule.pattern, serverName, toolName)) {
					return {
						allowed: false,
						reason: `MCP tool blocked by explicit deny rule: ${rule.raw}`,
						matchedRule: rule,
					};
				}
			}
		}

		// 2. Allow rules
		const allowRules = this.rules.filter(r => r.action === "mcp" && r.effect === "allow");
		if (allowRules.length === 0) {
			return { allowed: true };
		}

		for (const rule of allowRules) {
			if (this.matchMcp(rule.pattern, serverName, toolName)) {
				return { allowed: true, matchedRule: rule };
			}
		}

		return {
			allowed: false,
			reason: `MCP tool '${target}' not granted in permission allowlist.`,
		};
	}

	/**
	 * Checks if accessing a URL is allowed under `url(...)` permission rules.
	 */
	public checkUrl(rawUrl: string): PermissionEvaluationResult {
		const normalized = rawUrl.trim();
		if (!normalized) return { allowed: true };

		for (const rule of this.rules) {
			if (rule.action === "url" && rule.effect === "deny") {
				if (this.matchUrl(rule.pattern, normalized)) {
					return {
						allowed: false,
						reason: `URL blocked by explicit deny rule: ${rule.raw}`,
						matchedRule: rule,
					};
				}
			}
		}

		const allowRules = this.rules.filter(r => r.action === "url" && r.effect === "allow");
		if (allowRules.length === 0) {
			return { allowed: true };
		}

		for (const rule of allowRules) {
			if (this.matchUrl(rule.pattern, normalized)) {
				return { allowed: true, matchedRule: rule };
			}
		}

		return {
			allowed: false,
			reason: `URL '${normalized}' not granted in url(...) allowlist.`,
		};
	}

	/**
	 * Universal entry point for enforcing PermissionEngine across any tool invocation.
	 */
	public evaluateToolCall(toolName: string, params: unknown, activeWorkspace?: string): PermissionEvaluationResult {
		if (!this.hasRestrictions()) {
			return { allowed: true };
		}

		const rec =
			params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
		const name = toolName.toLowerCase();

		if (name === "bash" || name === "run_command") {
			const command = typeof rec.command === "string" ? rec.command : "";
			return command ? this.checkCommand(command) : { allowed: true };
		}

		const resolveTarget = (rawPath: string): string => {
			if (path.isAbsolute(rawPath) || !activeWorkspace) return rawPath;
			return path.resolve(activeWorkspace, rawPath);
		};

		if (
			name === "read" ||
			name === "read_file" ||
			name === "find" ||
			name === "search" ||
			name === "ast_grep" ||
			name === "list_dir"
		) {
			const rawPath = rec.path ?? rec.Path ?? rec.file_path ?? rec.filePath ?? rec.directory;
			if (typeof rawPath === "string" && rawPath.trim().length > 0) {
				return this.checkFileAccess(resolveTarget(rawPath.trim()), "read", activeWorkspace);
			}
			return { allowed: true };
		}

		if (
			name === "write" ||
			name === "write_file" ||
			name === "edit" ||
			name === "edit_file" ||
			name === "ast_edit" ||
			name === "delete" ||
			name === "notebook_edit"
		) {
			const rawPath = rec.path ?? rec.Path ?? rec.file_path ?? rec.filePath;
			if (typeof rawPath === "string" && rawPath.trim().length > 0) {
				return this.checkFileAccess(resolveTarget(rawPath.trim()), "write", activeWorkspace);
			}
			return { allowed: true };
		}

		if (name === "call_mcp_tool") {
			const serverName = typeof rec.server_name === "string" ? rec.server_name.trim() : "";
			const mcpTool = typeof rec.tool_name === "string" ? rec.tool_name.trim() : "";
			if (serverName && mcpTool) {
				return this.checkMcp(serverName, mcpTool);
			}
			return { allowed: true };
		}

		if (toolName.startsWith("mcp__")) {
			const rest = toolName.slice("mcp__".length);
			const sep = rest.indexOf("__");
			if (sep > 0) {
				return this.checkMcp(rest.slice(0, sep), rest.slice(sep + 2));
			}
		}

		if (name === "fetch" || name === "web_fetch" || name === "search_web" || name === "browser") {
			const rawUrl = rec.url ?? rec.uri;
			if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
				return this.checkUrl(rawUrl.trim());
			}
			return { allowed: true };
		}

		return { allowed: true };
	}

	private parseRule(raw: string, effect: "allow" | "deny"): ParsedPermissionRule | null {
		const trimmed = raw.trim();
		const match = trimmed.match(/^([a-zA-Z_]+)\((.*)\)$/);
		if (!match) return null;

		const action = match[1] as PermissionAction;
		let pattern = match[2].trim();

		// Strip surrounding single/double quotes if present
		if ((pattern.startsWith("'") && pattern.endsWith("'")) || (pattern.startsWith('"') && pattern.endsWith('"'))) {
			pattern = pattern.slice(1, -1).trim();
		}

		return {
			raw: trimmed,
			action,
			pattern,
			effect,
		};
	}

	private matchCommand(pattern: string, actualCommand: string): boolean {
		if (pattern === "*" || pattern === ".*") return true;

		// Exact command prefix match e.g. "git status" matches "git status -s"
		if (actualCommand === pattern || actualCommand.startsWith(`${pattern} `)) {
			return true;
		}

		// Wildcard match e.g. "git *" or "bun run *"
		if (pattern.includes("*")) {
			const regexStr = `^${pattern
				.split("*")
				.map(s => escapeRegex(s))
				.join(".*")}$`;
			const regex = new RegExp(regexStr);
			if (regex.test(actualCommand)) return true;
		}

		// Command base binary match e.g. "cat" matches "cat file.txt"
		const actualBinary = actualCommand.split(/\s+/)[0];
		if (pattern === actualBinary) return true;

		return false;
	}

	private matchPath(pattern: string, targetPath: string): boolean {
		if (pattern === "*" || pattern === "**") return true;

		if (pattern.includes("*")) {
			const regexStr = `^${pattern
				.split("**")
				.map(p => p.split("*").map(escapeRegex).join("[^/]*"))
				.join(".*")}$`;
			return new RegExp(regexStr).test(targetPath);
		}

		return targetPath.startsWith(path.resolve(pattern));
	}

	private matchMcp(pattern: string, server: string, tool: string): boolean {
		if (pattern === "*" || pattern === "*/*") return true;
		const full = `${server}/${tool}`;
		if (pattern === full) return true;
		if (pattern === `${server}/*`) return true;
		return false;
	}

	private matchUrl(pattern: string, targetUrl: string): boolean {
		if (pattern === "*" || pattern === "**") return true;
		if (pattern.includes("*")) {
			const regexStr = `^${pattern
				.split("*")
				.map(s => escapeRegex(s))
				.join(".*")}$`;
			if (new RegExp(regexStr, "i").test(targetUrl)) return true;
		}
		if (targetUrl.startsWith(pattern)) return true;
		try {
			const parsed = new URL(targetUrl);
			if (parsed.hostname === pattern || parsed.hostname.endsWith(`.${pattern}`)) {
				return true;
			}
		} catch {}
		return false;
	}
}

function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
