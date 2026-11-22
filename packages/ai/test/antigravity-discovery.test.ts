import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeModelCache } from "../src/model-cache";
import { resolveProviderModels } from "../src/model-manager";
import { Effort } from "../src/model-thinking";
import { googleAntigravityModelManagerOptions } from "../src/provider-models/google";
import { resolveWireModelId } from "../src/providers/google-gemini-cli";
import { fetchAntigravityDiscoveryModels } from "../src/utils/discovery/antigravity";

const ENDPOINT = "https://antigravity-test.example.com";

const FETCH_AVAILABLE_MODELS_PAYLOAD = {
	models: {
		"gemini-4-neon-high": {
			displayName: "Gemini 4 Neon (High)",
			supportsImages: true,
			supportsThinking: true,
			recommended: true,
			maxTokens: 1_048_576,
			maxOutputTokens: 262_144,
		},
		"gemini-4-neon-xhigh": {
			displayName: "Gemini 4 Neon (XHigh)",
			supportsImages: true,
			supportsThinking: true,
			recommended: true,
			maxTokens: 1_048_576,
			maxOutputTokens: 262_144,
		},
		"gemini-4-argon-medium": {
			displayName: "Gemini 4 Argon (Medium)",
			supportsImages: true,
			supportsThinking: true,
			recommended: true,
			maxTokens: 1_048_576,
			maxOutputTokens: 65_536,
		},
		"gemini-4-hydrogen-low": {
			displayName: "Gemini 4 Hydrogen (Low)",
			supportsImages: true,
			supportsThinking: true,
			recommended: true,
			maxTokens: 1_048_576,
			maxOutputTokens: 262_144,
		},
		"claude-sonnet-5-5-low": {
			displayName: "Claude Sonnet 5.5 (Low)",
			supportsImages: true,
			supportsThinking: true,
			recommended: true,
			maxTokens: 1_000_000,
			maxOutputTokens: 128_000,
		},
		"gpt-oss-120b-medium": {
			displayName: "GPT-OSS 120B (Medium)",
			supportsThinking: true,
			recommended: true,
			maxTokens: 131_072,
			maxOutputTokens: 32_768,
		},
		"gemini-4-carbon-disabled": {
			displayName: "Gemini 4 Carbon",
			supportsImages: true,
			supportsThinking: true,
		},
		chat_20706: {
			displayName: "Internal Chat",
			isInternal: true,
		},
	},
	agentModelSorts: [
		{
			groups: [
				{
					modelIds: [
						"gemini-4-neon-high",
						"gemini-4-neon-xhigh",
						"gemini-4-argon-medium",
						"gemini-4-hydrogen-low",
						"claude-sonnet-5-5-low",
						"gpt-oss-120b-medium",
						"gemini-4-carbon-disabled",
					],
				},
			],
		},
	],
	defaultAgentModelId: "gemini-4-neon-high",
	deprecatedModelIds: {},
} satisfies Record<string, unknown>;

