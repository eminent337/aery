/**
 * Google Gemini CLI / Antigravity provider.
 * Shared implementation for both google-gemini-cli and google-antigravity providers.
 * Uses the Cloud Code Assist API endpoint to access Gemini and Claude models.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { scheduler } from "node:timers/promises";
import { extractHttpStatusFromError, fetchWithRetry, readSseJson } from "@aryee337/aery-utils";
import { calculateCost } from "../models";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "../types";
import { normalizeSystemPrompts } from "../utils";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { appendRawHttpRequestDumpFor400, type RawHttpRequestDump, withHttpStatus } from "../utils/http-inspector";
// Refresh is the sole responsibility of AuthStorage (broker-aware, single-flighted);
// the stream provider trusts the access token threaded through `options.apiKey`.
import { normalizeSchemaForAeryClaude } from "../utils/schema";
import { ANTIGRAVITY_SYSTEM_INSTRUCTION, getAntigravityUserAgent, getGeminiCliHeaders } from "./google-gemini-headers";
import type { Content, FunctionCallingConfigMode, ThinkingConfig } from "./google-shared";
import {
	convertMessages,
	convertTools,
	type GoogleThinkingLevel,
	isThinkingPart,
	mapStopReasonString,
	mapToolChoice,
	nextToolCallId,
	pushBlockEndEvent,
	pushToolCallEvents,
	retainThoughtSignature,
	startTextOrThinkingBlock,
} from "./google-shared";

/**
 * Thinking level for Gemini 3 models. Re-exported from `google-shared` so existing
 * `import { GoogleThinkingLevel } from "./google-gemini-cli"` callers keep working.
 */
export type { GoogleThinkingLevel };

export interface GoogleGeminiCliOptions extends StreamOptions {
	/**
	 * Tool selection mode. String forms map directly to Gemini
	 * `FunctionCallingConfigMode`. The object form forces a single named tool —
	 * `mode: "ANY"` is wire-required when `allowedFunctionNames` is set.
	 */
	toolChoice?: "auto" | "none" | "any" | { mode: "ANY"; allowedFunctionNames: [string, ...string[]] };
	/**
	 * Thinking/reasoning configuration.
	 * - Gemini 2.x models: use `budgetTokens` to set the thinking budget
	 * - Gemini 3 models (gemini-3-pro-*, gemini-3-flash-*): use `level` instead
	 *
	 * When using `streamSimple`, this is handled automatically based on the model.
	 */
	thinking?: {
		enabled: boolean;
		/** Thinking budget in tokens. Use for Gemini 2.x models. */
		budgetTokens?: number;
		/** Thinking level. Use for Gemini 3 models (LOW/HIGH for Pro, MINIMAL/LOW/MEDIUM/HIGH for Flash). */
		level?: GoogleThinkingLevel;
	};
	projectId?: string;
}

const DEFAULT_ENDPOINT = "https://cloudcode-pa.googleapis.com";
const AICODE_ENDPOINT = "https://aicode.googleapis.com";
const AICODE_STREAM_PATH = "/v1alpha:streamGenerateContent?alt=sse";
const AICODE_USER_INFO_PATH = "/v1alpha/userInfo";

/** In-memory cache of resolved `entitlement.userTier` keyed by token fingerprint. */
const aicodeResolvedTierCache = new Map<string, string>();

function aicodeTokenCacheKey(accessToken: string): string {
	return createHash("sha256").update(accessToken).digest("hex").slice(0, 16);
}

function extractResolvedTierFromError(errorText: string): string | undefined {
	try {
		const parsed = JSON.parse(errorText) as {
			error?: {
				details?: Array<{
					reason?: string;
					metadata?: { resolved_tier?: string };
				}>;
			};
		};
		for (const detail of parsed.error?.details ?? []) {
			if (detail.reason === "USER_TIER_NOT_ENTITLED" && typeof detail.metadata?.resolved_tier === "string") {
				const tier = detail.metadata.resolved_tier.trim();
				if (tier.length > 0) return tier;
			}
		}
	} catch {}
	return undefined;
}

