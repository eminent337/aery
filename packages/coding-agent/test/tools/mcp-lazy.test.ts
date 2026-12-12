import { describe, expect, it } from "bun:test";
import type { MCPManager } from "../../src/mcp/manager";
import { CallMcpTool, ListMcpResourcesTool, ReadMcpResourceTool } from "../../src/tools/mcp-lazy";

function createFakeManager() {
	const calls: Array<{ server: string; tool: string; args: unknown }> = [];
	const mockTools = [
		{
			name: "mcp__obsidian_search_vault",
			mcpToolName: "search_vault",
			mcpServerName: "obsidian",
			description: "Search notes inside the Obsidian vault by keyword",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string" },
					limit: { type: "number" },
				},
				required: ["query"],
			},
			execute: async (_id: string, params: unknown) => {
				calls.push({ server: "obsidian", tool: "search_vault", args: params });
				return {
					content: [{ type: "text", text: `matched:${JSON.stringify(params)}` }],
					details: { serverName: "obsidian", mcpToolName: "search_vault", isError: false },
				};
			},
		},
		{
			name: "mcp__github_get_issue",
			mcpToolName: "get_issue",
			mcpServerName: "github",
			description: "Fetch a GitHub issue by number",
			parameters: {
				type: "object",
				properties: { issue_number: { type: "number" } },
				required: ["issue_number"],
			},
			execute: async () => ({
				content: [{ type: "text", text: "permission denied" }],
				details: { serverName: "github", mcpToolName: "get_issue", isError: true },
			}),
		},
	];

	const manager = {
		getTools: () => mockTools,
		getAllServerNames: () => ["obsidian", "github"],
		getConnectedServers: () => ["obsidian"],
		refreshServerResources: async () => {},
		getServerResources: (srv: string) =>
			srv === "obsidian"
				? {
						resources: [{ uri: "vault://daily/today.md", name: "Daily Note" }],
						templates: [{ uriTemplate: "vault://note/{path}", name: "Note Template" }],
					}
				: undefined,
		readServerResource: async (srv: string, uri: string) =>
			srv === "obsidian" && uri === "vault://daily/today.md"
				? { contents: [{ uri, text: "# Today\n- Ship Option 2" }] }
				: undefined,
	} as unknown as MCPManager;

	return { manager, calls };
}

describe("Lazy MCP tools (call_mcp_tool, list_resources, read_resource)", () => {
	it("lists compact tool summaries and supports server + query filtering without dumping schemas", async () => {
		const { manager } = createFakeManager();
		const tool = new CallMcpTool(undefined, { getMcpManager: () => manager });

		const allRes = await tool.execute("c1", { action: "list" });
		const allText = allRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(allText).toContain("[obsidian]");
		expect(allText).toContain("search_vault");
		expect(allText).toContain("[github]");
		expect(allText).not.toContain('"properties"');

		const filteredRes = await tool.execute("c2", { action: "list", server_name: "obsidian", query: "vault" });
		expect((filteredRes.details as { count: number }).count).toBe(1);
		const filteredText = filteredRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(filteredText).toContain("search_vault");
		expect(filteredText).not.toContain("get_issue");
	});

	it("describes one tool schema on demand", async () => {
		const { manager } = createFakeManager();
		const tool = new CallMcpTool(undefined, { getMcpManager: () => manager });

		const res = await tool.execute("c3", {
			action: "describe",
			server_name: "obsidian",
			tool_name: "search_vault",
		});
		const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("obsidian/search_vault");
		expect(text).toContain('"query"');
		expect(text).toContain('"required"');
	});

	it("calls matching MCP tool with arguments and propagates MCP error flag cleanly", async () => {
		const { manager, calls } = createFakeManager();
		const tool = new CallMcpTool(undefined, { getMcpManager: () => manager });

		const okRes = await tool.execute("c4", {
			action: "call",
			server_name: "obsidian",
			tool_name: "search_vault",
			arguments: { query: "colab", limit: 5 },
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args).toEqual({ query: "colab", limit: 5 });
		const okText = okRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(okText).toContain('"query":"colab"');

		await expect(
			tool.execute("c5", { action: "call", server_name: "github", tool_name: "get_issue", arguments: { issue_number: 1 } }),
		).rejects.toThrow("permission denied");

		await expect(
			tool.execute("c6", { action: "call", server_name: "obsidian", tool_name: "missing_tool" }),
		).rejects.toThrow("Available tools on 'obsidian': search_vault");
	});

	it("lists and reads MCP server resources", async () => {
		const { manager } = createFakeManager();
		const listTool = new ListMcpResourcesTool(undefined, { getMcpManager: () => manager });
		const readTool = new ReadMcpResourceTool(undefined, { getMcpManager: () => manager });

		const listRes = await listTool.execute("r1", {});
		const listText = listRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(listText).toContain("vault://daily/today.md");
		expect(listText).toContain("vault://note/{path}");

		const readRes = await readTool.execute("r2", {
			server_name: "obsidian",
			uri: "vault://daily/today.md",
		});
		const readText = readRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(readText).toContain("Ship Option 2");
	});
});
