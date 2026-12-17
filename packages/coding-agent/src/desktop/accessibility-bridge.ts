import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { AgentToolResult } from "@aryee337/aery-core";
import { runLinuxAtspiFallback } from "./linux-atspi-fallback";

const execFileAsync = promisify(execFile);

export interface AccessibilityBridgeParams {
	action: string;
	app?: string;
	target?: string;
	window_id?: string;
	ref?: string;
	text?: string;
	click_first?: boolean;
	key?: string;
	role?: string;
	name?: string;
	root_ref?: string;
	interactive_only?: boolean;
	compact?: boolean;
	skeleton?: boolean;
	max_depth?: number;
	headed?: boolean;
	timeout_ms?: number;
}

export interface AgentDesktopEnvelope {
	version?: string;
	ok: boolean;
	command?: string;
	data?: any;
	error?: {
		code?: string;
		message?: string;
		details?: any;
		disposition?: {
			delivery?: string;
			retry?: string;
		};
	};
}

/**
 * Locate the agent-desktop binary across standard bundled and system paths.
 */
export function resolveAgentDesktopBinary(): string | null {
	// 1. Explicit env override
	if (process.env.AGENT_DESKTOP_PATH && fs.existsSync(process.env.AGENT_DESKTOP_PATH)) {
		return process.env.AGENT_DESKTOP_PATH;
	}

	// 2. Bundled in aery bin/ directory
	const bundledPaths = [
		path.join(__dirname, "../../../bin/agent-desktop"),
		path.join(__dirname, "../../../../bin/agent-desktop"),
		path.join(process.cwd(), "bin/agent-desktop"),
		path.join(os.homedir(), ".local/bin/agent-desktop"),
		"/home/aryee/aery/ai_agent/aery/bin/agent-desktop",
		"/home/aryee/aery/vendor/agent-desktop/target/release/agent-desktop",
	];

	for (const candidate of bundledPaths) {
		if (fs.existsSync(candidate)) {
			try {
				fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			} catch {
				// not executable, continue
			}
		}
	}

	// 3. Fallback to system PATH
	return "agent-desktop";
}

/**
 * Normalizes common accessibility role aliases to canonical names.
 */
export function normalizeRole(role?: string): string | undefined {
	if (!role) return undefined;
	const r = role.trim().toLowerCase();
	if (r === "btn") return "button";
	if (r === "input" || r === "entry") return "textfield";
	if (r === "chk" || r === "check") return "checkbox";
	if (r === "win") return "window";
	return r;
}

/**
 * Compacts an accessibility tree by pruning empty intermediate container wrappers.
 */
export function compactAccessibilityTree(node: any): any {
	if (!node) return null;
	if (!Array.isArray(node.children) || node.children.length === 0) {
		return { ...node };
	}

	const compactedChildren: any[] = [];
	for (const child of node.children) {
		const c = compactAccessibilityTree(child);
		if (!c) continue;

		const isAnonymousWrapper =
			(c.role === "group" || c.role === "panel" || c.role === "filler") &&
			!c.name &&
			!c.ref_id &&
			!c.value &&
			Array.isArray(c.children) &&
			c.children.length > 0;

		if (isAnonymousWrapper) {
			compactedChildren.push(...c.children);
		} else {
			compactedChildren.push(c);
		}
	}

	return {
		...node,
		children: compactedChildren,
	};
}

/**
 * Format an accessibility tree into a compact readable markdown structure.
 */
export function formatTreeMarkdown(node: any, indent = 0): string {
	if (!node) return "";
	const pad = "  ".repeat(indent);
	const role = node.role || "unknown";
	const name = node.name ? ` "${node.name}"` : "";
	const ref = node.ref_id ? ` **[${node.ref_id}]**` : "";
	const value = node.value ? ` val: "${node.value}"` : "";
	const states = Array.isArray(node.states) && node.states.length > 0 ? ` (${node.states.join(", ")})` : "";
	const actions =
		Array.isArray(node.available_actions) && node.available_actions.length > 0
			? ` [actions: ${node.available_actions.join(", ")}]`
			: "";
	const cut = node.truncated ? ` (truncated, ${node.child_count ?? "?"} children)` : "";

	let line = `${pad}- ${ref} \`${role}\`${name}${value}${states}${actions}${cut}\n`;

	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			line += formatTreeMarkdown(child, indent + 1);
		}
	}
	return line;
}

