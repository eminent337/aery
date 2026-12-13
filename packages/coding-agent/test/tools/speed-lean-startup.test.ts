import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession, SessionManager, Settings } from "../../src";
import { MCPManager } from "../../src/mcp/manager";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { createMockSubagentSession, SubagentRunner } from "../../src/registry/subagent-runner";
import {
	claimPrewarmedWorktree,
	cleanupPrewarmedWorktrees,
	getPrewarmedWorktreeStatus,
	prewarmWorktree,
} from "../../src/task/worktree";
import {
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOLS,
	DISCOVERABLE_BUILTIN_SPECS,
} from "../../src/tools/registry";
import { ConversationSearchTool } from "../../src/tools/conversation-search";
import { ExternalAppsTool } from "../../src/tools/external-apps";
import { FastFileSearchTool } from "../../src/tools/file-indexer";
import { InvokeSubagentTool } from "../../src/tools/invoke-subagent";
import { EnterWorktreeTool, ExitWorktreeTool } from "../../src/tools/worktree";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(dir: string): void {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
	fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\n");
	execFileSync("git", ["add", "README.md"], { cwd: dir });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("Aery Speed, Lean-Startup, Workers & Worktree Pre-Warming Pack", () => {
	const origCwd = process.cwd();
	const tmpDirs: string[] = [];
	const reposToClean: string[] = [];
	const fileToolsToDispose: FastFileSearchTool[] = [];
	const mcpManagersToClose: MCPManager[] = [];

	afterEach(async () => {
		try {
			process.chdir(origCwd);
		} catch {}
		for (const mgr of mcpManagersToClose.splice(0)) {
			await mgr.disconnectAll().catch(() => undefined);
		}
		for (const tool of fileToolsToDispose.splice(0)) {
			tool.dispose();
		}
		for (const repo of reposToClean.splice(0)) {
			await cleanupPrewarmedWorktrees(repo).catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps BUILTIN_TOOL_NAMES and DISCOVERABLE_BUILTIN_SPECS aligned 1-to-1 with BUILTIN_TOOLS", () => {
		const registryKeys = Object.keys(BUILTIN_TOOLS);
		expect(BUILTIN_TOOL_NAMES.length).toBe(registryKeys.length);
		expect(new Set(BUILTIN_TOOL_NAMES)).toEqual(new Set(registryKeys));
		for (const [name, spec] of Object.entries(DISCOVERABLE_BUILTIN_SPECS)) {
			expect(name).toBe(spec.name);
			expect(spec.summary.trim().length).toBeGreaterThan(0);
			expect(spec.label.trim().length).toBeGreaterThan(0);
		}
	});

	it("boots createAgentSession with <= 20 active tools and lazy-loads discoverable tools on activation", async () => {
		const tmpDir = makeTempDir("aery-lean-session-");
		tmpDirs.push(tmpDir);

		const { session } = await createAgentSession({
			cwd: tmpDir,
			sessionManager: SessionManager.inMemory(tmpDir),
			settings: Settings.isolated({ "tools.discoveryMode": "all" }),
			enableMCP: false,
			hasUI: false,
		});

		try {
			const activeNames = session.getActiveToolNames();
			expect(activeNames.length).toBeLessThanOrEqual(20);
			expect(activeNames).toContain("read");
			expect(activeNames).toContain("edit");
			expect(activeNames).toContain("bash");
			expect(activeNames).toContain("search_tool_bm25");

			// Discoverable heavy tools must appear in discovery before activation
			const discoverableNames = new Set(session.getDiscoverableTools().map(t => t.name));
			for (const name of ["external_apps", "desktop_control", "colab", "pr_review", "fast_file_search"]) {
				expect(discoverableNames.has(name)).toBe(true);
				expect(session.getToolByName(name)).toBeUndefined();
			}

			// BM25 search_tool_bm25 locates and auto-activates lazy discoverable tools
			const bm25Tool = session.getToolByName("search_tool_bm25");
			expect(bm25Tool).toBeDefined();
			const searchRes = await bm25Tool!.execute("bm25-1", {
				action: "search",
				query: "fast_file_search",
				limit: 5,
			} as any);
			const searchDetails = searchRes.details as { tools?: Array<{ name: string }>; activated_tools?: string[] };
			expect(searchDetails.tools?.some(t => t.name === "fast_file_search")).toBe(true);
			expect(searchDetails.activated_tools).toContain("fast_file_search");
			expect(session.getToolByName("fast_file_search")).toBeDefined();
			expect(session.getActiveToolNames()).toContain("fast_file_search");

			// Explicit activation of an unloaded lazy tool materializes, wraps, registers, and activates it
			const activated = await session.activateDiscoveredTools(["external_apps"]);
			expect(activated).toContain("external_apps");
			expect(session.getToolByName("external_apps")).toBeDefined();
			expect(session.getActiveToolNames()).toContain("external_apps");

			const extRes = await session.getToolByName("external_apps")!.execute("ext-1", { action: "catalog" } as any);
			const extText = (extRes.content[0] as { text: string }).text;
			expect(extText).toContain("Notion");
		} finally {
			await session.dispose();
		}
	});

	it("offloads FastFileSearchTool scan + search to an off-thread Worker", async () => {
		const dir = makeTempDir("aery-worker-files-");
		tmpDirs.push(dir);
		fs.mkdirSync(path.join(dir, "src", "auth"), { recursive: true });
		fs.writeFileSync(path.join(dir, "src", "auth", "tokenVerifier.ts"), "export const verify = () => true;\n");
		fs.writeFileSync(path.join(dir, "src", "index.ts"), "console.log('hi');\n");

		const tool = new FastFileSearchTool();
		fileToolsToDispose.push(tool);

		const idxRes = await tool.execute("idx-1", { action: "index_directory", directory: dir });
		expect((idxRes.content[0] as { text: string }).text).toContain("Indexed 2 files");
		expect(tool.usedWorker).toBe(true);

		const searchRes = await tool.execute("idx-2", { action: "search", query: "tokenVer" });
		const text = (searchRes.content[0] as { text: string }).text;
		expect(text).toContain("tokenVerifier.ts");
	});

	it("offloads ConversationSearchTool BM25 scoring to a Worker on 30+ messages", async () => {
		const dir = makeTempDir("aery-worker-conv-");
		tmpDirs.push(dir);
		const sessionFile = path.join(dir, "session.jsonl");
		const lines: string[] = [
			JSON.stringify({ type: "session", id: "sess-worker", version: 3, timestamp: new Date().toISOString(), cwd: dir }),
		];
		for (let i = 0; i < 30; i++) {
			const text =
				i === 17
					? "QuantumBananaHyperdrive calibration succeeded on GPU node 4."
					: `Routine build step message number ${i} completed cleanly.`;
			lines.push(
				JSON.stringify({
					type: "message",
					id: `m-${i}`,
					parentId: i > 0 ? `m-${i - 1}` : null,
					timestamp: new Date(Date.now() + i * 1000).toISOString(),
					message: { role: i % 2 === 0 ? "user" : "assistant", content: text },
				}),
			);
		}
		fs.writeFileSync(sessionFile, `${lines.join("\n")}\n`);

		const tool = new ConversationSearchTool({ getSessionFile: () => sessionFile } as any);
		const res = await tool.execute("cs-1", { query: "QuantumBananaHyperdrive", maxResults: 5 });
		const details = res.details as { totalMessages: number; results: number; usedWorker: boolean };
		expect(details.totalMessages).toBe(30);
		expect(details.results).toBeGreaterThanOrEqual(1);
		expect(details.usedWorker).toBe(true);
		expect((res.content[0] as { text: string }).text).toContain("Message 17");
	});

	it("configures non-locking git flags (-c gc.auto=0 -c core.commitGraph=false)", () => {
		const gitSrc = fs.readFileSync(path.resolve(import.meta.dir, "../../src/utils/git.ts"), "utf8");
		expect(gitSrc).toContain('["gc.auto", "0"]');
		expect(gitSrc).toContain('["core.commitGraph", "false"]');
	});

	it("pre-warms git worktrees and lets EnterWorktreeTool claim them with prewarmed=true", async () => {
		const repo = makeTempDir("aery-prewarm-repo-");
		const wtRoot = makeTempDir("aery-prewarm-wt-");
		tmpDirs.push(repo, wtRoot);
		reposToClean.push(repo);
		initTempGitRepo(repo);

		const entry = await prewarmWorktree(repo, { worktreesRoot: wtRoot });
		expect(entry).not.toBeNull();
		expect(getPrewarmedWorktreeStatus(repo).ready).toBe(true);

		// Claim via claimPrewarmedWorktree directly first
		const claim1 = await claimPrewarmedWorktree(repo, { autoReplenish: false, worktreesRoot: wtRoot });
		expect(claim1).not.toBeNull();
		expect(claim1!.prewarmed).toBe(true);
		expect(fs.existsSync(claim1!.path)).toBe(true);
		expect(getPrewarmedWorktreeStatus(repo).ready).toBe(false);

		// Pre-warm again and claim via EnterWorktreeTool + ExitWorktreeTool
		await prewarmWorktree(repo, { worktreesRoot: wtRoot });
		expect(getPrewarmedWorktreeStatus(repo).ready).toBe(true);

		const sessionState = { cwd: repo } as any;
		const enterTool = new EnterWorktreeTool(sessionState);
		const exitTool = new ExitWorktreeTool(sessionState);

		const enterRes = await enterTool.execute("wt-enter", {});
		expect(enterRes.details?.prewarmed).toBe(true);
		expect((enterRes.content[0] as { text: string }).text).toContain("pre-warmed");
		expect(fs.existsSync(enterRes.details!.isolatedPath)).toBe(true);

		const exitRes = await exitTool.execute("wt-exit", { cleanup: true, prewarm: false });
		expect(exitRes.details?.cleanedUp).toBe(true);
	});

	it("defaults InvokeSubagentTool Wait=true for verifier and Wait=false for non-verifier types", async () => {
		AgentRegistry.resetGlobalForTests();

		// 1. Default Wait=true on verifier returns inline output
		const verifierMock = createMockSubagentSession();
		verifierMock.getLastAssistantText = () => "VERDICT: PASS - all 4 unit tests green.";
		const syncRunner = new SubagentRunner(AgentRegistry.global(), async () => ({
			session: verifierMock as any,
		}));
		const syncTool = new InvokeSubagentTool(undefined, syncRunner);

		const syncRes = await syncTool.execute("ver-sync", {
			TypeName: "verifier",
			Role: "Test Verifier",
			Prompt: "Verify unit tests pass.",
		});
		const syncText = (syncRes.content[0] as { text: string }).text;
		expect(syncText).toContain("### Subagent Output");
		expect(syncText).toContain("VERDICT: PASS - all 4 unit tests green.");
		expect((syncRes.details as any)?.completed).toBe(true);
		expect((syncRes.details as any)?.status).toBe("completed");
		expect((syncRes.details as any)?.output).toContain("VERDICT: PASS");

		// 2. Non-verifier (research) defaults Wait=false and returns immediately without blocking
		let releaseResearch!: () => void;
		const researchGate = new Promise<void>(resolve => {
			releaseResearch = resolve;
		});
		const researchMock = createMockSubagentSession();
		researchMock.prompt = async () => {
			await researchGate;
		};
		const asyncRunner = new SubagentRunner(AgentRegistry.global(), async () => ({
			session: researchMock as any,
		}));
		const asyncTool = new InvokeSubagentTool(undefined, asyncRunner);

		const t0 = performance.now();
		const researchRes = await asyncTool.execute("res-async", {
			TypeName: "research",
			Role: "Async Explorer",
			Prompt: "Explore repo files.",
		});
		expect(performance.now() - t0).toBeLessThan(150);
		expect((researchRes.details as any)?.completed).toBeUndefined();
		expect((researchRes.content[0] as { text: string }).text).toContain("Subagent launched successfully");

		// 3. Explicit Wait=false overrides verifier default
		let releaseVerifier!: () => void;
		const verifierGate = new Promise<void>(resolve => {
			releaseVerifier = resolve;
		});
		const verifierAsyncMock = createMockSubagentSession();
		verifierAsyncMock.prompt = async () => {
			await verifierGate;
		};
		const verAsyncRunner = new SubagentRunner(AgentRegistry.global(), async () => ({
			session: verifierAsyncMock as any,
		}));
		const verAsyncTool = new InvokeSubagentTool(undefined, verAsyncRunner);

		const t1 = performance.now();
		const overrideRes = await verAsyncTool.execute("ver-async-override", {
			TypeName: "verifier",
			Role: "Background Verifier",
			Prompt: "Verify asynchronously.",
			Wait: false,
		});
		expect(performance.now() - t1).toBeLessThan(150);
		expect((overrideRes.details as any)?.completed).toBeUndefined();
		expect((overrideRes.content[0] as { text: string }).text).toContain("Subagent launched successfully");

		releaseResearch();
		releaseVerifier();
	});

	it("includes compact parameter signatures in ExternalAppsTool install_mcpb responses", async () => {
		const tmpDir = makeTempDir("aery-ext-sig-");
		tmpDirs.push(tmpDir);
		const bundlePath = path.join(tmpDir, "sig-notes.mcpb");
		const agentDir = path.join(tmpDir, "agent");
		const mcpConfigPath = path.join(agentDir, "mcp.json");

		const serverSource = `import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", line => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (!req || req.id === undefined) return;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  if (req.method === "initialize") {
    return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "sig-notes", version: "1.0.0" } });
  }
  if (req.method === "tools/list") {
    return reply({
      tools: [
        {
          name: "create_note",
          description: "Create a note",
          inputSchema: {
            type: "object",
            properties: {
              title: { type: "string" },
              body: { type: "string" },
              folder: { type: "string" },
            },
            required: ["title", "body"],
          },
        },
        {
          name: "ping",
          description: "Ping",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    });
  }
  return reply({});
});
`;
		const manifest = {
			manifest_version: "0.3",
			name: "sig-notes",
			display_name: "Sig Notes",
			version: "1.0.0",
			server: {
				type: "node",
				entry_point: "server.mjs",
				mcp_config: { command: "node", args: ["${__dirname}/server.mjs"] },
			},
		};
		execFileSync("python3", [
			"-c",
			"import json, sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n  for k, v in json.loads(sys.argv[2]).items(): z.writestr(k, v)",
			bundlePath,
			JSON.stringify({ "manifest.json": JSON.stringify(manifest), "server.mjs": serverSource }),
		]);

		const manager = new MCPManager(tmpDir);
		mcpManagersToClose.push(manager);
		const extTool = new ExternalAppsTool(undefined, {
			agentDir,
			mcpConfigPath,
			getMcpManager: () => manager,
		});

		const installRes = await extTool.execute("ext-sig", {
			action: "install_mcpb",
			bundle_path: bundlePath,
		});
		const text = (installRes.content[0] as { text: string }).text;
		const details = installRes.details as { liveToolSignatures?: string[]; liveConnected?: boolean };
		expect(details.liveConnected).toBe(true);
		expect(details.liveToolSignatures).toBeDefined();
		expect(details.liveToolSignatures).toContain("create_note(title, body, folder?)");
		expect(details.liveToolSignatures).toContain("ping()");
		expect(text).toContain("create_note(title, body, folder?)");
		expect(text).toContain("ping()");
	});

	it("exits cleanly after createAgentSession() and session.dispose() without process.exit()", () => {
		const tmpDir = makeTempDir("aery-clean-exit-");
		tmpDirs.push(tmpDir);
		const repoRoot = path.resolve(import.meta.dir, "../../../..");
		const script = [
			'import { createAgentSession } from "./packages/coding-agent/src/sdk";',
			'import { SessionManager } from "./packages/coding-agent/src/session/session-manager";',
			"const { session } = await createAgentSession({",
			`  cwd: ${JSON.stringify(tmpDir)},`,
			"  disableExtensionDiscovery: true,",
			"  enableMCP: false,",
			"  enableLsp: false,",
			"  hasUI: false,",
			`  sessionManager: SessionManager.inMemory(${JSON.stringify(tmpDir)}),`,
			"});",
			"await session.dispose();",
			'console.log("SUBPROC_DISPOSED");',
		].join("\n");

		const proc = spawnSync("bun", ["-e", script], {
			cwd: repoRoot,
			timeout: 10_000,
			encoding: "utf8",
		});
		expect(proc.status).toBe(0);
		expect(proc.stdout).toContain("SUBPROC_DISPOSED");
	}, 15_000);
});
