import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type Api, completeSimple, isKnownVisionModel, type Message, type Model, type TextContent } from "@aryee337/aery-ai";
import type { AgentMessage } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { ocrFrame } from "../tools/screen-ocr";
import { compressVisionImage } from "./image-resize";

const PREFERRED_VISION_PROVIDERS = ["google-antigravity", "google", "anthropic", "openai", "openai-codex"];

/**
 * Persist an attached or pasted base64 image to `<agentDir>/pasted-images/`
 * so tools like `inspect_image` can inspect it even when the primary chat
 * model is text-only.
 */
export function savePastedImageToDisk(
	image: { data: string; mimeType?: string },
	agentDir: string = getAgentDir(),
): string | undefined {
	if (!image.data) return undefined;
	try {
		const buf = Buffer.from(image.data, "base64");
		if (buf.length === 0) return undefined;
		const hash = createHash("sha1").update(buf).digest("hex").slice(0, 12);
		const mime = (image.mimeType ?? "image/png").toLowerCase();
		const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : mime.includes("gif") ? "gif" : "png";
		const dir = path.join(agentDir, "pasted-images");
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const filePath = path.join(dir, `img-${hash}.${ext}`);
		if (!fs.existsSync(filePath)) {
			fs.writeFileSync(filePath, buf, { mode: 0o600 });
		}
		return filePath;
	} catch {
		return undefined;
	}
}

/**
 * Dynamically check whether a model supports vision input, upgrading `model.input`
 * in-place if `isKnownVisionModel` recognizes it.
 */
export function ensureModelVisionCapability(model: Model<Api> | undefined): boolean {
	if (!model) return false;
	const input = model.input ?? [];
	if (input.includes("image")) return true;
	if (isKnownVisionModel(model.id, model.name)) {
		model.input = [...input, "image"];
		return true;
	}
	return false;
}

export interface VisionConvertToLlmOptions {
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;
	getActiveModel: () => Model<Api> | undefined;
	getBlockImages: () => boolean;
	getVisionRoleValue?: () => string | undefined;
	getAvailableModels?: () => Model<Api>[];
	getAllowedModels?: () => Model<Api>[];
	settings?: Settings;
	modelRegistry?: ModelRegistry;
	providerSessionId?: string;
	agentDir?: string;
	completeImpl?: typeof completeSimple;
	ocrImpl?: typeof ocrFrame;
}

async function resolveVisionBridgeCandidate(
	options: VisionConvertToLlmOptions,
): Promise<{ model: Model<Api>; apiKey: string } | null> {
	const registry = options.modelRegistry;
	if (!registry) return null;

	const available = options.getAvailableModels?.() ?? registry.getAvailable();
	const allowed = options.getAllowedModels?.() ?? available;
	const candidates: Model<Api>[] = [];

	const roleVal = options.getVisionRoleValue?.();
	if (roleVal && options.settings) {
		const resolved = resolveModelRoleValue(roleVal, allowed, {
			settings: options.settings,
			modelRegistry: registry,
		});
		if (resolved.model && ensureModelVisionCapability(resolved.model)) {
			candidates.push(resolved.model);
		}
	}

	const visionCapable = available.filter(m => ensureModelVisionCapability(m));
	visionCapable.sort((a, b) => {
		const ai = PREFERRED_VISION_PROVIDERS.indexOf(a.provider);
		const bi = PREFERRED_VISION_PROVIDERS.indexOf(b.provider);
		const ar = ai === -1 ? PREFERRED_VISION_PROVIDERS.length : ai;
		const br = bi === -1 ? PREFERRED_VISION_PROVIDERS.length : bi;
		return ar - br;
	});
	for (const m of visionCapable) {
		if (!candidates.some(c => c.provider === m.provider && c.id === m.id)) {
			candidates.push(m);
		}
	}

	for (const candidate of candidates) {
		try {
			const key = await registry.getApiKey(candidate, options.providerSessionId);
			if (key) {
				return { model: candidate, apiKey: key };
			}
		} catch {
			// Try next vision candidate
		}
	}
	return null;
}

