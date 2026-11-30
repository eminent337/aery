import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "../src/cli/args";
import { OrchestratorRouter } from "../src/config/orchestrator-router";
import { formatScrollIndicator, stripRawMarkdownHeadingMarkers } from "../src/modes/utils/scroll-indicator";
import { evaluateOutsideWorkspaceFileAction } from "../src/security/outside-workspace-policy";
import { startConversationsApiServer } from "../src/server/conversations-api";
import {
	formatCompactionThresholdSummary,
	parseAutoCompactOverride,
	shouldCompactWithOverride,
} from "../src/session/compaction-threshold";
import { DeferredModelSwitchQueue, InterruptedTurnStore } from "../src/session/interrupted-turn-store";
import { executePythonWorkflow, RunWorkflowTool } from "../src/tools/run-workflow";
import { resolveApproval } from "../src/tools/approval";
import type { ToolSession } from "../src/sdk";
import { LiveSessionController } from "../src/voice/live-session";
import { VoiceContextCarryoverBuffer } from "../src/voice/voice-context-carryover";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("Antigravity Features #4 to #12 imported into Aery", () => {
	test("#4 OrchestratorRouter supports Planner/Executor models, default high effort, /btw inheritance, and same-model collapse", () => {
		const dir = makeTempDir("aery-orch-");
		const cfgPath = path.join(dir, "orchestrator.json");
		const router = new OrchestratorRouter(cfgPath);

		expect(router.getConfig()).toBeNull();
		router.setConfig({
			plannerModel: "google-antigravity/gemini-4-neon-high",
			executorModel: "google-antigravity/gemini-4-hydrogen-medium",
		});

		expect(router.resolveForRole("planner")).toEqual({
			model: "google-antigravity/gemini-4-neon-high",
			effort: "high",
		});
		expect(router.resolveForRole("executor")).toEqual({
			model: "google-antigravity/gemini-4-hydrogen-medium",
			effort: "high",
		});
		expect(router.resolveForRole("btw")?.model).toBe("google-antigravity/gemini-4-neon-high");
		expect(router.isSingleAgentCollapsed()).toBe(false);

		// Reload from disk and verify same-model collapse
		const reloaded = new OrchestratorRouter(cfgPath);
		expect(reloaded.formatStatusLine()).toContain("gemini-4-neon-high");
		reloaded.setConfig({
			plannerModel: "anthropic/claude-opus-4-8",
			executorModel: "anthropic/claude-opus-4-8",
			plannerEffort: "xhigh",
			executorEffort: "xhigh",
		});
		expect(reloaded.isSingleAgentCollapsed()).toBe(true);
		expect(reloaded.formatStatusLine()).toContain("single");
	});

	test("#5 Auto-compaction threshold parses exact tokens, K/M shorthand, percentages, and clamps to context window", () => {
		expect(parseAutoCompactOverride("700000", 1_000_000)?.thresholdTokens).toBe(700_000);
		expect(parseAutoCompactOverride("800K", 1_000_000)?.thresholdTokens).toBe(800_000);
		expect(parseAutoCompactOverride("0.5M", 1_000_000)?.thresholdTokens).toBe(500_000);
		expect(parseAutoCompactOverride("80%", 200_000)?.thresholdTokens).toBe(160_000);

		const clamped = parseAutoCompactOverride("2M", 1_000_000);
		expect(clamped?.thresholdTokens).toBe(1_000_000);
		expect(clamped?.clampedToWindow).toBe(true);

		expect(shouldCompactWithOverride(165_000, 200_000, "80%", () => false)).toBe(true);
		expect(shouldCompactWithOverride(150_000, 200_000, "80%", () => true)).toBe(false);
		expect(formatCompactionThresholdSummary(200_000, "80%")).toContain("160,000 tokens");
	});

	test("#6 Scroll position indicator and #12 clean Markdown heading renderer", () => {
		expect(formatScrollIndicator(0, 0)).toBeNull();
		expect(formatScrollIndicator(1, 0)).toBe("↓ 1 line");
		expect(formatScrollIndicator(25, 2)).toBe("↓ 25 lines · 2 turns");

		const md = ["# Title", "## Section", "```bash", "# shell comment", "```", "### Sub"].join("\n");
		const clean = stripRawMarkdownHeadingMarkers(md);
		expect(clean).toBe(["Title", "Section", "```bash", "# shell comment", "```", "Sub"].join("\n"));
	});

	test("#7 Dynamic Python Workflows (run_workflow) executes parallel(), pipeline(), phase(), and top-level return", async () => {
		const res = await executePythonWorkflow({
			args: { items: [2, 3, 4] },
			script: `
phase("fan-out")
squared = parallel([lambda x=n: x * x for n in args["items"]])
phase("aggregate")
total = pipeline(squared, lambda xs: sum(xs), lambda s: s + 10)
return {"squared": squared, "total": total}
`,
		});

		expect(res.ok).toBe(true);
		expect(res.phases).toEqual(["fan-out", "aggregate"]);
		expect(res.result).toEqual({ squared: [4, 9, 16], total: 39 });

		const tool = new RunWorkflowTool({ cwd: process.cwd() } as ToolSession);
		const toolRes = await tool.execute("wf-1", {
			description: "Quick Python sum",
			script: "phase('compute')\nreturn 6 * 7",
		});
		const text = toolRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("42");
		expect(text).toContain("compute");
	});

	test("#8 Conversation Management HTTP+JSON API supports full CRUD with bearer auth", async () => {
		const dir = makeTempDir("aery-conv-api-");
		const api = startConversationsApiServer({
			dbPath: path.join(dir, "conversations.db"),
			authToken: "secret-api-token",
		});

		try {
			const unauth = await fetch(`${api.url}/conversations`);
			expect(unauth.status).toBe(401);

			const headers = {
				Authorization: "Bearer secret-api-token",
				"Content-Type": "application/json",
			};

			const createRes = await fetch(`${api.url}/conversations`, {
				method: "POST",
				headers,
				body: JSON.stringify({ title: "Port AGY Features", tags: ["aery", "agy"], groupName: "dev" }),
			});
			expect(createRes.status).toBe(201);
			const created = (await createRes.json()) as { id: string; title: string; pinned: boolean };
			expect(created.title).toBe("Port AGY Features");

			const patchRes = await fetch(`${api.url}/conversations/${created.id}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ pinned: true, starred: true, title: "Port AGY 4-12" }),
			});
			expect(patchRes.status).toBe(200);
			const updated = (await patchRes.json()) as { pinned: boolean; starred: boolean; title: string };
			expect(updated.pinned).toBe(true);
			expect(updated.starred).toBe(true);
			expect(updated.title).toBe("Port AGY 4-12");

			const listRes = await fetch(`${api.url}/conversations?tag=agy&pinned=true`, { headers });
			const listed = (await listRes.json()) as { count: number };
			expect(listed.count).toBe(1);

			const delRes = await fetch(`${api.url}/conversations/${created.id}`, { method: "DELETE", headers });
			expect(delRes.status).toBe(200);
			const afterDel = await fetch(`${api.url}/conversations/${created.id}`, { headers });
			expect(afterDel.status).toBe(404);
		} finally {
			api.stop();
		}
	});

	test("#9 DeferredModelSwitchQueue and InterruptedTurnStore support mid-turn switches and restart auto-resume", () => {
		const queue = new DeferredModelSwitchQueue();
		expect(queue.peek()).toBeNull();
		queue.queue("google-antigravity", "gemini-4-neon-high", "xhigh");
		expect(queue.peek()?.modelId).toBe("gemini-4-neon-high");
		const consumed = queue.consume();
		expect(consumed?.provider).toBe("google-antigravity");
		expect(queue.peek()).toBeNull();

		const dir = makeTempDir("aery-interrupted-");
		const store = new InterruptedTurnStore(path.join(dir, "interrupted-turns.db"));
		try {
			store.markTurnStarted("sess-1", "Finish refactoring", "google-antigravity/gemini-4-neon-high");
			store.markTurnStarted("sess-2", "Run tests");
			store.markTurnCompleted("sess-2");

			const interrupted = store.listInterruptedTurns();
			expect(interrupted).toHaveLength(1);
			expect(interrupted[0].sessionId).toBe("sess-1");
			expect(interrupted[0].promptText).toBe("Finish refactoring");
		} finally {
			store.close();
		}
	});

	test("#10 Smart Auto-Mode Outside-Workspace Policy allows VCS repos and additive edits while protecting sensitive paths", () => {
		const ws = makeTempDir("aery-ws-");
		const otherGitRepo = makeTempDir("aery-other-repo-");
		fs.mkdirSync(path.join(otherGitRepo, ".git"));
		const looseDir = makeTempDir("aery-loose-");

		// Protected paths always ask
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: path.join(ws, ".env"),
				workspaceRoot: ws,
				kind: "read",
			}).decision,
		).toBe("ask");
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: "/etc/hosts",
				workspaceRoot: ws,
				kind: "replace",
			}).decision,
		).toBe("ask");

		// Outside workspace read -> allow
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: path.join(looseDir, "notes.txt"),
				workspaceRoot: ws,
				kind: "read",
			}).decision,
		).toBe("allow");

		// Outside workspace additive create/append -> allow
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: path.join(looseDir, "new-file.txt"),
				workspaceRoot: ws,
				kind: "create",
			}).decision,
		).toBe("allow");

		// Outside workspace replace inside another Git repo -> allow
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: path.join(otherGitRepo, "index.ts"),
				workspaceRoot: ws,
				kind: "replace",
			}).decision,
		).toBe("allow");

		// Outside workspace replace in non-VCS folder -> ask
		expect(
			evaluateOutsideWorkspaceFileAction({
				targetPath: path.join(looseDir, "existing.txt"),
				workspaceRoot: ws,
				kind: "replace",
			}).decision,
		).toBe("ask");
	});

	test("#11 VoiceContextCarryoverBuffer flushes structured spoken context once", () => {
		const buf = new VoiceContextCarryoverBuffer();
		expect(buf.flushCarryoverMessage()).toBeNull();
		buf.record("user", "Can we deploy the staging branch after lunch?");
		buf.record("assistant", "Sure, I will run the staging checks first.");
		const msg = buf.flushCarryoverMessage();
		expect(msg).toContain("<voice_call_context>");
		expect(msg).toContain("User: Can we deploy the staging branch after lunch?");
		expect(msg).toContain("Assistant: Sure, I will run the staging checks first.");
		expect(buf.flushCarryoverMessage()).toBeNull();
	});

	test("#12 CLI supports -r, --resume, and --conversation aliases", () => {
		expect(parseArgs(["-r", "abc-123"]).resume).toBe("abc-123");
		expect(parseArgs(["--resume", "def-456"]).resume).toBe("def-456");
		expect(parseArgs(["--conversation", "ghi-789"]).resume).toBe("ghi-789");
	});

	test("Live wiring: resolveApproval enforces outside-workspace policy and LiveSessionController flushes voice carryover on stop()", () => {
		const ws = makeTempDir("aery-approval-ws-");
		const looseDir = makeTempDir("aery-approval-loose-");
		const editTool = { name: "edit_file", approval: "write" as const };

		// Protected .env inside workspace -> must prompt
		const envDecision = resolveApproval(editTool, { path: path.join(ws, ".env") }, "write", {}, ws);
		expect(envDecision.policy).toBe("prompt");

		// Replace outside non-VCS folder -> must prompt
		const looseReplace = resolveApproval(editTool, { path: path.join(looseDir, "notes.txt") }, "write", {}, ws);
		expect(looseReplace.policy).toBe("prompt");

		// Additive write outside workspace -> allowed
		const writeTool = { name: "write_file", approval: "write" as const };
		const looseCreate = resolveApproval(writeTool, { path: path.join(looseDir, "new.txt") }, "write", {}, ws);
		expect(looseCreate.policy).toBe("allow");

		// LiveSessionController flushes voice carryover context on stop()
		const live = new LiveSessionController({});
		let emittedCarryover = "";
		live.on("carryoverContext", (ctx: string) => {
			emittedCarryover = ctx;
		});
		live.voiceCarryover.record("user", "Deploy v2 after tests pass");
		live.voiceCarryover.record("assistant", "Understood, I will deploy v2 once green.");
		live.stop();
		expect(emittedCarryover).toContain("<voice_call_context>");
		expect(emittedCarryover).toContain("Deploy v2 after tests pass");
		expect(live.consumeCarryoverContext()).toContain("Deploy v2 after tests pass");
		expect(live.consumeCarryoverContext()).toBeNull();
	});
});