/**
 * Resolves an app query or window title to an exact window ID in agent-desktop.
 */
export async function resolveAccessibilityTarget(
	binary: string,
	target: string,
): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync(binary, ["list-windows"], { timeout: 3000 });
		const envelope = JSON.parse(stdout);
		if (!envelope.ok || !Array.isArray(envelope.data)) return null;
		const q = target.trim().toLowerCase();

		// 1. Direct window id match
		const byId = envelope.data.find((w: any) => w.id?.toLowerCase() === q);
		if (byId) return byId.id;

		// 2. Exact app_name match
		const byApp = envelope.data.find((w: any) => w.app_name?.toLowerCase() === q);
		if (byApp) return byApp.id;

		// 3. Exact title match
		const byExactTitle = envelope.data.find((w: any) => w.title?.toLowerCase() === q);
		if (byExactTitle) return byExactTitle;

		// 4. Substring in window title
		const byTitleSub = envelope.data.find((w: any) => w.title?.toLowerCase().includes(q));
		if (byTitleSub) return byTitleSub;

		// 5. Substring in app_name
		const byAppSub = envelope.data.find((w: any) => w.app_name?.toLowerCase().includes(q));
		if (byAppSub) return byAppSub;
	} catch {
		// fallback
	}
	return null;
}

/**
 * Executes an accessibility action via agent-desktop and formats the response.
 */
