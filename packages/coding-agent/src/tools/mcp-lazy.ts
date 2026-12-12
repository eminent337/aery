/**
 * Lazy MCP Tool Execution & Resource Access Tools.
 *
 * Reduces upfront token overhead by letting the model discover, inspect, and
 * invoke MCP tools on demand via `call_mcp_tool`, as well as list and read
 * MCP server resources (`list_resources`, `read_resource`).
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import type { CustomToolContext } from "../extensibility/custom-tools/types";
import { MCPManager } from "../mcp/manager";
import type { MCPToolDetails } from "../mcp/tool-bridge";
import { createMCPToolName } from "../mcp/tool-bridge";
import type { ToolSession } from "../sdk";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

export interface McpToolMetadataRecord {
	name: string;
	mcpToolName: string;
	mcpServerName: string;
	description: string;
	parameters: unknown;
	execute(
		toolCallId: string,
		params: unknown,
		onUpdate: undefined,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	): Promise<{ content: Array<{ type: string; text?: string }>; details?: MCPToolDetails }>;
}

export interface McpLazyToolDeps {
	getMcpManager?: () => MCPManager | undefined;
}

function resolveMcpManager(session?: ToolSession, deps?: McpLazyToolDeps): MCPManager {
	const manager = deps?.getMcpManager?.() ?? session?.mcpManager ?? MCPManager.instance();
	if (!manager) {
		throw new ToolError("MCPManager is not initialized in this session. Connect or configure an MCP server first.");
	}
	return manager;
}

function getManagedTools(manager: MCPManager): McpToolMetadataRecord[] {
	return manager.getTools() as unknown as McpToolMetadataRecord[];
}

function findMcpTool(
	tools: McpToolMetadataRecord[],
	serverName: string,
	toolName: string,
): McpToolMetadataRecord | undefined {
	const trimmedServer = serverName.trim();
	const trimmedTool = toolName.trim();
	const expectedPrefixed = createMCPToolName(trimmedServer, trimmedTool);
	return tools.find(tool => {
		const srv = tool.mcpServerName ?? "";
		if (srv.toLowerCase() !== trimmedServer.toLowerCase()) return false;
		return (
			tool.mcpToolName === trimmedTool ||
			tool.name === trimmedTool ||
			tool.name === expectedPrefixed ||
			(tool.mcpToolName ?? "").toLowerCase() === trimmedTool.toLowerCase()
		);
	});
}

function summarizeOneLine(description: string | undefined, maxLen = 110): string {
	const single = (description ?? "").replace(/\s+/g, " ").trim();
	if (!single) return "";
	return single.length > maxLen ? `${single.slice(0, maxLen - 3)}...` : single;
}

function buildMinimalCustomToolContext(session?: ToolSession, context?: AgentToolContext): CustomToolContext {
	return {
		sessionManager: session?.sessionManager as CustomToolContext["sessionManager"],
		modelRegistry: session?.modelRegistry as CustomToolContext["modelRegistry"],
		model: undefined,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
		settings: session?.settings,
		hasUI: Boolean(session?.hasUI),
		ui: context?.ui,
	} as unknown as CustomToolContext;
}

const callMcpSchema = z.object({
	action: z
		.enum(["call", "describe", "list"] as const)
		.optional()
		.describe("Operation: 'list' (default summary of tools), 'describe' (get schema), or 'call' (invoke tool)"),
	server_name: z.string().optional().describe("Target MCP server name"),
	tool_name: z.string().optional().describe("MCP tool name on the server (raw or mcp__ prefixed)"),
	arguments: z.record(z.string(), z.unknown()).optional().describe("Arguments object to pass when calling the tool"),
	query: z.string().optional().describe("Optional filter substring for action='list'"),
});

export type CallMcpToolParams = z.infer<typeof callMcpSchema>;

export class CallMcpTool implements AgentTool<typeof callMcpSchema> {
	readonly name = "call_mcp_tool";
	readonly label = "Call MCP Tool";
	readonly loadMode = "essential";
	readonly summary = "List, inspect schemas on demand, and invoke lazy-loaded MCP tools";
	readonly description =
		"Interact with lazy-loaded MCP tools without loading all schemas upfront. " +
		"Use action='list' to browse available servers and tool names, action='describe' to inspect one tool's full JSON schema, " +
		"or action='call' (default) to execute a tool on a server with arguments.";
	readonly parameters = callMcpSchema;
	readonly strict = true;

	readonly #session?: ToolSession;
	readonly #deps?: McpLazyToolDeps;

	constructor(session?: ToolSession, deps?: McpLazyToolDeps) {
		this.#session = session;
		this.#deps = deps;
	}

	async execute(
		toolCallId: string,
		params: CallMcpToolParams,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const manager = resolveMcpManager(this.#session, this.#deps);
		const action = params.action ?? "call";
		const tools = getManagedTools(manager);

		if (action === "list") {
			const serverFilter = params.server_name?.trim().toLowerCase();
			const queryFilter = params.query?.trim().toLowerCase();
			const filtered = tools.filter(tool => {
				const srv = (tool.mcpServerName ?? "").toLowerCase();
				if (serverFilter && srv !== serverFilter) return false;
				if (!queryFilter) return true;
				const haystack = `${srv} ${tool.mcpToolName ?? ""} ${tool.name} ${tool.description ?? ""}`.toLowerCase();
				return haystack.includes(queryFilter);
			});

			const grouped = new Map<string, Array<{ tool: string; summary: string }>>();
			for (const tool of filtered) {
				const srv = tool.mcpServerName || "unknown";
				const list = grouped.get(srv) ?? [];
				list.push({
					tool: tool.mcpToolName || tool.name,
					summary: summarizeOneLine(tool.description),
				});
				grouped.set(srv, list);
			}

			const allServers = manager.getAllServerNames();
			if (filtered.length === 0) {
				const knownText = allServers.length > 0 ? `Known servers: ${allServers.join(", ")}.` : "No MCP servers loaded.";
				return toolResult<Record<string, unknown>>({ count: 0, servers: allServers, tools: [] })
					.text(`No matching MCP tools found. ${knownText}`)
					.done();
			}

			const lines: string[] = [`Available MCP tools (${filtered.length}):`];
			for (const [srv, items] of grouped) {
				lines.push(`\n[${srv}]`);
				for (const item of items) {
					lines.push(item.summary ? `- ${item.tool}: ${item.summary}` : `- ${item.tool}`);
				}
			}

			return toolResult<Record<string, unknown>>({
				count: filtered.length,
				servers: Array.from(grouped.keys()),
				tools: filtered.map(t => ({
					serverName: t.mcpServerName,
					toolName: t.mcpToolName || t.name,
					description: summarizeOneLine(t.description),
				})),
			})
				.text(lines.join("\n"))
				.done();
		}

		const serverName = params.server_name?.trim();
		const toolName = params.tool_name?.trim();
		if (!serverName || !toolName) {
			throw new ToolError(`Action '${action}' requires both 'server_name' and 'tool_name'.`);
		}

		const matched = findMcpTool(tools, serverName, toolName);
		if (!matched) {
			const serverTools = tools
				.filter(t => (t.mcpServerName ?? "").toLowerCase() === serverName.toLowerCase())
				.map(t => t.mcpToolName || t.name);
			const hint =
				serverTools.length > 0
					? `Available tools on '${serverName}': ${serverTools.slice(0, 20).join(", ")}.`
					: `Server '${serverName}' has no loaded tools. Known servers: ${manager.getAllServerNames().join(", ") || "none"}.`;
			throw new ToolError(`MCP tool '${toolName}' not found on server '${serverName}'. ${hint}`);
		}

		if (action === "describe") {
			const schemaText = JSON.stringify(matched.parameters ?? {}, null, 2);
			return toolResult<Record<string, unknown>>({
				serverName: matched.mcpServerName,
				toolName: matched.mcpToolName || matched.name,
				description: matched.description,
				inputSchema: matched.parameters,
			})
				.text(
					`Tool: ${matched.mcpServerName}/${matched.mcpToolName || matched.name}\n` +
						`Description: ${matched.description}\n\n` +
						`Input Schema:\n${schemaText}`,
				)
				.done();
		}

		const customCtx = buildMinimalCustomToolContext(this.#session, context);
		const result = await matched.execute(toolCallId, params.arguments ?? {}, undefined, customCtx, signal);
		const textParts = result.content
			.map(part => (typeof part?.text === "string" ? part.text : ""))
			.filter(Boolean)
			.join("\n\n");

		if (result.details?.isError) {
			throw new ToolError(textParts || `MCP tool ${serverName}/${toolName} returned an error.`);
		}

		return toolResult<Record<string, unknown>>({
			serverName: matched.mcpServerName,
			toolName: matched.mcpToolName || matched.name,
			details: result.details,
		})
			.text(wrapUntrustedData(`mcp:${matched.mcpServerName}/${matched.mcpToolName || matched.name}`, textParts || "(empty MCP result)"))
			.done();
	}
}

const listResourcesSchema = z.object({
	server_name: z.string().optional().describe("Optional MCP server name to filter resources"),
	refresh: z.boolean().optional().describe("Refresh resource list from the server first"),
});

export type ListMcpResourcesParams = z.infer<typeof listResourcesSchema>;

export class ListMcpResourcesTool implements AgentTool<typeof listResourcesSchema> {
	readonly name = "list_resources";
	readonly label = "List MCP Resources";
	readonly loadMode = "discoverable";
	readonly summary = "List available MCP server resources and URI templates";
	readonly description = "List resources and URI templates exposed by connected MCP servers.";
	readonly parameters = listResourcesSchema;
	readonly strict = true;

	readonly #session?: ToolSession;
	readonly #deps?: McpLazyToolDeps;

	constructor(session?: ToolSession, deps?: McpLazyToolDeps) {
		this.#session = session;
		this.#deps = deps;
	}

	async execute(_toolCallId: string, params: ListMcpResourcesParams): Promise<AgentToolResult<Record<string, unknown>>> {
		const manager = resolveMcpManager(this.#session, this.#deps);
		const targetServers = params.server_name?.trim()
			? [params.server_name.trim()]
			: manager.getConnectedServers();

		const items: Array<{ serverName: string; kind: "resource" | "template"; uri: string; name?: string; description?: string }> = [];
		for (const srv of targetServers) {
			const conn = typeof manager.getConnection === "function" ? manager.getConnection(srv) : undefined;
			if (params.refresh || (conn && conn.resources === undefined)) {
				await manager.refreshServerResources(srv);
			}
			const data = manager.getServerResources(srv);
			if (!data) continue;
			for (const res of data.resources) {
				items.push({
					serverName: srv,
					kind: "resource",
					uri: res.uri,
					name: res.name,
					description: res.description,
				});
			}
			for (const tpl of data.templates) {
				items.push({
					serverName: srv,
					kind: "template",
					uri: tpl.uriTemplate,
					name: tpl.name,
					description: tpl.description,
				});
			}
		}

		if (items.length === 0) {
			return toolResult<Record<string, unknown>>({ count: 0, resources: [] })
				.text("No MCP resources available.")
				.done();
		}

		const lines = items.map(
			item => `- [${item.serverName}] (${item.kind}) ${item.uri}${item.name ? ` - ${item.name}` : ""}`,
		);
		return toolResult<Record<string, unknown>>({ count: items.length, resources: items })
			.text(lines.join("\n"))
			.done();
	}
}

const readResourceSchema = z.object({
	server_name: z.string().describe("MCP server name hosting the resource"),
	uri: z.string().describe("Resource URI to read"),
});

export type ReadMcpResourceParams = z.infer<typeof readResourceSchema>;

export class ReadMcpResourceTool implements AgentTool<typeof readResourceSchema> {
	readonly name = "read_resource";
	readonly label = "Read MCP Resource";
	readonly loadMode = "discoverable";
	readonly summary = "Read a specific resource from a connected MCP server";
	readonly description = "Read the contents of a resource identified by server_name and uri from a connected MCP server.";
	readonly parameters = readResourceSchema;
	readonly strict = true;

	readonly #session?: ToolSession;
	readonly #deps?: McpLazyToolDeps;

	constructor(session?: ToolSession, deps?: McpLazyToolDeps) {
		this.#session = session;
		this.#deps = deps;
	}

	async execute(
		_toolCallId: string,
		params: ReadMcpResourceParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const manager = resolveMcpManager(this.#session, this.#deps);
		const serverName = params.server_name.trim();
		const uri = params.uri.trim();
		if (!serverName || !uri) {
			throw new ToolError("Action requires non-empty 'server_name' and 'uri'.");
		}
		const res = await manager.readServerResource(serverName, uri, { signal });
		if (!res) {
			throw new ToolError(`MCP server '${serverName}' is not connected or returned no resource for '${uri}'.`);
		}
		const rendered = res.contents
			.map(item => {
				if (typeof item.text === "string") return item.text;
				if (typeof item.blob === "string") return `[Binary resource (${item.mimeType ?? "application/octet-stream"}), ${item.blob.length} base64 chars]`;
				return `[Resource ${item.uri}]`;
			})
			.join("\n\n");

		return toolResult<Record<string, unknown>>({ serverName, uri, contents: res.contents })
			.text(wrapUntrustedData(`mcp-resource:${serverName}/${uri}`, rendered || "(empty resource)"))
			.done();
	}
}