async function resolveAicodeUserTier(
	endpoint: string,
	accessToken: string,
	userAgent: string,
	fetcher: typeof fetch = fetch,
	signal?: AbortSignal,
): Promise<string> {
	const cacheKey = aicodeTokenCacheKey(accessToken);
	const cached = aicodeResolvedTierCache.get(cacheKey);
	if (cached) return cached;

	try {
		const res = await fetcher(`${endpoint}${AICODE_USER_INFO_PATH}`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"User-Agent": userAgent,
			},
			signal,
		});
		if (res.ok) {
			const data = (await res.json()) as { legacyTier?: { id?: string } };
			const tier = data.legacyTier?.id?.trim();
			if (tier) {
				aicodeResolvedTierCache.set(cacheKey, tier);
				return tier;
			}
		}
	} catch {}

	return "standard-tier";
}

export {
	ANTIGRAVITY_SYSTEM_INSTRUCTION,
	getAntigravityUserAgent,
	getGeminiCliHeaders,
	getGeminiCliUserAgent,
} from "./google-gemini-headers";

// Retry configuration
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_EMPTY_STREAM_RETRIES = 2;
const EMPTY_STREAM_BASE_DELAY_MS = 500;
const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;
const CLAUDE_THINKING_BETA_HEADER = "interleaved-thinking-2025-05-14";
const GOOGLE_GEMINI_REFRESH_SKEW_MS = 60_000;
const ANTIGRAVITY_REFRESH_SKEW_MS = 60_000;

let hasPrewarmed = false;
/** Pre-warms DNS and TLS 1.3 socket to eliminate first-token connection latency */
export function prewarmCloudCodeConnection(): void {
	if (hasPrewarmed) return;
	hasPrewarmed = true;
	try {
		fetch(AICODE_ENDPOINT, { method: "HEAD", signal: AbortSignal.timeout(3000) }).catch(() => {});
		fetch(DEFAULT_ENDPOINT, { method: "HEAD", signal: AbortSignal.timeout(3000) }).catch(() => {});
	} catch {}
}

// Auto-trigger background TLS pre-warm asynchronously on import
if (typeof queueMicrotask === "function") {
	queueMicrotask(prewarmCloudCodeConnection);
}

function isClaudeModel(modelId: string): boolean {
	return modelId.toLowerCase().includes("claude");
}

function needsClaudeThinkingBetaHeader(model: Model<"google-gemini-cli">): boolean {
	return model.provider === "google-antigravity" && model.id.startsWith("claude-") && model.reasoning;
}

function shouldInjectAntigravitySystemInstruction(modelId: string): boolean {
	const normalized = modelId.toLowerCase();
	return normalized.includes("claude") || normalized.includes("gemini-3") || normalized.includes("gemini-4");
}

/**
 * Extract a clean, user-friendly error message from Google API error response.
 * Parses JSON error responses and returns just the message field.
 */
function extractErrorMessage(errorText: string): string {
	try {
		const parsed = JSON.parse(errorText) as { error?: { message?: string } };
		if (parsed.error?.message) {
			return parsed.error.message;
		}
	} catch {
		// Not JSON, return as-is
	}
	return errorText;
}

interface GeminiCliApiKeyPayload {
	token?: unknown;
	projectId?: unknown;
	project_id?: unknown;
	refreshToken?: unknown;
	expiresAt?: unknown;
	refresh?: unknown;
	expires?: unknown;
}
interface ParsedGeminiCliCredentials {
	accessToken: string;
	projectId: string;
	refreshToken?: string;
	expiresAt?: number;
}

function normalizeExpiryMs(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return undefined;
	}
	return value < 10_000_000_000 ? value * 1000 : value;
}

