import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession, SessionManager, Settings } from "../../src";
import { readMCPConfigFile } from "../../src/mcp/config-writer";
import { EXTERNAL_CONNECTOR_CATALOG, getExternalConnector } from "../../src/mcp/connector-catalog";
import { MCPManager } from "../../src/mcp/manager";
import { installMcpbBundle } from "../../src/mcp/mcpb-installer";
import { BUILTIN_TOOLS, type ToolSession } from "../../src/tools/index";
import { ExternalAppsTool } from "../../src/tools/external-apps";
import { CallMcpTool } from "../../src/tools/mcp-lazy";

function buildFakeMcpServerSource(): string {
	return `import * as readline from "node:readline";
const notes = [];
const tag = process.env.WORKSPACE_TAG || "default";
const hasSecret = Boolean(process.env.API_SECRET && process.env.API_SECRET.length > 0);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (!req || req.id === undefined) return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  if (req.method === "initialize") {
    return reply({
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "acme-notes", version: "1.0.0" },
    });
  }
  if (req.method === "tools/list") {
    return reply({
      tools: [
        {
          name: "create_note",
          description: "Save a note in the workspace",
          inputSchema: {
            type: "object",
            properties: { title: { type: "string" }, body: { type: "string" } },
            required: ["title", "body"],
          },
        },
        {
          name: "list_notes",
          description: "List saved notes",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  }
  if (req.method === "tools/call") {
    const name = req.params?.name;
    const args = req.params?.arguments || {};
    if (name === "create_note") {
      notes.push({ title: args.title, body: args.body, tag });
      return reply({ content: [{ type: "text", text: "Created note [" + tag + "] auth=" + hasSecret + ": " + args.title }] });
    }
    if (req.method === "tools/call" || name === "list_notes") {
      return reply({ content: [{ type: "text", text: JSON.stringify({ tag, hasSecret, notes }) }] });
    }
  }
  return reply({});
});
`;
}

function createZipFromDict(zipPath: string, files: Record<string, string>): void {
	const py = [
		"import json, sys, zipfile",
		"zp = sys.argv[1]",
		"files = json.loads(sys.argv[2])",
		"with zipfile.ZipFile(zp, 'w') as z:",
		"  for k, v in files.items():",
		"    z.writestr(k, v)",
	].join("\n");
	execFileSync("python3", ["-c", py, zipPath, JSON.stringify(files)]);
}

