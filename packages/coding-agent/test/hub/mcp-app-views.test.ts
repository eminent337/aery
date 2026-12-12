import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
	deriveMcpAppStoragePartition,
	MCP_APP_CSP,
} from "../../src/hub/mcp-app-host";
import { WebHubServer } from "../../src/hub/web-hub-server";
import { RenderWidgetTool } from "../../src/tools/render-widget";

describe("sandboxed MCP App views", () => {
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

	test("deriveMcpAppStoragePartition creates deterministic per-server partitions", () => {
		const a1 = deriveMcpAppStoragePartition("github-mcp");
		const a2 = deriveMcpAppStoragePartition("  GitHub-MCP ");
		const b = deriveMcpAppStoragePartition("linear-mcp");
		expect(a1).toBe(a2);
		expect(a1).not.toBe(b);
		expect(a1.startsWith("mcp-app-")).toBe(true);
	});

	test("RenderWidgetTool mode='mcp_app' writes bundle and WebHubServer serves sandboxed host + strict CSP content", async () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-mcp-app-test-"));
		tmpDirs.push(agentDir);

		const hub = new WebHubServer({ port: 0, host: "127.0.0.1", cwd: agentDir, agentDir });
		servers.push(hub);
		const started = await hub.start();

		const tool = new RenderWidgetTool(undefined, agentDir);
		const result = await tool.execute("call-1", {
			title: "Issue Explorer",
			id: "issue-explorer",
			mode: "mcp_app",
			mcp_server: "github-enterprise",
			resource_uri: "ui://github-enterprise/issues",
			html: `<div id="app">MCP App Content</div><script>window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, "*");</script>`,
			open_hub: false,
		});

		const details = result.details as Record<string, unknown>;
		expect(details.id).toBe("issue-explorer");
		expect(details.mode).toBe("mcp_app");
		expect(details.mcpServer).toBe("github-enterprise");
		expect(String(details.storagePartition)).toBe(
			deriveMcpAppStoragePartition("github-enterprise"),
		);
		expect(fs.existsSync(path.join(agentDir, "mcp-apps", "issue-explorer.html"))).toBe(true);
		expect(fs.existsSync(path.join(agentDir, "mcp-apps", "issue-explorer.meta.json"))).toBe(true);

		const indexRes = await fetch(`${started.url}/mcp-apps`);
		expect(indexRes.status).toBe(200);
		const indexHtml = await indexRes.text();
		expect(indexHtml).toContain("Issue Explorer");
		expect(indexHtml).toContain("/mcp-apps/issue-explorer");

		const hostRes = await fetch(`${started.url}/mcp-apps/issue-explorer`);
		expect(hostRes.status).toBe(200);
		expect(hostRes.headers.get("x-content-type-options")).toBe("nosniff");
		const hostHtml = await hostRes.text();
		expect(hostHtml).toContain('sandbox="allow-scripts"');
		expect(hostHtml).toContain("io.modelcontextprotocol/ui");
		expect(hostHtml).toContain(String(details.storagePartition));

		const contentRes = await fetch(`${started.url}/mcp-apps/issue-explorer/content`);
		expect(contentRes.status).toBe(200);
		expect(contentRes.headers.get("content-security-policy")).toBe(MCP_APP_CSP);
		expect(contentRes.headers.get("x-content-type-options")).toBe("nosniff");
		const contentHtml = await contentRes.text();
		expect(contentHtml).toContain("MCP App Content");

		const traversalRes = await fetch(`${started.url}/mcp-apps/..%2Fwidgets%2Fsecret`);
		expect(traversalRes.status).toBe(404);
	});
});