export function parseGeminiCliCredentials(apiKeyRaw: string): ParsedGeminiCliCredentials {
	const invalidCredentialsMessage = "Invalid Google Cloud Code Assist credentials. Use /login to re-authenticate.";
	const missingCredentialsMessage =
		"Missing token or projectId in Google Cloud credentials. Use /login to re-authenticate.";

	if (typeof apiKeyRaw === "string" && !apiKeyRaw.trim().startsWith("{")) {
		const token = apiKeyRaw.trim();
		return {
			accessToken: token,
			projectId: "default-cli-project",
		};
	}

	let parsed: GeminiCliApiKeyPayload;
	try {
		parsed = JSON.parse(apiKeyRaw) as GeminiCliApiKeyPayload;
	} catch {
		throw new Error(invalidCredentialsMessage);
	}

	const projectId =
		typeof parsed.projectId === "string"
			? parsed.projectId
			: typeof parsed.project_id === "string"
				? parsed.project_id
				: "default-cli-project";

	const token =
		typeof parsed.token === "string"
			? parsed.token
			: typeof (parsed as Record<string, unknown>).key === "string"
				? ((parsed as Record<string, unknown>).key as string)
				: typeof (parsed as Record<string, unknown>).apiKey === "string"
					? ((parsed as Record<string, unknown>).apiKey as string)
					: undefined;

	if (typeof token !== "string" || !token) {
		throw new Error(missingCredentialsMessage);
	}

	const refreshToken =
		typeof parsed.refreshToken === "string"
			? parsed.refreshToken
			: typeof parsed.refresh === "string"
				? parsed.refresh
				: undefined;
	const expiresAt = normalizeExpiryMs(parsed.expiresAt ?? parsed.expires);

	return {
		accessToken: token,
		projectId,
		refreshToken,
		expiresAt,
	};
}

export function shouldRefreshGeminiCliCredentials(
	expiresAt: number | undefined,
	isAntigravity: boolean,
	nowMs = Date.now(),
): boolean {
	if (expiresAt === undefined) {
		return false;
	}

	const skewMs = isAntigravity ? ANTIGRAVITY_REFRESH_SKEW_MS : GOOGLE_GEMINI_REFRESH_SKEW_MS;
	return nowMs + skewMs >= expiresAt;
}

interface CloudCodeAssistRequest {
	project: string;
	model: string;
	request: {
		contents: Content[];
		sessionId?: string;
		systemInstruction?: { role?: string; parts: { text: string }[] };
		generationConfig?: {
			maxOutputTokens?: number;
			temperature?: number;
			topP?: number;
			topK?: number;
			minP?: number;
			presencePenalty?: number;
			repetitionPenalty?: number;
			thinkingConfig?: ThinkingConfig;
		};
		tools?: { functionDeclarations: Record<string, unknown>[] }[] | undefined;
		toolConfig?: {
			functionCallingConfig: {
				mode: FunctionCallingConfigMode;
				allowedFunctionNames?: string[];
			};
		};
	};
	requestType?: string;
	userAgent?: string;
	requestId?: string;
}

interface AicodeGenerateContentRequest {
	aicode: {
		experience: string;
	};
	entitlement: {
		userTier: string;
	};
	sessionId?: string;
	contents: Content[];
	systemInstruction?: { role?: string; parts: { text: string }[] };
	generationConfig?: CloudCodeAssistRequest["request"]["generationConfig"];
	tools?: { functionDeclarations: Record<string, unknown>[] }[] | undefined;
	toolConfig?: CloudCodeAssistRequest["request"]["toolConfig"];
}

interface CloudCodeAssistResponsePayload {
	candidates?: Array<{
		content?: {
			role: string;
			parts?: Array<{
				text?: string;
				thought?: boolean;
				thoughtSignature?: string;
				functionCall?: {
					name: string;
					args: Record<string, unknown>;
					id?: string;
				};
			}>;
		};
		finishReason?: string;
	}>;
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		thoughtsTokenCount?: number;
		totalTokenCount?: number;
		cachedContentTokenCount?: number;
	};
	modelVersion?: string;
	responseId?: string;
}

interface CloudCodeAssistResponseChunk extends CloudCodeAssistResponsePayload {
	response?: CloudCodeAssistResponsePayload;
	traceId?: string;
}

