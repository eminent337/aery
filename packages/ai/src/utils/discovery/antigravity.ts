import * as z from "zod/v4";
import { Effort } from "../../model-thinking";
import { getAntigravityUserAgent } from "../../providers/google-gemini-headers";
import type { Model } from "../../types";
import { toPositiveNumber } from "../../utils";

const DEFAULT_ANTIGRAVITY_DISCOVERY_ENDPOINTS = [
	"https://cloudcode-pa.googleapis.com",
	"https://daily-cloudcode-pa.googleapis.com",
	"https://daily-cloudcode-pa.sandbox.googleapis.com",
] as const;
const FETCH_AVAILABLE_MODELS_PATH = "/v1internal:fetchAvailableModels";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
const ANTIGRAVITY_DISCOVERY_DENYLIST = new Set([
	"chat_20706",
	"chat_23310",
	"gemini-2.5-flash-thinking",
	"gemini-3-pro-low",
	"gemini-2.5-pro",
]);

/**
 * Built-in static models for Google Antigravity that are always surfaced
 * alongside dynamic endpoint models (matches agy's defaultmodels.ModelInfos).
 */
export const DEFAULT_ANTIGRAVITY_STATIC_MODELS: readonly Omit<Model<"google-gemini-cli">, "baseUrl">[] = [
	{
		id: "gemini-3.8-flash-high",
		name: "Gemini 3.8 Flash (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-3.8-flash-medium",
		name: "Gemini 3.8 Flash (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "gemini-3.8-flash-low",
		name: "Gemini 3.8 Flash (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Minimal,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-4-argon",
		name: "Gemini 4 Argon (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-4-argon-low",
		name: "Gemini 4 Argon (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "gemini-4-argon-medium",
		name: "Gemini 4 Argon (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "gemini-4-argon-high",
		name: "Gemini 4 Argon (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-4-neon-low",
		name: "Gemini 4 Neon (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "gemini-4-neon-medium",
		name: "Gemini 4 Neon (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "gemini-4-neon-high",
		name: "Gemini 4 Neon (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-4-neon-xhigh",
		name: "Gemini 4 Neon (XHigh) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.XHigh,
			maxLevel: Effort.XHigh,
		},
	},
	{
		id: "gemini-4-hydrogen-low",
		name: "Gemini 4 Hydrogen (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "gemini-4-hydrogen-medium",
		name: "Gemini 4 Hydrogen (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "gemini-4-hydrogen-high",
		name: "Gemini 4 Hydrogen (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "gemini-4-hydrogen-xhigh",
		name: "Gemini 4 Hydrogen (XHigh) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.XHigh,
			maxLevel: Effort.XHigh,
		},
	},
	{
		id: "gemini-4-carbon-low",
		name: "Gemini 4 Carbon (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "gemini-4-carbon-medium",
		name: "Gemini 4 Carbon (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "gemini-4-carbon-high",
		name: "Gemini 4 Carbon (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
		thinking: {
			mode: "google-level",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "claude-opus-5-5-low",
		name: "Claude Opus 5.5 (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "claude-opus-5-5-medium",
		name: "Claude Opus 5.5 (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "claude-opus-5-5-high",
		name: "Claude Opus 5.5 (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "claude-opus-5-5-max",
		name: "Claude Opus 5.5 (Max) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.XHigh,
			maxLevel: Effort.XHigh,
		},
	},
	{
		id: "claude-sonnet-5-5-low",
		name: "Claude Sonnet 5.5 (Low) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.Low,
			maxLevel: Effort.Low,
		},
	},
	{
		id: "claude-sonnet-5-5-medium",
		name: "Claude Sonnet 5.5 (Medium) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.Medium,
			maxLevel: Effort.Medium,
		},
	},
	{
		id: "claude-sonnet-5-5-high",
		name: "Claude Sonnet 5.5 (High) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.High,
			maxLevel: Effort.High,
		},
	},
	{
		id: "claude-sonnet-5-5-max",
		name: "Claude Sonnet 5.5 (Max) (Antigravity)",
		api: "google-gemini-cli",
		provider: "google-antigravity",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		thinking: {
			mode: "budget",
			minLevel: Effort.XHigh,
			maxLevel: Effort.XHigh,
		},
	},
];

/**
 * Raw model metadata returned by Antigravity's `fetchAvailableModels` endpoint.
 */
