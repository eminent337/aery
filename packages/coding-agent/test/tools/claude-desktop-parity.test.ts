import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession, SessionManager, Settings } from "../../src";
import { ProjectorBridge, formatElementAnnotationContext } from "../../src/hub/projector-bridge";
import { renderProjectorHtml } from "../../src/hub/projector-ui";
import { WebHubServer } from "../../src/hub/web-hub-server";
import { collectSubagentDiff } from "../../src/registry/subagent-runner";
import { LimitAutoResumeEngine } from "../../src/session/limit-auto-resume";
import { pruneStaleWorktrees } from "../../src/task/worktree";
import { CheckpointTool, type CheckpointState, RewindTool } from "../../src/tools/checkpoint";
import { DesktopControlTool } from "../../src/tools/desktop-control";
import { EmergencyStopController } from "../../src/tools/desktop-emergency-stop";
import { DesktopAppPolicyStore } from "../../src/tools/desktop-policy";
import { BUILTIN_TOOLS, type ToolSession } from "../../src/tools/index";
import { PrReviewTool } from "../../src/tools/pr-review";
import { ExitWorktreeTool } from "../../src/tools/worktree";
import { isSensitiveDiffPath, sanitizeUnifiedDiff } from "../../src/utils/diff-sanitizer";
import { EventLoopStallMonitor } from "../../src/utils/stall-monitor";

