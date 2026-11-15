import { describe, expect, it } from "bun:test";
import { resolveSemanticTarget } from "../src/desktop/grounding";

describe("Semantic Grounding Engine", () => {
	const mockOcrWords = [
		{ text: "Submit", x: 100, y: 50, width: 60, height: 20 },
		{ text: "Cancel", x: 200, y: 50, width: 50, height: 20 },
		{ text: "Username:", x: 50, y: 100, width: 80, height: 20 },
	];

	const mockAccessibilityNodes = [
		{ name: "Search or enter address", role: "entry", x: 300, y: 40, width: 400, height: 32 },
		{ name: "Reload", role: "push-button", x: 70, y: 40, width: 28, height: 28 },
	];

	it("resolves target by exact OCR word boundary", () => {
		const target = resolveSemanticTarget("Submit", { ocrWords: mockOcrWords });
		expect(target).not.toBeNull();
		expect(target?.source).toBe("ocr");
		expect(target?.centerX).toBe(130);
		expect(target?.centerY).toBe(60);
	});

	it("resolves target case-insensitively", () => {
		const target = resolveSemanticTarget("cancel", { ocrWords: mockOcrWords });
		expect(target).not.toBeNull();
		expect(target?.centerX).toBe(225);
		expect(target?.centerY).toBe(60);
	});

	it("resolves target via accessibility tree node", () => {
		const target = resolveSemanticTarget("Search", { accessibilityNodes: mockAccessibilityNodes });
		expect(target).not.toBeNull();
		expect(target?.source).toBe("accessibility");
		expect(target?.centerX).toBe(500);
		expect(target?.centerY).toBe(56);
	});

	it("returns null when no matching element is found", () => {
		const target = resolveSemanticTarget("NonexistentButton", {
			ocrWords: mockOcrWords,
			accessibilityNodes: mockAccessibilityNodes,
		});
		expect(target).toBeNull();
	});
});