export interface AntigravityDiscoveryApiModel {
	displayName?: string;
	supportsImages?: boolean;
	supportsThinking?: boolean;
	thinkingBudget?: number;
	recommended?: boolean;
	maxTokens?: number;
	maxOutputTokens?: number;
	model?: string;
	apiProvider?: string;
	modelProvider?: string;
	isInternal?: boolean;
	supportsVideo?: boolean;
}

/**
 * Grouping metadata used by Antigravity to surface recommended model ids.
 */
export interface AntigravityDiscoveryAgentModelGroup {
	modelIds?: string[];
}

/**
 * Sort/group metadata used by Antigravity to surface recommended model ids.
 */
export interface AntigravityDiscoveryAgentModelSort {
	groups?: AntigravityDiscoveryAgentModelGroup[];
}

/**
 * Response payload returned by Antigravity's `fetchAvailableModels` endpoint.
 */
export interface AntigravityDiscoveryApiResponse {
	models?: Record<string, AntigravityDiscoveryApiModel>;
	agentModelSorts?: AntigravityDiscoveryAgentModelSort[];
	/** Preferred agent model id chosen by Antigravity (surfaced as active even without a group/recommended flag). */
	defaultAgentModelId?: string;
	/** Model ids that Antigravity has deprecated, mapped to replacement metadata. */
	deprecatedModelIds?: Record<string, unknown>;
}
const AntigravityDiscoveryApiModelSchema: z.ZodType<AntigravityDiscoveryApiModel> = z
	.object({
		displayName: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		supportsImages: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		supportsThinking: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		thinkingBudget: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		recommended: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		maxTokens: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		maxOutputTokens: z.preprocess(
			value => (typeof value === "number" && Number.isFinite(value) ? value : undefined),
			z.number().optional(),
		),
		model: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		apiProvider: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		modelProvider: z.preprocess(value => (typeof value === "string" ? value : undefined), z.string().optional()),
		isInternal: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
		supportsVideo: z.preprocess(value => (typeof value === "boolean" ? value : undefined), z.boolean().optional()),
	})
	.loose();
const AntigravityDiscoveryAgentModelGroupSchema: z.ZodType<AntigravityDiscoveryAgentModelGroup> = z
	.object({
		modelIds: z.preprocess(
			value =>
				Array.isArray(value)
					? value.filter((modelId): modelId is string => typeof modelId === "string")
					: undefined,
			z.array(z.string()).optional(),
		),
	})
	.loose();
const AntigravityDiscoveryAgentModelSortSchema: z.ZodType<AntigravityDiscoveryAgentModelSort> = z
	.object({
		groups: z.preprocess(
			value => (Array.isArray(value) ? value : undefined),
			z
				.array(z.unknown())
				.transform(groups =>
					groups.flatMap(group => {
						const parsedGroup = AntigravityDiscoveryAgentModelGroupSchema.safeParse(group);
						return parsedGroup.success ? [parsedGroup.data] : [];
					}),
				)
				.optional(),
		),
	})
	.loose();
const AntigravityDiscoveryApiResponseSchema: z.ZodType<AntigravityDiscoveryApiResponse> = z
	.object({
		models: z.preprocess(
			value => (typeof value === "object" && value !== null ? value : undefined),
			z
				.record(z.string(), z.unknown())
				.transform(models => {
					const normalized: Record<string, AntigravityDiscoveryApiModel> = {};
					for (const [modelId, modelValue] of Object.entries(models)) {
						if (typeof modelValue !== "object" || modelValue === null) {
							continue;
						}
						const parsedModel = AntigravityDiscoveryApiModelSchema.safeParse(modelValue);
						if (parsedModel.success) {
							normalized[modelId] = parsedModel.data;
						}
					}
					return normalized;
				})
				.optional(),
		),
		agentModelSorts: z.preprocess(
			value => (Array.isArray(value) ? value : undefined),
			z
				.array(z.unknown())
				.transform(sorts =>
					sorts.flatMap(sort => {
						const parsedSort = AntigravityDiscoveryAgentModelSortSchema.safeParse(sort);
						return parsedSort.success ? [parsedSort.data] : [];
					}),
				)
				.optional(),
		),
		defaultAgentModelId: z.preprocess(
			value => (typeof value === "string" ? value : undefined),
			z.string().optional(),
		),
		deprecatedModelIds: z.preprocess(
			value => (typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined),
			z.record(z.string(), z.unknown()).optional(),
		),
	})
	.loose();

