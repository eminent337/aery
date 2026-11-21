import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeModelCache } from "../src/model-cache";
import { resolveProviderModels } from "../src/model-manager";
import { Effort } from "../src/model-thinking";
import { googleAntigravityModelManagerOptions } from "../src/provider-models/google";
import { fetchAntigravityDiscoveryModels } from "../src/utils/discovery/antigravity";

const ENDPOINT = "https://antigravity-test.example.com";

/**
 * Synthetic `aicode.googleapis.com/v1alpha:fetchConfig` payload exercising
 * active experience filtering, disabled experience pruning, ordering from
 * `agySurfaceConfig.agentExperiences.experienceNames`, and thinking metadata.
 */
const FETCH_CONFIG_PAYLOAD = {
	availableExperiences: [
		{
			name: "claude-sonnet-5-5-low",
			model: {
				modelId: "claude-sonnet-5-5",
				displayName: "Claude Sonnet 5.5 (Low)",
				inputTokenLimit: 1_000_000,
				outputTokenLimit: 128_000,
				supportedFeatures: ["FUNCTION_CALLING", "IMAGE_INPUT", "THINKING", "THINKING_LEVEL"],
				generationConfig: {
					thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
					maxOutputTokens: 128_000,
				},
			},
		},
		{
			name: "gemini-3.8-flash-medium",
			model: {
				modelId: "gemini-3.8-flash",
				displayName: "Gemini 3.8 Flash (Medium)",
				inputTokenLimit: 1_048_576,
				outputTokenLimit: 65_536,
				supportedFeatures: ["FUNCTION_CALLING", "IMAGE_INPUT", "THINKING", "THINKING_LEVEL"],
				generationConfig: {
					thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" },
					maxOutputTokens: 65_536,
				},
			},
		},
		{
			name: "gpt-oss-120b-medium",
			model: {
				modelId: "gpt-oss-120b",
				displayName: "GPT-OSS 120B (Medium)",
				inputTokenLimit: 131_072,
				outputTokenLimit: 32_768,
				supportedFeatures: ["FUNCTION_CALLING", "THINKING"],
				generationConfig: {
					thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 },
					maxOutputTokens: 32_768,
				},
			},
		},
		{
			name: "gemini-4-carbon-disabled",
			surfaceConfig: { disabled: true },
		},
		{
			name: "gemini-3.1-flash-image",
			model: {
				modelId: "gemini-3.1-flash-image",
				displayName: "Gemini 3.1 Flash Image",
			},
		},
	],
	agySurfaceConfig: {
		agentExperiences: {
			experienceNames: [
				"gemini-3.8-flash-medium",
				"claude-sonnet-5-5-low",
				"gpt-oss-120b-medium",
				"gemini-4-carbon-disabled",
			],
		},
	},
} satisfies Record<string, unknown>;

describe("antigravity discovery via aicode fetchConfig", () => {
	it("returns active agent experiences in agySurfaceConfig order and drops disabled/non-agent entries", async () => {
		const mockFetcher = (async () =>
			new Response(JSON.stringify(FETCH_CONFIG_PAYLOAD), { status: 200 })) as unknown as typeof fetch;

		const models = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: ENDPOINT,
			fetcher: mockFetcher,
		});

		expect(models).not.toBeNull();
		expect(models!.map(m => m.id)).toEqual([
			"gemini-3.8-flash-medium",
			"claude-sonnet-5-5-low",
			"gpt-oss-120b-medium",
		]);
		expect(models!.some(m => m.id === "gemini-4-carbon-disabled")).toBe(false);
		expect(models!.some(m => m.id === "gemini-3.1-flash-image")).toBe(false);
	});

	it("normalizes limits, modalities, and thinking configs from fetchConfig experiences", async () => {
		const mockFetcher = (async () =>
			new Response(JSON.stringify(FETCH_CONFIG_PAYLOAD), { status: 200 })) as unknown as typeof fetch;

		const models = await fetchAntigravityDiscoveryModels({
			token: "test-token",
			endpoint: ENDPOINT,
			fetcher: mockFetcher,
		});

		const gemini = models!.find(m => m.id === "gemini-3.8-flash-medium");
		expect(gemini?.api).toBe("google-gemini-cli");
		expect(gemini?.provider).toBe("google-antigravity");
		expect(gemini?.baseUrl).toBe(ENDPOINT);
		expect(gemini?.reasoning).toBe(true);
		expect(gemini?.input).toEqual(["text", "image"]);
		expect(gemini?.contextWindow).toBe(1_048_576);
		expect(gemini?.maxTokens).toBe(65_536);
		expect(gemini?.thinking).toEqual({
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		});

		const gpt = models!.find(m => m.id === "gpt-oss-120b-medium");
		expect(gpt?.input).toEqual(["text"]);
		expect(gpt?.thinking?.mode).toBe("budget");
	});
});

describe("antigravity discovery static pruning via authoritative fetch", () => {
	it("prunes stale cached models when fetchConfig succeeds", async () => {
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
						baseUrl: "https://cloudcode-pa.googleapis.com",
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

			const mockFetcher = (async () =>
				new Response(JSON.stringify(FETCH_CONFIG_PAYLOAD), { status: 200 })) as unknown as typeof fetch;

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
			expect(ids).toContain("gemini-3.8-flash-medium");
			expect(ids).not.toContain("gemini-3.1-pro-high");
		} finally {
			await rm(tempDir, { recursive: true, force: true });
		}
	});
});
