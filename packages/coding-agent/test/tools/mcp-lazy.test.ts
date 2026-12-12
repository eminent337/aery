import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCPManager } from "../../src/mcp/manager";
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

	it("connects to a live spawned stdio MCP server and runs list, describe, call, list_resources, and read_resource end-to-end", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-live-mcp-"));
		const serverScript = path.join(tmpDir, "echo-mcp-server.ts");
		fs.writeFileSync(
			serverScript,
			`import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
	const trimmed = line.trim();
	if (!trimmed) return;
	const msg = JSON.parse(trimmed);
	if (msg.id === undefined || msg.id === null) return;
	let result: unknown = {};
	switch (msg.method) {
		case "initialize":
			result = {
				protocolVersion: "2024-11-05",
				capabilities: { tools: {}, resources: {} },
				serverInfo: { name: "live-echo-mcp", version: "1.0.0" },
			};
			break;
		case "tools/list":
			result = {
				tools: [
					{
						name: "add_numbers",
						description: "Add two numbers on the live stdio server",
						inputSchema: {
							type: "object",
							properties: { a: { type: "number" }, b: { type: "number" } },
							required: ["a", "b"],
						},
					},
				],
			};
			break;
		case "tools/call": {
			const args = msg.params?.arguments ?? {};
			if (msg.params?.name === "add_numbers") {
				result = {
					content: [{ type: "text", text: "sum=" + String(Number(args.a) + Number(args.b)) }],
				};
			}
			break;
		}
		case "resources/list":
			result = {
				resources: [{ uri: "memo://status", name: "Server Status" }],
			};
			break;
		case "resources/templates/list":
			result = { resourceTemplates: [] };
			break;
		case "resources/read":
			result = {
				contents: [{ uri: msg.params?.uri, text: "LIVE_MCP_RESOURCE_OK" }],
			};
			break;
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
});
`,
		);

		const manager = new MCPManager(tmpDir, null);
		try {
			const loadRes = await manager.connectServers(
				{
					echo_live: {
						type: "stdio",
						command: process.execPath,
						args: ["run", serverScript],
						cwd: tmpDir,
					},
				},
				{},
			);
			expect(loadRes.errors.size).toBe(0);
			expect(loadRes.connectedServers).toContain("echo_live");

			const callTool = new CallMcpTool(undefined, { getMcpManager: () => manager });
			const listRes = await callTool.execute("live1", { action: "list", server_name: "echo_live" });
			expect(listRes.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("add_numbers");

			const descRes = await callTool.execute("live2", {
				action: "describe",
				server_name: "echo_live",
				tool_name: "add_numbers",
			});
			expect(descRes.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain('"a"');

			const execRes = await callTool.execute("live3", {
				action: "call",
				server_name: "echo_live",
				tool_name: "add_numbers",
				arguments: { a: 17, b: 25 },
			});
			expect(execRes.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("sum=42");

			const resListTool = new ListMcpResourcesTool(undefined, { getMcpManager: () => manager });
			const resList = await resListTool.execute("live4", { server_name: "echo_live" });
			expect(resList.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("memo://status");

			const resReadTool = new ReadMcpResourceTool(undefined, { getMcpManager: () => manager });
			const resRead = await resReadTool.execute("live5", {
				server_name: "echo_live",
				uri: "memo://status",
			});
			expect(resRead.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("LIVE_MCP_RESOURCE_OK");
		} finally {
			await manager.disconnectAll().catch(() => {});
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