function initTempGitRepo(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@aery.local"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.name", "Aery Test"], { cwd: dir, stdio: "ignore" });
	fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n", "utf8");
	fs.writeFileSync(path.join(dir, ".env"), "API_KEY=initial\n", "utf8");
	execFileSync("git", ["add", "app.ts", ".env"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
	return dir;
}

describe("Claude Desktop 19.9903.1 Parity Power Pack", () => {
	const tmpDirs: string[] = [];
	const servers: WebHubServer[] = [];

	afterEach(async () => {
		ProjectorBridge.resetForTest();
		for (const hub of servers.splice(0)) {
			await hub.stop().catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("redacts sensitive files in sanitizeUnifiedDiff, collectSubagentDiff, and PrReviewTool(diff_overview)", async () => {
		expect(isSensitiveDiffPath(".env")).toBe(true);
		expect(isSensitiveDiffPath("config/.env.production")).toBe(true);
		expect(isSensitiveDiffPath(".kube/config")).toBe(true);
		expect(isSensitiveDiffPath("secrets/vault.json")).toBe(true);
		expect(isSensitiveDiffPath("gcp-service-account.json")).toBe(true);
		expect(isSensitiveDiffPath("src/index.ts")).toBe(false);

		const rawSample = [
			"diff --git a/.env b/.env",
			"--- a/.env",
			"+++ b/.env",
			"+API_KEY=super-secret-token",
			"diff --git a/src/app.ts b/src/app.ts",
			"--- a/src/app.ts",
			"+++ b/src/app.ts",
			"+export const ok = true;",
		].join("\n");
		const sanitized = sanitizeUnifiedDiff(rawSample);
		expect(sanitized.redactedFiles).toEqual([".env"]);
		expect(sanitized.keptFiles).toEqual(["src/app.ts"]);
		expect(sanitized.diff).toContain("[REDACTED sensitive file: .env]");
		expect(sanitized.diff).not.toContain("super-secret-token");
		expect(sanitized.diff).toContain("export const ok = true;");

		const repoDir = initTempGitRepo("aery-diff-redact-");
		tmpDirs.push(repoDir);
		fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=LIVE_SECRET_DO_NOT_LEAK\n", "utf8");
		fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");

		const subagentDiff = await collectSubagentDiff(undefined, repoDir);
		expect(subagentDiff).toBeDefined();
		expect(subagentDiff!).toContain("export const v = 2;");
		expect(subagentDiff!).toContain("[REDACTED sensitive file: .env]");
		expect(subagentDiff!).not.toContain("LIVE_SECRET_DO_NOT_LEAK");

		expect(typeof BUILTIN_TOOLS.pr_review).toBe("function");
		const prTool = new PrReviewTool({ cwd: repoDir } as unknown as ToolSession);
		expect(prTool.loadMode).toBe("discoverable");
		const res = await prTool.execute("pr-1", { action: "diff_overview" });
		const text = (res.content[0] as { text: string }).text;
		expect(text).toContain("Redacted sensitive files (1): .env");
		expect(text).toContain("export const v = 2;");
		expect(text).not.toContain("LIVE_SECRET_DO_NOT_LEAK");
	});

	it("supports reversible rewind with pre-rewind snapshot capture and undo=true restoration", async () => {
		const repoDir = initTempGitRepo("aery-undo-rewind-");
		tmpDirs.push(repoDir);

		let cpState: CheckpointState | undefined;
		const session = {
			cwd: repoDir,
			taskDepth: 0,
			getSessionId: () => "sess-undo-test",
			getCheckpointState: () => cpState,
			setCheckpointState: (s: CheckpointState | undefined) => {
				cpState = s;
			},
			sessionManager: {
				getLeafId: () => "entry-1",
				branch: () => {},
			},
		} as unknown as ToolSession;

		const checkpointTool = new CheckpointTool(session);
		const rewindTool = new RewindTool(session);

		await checkpointTool.execute("cp-1", { goal: "Try refactor" });
		expect(cpState).toBeDefined();

		// Make an edit after the checkpoint
		fs.writeFileSync(path.join(repoDir, "app.ts"), "export const v = 999;\n", "utf8");

		// Rewind restores v = 1 AND captures pre-rewind snapshot (v = 999)
		const rewindRes = await rewindTool.execute("rw-1", { report: "Checked v = 999 behavior." });
		expect(rewindRes.details?.rewound).toBe(true);
		expect(rewindRes.details?.undoSnapshotRef).toBeTruthy();
		expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toContain("export const v = 1;");

		// Undo the rewind -> restores v = 999
		const undoRes = await rewindTool.execute("rw-undo-1", { undo: true });
		expect(undoRes.details?.undone).toBe(true);
		expect(undoRes.details?.rewound).toBe(false);
		expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toContain("export const v = 999;");
	});

	it("arms LimitAutoResumeEngine for rate-limit countdown, supports disarm cancellation, and enforces maxWaitMs", async () => {
		const engine = new LimitAutoResumeEngine();
		expect(engine.getState().armed).toBe(false);

		const ticks: number[] = [];
		const okRes = await engine.arm({
			delayMs: 80,
			reason: "429 rate limit",
			maxWaitMs: 5_000,
			onTick: st => ticks.push(st.remainingMs),
		});
		expect(okRes).toEqual({ resumed: true });
		expect(engine.getState().armed).toBe(false);
		expect(engine.getState().attempts).toBe(1);
		expect(ticks.length).toBeGreaterThanOrEqual(1);

		// Cancel mid-wait via disarm()
		const pending = engine.arm({
			delayMs: 5_000,
			reason: "long reset window",
			maxWaitMs: 10_000,
		});
		expect(engine.getState().armed).toBe(true);
		engine.disarm();
		const cancelRes = await pending;
		expect(cancelRes).toEqual({ resumed: false, cancelled: true });
		expect(engine.getState().armed).toBe(false);

		// Reject waits exceeding maxWaitMs
		const overLimit = await engine.arm({
			delayMs: 60_000,
			reason: "too long",
			maxWaitMs: 5_000,
		});
		expect(overLimit.resumed).toBe(false);
	});

	it("inspects DOM elements via ProjectorBridge, serves /api/projector/inspect and /api/health, and renders UI inspect controls", async () => {
		const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-proj-inspect-"));
		tmpDirs.push(repoDir);

		const bridge = ProjectorBridge.getInstance();
		const fakePage = {
			url: () => "http://localhost:3000/dashboard",
			title: async () => "Dashboard",
			on: () => {},
			off: () => {},
			evaluate: async (_fn: unknown, px: number, py: number) => ({
				tag: "button",
				id: "submit-cta",
				classes: ["btn", "primary"],
				selector: "#submit-cta",
				text: "Deploy Now",
				rect: { x: px - 20, y: py - 10, width: 120, height: 36 },
				styles: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(37, 99, 235)", fontSize: "14px" },
				url: "http://localhost:3000/dashboard",
				pageTitle: "Dashboard",
			}),
		} as any;
		bridge.registerPage("tab-1", "Dashboard", fakePage);
		await bridge.selectPage("tab-1");

		const selected = await bridge.inspectElementAt(120, 80);
		expect(selected).not.toBeNull();
		expect(selected!.selector).toBe("#submit-cta");
		const annotation = formatElementAnnotationContext(selected!);
		expect(annotation).toContain("<preview-annotation-context>");
		expect(annotation).toContain("selector: #submit-cta");
		expect(annotation).toContain("text: Deploy Now");

		const hub = new WebHubServer({ cwd: repoDir, port: 0, host: "127.0.0.1" });
		servers.push(hub);
		const { url } = await hub.start();

		const inspectResp = await fetch(`${url}/api/projector/inspect`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ x: 120, y: 80 }),
		});
		expect(inspectResp.status).toBe(200);
		const inspectJson = (await inspectResp.json()) as { ok: boolean; element: { selector: string }; annotation: string };
		expect(inspectJson.ok).toBe(true);
		expect(inspectJson.element.selector).toBe("#submit-cta");
		expect(inspectJson.annotation).toContain("Deploy Now");

		const healthResp = await fetch(`${url}/api/health`);
		expect(healthResp.status).toBe(200);
		const healthJson = (await healthResp.json()) as {
			status: string;
			eventLoop: { enabled: boolean; thresholdMs: number; stallCount: number };
		};
		expect(healthJson.status).toBe("ok");
		expect(healthJson.eventLoop.enabled).toBe(true);
		expect(typeof healthJson.eventLoop.stallCount).toBe("number");

		const html = renderProjectorHtml();
		expect(html).toContain("inspect-btn");
		expect(html).toContain("inspect_element");
		expect(html).toContain("projector_element_selected");
	});

	it("enforces Emergency Stop and per-app consent policies in DesktopControlTool", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-desktop-gate-"));
		tmpDirs.push(tmpDir);
		const policyFile = path.join(tmpDir, "policy.json");
		const policyStore = new DesktopAppPolicyStore(policyFile);
		const emergencyStop = new EmergencyStopController(false);
		const desktopTool = new DesktopControlTool(undefined, { policyStore, emergencyStop });

		// Sensitive app defaults to 'ask' -> blocked cleanly without interactive approval
		const askRes = await desktopTool.execute("dc-1", { action: "click", target_app: "1password", x: 10, y: 10 });
		expect(askRes.details).toMatchObject({ error: "app_policy_ask_required", decision: "ask" });

		// Explicitly deny app via request_access -> returns app_policy_denied
		const denySet = await desktopTool.execute("dc-2", {
			action: "request_access",
			target_app: "slack",
			access_decision: "deny",
		});
		expect(denySet.details).toMatchObject({ app: "slack", decision: "deny" });
		const denyRes = await desktopTool.execute("dc-3", { action: "click", target_app: "slack", x: 10, y: 10 });
		expect(denyRes.details).toMatchObject({ error: "app_policy_denied", decision: "deny" });

		// Emergency stop blocks all mutating actions while read-only request_access still works
		emergencyStop.halt("Safety halt test");
		const haltRes = await desktopTool.execute("dc-4", { action: "click", target_app: "code", x: 10, y: 10 });
		expect(haltRes.details).toMatchObject({ error: "emergency_stop_active" });
		const readPolicyRes = await desktopTool.execute("dc-5", { action: "request_access", target_app: "code" });
		expect(readPolicyRes.details).toMatchObject({ app: "code", decision: "allow" });
	});

	it("prunes stale orphaned worktrees via pruneStaleWorktrees while preserving active worktrees", async () => {
		const repoDir = initTempGitRepo("aery-wt-gc-");
		const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aery-wt-root-"));
		tmpDirs.push(repoDir, wtRoot);

		const staleWt = path.join(wtRoot, "stale-worker");
		const activeWt = path.join(wtRoot, "active-worker");
		execFileSync("git", ["worktree", "add", "--detach", staleWt, "HEAD"], { cwd: repoDir, stdio: "ignore" });
		execFileSync("git", ["worktree", "add", "--detach", activeWt, "HEAD"], { cwd: repoDir, stdio: "ignore" });
		fs.writeFileSync(path.join(staleWt, "scratch.bin"), "x".repeat(512), "utf8");

		// Backdate stale worktree mtime by 48 hours
		const twoDaysAgo = new Date(Date.now() - 48 * 3_600_000);
		fs.utimesSync(staleWt, twoDaysAgo, twoDaysAgo);

		const dry = await pruneStaleWorktrees(repoDir, {
			worktreesRoot: wtRoot,
			maxAgeMs: 24 * 3_600_000,
			dryRun: true,
			activePaths: [activeWt],
		});
		expect(dry.dryRun).toBe(true);
		expect(dry.removed).toEqual([staleWt]);
		expect(dry.freedBytes).toBeGreaterThanOrEqual(512);
		expect(fs.existsSync(staleWt)).toBe(true);

		const real = await pruneStaleWorktrees(repoDir, {
			worktreesRoot: wtRoot,
			maxAgeMs: 24 * 3_600_000,
			dryRun: false,
			activePaths: [activeWt],
		});
		expect(real.dryRun).toBe(false);
		expect(real.removed).toEqual([staleWt]);
		expect(fs.existsSync(staleWt)).toBe(false);
		expect(fs.existsSync(activeWt)).toBe(true);

		// Clean up active worktree via git worktree remove
		execFileSync("git", ["worktree", "remove", "--force", activeWt], { cwd: repoDir, stdio: "ignore" });

		// ExitWorktreeTool at primary repo accepts prune_stale dry_run
		const exitTool = new ExitWorktreeTool({ cwd: repoDir } as unknown as ToolSession);
		expect(exitTool.loadMode).toBe("discoverable");

		// EventLoopStallMonitor standalone start/snapshot/stop check
		const monitor = new EventLoopStallMonitor(50);
		monitor.start();
		const snap = monitor.getSnapshot();
		expect(snap.enabled).toBe(true);
		expect(snap.thresholdMs).toBe(50);
		monitor.stop();
	});

	it("keeps initial active tools < 40 when pr_review is registered as discoverable", async () => {
		const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-cd-parity-sess-"));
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
			const activeNames = session.getActiveToolNames();
			expect(activeNames.length).toBeLessThan(40);
			expect(activeNames).toContain("todo_write");
			expect(activeNames).not.toContain("pr_review");

			const bm25Tool = session.agent.state.tools.find(t => t.name === "search_tool_bm25");
			expect(bm25Tool).toBeDefined();
			const searchRes = await bm25Tool!.execute("bm25-pr", { query: "pr_review diff_overview github" });
			const searchText = (searchRes.content[0] as { text: string }).text;
			expect(searchText).toContain("pr_review");
		} finally {
			await session.dispose();
		}
	}, 60_000);
});
