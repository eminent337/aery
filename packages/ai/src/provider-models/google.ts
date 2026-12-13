import type { ModelManagerOptions } from "../model-manager";
import type { FetchImpl, Model } from "../types";
import { fetchAntigravityDiscoveryModels } from "../utils/discovery/antigravity";
import { fetchGeminiModels } from "../utils/discovery/gemini";

export interface GoogleModelManagerConfig {
	apiKey?: string;
}

export interface GoogleVertexModelManagerConfig {
	apiKey?: string;
	project?: string;
	location?: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

export interface GoogleAntigravityModelManagerConfig {
	oauthToken?: string;
	resolveToken?: () => Promise<string | undefined> | string | undefined;
	resolveTokens?: () => Promise<string[]> | string[];
	onTokenModelsDiscovered?: (token: string, models: Model<"google-gemini-cli">[]) => void;
	cacheKeySalt?: string;
	endpoint?: string;
}

export interface GoogleGeminiCliModelManagerConfig {
	oauthToken?: string;
	resolveToken?: () => Promise<string | undefined> | string | undefined;
	endpoint?: string;
}

const CLOUD_CODE_ASSIST_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const DAILY_ANTIGRAVITY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";

export function googleModelManagerOptions(
	config?: GoogleModelManagerConfig,
): ModelManagerOptions<"google-generative-ai"> {
	const apiKey = config?.apiKey;
	return {
		providerId: "google",
		...(apiKey ? { fetchDynamicModels: () => fetchGeminiModels({ apiKey }) } : undefined),
	};
}

export function googleVertexModelManagerOptions(_config?: GoogleVertexModelManagerConfig): ModelManagerOptions {
	return { providerId: "google-vertex" };
}

export function googleAntigravityModelManagerOptions(
	config?: GoogleAntigravityModelManagerConfig,
): ModelManagerOptions<"google-gemini-cli"> {
	const hasAuth = Boolean(config?.oauthToken || config?.resolveToken || config?.resolveTokens);
	const cacheKeySalt =
		config?.cacheKeySalt ?? (config?.oauthToken ? Bun.hash(config.oauthToken).toString(36) : undefined);
	const endpoint = config?.endpoint ?? DAILY_ANTIGRAVITY_ENDPOINT;
	return {
		providerId: "google-antigravity",
		// The Antigravity discovery endpoint is the authoritative catalog for the
		// active account: Free vs Pro accounts receive different entitled models.
		dynamicModelsAuthoritative: true,
		cacheTtlMs: 5 * 60 * 1000,
		...(cacheKeySalt ? { cacheKeySalt } : undefined),
		...(hasAuth
			? {
					fetchDynamicModels: async () => {
						if (config?.resolveTokens) {
							const rawTokens = await config.resolveTokens();
							const tokens = [...new Set(rawTokens.filter(t => typeof t === "string" && t.length > 0))];
							if (tokens.length === 0) {
								return null;
							}
							const results = await Promise.allSettled(
								tokens.map(async token => {
									const models = await fetchAntigravityDiscoveryModels({ token, endpoint });
									if (models && models.length > 0) {
										config.onTokenModelsDiscovered?.(token, models);
									}
									return models;
								}),
							);
							const catalogs = results
								.filter(
									(r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof fetchAntigravityDiscoveryModels>>> =>
										r.status === "fulfilled",
								)
								.map(r => r.value)
								.filter((models): models is NonNullable<typeof models> => Array.isArray(models) && models.length > 0);
							if (catalogs.length === 0) {
								return null;
							}
							// Sort richest catalog first so Pro model ordering is preserved when merging multi-account pools.
							catalogs.sort((a, b) => b.length - a.length);
							const merged = new Map<string, (typeof catalogs)[number][number]>();
							for (const catalog of catalogs) {
								for (const model of catalog) {
									if (!merged.has(model.id)) {
										merged.set(model.id, model);
									}
								}
							}
							return [...merged.values()];
						}
						const token = config?.resolveToken ? await config.resolveToken() : config?.oauthToken;
						if (!token) {
							return null;
						}
						return fetchAntigravityDiscoveryModels({
							token,
							endpoint,
						});
					},
				}
			: undefined),
	};
}

export function googleGeminiCliModelManagerOptions(
	config?: GoogleGeminiCliModelManagerConfig,
): ModelManagerOptions<"google-gemini-cli"> {
	const hasAuth = Boolean(config?.oauthToken || config?.resolveToken);
	const endpoint = config?.endpoint ?? CLOUD_CODE_ASSIST_ENDPOINT;
	return {
		providerId: "google-gemini-cli",
		...(hasAuth
			? {
					fetchDynamicModels: async () => {
						const token = config?.resolveToken ? await config.resolveToken() : config?.oauthToken;
						if (!token) {
							return null;
						}
						const models = await fetchAntigravityDiscoveryModels({
							token,
							endpoint,
							includeDefaultModels: true,
						});
						if (models === null) {
							return null;
						}
						return models.map(m => ({
							...m,
							provider: "google-gemini-cli" as const,
							baseUrl: endpoint,
						}));
					},
				}
			: undefined),
	};
}
