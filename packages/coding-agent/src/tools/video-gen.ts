import * as os from "node:os";
import * as path from "node:path";
import { $env, $envpos, ptree, Snowflake, untilAborted } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import { isAuthenticated, type ModelRegistry } from "../config/model-registry";
import type { CustomTool } from "../extensibility/custom-tools/types";
import {
	COLAB_VIDEO_MODELS,
	DEFAULT_COLAB_VIDEO_MODEL,
	isColabVideoAvailable,
	runColabVideoGeneration,
} from "./colab-video";

/**
 * Video generation tool. Mirrors `image-gen.ts` but targets async queue
 * providers: submit a render job, poll status until finished, download the
 * MP4. Two providers:
 *
 * - agnes (default when available): the Agnes gateway exposes free video
 *   models (agnes-video-2.5-flash etc.) behind a Sora-style jobs API,
 *   live-verified: POST {baseUrl}/videos {model, prompt, mode: "text",
 *   seconds?} -> {id}; GET {baseUrl}/videos/{id} -> status in_progress|
 *   completed with progress and metadata.url. Uses the same API key as the
 *   chat/image custom provider, so no extra setup is needed.
 * - fal: POST https://queue.fal.run/{model} with "Key <FAL_KEY>" auth, GET
 *   status_url until status OK, GET response_url, download the video URL.
 */

const VIDEO_SUBMIT_TIMEOUT_MS = 60_000;
function getVideoPollIntervalMs(): number {
	return $envpos("AERY_VIDEO_POLL_INTERVAL_MS", 10_000);
}
const VIDEO_MAX_WAIT_MS = 15 * 60 * 1000;
const VIDEO_MAX_TRANSIENT_STATUS_ERRORS = 5;
const VIDEO_MAX_SUBMIT_RETRIES = 3;
const VIDEO_SUBMIT_RETRY_DELAY_MS = 2_000;
const VIDEO_DOWNLOAD_TIMEOUT_MS = 3 * 60_000;

const FAL_QUEUE_BASE_URL = "https://queue.fal.run";
const DEFAULT_FAL_VIDEO_MODEL = "fal-ai/wan-t2v";
const DEFAULT_AGNES_VIDEO_MODEL = "agnes-video-2.5-flash";

const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const GOOGLE_VEO_MODELS = [
	"veo-3.1-fast-generate-preview",
	"veo-3.1-generate-preview",
	"veo-2.0-generate-001",
] as const;
const DEFAULT_GOOGLE_VIDEO_MODEL = GOOGLE_VEO_MODELS[0];

const POLLINATIONS_VIDEO_BASE_URL = "https://gen.pollinations.ai";
const POLLINATIONS_VIDEO_MODELS = [
	"lightricks/ltx-2.5-fast",
	"meta/muse-video-2",
	"alibaba/happywan",
	"bytedance/seedance-2.5-flash",
	"google/veo-3.1-fast",
] as const;
const DEFAULT_POLLINATIONS_VIDEO_MODEL = POLLINATIONS_VIDEO_MODELS[0];

const HF_ROUTER_VIDEO_BASE_URL = "https://router.huggingface.co/hf-inference/models";
const HF_VIDEO_MODELS = ["Wan-AI/Wan2.2-TI2V-5B", "Lightricks/LTX-Video"] as const;
const DEFAULT_HF_VIDEO_MODEL = HF_VIDEO_MODELS[0];

const AGNES_BASE_URL_MARKER = "agnes-ai.com";

const FAL_TERMINAL_STATUSES: Record<string, true> = { OK: true, COMPLETED: true, SUCCESS: true };
const AGNES_TERMINAL_STATUSES: Record<string, true> = { completed: true, succeeded: true };
const AGNES_FAILED_STATUSES: Record<string, true> = { failed: true, error: true, cancelled: true };

const VIDEO_DURATION_MIN = 3;
const VIDEO_DURATION_MAX = 15;

export type VideoProvider = "agnes" | "colab" | "google" | "pollinations" | "huggingface" | "fal";