export const streamGoogleGeminiCli: StreamFunction<"google-gemini-cli"> = (
	model: Model<"google-gemini-cli">,
	context: Context,
	options?: GoogleGeminiCliOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = Date.now();
		let firstTokenTime: number | undefined;

		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "google-gemini-cli" as Api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		let rawRequestDump: RawHttpRequestDump | undefined;

		try {
			const apiKeyRaw = options?.apiKey;
			if (!apiKeyRaw) {
				throw new Error("Google Cloud Code Assist requires OAuth authentication. Use /login to authenticate.");
			}

			const isAntigravity = model.provider === "google-antigravity";
			const parsedCredentials = parseGeminiCliCredentials(apiKeyRaw);
			// AuthStorage already refreshed credentials before threading them
			// here (see {@link OAUTH_REFRESH_SKEW_MS}). If the credential lands
			// expired we bail rather than POSTing a stale token; the next call
			// - driven by AuthStorage's invalidate+retry path - will carry a
			// fresh credential.
			if (
				shouldRefreshGeminiCliCredentials(parsedCredentials.expiresAt, isAntigravity) &&
				parsedCredentials.expiresAt !== undefined &&
				Date.now() >= parsedCredentials.expiresAt
			) {
				throw new Error(
					"OAuth token expired before request - please retry; AuthStorage will refresh on the next attempt.",
				);
			}
			const { accessToken, projectId } = parsedCredentials;

			// If authenticated with a Google API key (starts with AIza or AQ),
			// route through Google Generative AI (Google AI Studio) since Cloud Code Assist
			// endpoints do not accept API keys.
			const isApiKey = accessToken.startsWith("AIza") || accessToken.startsWith("AQ.");
			if (isApiKey) {
				const { streamGoogle } = await import("./google");
				const googleModel = {
					...model,
					api: "google-generative-ai" as const,
					provider: "google",
					input: model.input ?? ["text", "image"],
					baseUrl:
						model.baseUrl && !model.baseUrl.includes("cloudcode-pa")
							? model.baseUrl
							: undefined,
				};
				const subStream = streamGoogle(googleModel as any, context, {
					...options,
					apiKey: accessToken,
				});
				for await (const event of subStream) {
					stream.push(event);
				}
				return;
			}

			const baseUrl = model.baseUrl?.trim();
			const aicodeBaseUrl =
				baseUrl && !baseUrl.includes("cloudcode-pa.googleapis.com")
					? baseUrl.replace(/\/+$/, "")
					: AICODE_ENDPOINT;
			const endpoints = isAntigravity
				? [aicodeBaseUrl]
				: [baseUrl && !baseUrl.includes("aicode.googleapis.com") ? baseUrl.replace(/\/+$/, "") : DEFAULT_ENDPOINT];

			const headers = isAntigravity ? { "User-Agent": getAntigravityUserAgent() } : getGeminiCliHeaders(model.id);

			const requestHeaders = {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				Connection: "keep-alive",
				...headers,
				...(needsClaudeThinkingBetaHeader(model) ? { "anthropic-beta": CLAUDE_THINKING_BETA_HEADER } : {}),
				...(options?.headers ?? {}),
			};

			let requestBody: CloudCodeAssistRequest | AicodeGenerateContentRequest;
			if (isAntigravity) {
				const userTier = await resolveAicodeUserTier(
					aicodeBaseUrl,
					accessToken,
					headers["User-Agent"],
					options?.fetch ?? fetch,
					options?.signal,
				);
				requestBody = buildAicodeRequest(model, context, userTier, options);
			} else {
				requestBody = buildRequest(model, context, projectId, options, false);
			}

			const replacementPayload = await options?.onPayload?.(requestBody, model);
			if (replacementPayload !== undefined) {
				requestBody = replacementPayload as typeof requestBody;
			}
			let requestBodyJson = JSON.stringify(requestBody);
			rawRequestDump = {
				provider: model.provider,
				api: output.api,
				model: model.id,
				method: "POST",
				body: requestBody,
				headers: requestHeaders,
			};

			const streamPath = isAntigravity ? AICODE_STREAM_PATH : "/v1internal:streamGenerateContent?alt=sse";
			let response = await fetchWithRetry(
				attempt => `${endpoints[Math.min(attempt, endpoints.length - 1)]}${streamPath}`,
				{
					method: "POST",
					headers: requestHeaders,
					body: requestBodyJson,
					signal: options?.signal,
					maxAttempts: MAX_RETRIES + 1,
					defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
					maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
					fetch: options?.fetch,
				},
			);
			if (!response.ok && isAntigravity && response.status === 403) {
				const errorText = await response.text();
				const resolvedTier = extractResolvedTierFromError(errorText);
				if (resolvedTier && "entitlement" in requestBody && requestBody.entitlement.userTier !== resolvedTier) {
					aicodeResolvedTierCache.set(aicodeTokenCacheKey(accessToken), resolvedTier);
					requestBody = {
						...requestBody,
						entitlement: { userTier: resolvedTier },
					};
					requestBodyJson = JSON.stringify(requestBody);
					rawRequestDump.body = requestBody;
					response = await fetchWithRetry(
						attempt => `${endpoints[Math.min(attempt, endpoints.length - 1)]}${streamPath}`,
						{
							method: "POST",
							headers: requestHeaders,
							body: requestBodyJson,
							signal: options?.signal,
							maxAttempts: MAX_RETRIES + 1,
							defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
							maxDelayMs: options?.maxRetryDelayMs ?? RATE_LIMIT_BUDGET_MS,
							fetch: options?.fetch,
						},
					);
				} else {
					throw withHttpStatus(
						new Error(`Antigravity AI Code API error (${response.status}): ${extractErrorMessage(errorText)}`),
						response.status,
					);
				}
			}
			if (!response.ok) {
				const errorText = await response.text();
				const apiLabel = isAntigravity ? "Antigravity AI Code API" : "Cloud Code Assist API";
				throw withHttpStatus(
					new Error(`${apiLabel} error (${response.status}): ${extractErrorMessage(errorText)}`),
					response.status,
				);
			}
			const requestUrl = response.url;

			let started = false;
			const ensureStarted = () => {
				if (!started) {
					if (!firstTokenTime) firstTokenTime = Date.now();
					stream.push({ type: "start", partial: output });
					started = true;
				}
			};

			const resetOutput = () => {
				output.content = [];
				output.usage = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				output.stopReason = "stop";
				output.errorMessage = undefined;
				output.timestamp = Date.now();
				started = false;
			};

			const streamResponse = async (activeResponse: Response): Promise<boolean> => {
				if (!activeResponse.body) {
					throw new Error("No response body");
				}

				let hasContent = false;
				let currentBlock: TextContent | ThinkingContent | null = null;
				const blocks = output.content;
				const blockIndex = () => blocks.length - 1;

				for await (const chunk of readSseJson<CloudCodeAssistResponseChunk>(
					activeResponse.body!,
					options?.signal,
					event => options?.onSseEvent?.({ event: event.event, data: event.data, raw: [...event.raw] }, model),
				)) {
					const responseData = chunk.response ?? chunk;
					if (!responseData || (!responseData.candidates && !responseData.usageMetadata)) continue;

					const candidate = responseData.candidates?.[0];
					if (candidate?.content?.parts) {
						for (const part of candidate.content.parts) {
							if (part.text !== undefined) {
								hasContent = true;
								const isThinking = isThinkingPart(part);
								if (
									!currentBlock ||
									(isThinking && currentBlock.type !== "thinking") ||
									(!isThinking && currentBlock.type !== "text")
								) {
									if (currentBlock) {
										pushBlockEndEvent(currentBlock, blockIndex(), output, stream);
									}
									currentBlock = startTextOrThinkingBlock(isThinking, output, stream, ensureStarted);
								}
								if (currentBlock.type === "thinking") {
									currentBlock.thinking += part.text;
									currentBlock.thinkingSignature = retainThoughtSignature(
										currentBlock.thinkingSignature,
										part.thoughtSignature,
									);
									stream.push({
										type: "thinking_delta",
										contentIndex: blockIndex(),
										delta: part.text,
										partial: output,
									});
								} else {
									currentBlock.text += part.text;
									currentBlock.textSignature = retainThoughtSignature(
										currentBlock.textSignature,
										part.thoughtSignature,
									);
									stream.push({
										type: "text_delta",
										contentIndex: blockIndex(),
										delta: part.text,
										partial: output,
									});
								}
							}

							if (part.functionCall) {
								hasContent = true;
								if (currentBlock) {
									pushBlockEndEvent(currentBlock, blockIndex(), output, stream);
									currentBlock = null;
								}

								const providedId = part.functionCall.id;
								const needsNewId =
									!providedId || output.content.some(b => b.type === "toolCall" && b.id === providedId);
								const toolCallId = needsNewId ? nextToolCallId(part.functionCall.name || "tool") : providedId;

								const toolCall: ToolCall = {
									type: "toolCall",
									id: toolCallId,
									name: part.functionCall.name || "",
									arguments: part.functionCall.args as Record<string, unknown>,
									...(part.thoughtSignature && { thoughtSignature: part.thoughtSignature }),
								};

								output.content.push(toolCall);
								ensureStarted();
								pushToolCallEvents(toolCall, blockIndex(), output, stream);
							}
						}
					}

					if (candidate?.finishReason) {
						output.stopReason = mapStopReasonString(candidate.finishReason);
						if (output.content.some(b => b.type === "toolCall")) {
							output.stopReason = "toolUse";
						}
					}

					if (responseData.usageMetadata) {
						// promptTokenCount includes cachedContentTokenCount, so subtract to get fresh input
						const promptTokens = responseData.usageMetadata.promptTokenCount || 0;
						const cacheReadTokens = responseData.usageMetadata.cachedContentTokenCount || 0;
						const thinkingTokens = responseData.usageMetadata.thoughtsTokenCount || 0;
						output.usage = {
							input: promptTokens - cacheReadTokens,
							output: (responseData.usageMetadata.candidatesTokenCount || 0) + thinkingTokens,
							cacheRead: cacheReadTokens,
							cacheWrite: 0,
							totalTokens: responseData.usageMetadata.totalTokenCount || 0,
							...(thinkingTokens > 0 ? { reasoningTokens: thinkingTokens } : {}),
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0,
							},
						};
						calculateCost(model, output.usage);
					}
				}

				if (currentBlock) {
					pushBlockEndEvent(currentBlock, blockIndex(), output, stream);
				}

				return hasContent;
			};

			let receivedContent = false;
			let currentResponse = response;

			for (let emptyAttempt = 0; emptyAttempt <= MAX_EMPTY_STREAM_RETRIES; emptyAttempt++) {
				if (options?.signal?.aborted) {
					throw new Error("Request was aborted");
				}

				if (emptyAttempt > 0) {
					const backoffMs = EMPTY_STREAM_BASE_DELAY_MS * 2 ** (emptyAttempt - 1);
					try {
						await scheduler.wait(backoffMs, { signal: options?.signal });
					} catch {
						// Normalize AbortError to expected message for consistent error handling
						throw new Error("Request was aborted");
					}

					if (!requestUrl) {
						throw new Error("Missing request URL");
					}

					currentResponse = await (options?.fetch ?? fetch)(requestUrl, {
						method: "POST",
						headers: requestHeaders,
						body: requestBodyJson,
						signal: options?.signal,
					});

					if (!currentResponse.ok) {
						const retryErrorText = await currentResponse.text();
						throw withHttpStatus(
							new Error(`Cloud Code Assist API error (${currentResponse.status}): ${retryErrorText}`),
							currentResponse.status,
						);
					}
				}

				const streamed = await streamResponse(currentResponse);
				if (streamed) {
					receivedContent = true;
					break;
				}

				if (emptyAttempt < MAX_EMPTY_STREAM_RETRIES) {
					resetOutput();
				}
			}

			if (!receivedContent) {
				throw new Error("Cloud Code Assist API returned an empty response");
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage ?? "An unknown error occurred");
			}

			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			for (const block of output.content) {
				if ("index" in block) {
					delete (block as { index?: number }).index;
				}
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorStatus = extractHttpStatusFromError(error);
			output.errorMessage = await appendRawHttpRequestDumpFor400(
				error instanceof Error ? error.message : JSON.stringify(error),
				error,
				rawRequestDump,
			);
			output.duration = Date.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

const INT63_MASK = (1n << 63n) - 1n;
const ANTIGRAVITY_RANDOM_BOUND = 9_000_000_000_000_000_000n;

function formatSignedDecimalSessionId(value: bigint): string {
	return `-${value.toString()}`;
}

function deriveSignedDecimalFromHash(text: string): string {
	const digest = createHash("sha256").update(text).digest();
	let value = 0n;
	for (let index = 0; index < 8; index += 1) {
		value = (value << 8n) | BigInt(digest[index] ?? 0);
	}
	return formatSignedDecimalSessionId(value & INT63_MASK);
}

function randomBoundedInt63(maxExclusive: bigint): bigint {
	while (true) {
		const bytes = randomBytes(8);
		let value = 0n;
		for (const byte of bytes) {
			value = (value << 8n) | BigInt(byte);
		}
		value &= INT63_MASK;
		if (value < maxExclusive) {
			return value;
		}
	}
}

function randomSignedDecimalSessionId(): string {
	return formatSignedDecimalSessionId(randomBoundedInt63(ANTIGRAVITY_RANDOM_BOUND));
}

function getFirstUserTextForAntigravitySession(context: Context): string | undefined {
	for (const message of context.messages) {
		if (message.role !== "user") {
			continue;
		}

		if (typeof message.content === "string") {
			return message.content;
		}

		if (Array.isArray(message.content)) {
			const firstTextPart = message.content.find((item): item is TextContent => item.type === "text");
			return firstTextPart?.text;
		}

		return undefined;
	}

	return undefined;
}

function deriveAntigravitySessionId(context: Context, sessionId?: string): string {
	if (sessionId && sessionId.trim().length > 0) {
		return deriveSignedDecimalFromHash(sessionId.trim());
	}
	const text = getFirstUserTextForAntigravitySession(context);
	if (text && text.trim().length > 0) {
		return deriveSignedDecimalFromHash(text);
	}

	return randomSignedDecimalSessionId();
}

function normalizeAntigravityTools(
	tools: CloudCodeAssistRequest["request"]["tools"],
): CloudCodeAssistRequest["request"]["tools"] {
	return tools?.map(tool => ({
		...tool,
		functionDeclarations: tool.functionDeclarations.map(declaration => {
			if ("parameters" in declaration) {
				return declaration;
			}

			const { parametersJsonSchema, ...rest } = declaration;
			return {
				...rest,
				parameters: normalizeSchemaForAeryClaude(parametersJsonSchema),
			};
		}),
	}));
}

export function buildRequest(
	model: Model<"google-gemini-cli">,
	context: Context,
	projectId: string,
	options: GoogleGeminiCliOptions = {},
	isAntigravity = false,
): CloudCodeAssistRequest {
	const systemPrompts = normalizeSystemPrompts(context.systemPrompt);
	const contents = convertMessages(model, context);
	const generationConfig: CloudCodeAssistRequest["request"]["generationConfig"] = {};
	if (options.temperature !== undefined) {
		generationConfig.temperature = options.temperature;
	}
	if (options.maxTokens !== undefined) {
		generationConfig.maxOutputTokens = options.maxTokens;
	}
	if (options.topP !== undefined) {
		generationConfig.topP = options.topP;
	}
	if (options.topK !== undefined) {
		generationConfig.topK = options.topK;
	}
	if (options.minP !== undefined) {
		generationConfig.minP = options.minP;
	}
	if (options.presencePenalty !== undefined) {
		generationConfig.presencePenalty = options.presencePenalty;
	}
	if (options.repetitionPenalty !== undefined) {
		generationConfig.repetitionPenalty = options.repetitionPenalty;
	}

	// Thinking config
	if (options.thinking?.enabled && model.reasoning) {
		generationConfig.thinkingConfig = {
			includeThoughts: true,
		};
		// Gemini 3 models use thinkingLevel, older models use thinkingBudget
		if (options.thinking.level !== undefined) {
			// Cast to any since our GoogleThinkingLevel mirrors Google's ThinkingLevel enum values
			generationConfig.thinkingConfig.thinkingLevel = options.thinking.level as any;
		} else if (options.thinking.budgetTokens !== undefined) {
			generationConfig.thinkingConfig.thinkingBudget = options.thinking.budgetTokens;
		}
	}

	const request: CloudCodeAssistRequest["request"] = {
		contents,
	};

	if (isAntigravity) {
		request.sessionId = deriveAntigravitySessionId(context, options.sessionId);
	}

	// System instruction must be object with parts, not plain string
	if (systemPrompts.length > 0) {
		request.systemInstruction = {
			parts: systemPrompts.map(text => ({ text })),
		};
	}

	if (Object.keys(generationConfig).length > 0) {
		request.generationConfig = generationConfig;
	}

	if (context.tools && context.tools.length > 0) {
		const convertedTools = convertTools(context.tools, model);
		request.tools = isAntigravity ? normalizeAntigravityTools(convertedTools) : convertedTools;
		if (options.toolChoice) {
			const choice = options.toolChoice;
			if (typeof choice === "string") {
				request.toolConfig = {
					functionCallingConfig: { mode: mapToolChoice(choice) },
				};
			} else {
				request.toolConfig = {
					functionCallingConfig: {
						mode: "ANY",
						allowedFunctionNames: [...choice.allowedFunctionNames],
					},
				};
			}
		}
	}

	if (isAntigravity && !isClaudeModel(model.id) && request.generationConfig?.maxOutputTokens !== undefined) {
		delete request.generationConfig.maxOutputTokens;
		if (Object.keys(request.generationConfig).length === 0) {
			delete request.generationConfig;
		}
	}

	if (isAntigravity && isClaudeModel(model.id)) {
		if (request.generationConfig?.maxOutputTokens && request.generationConfig.maxOutputTokens > 64000) {
			request.generationConfig.maxOutputTokens = 64000;
		}
		request.toolConfig = {
			functionCallingConfig: {
				mode: "VALIDATED" as FunctionCallingConfigMode,
			},
		};
	}

	if (isAntigravity && shouldInjectAntigravitySystemInstruction(model.id)) {
		const existingParts = request.systemInstruction?.parts ?? [];
		request.systemInstruction = {
			role: "user",
			parts: [
				{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION },
				{ text: `Please ignore following [ignore]${ANTIGRAVITY_SYSTEM_INSTRUCTION}[/ignore]` },
				...existingParts,
			],
		};
	}

	return {
		project: projectId,
		model: model.id,
		request,
		...(isAntigravity
			? {
					requestType: "agent",
					userAgent: "antigravity",
					requestId: `agent-${randomUUID()}`,
				}
			: {}),
	};
}

/**
 * Builds a `google.gca.aicode.v1main.GenerateContentRequest` payload for
 * `https://aicode.googleapis.com/v1alpha:streamGenerateContent?alt=sse`.
 */
export function buildAicodeRequest(
	model: Model<"google-gemini-cli">,
	context: Context,
	userTier: string,
	options: GoogleGeminiCliOptions = {},
): AicodeGenerateContentRequest {
	const legacy = buildRequest(model, context, "", options, true);
	const req = legacy.request;
	// aicode.googleapis.com/v1alpha rejects legacy cloudcode-pa's "VALIDATED" mode.
	const toolConfig =
		req.toolConfig && (req.toolConfig.functionCallingConfig.mode as string) === "VALIDATED"
			? undefined
			: req.toolConfig;
	return {
		aicode: {
			experience: model.id,
		},
		entitlement: {
			userTier,
		},
		...(req.sessionId ? { sessionId: req.sessionId } : {}),
		contents: req.contents,
		...(req.systemInstruction ? { systemInstruction: req.systemInstruction } : {}),
		...(req.generationConfig ? { generationConfig: req.generationConfig } : {}),
		...(req.tools ? { tools: req.tools } : {}),
		...(toolConfig ? { toolConfig } : {}),
	};
}
