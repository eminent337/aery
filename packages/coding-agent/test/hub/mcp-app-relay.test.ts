import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
	dispatchMcpAppToolCall,
	writeMcpAppBundle,
} from "../../src/hub/mcp-app-host";
import { WebHubServer } from "../../src/hub/web-hub-server";
import type { MCPManager } from "../../src/mcp/manager";

describe("two-way MCP App tools/call relay", () => {
	const tmpDirs: string[] = [];
	const servers: WebHubServer[] = [];

	afterEach(async () => {
		for (const hub of servers.splice(0)) {
			await hub.stop().catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	function createMockManager(): MCPManager {
		const fakeTools = [
			{
				name: "mcp__github-mcp__create_issue",
				mcpServerName: "github-mcp",
				mcpToolName: "create_issue",
				execute: async (_callId: string, params: Record<string, unknown>) => ({
					content: [{ type: "text", text: `Created issue: ${String(params.title ?? "")}` }],
					details: { ok: true, params },
				}),
			},
			{
				name: "mcp__slack-mcp__post_message",
				mcpServerName: "slack-mcp",
				mcpToolName: "post_message",
				execute: async () => ({
					content: [{ type: "text", text: "Should never run from github-mcp app" }],
				}),
			},
		];
		return {
			getTools: () => fakeTools,
		} as unknown as MCPManager;
	}

	test("enforces approval, cross-server isolation, and executes scoped MCP tools", async () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-relay-test-"));
		tmpDirs.push(agentDir);
		writeMcpAppBundle({
			agentDir,
			id: "gh-board",
			title: "GitHub Board",
			mcpServer: "github-mcp",
			html: "<div>board</div>",
		});

		const manager = createMockManager();

		const unapproved = await dispatchMcpAppToolCall({
			appId: "gh-board",
			toolName: "create_issue",
			args: { title: "Bug" },
			approved: false,
			agentDir,
			getMcpManager: () => manager,
		});
		expect(unapproved.ok).toBe(false);
		if (!unapproved.ok) expect(unapproved.code).toBe("APPROVAL_REQUIRED");

		const crossServer = await dispatchMcpAppToolCall({
			appId: "gh-board",
			toolName: "mcp__slack-mcp__post_message",
			args: { text: "hi" },
			approved: true,
			agentDir,
			getMcpManager: () => manager,
		});
		expect(crossServer.ok).toBe(false);
		if (!crossServer.ok) expect(crossServer.code).toBe("CROSS_SERVER_DENIED");

		const foreignTool = await dispatchMcpAppToolCall({
			appId: "gh-board",
			toolName: "post_message",
			args: {},
			approved: true,
			agentDir,
			getMcpManager: () => manager,
		});
		expect(foreignTool.ok).toBe(false);
		if (!foreignTool.ok) expect(foreignTool.code).toBe("TOOL_NOT_FOUND");

		const okRes = await dispatchMcpAppToolCall({
			appId: "gh-board",
			toolName: "create_issue",
			args: { title: "Ship relay" },
			approved: true,
			agentDir,
			getMcpManager: () => manager,
		});
		expect(okRes.ok).toBe(true);
		if (okRes.ok) {
			expect(okRes.server).toBe("github-mcp");
			expect(okRes.tool).toBe("create_issue");
			expect(okRes.text).toBe("Created issue: Ship relay");
		}
	});

	test("WebHubServer relays MCP App tools/call over WebSocket and HTTP POST", async () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-relay-hub-"));
		tmpDirs.push(agentDir);
		writeMcpAppBundle({
			agentDir,
			id: "gh-board",
			title: "GitHub Board",
			mcpServer: "github-mcp",
			html: "<div>board</div>",
		});

		const manager = createMockManager();
		const hub = new WebHubServer({
			port: 0,
			host: "127.0.0.1",
			cwd: agentDir,
			agentDir,
			getMcpManager: () => manager,
		});
		servers.push(hub);
		const started = await hub.start();

		// 1. HTTP POST check
		const postRes = await fetch(`${started.url}/api/mcp-apps/gh-board/tools/call`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				toolName: "create_issue",
				args: { title: "Via HTTP" },
				approved: true,
			}),
		});
		expect(postRes.status).toBe(200);
		const postJson = (await postRes.json()) as { ok: boolean; text: string };
		expect(postJson.ok).toBe(true);
		expect(postJson.text).toBe("Created issue: Via HTTP");

		// 2. WebSocket round-trip check
		const wsUrl = started.url.replace(/^http/, "ws") + "/ws";
		const wsReply = await new Promise<{ ok: boolean; requestId: string; text: string }>((resolve, reject) => {
			const ws = new WebSocket(wsUrl);
			const timer = setTimeout(() => reject(new Error("WebSocket relay timeout")), 4000);
			ws.addEventListener("open", () => {
				ws.send(
					JSON.stringify({
						type: "mcp_app_tool_call",
						requestId: "req-ws-1",
						appId: "gh-board",
						toolName: "create_issue",
						args: { title: "Via WS" },
						approved: true,
					}),
				);
			});
			ws.addEventListener("message", ev => {
				const msg = JSON.parse(String(ev.data)) as { type?: string; requestId?: string; ok?: boolean; text?: string };
				if (msg.type === "mcp_app_tool_result" && msg.requestId === "req-ws-1") {
					clearTimeout(timer);
					ws.close();
					resolve({ ok: Boolean(msg.ok), requestId: msg.requestId, text: String(msg.text ?? "") });
				}
			});
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error("WebSocket error"));
			});
		});

		expect(wsReply).toEqual({
			ok: true,
			requestId: "req-ws-1",
			text: "Created issue: Via WS",
		});
	});
});