/**
 * Create the central `convertToLlm` image-vision wrapper:
 * - Re-evaluates active model vision capability dynamically every turn.
 * - For vision models (`!blockImages`), passes raw `ImageContent` pixels straight through.
 * - For text-only models, persists pasted images to disk and bridges through an
 *   available vision model before falling back to local Tesseract OCR.
 */
export function createVisionConvertToLlm(
	options: VisionConvertToLlmOptions,
): (messages: AgentMessage[]) => Promise<Message[]> {
	const imageTextCache = new Map<string, string>();
	const complete = options.completeImpl ?? completeSimple;
	const runOcr = options.ocrImpl ?? ocrFrame;

	const describeImageForTextModel = async (image: { data: string; mimeType?: string }): Promise<string | null> => {
		if (!image.data) return null;
		const cacheKey = image.data.length > 256 ? `${image.data.length}:${image.data.slice(0, 128)}` : image.data;
		const cached = imageTextCache.get(cacheKey);
		if (cached !== undefined) return cached;

		const savedPath = savePastedImageToDisk(image, options.agentDir);
		const bridge = await resolveVisionBridgeCandidate(options).catch(() => null);
		if (bridge) {
			try {
				const resized = await compressVisionImage({
					type: "image",
					data: image.data,
					mimeType: image.mimeType ?? "image/png",
				});
				const response = await complete(
					bridge.model,
					{
						systemPrompt: [
							"Transcribe all visible text verbatim and concisely describe layout, tables, checkboxes, diagrams, and key visual details so a text-only assistant has complete fidelity.",
						],
						messages: [
							{
								role: "user",
								content: [
									{ type: "image", data: resized.data, mimeType: resized.mimeType },
									{ type: "text", text: "Extract all visible text verbatim and describe key visual details." },
								],
								timestamp: Date.now(),
							},
						],
					},
					{ apiKey: bridge.apiKey, signal: AbortSignal.timeout(25_000) },
				);
				const visionText = response.content
					.filter((c): c is TextContent => c.type === "text")
					.map(c => c.text)
					.join("\n")
					.trim();
				if (visionText) {
					const header = `[Image analyzed by ${bridge.model.provider}/${bridge.model.id}${savedPath ? ` | saved: ${savedPath}` : ""}]`;
					const full = `${header}\n${visionText}`;
					imageTextCache.set(cacheKey, full);
					return full;
				}
			} catch {
				// Vision bridge failed; fall through to local Tesseract OCR
			}
		}

		try {
			const buf = Buffer.from(image.data, "base64");
			const ocr = await runOcr(buf);
			const header = `[Image OCR fallback${savedPath ? ` | saved: ${savedPath} - use inspect_image for full visual reading` : ""}]`;
			const full = `${header}\n${ocr.text || "Unreadable image."}`;
			imageTextCache.set(cacheKey, full);
			return full;
		} catch {
			return savedPath
				? `Unreadable image (saved to ${savedPath} - use inspect_image to analyze it with a vision model).`
				: null;
		}
	};

	return async (messages: AgentMessage[]): Promise<Message[]> => {
		const converted = await options.convertToLlm(messages);
		const blockImages = options.getBlockImages();
		const modelSupportsImages = ensureModelVisionCapability(options.getActiveModel());
		if (modelSupportsImages && !blockImages) {
			return converted;
		}

		return Promise.all(
			converted.map(async msg => {
				if (msg.role !== "user" && msg.role !== "toolResult") return msg;
				const content = msg.content;
				if (!Array.isArray(content)) return msg;
				if (!content.some(c => c.type === "image")) return msg;

				const resolved = await Promise.all(
					content.map(async c => {
						if (c.type !== "image") return [c];
						const replacement = blockImages
							? "Image reading is disabled."
							: ((await describeImageForTextModel(c)) ?? "Unreadable image.");
						return [{ type: "text" as const, text: replacement, hidden: true }];
					}),
				);

				const filteredContent = resolved.flat().filter((c, i, arr) => {
					if (!(c.type === "text" && c.text === "Image reading is disabled." && i > 0)) return true;
					const prev = arr[i - 1];
					return !(prev.type === "text" && prev.text === "Image reading is disabled.");
				});
				return { ...msg, content: filteredContent } as Message;
			}),
		);
	};
}