describe("antigravity discovery via daily-cloudcode-pa fetchAvailableModels", () => {
	it("preserves agentModelSorts order and filters disabled/internal models", async () => {
		const mockFetcher = (async (url: string) => {
			if (url.includes("loadCodeAssist")) {
				return new Response(JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }), { status: 200 });
			}
			return new Response(JSON.stringify(FETCH_AVAILABLE_MODELS_PAYLOAD), { status: 200 });
		}) as unknown as typeof fetch;

		const models = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: ENDPOINT,
			fetcher: mockFetcher,
		});

		expect(models).not.toBeNull();
		expect(models!.map(m => m.id)).toEqual([
			"gemini-4-neon-high",
			"gemini-4-neon-xhigh",
			"gemini-4-argon-medium",
			"gemini-4-hydrogen-low",
			"claude-sonnet-5-5-low",
			"gpt-oss-120b-medium",
		]);
		expect(models!.some(m => m.id === "gemini-4-carbon-disabled")).toBe(false);
		expect(models!.some(m => m.id === "chat_20706")).toBe(false);
	});

	it("normalizes limits, modalities, and thinking levels for Gemini 4 and Claude 5.5", async () => {
		const mockFetcher = (async (url: string) => {
			if (url.includes("loadCodeAssist")) {
				return new Response(JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }), { status: 200 });
			}
			return new Response(JSON.stringify(FETCH_AVAILABLE_MODELS_PAYLOAD), { status: 200 });
		}) as unknown as typeof fetch;

		const models = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: ENDPOINT,
			fetcher: mockFetcher,
		});

		const neonXHigh = models!.find(m => m.id === "gemini-4-neon-xhigh");
		expect(neonXHigh?.api).toBe("google-gemini-cli");
		expect(neonXHigh?.provider).toBe("google-antigravity");
		expect(neonXHigh?.baseUrl).toBe(ENDPOINT);
		expect(neonXHigh?.contextWindow).toBe(1_048_576);
		expect(neonXHigh?.maxTokens).toBe(262_144);
		expect(neonXHigh?.input).toEqual(["text", "image"]);
		expect(neonXHigh?.thinking).toEqual({
			mode: "google-level",
			minLevel: Effort.XHigh,
			maxLevel: Effort.XHigh,
		});

		const gpt = models!.find(m => m.id === "gpt-oss-120b-medium");
		expect(gpt?.input).toEqual(["text"]);
		expect(gpt?.thinking?.mode).toBe("budget");
	});

	it("synthesizes Gemini 3.8 Flash tiered models and resolves wire model IDs", async () => {
		const payloadWith38 = {
			models: {
				"gemini-3.8-flash-tiered": {
					displayName: "undefined",
					supportsImages: true,
					supportsThinking: true,
					recommended: true,
					maxTokens: 1_048_576,
					maxOutputTokens: 65_535,
				},
				"claude-sonnet-4-6": {
					displayName: "Claude Sonnet 4.6 (Thinking)",
					supportsImages: true,
					supportsThinking: true,
					recommended: true,
					maxTokens: 1_000_000,
					maxOutputTokens: 128_000,
				},
				"gpt-oss-120b-medium": {
					displayName: "GPT-OSS 120B (Medium)",
					supportsThinking: true,
					recommended: true,
					maxTokens: 131_072,
					maxOutputTokens: 32_768,
				},
				"gemini-4-carbon-disabled": {
					displayName: "Gemini 4 Carbon",
				},
			},
			agentModelSorts: [
				{
					groups: [
						{
							modelIds: [
								"claude-sonnet-4-6",
								"gpt-oss-120b-medium",
								"gemini-4-carbon-disabled",
							],
						},
					],
				},
			],
			defaultAgentModelId: "claude-sonnet-4-6",
			deprecatedModelIds: {},
		};

		const mockFetcher = (async (url: string) => {
			if (url.includes("loadCodeAssist")) {
				return new Response(JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }), { status: 200 });
			}
			return new Response(JSON.stringify(payloadWith38), { status: 200 });
		}) as unknown as typeof fetch;

		const models = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: ENDPOINT,
			fetcher: mockFetcher,
		});

		expect(models).not.toBeNull();
		const ids = models!.map(m => m.id);

		// Verifies tiered variants are prioritized at the top (matching `agy models`)
		expect(ids.slice(0, 5)).toEqual([
			"gemini-3.8-flash-high",
			"gemini-3.8-flash-medium",
			"gemini-3.8-flash-low",
			"claude-sonnet-4-6",
			"gpt-oss-120b-medium",
		]);
		expect(ids).toContain("gemini-3.8-flash");
		expect(ids).toContain("gemini-3.8-flash-tiered");

		// Verifies thinking levels
		const high = models!.find(m => m.id === "gemini-3.8-flash-high");
		expect(high?.name).toBe("Gemini 3.8 Flash (High) (Antigravity)");
		expect(high?.contextWindow).toBe(1_048_576);
		expect(high?.maxTokens).toBe(65_535);
		expect(high?.input).toEqual(["text", "image"]);
		expect(high?.thinking).toEqual({
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		});

		const medium = models!.find(m => m.id === "gemini-3.8-flash-medium");
		expect(medium?.thinking).toEqual({
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		});

		const low = models!.find(m => m.id === "gemini-3.8-flash-low");
		expect(low?.thinking).toEqual({
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		});

		// Verifies wire model mapping
		expect(resolveWireModelId("gemini-3.8-flash-high")).toBe("gemini-3.8-flash-tiered");
		expect(resolveWireModelId("gemini-3.8-flash-medium")).toBe("gemini-3.8-flash-tiered");
		expect(resolveWireModelId("gemini-3.8-flash-low")).toBe("gemini-3.8-flash-tiered");
		expect(resolveWireModelId("gemini-3.8-flash")).toBe("gemini-3.8-flash-tiered");
		expect(resolveWireModelId("gemini-3.8-flash-tiered")).toBe("gemini-3.8-flash-tiered");
		expect(resolveWireModelId("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
	});
});

describe("antigravity discovery static pruning via authoritative fetch", () => {
	it("prunes stale cached models when fetchAvailableModels succeeds", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "aery-antigravity-discovery-"));
		const dbPath = join(tempDir, "models.db");

		try {
			const now = () => 1_000_000;
			const options = googleAntigravityModelManagerOptions({
				oauthToken: "test-token",
				endpoint: ENDPOINT,
			});

			expect(options.dynamicModelsAuthoritative).toBe(true);

			writeModelCache(
				"google-antigravity",
				now(),
				[
					{
						id: "gemini-3.1-pro-high",
						name: "Gemini 3.1 Pro High (Antigravity)",
						api: "google-gemini-cli",
						provider: "google-antigravity",
						baseUrl: ENDPOINT,
						reasoning: true,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 200_000,
						maxTokens: 64_000,
					},
				],
				true,
				"",
				dbPath,
			);

			const mockFetcher = (async (url: string) => {
				if (url.includes("loadCodeAssist")) {
					return new Response(JSON.stringify({ cloudaicompanionProject: "aicode-consumers" }), { status: 200 });
				}
				return new Response(JSON.stringify(FETCH_AVAILABLE_MODELS_PAYLOAD), { status: 200 });
			}) as unknown as typeof fetch;

			const result = await resolveProviderModels(
				{
					...options,
					fetchDynamicModels: () =>
						fetchAntigravityDiscoveryModels({
							token: "test-token",
							endpoint: ENDPOINT,
							fetcher: mockFetcher,
						}),
					cacheDbPath: dbPath,
					now,
				},
				"online",
			);

			expect(result.stale).toBe(false);
			const ids = result.models.map(model => model.id);
			expect(ids).toContain("gemini-4-neon-high");
			expect(ids).not.toContain("gemini-3.1-pro-high");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});
});
