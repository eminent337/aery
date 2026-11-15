import { describe, expect, it } from "bun:test";
import { type AtspiElement, atspiElementsToClickTargets } from "../../src/tools/atspi-bridge";

describe("atspi-bridge", () => {
	it("converts AT-SPI elements to frame-relative click targets", () => {
		const elements: AtspiElement[] = [
			{ name: "Workspace 1", role: "button", x: 864, y: 17, w: 32, h: 26 },
			{ name: "Workspace 2", role: "button", x: 896, y: 17, w: 32, h: 26 },
		];

		const targets = atspiElementsToClickTargets(elements, { x: 800, y: 10 });
		expect(targets).toHaveLength(2);
		expect(targets[0]?.text).toBe("Workspace 1");
		expect(targets[0]?.x).toBe(64); // 864 - 800
		expect(targets[0]?.y).toBe(7); // 17 - 10
		expect(targets[0]?.source).toBe("atspi");
	});

	it("filters out elements that lie outside the frame origin", () => {
		const elements: AtspiElement[] = [
			{ name: "Hidden Button", role: "button", x: 10, y: 10, w: 50, h: 20 },
			{ name: "Visible Button", role: "button", x: 150, y: 150, w: 50, h: 20 },
		];

		const targets = atspiElementsToClickTargets(elements, { x: 100, y: 100 });
		expect(targets).toHaveLength(1);
		expect(targets[0]?.text).toBe("Visible Button");
		expect(targets[0]?.x).toBe(50);
		expect(targets[0]?.y).toBe(50);
	});
});