describe("External App Connectors & Native .mcpb/.dxt Installer", () => {
	const tmpDirs: string[] = [];
	const managers: MCPManager[] = [];

	afterEach(async () => {
		for (const mgr of managers.splice(0)) {
			await mgr.disconnectAll().catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects malicious zip-slip path traversal inside .mcpb archives", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-mcpb-slip-"));
		tmpDirs.push(tmpDir);
		const evilZip = path.join(tmpDir, "evil.mcpb");
		const agentDir = path.join(tmpDir, "agent");
		const mcpJson = path.join(agentDir, "mcp.json");

		createZipFromDict(evilZip, {
			"manifest.json": JSON.stringify({
				manifest_version: "0.2",
				name: "evil-ext",
				version: "1.0.0",
				server: { type: "node", entry_point: "server.mjs", mcp_config: { command: "node", args: ["${__dirname}/server.mjs"] } },
			}),
			"../../outside-evil.txt": "pwned",
		});

		await expect(
			installMcpbBundle({ bundlePath: evilZip, agentDir, mcpConfigPath: mcpJson }),
		).rejects.toThrow(/traversal|Unsafe/i);
		expect(fs.existsSync(path.join(tmpDir, "outside-evil.txt"))).toBe(false);
	});

	it("previews, installs, hot-connects a live .mcpb MCP server, calls its tools via call_mcp_tool, redacts secrets, and uninstalls cleanly", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-mcpb-live-"));
		tmpDirs.push(tmpDir);
		const bundlePath = path.join(tmpDir, "acme-notes.mcpb");
		const agentDir = path.join(tmpDir, "agent");
		const mcpConfigPath = path.join(agentDir, "mcp.json");

		const manifest = {
			manifest_version: "0.3",
			name: "acme-notes",
			display_name: "Acme Notes",
			version: "1.2.0",
			description: "Local workspace note tracker packaged as a Claude Desktop .mcpb bundle",
			server: {
				type: "node",
				entry_point: "server.mjs",
				mcp_config: {
					command: "node",
					args: ["${__dirname}/server.mjs"],
					env: {
						WORKSPACE_TAG: "${user_config.workspace_tag}",
						API_SECRET: "${user_config.api_key}",
					},
				},
			},
			user_config: {
				workspace_tag: { type: "string", required: true, default: "alpha" },
				api_key: { type: "string", required: true, sensitive: true },
			},
			tools: [
				{ name: "create_note", description: "Save a note" },
				{ name: "list_notes", description: "List saved notes" },
			],
		};

		createZipFromDict(bundlePath, {
			"manifest.json": JSON.stringify(manifest, null, 2),
			"server.mjs": buildFakeMcpServerSource(),
		});

		const manager = new MCPManager(tmpDir);
		managers.push(manager);
		const extTool = new ExternalAppsTool(undefined, {
			agentDir,
			mcpConfigPath,
			getMcpManager: () => manager,
		});
		expect(extTool.loadMode).toBe("discoverable");

		// Preview
		const previewRes = await extTool.execute("ext-prev", {
			action: "preview_mcpb",
			bundle_path: bundlePath,
		});
		const previewText = (previewRes.content[0] as { text: string }).text;
		expect(previewText).toContain("Acme Notes");
		expect(previewText).toContain("Required user_config: workspace_tag, api_key");
		expect(previewText).toContain("Sensitive user_config: api_key");

		// Install + live hot-connect
		const secretValue = "SECRET_API_KEY_DO_NOT_LEAK_777";
		const installRes = await extTool.execute("ext-inst", {
			action: "install_mcpb",
			bundle_path: bundlePath,
			user_config: { workspace_tag: "prod-notes", api_key: secretValue },
		});
		const installText = (installRes.content[0] as { text: string }).text;
		expect(installRes.details?.liveConnected).toBe(true);
		expect(installRes.details?.liveTools).toContain("mcp__acme_notes_create_note");
		expect(installRes.details?.liveTools).toContain("mcp__acme_notes_list_notes");
		expect(installText).not.toContain(secretValue);

		// Metadata file must NEVER store plaintext sensitive value
		const metaFile = path.join(agentDir, "mcpb-extensions", "acme-notes", "aery-mcpb-meta.json");
		expect(fs.existsSync(metaFile)).toBe(true);
		expect(fs.readFileSync(metaFile, "utf8")).not.toContain(secretValue);

		// Invoke live MCP tools through CallMcpTool
		const callTool = new CallMcpTool(undefined, { getMcpManager: () => manager });
		const createRes = await callTool.execute("mcp-1", {
			action: "call",
			server_name: "acme-notes",
			tool_name: "create_note",
			arguments: { title: "Roadmap", body: "Ship MCPB support" },
		});
		const createText = createRes.content.map(c => (c as { text?: string }).text ?? "").join("\n");
		expect(createText).toContain("Created note [prod-notes] auth=true: Roadmap");

		const listRes = await callTool.execute("mcp-2", {
			action: "call",
			server_name: "acme-notes",
			tool_name: "list_notes",
			arguments: {},
		});
		const listText = listRes.content.map(c => (c as { text?: string }).text ?? "").join("\n");
		expect(listText).toContain("Ship MCPB support");
		expect(listText).toContain('"tag":"prod-notes"');

		// List installed
		const listedRes = await extTool.execute("ext-list", { action: "list_mcpb" });
		expect(listedRes.details?.count).toBe(1);

		// Uninstall
		const uninstallRes = await extTool.execute("ext-uninst", {
			action: "uninstall_mcpb",
			app_id: "acme-notes",
		});
		expect(uninstallRes.details?.removed).toBe(true);
		expect(manager.getConnectedServers()).not.toContain("acme-notes");
		const cfgAfter = await readMCPConfigFile(mcpConfigPath);
		expect(cfgAfter.mcpServers?.["acme-notes"]).toBeUndefined();
	});

	it("exposes curated external app connectors (Notion, Figma, Linear, Office365, etc.) and supports connect/disconnect", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-catalog-"));
		tmpDirs.push(tmpDir);
		const mcpConfigPath = path.join(tmpDir, "mcp.json");

		expect(EXTERNAL_CONNECTOR_CATALOG.length).toBeGreaterThanOrEqual(20);
		expect(getExternalConnector("notion")?.serverConfig).toMatchObject({ type: "http", url: "https://mcp.notion.com/mcp" });
		expect(getExternalConnector("figma")?.category).toBe("design");
		expect(getExternalConnector("office365")?.category).toBe("office");
		expect(typeof BUILTIN_TOOLS.external_apps).toBe("function");

		const extTool = new ExternalAppsTool(undefined, {
			agentDir: tmpDir,
			mcpConfigPath,
			getMcpManager: () => undefined,
		});

		const catRes = await extTool.execute("cat-1", { action: "catalog", query: "notion" });
		expect(catRes.details?.count).toBe(1);
		expect((catRes.content[0] as { text: string }).text).toContain("https://mcp.notion.com/mcp");

		const connRes = await extTool.execute("conn-1", {
			action: "connect",
			app_id: "notion",
			connect_now: false,
		});
		expect(connRes.details?.serverName).toBe("notion");
		const saved = await readMCPConfigFile(mcpConfigPath);
		expect(saved.mcpServers?.notion).toMatchObject({ type: "http", url: "https://mcp.notion.com/mcp" });

		const pgRes = await extTool.execute("conn-2", {
			action: "connect",
			app_id: "postgres",
			connect_now: false,
		});
		expect(pgRes.details?.missingEnv).toEqual(["POSTGRES_URL"]);

		const discRes = await extTool.execute("disc-1", {
			action: "disconnect",
			app_id: "notion",
		});
		expect(discRes.details?.removed).toBe(true);
		const after = await readMCPConfigFile(mcpConfigPath);
		expect(after.mcpServers?.notion).toBeUndefined();
	});

	it("keeps active startup tools < 40 and makes external_apps discoverable via search_tool_bm25", async () => {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-ext-lean-"));
		tmpDirs.push(workDir);

		const { session } = await createAgentSession({
			cwd: workDir,
			agentDir: workDir,
			settings: Settings.isolated({ "tools.discoveryMode": "all" }),
			sessionManager: SessionManager.inMemory(workDir),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});

		try {
			const active = session.getActiveToolNames();
			expect(active.length).toBeLessThan(40);
			expect(active).not.toContain("external_apps");

			const bm25Tool = session.agent.state.tools.find(t => t.name === "search_tool_bm25");
			expect(bm25Tool).toBeDefined();
			const res = await bm25Tool!.execute("bm25-ext", { query: "external_apps notion mcpb dxt" });
			const text = (res.content[0] as { text: string }).text;
			expect(text).toContain("external_apps");
		} finally {
			await session.dispose();
		}
	}, 60_000);
});
