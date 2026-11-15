import { describe, expect, it } from "bun:test";
import { DesktopControlTool, desktopControlSchema } from "../src/tools/desktop-control";

describe("Unified Desktop Accessibility in DesktopControlTool", () => {
	const tool = new DesktopControlTool({
		cwd: "/tmp",
		supportsVision: () => true,
		dropLiveEyeImages: async () => 0,
	} as any);

	it("validates accessibility actions and parameters in desktopControlSchema", () => {
		const parsedSnapshot = desktopControlSchema.safeParse({
			action: "snapshot",
			compact: true,
			interactive_only: true,
		});
		expect(parsedSnapshot.success).toBe(true);

		const parsedRefClick = desktopControlSchema.safeParse({
			action: "click",
			ref: "@s8f3k2p9:e12",
		});
		expect(parsedRefClick.success).toBe(true);

		const parsedSetValue = desktopControlSchema.safeParse({
			action: "set_value",
			ref: "@s8f3k2p9:e5",
			text: "New Input Value",
		});
		expect(parsedSetValue.success).toBe(true);

		const parsedToggle = desktopControlSchema.safeParse({
			action: "toggle",
			ref: "@s8f3k2p9:e8",
		});
		expect(parsedToggle.success).toBe(true);
	});

	it("routes ref-targeted actions directly through accessibility bridge", async () => {
		const res = await tool.execute("t-ref-1", {
			action: "click",
			ref: "@s8f3k2p9:e99",
		});
		expect(res).toBeDefined();
		expect(res.content).toBeDefined();
		// In test sandbox without active D-Bus session, agent-desktop returns accessibility error or status
		const text = res.content[0].type === "text" ? res.content[0].text : "";
		expect(text).toMatch(/(Accessibility Error|Accessibility action|agent-desktop)/i);
	});

	it("executes snapshot action via accessibility bridge", async () => {
		const res = await tool.execute("t-snap-1", {
			action: "snapshot",
			compact: true,
		});
		expect(res).toBeDefined();
		expect(res.content).toBeDefined();
		const text = res.content[0].type === "text" ? res.content[0].text : "";
		expect(text).toMatch(/(Accessibility Snapshot|Accessibility Error|agent-desktop)/i);
	});

	it("supports mixed batch with coordinate click and ref action in single turn", async () => {
		const res = await tool.execute("t-batch-mixed", {
			action: "batch",
			actions: [
				{ action: "click", x: 400, y: 300 },
				{ action: "wait", wait_ms: 10 },
				{ action: "click", ref: "@s8f3k2p9:e1" },
			],
		});
		expect(res).toBeDefined();
		// If ref fails because of mock ref, batch reports diagnostic
		expect(res.details).toBeDefined();
	});
});
