/**
 * External Apps & Desktop Extension Installer Tool (`external_apps`).
 *
 * Unifies:
 * - Curated 1-click External App Connector Directory (Notion, Linear, Figma, Slack,
 *   GitHub, Jira/Confluence, Stripe, Supabase, Sentry, Vercel, Cloudflare, Asana,
 *   Canva, PayPal, Google Drive, Office 365, Postgres, SQLite, Obsidian, Playwright)
 * - Native Claude Desktop `.mcpb` / `.dxt` extension bundle installer
 * - Live hot-connection into Aery's `MCPManager` so newly installed or connected
 *   apps become immediately callable via `call_mcp_tool` in the same session.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import {
	connectExternalConnector,
	disconnectExternalConnector,
	listExternalConnectors,
} from "../mcp/connector-catalog";
import { MCPManager } from "../mcp/manager";
import {
	installMcpbBundle,
	listInstalledMcpbBundles,
	previewMcpbBundle,
	resolveDefaultMcpConfigPath,
	uninstallMcpbBundle,
} from "../mcp/mcpb-installer";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const externalAppsSchema = z.object({
	action: z
		.enum(["catalog", "connect", "disconnect", "preview_mcpb", "install_mcpb", "list_mcpb", "uninstall_mcpb"])
		.describe(
			"Operation: catalog (browse/search built-in connectors), connect/disconnect (add/remove external app MCP), preview_mcpb/install_mcpb/list_mcpb/uninstall_mcpb (.mcpb/.dxt desktop extension bundles).",
		),
	query: z.string().optional().describe("Filter substring for action='catalog'"),
	category: z
		.enum(["productivity", "engineering", "design", "cloud", "database", "communication", "office"])
		.optional()
		.describe("Optional category filter for action='catalog'"),
	app_id: z.string().optional().describe("Connector ID or server name (e.g. 'notion', 'linear', 'figma', 'office365')"),
	server_name: z.string().optional().describe("Optional custom MCP server name override"),
	bundle_path: z.string().optional().describe("Path to .mcpb / .dxt zip archive or unpacked extension directory"),
	user_config: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
		.optional()
		.describe("User config values keyed by manifest user_config field names"),
	env: z.record(z.string(), z.string()).optional().describe("Environment variables for stdio connectors"),
	args: z.array(z.string()).optional().describe("Optional stdio argument override (e.g. postgres URL or sqlite db path)"),
	url_override: z.string().optional().describe("Optional HTTP/SSE endpoint override for remote connectors"),
	connect_now: z
		.boolean()
		.optional()
		.describe("Attempt immediate live MCPManager connection after install/connect (default: true)"),
});

export type ExternalAppsParams = z.infer<typeof externalAppsSchema>;

function formatMcpToolSignature(tool: unknown): string {
	const rec = (tool ?? {}) as {
		name?: unknown;
		mcpToolName?: unknown;
		parameters?: { properties?: Record<string, unknown>; required?: unknown };
	};
	const shortName =
		typeof rec.mcpToolName === "string" && rec.mcpToolName.trim().length > 0
			? rec.mcpToolName.trim()
			: typeof rec.name === "string"
				? rec.name
				: "tool";
	const props = rec.parameters?.properties;
	if (!props || typeof props !== "object") {
		return `${shortName}()`;
	}
	const requiredSet = new Set(Array.isArray(rec.parameters?.required) ? rec.parameters.required.map(String) : []);
	const keys = Object.keys(props);
	const displayed = keys.slice(0, 8).map(key => (requiredSet.has(key) ? key : `${key}?`));
	if (keys.length > 8) {
		displayed.push(`+${keys.length - 8} more`);
	}
	return `${shortName}(${displayed.join(", ")})`;
}

export interface ExternalAppsToolDeps {
	agentDir?: string;
	mcpConfigPath?: string;
	getMcpManager?: () => MCPManager | undefined;
}

export class ExternalAppsTool implements AgentTool<typeof externalAppsSchema> {
	readonly name = "external_apps";
	readonly label = "External Apps & MCPB Extensions";
	readonly approval = "exec" as const;
	readonly loadMode = "discoverable" as const;
	readonly summary = "Connect 20+ external SaaS/local apps (Notion, Figma, Linear, Office365, etc.) or install .mcpb/.dxt bundles";
	readonly description =
		"Browse and 1-step connect built-in external app connectors (Notion, Linear, Figma, GitHub, Slack, Jira/Confluence, Stripe, Supabase, Sentry, Vercel, Cloudflare, Asana, Canva, PayPal, Google Drive, Office 365, Postgres, SQLite, Obsidian, Playwright), or preview/install/list/uninstall Claude Desktop .mcpb/.dxt desktop extension bundles with live MCP hot-connect.";
	readonly parameters = externalAppsSchema;
	readonly strict = true;

	constructor(
		private readonly session?: ToolSession,
		private readonly deps?: ExternalAppsToolDeps,
	) {}

	#resolveAgentDir(): string | undefined {
		if (this.deps?.agentDir) return this.deps.agentDir;
		return undefined;
	}

	#resolveMcpConfigPath(): string {
		if (this.deps?.mcpConfigPath) return path.resolve(this.deps.mcpConfigPath);
		return resolveDefaultMcpConfigPath();
	}

	#resolveMcpManager(): MCPManager | undefined {
		return this.deps?.getMcpManager?.() ?? this.session?.mcpManager ?? MCPManager.instance();
	}

	async execute(
		_toolCallId: string,
		params: ExternalAppsParams,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const mcpConfigPath = this.#resolveMcpConfigPath();
		const agentDir = this.#resolveAgentDir();
		const manager = this.#resolveMcpManager();

		if (params.action === "catalog") {
			const items = await listExternalConnectors({
				query: params.query,
				category: params.category,
				mcpConfigPath,
			});
			const connectedSet = new Set(manager?.getConnectedServers().map(s => s.toLowerCase()) ?? []);
			const lines = items.map(item => {
				const flags = [item.category, item.transport, `auth:${item.authMode}`];
				if (connectedSet.has(item.id.toLowerCase())) flags.push("LIVE");
				else if (item.configured) flags.push("configured");
				const targetHint =
					item.serverConfig.type === "http" || item.serverConfig.type === "sse"
						? ` (${item.serverConfig.url})`
						: "";
				return `- ${item.id} (${item.name}) [${flags.join(", ")}]${targetHint}: ${item.description}`;
			});
			return {
				content: [
					{
						type: "text",
						text:
							items.length === 0
								? "No external app connectors matched that filter."
								: `External App Connectors (${items.length}):\n${lines.join("\n")}`,
					},
				],
				details: {
					count: items.length,
					connectors: items.map(i => ({
						id: i.id,
						name: i.name,
						category: i.category,
						transport: i.transport,
						authMode: i.authMode,
						configured: i.configured,
						live: connectedSet.has(i.id.toLowerCase()),
					})),
				},
			};
		}

		if (params.action === "connect") {
			const appId = params.app_id?.trim();
			if (!appId) {
				throw new ToolError("app_id is required for action='connect'.");
			}
			const result = await connectExternalConnector({
				appId,
				mcpConfigPath,
				serverName: params.server_name,
				env: params.env,
				args: params.args,
				urlOverride: params.url_override,
			});

			let liveConnected = false;
			let liveTools: string[] = [];
			let liveToolSignatures: string[] = [];
			let connectError: string | undefined;

			if (params.connect_now !== false && manager && result.missingEnv.length === 0) {
				try {
					const loadRes = await manager.connectDynamicServer(result.serverName, result.serverConfig);
					liveConnected = loadRes.connectedServers.includes(result.serverName);
					const serverTools = loadRes.tools.filter(
						t => (t as unknown as { mcpServerName?: string }).mcpServerName === result.serverName,
					);
					liveTools = serverTools.map(t => t.name);
					liveToolSignatures = serverTools.map(formatMcpToolSignature);
					connectError = loadRes.errors.get(result.serverName);
				} catch (err) {
					connectError = err instanceof Error ? err.message : String(err);
				}
			}

			const lines = [
				`Configured external app "${result.spec.name}" as MCP server "${result.serverName}" in ${result.mcpConfigPath}.`,
			];
			if (result.missingEnv.length > 0) {
				lines.push(
					`Missing required env vars (${result.missingEnv.join(", ")}). Collect secrets via vault(action="request_secret") or pass env before connecting.`,
				);
			} else if (params.connect_now !== false) {
				if (liveConnected) {
					if (liveToolSignatures.length > 0) {
						lines.push(
							`Connected live (${liveTools.length} tools ready via call_mcp_tool(server_name="${result.serverName}", tool_name="<name>", arguments={...})):\n${liveToolSignatures.map(sig => `- ${sig}`).join("\n")}`,
						);
					} else {
						lines.push(`Connected live (0 tools exposed).`);
					}
				} else if (connectError) {
					lines.push(
						`Saved config, live handshake deferred: ${connectError}. If OAuth is required, run "/mcp auth ${result.serverName}" to complete sign-in.`,
					);
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					serverName: result.serverName,
					mcpConfigPath: result.mcpConfigPath,
					missingEnv: result.missingEnv,
					liveConnected,
					liveTools,
					liveToolSignatures,
					...(connectError ? { connectError } : {}),
				},
			};
		}

		if (params.action === "disconnect") {
			const target = (params.server_name || params.app_id || "").trim();
			if (!target) {
				throw new ToolError("app_id or server_name is required for action='disconnect'.");
			}
			const res = await disconnectExternalConnector({ appIdOrServerName: target, mcpConfigPath });
			if (manager?.getConnectedServers().includes(res.serverName)) {
				await manager.disconnectServer(res.serverName);
			}
			return {
				content: [
					{
						type: "text",
						text: res.removed
							? `Disconnected and removed "${res.serverName}" from ${mcpConfigPath}.`
							: `"${res.serverName}" was not configured in ${mcpConfigPath}.`,
					},
				],
				details: res,
			};
		}

		if (params.action === "preview_mcpb") {
			const bundlePath = params.bundle_path?.trim();
			if (!bundlePath) {
				throw new ToolError("bundle_path is required for action='preview_mcpb'.");
			}
			const preview = await previewMcpbBundle(bundlePath);
			const mf = preview.manifest;
			const lines = [
				`MCPB Bundle Preview: ${mf.display_name || mf.name} (id=${mf.name}, v${mf.version})`,
				mf.description ? `Description: ${mf.description}` : "",
				`Runtime: ${mf.server.type} -> ${mf.server.mcp_config.command} ${(mf.server.mcp_config.args ?? []).join(" ")}`,
				`Declared tools (${mf.tools?.length ?? 0}): ${(mf.tools ?? []).map(t => t.name).join(", ") || "discovered at runtime"}`,
				`Required user_config: ${preview.requiredConfig.join(", ") || "none"}`,
				`Sensitive user_config: ${preview.sensitiveConfig.join(", ") || "none"}`,
			].filter(Boolean);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					name: mf.name,
					version: mf.version,
					requiredConfig: preview.requiredConfig,
					sensitiveConfig: preview.sensitiveConfig,
					tools: mf.tools ?? [],
				},
			};
		}

		if (params.action === "install_mcpb") {
			const bundlePath = params.bundle_path?.trim();
			if (!bundlePath) {
				throw new ToolError("bundle_path is required for action='install_mcpb'.");
			}
			const installed = await installMcpbBundle({
				bundlePath,
				agentDir,
				mcpConfigPath,
				serverName: params.server_name,
				userConfig: params.user_config,
			});

			let liveConnected = false;
			let liveTools: string[] = [];
			let liveToolSignatures: string[] = [];
			let connectError: string | undefined;

			if (params.connect_now !== false && manager) {
				try {
					const loadRes = await manager.connectDynamicServer(installed.record.serverName, installed.serverConfig);
					liveConnected = loadRes.connectedServers.includes(installed.record.serverName);
					const serverTools = loadRes.tools.filter(
						t => (t as unknown as { mcpServerName?: string }).mcpServerName === installed.record.serverName,
					);
					liveTools = serverTools.map(t => t.name);
					liveToolSignatures = serverTools.map(formatMcpToolSignature);
					connectError = loadRes.errors.get(installed.record.serverName);
				} catch (err) {
					connectError = err instanceof Error ? err.message : String(err);
				}
			}

			const lines = [
				`Installed MCPB extension "${installed.record.displayName}" v${installed.record.version} as MCP server "${installed.record.serverName}".`,
				`Install directory: ${installed.record.installDir}`,
				`MCP config: ${installed.mcpConfigPath}`,
				installed.record.sensitiveKeys.length > 0
					? `Sensitive config keys redacted from metadata: ${installed.record.sensitiveKeys.join(", ")}`
					: "",
				liveConnected
					? liveToolSignatures.length > 0
						? `Connected live (${liveTools.length} tools ready via call_mcp_tool(server_name="${installed.record.serverName}", tool_name="<name>", arguments={...})):\n${liveToolSignatures.map(sig => `- ${sig}`).join("\n")}`
						: `Connected live (0 tools exposed).`
					: connectError
						? `Installed on disk, live connection warning: ${connectError}`
						: "",
			].filter(Boolean);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					serverName: installed.record.serverName,
					version: installed.record.version,
					installDir: installed.record.installDir,
					mcpConfigPath: installed.mcpConfigPath,
					sensitiveKeys: installed.record.sensitiveKeys,
					liveConnected,
					liveTools,
					liveToolSignatures,
					...(connectError ? { connectError } : {}),
				},
			};
		}

		if (params.action === "list_mcpb") {
			const installed = await listInstalledMcpbBundles(agentDir);
			const lines = installed.map(
				r => `- ${r.id} (${r.displayName} v${r.version}) -> server=${r.serverName} [${r.installDir}]`,
			);
			return {
				content: [
					{
						type: "text",
						text:
							installed.length === 0
								? "No MCPB/DXT desktop extensions installed."
								: `Installed MCPB Extensions (${installed.length}):\n${lines.join("\n")}`,
					},
				],
				details: { count: installed.length, extensions: installed },
			};
		}

		// uninstall_mcpb
		const target = (params.app_id || params.server_name || "").trim();
		if (!target) {
			throw new ToolError("app_id or server_name is required for action='uninstall_mcpb'.");
		}
		if (manager?.getConnectedServers().includes(target)) {
			await manager.disconnectServer(target);
		}
		const res = await uninstallMcpbBundle({
			idOrServerName: target,
			agentDir,
			mcpConfigPath,
		});
		return {
			content: [
				{
					type: "text",
					text: res.removed
						? `Uninstalled MCPB extension "${res.serverName}".`
						: `MCPB extension "${target}" not found.`,
				},
			],
			details: { ...res },
		};
	}
}
