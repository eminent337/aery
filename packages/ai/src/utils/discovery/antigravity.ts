import * as z from "zod/v4";
import { Effort } from "../../model-thinking";
import { getAntigravityUserAgent } from "../../providers/google-gemini-headers";
import type { Model, ThinkingConfig } from "../../types";
import { toPositiveNumber } from "../../utils";

export const AICODE_ENDPOINT = "https://aicode.googleapis.com";
const FETCH_CONFIG_PATH = "/v1alpha:fetchConfig";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;

/**
 * Legacy export kept empty: Antigravity models are now discovered authoritatively
 * from `https://aicode.googleapis.com/v1alpha:fetchConfig` (matching `agy`), so
 * unentitled static models are never injected.
 */
export const DEFAULT_ANTIGRAVITY_STATIC_MODELS: readonly Omit<Model<"google-gemini-cli">, "baseUrl">[] = [];

export interface AicodeThinkingConfig {
	includeThoughts?: boolean;
	thinkingLevel?: string;
	thinkingBudget?: number;
	minThinkingBudget?: number;
}

export interface AicodeExperienceModel {
	modelId?: string;
	name?: string;
	displayName?: string;
	baseModelId?: string;
	version?: string;
	description?: string;
	inputTokenLimit?: number;
	outputTokenLimit?: number;
	supportedThinkingLevels?: string[];
	supportedFeatures?: string[];
	generationConfig?: {
		thinkingConfig?: AicodeThinkingConfig;
		maxOutputTokens?: number;
	};
	modelProvider?: string;
}

export interface AicodeExperienceSurfaceConfig {
	clientModelEnumName?: string;
	disabled?: boolean;
}

export interface AicodeExperience {
	name?: string;
	model?: AicodeExperienceModel;
	surfaceConfig?: AicodeExperienceSurfaceConfig;
}

export interface AicodeFetchConfigResponse {
	availableExperiences?: AicodeExperience[];
	agySurfaceConfig?: {
		agentExperiences?: {
			experienceNames?: string[];
			defaultExperience?: string;
		};
	};
}

const AicodeThinkingConfigSchema: z.ZodType<AicodeThinkingConfig> = z
	.object({
		includeThoughts: z.preprocess(v => (typeof v === "boolean" ? v : undefined), z.boolean().optional()),
		thinkingLevel: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		thinkingBudget: z.preprocess(
			v => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
			z.number().optional(),
		),
		minThinkingBudget: z.preprocess(
			v => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
			z.number().optional(),
		),
	})
	.loose();

const AicodeExperienceModelSchema: z.ZodType<AicodeExperienceModel> = z
	.object({
		modelId: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		name: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		displayName: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		baseModelId: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		version: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		description: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		inputTokenLimit: z.preprocess(
			v => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
			z.number().optional(),
		),
		outputTokenLimit: z.preprocess(
			v => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
			z.number().optional(),
		),
		supportedThinkingLevels: z.preprocess(
			v => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined),
			z.array(z.string()).optional(),
		),
		supportedFeatures: z.preprocess(
			v => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined),
			z.array(z.string()).optional(),
		),
		generationConfig: z.preprocess(
			v => (typeof v === "object" && v !== null ? v : undefined),
			z
				.object({
					thinkingConfig: AicodeThinkingConfigSchema.optional(),
					maxOutputTokens: z.preprocess(
						v => (typeof v === "number" && Number.isFinite(v) ? v : undefined),
						z.number().optional(),
					),
				})
				.loose()
				.optional(),
		),
		modelProvider: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
	})
	.loose();

const AicodeExperienceSchema: z.ZodType<AicodeExperience> = z
	.object({
		name: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
		model: AicodeExperienceModelSchema.optional(),
		surfaceConfig: z.preprocess(
			v => (typeof v === "object" && v !== null ? v : undefined),
			z
				.object({
					clientModelEnumName: z.preprocess(v => (typeof v === "string" ? v : undefined), z.string().optional()),
					disabled: z.preprocess(v => (typeof v === "boolean" ? v : undefined), z.boolean().optional()),
				})
				.loose()
				.optional(),
		),
	})
	.loose();

const AicodeFetchConfigResponseSchema: z.ZodType<AicodeFetchConfigResponse> = z
	.object({
		availableExperiences: z.preprocess(
			v => (Array.isArray(v) ? v : undefined),
			z
				.array(z.unknown())
				.transform(items =>
					items.flatMap(item => {
						const parsed = AicodeExperienceSchema.safeParse(item);
						return parsed.success ? [parsed.data] : [];
					}),
				)
				.optional(),
		),
		agySurfaceConfig: z.preprocess(
			v => (typeof v === "object" && v !== null ? v : undefined),
			z
				.object({
					agentExperiences: z.preprocess(
						v => (typeof v === "object" && v !== null ? v : undefined),
						z
							.object({
								experienceNames: z.preprocess(
									v => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined),
									z.array(z.string()).optional(),
								),
								defaultExperience: z.preprocess(
									v => (typeof v === "string" ? v : undefined),
									z.string().optional(),
								),
							})
							.loose()
							.optional(),
					),
				})
				.loose()
				.optional(),
		),
	})
	.loose();

/**
 * Options for fetching Antigravity discovery models from `aicode.googleapis.com`.
 */
