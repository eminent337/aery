import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import type { ModelRegistry } from "@aryee337/aery/config/model-registry";
import type { CustomToolContext } from "@aryee337/aery/extensibility/custom-tools";
import type { ReadonlySessionManager } from "@aryee337/aery/session/session-manager";
import {
	buildVideoToolWithCandidates,
	enumerateVideoCandidates,
	getVideoGenTools,
	videoGenTool,
} from "@aryee337/aery/tools/video-gen";
import type { Model } from "@aryee337/aery-ai";

const originalFetch = global.fetch;
const VIDEO_ENV_KEYS = [
	"FAL_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"POLLINATIONS_API_KEY",
	"HF_TOKEN",
	"HUGGINGFACE_API_KEY",
	"HUGGING_FACE_HUB_TOKEN",
] as const;
const savedEnv: Partial<Record<(typeof VIDEO_ENV_KEYS)[number], string>> = {};
for (const key of VIDEO_ENV_KEYS) {
	savedEnv[key] = Bun.env[key];
}
const generatedVideoPaths: string[] = [];

beforeEach(() => {
	for (const key of VIDEO_ENV_KEYS) {
		delete Bun.env[key];
	}
});

afterEach(async () => {
	await Promise.all(generatedVideoPaths.splice(0).map(videoPath => fs.rm(videoPath, { force: true })));
	global.fetch = originalFetch;
	for (const key of VIDEO_ENV_KEYS) {
		const prev = savedEnv[key];
		if (prev === undefined) {
			delete Bun.env[key];
		} else {
			Bun.env[key] = prev;
		}
	}
});

function makeRegistry(model: Model | undefined, apiKey: unknown): ModelRegistry {
	return {
		getApiKey: async () => apiKey,
		getApiKeyForProvider: async () => undefined,
		getProviderBaseUrl: () => undefined,
		getAll: () => (model ? [model] : []),
		authStorage: { hasNonEnvCredential: () => false },
	} as unknown as ModelRegistry;
}

const agnesModel = {
	api: "openai-completions",
	provider: "custom-api-apihub-agnes-ai-com-v1",
	id: "agnes-2.5-pro",
	name: "Agnes 2.5 Pro",
	baseUrl: "https://apihub.agnes-ai.com/v1",
} as Model;

