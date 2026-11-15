import { describe, expect, it } from "bun:test";
import { resolveTargetCoordinates } from "../src/desktop/coordinates";

describe("Coordinate Math Engine", () => {
	const mockFrame = { width: 1920, height: 1080 };
	const mockWindowOffset = { x: 300, y: 150 };

	it("scales normalized 0..1000 coordinates to physical screen coordinates", () => {
		const coords = resolveTargetCoordinates(
			{ x: 500, y: 500, coordinate_system: "normalized_1000" },
			mockFrame,
		);
		expect(coords.physX).toBe(960);
		expect(coords.physY).toBe(540);
	});

	it("correctly offsets window-relative coordinates to global compositor coordinates", () => {
		const coords = resolveTargetCoordinates(
			{ x: 100, y: 50, coordinate_system: "frame" },
			mockFrame,
			mockWindowOffset,
		);
		expect(coords.physX).toBe(400);
		expect(coords.physY).toBe(200);
	});

	it("auto-detects normalized 0..1000 coordinates when coordinate_system is omitted", () => {
		const coords = resolveTargetCoordinates(
			{ x: 250, y: 750 },
			mockFrame,
		);
		expect(coords.physX).toBe(480);
		expect(coords.physY).toBe(810);
	});

	it("preserves exact physical coordinates when coordinate_system is 'physical'", () => {
		const coords = resolveTargetCoordinates(
			{ x: 640, y: 480, coordinate_system: "physical" },
			mockFrame,
		);
		expect(coords.physX).toBe(640);
		expect(coords.physY).toBe(480);
	});

	it("clamps coordinates safely within frame boundaries", () => {
		const coords = resolveTargetCoordinates(
			{ x: 1200, y: -50, coordinate_system: "normalized_1000" },
			mockFrame,
		);
		expect(coords.physX).toBe(1920);
		expect(coords.physY).toBe(0);
	});
});