export async function executeAccessibilityBridgeAction(
	params: AccessibilityBridgeParams,
	signal?: AbortSignal,
): Promise<AgentToolResult> {
	const binary = resolveAgentDesktopBinary();
	if (!binary) {
		return {
			content: [
				{
					type: "text",
					text: "Error: agent-desktop binary could not be found. Please install agent-desktop.",
				},
			],
			details: { error: "binary_not_found" },
		};
	}

	const args: string[] = [];
	if (params.headed) {
		args.push("--headed");
	}

	const targetApp = params.app || params.target;
	let resolvedWindowId = params.window_id;
	if (!resolvedWindowId && targetApp) {
		resolvedWindowId = (await resolveAccessibilityTarget(binary, targetApp)) ?? undefined;
	}

	let action = params.action;
	if (action === "accessibility_snapshot") action = "snapshot";
	if (action === "find_element") action = "find";

	switch (action) {
		case "status":
			args.push("status");
			break;

		case "list_windows":
			args.push("list-windows");
			if (targetApp) args.push("--app", targetApp);
			break;

		case "list_apps":
			args.push("list-apps");
			if (targetApp) args.push("--app", targetApp);
			break;

		case "snapshot": {
			args.push("snapshot");
			if (resolvedWindowId) {
				args.push("--window-id", resolvedWindowId);
			} else if (targetApp) {
				args.push("--app", targetApp);
			}
			if (params.root_ref) args.push("--root", params.root_ref);
			if (params.interactive_only ?? true) args.push("-i");
			if (params.compact ?? true) args.push("--compact");
			if (params.skeleton) args.push("--skeleton");
			if (params.max_depth) args.push("--max-depth", String(params.max_depth));
			break;
		}

		case "click":
		case "double_click":
		case "right_click": {
			const cmd =
				action === "double_click"
					? "double-click"
					: action === "right_click"
						? "right-click"
						: "click";
			if (!params.ref) {
				return {
					content: [{ type: "text", text: `Error: 'ref' parameter is required for action '${action}' (e.g. '@s8f3k2p9:e1').` }],
					details: { error: "missing_ref" },
				};
			}
			args.push(cmd, params.ref);
			break;
		}

		case "type": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'type'." }],
					details: { error: "missing_ref" },
				};
			}
			if (params.click_first) {
				await execFileAsync(binary, ["click", params.ref], { timeout: 3000 }).catch(() => null);
			}
			args.push("type", params.ref, params.text ?? "");
			break;
		}

		case "set_value": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'set_value'." }],
					details: { error: "missing_ref" },
				};
			}
			args.push("set-value", params.ref, params.text ?? "");
			break;
		}

		case "clear": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'clear'." }],
					details: { error: "missing_ref" },
				};
			}
			args.push("clear", params.ref);
			break;
		}

		case "press": {
			if (!params.key) {
				return {
					content: [{ type: "text", text: "Error: 'key' parameter is required for 'press'." }],
					details: { error: "missing_key" },
				};
			}
			args.push("press", params.key);
			if (params.app) args.push("--app", params.app);
			break;
		}

		case "focus": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'focus'." }],
					details: { error: "missing_ref" },
				};
			}
			args.push("focus", params.ref);
			break;
		}

		case "toggle": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'toggle'." }],
					details: { error: "missing_ref" },
				};
			}
			args.push("toggle", params.ref);
			break;
		}

		case "select": {
			if (!params.ref) {
				return {
					content: [{ type: "text", text: "Error: 'ref' parameter is required for 'select'." }],
					details: { error: "missing_ref" },
				};
			}
			if (params.click_first) {
				await execFileAsync(binary, ["click", params.ref], { timeout: 3000 }).catch(() => null);
			}
			args.push("select", params.ref);
			if (params.text) args.push(params.text);
			break;
		}

		case "find": {
			args.push("find");
			if (params.role) args.push("--role", normalizeRole(params.role) || params.role);
			if (params.name) args.push("--name", params.name);
			if (resolvedWindowId) args.push("--window-id", resolvedWindowId);
			break;
		}

		default:
			return {
				content: [{ type: "text", text: `Unknown accessibility action: ${action}` }],
				details: { error: "unsupported_action", action },
			};
	}

	const timeout = params.timeout_ms ?? 10000;
	try {
		const { stdout } = await execFileAsync(binary, args, {
			timeout,
			signal,
			maxBuffer: 10 * 1024 * 1024,
		});

		let envelope: AgentDesktopEnvelope;
		try {
			envelope = JSON.parse(stdout);
		} catch {
			return {
				content: [{ type: "text", text: stdout }],
				details: { raw: stdout },
			};
		}

		if (!envelope.ok) {
			const errCode = envelope.error?.code || "ACCESSIBILITY_ERROR";
			const errMsg = envelope.error?.message || "Command failed";
			const disposition = envelope.error?.disposition;
			return {
				content: [{ type: "text", text: `Accessibility Error [${errCode}]: ${errMsg}` }],
				details: {
					error: errCode,
					message: errMsg,
					disposition,
				},
			};
		}

		if (action === "snapshot") {
			const tree = envelope.data?.tree || envelope.data;
			const snapshotId = envelope.data?.snapshot_id || envelope.data?.id;
			const formatted = formatTreeMarkdown(tree);
			return {
				content: [
					{
						type: "text",
						text: `Accessibility Snapshot [${snapshotId || "active"}]:\n\n${formatted}`,
					},
				],
				details: {
					snapshot_id: snapshotId,
					tree,
					window_id: resolvedWindowId,
				},
			};
		}

		return {
			content: [
				{
					type: "text",
					text: `Accessibility action '${action}' succeeded.${envelope.data ? ` Result: ${JSON.stringify(envelope.data)}` : ""}`,
				},
			],
			details: envelope.data,
		};
	} catch (err: any) {
		if (err?.code === "ENOENT" || String(err?.message ?? "").includes("ENOENT")) {
			return runLinuxAtspiFallback(params, signal);
		}
		return {
			content: [{ type: "text", text: `Failed to execute agent-desktop: ${err.message}` }],
			details: { error: "execution_error", message: err.message },
		};
	}
}

/**
 * Parse a menu path string (e.g. `"File > Save As"` or `"File/Save As"`) or array
 * into trimmed, non-empty menu segment names.
 */