export interface FetchAntigravityDiscoveryModelsOptions {
	/** OAuth access token used as `Authorization: Bearer <token>`. */
	token: string;
	/** Optional endpoint override. Defaults to `https://aicode.googleapis.com`. */
	endpoint?: string;
	/** Deprecated and ignored. */
	project?: string;
	/** Optional user agent override. */
	userAgent?: string;
	/** Optional abort signal for request cancellation. */
	signal?: AbortSignal;
	/** Optional fetch implementation override for tests. */
	fetcher?: typeof fetch;
	/** Deprecated and ignored (catalog is authoritative from fetchConfig). */
	includeDefaultModels?: boolean;
}

function mapAicodeThinkingLevelToEffort(level: string | undefined): Effort | undefined {
	switch (level?.toUpperCase()) {
		case "MINIMAL":
			return Effort.Minimal;
		case "LOW":
			return Effort.Low;
		case "MEDIUM":
			return Effort.Medium;
		case "HIGH":
			return Effort.High;
		case "XHIGH":
			return Effort.XHigh;
		default:
			return undefined;
	}
}

function buildThinkingConfig(expModel: AicodeExperienceModel): ThinkingConfig | undefined {
	const features = new Set(expModel.supportedFeatures ?? []);
	const tc = expModel.generationConfig?.thinkingConfig;
	const supportsThinking = features.has("THINKING") || tc !== undefined;
	if (!supportsThinking) return undefined;

	const fixedEffort = mapAicodeThinkingLevelToEffort(tc?.thinkingLevel);
	if (fixedEffort !== undefined) {
		return {
			mode: "google-level",
			minLevel: fixedEffort,
			maxLevel: fixedEffort,
		};
	}

	if (features.has("THINKING_LEVEL") && expModel.supportedThinkingLevels?.length) {
		const levels = expModel.supportedThinkingLevels
			.map(mapAicodeThinkingLevelToEffort)
			.filter((e): e is Effort => e !== undefined);
		if (levels.length > 0) {
			return {
				mode: "google-level",
				minLevel: levels[0],
				maxLevel: levels[levels.length - 1],
				levels,
			};
		}
	}

	if (tc?.thinkingBudget !== undefined) {
		return {
			mode: "budget",
			minLevel: Effort.Low,
			maxLevel: Effort.High,
		};
	}

	return undefined;
}

/**
 * Fetches discoverable Antigravity models from `https://aicode.googleapis.com/v1alpha:fetchConfig`
 * (the same endpoint and `agySurfaceConfig.agentExperiences` catalog used by `agy`).
 *
 * Returns `null` on network/payload/auth failures.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchAntigravityDiscoveryModels(
	options: FetchAntigravityDiscoveryModelsOptions,
): Promise<Model<"google-gemini-cli">[] | null> {
	const fetcher = options.fetcher ?? fetch;
	const rawEndpoint = options.endpoint?.trim();
	const endpoint =
		rawEndpoint && !rawEndpoint.includes("cloudcode-pa.googleapis.com")
			? trimTrailingSlashes(rawEndpoint)
			: AICODE_ENDPOINT;

	let response: Response;
	try {
		response = await fetcher(`${endpoint}${FETCH_CONFIG_PATH}`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${options.token}`,
				"User-Agent": options.userAgent ?? getAntigravityUserAgent(),
			},
			signal: options.signal,
		});
	} catch {
		return null;
	}

	if (!response.ok) {
		return null;
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		return null;
	}

	const parsed = AicodeFetchConfigResponseSchema.safeParse(payload);
	if (!parsed.success) {
		return null;
	}

	const experiences = parsed.data.availableExperiences ?? [];
	const byName = new Map<string, AicodeExperience>();
	for (const exp of experiences) {
		if (exp.name) {
			byName.set(exp.name, exp);
		}
	}

	const agentNames = parsed.data.agySurfaceConfig?.agentExperiences?.experienceNames;
	const orderedExperiences: AicodeExperience[] =
		agentNames && agentNames.length > 0
			? agentNames.map(name => byName.get(name)).filter((e): e is AicodeExperience => e !== undefined)
			: experiences;

	const models: Model<"google-gemini-cli">[] = [];
	const seenIds = new Set<string>();

	for (const exp of orderedExperiences) {
		const id = exp.name?.trim();
		if (!id || seenIds.has(id)) continue;
		if (exp.surfaceConfig?.disabled === true) continue;
		if (!exp.model) continue;

		seenIds.add(id);
		const expModel = exp.model;
		const features = new Set(expModel.supportedFeatures ?? []);
		const supportsImages = features.has("IMAGE_INPUT");
		const thinking = buildThinkingConfig(expModel);
		const reasoning = features.has("THINKING") || thinking !== undefined;

		models.push({
			id,
			name: expModel.displayName ? `${expModel.displayName} (Antigravity)` : `${id} (Antigravity)`,
			api: "google-gemini-cli",
			provider: "google-antigravity",
			baseUrl: endpoint,
			reasoning,
			input: supportsImages ? ["text", "image"] : ["text"],
			cost: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow: toPositiveNumber(expModel.inputTokenLimit, DEFAULT_CONTEXT_WINDOW),
			maxTokens: toPositiveNumber(
				expModel.outputTokenLimit ?? expModel.generationConfig?.maxOutputTokens,
				DEFAULT_MAX_TOKENS,
			),
			...(thinking ? { thinking } : {}),
		});
	}

	return models;
}

function trimTrailingSlashes(value: string): string {
	return value.replace(/\/+$/, "");
}
