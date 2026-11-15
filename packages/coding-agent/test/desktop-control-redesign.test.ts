import { describe, expect, it } from "bun:test";
import { ClickAtTool, TypeTextTool } from "../src/tools/agy-computer-use";
import { DesktopControlTool } from "../src/tools/desktop-control";

describe("Redesigned DesktopControlTool & Batch Integration", () => {
	const mockSession = {
		cwd: "/tmp",
		model: { id: "claude-3-7-sonnet", name: "Claude 3.7 Sonnet" },
		supportsVision: () => true,
		dropLiveEyeImages: async () => 0,
	} as any;

	it("executes action 'batch' with multiple actions in one call", async () => {
		const tool = new DesktopControlTool(mockSession);
		const res = await tool.execute("call-batch-1", {
			action: "batch",
			actions: [
				{ action: "move_cursor", x: 100, y: 100 },
				{ action: "wait", wait_ms: 10 },
				{ action: "move_cursor", x: 200, y: 200 },
			],
		});

		expect(res).toBeDefined();
		expect(res.details?.success).toBe(true);
		expect(res.details?.batch?.stepsCompleted).toBe(3);
	});

	it("allows live injection actions directly without requiring live_mode_on", async () => {
		const tool = new DesktopControlTool(mockSession);
		const res = await tool.execute("call-live-click-direct", {
			action: "click_at",
			x: 500,
			y: 500,
		});

		expect(res).toBeDefined();
		expect(res.details?.error).not.toBe("mode_off");
	});

	it("executes standalone AGY wrappers cleanly without daemon errors", async () => {
		const clickTool = new ClickAtTool(mockSession);
		const typeTool = new TypeTextTool(mockSession);

		const clickRes = await clickTool.execute("tc-click", { x: 500, y: 500 });
		expect(clickRes).toBeDefined();
		expect(clickRes.details?.error).not.toBe("no-daemon");

		const typeRes = await typeTool.execute("tc-type", { text: "hello aery" });
		expect(typeRes).toBeDefined();
		expect(typeRes.details?.error).not.toBe("no-daemon");
	});
});
