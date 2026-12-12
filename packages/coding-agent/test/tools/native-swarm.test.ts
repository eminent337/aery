import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { WebHubServer } from "../../src/hub/web-hub-server";
import { AgentRegistry } from "../../src/registry/agent-registry";
import {
	NativeSwarmRuntime,
	validateWorkerName,
	type SwarmWorkerSessionCreateInput,
	type SwarmWorkerSessionLike,
} from "../../src/swarm/native-swarm-runtime";
import { BUILTIN_TOOLS } from "../../src/tools/index";
import {
	PostMessageTool,
	ReadBoardTool,
	SwarmTool,
	SwarmWaitTool,
} from "../../src/tools/swarm-tools";

function initTempGitRepo(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-native-swarm-repo-"));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@aery.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Aery Test"], { cwd: dir, stdio: "ignore" });
	fs.writeFileSync(path.join(dir, "app.ts"), "export const version = 1;\n", "utf8");
	execFileSync("git", ["add", "app.ts"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

describe("Native Swarm multi-provider runtime and tools", () => {
	const tmpDirs: string[] = [];
	const servers: WebHubServer[] = [];

	afterEach(async () => {
		await NativeSwarmRuntime.resetForTest();
		for (const hub of servers.splice(0)) {
			await hub.stop().catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("validates worker roster names matching AGY rules and exposes tools in BUILTIN_TOOLS", () => {
		expect(validateWorkerName("parser").ok).toBe(true);
		expect(validateWorkerName("worker-1").ok).toBe(true);
		expect(validateWorkerName("coordinator").ok).toBe(false);
		expect(validateWorkerName("coordinator-1").ok).toBe(false);
		expect(validateWorkerName("all").ok).toBe(false);
		expect(validateWorkerName("BadCaps").ok).toBe(false);
		expect(validateWorkerName("a".repeat(25)).ok).toBe(false);

		expect(typeof BUILTIN_TOOLS.swarm).toBe("function");
		expect(typeof BUILTIN_TOOLS.post_message).toBe("function");
		expect(typeof BUILTIN_TOOLS.read_board).toBe("function");
		expect(typeof BUILTIN_TOOLS.swarm_wait).toBe("function");
	});

	test("runs peer-to-peer board workflow with real git worktree isolation, sharding, channels, and fork", async () => {
		const repoDir = initTempGitRepo();
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-swarm-store-"));
		tmpDirs.push(repoDir, storageDir);

		const forkedPrompts = new Map<string, string[]>();
		let runtime!: NativeSwarmRuntime;

		const sessionCreator = async (input: SwarmWorkerSessionCreateInput): Promise<SwarmWorkerSessionLike> => {
			const prompts: string[] = [];
			forkedPrompts.set(input.workerName, prompts);
			return {
				model: input.model,
				async prompt(text: string) {
					prompts.push(text);
					if (input.workerName === "coder" && prompts.length === 1) {
						// Coder edits file in its isolated git worktree (`workspace: "share"`)
						fs.writeFileSync(path.join(input.cwd, "app.ts"), "export const version = 2;\n", "utf8");
						runtime.postMessage("coder", "@verifier #1 edited app.ts in worktree; ready for review");
					} else if (input.workerName === "verifier" && text.includes("edited app.ts")) {
						const board = runtime.readBoard("verifier");
						const latest = board.messages[board.messages.length - 1];
						runtime.postMessage("verifier", `@coordinator Verified #${latest.seq}: app.ts updated cleanly.`);
					}
				},
				getLastAssistantText: () => `Turn ${prompts.length} ok`,
			};
		};

		const coordinatorSession: any = {
			cwd: repoDir,
			getSessionId: () => "sess-e2e-1",
			getAgentId: () => "Main",
			getActiveModelString: () => "google/gemini-2.5-pro",
			getCompactContext: () => "Decision: bump app.ts version from 1 to 2.",
		};

		runtime = new NativeSwarmRuntime({
			swarmId: "live-test",
			storageDir,
			rootRepoDir: repoDir,
			session: coordinatorSession,
			sessionCreator,
			disableAutoWatchdog: true,
		});

		const swarmTool = new SwarmTool(coordinatorSession, runtime);
		const waitTool = new SwarmWaitTool(coordinatorSession, runtime);
		const readTool = new ReadBoardTool(coordinatorSession, runtime);

		await swarmTool.execute("s1", { action: "title", title: "Release Bump Swarm" });

		// Add verifier first (parks cleanly after initial turn), then coder (`workspace: "share"`, `fork: "coordinator"`)
		await swarmTool.execute("s2", {
			action: "add",
			name: "verifier",
			brief: "Wait for coder review pings and verify diffs.",
			workspace: "inherit",
		});
		await swarmTool.execute("s3", {
			action: "add",
			name: "coder",
			brief: "Update app.ts version to 2 and notify @verifier.",
			workspace: "share",
			fork: "coordinator",
		});

		const waitRes = await waitTool.execute("s4", { timeout_ms: 5000 });
		const waitText = (waitRes.content[0] as { text: string }).text;
		expect(waitText).toContain('"woken": true');
		expect(waitText).toContain("Verified #");

		// Verify real git worktree created for coder and sees app.ts diff while root repo stays clean
		const coderMember = runtime.supervisor.registry.getMember("coder")!;
		expect(coderMember.workspace).toBe("share");
		expect(coderMember.branchName).toBe("swarm/live-test/coder");
		expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toContain("version = 1");
		const diff = runtime.supervisor.worktreeManager.getWorktreeDiff("coder");
		expect(diff?.diff).toContain("+export const version = 2;");

		// Fork context reached coder
		expect(forkedPrompts.get("coder")?.[0]).toContain("Decision: bump app.ts version from 1 to 2.");

		// Test sharded `tasks` fan-out + `#backend` channel routing
		await swarmTool.execute("s5", {
			action: "add",
			name: "slice",
			brief: "Audit module",
			tasks: ["auth.ts", "billing.ts"],
		});
		expect(runtime.supervisor.registry.getMember("slice-1")?.brief).toContain("auth.ts");
		expect(runtime.supervisor.registry.getMember("slice-2")?.brief).toContain("billing.ts");

		await swarmTool.execute("s6", {
			action: "channel",
			op: "subscribe",
			channel: "backend",
			name: "slice-1",
		});
		const postTool = new PostMessageTool(coordinatorSession, runtime);
		await postTool.execute("s7", { text: "@#backend Check DB schema #5", channel: "backend" });
		await new Promise(r => setTimeout(r, 40));
		expect(forkedPrompts.get("slice-1")?.some(p => p.includes("@#backend Check DB schema"))).toBe(true);
		expect(forkedPrompts.get("slice-2")?.some(p => p.includes("@#backend Check DB schema"))).toBe(false);

		const readRes = await readTool.execute("s8", { status: true, limit: 10 });
		const readText = (readRes.content[0] as { text: string }).text;
		expect(readText).toContain("members");
		expect(readText).toContain("coder");
	});

	test("auto-pauses worker on 429 quota error, lists multi-provider models, hot-swaps preserving session, and serves WebHub /api/swarm", async () => {
		const repoDir = initTempGitRepo();
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-swarm-quota-"));
		tmpDirs.push(repoDir, storageDir);

		const createdSessions = new Map<string, { session: SwarmWorkerSessionLike; history: string[]; setModelCalls: unknown[] }>();
		let quotaResolved = false;

		const coordinatorSession: any = {
			cwd: repoDir,
			getSessionId: () => "sess-quota-1",
			getAgentId: () => "Main",
			modelRegistry: {
				getAvailable: () => [
					{ id: "gemini-2.5-pro", provider: "google", name: "Gemini 2.5 Pro" },
					{ id: "claude-3-7-sonnet", provider: "anthropic", name: "Claude 3.7 Sonnet" },
				],
				getAll: () => [
					{ id: "gemini-2.5-pro", provider: "google", name: "Gemini 2.5 Pro" },
					{ id: "claude-3-7-sonnet", provider: "anthropic", name: "Claude 3.7 Sonnet" },
					{ id: "gpt-4o", provider: "openai", name: "GPT-4o" },
				],
			},
		};

		const runtime = NativeSwarmRuntime.getOrCreateForSession(coordinatorSession, {
			swarmId: "quota-test",
			storageDir,
			rootRepoDir: repoDir,
			disableAutoWatchdog: true,
			sessionCreator: async input => {
				const history: string[] = [];
				const setModelCalls: unknown[] = [];
				let attempts = 0;
				const sess: SwarmWorkerSessionLike = {
					model: input.model,
					async prompt(text: string) {
						attempts += 1;
						history.push(text);
						if (!quotaResolved && attempts === 1) {
							throw new Error("429 Too Many Requests: Quota exceeded on google/gemini-2.5-pro");
						}
						runtime.postMessage(input.workerName, "@coordinator Resumed cleanly with preserved history!");
					},
					async setModel(modelObj: unknown) {
						setModelCalls.push(modelObj);
						sess.model = modelObj;
					},
				};
				createdSessions.set(input.workerName, { session: sess, history, setModelCalls });
				return sess;
			},
		});

		const swarmTool = new SwarmTool(coordinatorSession, runtime);
		const modelsRes = await swarmTool.execute("m1", { action: "models", all: true });
		const modelsText = (modelsRes.content[0] as { text: string }).text;
		expect(modelsText).toContain("anthropic/claude-3-7-sonnet");
		expect(modelsText).toContain("openai/gpt-4o");

		await swarmTool.execute("m2", {
			action: "add",
			name: "builder",
			brief: "Build module",
			model: "google/gemini-2.5-pro",
			workspace: "share",
		});

		// Wait briefly for first turn to hit 429 and park in `paused`
		await new Promise(r => setTimeout(r, 40));
		const pausedMember = runtime.supervisor.registry.getMember("builder")!;
		expect(pausedMember.state).toBe("paused");
		expect(pausedMember.lastError).toContain("429");

		// Stall monitor observes baseline seq on tick 1, then flags quota-paused worker on tick 2 with no new activity
		runtime.supervisor.runStallCheck();
		const stallAlert = runtime.supervisor.runStallCheck();
		expect(stallAlert?.content).toContain("Quota-paused");

		// Hot-swap builder to anthropic/claude-3-7-sonnet (non-destructive on same session!)
		quotaResolved = true;
		const swapRes = await swarmTool.execute("m3", {
			action: "model",
			name: "builder",
			model: "anthropic/claude-3-7-sonnet",
			reason: "google 429",
		});
		expect((swapRes.content[0] as { text: string }).text).toContain("anthropic/claude-3-7-sonnet");

		await new Promise(r => setTimeout(r, 50));
		const builderInfo = createdSessions.get("builder")!;
		expect(builderInfo.setModelCalls).toHaveLength(1);
		// Original prompt + retry both stayed in the SAME session history
		expect(builderInfo.history.length).toBeGreaterThanOrEqual(2);
		const boardMsgs = runtime.readBoard("coordinator").messages;
		expect(boardMsgs.some(m => m.content.includes("Resumed cleanly with preserved history"))).toBe(true);

		// Kill worker removes git worktree
		const wtPath = runtime.supervisor.registry.getMember("builder")!.workspacePath!;
		expect(fs.existsSync(wtPath)).toBe(true);
		await swarmTool.execute("m4", { action: "kill", name: "builder" });
		expect(fs.existsSync(wtPath)).toBe(false);
		expect(runtime.supervisor.registry.getMember("builder")?.state).toBe("killed");

		// Verify live WebHub /api/swarm and /api/swarm/board endpoints reflect this active swarm
		const hub = new WebHubServer({ port: 0, host: "127.0.0.1", cwd: repoDir, agentDir: storageDir });
		servers.push(hub);
		const started = await hub.start();
		const apiSwarm = await (await fetch(`${started.url}/api/swarm`)).json() as {
			version: number;
			nativeSwarm: { swarmId: string; members: Array<{ name: string }> } | null;
		};
		expect(apiSwarm.version).toBe(1);
		expect(apiSwarm.nativeSwarm?.swarmId).toBe("quota-test");
		const apiBoard = await (await fetch(`${started.url}/api/swarm/board`)).json() as {
			active: boolean;
			messages: unknown[];
		};
		expect(apiBoard.active).toBe(true);
		expect(apiBoard.messages.length).toBeGreaterThan(0);
	});

	test("routes spawned worker sessions with distinct getSessionId() to active runtime and auto-reports silent turns", async () => {
		const repoDir = initTempGitRepo();
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-swarm-route-"));
		tmpDirs.push(repoDir, storageDir);

		const coordinatorSession: any = {
			cwd: repoDir,
			getSessionId: () => "coord-sess-123",
			getAgentId: () => "Main",
		};

		let capturedConvId = "";
		const runtime = NativeSwarmRuntime.getOrCreateForSession(coordinatorSession, {
			swarmId: "route-test",
			storageDir,
			rootRepoDir: repoDir,
			disableAutoWatchdog: true,
			sessionCreator: async input => {
				capturedConvId = input.conversationId;
				return {
					model: input.model,
					async prompt() {
						if (input.workerName === "coder") {
							// Simulate real child session having its own distinct sessionId & agentId without runtimeOverride
							const workerToolSession: any = {
								cwd: input.cwd,
								getSessionId: () => "worker-own-session-id-999",
								getAgentId: () => capturedConvId,
							};
							await new PostMessageTool(workerToolSession).execute("pm1", {
								text: "@coordinator Direct message from worker session!",
							});
						}
					},
					getLastAssistantText: () =>
						input.workerName === "silent-worker" ? "Finished audit with zero post_message call." : "",
				};
			},
		});

		const swarmTool = new SwarmTool(coordinatorSession);
		const waitTool = new SwarmWaitTool(coordinatorSession);

		await swarmTool.execute("a1", { action: "add", name: "coder", brief: "Send direct ping" });
		const woken1 = await waitTool.execute("w1", { timeout_ms: 4000 });
		const woken1Json = JSON.parse((woken1.content[0] as { text: string }).text);
		expect(woken1Json.woken).toBe(true);
		expect(woken1Json.messages[0].from).toBe("coder");
		expect(woken1Json.messages[0].content).toContain("Direct message from worker session!");

		await swarmTool.execute("a2", { action: "add", name: "silent-worker", brief: "Do silent work" });
		const woken2 = await waitTool.execute("w2", { timeout_ms: 4000 });
		const woken2Json = JSON.parse((woken2.content[0] as { text: string }).text);
		expect(woken2Json.woken).toBe(true);
		expect(woken2Json.messages.some((m: { from: string; content: string }) =>
			m.from === "silent-worker" && m.content.includes("[report] Finished audit with zero post_message call."),
		)).toBe(true);
		expect(runtime.getSnapshot().latestSeq).toBeGreaterThanOrEqual(4);
	});

	test("detects swallowed AgentSession stopReason=error 429 and pauses worker cleanly", async () => {
		const repoDir = initTempGitRepo();
		const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-swarm-stoperr-"));
		tmpDirs.push(repoDir, storageDir);

		const coordinatorSession: any = {
			cwd: repoDir,
			getSessionId: () => "coord-stoperr",
			getAgentId: () => "Main",
		};

		const runtime = NativeSwarmRuntime.getOrCreateForSession(coordinatorSession, {
			swarmId: "stoperr-test",
			storageDir,
			rootRepoDir: repoDir,
			disableAutoWatchdog: true,
			sessionCreator: async input => {
				const messages: Array<{ role?: string; stopReason?: string; errorMessage?: string }> = [];
				return {
					model: input.model,
					messages,
					async prompt() {
						// AgentSession resolves without throwing while recording stopReason="error"
						messages.push({
							role: "assistant",
							stopReason: "error",
							errorMessage: "429 quota exceeded on provider",
						});
					},
				};
			},
		});

		const swarmTool = new SwarmTool(coordinatorSession, runtime);
		const waitTool = new SwarmWaitTool(coordinatorSession, runtime);

		await swarmTool.execute("e1", { action: "add", name: "errworker", brief: "Run task" });
		const alertWait = await waitTool.execute("e2", { timeout_ms: 4000 });
		const alertJson = JSON.parse((alertWait.content[0] as { text: string }).text);
		expect(alertJson.woken).toBe(true);
		expect(alertJson.messages.some((m: { content: string }) => m.content.includes("[QUOTA_PAUSED]"))).toBe(true);
		expect(runtime.supervisor.registry.getMember("errworker")?.state).toBe("paused");
	});
});
