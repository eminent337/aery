import * as z from "zod/v4";
import { Effort } from "../../model-thinking";
import { getAntigravityUserAgent } from "../../providers/google-gemini-headers";
import type { Model, ThinkingConfig } from "../../types";
import { toPositiveNumber } from "../../utils";

export const DAILY_ANTIGRAVITY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
const DEFAULT_ANTIGRAVITY_DISCOVERY_ENDPOINTS = [
	DAILY_ANTIGRAVITY_ENDPOINT,
	"https://cloudcode-pa.googleapis.com",
] as const;
const LOAD_CODE_ASSIST_PATH = "/v1internal:loadCodeAssist";
const FETCH_AVAILABLE_MODELS_PATH = "/v1internal:fetchAvailableModels";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;
const DEFAULT_PROJECT = "aicode-consumers";

/**
 * Legacy export kept empty: Antigravity models are discovered authoritatively
 * from `https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels`
 * using the exact `agy` `aidev_client` User-Agent header.
 */
export const DEFAULT_ANTIGRAVITY_STATIC_MODELS: readonly Omit<Model<"google-gemini-cli">, "baseUrl">[] = [];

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

export interface AntigravityDiscoveryAgentModelGroup {
	modelIds?: string[];
}

export interface AntigravityDiscoveryAgentModelSort {
	groups?: AntigravityDiscoveryAgentModelGroup[];
}

export interface AntigravityDiscoveryApiResponse {
	models?: Record<string, AntigravityDiscoveryApiModel>;
	agentModelSorts?: AntigravityDiscoveryAgentModelSort[];
	defaultAgentModelId?: string;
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

export interface FetchAntigravityDiscoveryModelsOptions {
	token: string;
	endpoint?: string;
	project?: string;
	userAgent?: string;
	signal?: AbortSignal;
	fetcher?: typeof fetch;
	includeDefaultModels?: boolean;
}

function inferThinkingConfig(modelId: string, model: AntigravityDiscoveryApiModel): ThinkingConfig | undefined {
	if (!model.supportsThinking) return undefined;
	const lower = modelId.toLowerCase();

	// Gemini 3+/4 and Claude 5.5 variants encode fixed thinking level in the ID suffix
	if (lower.startsWith("gemini-4-") || lower.startsWith("gemini-3") || lower.startsWith("claude-")) {
		if (lower.endsWith("-xhigh") || lower.endsWith("-max")) {
			return { mode: "google-level", minLevel: Effort.XHigh, maxLevel: Effort.XHigh };
		}
		if (lower.endsWith("-high")) {
			return { mode: "google-level", minLevel: Effort.High, maxLevel: Effort.High };
		}
		if (lower.endsWith("-medium")) {
			return { mode: "google-level", minLevel: Effort.Medium, maxLevel: Effort.Medium };
		}
		if (lower.endsWith("-low")) {
			return { mode: "google-level", minLevel: Effort.Low, maxLevel: Effort.Low };
		}
		return { mode: "google-level", minLevel: Effort.Low, maxLevel: Effort.High };
	}

	return { mode: "budget", minLevel: Effort.Low, maxLevel: Effort.High };
}

/**
 * Fetches discoverable Antigravity models from `https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels`
 * using the exact `agy` `aidev_client` User-Agent header, returning the active recommended models
 * (Gemini 4 Neon, Argon, Hydrogen, Orchestrator, Claude 5.5, GPT-OSS) in `agy`'s exact order.
 */
export async function fetchAntigravityDiscoveryModels(
	options: FetchAntigravityDiscoveryModelsOptions,
): Promise<Model<"google-gemini-cli">[] | null> {
	const fetcher = options.fetcher ?? fetch;
	const userAgent = options.userAgent ?? getAntigravityUserAgent();
	const rawEndpoint = options.endpoint?.trim();
	const endpoints =
		rawEndpoint && !rawEndpoint.includes("aicode.googleapis.com")
			? [trimTrailingSlashes(rawEndpoint)]
			: DEFAULT_ANTIGRAVITY_DISCOVERY_ENDPOINTS.map(trimTrailingSlashes);

	for (const endpoint of endpoints) {
		let project = options.project?.trim() || DEFAULT_PROJECT;
		try {
			const loadRes = await fetcher(`${endpoint}${LOAD_CODE_ASSIST_PATH}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.token}`,
					"Content-Type": "application/json",
					"User-Agent": userAgent,
				},
				body: JSON.stringify({
					metadata: {
						ideType: "ANTIGRAVITY",
						platform: "PLATFORM_UNSPECIFIED",
						pluginType: "GEMINI",
					},
				}),
				signal: options.signal,
			});
			if (loadRes.ok) {
				const loadData = (await loadRes.json()) as {
					cloudaicompanionProject?: string | { id?: string };
				};
				const resolved =
					typeof loadData.cloudaicompanionProject === "string"
						? loadData.cloudaicompanionProject
						: loadData.cloudaicompanionProject?.id;
				if (resolved && resolved.trim().length > 0) {
					project = resolved.trim();
				}
			}
		} catch {}

		let response: Response;
		try {
			response = await fetcher(`${endpoint}${FETCH_AVAILABLE_MODELS_PATH}`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${options.token}`,
					"Content-Type": "application/json",
					"User-Agent": userAgent,
				},
				body: JSON.stringify({ project }),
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

		const parsed = AntigravityDiscoveryApiResponseSchema.safeParse(payload);
		if (!parsed.success) {
			continue;
		}

		const allModels = parsed.data.models ?? {};
		const deprecatedIds = new Set(Object.keys(parsed.data.deprecatedModelIds ?? {}));
		const sortedIds = (parsed.data.agentModelSorts ?? []).flatMap(sort =>
			(sort.groups ?? []).flatMap(group => group.modelIds ?? []),
		);

		const orderedIds: string[] = [];
		const seen = new Set<string>();
		const pushIfUsable = (modelId: string) => {
			if (seen.has(modelId)) return;
			if (deprecatedIds.has(modelId)) return;
			if (modelId.endsWith("-disabled")) return;
			const meta = allModels[modelId];
			if (!meta || meta.isInternal === true) return;
			seen.add(modelId);
			orderedIds.push(modelId);
		};

		if (sortedIds.length > 0) {
			for (const id of sortedIds) pushIfUsable(id);
			if (parsed.data.defaultAgentModelId) pushIfUsable(parsed.data.defaultAgentModelId);
		} else {
			for (const id of Object.keys(allModels)) pushIfUsable(id);
		}

		const models: Model<"google-gemini-cli">[] = [];
		for (const modelId of orderedIds) {
			const meta = allModels[modelId]!;
			const supportsImages = meta.supportsImages === true;
			const thinking = inferThinkingConfig(modelId, meta);
			models.push({
				id: modelId,
				name: meta.displayName ? `${meta.displayName} (Antigravity)` : `${modelId} (Antigravity)`,
				api: "google-gemini-cli",
				provider: "google-antigravity",
				baseUrl: endpoint,
				reasoning: meta.supportsThinking === true,
				input: supportsImages ? ["text", "image"] : ["text"],
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
				},
				contextWindow: toPositiveNumber(meta.maxTokens, DEFAULT_CONTEXT_WINDOW),
				maxTokens: toPositiveNumber(meta.maxOutputTokens, DEFAULT_MAX_TOKENS),
				...(thinking ? { thinking } : {}),
			});
		}

		return models;
	}

	return null;
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}