export function parseMenuPath(menuPath: string | string[] | undefined): string[] {
	if (!menuPath) return [];
	if (Array.isArray(menuPath)) {
		return menuPath.map(s => String(s).trim()).filter(Boolean);
	}
	return menuPath
		.split(/\s*(?:>|\/|→)\s*/)
		.map(s => s.trim())
		.filter(Boolean);
}

/**
 * Cua-style `invoke_menu`: walk an application menu path one live accessibility
 * level at a time (`find_element` -> `click`) and fail closed at the first
 * missing segment rather than guessing pixel coordinates.
 */
export async function invokeMenuPath(
	params: {
		menu_path: string | string[];
		app?: string;
		window_id?: string;
		headed?: boolean;
		timeout_ms?: number;
	},
	signal?: AbortSignal,
	executor: typeof executeAccessibilityBridgeAction = executeAccessibilityBridgeAction,
): Promise<AgentToolResult<any>> {
	const segments = parseMenuPath(params.menu_path);
	if (segments.length === 0) {
		return {
			content: [{ type: "text", text: "Error: invoke_menu requires a non-empty 'menu_path' (e.g. ['File', 'Save As'])." }],
			details: { error: "invalid_menu_path" },
		};
	}

	const invokedRefs: Array<{ segment: string; ref: string }> = [];
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];
		const findRes = await executor(
			{
				action: "find_element",
				app: params.app,
				window_id: params.window_id,
				name: segment,
				headed: params.headed,
				timeout_ms: params.timeout_ms,
			},
			signal,
		);
		const findDetails = (findRes.details ?? {}) as Record<string, unknown>;
		if (findDetails.error) {
			return {
				content: [
					{
						type: "text",
						text: `invoke_menu failed at step ${i + 1}/${segments.length} ("${segment}"): ${String(findDetails.message ?? findDetails.error)}`,
					},
				],
				details: {
					error: "menu_step_not_found",
					failedStep: i,
					segment,
					invokedRefs,
					upstreamError: findDetails.error,
				},
			};
		}

		const matches = Array.isArray(findDetails.matches)
			? (findDetails.matches as Array<Record<string, unknown>>)
			: Array.isArray(findDetails.elements)
				? (findDetails.elements as Array<Record<string, unknown>>)
				: [];
		const directRef =
			(typeof findDetails.ref_id === "string" && findDetails.ref_id) ||
			(typeof findDetails.ref === "string" && findDetails.ref) ||
			(typeof matches[0]?.ref_id === "string" && (matches[0].ref_id as string)) ||
			(typeof matches[0]?.ref === "string" && (matches[0].ref as string)) ||
			"";

		if (!directRef) {
			return {
				content: [
					{
						type: "text",
						text: `invoke_menu could not resolve an accessibility ref at step ${i + 1}/${segments.length} ("${segment}").`,
					},
				],
				details: {
					error: "menu_step_not_found",
					failedStep: i,
					segment,
					invokedRefs,
				},
			};
		}

		const clickRes = await executor(
			{
				action: "click",
				ref: directRef,
				headed: params.headed,
				timeout_ms: params.timeout_ms,
			},
			signal,
		);
		const clickDetails = (clickRes.details ?? {}) as Record<string, unknown>;
		if (clickDetails.error) {
			return {
				content: [
					{
						type: "text",
						text: `invoke_menu failed clicking step ${i + 1}/${segments.length} ("${segment}", ${directRef}): ${String(clickDetails.message ?? clickDetails.error)}`,
					},
				],
				details: {
					error: "menu_click_failed",
					failedStep: i,
					segment,
					ref: directRef,
					invokedRefs,
				},
			};
		}
		invokedRefs.push({ segment, ref: directRef });
	}

	return {
		content: [
			{
				type: "text",
				text: `Invoked menu path: ${segments.join(" > ")} (${invokedRefs.length} step${invokedRefs.length === 1 ? "" : "s"}).`,
			},
		],
		details: {
			menuPath: segments,
			invokedRefs,
		},
	};
}
