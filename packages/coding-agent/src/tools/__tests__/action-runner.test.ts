import { describe, expect, test } from "bun:test";
import { normalizeBatchStep } from "../desktop-control";

describe("normalizeBatchStep (pure helper for streamlined action runner)", () => {
	test("maps shorthand action aliases to canonical actions", () => {
		expect(normalizeBatchStep({ action: "focus", window: "Brave" }, false).action).toBe("focus_window");
		expect(normalizeBatchStep({ action: "click", x: 100, y: 200 }, false).action).toBe("live_click");
		expect(normalizeBatchStep({ action: "type", text: "hello" }, false).action).toBe("live_type");
		expect(normalizeBatchStep({ action: "key", key: "Return" }, false).action).toBe("live_key");
		expect(normalizeBatchStep({ action: "press", key: "Escape" }, false).action).toBe("live_key");
		expect(normalizeBatchStep({ action: "hotkey", key: "ctrl+c" }, false).action).toBe("live_key");
		expect(normalizeBatchStep({ action: "scroll", direction: "down" }, false).action).toBe("live_scroll");
		expect(normalizeBatchStep({ action: "move", x: 50, y: 50 }, false).action).toBe("live_move");
		expect(normalizeBatchStep({ action: "drag", from_x: 10, from_y: 10, to_x: 20, to_y: 20 }, false).action).toBe(
			"live_drag",
		);
	});

	test("normalizes target window aliases to 'query'", () => {
		expect(normalizeBatchStep({ action: "focus", window: "Brave Browser" }, false).query).toBe("Brave Browser");
		expect(normalizeBatchStep({ action: "focus_window", target: "Kitty" }, false).query).toBe("Kitty");
		expect(normalizeBatchStep({ action: "focus", app: "Code" }, false).query).toBe("Code");
		expect(normalizeBatchStep({ action: "focus", title: "Portal" }, false).query).toBe("Portal");
	});

	test("normalizes typing and key fields between text/key and keys", () => {
		const typeStep = normalizeBatchStep({ action: "type", text: "abc" }, false);
		expect(typeStep.keys).toBe("abc");
		expect(typeStep.text).toBe("abc");

		const keyStep = normalizeBatchStep({ action: "key", key: "Return" }, false);
		expect(keyStep.keys).toBe("Return");
		expect(keyStep.key).toBe("Return");
	});

	test("applies fast mode defaults by default", () => {
		const step = normalizeBatchStep({ action: "click", x: 100, y: 100 }, false, true);
		expect(step.fast).toBe(true);
		expect(step.instant).toBe(true);
	});

	test("defers verification to the last step when batchVerify is true", () => {
		const step1 = normalizeBatchStep({ action: "click", x: 10, y: 10 }, false, true, true);
		const step2 = normalizeBatchStep({ action: "click", x: 20, y: 20 }, false, true, true);
		const lastStep = normalizeBatchStep({ action: "click", x: 30, y: 30 }, true, true, true);

		expect(step1.verify).toBe(false);
		expect(step2.verify).toBe(false);
		expect(lastStep.verify).toBe(true);
	});

	test("respects explicit verify overrides on individual steps", () => {
		const explicitVerify = normalizeBatchStep({ action: "click", x: 10, y: 10, verify: true }, false, true, false);
		const explicitNoVerify = normalizeBatchStep({ action: "click", x: 30, y: 30, verify: false }, true, true, true);

		expect(explicitVerify.verify).toBe(true);
		expect(explicitNoVerify.verify).toBe(false);
	});
});
