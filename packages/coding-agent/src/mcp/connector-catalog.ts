/**
 * Curated External App Connector Catalog (`connector-catalog.ts`).
 *
 * Ports Claude Desktop 19.9903.1's 1-click External App Connector Directory
 * into Aery's native MCP + OAuth + Vault architecture without adding startup bloat.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { readMCPConfigFile, removeMCPServer, updateMCPServer } from "./config-writer";
import { resolveDefaultMcpConfigPath } from "./mcpb-installer";
import type { MCPServerConfig } from "./types";

export type ExternalConnectorCategory =
	| "productivity"
	| "engineering"
	| "design"
	| "cloud"
	| "database"
	| "communication"
	| "office";

export interface ExternalConnectorEnvSpec {
	key: string;
	description: string;
	sensitive?: boolean;
}

export interface ExternalConnectorSpec {
	id: string;
	name: string;
	category: ExternalConnectorCategory;
	description: string;
	transport: "http" | "sse" | "stdio";
	authMode: "oauth" | "apikey" | "none";
	serverConfig: MCPServerConfig;
	requiredEnv?: ExternalConnectorEnvSpec[];
	docsUrl?: string;
}

const CLAUDE_DESKTOP_OFFICE_STDIO =
	"/home/aryee/.local/opt/claude-desktop/usr/lib/claude-desktop/resources/app.asar.unpacked/resources/office365-mcp/office365-mcp-stdio.mjs";

function resolveOffice365ServerConfig(): MCPServerConfig {
	if (fs.existsSync(CLAUDE_DESKTOP_OFFICE_STDIO)) {
		return {
			type: "stdio",
			command: "node",
			args: [CLAUDE_DESKTOP_OFFICE_STDIO],
		};
	}
	return {
		type: "stdio",
		command: "npx",
		args: ["-y", "@softeria/ms-365-mcp-server"],
	};
}

export const EXTERNAL_CONNECTOR_CATALOG: readonly ExternalConnectorSpec[] = [
	{
		id: "notion",
		name: "Notion",
		category: "productivity",
		description: "Search, read, create, and update Notion pages, databases, and comments.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.notion.com/mcp" },
		docsUrl: "https://developers.notion.com/docs/mcp",
	},
	{
		id: "linear",
		name: "Linear",
		category: "engineering",
		description: "Manage Linear issues, cycles, projects, teams, and statuses.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.linear.app/mcp" },
		docsUrl: "https://linear.app/docs/mcp",
	},
	{
		id: "figma",
		name: "Figma",
		category: "design",
		description: "Inspect Figma frames, design tokens, variables, and code-connect metadata.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.figma.com/mcp" },
		docsUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
	},
	{
		id: "github",
		name: "GitHub",
		category: "engineering",
		description: "GitHub repositories, issues, pull requests, actions, and code search.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://api.githubcopilot.com/mcp/" },
	},
	{
		id: "slack",
		name: "Slack",
		category: "communication",
		description: "Search channels/threads, read messages, and post updates to Slack.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.slack.com/mcp" },
	},
	{
		id: "atlassian",
		name: "Jira & Confluence (Atlassian)",
		category: "engineering",
		description: "Query and update Jira tickets and Confluence knowledge bases.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.atlassian.com/v1/mcp" },
	},
	{
		id: "stripe",
		name: "Stripe",
		category: "cloud",
		description: "Inspect Stripe customers, invoices, subscriptions, and payment intents.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.stripe.com" },
	},
	{
		id: "supabase",
		name: "Supabase",
		category: "database",
		description: "Manage Supabase Postgres schemas, migrations, SQL queries, and edge functions.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.supabase.com/mcp" },
	},
	{
		id: "sentry",
		name: "Sentry",
		category: "engineering",
		description: "Inspect Sentry stack traces, issues, releases, and root-cause events.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.sentry.dev/mcp" },
	},
	{
		id: "vercel",
		name: "Vercel",
		category: "cloud",
		description: "Manage Vercel deployments, projects, domains, and runtime logs.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.vercel.com" },
	},
	{
		id: "cloudflare",
		name: "Cloudflare Docs & Workers",
		category: "cloud",
		description: "Search Cloudflare docs and interact with Cloudflare Workers/KV/R2.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://docs.mcp.cloudflare.com/mcp" },
	},
	{
		id: "asana",
		name: "Asana",
		category: "productivity",
		description: "Create and track Asana tasks, sections, and project goals.",
		transport: "sse",
		authMode: "oauth",
		serverConfig: { type: "sse", url: "https://mcp.asana.com/sse" },
	},
	{
		id: "canva",
		name: "Canva",
		category: "design",
		description: "Create, inspect, and export Canva presentations and visual designs.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.canva.com/mcp" },
	},
	{
		id: "paypal",
		name: "PayPal",
		category: "cloud",
		description: "Manage PayPal invoices, orders, disputes, and transactions.",
		transport: "http",
		authMode: "oauth",
		serverConfig: { type: "http", url: "https://mcp.paypal.com/mcp" },
	},
	{
		id: "google_drive",
		name: "Google Drive",
		category: "productivity",
		description: "Search and read files across Google Drive.",
		transport: "stdio",
		authMode: "oauth",
		serverConfig: {
			type: "stdio",
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-gdrive"],
		},
	},
	{
		id: "office365",
		name: "Microsoft 365 / Office",
		category: "office",
		description: "Read and manage Microsoft 365 documents, spreadsheets, mail, and calendar.",
		transport: "stdio",
		authMode: "oauth",
		serverConfig: resolveOffice365ServerConfig(),
	},
	{
		id: "postgres",
		name: "PostgreSQL",
		category: "database",
		description: "Inspect Postgres schemas and run read-only SQL queries.",
		transport: "stdio",
		authMode: "apikey",
		serverConfig: {
			type: "stdio",
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-postgres"],
		},
		requiredEnv: [
			{
				key: "POSTGRES_URL",
				description: "PostgreSQL connection URL (or supply connection string as args[2])",
				sensitive: true,
			},
		],
	},
	{
		id: "sqlite",
		name: "SQLite",
		category: "database",
		description: "Inspect and query local SQLite databases.",
		transport: "stdio",
		authMode: "none",
		serverConfig: {
			type: "stdio",
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-sqlite", "--db-path", path.join(process.cwd(), "data.db")],
		},
	},
	{
		id: "obsidian",
		name: "Obsidian Vault (Stdio MCP)",
		category: "productivity",
		description: "Read and search local Markdown notes inside an Obsidian vault.",
		transport: "stdio",
		authMode: "apikey",
		serverConfig: {
			type: "stdio",
			command: "npx",
			args: ["-y", "mcp-obsidian"],
		},
		requiredEnv: [
			{
				key: "OBSIDIAN_API_KEY",
				description: "Obsidian Local REST API key",
				sensitive: true,
			},
		],
	},
	{
		id: "playwright",
		name: "Playwright Browser MCP",
		category: "engineering",
		description: "Standard Playwright MCP server for external MCP-compatible workflows.",
		transport: "stdio",
		authMode: "none",
		serverConfig: {
			type: "stdio",
			command: "npx",
			args: ["-y", "@playwright/mcp@latest"],
		},
	},
] as const;

export function getExternalConnector(id: string): ExternalConnectorSpec | undefined {
	const needle = id.trim().toLowerCase();
	return EXTERNAL_CONNECTOR_CATALOG.find(c => c.id.toLowerCase() === needle || c.name.toLowerCase() === needle);
}

export async function listExternalConnectors(options?: {
	query?: string;
	category?: string;
	mcpConfigPath?: string;
}): Promise<Array<ExternalConnectorSpec & { configured: boolean }>> {
	const cfgPath = options?.mcpConfigPath ? path.resolve(options.mcpConfigPath) : resolveDefaultMcpConfigPath();
	const mcpFile = await readMCPConfigFile(cfgPath).catch(() => ({ mcpServers: {} }));
	const configuredNames = new Set(Object.keys(mcpFile.mcpServers ?? {}).map(k => k.toLowerCase()));

	const q = options?.query?.trim().toLowerCase();
	const cat = options?.category?.trim().toLowerCase();

	return EXTERNAL_CONNECTOR_CATALOG.filter(c => {
		if (cat && c.category.toLowerCase() !== cat) return false;
		if (q) {
			return (
				c.id.toLowerCase().includes(q) ||
				c.name.toLowerCase().includes(q) ||
				c.description.toLowerCase().includes(q) ||
				c.category.toLowerCase().includes(q)
			);
		}
		return true;
	}).map(spec => ({
		...spec,
		configured: configuredNames.has(spec.id.toLowerCase()),
	}));
}

export interface ConnectExternalConnectorOptions {
	appId: string;
	mcpConfigPath?: string;
	serverName?: string;
	env?: Record<string, string>;
	args?: string[];
	urlOverride?: string;
}

export interface ConnectExternalConnectorResult {
	spec: ExternalConnectorSpec;
	serverName: string;
	serverConfig: MCPServerConfig;
	mcpConfigPath: string;
	missingEnv: string[];
}

export async function connectExternalConnector(
	options: ConnectExternalConnectorOptions,
): Promise<ConnectExternalConnectorResult> {
	const spec = getExternalConnector(options.appId);
	if (!spec) {
		throw new Error(
			`Unknown external connector "${options.appId}". Run action="catalog" to list available connectors.`,
		);
	}

	const serverName = (options.serverName?.trim() || spec.id).replace(/[^a-zA-Z0-9_.-]/g, "-");
	let serverConfig: MCPServerConfig;

	if (spec.serverConfig.type === "http" || spec.serverConfig.type === "sse") {
		serverConfig = {
			...spec.serverConfig,
			url: options.urlOverride?.trim() || spec.serverConfig.url,
		};
	} else {
		const mergedEnv = {
			...(spec.serverConfig.env ?? {}),
			...(options.env ?? {}),
		};
		const mergedArgs = options.args && options.args.length > 0 ? options.args : spec.serverConfig.args;
		serverConfig = {
			...spec.serverConfig,
			...(mergedArgs ? { args: [...mergedArgs] } : {}),
			...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
		};
	}

	const missingEnv: string[] = [];
	if (spec.requiredEnv) {
		const currentEnv = serverConfig.type === "stdio" ? (serverConfig.env ?? {}) : {};
		for (const req of spec.requiredEnv) {
			if (!currentEnv[req.key] && !process.env[req.key]) {
				missingEnv.push(req.key);
			}
		}
	}

	const mcpConfigPath = options.mcpConfigPath ? path.resolve(options.mcpConfigPath) : resolveDefaultMcpConfigPath();
	await updateMCPServer(mcpConfigPath, serverName, serverConfig);

	return {
		spec,
		serverName,
		serverConfig,
		mcpConfigPath,
		missingEnv,
	};
}

export async function disconnectExternalConnector(options: {
	appIdOrServerName: string;
	mcpConfigPath?: string;
}): Promise<{ removed: boolean; serverName: string }> {
	const serverName = options.appIdOrServerName.trim();
	const mcpConfigPath = options.mcpConfigPath ? path.resolve(options.mcpConfigPath) : resolveDefaultMcpConfigPath();
	try {
		await removeMCPServer(mcpConfigPath, serverName);
		return { removed: true, serverName };
	} catch {
		return { removed: false, serverName };
	}
}
