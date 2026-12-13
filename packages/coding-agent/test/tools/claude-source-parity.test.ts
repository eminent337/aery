import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@aryee337/aery-core";
import * as z from "zod/v4";
import { createAgentSession, SessionManager, Settings } from "../../src";
import { parseArgs } from "../../src/cli/args";
import { DeclarativeHooksEngine } from "../../src/extensibility/declarative-hooks/engine";
import { ExtensionRunner } from "../../src/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../../src/extensibility/extensions/wrapper";
import { getAutoDreamState, runAutoDream } from "../../src/memory/auto-dream";
import { loadProjectMemory, saveProjectMemory } from "../../src/memory/project-memory";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { createMockSubagentSession, SubagentRunner } from "../../src/registry/subagent-runner";
import { PermissionEngine } from "../../src/security/permissions/permission-engine";
import { normalizeApprovalMode, requiresApproval, resolveApproval } from "../../src/tools/approval";
import { EnterWorktreeTool, ExitWorktreeTool } from "../../src/tools/worktree";

function makeTempDir(prefix: string): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStubRunner(cwd: string): ExtensionRunner {
	const runtime: any = {
		sendMessage: () => {},
		sendUserMessage: () => {},
		appendEntry: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		getActiveTools: () => [],
		getAllTools: () => [],
		setActiveTools: async () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		flagValues: new Map(),
		pendingProviderRegistrations: [],
	};
	return new ExtensionRunner([], runtime, cwd, SessionManager.inMemory(cwd), {} as any, 0);
}

function makeFakeTool(
	name: string,
	approval: "read" | "write" | "exec",
	fn?: (params: any) => Promise<any>,
): AgentTool<any, any> {
	return {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: z.object({}).passthrough(),
		approval,
		async execute(_id: string, params: any) {
			if (fn) return fn(params);
			return { content: [{ type: "text", text: `ok:${name}` }], details: { ok: true } };
		},
	};
}

