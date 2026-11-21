import { describe, expect, it } from "bun:test";
import {
	compressUiElements,
	computeSomStabilityHash,
	paintSetOfMarkJpeg,
	placeMarks,
	type RawUiElement,
} from "../src/desktop/set-of-mark";

// Minimal valid 1x1 PNG (zero external deps, works even in strict sandboxes)
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

describe("Set-of-Mark (SoM) visual grounding", () => {
	it("compresses UI elements, deduplicates overlapping boxes, and computes 0..1000 coords", () => {
		const raw: RawUiElement[] = [
			{
				role: "push_button",
				label: "Submit",
				box: { left: 900, top: 500, right: 1020, bottom: 580 },
				clickable: true,
				source: "atspi",
			},
			// Duplicate OCR box near the same center should be dropped in favor of AT-SPI
			{
				role: "text",
				label: "Submit",
				box: { left: 905, top: 505, right: 1015, bottom: 575 },
				clickable: true,
				source: "ocr",
			},
			{
				role: "entry",
				label: "Search",
				box: { left: 100, top: 60, right: 500, bottom: 100 },
				clickable: true,
				editable: true,
				source: "atspi",
			},
		];

		const screen = compressUiElements(raw, 1920, 1080);
		expect(screen.ordered.length).toBe(2);
		expect(screen.ordered[0]?.label).toBe("Search");
		expect(screen.ordered[0]?.editable).toBe(true);
		expect(screen.ordered[1]?.label).toBe("Submit");
		expect(screen.ordered[1]?.normX).toBe(500);
		expect(screen.ordered[1]?.normY).toBe(500);
		expect(screen.text).toContain('[1] entry "Search" clickable editable');
		expect(screen.text).toContain('[2] push_button "Submit" clickable (500,500)');
	});

	it("places corner mark tags without overlapping adjacent boxes", () => {
		const raw: RawUiElement[] = [
			{ role: "button", label: "A", box: { left: 100, top: 100, right: 180, bottom: 140 }, source: "atspi" },
			{ role: "button", label: "B", box: { left: 105, top: 105, right: 185, bottom: 145 }, source: "atspi" },
		];
		const screen = compressUiElements(raw, 1920, 1080);
		// Ensure both survive if centers > 14px apart; test direct placeMarks with 2 close boxes
		const marks = placeMarks(
			[
				{
					index: 1,
					role: "button",
					label: "A",
					box: { left: 100, top: 100, right: 200, bottom: 160 },
					centerX: 150,
					centerY: 130,
					normX: 78,
					normY: 120,
					clickable: true,
					editable: false,
					scrollable: false,
					focused: false,
					source: "atspi",
				},
				{
					index: 2,
					role: "button",
					label: "B",
					box: { left: 102, top: 102, right: 202, bottom: 162 },
					centerX: 152,
					centerY: 132,
					normX: 79,
					normY: 122,
					clickable: true,
					editable: false,
					scrollable: false,
					focused: false,
					source: "atspi",
				},
			],
			1920,
			1080,
			1280,
			720,
		);
		expect(marks.length).toBe(2);
		// Second mark must choose a different corner than the first mark
		expect(marks[0]!.tag.left !== marks[1]!.tag.left || marks[0]!.tag.top !== marks[1]!.tag.top).toBe(true);
		expect(screen.stabilityHash).toBeGreaterThan(0);
	});

	it("keeps stabilityHash invariant when only digits change (clock/price ticks)", () => {
		const mk = (label: string) =>
			compressUiElements(
				[{ role: "text", label, box: { left: 50, top: 50, right: 200, bottom: 90 }, source: "atspi" }],
				1920,
				1080,
			);
		const s1 = mk("12:34 PM");
		const s2 = mk("12:35 PM");
		expect(computeSomStabilityHash(s1.ordered, "Clock 12:34")).toBe(
			computeSomStabilityHash(s2.ordered, "Clock 12:35"),
		);
	});

	it("paints Set-of-Mark badges onto a real PNG and returns valid JPEG bytes (0xFF 0xD8)", async () => {
		const screen = compressUiElements(
			[
				{ role: "button", label: "Open", box: { left: 80, top: 80, right: 240, bottom: 140 }, source: "atspi" },
				{ role: "entry", label: "URL", box: { left: 300, top: 80, right: 600, bottom: 140 }, source: "atspi" },
			],
			640,
			360,
		);
		const jpeg = await paintSetOfMarkJpeg(TINY_PNG, screen, 640, 360, 75);
		expect(jpeg.length).toBeGreaterThan(100);
		expect(jpeg[0]).toBe(0xff);
		expect(jpeg[1]).toBe(0xd8);
	});
});
