import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model, UserMessage } from "@aryee337/aery-ai";
import { createVisionConvertToLlm } from "@aryee337/aery/utils/vision-bridge";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

function makeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "meta/muse-ember-1.1:free",
		name: "Muse Ember",
		api: "openai-completions",
		provider: "kilo",
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		...overrides,
	};
}

function makeImageUserMessage(): UserMessage {
	return {
		role: "user",
		content: [
			{ type: "text", text: "What does this image say?" },
			{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
		],
		timestamp: Date.now(),
	};
}

describe("createVisionConvertToLlm (AGY-parity pasted image pipeline)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-vision-bridge-test-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("dynamically passes raw image pixels after switching from text-only to vision model mid-session", async () => {
		let currentModel = makeModel();
		const visionModel = makeModel({ id: "gemini-4-hydrogen-medium", provider: "google-antigravity", input: ["text", "image"] });
		let ocrCalled = 0;

		const convert = createVisionConvertToLlm({
			convertToLlm: msgs => msgs as any,
			getActiveModel: () => currentModel,
			getBlockImages: () => false,
			agentDir: tmpDir,
			ocrImpl: async () => {
				ocrCalled += 1;
				return { text: "ocr text", words: [], frameW: 1, frameH: 1 } as any;
			},
		});

		// Turn 1: text-only model falls back cleanly and saves image to disk
		const out1 = await convert([makeImageUserMessage()]);
		expect(ocrCalled).toBe(1);
		const content1 = out1[0]!.content as Array<{ type: string; text?: string }>;
		expect(content1.some(b => b.type === "image")).toBe(false);
		expect(content1.some(b => b.type === "text" && b.text?.includes("pasted-images"))).toBe(true);

		// Switch model mid-session to vision-capable model
		currentModel = visionModel;

		// Turn 2: dynamic check passes raw ImageContent through without stripping
		const out2 = await convert([makeImageUserMessage()]);
		const content2 = out2[0]!.content as Array<{ type: string; data?: string }>;
		expect(content2.some(b => b.type === "image" && b.data === TINY_PNG_BASE64)).toBe(true);
		expect(ocrCalled).toBe(1);
	});

	it("dynamically upgrades known modern vision models registered as text-only", async () => {
		const misconfiguredVl = makeModel({
			id: "nvidia/nemotron-3.5-super-vl:free",
			input: ["text"],
		});
		const convert = createVisionConvertToLlm({
			convertToLlm: msgs => msgs as any,
			getActiveModel: () => misconfiguredVl,
			getBlockImages: () => false,
			agentDir: tmpDir,
		});

		const out = await convert([makeImageUserMessage()]);
		expect(misconfiguredVl.input).toContain("image");
		const content = out[0]!.content as Array<{ type: string }>;
		expect(content.some(b => b.type === "image")).toBe(true);
	});

	it("bridges text-only model images through an available vision model before Tesseract fallback", async () => {
		const textModel = makeModel();
		const bridgeVisionModel = makeModel({
			id: "gemini-4-hydrogen-medium",
			name: "Gemini 4 Hydrogen",
			provider: "google-antigravity",
			input: ["text", "image"],
		});
		let ocrCalled = 0;
		let bridgeCalls = 0;

		const convert = createVisionConvertToLlm({
			convertToLlm: msgs => msgs as any,
			getActiveModel: () => textModel,
			getBlockImages: () => false,
			getAvailableModels: () => [textModel, bridgeVisionModel],
			modelRegistry: {
				getAvailable: () => [textModel, bridgeVisionModel],
				getApiKey: async (m: Model<Api>) => (m.id === bridgeVisionModel.id ? "test-api-key" : undefined),
			} as any,
			agentDir: tmpDir,
			completeImpl: (async () => {
				bridgeCalls += 1;
				return {
					content: [{ type: "text", text: "Full form text: 1. Name, 2. Contribution schedules must be submitted by Friday." }],
				} as any;
			}) as any,
			ocrImpl: async () => {
				ocrCalled += 1;
				return { text: "partial tesseract", words: [], frameW: 1, frameH: 1 } as any;
			},
		});

		const out = await convert([makeImageUserMessage()]);
		expect(bridgeCalls).toBe(1);
		expect(ocrCalled).toBe(0);
		const content = out[0]!.content as Array<{ type: string; text?: string }>;
		const textBlock = content.find(b => b.type === "text" && b.text?.includes("Image analyzed by google-antigravity/gemini-4-hydrogen-medium"));
		expect(textBlock).toBeDefined();
		expect(textBlock!.text).toContain("Contribution schedules must be submitted by Friday");
		expect(textBlock!.text).toContain("pasted-images");

		const pastedDir = path.join(tmpDir, "pasted-images");
		expect(fs.readdirSync(pastedDir).length).toBe(1);
	});
});