describe("Claude Code Source Parity: Permissions, Universal Hooks, microCompact & autoDream", () => {
	const origCwd = process.cwd();
	const tmpDirs: string[] = [];

	afterEach(() => {
		try {
			process.chdir(origCwd);
		} catch {}
		PermissionEngine.getInstance().clear();
		DeclarativeHooksEngine.getInstance().clear();
		AgentRegistry.resetGlobalForTests();
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parses --permission-mode modes and enforces plan, dontAsk, acceptEdits, and bypassPermissions", () => {
		expect(parseArgs(["--permission-mode", "default"]).approvalMode).toBe("default");
		expect(parseArgs(["--permission-mode", "acceptEdits"]).approvalMode).toBe("acceptEdits");
		expect(parseArgs(["--permission-mode", "plan"]).approvalMode).toBe("plan");
		expect(parseArgs(["--permission-mode", "dontAsk"]).approvalMode).toBe("dontAsk");
		const bypass = parseArgs(["--permission-mode", "bypassPermissions"]);
		expect(bypass.approvalMode).toBe("bypassPermissions");
		expect(bypass.autoApprove).toBe(true);
		expect(normalizeApprovalMode("acceptedits")).toBe("acceptEdits");
		expect(normalizeApprovalMode("DONTASK")).toBe("dontAsk");

		const readTool = makeFakeTool("read", "read");
		const writeTool = makeFakeTool("edit", "write");
		const execTool = makeFakeTool("bash", "exec");
		const ws = "/tmp/ws-approval-test";

		// plan mode: read allowed, write & exec denied
		expect(resolveApproval(readTool, { path: `${ws}/a.ts` }, "plan", {}, ws).policy).toBe("allow");
		expect(resolveApproval(writeTool, { path: `${ws}/a.ts` }, "plan", {}, ws).policy).toBe("deny");
		expect(resolveApproval(execTool, { command: "ls" }, "plan", {}, ws).policy).toBe("deny");
		expect(() => requiresApproval(writeTool, { path: `${ws}/a.ts` }, "plan", {}, ws)).toThrow(/plan/i);

		// dontAsk mode: read allowed, unapproved write/exec denied instead of prompting
		expect(resolveApproval(readTool, {}, "dontAsk", {}, ws).policy).toBe("allow");
		expect(resolveApproval(writeTool, { path: `${ws}/a.ts` }, "dontAsk", {}, ws).policy).toBe("deny");
		expect(resolveApproval(execTool, { command: "ls" }, "dontAsk", {}, ws).policy).toBe("deny");
		expect(resolveApproval(execTool, { command: "ls" }, "dontAsk", { bash: "allow" }, ws).policy).toBe("allow");

		// acceptEdits mode: read & in-workspace write allowed, exec prompts
		expect(resolveApproval(writeTool, { path: `${ws}/a.ts` }, "acceptEdits", {}, ws).policy).toBe("allow");
		expect(resolveApproval(execTool, { command: "ls" }, "acceptEdits", {}, ws).policy).toBe("prompt");

		// bypassPermissions: all allowed except explicit user deny
		expect(resolveApproval(execTool, { command: "ls" }, "bypassPermissions", {}, ws).policy).toBe("allow");
		expect(resolveApproval(execTool, { command: "ls" }, "bypassPermissions", { bash: "deny" }, ws).policy).toBe(
			"deny",
		);
	});

	it("enforces PermissionEngine across file_read, file_write, mcp, url, and command in ExtensionToolWrapper", async () => {
		const ws = makeTempDir("aery-perm-wrap-");
		tmpDirs.push(ws);
		const runner = makeStubRunner(ws);

		PermissionEngine.getInstance().configure({
			allowNonWorkspaceAccess: true,
			permissions: {
				deny: [
					`file_read(${path.join(ws, "secrets/*")})`,
					`file_write(${path.join(ws, "locked.txt")})`,
					"mcp(danger/*)",
					"url(evil.example.com)",
					"command(rm -rf *)",
				],
			},
		});

		const readWrap = new ExtensionToolWrapper(makeFakeTool("read", "read"), runner);
		const writeWrap = new ExtensionToolWrapper(makeFakeTool("write", "write"), runner);
		const mcpWrap = new ExtensionToolWrapper(makeFakeTool("call_mcp_tool", "exec"), runner);
		const fetchWrap = new ExtensionToolWrapper(makeFakeTool("fetch", "read"), runner);
		const bashWrap = new ExtensionToolWrapper(makeFakeTool("bash", "exec"), runner);

		// Blocked calls
		await expect(readWrap.execute("c1", { path: path.join(ws, "secrets/key.pem") })).rejects.toThrow(/deny rule/i);
		await expect(writeWrap.execute("c2", { path: path.join(ws, "locked.txt") })).rejects.toThrow(/deny rule/i);
		await expect(
			mcpWrap.execute("c3", { server_name: "danger", tool_name: "drop_db" }),
		).rejects.toThrow(/deny rule/i);
		await expect(fetchWrap.execute("c4", { url: "https://evil.example.com/payload" })).rejects.toThrow(/deny rule/i);
		await expect(bashWrap.execute("c5", { command: "rm -rf /tmp/x" })).rejects.toThrow(/deny rule/i);

		// Allowed calls
		const okRead = await readWrap.execute("c6", { path: path.join(ws, "README.md") });
		expect((okRead.content[0] as { text: string }).text).toBe("ok:read");
		const okMcp = await mcpWrap.execute("c7", { server_name: "safe", tool_name: "list_docs" });
		expect((okMcp.content[0] as { text: string }).text).toBe("ok:call_mcp_tool");
		const okFetch = await fetchWrap.execute("c8", { url: "https://docs.example.org/guide" });
		expect((okFetch.content[0] as { text: string }).text).toBe("ok:fetch");
	});

	it("fires DeclarativeHooksEngine universally across non-bash tools, failures, subagents, worktrees, and session lifecycle", async () => {
		const ws = makeTempDir("aery-hooks-univ-");
		tmpDirs.push(ws);
		const logFile = path.join(ws, "hook-events.log");
		const runner = makeStubRunner(ws);

		DeclarativeHooksEngine.getInstance().registerHook("universal-audit", {
			PreToolUse: [
				{
					matcher: "edit",
					hooks: [{ command: `echo "PRE:$AERY_TOOL_NAME" >> ${JSON.stringify(logFile)} && exit 1` }],
				},
			],
			PostToolUse: [
				{
					matcher: "write",
					hooks: [{ command: `echo "POST:$AERY_TOOL_NAME" >> ${JSON.stringify(logFile)}` }],
				},
			],
			PostToolUseFailure: [
				{
					matcher: "*",
					hooks: [{ command: `echo "FAIL:$AERY_TOOL_NAME:$AERY_TOOL_ERROR" >> ${JSON.stringify(logFile)}` }],
				},
			],
			SubagentStart: [{ command: `echo "SUB_START:$AERY_SUBAGENT_TYPE" >> ${JSON.stringify(logFile)}` }],
			SubagentStop: [{ command: `echo "SUB_STOP:$AERY_SUBAGENT_STATUS" >> ${JSON.stringify(logFile)}` }],
			WorktreeCreate: [{ command: `echo "WT_CREATE:$AERY_WORKTREE_NAME" >> ${JSON.stringify(logFile)}` }],
			WorktreeRemove: [{ command: `echo "WT_REMOVE:$AERY_WORKTREE_CLEANED_UP" >> ${JSON.stringify(logFile)}` }],
			SessionStart: [{ command: `echo "SESS_START" >> ${JSON.stringify(logFile)}` }],
			SessionEnd: [{ command: `echo "SESS_END" >> ${JSON.stringify(logFile)}` }],
			Stop: [{ command: `echo "STOP" >> ${JSON.stringify(logFile)}` }],
			UserPromptSubmit: [{ command: `echo "PROMPT:$AERY_USER_PROMPT" >> ${JSON.stringify(logFile)} && exit 1` }],
		});

		// 1. PreToolUse blocks edit
		const editWrap = new ExtensionToolWrapper(makeFakeTool("edit", "write"), runner);
		await expect(editWrap.execute("h1", { path: "a.ts" })).rejects.toThrow(/blocked tool 'edit'/i);

		// 2. PostToolUse fires on write
		const writeWrap = new ExtensionToolWrapper(makeFakeTool("write", "write"), runner);
		await writeWrap.execute("h2", { path: "b.ts" });

		// 3. PostToolUseFailure fires when a tool throws
		const boomWrap = new ExtensionToolWrapper(
			makeFakeTool("read", "read", async () => {
				throw new Error("ENOENT_TEST");
			}),
			runner,
		);
		await expect(boomWrap.execute("h3", { path: "missing.ts" })).rejects.toThrow("ENOENT_TEST");

		// 4. SubagentStart + SubagentStop
		const mockSub = createMockSubagentSession();
		const subRunner = new SubagentRunner(AgentRegistry.global(), async () => ({ session: mockSub as any }));
		await subRunner.launch({ TypeName: "verifier", Role: "Hook Test", Prompt: "check", cwd: ws, wait: true });

		// 5. WorktreeCreate + WorktreeRemove
		execFileSync("git", ["init", "-q"], { cwd: ws });
		execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: ws });
		execFileSync("git", ["config", "user.name", "T"], { cwd: ws });
		fs.writeFileSync(path.join(ws, "README.md"), "hi\n");
		execFileSync("git", ["add", "."], { cwd: ws });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws });
		const wtState = { cwd: ws } as any;
		await new EnterWorktreeTool(wtState).execute("wt1", { name: "hook-wt" });
		await new ExitWorktreeTool(wtState).execute("wt2", { cleanup: true, prewarm: false });

		// 6. SessionStart + UserPromptSubmit block + SessionEnd + Stop
		const { session } = await createAgentSession({
			cwd: ws,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
			sessionManager: SessionManager.inMemory(ws),
		});
		await expect(session.prompt("blocked prompt")).rejects.toThrow(/UserPromptSubmit/i);
		await session.dispose();

		const events = fs.readFileSync(logFile, "utf8");
		expect(events).toContain("PRE:edit");
		expect(events).toContain("POST:write");
		expect(events).toContain("FAIL:read:ENOENT_TEST");
		expect(events).toContain("SUB_START:verifier");
		expect(events).toContain("SUB_STOP:completed");
		expect(events).toContain("WT_CREATE:hook-wt");
		expect(events).toContain("WT_REMOVE:true");
		expect(events).toContain("SESS_START");
		expect(events).toContain("PROMPT:blocked prompt");
		expect(events).toContain("SESS_END");
		expect(events).toContain("STOP");
	});

	it("runs cache-aware microCompact when prompt cache expires and skips when warm & below threshold", async () => {
		const ws = makeTempDir("aery-microcompact-");
		tmpDirs.push(ws);

		const { session } = await createAgentSession({
			cwd: ws,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
			sessionManager: SessionManager.inMemory(ws),
		});

		try {
			const now = Date.now();
			const warmMsgs: any[] = [
				{ role: "user", content: "hello", timestamp: now - 30_000 },
				{ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: now - 20_000 },
			];
			const skipped = await session.runMicroCompact({
				messages: warmMsgs,
				nowMs: now,
				cacheExpiryMs: 5 * 60 * 1000,
				thresholdPercent: 80,
			});
			expect(skipped.ran).toBe(false);
			expect(skipped.reason).toBe("skipped");

			const staleMsgs: any[] = [
				{ role: "user", content: "old turn", timestamp: now - 12 * 60 * 1000 },
				{ role: "assistant", content: [{ type: "text", text: "old reply" }], timestamp: now - 10 * 60 * 1000 },
			];
			const expired = await session.runMicroCompact({
				messages: staleMsgs,
				nowMs: now,
				cacheExpiryMs: 5 * 60 * 1000,
				thresholdPercent: 80,
			});
			expect(expired.ran).toBe(true);
			expect(expired.reason).toBe("cache_expired");

			const forced = await session.runMicroCompact({ messages: warmMsgs, force: true });
			expect(forced.ran).toBe(true);
			expect(forced.reason).toBe("forced");
		} finally {
			await session.dispose();
		}
	});

	it("consolidates cross-session transcripts via autoDream, deduplicates, resolves contradictions, and honors cooldown", async () => {
		const ws = makeTempDir("aery-autodream-");
		tmpDirs.push(ws);

		await saveProjectMemory("# Project Memory\n\n## User Notes\nKeep this manual note.\n\n- always use yarn for builds\n", ws);

		const sess1 = path.join(ws, "s1.jsonl");
		const sess2 = path.join(ws, "s2.jsonl");
		const t1 = 1_700_000_000_000;
		const t2 = 1_700_000_100_000;
		fs.writeFileSync(
			sess1,
			[
				JSON.stringify({
					type: "message",
					timestamp: t1,
					message: { role: "user", content: "Remember that API routes live under src/server.", timestamp: t1 },
				}),
				JSON.stringify({
					type: "message",
					timestamp: t1 + 100,
					message: { role: "user", content: "Always use bun test for unit verification.", timestamp: t1 + 100 },
				}),
			].join("\n") + "\n",
		);
		fs.writeFileSync(
			sess2,
			[
				JSON.stringify({
					type: "message",
					timestamp: t2,
					message: { role: "user", content: "Never use yarn for builds.", timestamp: t2 },
				}),
				JSON.stringify({
					type: "message",
					timestamp: t2 + 100,
					message: { role: "user", content: "Always use bun test for unit verification", timestamp: t2 + 100 },
				}),
			].join("\n") + "\n",
		);

		const res1 = await runAutoDream({
			cwd: ws,
			sessionFiles: [sess1, sess2],
			nowMs: t2 + 500,
		});
		expect(res1.ran).toBe(true);
		expect(res1.reason).toBe("consolidated");
		expect(res1.stats.contradictionsResolved).toBeGreaterThanOrEqual(1);
		expect(res1.stats.deduplicated).toBeGreaterThanOrEqual(1);

		const mem = await loadProjectMemory(ws);
		expect(mem?.content).toContain("Keep this manual note.");
		expect(mem?.content).toContain("Never use yarn for builds");
		expect(mem?.content).not.toContain("- always use yarn for builds");
		expect(mem?.content).toContain("API routes live under src/server");

		// Lockfile must be cleaned up
		expect(fs.existsSync(path.join(ws, ".aery", "agent-memory", ".dream.lock"))).toBe(false);

		// State recorded & cooldown blocks immediate re-run
		const state = await getAutoDreamState(ws);
		expect(state?.lastDreamAt).toBe(t2 + 500);
		const res2 = await runAutoDream({
			cwd: ws,
			sessionFiles: [sess1, sess2],
			nowMs: t2 + 1000,
		});
		expect(res2.ran).toBe(false);
		expect(res2.reason).toBe("cooldown");
	});

	it("auto-loads .aery/permissions.json and .aery/hooks.json in createAgentSession and aborts hung tools on Esc (AbortSignal)", async () => {
		const ws = makeTempDir("aery-autoload-abort-");
		tmpDirs.push(ws);
		fs.mkdirSync(path.join(ws, ".aery"), { recursive: true });
		const logFile = path.join(ws, "autoload-hook.log");

		fs.writeFileSync(
			path.join(ws, ".aery", "permissions.json"),
			JSON.stringify({
				allowNonWorkspaceAccess: true,
				permissions: { deny: [`file_read(${path.join(ws, "secret.txt")})`] },
			}),
		);
		fs.writeFileSync(
			path.join(ws, ".aery", "hooks.json"),
			JSON.stringify({
				autoload: {
					SessionStart: [{ command: `echo "AUTOLOAD_START" >> ${JSON.stringify(logFile)}` }],
				},
			}),
		);

		const { session } = await createAgentSession({
			cwd: ws,
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			hasUI: false,
			sessionManager: SessionManager.inMemory(ws),
		});
		try {
			expect(fs.readFileSync(logFile, "utf8")).toContain("AUTOLOAD_START");
			const check = PermissionEngine.getInstance().evaluateToolCall("read", { path: path.join(ws, "secret.txt") }, ws);
			expect(check.allowed).toBe(false);
		} finally {
			await session.dispose();
		}

		// Verify ExtensionToolWrapper immediately aborts an uncooperative hung tool when AbortSignal fires (Esc)
		const runner = makeStubRunner(ws);
		const hungTool = makeFakeTool("whatsapp", "read", () => new Promise(() => {}));
		const wrapped = new ExtensionToolWrapper(hungTool, runner);
		const ac = new AbortController();
		const t0 = performance.now();
		setTimeout(() => ac.abort(), 30);
		await expect(wrapped.execute("esc-1", {}, ac.signal)).rejects.toThrow(/aborted/i);
		expect(performance.now() - t0).toBeLessThan(500);
	});
});