/**
 * Options for fetching Antigravity discovery models.
 */
export interface FetchAntigravityDiscoveryModelsOptions {
	/** OAuth access token used as `Authorization: Bearer <token>`. */
	token: string;
	/** Optional endpoint override. Defaults to Antigravity fallback endpoints. */
	endpoint?: string;
	/** Deprecated and ignored for antigravity discovery parity. */
	project?: string;
	/** Optional user agent override. */
	userAgent?: string;
	/** Optional abort signal for request cancellation. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetcher?: typeof fetch;
	/** When true, merges built-in static models (like Gemini 4 Argon) alongside dynamic models. */
	includeDefaultModels?: boolean;
}

/**
 * Fetches discoverable Antigravity models and normalizes them into canonical model entries.
 *
 * Returns `null` on network/payload/auth failures.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchAntigravityDiscoveryModels(
	options: FetchAntigravityDiscoveryModelsOptions,
): Promise<Model<"google-gemini-cli">[] | null> {
	const fetcher = options.fetcher ?? fetch;
	const endpoints = options.endpoint
		? [trimTrailingSlashes(options.endpoint)]
		: DEFAULT_ANTIGRAVITY_DISCOVERY_ENDPOINTS.map(trimTrailingSlashes);

	for (const endpoint of endpoints) {
		let response: Response;
		try {
			// Perform loadCodeAssist handshake prior to model discovery to match agy client negotiation
			await fetcher(`${endpoint}/v1internal:loadCodeAssist`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.token}`,
					"Content-Type": "application/json",
					"User-Agent": options.userAgent ?? getAntigravityUserAgent(),
				},
				body: JSON.stringify({
					metadata: {
						ideType: "ANTIGRAVITY",
						platform: "PLATFORM_UNSPECIFIED",
						pluginType: "GEMINI",
					},
				}),
				signal: options.signal,
			}).catch(() => {});

			response = await fetcher(`${endpoint}${FETCH_AVAILABLE_MODELS_PATH}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.token}`,
					"Content-Type": "application/json",
					"User-Agent": options.userAgent ?? getAntigravityUserAgent(),
				},
				body: JSON.stringify({}),
				signal: options.signal,
			});
		} catch {
			continue;
		}

		if (!response.ok) {
			continue;
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			continue;
		}

		const parsed = parseAntigravityDiscoveryResponse(payload);
		if (!parsed) {
			continue;
		}

		const deprecatedIds = new Set(Object.keys(parsed.deprecatedModelIds ?? {}));

		const models: Model<"google-gemini-cli">[] = [];

		for (const [modelId, model] of Object.entries(parsed.models ?? {})) {
			if (ANTIGRAVITY_DISCOVERY_DENYLIST.has(modelId)) {
				continue;
			}
			if (deprecatedIds.has(modelId)) {
				continue;
			}
			const supportsImages = model.supportsImages === true;
			models.push({
				id: modelId,
				name: model.displayName ? `${model.displayName} (Antigravity)` : modelId,
				api: "google-gemini-cli",
				provider: "google-antigravity",
				baseUrl: endpoint,
				reasoning: model.supportsThinking === true,
				input: supportsImages ? ["text", "image"] : ["text"],
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
				},
				contextWindow: toPositiveNumber(model.maxTokens, DEFAULT_CONTEXT_WINDOW),
				maxTokens: toPositiveNumber(model.maxOutputTokens, DEFAULT_MAX_TOKENS),
			});
		}

		// When requested, inject built-in Antigravity models (e.g. Gemini 4 Argon) that
		// Google maintains in defaultmodels but omits from the raw dynamic listing payload.
		if (options.includeDefaultModels) {
			const seenIds = new Set(models.map(m => m.id));
			for (const defModel of DEFAULT_ANTIGRAVITY_STATIC_MODELS) {
				if (!seenIds.has(defModel.id) && !ANTIGRAVITY_DISCOVERY_DENYLIST.has(defModel.id) && !deprecatedIds.has(defModel.id)) {
					models.push({
						...defModel,
						baseUrl: endpoint,
					});
				}
			}
		}

		models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
		return models;
	}

	return null;
}

function parseAntigravityDiscoveryResponse(value: unknown): AntigravityDiscoveryApiResponse | null {
	const parsed = AntigravityDiscoveryApiResponseSchema.safeParse(value);
	if (!parsed.success) {
		return null;
	}
	return parsed.data;
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}