const videoGenSchema = z
	.object({
		subject: z.string().describe("what the video should show"),
		action: z.string().describe("what happens / motion in the scene").optional(),
		scene: z.string().describe("location or environment").optional(),
		style: z.string().describe("visual style (e.g. cinematic, anime, documentary)").optional(),
		duration: z
			.number()
			.int()
			.min(VIDEO_DURATION_MIN)
			.max(VIDEO_DURATION_MAX)
			.describe(`video length in seconds (${VIDEO_DURATION_MIN}-${VIDEO_DURATION_MAX})`)
			.optional(),
		resolution: z
			.enum(["480P", "768P", "1080P", "2K"])
			.describe(
				"target resolution. Agnes renders 720P; other providers use their default. Omit for provider default.",
			)
			.optional(),
		ratio: z
			.enum(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"])
			.describe("aspect ratio. Omit for provider default (16:9).")
			.optional(),
		model: z
			.string()
			.describe(
				"provider-specific model id (e.g. 'agnes-video-2.5-flash', 'fal-ai/wan-t2v'). Optional; uses the provider default when omitted.",
			)
			.optional(),
		provider: z
			.enum(["auto", "agnes", "colab", "google", "pollinations", "huggingface", "fal"])
			.describe(
				"video provider to use. 'auto' or omitted prefers Agnes, then Google Colab GPU, Google Veo, Pollinations, Hugging Face, then fal.",
			)
			.optional(),
	})
	.strict();

export type VideoGenParams = z.infer<typeof videoGenSchema>;

export interface VideoGenToolDetails {
	provider: VideoProvider;
	model: string;
	videoCount: number;
	videoPaths: string[];
	videoUrls: string[];
	resolution?: string;
	durationSeconds?: number;
	error?: string;
}

function assembleVideoPrompt(params: VideoGenParams): string {
	const parts: string[] = [params.subject];
	if (params.action) parts.push(params.action);
	if (params.scene) parts.push(params.scene);
	if (params.style) parts.push(`Style: ${params.style}`);
	return `${parts.join(", ")}.`;
}

function findFalKey(): string | undefined {
	return Bun.env.FAL_KEY ?? $env.FAL_KEY ?? undefined;
}

async function findGoogleVideoKey(modelRegistry?: ModelRegistry): Promise<string | undefined> {
	const envKey = Bun.env.GEMINI_API_KEY ?? $env.GEMINI_API_KEY ?? Bun.env.GOOGLE_API_KEY ?? $env.GOOGLE_API_KEY;
	if (envKey) return envKey;
	if (!modelRegistry) return undefined;
	for (const id of ["google", "google-aistudio"]) {
		const stored = await modelRegistry.getApiKeyForProvider(id);
		if (isAuthenticated(stored) && typeof stored === "string") {
			return stored;
		}
	}
	return undefined;
}

async function findPollinationsVideoKey(modelRegistry?: ModelRegistry): Promise<string | undefined> {
	const envKey = Bun.env.POLLINATIONS_API_KEY ?? $env.POLLINATIONS_API_KEY;
	if (envKey) return envKey;
	const stored = await modelRegistry?.getApiKeyForProvider("pollinations");
	return isAuthenticated(stored) && typeof stored === "string" ? stored : undefined;
}

async function findHuggingFaceVideoKey(modelRegistry?: ModelRegistry): Promise<string | undefined> {
	const envKey =
		Bun.env.HF_TOKEN ??
		$env.HF_TOKEN ??
		Bun.env.HUGGINGFACE_API_KEY ??
		$env.HUGGINGFACE_API_KEY ??
		Bun.env.HUGGING_FACE_HUB_TOKEN ??
		$env.HUGGING_FACE_HUB_TOKEN;
	if (envKey) return envKey;
	const stored = await modelRegistry?.getApiKeyForProvider("huggingface");
	return isAuthenticated(stored) && typeof stored === "string" ? stored : undefined;
}

interface VideoCredentials {
	provider: VideoProvider;
	apiKey: string;
	model: string;
	baseUrl?: string;
}

/**
 * Resolve video credentials in priority order: Agnes, Google Veo, Pollinations,
 * Hugging Face Inference, then fal. Returns null when none is configured.
 */
async function findVideoCredentials(
	modelRegistry: ModelRegistry | undefined,
	preferred: VideoGenParams["provider"],
	sessionId?: string,
): Promise<VideoCredentials | null> {
	const isAuto = preferred === "auto" || preferred === undefined;
	if ((isAuto || preferred === "agnes") && modelRegistry) {
		const agnesModel = modelRegistry
			.getAll()
			.find(m => typeof m.baseUrl === "string" && m.baseUrl.includes(AGNES_BASE_URL_MARKER));
		if (agnesModel) {
			const apiKey = await modelRegistry.getApiKey(agnesModel, sessionId);
			if (isAuthenticated(apiKey) && typeof apiKey === "string") {
				return {
					provider: "agnes",
					apiKey,
					model: DEFAULT_AGNES_VIDEO_MODEL,
					baseUrl: agnesModel.baseUrl,
				};
			}
		}
	}

	if (isAuto || preferred === "colab") {
		if (isColabVideoAvailable()) {
			return { provider: "colab", apiKey: "colab-session", model: DEFAULT_COLAB_VIDEO_MODEL };
		}
	}

	if (isAuto || preferred === "google") {
		const googleKey = await findGoogleVideoKey(modelRegistry);
		if (googleKey) {
			return { provider: "google", apiKey: googleKey, model: DEFAULT_GOOGLE_VIDEO_MODEL };
		}
	}

	if (isAuto || preferred === "pollinations") {
		const pollinationsKey = await findPollinationsVideoKey(modelRegistry);
		if (pollinationsKey) {
			return { provider: "pollinations", apiKey: pollinationsKey, model: DEFAULT_POLLINATIONS_VIDEO_MODEL };
		}
	}

	if (isAuto || preferred === "huggingface") {
		const hfKey = await findHuggingFaceVideoKey(modelRegistry);
		if (hfKey) {
			return { provider: "huggingface", apiKey: hfKey, model: DEFAULT_HF_VIDEO_MODEL };
		}
	}

	if (isAuto || preferred === "fal") {
		const falKey = findFalKey();
		if (falKey) {
			return { provider: "fal", apiKey: falKey, model: DEFAULT_FAL_VIDEO_MODEL };
		}
	}

	return null;
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/**
 * Retry a transient submission failure (503 queue-full / 429 throttled) with
 * linear backoff, mirroring the status-poll transient-error tally. Non-transient
 * failures are rethrown immediately; after the last retry the caller's wrapper
 * produces the final "after N tries" error.
 */
async function retryTransientSubmit(attempt: number, error: Error, signal?: AbortSignal): Promise<void> {
	const status = /(^|[^0-9])(503|429)([^0-9]|$)/.exec(error.message)?.[2];
	if (!status) throw error;
	if (attempt >= VIDEO_MAX_SUBMIT_RETRIES) return;
	await untilAborted(signal, sleep(VIDEO_SUBMIT_RETRY_DELAY_MS * (attempt + 1)));
}

/** Return a short reason extracted from a submission error message. */
function submissionErrorDetail(error: unknown): string {
	const detail =
		error instanceof Error && error.message.startsWith("Video job submission failed")
			? error.message.replace("Video job submission failed", "").trim()
			: error instanceof Error
				? error.message
				: String(error);
	return detail || "unknown submission error";
}

// --- Agnes (Sora-style jobs API) ---

interface AgnesVideoSubmitResponse {
	id?: string;
	task_id?: string;
	video_id?: string;
	status?: string;
	error?: { message?: string };
	message?: string;
}

interface AgnesVideoStatusResponse {
	id?: string;
	status?: string;
	progress?: number;
	metadata?: { url?: string };
	error?: { message?: string };
	message?: string;
}

async function submitAgnesJob(
	credentials: VideoCredentials,
	params: VideoGenParams,
	signal?: AbortSignal,
): Promise<string> {
	const baseUrl = credentials.baseUrl?.replace(/\/+$/, "") ?? "";
	const modelId = String(params.model ?? credentials.model ?? "");
	const body: Record<string, unknown> = {
		model: modelId,
		prompt: assembleVideoPrompt(params),
		mode: "text",
	};
	if (params.duration !== undefined) {
		const clamped = Math.min(12, Math.max(4, Math.round(params.duration)));
		body.seconds = String(clamped);
	}
	if (params.ratio) {
		body.aspect_ratio = params.ratio;
	}
	if (/^agnes-video-3/i.test(modelId)) {
		body.size = "1080P";
	}
	const response = await fetch(`${baseUrl}/videos`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${credentials.apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal: ptree.combineSignals(signal, VIDEO_SUBMIT_TIMEOUT_MS),
	});
	const rawText = await response.text();
	let parsed: AgnesVideoSubmitResponse = {};
	try {
		parsed = JSON.parse(rawText) as AgnesVideoSubmitResponse;
	} catch {
		// Non-JSON error body — handled by the status check below.
	}
	if (!response.ok) {
		const detail = parsed.error?.message ?? parsed.message ?? rawText.slice(0, 300);
		throw new Error(`Video job submission failed (${response.status}): ${detail}`);
	}
	const jobId = parsed.id ?? parsed.task_id ?? parsed.video_id;
	if (!jobId) {
		throw new Error("Video job submission response missing a task id.");
	}
	return jobId;
}

async function pollAgnesStatus(
	credentials: VideoCredentials,
	jobId: string,
	signal?: AbortSignal,
): Promise<{ done: boolean; videoUrl?: string; error?: string; note?: string }> {
	const baseUrl = credentials.baseUrl?.replace(/\/+$/, "") ?? "";
	let response: Response;
	try {
		response = await fetch(`${baseUrl}/videos/${jobId}`, {
			headers: { Authorization: `Bearer ${credentials.apiKey}` },
			signal,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		return { done: false, error: error instanceof Error ? error.message : "status check failed" };
	}
	const rawText = await response.text();
	let parsed: AgnesVideoStatusResponse = {};
	try {
		parsed = JSON.parse(rawText) as AgnesVideoStatusResponse;
	} catch {
		parsed = {};
	}
	if (!response.ok) {
		const detail = parsed.error?.message ?? parsed.message ?? `status ${response.status}`;
		// 404 on a fresh job can be an eventual-consistency blip; treat as transient.
		if (response.status === 404) {
			return { done: false, note: "waiting for job registration" };
		}
		return { done: false, error: detail };
	}
	const status = (parsed.status ?? "").toLowerCase();
	if (AGNES_TERMINAL_STATUSES[status]) {
		const videoUrl = parsed.metadata?.url;
		if (!videoUrl) {
			return { done: true, error: "job completed but no video URL was returned" };
		}
		return { done: true, videoUrl };
	}
	if (AGNES_FAILED_STATUSES[status]) {
		const detail = parsed.error?.message ?? parsed.message ?? "render failed";
		return { done: true, error: detail };
	}
	const progress = typeof parsed.progress === "number" ? ` ${parsed.progress}%` : "";
	return { done: false, note: `${status || "in progress"}${progress}` };
}

// --- fal (queue API, mirrors fal-js client/queue.ts) ---

interface FalQueueSubmitResponse {
	request_id?: string;
	status_url?: string;
	response_url?: string;
	detail?: unknown;
}

interface FalQueueStatusResponse {
	status?: string;
	queue_position?: number;
	response_url?: string;
	detail?: unknown;
}

interface FalVideoResult {
	video?: { url?: string };
	videos?: Array<{ url?: string }>;
	url?: string;
}

async function submitFalJob(
	credentials: VideoCredentials,
	params: VideoGenParams,
	signal?: AbortSignal,
): Promise<{ statusUrl: string; responseUrl: string }> {
	const model = params.model ?? credentials.model;
	const body: Record<string, unknown> = { prompt: assembleVideoPrompt(params) };
	if (params.duration !== undefined) {
		body.duration = params.duration;
	}
	if (params.ratio) {
		body.aspect_ratio = params.ratio;
	}
	if (params.resolution) {
		body.resolution = params.resolution;
	}
	const response = await fetch(`${FAL_QUEUE_BASE_URL}/${model}`, {
		method: "POST",
		headers: {
			Authorization: `Key ${credentials.apiKey}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal: ptree.combineSignals(signal, VIDEO_SUBMIT_TIMEOUT_MS),
	});
	const rawText = await response.text();
	let parsed: FalQueueSubmitResponse = {};
	try {
		parsed = JSON.parse(rawText) as FalQueueSubmitResponse;
	} catch {
		// Non-JSON error body — handled by the status check below.
	}
	if (!response.ok) {
		const detail = typeof parsed.detail === "string" ? parsed.detail : rawText.slice(0, 300);
		throw new Error(`Video job submission failed (${response.status}): ${detail}`);
	}
	if (!parsed.status_url || !parsed.response_url) {
		throw new Error("Video job submission response missing status_url/response_url.");
	}
	return { statusUrl: parsed.status_url, responseUrl: parsed.response_url };
}

function cancelFalJob(apiKey: string, statusUrl: string): void {
	const requestUrl = statusUrl.replace(/\/status$/, "");
	void fetch(requestUrl, {
		method: "DELETE",
		headers: { Authorization: `Key ${apiKey}` },
	}).catch(() => {
		// Fire-and-forget: nothing useful to do if cancellation fails.
	});
}

async function pollFalStatus(
	apiKey: string,
	statusUrl: string,
	signal?: AbortSignal,
): Promise<{ done: boolean; responseUrl?: string; error?: string; note?: string }> {
	let response: Response;
	try {
		response = await fetch(statusUrl, {
			headers: { Authorization: `Key ${apiKey}` },
			signal,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		return { done: false, error: error instanceof Error ? error.message : "status check failed" };
	}
	const rawText = await response.text();
	let parsed: FalQueueStatusResponse = {};
	try {
		parsed = JSON.parse(rawText) as FalQueueStatusResponse;
	} catch {
		parsed = {};
	}
	if (!response.ok) {
		return { done: false, error: `status ${response.status}` };
	}
	const status = (parsed.status ?? "").toUpperCase();
	if (FAL_TERMINAL_STATUSES[status]) {
		return { done: true, responseUrl: parsed.response_url };
	}
	if (status.includes("ERROR") || status.includes("FAILED")) {
		const detail = typeof parsed.detail === "string" ? parsed.detail : "render failed";
		return { done: true, error: detail };
	}
	const queued = parsed.queue_position !== undefined ? ` (queue position ${parsed.queue_position})` : "";
	return { done: false, note: status === "IN_PROGRESS" ? `rendering${queued}` : `in queue${queued}` };
}

async function fetchFalVideoUrl(apiKey: string, responseUrl: string, signal?: AbortSignal): Promise<string> {
	const response = await fetch(responseUrl, {
		headers: { Authorization: `Key ${apiKey}` },
		signal,
	});
	const rawText = await response.text();
	if (!response.ok) {
		throw new Error(`Video result fetch failed (${response.status}): ${rawText.slice(0, 200)}`);
	}
	let parsed: FalVideoResult;
	try {
		parsed = JSON.parse(rawText) as FalVideoResult;
	} catch {
		throw new Error("Video result was not valid JSON.");
	}
	const videoUrl = parsed.video?.url ?? parsed.videos?.find(v => v.url)?.url ?? parsed.url;
	if (!videoUrl) {
		throw new Error("Video result did not contain a video URL.");
	}
	return videoUrl;
}

// --- Google Veo (Gemini API long-running operations) ---

interface VeoOperationResponse {
	name?: string;
	done?: boolean;
	error?: { message?: string };
	response?: {
		generateVideoResponse?: {
			generatedSamples?: Array<{ video?: { uri?: string; bytesBase64Encoded?: string } }>;
		};
		videos?: Array<{ uri?: string; bytesBase64Encoded?: string }>;
	};
}

function normalizeVeoDurationSeconds(model: string, duration: number): number {
	if (/^veo-2/i.test(model)) {
		return Math.min(8, Math.max(5, Math.round(duration)));
	}
	if (duration <= 5) return 4;
	if (duration <= 7) return 6;
	return 8;
}

async function submitGoogleVeoJob(
	apiKey: string,
	model: string,
	params: VideoGenParams,
	signal?: AbortSignal,
): Promise<string> {
	const parameters: Record<string, unknown> = {};
	if (params.ratio === "16:9" || params.ratio === "9:16") {
		parameters.aspectRatio = params.ratio;
	}
	if (params.duration !== undefined) {
		parameters.durationSeconds = normalizeVeoDurationSeconds(model, params.duration);
	}
	if (params.resolution === "1080P") {
		parameters.resolution = "1080p";
	} else if (params.resolution === "768P") {
		parameters.resolution = "720p";
	}

	const response = await fetch(`${GEMINI_API_BASE_URL}/models/${encodeURIComponent(model)}:predictLongRunning`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-goog-api-key": apiKey,
		},
		body: JSON.stringify({
			instances: [{ prompt: assembleVideoPrompt(params) }],
			parameters,
		}),
		signal: ptree.combineSignals(signal, VIDEO_SUBMIT_TIMEOUT_MS),
	});
	const rawText = await response.text();
	let parsed: VeoOperationResponse & { error?: { message?: string } } = {};
	try {
		parsed = JSON.parse(rawText) as VeoOperationResponse;
	} catch {
		// Non-JSON error body handled below.
	}
	if (!response.ok) {
		const detail = parsed.error?.message ?? rawText.slice(0, 300);
		const billingHint =
			response.status === 403 || response.status === 404
				? " (Google Veo requires a billing-enabled Gemini API key)"
				: "";
		throw new Error(`Google Veo submission failed (${response.status}): ${detail}${billingHint}`);
	}
	if (!parsed.name) {
		throw new Error("Google Veo submission response missing operation name.");
	}
	return parsed.name;
}

async function pollGoogleVeoOperation(
	apiKey: string,
	operationName: string,
	signal?: AbortSignal,
): Promise<{ done: boolean; videoUri?: string; bytesBase64?: string; error?: string; note?: string }> {
	const cleanPath = operationName.replace(/^\/+/, "");
	let response: Response;
	try {
		response = await fetch(`${GEMINI_API_BASE_URL}/${cleanPath}`, {
			headers: { "x-goog-api-key": apiKey },
			signal,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		return { done: false, error: error instanceof Error ? error.message : "status check failed" };
	}
	const rawText = await response.text();
	let parsed: VeoOperationResponse = {};
	try {
		parsed = JSON.parse(rawText) as VeoOperationResponse;
	} catch {
		return { done: false, error: `invalid status JSON (${response.status})` };
	}
	if (!response.ok) {
		return { done: false, error: parsed.error?.message ?? `status ${response.status}` };
	}
	if (parsed.done) {
		if (parsed.error) {
			return { done: true, error: parsed.error.message ?? "Veo render failed" };
		}
		const sample = parsed.response?.generateVideoResponse?.generatedSamples?.[0]?.video ?? parsed.response?.videos?.[0];
		if (!sample?.uri && !sample?.bytesBase64Encoded) {
			return { done: true, error: "Veo operation completed with no video output" };
		}
		return { done: true, videoUri: sample.uri, bytesBase64: sample.bytesBase64Encoded };
	}
	return { done: false, note: "rendering on Google Veo…" };
}

// --- shared tail ---

async function downloadVideo(
	url: string,
	signal?: AbortSignal,
	headers?: Record<string, string>,
): Promise<Uint8Array> {
	const response = await fetch(url, {
		...(headers ? { headers } : {}),
		signal: ptree.combineSignals(signal, VIDEO_DOWNLOAD_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Video download failed (${response.status})`);
	}
	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.startsWith("image/")) {
		throw new Error("Provider returned an image instead of a video for this model.");
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.length === 0) {
		throw new Error("Video download returned no data.");
	}
	return bytes;
}

async function saveVideoToTemp(bytes: Uint8Array): Promise<string> {
	const filepath = path.join(os.tmpdir(), `aery-video-${Snowflake.next()}.mp4`);
	await Bun.write(filepath, bytes);
	return filepath;
}

function buildVideoSummary(
	provider: VideoProvider,
	model: string,
	videoPaths: string[],
	elapsedSeconds: number,
): string {
	return [
		`Model: ${model}`,
		`Rendered ${videoPaths.length} video(s) in ~${Math.round(elapsedSeconds)}s:`,
		...videoPaths.map(p => `  ${p}`),
	].join("\n");
}

export const videoGenTool: CustomTool<typeof videoGenSchema, VideoGenToolDetails> = {
	name: "generate_video",
	label: "GenerateVideo",
	loadMode: "discoverable" as const,
	summary: "Generate videos from text descriptions or images",
	strict: false,
	approval: "write",
	description: [
		"Generate a short video from a text description.",
		"",
		"Uses async queue providers: submits a render job, polls until it finishes",
		"(typically 1-3 minutes; progress updates are emitted while waiting), then",
		"saves the MP4 and returns its path.",
		"",
		"Available video models:",
		"- agnes — agnes-video-2.5-flash (default), agnes-video-2.5, agnes-video-3.0-preview",
		"  (uses the configured Agnes key)",
		"- colab — ltx-video (default), wan2.1-1.3b",
		"  (free Google Colab T4 GPU via linked Colab profile; no extra API key)",
		"- google — veo-3.1-fast-generate-preview, veo-3.1-generate-preview, veo-2.0-generate-001",
		"  (requires a billing-enabled GEMINI_API_KEY / GOOGLE_API_KEY)",
		"- pollinations — lightricks/ltx-2.5-fast, meta/muse-video-2, alibaba/happywan, bytedance/seedance-2.5-flash, google/veo-3.1-fast",
		"  (requires POLLINATIONS_API_KEY; enter.pollinations.ai)",
		"- huggingface — Wan-AI/Wan2.2-TI2V-5B, Lightricks/LTX-Video",
		"  (requires HF_TOKEN)",
		"- fal — fal-ai/wan-t2v and other fal-ai/* video models",
		"  (requires FAL_KEY; fal.ai account → API keys)",
	].join("\n"),
	parameters: videoGenSchema,
	async execute(_toolCallId, params, onUpdate, ctx, signal) {
		return untilAborted(signal, async () => {
			const credentials = await findVideoCredentials(
				ctx.modelRegistry,
				params.provider,
				ctx.sessionManager.getSessionId(),
			);
			if (!credentials) {
				throw new Error(
					"No video generation credentials found. Add Agnes, a billing-enabled GEMINI_API_KEY / GOOGLE_API_KEY, POLLINATIONS_API_KEY, HF_TOKEN, or FAL_KEY.",
				);
			}
			const model = params.model ?? credentials.model;
			const startedAt = Date.now();

			let jobNote: string | undefined;
			if (credentials.provider === "agnes") {
				if (!credentials.baseUrl) {
					throw new Error("Missing Agnes baseUrl for video generation.");
				}
				let submissionError: unknown;
				let jobId: string | undefined;
				for (let attempt = 0; attempt <= VIDEO_MAX_SUBMIT_RETRIES; attempt++) {
					try {
						jobId = await submitAgnesJob(credentials, { ...params, model }, signal);
						submissionError = undefined;
						break;
					} catch (error) {
						submissionError = error;
						// Transient 503/429 (e.g. "video queue is full, retry later")
						// backs off and retries; anything else rethrows immediately.
						await retryTransientSubmit(attempt, error as Error, signal);
					}
				}
				if (!jobId || submissionError) {
					throw new Error(
						`Video job submission failed after ${VIDEO_MAX_SUBMIT_RETRIES + 1} tries: ${submissionErrorDetail(submissionError)}`,
					);
				}
				let transientErrors = 0;
				for (;;) {
					if (Date.now() - startedAt > VIDEO_MAX_WAIT_MS) {
						throw new Error(
							`Video render exceeded ${Math.round(VIDEO_MAX_WAIT_MS / 60_000)} minutes — the queue may be congested. Try again or pick a different model.`,
						);
					}
					await untilAborted(signal, sleep(getVideoPollIntervalMs()));
					const status = await pollAgnesStatus(credentials, jobId, signal);
					if (status.done) {
						if (status.error) {
							throw new Error(`Video generation failed: ${status.error}`);
						}
						const bytes = await downloadVideo(status.videoUrl as string, signal);
						const videoPath = await saveVideoToTemp(bytes);
						const elapsedSeconds = (Date.now() - startedAt) / 1000;
						return {
							content: [
								{
									type: "text",
									text: buildVideoSummary(credentials.provider, model, [videoPath], elapsedSeconds),
								},
							],
							details: {
								provider: credentials.provider,
								model,
								videoCount: 1,
								videoPaths: [videoPath],
								videoUrls: [status.videoUrl as string],
								resolution: "720P",
								durationSeconds: params.duration,
							},
						};
					}
					if (status.error) {
						transientErrors += 1;
						if (transientErrors >= VIDEO_MAX_TRANSIENT_STATUS_ERRORS) {
							throw new Error(`Video status check kept failing (${status.error}) — giving up.`);
						}
					} else {
						transientErrors = 0;
					}
					if (status.note !== jobNote) {
						jobNote = status.note;
						onUpdate?.({
							content: [
								{
									type: "text",
									text: `Video rendering… ${Math.round((Date.now() - startedAt) / 1000)}s elapsed — ${status.note ?? status.error ?? "waiting"}`,
								},
							],
							details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
						});
					}
				}
			}

			if (credentials.provider === "colab") {
				const localOutputPath = path.join(os.tmpdir(), `aery-video-${Snowflake.next()}.mp4`);
				const colabRes = await runColabVideoGeneration({
					model,
					prompt: assembleVideoPrompt(params),
					ratio: params.ratio,
					duration: params.duration,
					localOutputPath,
					signal,
					onProgress: note => {
						onUpdate?.({
							content: [{ type: "text", text: note }],
							details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
						});
					},
				});
				const elapsedSeconds = (Date.now() - startedAt) / 1000;
				return {
					content: [
						{
							type: "text",
							text: buildVideoSummary(credentials.provider, model, [colabRes.videoPath], elapsedSeconds),
						},
					],
					details: {
						provider: credentials.provider,
						model,
						videoCount: 1,
						videoPaths: [colabRes.videoPath],
						videoUrls: [],
						resolution: params.resolution,
						durationSeconds: params.duration,
					},
				};
			}

			if (credentials.provider === "google") {
				const operationName = await submitGoogleVeoJob(credentials.apiKey, model, params, signal);
				let transientErrors = 0;
				for (;;) {
					if (Date.now() - startedAt > VIDEO_MAX_WAIT_MS) {
						throw new Error(`Google Veo render exceeded ${Math.round(VIDEO_MAX_WAIT_MS / 60_000)} minutes.`);
					}
					await untilAborted(signal, sleep(getVideoPollIntervalMs()));
					const status = await pollGoogleVeoOperation(credentials.apiKey, operationName, signal);
					if (status.done) {
						if (status.error) {
							throw new Error(`Google Veo generation failed: ${status.error}`);
						}
						const bytes = status.bytesBase64
							? new Uint8Array(Buffer.from(status.bytesBase64, "base64"))
							: await downloadVideo(status.videoUri as string, signal, { "x-goog-api-key": credentials.apiKey });
						const videoPath = await saveVideoToTemp(bytes);
						const elapsedSeconds = (Date.now() - startedAt) / 1000;
						return {
							content: [
								{
									type: "text",
									text: buildVideoSummary(credentials.provider, model, [videoPath], elapsedSeconds),
								},
							],
							details: {
								provider: credentials.provider,
								model,
								videoCount: 1,
								videoPaths: [videoPath],
								videoUrls: status.videoUri ? [status.videoUri] : [],
								resolution: params.resolution,
								durationSeconds: params.duration,
							},
						};
					}
					if (status.error) {
						transientErrors += 1;
						if (transientErrors >= VIDEO_MAX_TRANSIENT_STATUS_ERRORS) {
							throw new Error(`Google Veo status check kept failing (${status.error}) — giving up.`);
						}
					} else {
						transientErrors = 0;
					}
					if (status.note !== jobNote) {
						jobNote = status.note;
						onUpdate?.({
							content: [{ type: "text", text: `Video rendering… ${status.note}` }],
							details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
						});
					}
				}
			}

			if (credentials.provider === "pollinations") {
				const promptText = assembleVideoPrompt(params);
				const query = new URLSearchParams({ model });
				if (params.duration !== undefined) query.set("duration", String(params.duration));
				if (params.ratio) query.set("aspectRatio", params.ratio);
				const url = `${POLLINATIONS_VIDEO_BASE_URL}/video/${encodeURIComponent(promptText)}?${query.toString()}`;
				onUpdate?.({
					content: [{ type: "text", text: `Video rendering via Pollinations (${model})…` }],
					details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
				});
				const response = await fetch(url, {
					headers: { Authorization: `Bearer ${credentials.apiKey}` },
					signal: ptree.combineSignals(signal, VIDEO_DOWNLOAD_TIMEOUT_MS),
				});
				if (!response.ok) {
					const errText = await response.text();
					let detail = errText.slice(0, 300);
					try {
						const parsedErr = JSON.parse(errText) as { error?: { message?: string } | string; message?: string };
						detail =
							(typeof parsedErr.error === "string" ? parsedErr.error : parsedErr.error?.message) ??
							parsedErr.message ??
							detail;
					} catch {}
					throw new Error(`Pollinations video request failed (${response.status}): ${detail}`);
				}
				const contentType = response.headers.get("content-type") ?? "";
				if (contentType.startsWith("image/") || contentType.includes("application/json")) {
					throw new Error(`Pollinations returned unexpected content-type (${contentType}) instead of video.`);
				}
				const bytes = new Uint8Array(await response.arrayBuffer());
				if (bytes.length === 0) {
					throw new Error("Pollinations video response returned no data.");
				}
				const videoPath = await saveVideoToTemp(bytes);
				const elapsedSeconds = (Date.now() - startedAt) / 1000;
				return {
					content: [
						{ type: "text", text: buildVideoSummary(credentials.provider, model, [videoPath], elapsedSeconds) },
					],
					details: {
						provider: credentials.provider,
						model,
						videoCount: 1,
						videoPaths: [videoPath],
						videoUrls: [],
						resolution: params.resolution,
						durationSeconds: params.duration,
					},
				};
			}

			if (credentials.provider === "huggingface") {
				onUpdate?.({
					content: [{ type: "text", text: `Video rendering via Hugging Face (${model})…` }],
					details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
				});
				const hfBody: Record<string, unknown> = { inputs: assembleVideoPrompt(params) };
				if (params.ratio) {
					hfBody.parameters = { aspect_ratio: params.ratio };
				}
				const response = await fetch(`${HF_ROUTER_VIDEO_BASE_URL}/${model}`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${credentials.apiKey}`,
						"Content-Type": "application/json",
						Accept: "video/mp4",
					},
					body: JSON.stringify(hfBody),
					signal: ptree.combineSignals(signal, VIDEO_DOWNLOAD_TIMEOUT_MS),
				});
				if (!response.ok) {
					const errText = await response.text();
					let detail = errText.slice(0, 300);
					try {
						const parsedErr = JSON.parse(errText) as { error?: string; message?: string };
						detail = parsedErr.error ?? parsedErr.message ?? detail;
					} catch {}
					throw new Error(`Hugging Face video request failed (${response.status}): ${detail}`);
				}
				const contentType = response.headers.get("content-type") ?? "";
				let bytes: Uint8Array;
				const urls: string[] = [];
				if (contentType.includes("application/json")) {
					const data = (await response.json()) as { video?: { url?: string }; url?: string };
					const videoUrl = data.video?.url ?? data.url;
					if (!videoUrl) {
						throw new Error("Hugging Face video JSON response missing video URL.");
					}
					urls.push(videoUrl);
					bytes = await downloadVideo(videoUrl, signal);
				} else {
					bytes = new Uint8Array(await response.arrayBuffer());
				}
				if (bytes.length === 0) {
					throw new Error("Hugging Face video response returned no data.");
				}
				const videoPath = await saveVideoToTemp(bytes);
				const elapsedSeconds = (Date.now() - startedAt) / 1000;
				return {
					content: [
						{ type: "text", text: buildVideoSummary(credentials.provider, model, [videoPath], elapsedSeconds) },
					],
					details: {
						provider: credentials.provider,
						model,
						videoCount: 1,
						videoPaths: [videoPath],
						videoUrls: urls,
						resolution: params.resolution,
						durationSeconds: params.duration,
					},
				};
			}

			// fal branch
			let submissionError: unknown;
			let falQueue: { statusUrl: string; responseUrl: string } | undefined;
			for (let attempt = 0; attempt <= VIDEO_MAX_SUBMIT_RETRIES; attempt++) {
				try {
					falQueue = await submitFalJob(credentials, { ...params, model }, signal);
					submissionError = undefined;
					break;
				} catch (error) {
					submissionError = error;
					// Transient 503/429 (queue saturated / throttled) backs off and
					// retries; anything else rethrows immediately.
					await retryTransientSubmit(attempt, error as Error, signal);
				}
			}
			if (!falQueue || submissionError) {
				throw new Error(
					`Video job submission failed after ${VIDEO_MAX_SUBMIT_RETRIES + 1} tries: ${submissionErrorDetail(submissionError)}`,
				);
			}
			const { statusUrl, responseUrl } = falQueue;
			try {
				let transientErrors = 0;
				for (;;) {
					if (Date.now() - startedAt > VIDEO_MAX_WAIT_MS) {
						throw new Error(
							`Video render exceeded ${Math.round(VIDEO_MAX_WAIT_MS / 60_000)} minutes — the queue may be congested. Try again or pick a different model.`,
						);
					}
					await untilAborted(signal, sleep(getVideoPollIntervalMs()));
					const status = await pollFalStatus(credentials.apiKey, statusUrl, signal);
					if (status.done) {
						if (status.error) {
							throw new Error(`Video generation failed: ${status.error}`);
						}
						break;
					}
					if (status.error) {
						transientErrors += 1;
						if (transientErrors >= VIDEO_MAX_TRANSIENT_STATUS_ERRORS) {
							throw new Error(
								`Video status check kept failing (${status.error}) — giving up. The job may still finish; check your fal.ai dashboard.`,
							);
						}
					} else {
						transientErrors = 0;
					}
					if (status.note !== jobNote) {
						jobNote = status.note;
						onUpdate?.({
							content: [
								{
									type: "text",
									text: `Video rendering… ${Math.round((Date.now() - startedAt) / 1000)}s elapsed — ${status.note ?? status.error ?? "waiting"}`,
								},
							],
							details: { provider: credentials.provider, model, videoCount: 0, videoPaths: [], videoUrls: [] },
						});
					}
				}
				const videoUrl = await fetchFalVideoUrl(credentials.apiKey, responseUrl, signal);
				const bytes = await downloadVideo(videoUrl, signal);
				const videoPath = await saveVideoToTemp(bytes);
				const elapsedSeconds = (Date.now() - startedAt) / 1000;
				return {
					content: [
						{ type: "text", text: buildVideoSummary(credentials.provider, model, [videoPath], elapsedSeconds) },
					],
					details: {
						provider: credentials.provider,
						model,
						videoCount: 1,
						videoPaths: [videoPath],
						videoUrls: [videoUrl],
						resolution: params.resolution,
						durationSeconds: params.duration,
					},
				};
			} catch (error) {
				if (signal?.aborted) {
					cancelFalJob(credentials.apiKey, statusUrl);
				}
				throw error;
			}
		});
	},
};

interface VideoCandidate {
	/** Human-readable label shown in the interactive `ask` picker. */
	label: string;
	provider: VideoProvider;
	/** Provider-specific model id used for generation. */
	modelId: string;
}

/**
 * Enumerate all currently available video-generation options (provider +
 * model) by reusing the same credential resolution as auto-detection. Returns
 * them in the same priority order as `findVideoCredentials` so the first
 * entry is the default. Used to build the interactive `ask` picker options and
 * the "Available video models" list in the tool description.
 */
export async function enumerateVideoCandidates(
	modelRegistry: ModelRegistry | undefined,
	sessionId?: string,
): Promise<VideoCandidate[]> {
	const candidates: VideoCandidate[] = [];
	const pushUnique = (provider: VideoProvider, modelId: string): void => {
		if (candidates.some(c => c.provider === provider && c.modelId === modelId)) return;
		candidates.push({ label: `${provider} — ${modelId}`, provider, modelId });
	};

	if (modelRegistry) {
		const agnesModel = modelRegistry
			.getAll()
			.find(m => typeof m.baseUrl === "string" && m.baseUrl.includes(AGNES_BASE_URL_MARKER));
		if (agnesModel) {
			const apiKey = await modelRegistry.getApiKey(agnesModel, sessionId);
			if (isAuthenticated(apiKey) && typeof apiKey === "string") {
				for (const model of ["agnes-video-2.5-flash", "agnes-video-2.5", "agnes-video-3.0-preview"]) {
					pushUnique("agnes", model);
				}
			}
		}
	}

	if (isColabVideoAvailable()) {
		for (const model of COLAB_VIDEO_MODELS) {
			pushUnique("colab", model);
		}
	}

	if (await findGoogleVideoKey(modelRegistry)) {
		for (const model of GOOGLE_VEO_MODELS) {
			pushUnique("google", model);
		}
	}

	if (await findPollinationsVideoKey(modelRegistry)) {
		for (const model of POLLINATIONS_VIDEO_MODELS) {
			pushUnique("pollinations", model);
		}
	}

	if (await findHuggingFaceVideoKey(modelRegistry)) {
		for (const model of HF_VIDEO_MODELS) {
			pushUnique("huggingface", model);
		}
	}

	if (findFalKey()) {
		pushUnique("fal", DEFAULT_FAL_VIDEO_MODEL);
	}

	return candidates;
}

/**
 * Build the video generation tool list. Returns an empty array when neither
 * the Agnes custom provider (free video models) nor FAL_KEY is available so
 * the tool is simply not offered. When candidates exist, the tool description
 * advertises them so the model can present them via the interactive `ask`
 * picker, mirroring `buildImageGenToolWithCandidates`.
 */
export async function buildVideoToolWithCandidates(
	modelRegistry?: ModelRegistry,
	sessionId?: string,
): Promise<Array<CustomTool<typeof videoGenSchema, VideoGenToolDetails>>> {
	const credentials = await findVideoCredentials(modelRegistry, "auto", sessionId);
	if (!credentials) return [];

	const candidates = await enumerateVideoCandidates(modelRegistry, sessionId);
	const baseDescription = videoGenTool.description;
	let description = baseDescription;
	if (candidates.length > 0) {
		const list = candidates.map(c => `- ${c.label}`).join("\n");
		description = `${baseDescription}\n\n<available-models>\nAvailable video models:\n${list}\n</available-models>`;
	}
	return [{ ...videoGenTool, description }];
}

export async function getVideoGenTools(
	modelRegistry?: ModelRegistry,
	sessionId?: string,
): Promise<Array<CustomTool<typeof videoGenSchema, VideoGenToolDetails>>> {
	return buildVideoToolWithCandidates(modelRegistry, sessionId);
}
