import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "../../cli/args";
import { ProactivityObserver } from "../../cron/proactivity-observer";
import type { CronJob } from "../../cron/types";
import { executeBotCliCommand } from "../../slash-commands/bot-command";
import { BUILTIN_SLASH_COMMAND_DEFS, executeBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { BotTool } from "../../tools/bot";
import {
	BotRegistry,
	BotStateStore,
	formatBotDashboard,
	getBotsDashboardSnapshot,
	handoffBetweenBots,
	parseBotMention,
	resetGlobalBotRegistryForTests,
	routeBotMessage,
	syncBotTriggersWithScheduler,
} from "../index";

describe("Aery Bots Core (@mailbot, @geobot, custom)", () => {
	let tempDir: string;
	let registry: BotRegistry;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-bots-test-"));
		registry = resetGlobalBotRegistryForTests(tempDir);
	});

	afterEach(() => {
		registry.closeAll();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("loads built-in @mailbot and @geobot with expected safety, tools, channels, and commands", () => {
		const mailbot = registry.get("mailbot");
		const geobot = registry.get("geobot");
		expect(mailbot).toBeDefined();
		expect(geobot).toBeDefined();

		expect(mailbot?.safety).toBe("draft-only");
		expect(mailbot?.tools).toContain("gmail");
		expect(mailbot?.channels).toContain("tui");
		expect(mailbot?.channels).toContain("telegram");
		expect(mailbot?.commands.some(c => c.name === "triage")).toBe(true);

		expect(geobot?.safety).toBe("auto");
		expect(geobot?.tools).toContain("colab");
		expect(geobot?.tools).toContain("call_mcp_tool");
		expect(geobot?.skills).toContain("video-watch");
		expect(geobot?.commands.some(c => c.name === "bridge")).toBe(true);

		const socialbot = registry.get("socialbot");
		expect(socialbot).toBeDefined();
		expect(socialbot?.skills).toContain("motion-studio");
		expect(socialbot?.skills).toContain("video-watch");

		const jobbot = registry.get("jobbot");
		expect(jobbot).toBeDefined();
		expect(jobbot?.skills).toContain("scholarship-job-scout");
		expect(jobbot?.skills).toContain("gmail-outreach-triage");
		expect(jobbot?.tools).toContain("bash");
		expect(jobbot?.commands.some(c => c.name === "deadlines")).toBe(true);
	});

	it("injects scholarship-job-scout playbook into @jobbot routed prompts", async () => {
		const routed = await routeBotMessage("@jobbot scan InSAR PhD openings", {
			channel: "tui",
			registry,
		});
		expect(routed.matched).toBe(true);
		if (routed.matched && !routed.handledDirectly) {
			expect(routed.prompt).toContain('<skill name="scholarship-job-scout">');
		} else {
			throw new Error("Expected LLM-routed prompt for @jobbot");
		}
	});

	it("injects motion-studio and video-watch playbooks into @socialbot routed prompts", async () => {
		const routed = await routeBotMessage("@socialbot review this demo", {
			channel: "tui",
			registry,
		});
		expect(routed.matched).toBe(true);
		if (routed.matched && !routed.handledDirectly) {
			expect(routed.prompt).toContain('<skill name="motion-studio">');
			expect(routed.prompt).toContain('<skill name="video-watch">');
		} else {
			throw new Error("Expected LLM-routed prompt for @socialbot");
		}
	});

	it("creates, overrides, reloads, and deletes user bots in BOT.md", () => {
		const created = registry.createUserBot({
			handle: "@watchbot",
			name: "WatchBot",
			description: "Watches GIS and geomatics job boards",
			safety: "read-only",
			tools: ["search_web", "bot"],
			schedule: "0 9 * * *",
		});
		expect(created.handle).toBe("watchbot");
		expect(created.source).toBe("user");
		expect(created.safety).toBe("read-only");
		expect(created.schedule).toBe("0 9 * * *");
		expect(fs.existsSync(created.filePath)).toBe(true);

		// Fresh registry discovers it from disk.
		const reloaded = new BotRegistry({ botsDir: tempDir });
		expect(reloaded.get("watchbot")?.description).toBe("Watches GIS and geomatics job boards");
		reloaded.closeAll();

		// User bot overrides built-in with same handle.
		registry.createUserBot({
			handle: "mailbot",
			description: "Custom mailbot override",
			safety: "read-only",
		});
		expect(registry.get("mailbot")?.source).toBe("user");
		expect(registry.get("mailbot")?.safety).toBe("read-only");

		// Deleting user override restores built-in.
		expect(registry.deleteUserBot("mailbot")).toBe(true);
		expect(registry.get("mailbot")?.source).toBe("builtin");
		expect(registry.get("mailbot")?.safety).toBe("draft-only");
	});

	it("parseBotMention only routes known leading @bot handles and ignores context mentions", () => {
		const mail = parseBotMention("@mailbot triage unread emails", registry);
		expect(mail?.bot.handle).toBe("mailbot");
		expect(mail?.body).toBe("triage unread emails");

		const geo = parseBotMention("@GEOBOT /status", registry);
		expect(geo?.bot.handle).toBe("geobot");
		expect(geo?.body).toBe("/status");

		expect(parseBotMention("@file.ts explain this", registry)).toBeNull();
		expect(parseBotMention("@dir:src list files", registry)).toBeNull();
		expect(parseBotMention("@rule:coding check", registry)).toBeNull();
		expect(parseBotMention("@agent:Main status", registry)).toBeNull();
		expect(parseBotMention("@notabot hello", registry)).toBeNull();
		expect(parseBotMention("email user@mailbot.com about @mailbot", registry)).toBeNull();

		// CLI arg parser must keep @bot mentions as messages and unknown @paths as fileArgs.
		const cliParsed = parseArgs(["@geobot /bridge", "@mailbot", "@nonexistent-file.txt"]);
		expect(cliParsed.messages).toEqual(["@geobot /bridge", "@mailbot"]);
		expect(cliParsed.fileArgs).toEqual(["nonexistent-file.txt"]);
	});

	it("persists pause state, memory, history, budgets, and approvals across SQLite reopen", () => {
		const dbPath = path.join(tempDir, "persist", "state.db");
		const store1 = new BotStateStore("mailbot", dbPath);
		store1.setPaused(true);
		store1.setMemory("advisor", "Dr. Mensah");
		store1.appendMessage("tui", "user", "Check unread threads");
		store1.appendMessage("tui", "assistant", "Found 2 urgent emails");
		store1.recordRunUsage(450, "2026-12-20");
		const apr = store1.queueApproval({
			actionType: "gmail_send",
			summary: "Send thank-you email to advisor",
			payload: { to: "advisor@example.edu" },
		});
		expect(apr.id.startsWith("apr-")).toBe(true);
		store1.close();

		const store2 = new BotStateStore("mailbot", dbPath);
		expect(store2.isPaused()).toBe(true);
		expect(store2.getMemory()).toEqual([
			expect.objectContaining({ key: "advisor", value: "Dr. Mensah" }),
		]);
		expect(store2.getRecentMessages(10)).toHaveLength(2);
		expect(store2.getRecentMessages(10)[0].content).toBe("Check unread threads");
		expect(store2.getBudgetSnapshot(10, 1000, "2026-12-20")).toMatchObject({
			calls: 1,
			tokens: 450,
			exceeded: false,
		});
		// Next UTC day automatically resets daily budget counters.
		expect(store2.getBudgetSnapshot(10, 1000, "2026-12-21")).toMatchObject({
			calls: 0,
			tokens: 0,
			exceeded: false,
		});
		expect(store2.listApprovals("pending")).toHaveLength(1);
		const resolved = store2.resolveApproval(apr.id, "approved");
		expect(resolved?.status).toBe("approved");
		expect(store2.listApprovals("pending")).toHaveLength(0);
		expect(store2.deleteMemory("advisor")).toBe(true);
		expect(store2.getMemory()).toHaveLength(0);
		store2.close();
	});

	it("handles zero-token fast commands, pause blocking, budget caps, and scoped LLM prompt routing", async () => {
		const statusRes = await routeBotMessage("@mailbot /status", { channel: "tui", registry });
		expect(statusRes.matched).toBe(true);
		if (statusRes.matched && statusRes.handledDirectly) {
			expect(statusRes.response).toContain("MailBot");
			expect(statusRes.response).toContain("draft-only");
		} else {
			throw new Error("Expected direct fast-path response");
		}

		// Fast commands must NOT consume daily call budget.
		const store = registry.getStore("mailbot");
		expect(store.getBudgetSnapshot(60, 150000).calls).toBe(0);

		// Memory fast commands.
		const memSet = await routeBotMessage("@mailbot /memory set signature Best, Peter", {
			channel: "tui",
			registry,
		});
		expect(memSet.matched && memSet.handledDirectly).toBe(true);
		const memList = await routeBotMessage("@mailbot /memory", { channel: "tui", registry });
		expect(memList.matched && memList.handledDirectly && memList.response.includes("Best, Peter")).toBe(true);

		// Pause blocks LLM prompts while still allowing /status and /resume.
		await routeBotMessage("@mailbot /pause", { channel: "tui", registry });
		const blocked = await routeBotMessage("@mailbot triage inbox", { channel: "tui", registry });
		expect(blocked.matched && blocked.handledDirectly && blocked.response.includes("paused")).toBe(true);
		await routeBotMessage("@mailbot /resume", { channel: "tui", registry });

		// Natural-language turn builds scoped <aery_bot_session> prompt and records usage.
		const routed = await routeBotMessage("@mailbot triage inbox", { channel: "telegram", registry });
		expect(routed.matched).toBe(true);
		if (routed.matched && !routed.handledDirectly) {
			expect(routed.prompt).toContain('<aery_bot_session handle="@mailbot"');
			expect(routed.prompt).toContain("DRAFT-ONLY");
			expect(routed.prompt).toContain("signature: Best, Peter");
			expect(routed.prompt).toContain("triage inbox");
		} else {
			throw new Error("Expected LLM-routed prompt");
		}
		expect(store.getBudgetSnapshot(60, 150000).calls).toBe(1);

		// Exceeded daily call budget blocks further turns cleanly.
		registry.createUserBot({ handle: "tinybot", dailyCallLimit: 1, dailyTokenBudget: 50000 });
		const first = await routeBotMessage("@tinybot hello", { channel: "tui", registry });
		expect(first.matched && !first.handledDirectly).toBe(true);
		const second = await routeBotMessage("@tinybot hello again", { channel: "tui", registry });
		expect(second.matched && second.handledDirectly && second.response.includes("daily call limit")).toBe(true);
	});

	it("executes /bot slash commands via executeBuiltinSlashCommand and executeBotCliCommand", async () => {
		expect(BUILTIN_SLASH_COMMAND_DEFS.some(c => c.name === "bot")).toBe(true);
		const emitted: string[] = [];
		const handled = await executeBuiltinSlashCommand("/bot list", {
			ctx: {
				editor: { setText: () => {} },
				showStatus: (msg: string) => emitted.push(msg),
			},
		} as never);
		expect(handled).toBe(true);
		expect(emitted[0]).toContain("@mailbot");
		expect(emitted[0]).toContain("@geobot");

		const created = await executeBotCliCommand("create opsbot Monitor local services", { registry });
		expect(created.text).toContain("Created bot @opsbot");

		const paused = await executeBotCliCommand("pause opsbot", { registry });
		expect(paused.text).toContain("Paused @opsbot");

		const resumed = await executeBotCliCommand("resume opsbot", { registry });
		expect(resumed.text).toContain("Resumed @opsbot");

		const info = await executeBotCliCommand("info mailbot", { registry });
		expect(info.text).toContain("MailBot (@mailbot)");
		expect(info.text).toContain("draft-only");

		const apr = registry.getStore("mailbot").queueApproval({
			actionType: "gmail_send",
			summary: "Reply to Dr. Smith",
			payload: { to: "smith@example.edu" },
		});
		const listApr = await executeBotCliCommand("approvals", { registry });
		expect(listApr.text).toContain(apr.id);

		const approved = await executeBotCliCommand(`approve mailbot ${apr.id}`, { registry });
		expect(approved.text).toContain("Approved");
		expect(approved.followUpPrompt).toContain(apr.id);
		expect(approved.followUpPrompt).toContain("smith@example.edu");

		// Verify executeBuiltinSlashCommand returns prompt string (not `true`) for follow-up commands.
		const tuiRt = {
			ctx: {
				editor: { setText: () => {} },
				showStatus: (msg: string) => emitted.push(msg),
			},
		} as never;
		const apr2 = registry.getStore("mailbot").queueApproval({
			actionType: "gmail_send",
			summary: "Reply to Dr. Jones",
			payload: { to: "jones@example.edu" },
		});
		const tuiApprove = await executeBuiltinSlashCommand(`/bot approve mailbot ${apr2.id}`, tuiRt);
		expect(typeof tuiApprove).toBe("string");
		expect(String(tuiApprove)).toContain(apr2.id);
		expect(String(tuiApprove)).toContain("jones@example.edu");

		const tuiRun = await executeBuiltinSlashCommand("/bot run mailbot triage inbox now", tuiRt);
		expect(typeof tuiRun).toBe("string");
		expect(String(tuiRun)).toContain("triage inbox now");

		const tuiHandoffRun = await executeBuiltinSlashCommand(
			"/bot handoff --run geobot socialbot Share new map video",
			tuiRt,
		);
		expect(typeof tuiHandoffRun).toBe("string");
		expect(String(tuiHandoffRun)).toContain("Share new map video");
	});

	it("BotTool supports list, remember, recall, queue_approval, approve, and record_reply", async () => {
		const tool = new BotTool(undefined, registry);

		const listRes = JSON.parse(
			((await tool.execute("1", { action: "list" })).content[0] as { text: string }).text,
		);
		expect(listRes.ok).toBe(true);
		expect(listRes.count).toBeGreaterThanOrEqual(2);

		await tool.execute("2", { action: "remember", handle: "geobot", key: "gcp_project", value: "archgeo-496006" });
		const recallRes = JSON.parse(
			((await tool.execute("3", { action: "recall", handle: "@geobot" })).content[0] as { text: string }).text,
		);
		expect(recallRes.memory).toEqual([expect.objectContaining({ key: "gcp_project", value: "archgeo-496006" })]);

		const queueRes = JSON.parse(
			(
				(
					await tool.execute("4", {
						action: "queue_approval",
						handle: "mailbot",
						action_type: "gmail_send",
						summary: "Send application email",
						payload: { to: "hr@example.com" },
					})
				).content[0] as { text: string }
			).text,
		);
		expect(queueRes.ok).toBe(true);
		const aprId = queueRes.approval.id as string;

		const approveRes = JSON.parse(
			(
				(await tool.execute("5", { action: "approve", handle: "mailbot", approval_id: aprId }))
					.content[0] as { text: string }
			).text,
		);
		expect(approveRes.approval.status).toBe("approved");

		const recRes = JSON.parse(
			(
				(
					await tool.execute("6", {
						action: "record_reply",
						handle: "geobot",
						channel: "telegram",
						content: "Rendered Tarkwa DEM hillshade.",
					})
				).content[0] as { text: string }
			).text,
		);
		expect(recRes.ok).toBe(true);
		expect(registry.getStore("geobot").getRecentMessages(5)[0]?.content).toBe(
			"Rendered Tarkwa DEM hillshade.",
		);
	});

	it("syncBotTriggersWithScheduler registers scheduled bots once without duplicates", async () => {
		registry.createUserBot({ handle: "digestbot", schedule: "0 8 * * *" });
		registry.createUserBot({ handle: "pausedbot", schedule: "0 9 * * *" });
		registry.getStore("pausedbot").setPaused(true);

		const jobs: CronJob[] = [];
		const mockScheduler = {
			store: {
				create: async (job: Omit<CronJob, "id" | "createdAt" | "updatedAt">) => {
					const created: CronJob = {
						...job,
						id: `job-${jobs.length + 1}`,
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					jobs.push(created);
					return created;
				},
				get: async () => undefined,
				list: async () => jobs,
				update: async () => undefined,
				delete: async () => false,
				findDue: async () => [],
			},
		};

		const first = await syncBotTriggersWithScheduler(registry, mockScheduler, new ProactivityObserver(path.join(tempDir, "obs1.db")));
		expect(first.synced).toContain("digestbot (0 8 * * *)");
		expect(first.synced).toContain("jobbot (0 9 * * *)");
		expect(first.skipped).toEqual(["pausedbot (paused)"]);
		expect(jobs.some(j => j.sessionId === "bot:digestbot")).toBe(true);
		expect(jobs.some(j => j.sessionId === "bot:jobbot")).toBe(true);

		const second = await syncBotTriggersWithScheduler(registry, mockScheduler, new ProactivityObserver(path.join(tempDir, "obs1.db")));
		expect(second.synced).toEqual([]);
		expect(second.skipped).toContain("digestbot (already scheduled)");
		expect(second.skipped).toContain("jobbot (already scheduled)");
		expect(jobs).toHaveLength(2);
	});

	it("loads Phase 2 built-in @jobbot and @socialbot with expected safety, schedule, and guardrails", () => {
		const jobbot = registry.get("jobbot");
		const socialbot = registry.get("socialbot");
		expect(jobbot).toBeDefined();
		expect(socialbot).toBeDefined();

		expect(jobbot?.safety).toBe("read-only");
		expect(jobbot?.schedule).toBe("0 9 * * *");
		expect(jobbot?.tools).toContain("proactivity_watch");
		expect(jobbot?.channels).toContain("cron");

		expect(socialbot?.safety).toBe("draft-only");
		expect(socialbot?.tools).toContain("linkedin");
		expect(socialbot?.systemPrompt).toContain("ai-humanizer");
		expect(socialbot?.systemPrompt).toContain("145 characters");
		expect(socialbot?.systemPrompt).toContain("linkedin_post");
	});

	it("persists bot-to-bot handoffs across reopen, surfaces them in /handoffs and prompts, and consumes cleanly", async () => {
		const res = handoffBetweenBots({
			fromHandle: "geobot",
			toHandle: "socialbot",
			summary: "Share Tarkwa 60fps landslide demo video",
			artifacts: ["/home/aryee/Desktop/Aerynel_LinkedIn_Demo/aerynel_live_60fps_linkedin.mp4"],
			payload: { durationSec: 28.6 },
			channel: "tui",
			registry,
		});
		expect(res.handoff.id.startsWith("hnd-")).toBe(true);
		expect(res.handoff.fromBot).toBe("geobot");
		expect(res.handoff.toBot).toBe("socialbot");

		// Persists across SQLite reopen.
		const dbPath = path.join(tempDir, "socialbot", "state.db");
		const reopened = new BotStateStore("socialbot", dbPath);
		expect(reopened.listHandoffs("pending")).toHaveLength(1);
		reopened.close();

		// Zero-token /handoffs fast command shows sender and artifact.
		const fast = await routeBotMessage("@socialbot /handoffs", { channel: "tui", registry });
		expect(fast.matched && fast.handledDirectly).toBe(true);
		if (fast.matched && fast.handledDirectly) {
			expect(fast.response).toContain(res.handoff.id);
			expect(fast.response).toContain("@geobot");
			expect(fast.response).toContain("aerynel_live_60fps_linkedin.mp4");
		}

		// Next natural-language turn automatically injects pending handoffs into <aery_bot_session>.
		const turn = await routeBotMessage("@socialbot draft a LinkedIn post", { channel: "tui", registry });
		expect(turn.matched && !turn.handledDirectly).toBe(true);
		if (turn.matched && !turn.handledDirectly) {
			expect(turn.prompt).toContain("Incoming Handoffs from Other Bots");
			expect(turn.prompt).toContain(res.handoff.id);
			expect(turn.prompt).toContain("Share Tarkwa 60fps landslide demo video");
		}

		// Consume handoff via BotTool and confirm queue drains.
		const tool = new BotTool(undefined, registry);
		const listed = JSON.parse(
			((await tool.execute("1", { action: "list_handoffs", handle: "socialbot" })).content[0] as { text: string })
				.text,
		);
		expect(listed.count).toBe(1);

		const consumed = JSON.parse(
			(
				(
					await tool.execute("2", {
						action: "consume_handoff",
						handle: "socialbot",
						handoff_id: res.handoff.id,
					})
				).content[0] as { text: string }
			).text,
		);
		expect(consumed.handoff.status).toBe("consumed");
		expect(registry.getStore("socialbot").listHandoffs("pending")).toHaveLength(0);
	});

	it("renders live dashboard and executes /bot handoff (queued and --run) plus BotTool dashboard/handoff", async () => {
		const dashSnap = getBotsDashboardSnapshot(registry);
		expect(dashSnap.totals.bots).toBe(4);
		expect(dashSnap.totals.active).toBe(4);

		const cliHandoff = await executeBotCliCommand("handoff jobbot mailbot Draft outreach for ESA EO role", {
			registry,
		});
		expect(cliHandoff.text).toContain("@jobbot -> @mailbot");
		expect(cliHandoff.followUpPrompt).toBeUndefined();

		const cliHandoffRun = await executeBotCliCommand("handoff --run geobot socialbot Post new DEM video", {
			registry,
		});
		expect(cliHandoffRun.text).toContain("@geobot -> @socialbot");
		expect(cliHandoffRun.followUpPrompt).toContain("Post new DEM video");

		const dashText = formatBotDashboard(registry);
		expect(dashText).toContain("4 active");
		expect(dashText).toContain("2 handoffs");
		expect(dashText).toContain("@jobbot");
		expect(dashText).toContain("@socialbot");

		const cliDash = await executeBotCliCommand("dashboard", { registry });
		expect(cliDash.text).toContain("Aery Bots Dashboard");

		const tool = new BotTool(undefined, registry);
		const toolDash = JSON.parse(
			((await tool.execute("1", { action: "dashboard" })).content[0] as { text: string }).text,
		);
		expect(toolDash.ok).toBe(true);
		expect(toolDash.snapshot.totals.pendingHandoffs).toBe(2);

		const toolHandoff = JSON.parse(
			(
				(
					await tool.execute("2", {
						action: "handoff",
						from_handle: "geobot",
						handle: "mailbot",
						summary: "Send slope report PDF",
						artifacts: ["/tmp/report.pdf"],
					})
				).content[0] as { text: string }
			).text,
		);
		expect(toolHandoff.ok).toBe(true);
		expect(toolHandoff.handoff.artifacts).toEqual(["/tmp/report.pdf"]);
	});

	it("syncBotTriggersWithScheduler registers watchUrl bots in ProactivityObserver", async () => {
		registry.createUserBot({
			handle: "feedbot",
			watchUrl: "https://example.com/gis-jobs.rss",
		});
		const obsDb = path.join(tempDir, "proactivity-test.db");
		const observer = new ProactivityObserver(obsDb);
		const jobs: CronJob[] = [];
		const mockScheduler = {
			store: {
				create: async (job: Omit<CronJob, "id" | "createdAt" | "updatedAt">) => {
					const created: CronJob = {
						...job,
						id: `job-${jobs.length + 1}`,
						createdAt: Date.now(),
						updatedAt: Date.now(),
					};
					jobs.push(created);
					return created;
				},
				get: async () => undefined,
				list: async () => jobs,
				update: async () => undefined,
				delete: async () => false,
				findDue: async () => [],
			},
		};

		const synced = await syncBotTriggersWithScheduler(registry, mockScheduler, observer);
		expect(synced.watched).toEqual(["feedbot (https://example.com/gis-jobs.rss)"]);
		expect(observer.getSource("bot:feedbot")?.description).toBe("https://example.com/gis-jobs.rss");
		observer.close();
	});

	it("BotTool action='delegate' routes fast commands, blocks paused bots, and runs scoped subagent turns", async () => {
		const launched: Array<{ Role?: string; Prompt?: string; Model?: string; wait?: boolean }> = [];
		const mockRunner = {
			launch: async (opts: { Role?: string; Prompt?: string; Model?: string; wait?: boolean }) => {
				launched.push(opts);
				return {
					conversationId: "conv-bot-1",
					logAbsoluteUri: "file:///tmp/bot.log",
					workspaceUris: [],
					resolvedModel: opts.Model ?? "inherit",
					completed: true,
					status: "completed" as const,
					output: "Drafted 2 urgent replies for approval.",
				};
			},
		};
		const tool = new BotTool(undefined, registry, mockRunner);

		// Fast-path /status executes at 0 LLM tokens without launching subagent.
		const fast = JSON.parse(
			((await tool.execute("1", { action: "delegate", handle: "mailbot", task: "/status" })).content[0] as { text: string })
				.text,
		);
		expect(fast.ok).toBe(true);
		expect(fast.handledDirectly).toBe(true);
		expect(fast.response).toContain("MailBot");
		expect(launched).toHaveLength(0);

		// Paused bot blocks delegation cleanly.
		registry.getStore("mailbot").setPaused(true);
		const paused = JSON.parse(
			((await tool.execute("2", { action: "delegate", handle: "mailbot", task: "triage unread" })).content[0] as { text: string })
				.text,
		);
		expect(paused.ok).toBe(true);
		expect(paused.handledDirectly).toBe(true);
		expect(paused.response).toContain("paused");
		expect(launched).toHaveLength(0);

		// Active bot delegates scoped <aery_bot_session> turn and persists reply in SQLite.
		registry.getStore("mailbot").setPaused(false);
		const delegated = JSON.parse(
			(
				(
					await tool.execute("3", {
						action: "delegate",
						handle: "mailbot",
						task: "triage unread emails",
						channel: "telegram",
					})
				).content[0] as { text: string }
			).text,
		);
		expect(delegated.ok).toBe(true);
		expect(delegated.handledDirectly).toBe(false);
		expect(delegated.completed).toBe(true);
		expect(delegated.output).toBe("Drafted 2 urgent replies for approval.");
		expect(launched).toHaveLength(1);
		expect(launched[0]?.Role).toBe("Bot @mailbot");
		expect(launched[0]?.wait).toBe(true);
		expect(launched[0]?.Prompt).toContain('<aery_bot_session handle="@mailbot"');
		expect(launched[0]?.Prompt).toContain("triage unread emails");

		const history = registry.getStore("mailbot").getRecentMessages(5);
		expect(history.some(m => m.role === "assistant" && m.content === "Drafted 2 urgent replies for approval.")).toBe(
			true,
		);
	});
});
