import { describe, expect, it } from "bun:test";
import { executeBatch, type BatchStep } from "../src/desktop/batch-runner";

describe("Desktop Batch Runner", () => {
	it("executes a sequence of actions in order in a single turn", async () => {
		const executed: string[] = [];
		const mockDriver = {
			name: "mock-driver",
			platform: "linux" as const,
			focusWindow: async (target: string) => {
				executed.push(`focus:${target}`);
				return { ok: true };
			},
			click: async (x: number, y: number) => {
				executed.push(`click:${x},${y}`);
				return { ok: true };
			},
			typeText: async (text: string, options?: any) => {
				executed.push(`type:${text}${options?.pressEnter ? "+enter" : ""}`);
				return { ok: true };
			},
			pressKey: async (key: string) => {
				executed.push(`key:${key}`);
				return { ok: true };
			},
		};

		const steps: BatchStep[] = [
			{ action: "focus_window", target: "Terminal" },
			{ action: "click_at", x: 100, y: 100 },
			{ action: "type_text", text: "git status", press_enter: true },
			{ action: "press_key", key: "Return" },
		];

		const res = await executeBatch(steps, mockDriver, { width: 1920, height: 1080 });

		expect(res.ok).toBe(true);
		expect(res.stepsCompleted).toBe(4);
		expect(res.stepsTotal).toBe(4);
		expect(executed).toEqual([
			"focus:Terminal",
			"click:192,108", // 100, 100 in 0..1000 scaled to 1920x1080
			"type:git status+enter",
			"key:Return",
		]);
	});

	it("halts immediately on first failing step and reports diagnostic", async () => {
		const executed: string[] = [];
		const mockDriver = {
			name: "mock-driver",
			platform: "linux" as const,
			focusWindow: async (target: string) => {
				executed.push(`focus:${target}`);
				return { ok: true };
			},
			click: async (_x: number, _y: number) => {
				return { ok: false, error: "window vanished" };
			},
			typeText: async (text: string) => {
				executed.push(`type:${text}`);
				return { ok: true };
			},
		};

		const steps: BatchStep[] = [
			{ action: "focus_window", target: "Editor" },
			{ action: "click_at", x: 200, y: 200 },
			{ action: "type_text", text: "should not be called" },
		];

		const res = await executeBatch(steps, mockDriver, { width: 1920, height: 1080 });

		expect(res.ok).toBe(false);
		expect(res.stepsCompleted).toBe(1);
		expect(res.failedStepIndex).toBe(1);
		expect(res.error).toContain("window vanished");
		expect(executed).toEqual(["focus:Editor"]);
	});

	it("validates steps upfront and rejects invalid action without executing any step", async () => {
		const executed: string[] = [];
		const mockDriver = {
			name: "mock-driver",
			platform: "linux" as const,
			focusWindow: async (target: string) => {
				executed.push(`focus:${target}`);
				return { ok: true };
			},
		};

		const steps: any[] = [
			{ action: "focus_window", target: "Editor" },
			{ action: "nonexistent_bad_action" },
		];

		const res = await executeBatch(steps, mockDriver as any, { width: 1920, height: 1080 });

		expect(res.ok).toBe(false);
		expect(res.stepsCompleted).toBe(0);
		expect(res.failedStepIndex).toBe(1);
		expect(res.error).toContain("Unsupported batch action");
		expect(executed.length).toBe(0);
	});
});