function makeContext(registry?: ModelRegistry): CustomToolContext {
	return {
		sessionManager: {
			getCwd: () => "/tmp",
			getSessionId: () => "test-session",
		} as unknown as ReadonlySessionManager,
		modelRegistry: registry,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	} as unknown as CustomToolContext;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("generate_video", () => {
	it("is not offered without any video credentials", async () => {
		delete Bun.env.FAL_KEY;
		expect(await getVideoGenTools(makeRegistry(undefined, undefined))).toEqual([]);
		expect(await getVideoGenTools(undefined)).toEqual([]);
	});

	it("is offered via Agnes when the custom provider is registered", async () => {
		delete Bun.env.FAL_KEY;
		expect(await getVideoGenTools(makeRegistry(agnesModel, "test-agnes-key"))).toHaveLength(1);
	});

	it("is offered via fal when FAL_KEY is set", async () => {
		delete Bun.env.FAL_KEY;
		Bun.env.FAL_KEY = "test-key:test-secret";
		expect(await getVideoGenTools(makeRegistry(undefined, undefined))).toHaveLength(1);
	});

	it("prefers Agnes (free) over fal in auto mode", async () => {
		Bun.env.FAL_KEY = "test-key:test-secret";
		const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
		const videoBytes = Buffer.from("fake-agnes-mp4");
		let polls = 0;

		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			const auth = new Headers(init?.headers).get("authorization");
			calls.push({ url, method, auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });

			if (method === "POST" && url === "https://apihub.agnes-ai.com/v1/videos") {
				return jsonResponse({ id: "task_agg1", object: "video", status: "in_progress", progress: 0 });
			}
			if (url === "https://apihub.agnes-ai.com/v1/videos/task_agg1") {
				polls += 1;
				if (polls === 1) return jsonResponse({ status: "in_progress", progress: 40 });
				return jsonResponse({
					status: "completed",
					progress: 100,
					metadata: { url: "https://platform-outputs.agnes-ai.space/videos/out.mp4" },
				});
			}
			if (url.startsWith("https://platform-outputs.agnes-ai.space/")) {
				return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-agnes",
			{ subject: "a panda", action: "eating a banana", duration: 5 },
			undefined,
			makeContext(makeRegistry(agnesModel, "test-agnes-key")),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		const submit = calls.find(c => c.method === "POST");
		if (!submit) throw new Error("submit call missing");
		expect(submit.auth).toBe("Bearer test-agnes-key");
		expect(submit.body).toMatchObject({
			model: "agnes-video-2.5-flash",
			prompt: "a panda, eating a banana.",
			mode: "text",
			seconds: "5",
		});
		expect(polls).toBeGreaterThanOrEqual(2);
		expect(result.details?.provider).toBe("agnes");
		expect(result.details?.model).toBe("agnes-video-2.5-flash");
		expect(result.details?.videoCount).toBe(1);
		expect(result.details?.videoUrls[0]).toBe("https://platform-outputs.agnes-ai.space/videos/out.mp4");
		const savedPath = result.details?.videoPaths[0];
		if (!savedPath) throw new Error("Expected saved video path");
		expect(await Bun.file(savedPath).bytes()).toEqual(videoBytes);
	}, 60_000);

	it("retries transient 503 queue-full errors before giving up (Agnes)", async () => {
		const calls: Array<{ url: string; method: string }> = [];
		const videoBytes = Buffer.from("fake-mp4-after-503");
		let submitAttempts = 0;
		let polls = 0;

		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			calls.push({ url, method });

			if (method === "POST" && url === "https://apihub.agnes-ai.com/v1/videos") {
				submitAttempts += 1;
				if (submitAttempts <= 2) {
					return jsonResponse({ error: { message: "video queue is full, please retry later" } }, 503);
				}
				return jsonResponse({ id: "task_retry1", object: "video", status: "in_progress", progress: 0 });
			}
			if (url === "https://apihub.agnes-ai.com/v1/videos/task_retry1") {
				polls += 1;
				return jsonResponse({
					status: "completed",
					progress: 100,
					metadata: { url: "https://platform-outputs.agnes-ai.space/videos/retry.mp4" },
				});
			}
			if (url.startsWith("https://platform-outputs.agnes-ai.space/")) {
				return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-retry",
			{ subject: "a rocket", action: "launching", duration: 4 },
			undefined,
			makeContext(makeRegistry(agnesModel, "test-agnes-key")),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		expect(submitAttempts).toBe(3);
		expect(polls).toBeGreaterThanOrEqual(1);
		expect(result.details?.provider).toBe("agnes");
		expect(result.details?.videoPaths[0]).toBeTruthy();
	}, 60_000);

	it("gives up with a clear error when 503 persists past retries (Agnes)", async () => {
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "https://apihub.agnes-ai.com/v1/videos") {
				return jsonResponse({ error: { message: "video queue is full, please retry later" } }, 503);
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		await expect(
			videoGenTool.execute(
				"call-giveup",
				{ subject: "a whale", action: "jumping", duration: 4 },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			),
		).rejects.toThrow(/after 4 tries: \(503\): video queue is full, please retry later/);
	}, 60_000);

	it("falls back to fal when FAL_KEY is set and no Agnes provider exists", async () => {
		Bun.env.FAL_KEY = "test-key:test-secret";
		const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = [];
		let polls = 0;
		const videoBytes = Buffer.from("fake-mp4-bytes");

		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			const auth = new Headers(init?.headers).get("authorization");
			calls.push({ url, method, auth, body: init?.body ? JSON.parse(String(init.body)) : undefined });

			if (method === "POST" && url.startsWith("https://queue.fal.run/fal-ai/wan-t2v")) {
				return jsonResponse({
					request_id: "req-123",
					status_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-123/status",
					response_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-123",
				});
			}
			if (url.endsWith("/status")) {
				polls += 1;
				if (polls === 1) return jsonResponse({ status: "IN_QUEUE", queue_position: 3 });
				if (polls === 2) return jsonResponse({ status: "IN_PROGRESS" });
				return jsonResponse({
					status: "OK",
					response_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-123",
				});
			}
			if (url.endsWith("/requests/req-123")) {
				return jsonResponse({ video: { url: "https://v3.fal.media/files/fake/out.mp4" } });
			}
			if (url.startsWith("https://v3.fal.media/")) {
				return new Response(videoBytes, { status: 200, headers: { "content-type": "video/mp4" } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-fal",
			{ subject: "a panda", action: "eating a banana", duration: 5 },
			undefined,
			makeContext(makeRegistry(undefined, undefined)),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		const submit = calls.find(c => c.method === "POST");
		if (!submit) throw new Error("submit call missing");
		expect(submit.auth).toBe("Key test-key:test-secret");
		expect(submit.body).toMatchObject({ prompt: "a panda, eating a banana.", duration: 5 });
		expect(polls).toBeGreaterThanOrEqual(3);
		expect(result.details?.provider).toBe("fal");
		expect(result.details?.model).toBe("fal-ai/wan-t2v");
		expect(result.details?.videoCount).toBe(1);
	}, 60_000);

	it("emits progress updates while polling", async () => {
		delete Bun.env.FAL_KEY;
		let polls = 0;
		let downloaded = false;
		const updates: string[] = [];
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			if (method === "POST" && url.endsWith("/videos")) {
				return jsonResponse({ id: "task_prog", status: "in_progress", progress: 0 });
			}
			if (url.endsWith("/videos/task_prog")) {
				polls += 1;
				if (polls < 3) return jsonResponse({ status: "in_progress", progress: polls * 30 });
				return jsonResponse({
					status: "completed",
					progress: 100,
					metadata: { url: "https://platform-outputs.agnes-ai.space/videos/prog.mp4" },
				});
			}
			if (url.startsWith("https://platform-outputs.agnes-ai.space/")) {
				downloaded = true;
				return new Response(Buffer.from("prog-bytes"), {
					status: 200,
					headers: { "content-type": "video/mp4" },
				});
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-prog",
			{ subject: "a panda" },
			update => {
				for (const part of update.content) {
					if (part.type === "text") updates.push(part.text);
				}
			},
			makeContext(makeRegistry(agnesModel, "test-agnes-key")),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		expect(updates.length).toBeGreaterThanOrEqual(2);
		expect(updates[0]).toContain("Video rendering");
		expect(downloaded).toBe(true);
	}, 60_000);

	it("surfaces render failures as tool errors", async () => {
		delete Bun.env.FAL_KEY;
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			if (method === "POST" && url.endsWith("/videos")) {
				return jsonResponse({ id: "task_err", status: "in_progress", progress: 0 });
			}
			if (url.endsWith("/videos/task_err")) {
				return jsonResponse({ status: "failed", error: { message: "safety check failed" } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		let thrown: unknown;
		try {
			await videoGenTool.execute(
				"call-err",
				{ subject: "a panda" },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown instanceof Error ? thrown.message : String(thrown)).toContain("safety check failed");
	}, 60_000);

	it("reports submission errors with provider detail", async () => {
		delete Bun.env.FAL_KEY;
		const fetchMock: typeof fetch = (async () => {
			return jsonResponse(
				{ error: { message: "video generation rate limit exceeded: allows 2 requests per 1 minute(s)" } },
				429,
			);
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		let thrown: unknown;
		try {
			await videoGenTool.execute(
				"call-429",
				{ subject: "a panda" },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
		} catch (error) {
			thrown = error;
		}
		const message = thrown instanceof Error ? thrown.message : String(thrown);
		expect(message).toContain("429");
		expect(message).toContain("rate limit");
	}, 60_000);

	it("enumerates candidates: Agnes models when Agnes key, fal when FAL_KEY", async () => {
		delete Bun.env.FAL_KEY;

		const agnesRegistry = makeRegistry(agnesModel, "test-agnes-key");
		const agnesCandidates = await enumerateVideoCandidates(agnesRegistry);
		expect(agnesCandidates.map(c => c.label)).toEqual([
			"agnes — agnes-video-2.5-flash",
			"agnes — agnes-video-2.5",
			"agnes — agnes-video-3.0-preview",
		]);

		delete Bun.env.FAL_KEY;
		Bun.env.FAL_KEY = "test-key:test-secret";
		const falCandidates = await enumerateVideoCandidates(undefined);
		expect(falCandidates.map(c => `${c.provider} — ${c.modelId}`)).toEqual(["fal — fal-ai/wan-t2v"]);

		delete Bun.env.FAL_KEY;
		expect(await enumerateVideoCandidates(undefined)).toEqual([]);
	});

	it("builds tool with <available-models> list mirroring image", async () => {
		delete Bun.env.FAL_KEY;
		const tools = await buildVideoToolWithCandidates(makeRegistry(agnesModel, "test-agnes-key"));
		expect(tools).toHaveLength(1);
		expect(tools[0].description).toContain("<available-models>");
		expect(tools[0].description).toContain("Available video models:");
		expect(tools[0].description).toContain("- agnes — agnes-video-2.5-flash");
		expect(tools[0].description).toContain("- agnes — agnes-video-2.5");
		expect(tools[0].description).toContain("- agnes — agnes-video-3.0-preview");
	});

	it("forwards ratio and resolution in both Agnes and fal video submissions", async () => {
		const submitBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const method = init?.method ?? "GET";
			if (method === "POST") {
				submitBodies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
				if (url.startsWith("https://apihub.agnes-ai.com")) {
					return jsonResponse({ id: "vid_ratio_agnes" });
				}
				return jsonResponse({
					request_id: "req-ratio-fal",
					status_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-ratio-fal/status",
					response_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-ratio-fal",
				});
			}
			if (url.includes("/videos/vid_ratio_agnes")) {
				return jsonResponse({ status: "completed", metadata: { url: "https://platform-outputs.agnes-ai.space/v.mp4" } });
			}
			if (url.endsWith("/status")) {
				return jsonResponse({ status: "OK", response_url: "https://queue.fal.run/fal-ai/wan-t2v/requests/req-ratio-fal" });
			}
			if (url.endsWith("/requests/req-ratio-fal")) {
				return jsonResponse({ video: { url: "https://v3.fal.media/files/fake/ratio.mp4" } });
			}
			return new Response(Buffer.from("mp4"), { status: 200, headers: { "content-type": "video/mp4" } });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const oldPoll = process.env.AERY_VIDEO_POLL_INTERVAL_MS;
		process.env.AERY_VIDEO_POLL_INTERVAL_MS = "10";
		try {
			delete Bun.env.FAL_KEY;
			const agnesRes = await videoGenTool.execute(
				"call-agnes-ratio",
				{ subject: "ocean", ratio: "9:16", resolution: "1080P", duration: 5 },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
			generatedVideoPaths.push(...(agnesRes.details?.videoPaths ?? []));

			const agnesV3Res = await videoGenTool.execute(
				"call-agnes-v3",
				{ subject: "ocean", model: "agnes-video-3.0-preview", ratio: "16:9", duration: 5 },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
			generatedVideoPaths.push(...(agnesV3Res.details?.videoPaths ?? []));

			Bun.env.FAL_KEY = "test-key:test-secret";
			const falRes = await videoGenTool.execute(
				"call-fal-ratio",
				{ subject: "ocean", provider: "fal", ratio: "21:9", resolution: "768P", duration: 8 },
				undefined,
				makeContext(undefined),
			);
			generatedVideoPaths.push(...(falRes.details?.videoPaths ?? []));

			const agnesMinClamp = await videoGenTool.execute(
				"call-agnes-min",
				{ subject: "ocean", duration: 3 },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
			generatedVideoPaths.push(...(agnesMinClamp.details?.videoPaths ?? []));

			const agnesMaxClamp = await videoGenTool.execute(
				"call-agnes-max",
				{ subject: "ocean", duration: 15 },
				undefined,
				makeContext(makeRegistry(agnesModel, "test-agnes-key")),
			);
			generatedVideoPaths.push(...(agnesMaxClamp.details?.videoPaths ?? []));

			expect(submitBodies).toHaveLength(5);
			expect(submitBodies[0]?.body).toMatchObject({ aspect_ratio: "9:16", seconds: "5" });
			expect(submitBodies[0]?.body.resolution).toBeUndefined();
			expect(submitBodies[1]?.body).toMatchObject({
				model: "agnes-video-3.0-preview",
				aspect_ratio: "16:9",
				size: "1080P",
				seconds: "5",
			});
			expect(submitBodies[2]?.body).toMatchObject({ aspect_ratio: "21:9", resolution: "768P", duration: 8 });
			expect(submitBodies[3]?.body).toMatchObject({ seconds: "4" });
			expect(submitBodies[4]?.body).toMatchObject({ seconds: "12" });
		} finally {
			if (oldPoll === undefined) delete process.env.AERY_VIDEO_POLL_INTERVAL_MS;
			else process.env.AERY_VIDEO_POLL_INTERVAL_MS = oldPoll;
		}
	});

	it("generates video via Google Veo (:predictLongRunning) and enumerates stored Google credentials", async () => {
		const googleReg = {
			getApiKey: async () => undefined,
			getApiKeyForProvider: async (p: string) => (p === "google" ? "test-google-key" : undefined),
			getProviderBaseUrl: () => undefined,
			getAll: () => [],
			authStorage: { hasNonEnvCredential: (p: string) => p === "google" },
		} as unknown as ModelRegistry;

		const candidates = await enumerateVideoCandidates(googleReg);
		expect(candidates.map(c => c.label)).toEqual([
			"google — veo-3.1-fast-generate-preview",
			"google — veo-3.1-generate-preview",
			"google — veo-2.0-generate-001",
		]);

		const calls: Array<{ url: string; apiKey: string | null; body?: Record<string, unknown> }> = [];
		const mp4Bytes = Buffer.from("veo-mp4-bytes");
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input.toString();
			const apiKey = new Headers(init?.headers).get("x-goog-api-key");
			calls.push({
				url,
				apiKey,
				body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
			});
			if (url.endsWith(":predictLongRunning")) {
				return jsonResponse({ name: "models/veo-3.1-fast-generate-preview/operations/op-123" });
			}
			if (url.includes("/operations/op-123")) {
				return jsonResponse({
					done: true,
					response: {
						generateVideoResponse: {
							generatedSamples: [{ video: { uri: "https://generativelanguage.googleapis.com/v1beta/files/veo.mp4:download" } }],
						},
					},
				});
			}
			if (url.endsWith(":download")) {
				return new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
			}
			return new Response("unexpected", { status: 500 });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const oldPoll = process.env.AERY_VIDEO_POLL_INTERVAL_MS;
		process.env.AERY_VIDEO_POLL_INTERVAL_MS = "10";
		try {
			const result = await videoGenTool.execute(
				"call-veo",
				{ subject: "neon rain over Tokyo", provider: "google", ratio: "9:16", duration: 5 },
				undefined,
				makeContext(googleReg),
			);
			generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

			expect(calls[0]?.url).toBe(
				"https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-fast-generate-preview:predictLongRunning",
			);
			expect(calls[0]?.apiKey).toBe("test-google-key");
			expect(calls[0]?.body).toMatchObject({
				instances: [{ prompt: "neon rain over Tokyo." }],
				parameters: { aspectRatio: "9:16", durationSeconds: 4 },
			});
			expect(calls[2]?.apiKey).toBe("test-google-key");
			expect(result.details?.provider).toBe("google");
			expect(await Bun.file(result.details!.videoPaths[0]).bytes()).toEqual(mp4Bytes);
		} finally {
			if (oldPoll === undefined) delete process.env.AERY_VIDEO_POLL_INTERVAL_MS;
			else process.env.AERY_VIDEO_POLL_INTERVAL_MS = oldPoll;
		}
	});

	it("generates and enumerates video via Pollinations when POLLINATIONS_API_KEY is set", async () => {
		Bun.env.POLLINATIONS_API_KEY = "test-pollen-key";
		const candidates = await enumerateVideoCandidates(undefined);
		expect(candidates[0]?.label).toBe("pollinations — lightricks/ltx-2.5-fast");

		let seenUrl = "";
		const seen: { auth: string | null } = { auth: null };
		const mp4Bytes = Buffer.from("pollinations-mp4-bytes");
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seenUrl = input.toString();
			seen.auth = new Headers(init?.headers).get("authorization");
			return new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-pollinations-vid",
			{ subject: "lanterns drifting", provider: "pollinations", model: "meta/muse-video-2", duration: 4, ratio: "16:9" },
			undefined,
			makeContext(undefined),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		expect(seen.auth).toBe("Bearer test-pollen-key");
		expect(seenUrl).toContain("https://gen.pollinations.ai/video/");
		expect(seenUrl).toContain("model=meta%2Fmuse-video-2");
		expect(seenUrl).toContain("duration=4");
		expect(seenUrl).toContain("aspectRatio=16%3A9");
		expect(result.details?.provider).toBe("pollinations");
		expect(await Bun.file(result.details!.videoPaths[0]).bytes()).toEqual(mp4Bytes);
	});

	it("generates and enumerates video via Hugging Face Inference when HF_TOKEN is set", async () => {
		Bun.env.HF_TOKEN = "hf_test_token";
		const candidates = await enumerateVideoCandidates(undefined);
		expect(candidates.map(c => c.label)).toEqual([
			"huggingface — Wan-AI/Wan2.2-TI2V-5B",
			"huggingface — Lightricks/LTX-Video",
		]);

		let seenUrl = "";
		const seen: { auth: string | null } = { auth: null };
		const mp4Bytes = Buffer.from("hf-mp4-bytes");
		const fetchMock: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			seenUrl = input.toString();
			seen.auth = new Headers(init?.headers).get("authorization");
			return new Response(mp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
		}) as unknown as typeof fetch;
		fetchMock.preconnect = originalFetch.preconnect;
		global.fetch = fetchMock;

		const result = await videoGenTool.execute(
			"call-hf-vid",
			{ subject: "northern lights", provider: "huggingface" },
			undefined,
			makeContext(undefined),
		);
		generatedVideoPaths.push(...(result.details?.videoPaths ?? []));

		expect(seen.auth).toBe("Bearer hf_test_token");
		expect(seenUrl).toBe("https://router.huggingface.co/hf-inference/models/Wan-AI/Wan2.2-TI2V-5B");
		expect(result.details?.provider).toBe("huggingface");
		expect(await Bun.file(result.details!.videoPaths[0]).bytes()).toEqual(mp4Bytes);
	});
});
