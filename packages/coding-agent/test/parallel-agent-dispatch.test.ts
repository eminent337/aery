import { describe, expect, it } from "bun:test";
import { logger } from "@aryee337/aery-utils";
import { AsyncJobManager } from "../src/async/job-manager";
import { Settings } from "../src/config/settings";
import { TaskTool } from "../src/task";
import type { AgentDefinition } from "../src/task/types";
import type { ToolSession } from "../src/tools";

logger.setTransports({ file: false });

describe("Parallel Agent Dispatch (AGY Swarm Parity)", () => {
	const mockAgent: AgentDefinition = {
		name: "explore",
		description: "Codebase explorer",
		systemPrompt: "You explore files.",
		source: "bundled",
		tools: ["read_file"],
	};

	function createMockSession(options: { asyncEnabled?: boolean } = {}): ToolSession {
		return {
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({
				"async.enabled": options.asyncEnabled ?? true,
				"task.isolation.mode": "none",
				"task.maxConcurrency": 4,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			modelRegistry: {
				authStorage: undefined,
				refresh: async () => {},
				getAvailable: () => [],
				getApiKey: async () => null,
			} as any,
			getPlanModeState: () => undefined,
		} as unknown as ToolSession;
	}

	it("dispatches parallel tasks asynchronously and returns immediately without blocking", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: () => {},
		});
		AsyncJobManager.setInstance(manager);

		try {
			const session = createMockSession({ asyncEnabled: true });
			const tool = (TaskTool as any).create
				? await TaskTool.create(session)
				: new (TaskTool as any)(session, [mockAgent]);

			const result = await tool.execute("call-parallel-1", {
				agent: "explore",
				context: "Shared exploration context",
				tasks: [
					{ id: "worker-1", description: "Search src/task", assignment: "Find task tools" },
					{ id: "worker-2", description: "Search src/tools", assignment: "Find core tools" },
				],
			});

			// Verify tool returns immediately with background job notification
			expect(result.content).toBeDefined();
			const text = result.content[0]?.text ?? "";
			expect(text).toContain("Started 2 background task jobs using explore");
			expect(text).toContain("worker-1");
			expect(text).toContain("worker-2");
			expect(text).toContain(
				"results will wake you automatically when finished. Proceed with other work or end your turn.",
			);

			// Verify details reflect background running state
			expect(result.details?.async?.state).toBe("running");
			expect(manager.getRunningJobs().length).toBe(2);
		} finally {
			manager.cancelAll();
			AsyncJobManager.resetForTests();
		}
	});

	it("dispatches single task asynchronously when async: true is explicitly requested", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: () => {},
		});
		AsyncJobManager.setInstance(manager);

		try {
			const session = createMockSession({ asyncEnabled: false }); // even if disabled in settings
			const tool = (TaskTool as any).create
				? await TaskTool.create(session)
				: new (TaskTool as any)(session, [mockAgent]);

			const result = await tool.execute("call-single-async", {
				agent: "explore",
				id: "worker-solo",
				description: "Inspect single module",
				assignment: "Inspect memory tools",
				async: true,
			});

			expect(result.content).toBeDefined();
			const text = result.content[0]?.text ?? "";
			expect(text).toContain("Started 1 background task job using explore");
			expect(text).toContain("worker-solo");
			expect(result.details?.async?.state).toBe("running");
			expect(manager.getRunningJobs().length).toBe(1);
		} finally {
			manager.cancelAll();
			AsyncJobManager.resetForTests();
		}
	});

	it("falls back to sync execution when async: false is explicitly passed", async () => {
		const manager = new AsyncJobManager({
			onJobComplete: () => {},
		});
		AsyncJobManager.setInstance(manager);

		try {
			const session = createMockSession({ asyncEnabled: true });
			const tool = (TaskTool as any).create
				? await TaskTool.create(session)
				: new (TaskTool as any)(session, [mockAgent]);

			// Mock #executeSyncFanout so it doesn't spin up real subagent sessions
			(tool as any)["#executeSyncFanout"] = async () => ({
				content: [{ type: "text", text: "Sync execution complete" }],
				details: { results: [] },
			});

			const result = await tool.execute("call-sync-forced", {
				agent: "explore",
				context: "Shared context",
				tasks: [
					{ id: "worker-sync-1", assignment: "Work 1" },
					{ id: "worker-sync-2", assignment: "Work 2" },
				],
				async: false,
			});

			expect(result.content).toBeDefined();

			// No background jobs registered
			expect(manager.getRunningJobs().length).toBe(0);
		} finally {
			manager.cancelAll();
			AsyncJobManager.resetForTests();
		}
	});
});
