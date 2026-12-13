/**
 * Cross-Provider Auto-Fallback & Speed/Pro Task Router.
 *
 * Automatically fails over across configured provider/model candidates when a
 * provider hits 429 rate limits or transient outages, parking rate-limited
 * candidates for a bounded cooldown window, blacklisting permanently broken
 * models for the session, and ranking remaining candidates by real coding
 * capability instead of raw registry order.
 */

export interface FallbackCandidate {
	provider: string;
	modelId: string;
	tier: "fast" | "pro";
	/** Optional context window size in tokens used for quality filtering & ranking. */
	contextWindow?: number;
	/** True when explicitly assigned by the user in `modelRoles` (excluding `smol` on `pro` fallback). */
	isRoleModel?: boolean;
}

const ALWAYS_DISQUALIFIED_RE =
	/(?:embed|embedding|tts|whisper|dall-e|imagen|flux|sora|veo|moderation|realtime|transcribe|rerank|bge-|e5-|gemini-1\.|gpt-3\.5|gpt-4-0314|gpt-4-0613|claude-2\b|claude-instant|text-davinci|babbage|curie|\b(?:0\.5|1|1\.5|2|3|4|7|8|9|11|12)b\b|tiny|micro|nano\b|distill-qwen-1\.5|distill-llama-8b)/i;

const LOW_TIER_FOR_PRO_RE =
	/(?:flash-lite|flash-8b|gpt-4o-mini|gpt-5-mini|gpt-5-nano|gpt-4\.1-nano|claude-3-haiku|haiku-3|\blite\b|\bsmall\b)/i;

const FLAGSHIP_MODEL_RE =
	/(?:claude-(?:opus|sonnet)-[4-9]|claude-3-7-sonnet|claude-3-5-sonnet|gemini-[4-9](?:\.\d+)?|gemini-3(?:\.\d+)?-pro|gemini-2\.5-pro|gpt-[5-9](?:\.\d+)?(?:-codex)?(?=$|[-:])|o3(?=$|[-:])|o4-mini|gpt-4\.1(?=$|[-:])|deepseek-r1|deepseek-v3|qwen3-coder|kimi-k2|glm-4\.7|grok-[3-9])/i;

const STRONG_MID_MODEL_RE =
	/(?:gemini-3(?:\.\d+)?-flash|gemini-2\.5-flash|claude-haiku-4|gpt-4o(?=$|[-:])|deepseek-chat|qwen-?2\.5-coder-32b|mistral-large|llama-3\.3-70b|llama-4)/i;

const DEAD_ERROR_RE =
	/\b(?:404|401|403)\b|model.?not.?found|does not exist|not.?found|deprecated|decommissioned|not supported|invalid.?model|unknown.?model|unauthorized|forbidden|insufficient.?quota|billing|out of credits|no credits/i;

/**
 * Returns true if an error message indicates a model/endpoint is permanently
 * unusable for the rest of the session (e.g. 404/401/403/deprecated/no-credits)
 * rather than transiently rate-limited.
 */
export function isDeadFallbackErrorMessage(errorMessage: string | undefined): boolean {
	if (!errorMessage) return false;
	return DEAD_ERROR_RE.test(errorMessage);
}

/**
 * Returns true if a model should never be picked by automatic cross-provider fallback.
 */
export function isDisqualifiedFallbackModel(
	modelId: string,
	contextWindow?: number,
	preferredTier?: "fast" | "pro",
	isRoleModel = false,
): boolean {
	if (ALWAYS_DISQUALIFIED_RE.test(modelId)) return true;
	if (!isRoleModel && contextWindow !== undefined && contextWindow > 0 && contextWindow < 32_000) {
		return true;
	}
	if (!isRoleModel && preferredTier === "pro" && LOW_TIER_FOR_PRO_RE.test(modelId)) {
		return true;
	}
	return false;
}

/**
 * Score a fallback candidate by coding capability so auto-fallback always prefers
 * user role models and proven flagship coding models over weak/random registry entries.
 */
export function scoreFallbackModelQuality(candidate: FallbackCandidate, preferredTier: "fast" | "pro"): number {
	let score = 0;
	if (candidate.isRoleModel) score += 500;
	if (candidate.tier === preferredTier) score += 120;
	if (FLAGSHIP_MODEL_RE.test(candidate.modelId)) {
		score += 300;
	} else if (STRONG_MID_MODEL_RE.test(candidate.modelId)) {
		score += 200;
	} else {
		score += 50;
	}
	if (!candidate.isRoleModel && /(?::free|-exp\b|experimental)/i.test(candidate.modelId)) {
		score -= 80;
	}
	if (candidate.contextWindow && candidate.contextWindow > 0) {
		score += Math.min(Math.floor(candidate.contextWindow / 32_000) * 10, 80);
	}
	return score;
}

export class ProviderFallbackRouter {
	readonly #candidates: FallbackCandidate[];
	readonly #cooldownUntil = new Map<string, number>();
	readonly #deadKeys = new Set<string>();
	readonly #defaultCooldownMs: number;

	constructor(candidates: FallbackCandidate[], defaultCooldownMs = 60_000) {
		this.#candidates = [...candidates];
		this.#defaultCooldownMs = defaultCooldownMs;
	}

	#key(candidate: FallbackCandidate): string {
		return `${candidate.provider}/${candidate.modelId}`;
	}

	markRateLimited(provider: string, modelId: string, retryAfterMs = this.#defaultCooldownMs, now = Date.now()): void {
		this.#cooldownUntil.set(`${provider}/${modelId}`, now + retryAfterMs);
	}

	/** Permanently exclude a broken/unauthorized/deprecated model for the rest of the session. */
	markDead(provider: string, modelId: string): void {
		this.#deadKeys.add(`${provider}/${modelId}`);
	}

	isDead(candidate: FallbackCandidate): boolean {
		return this.#deadKeys.has(this.#key(candidate));
	}

	isAvailable(candidate: FallbackCandidate, now = Date.now()): boolean {
		const key = this.#key(candidate);
		if (this.#deadKeys.has(key)) return false;
		const until = this.#cooldownUntil.get(key);
		if (!until) return true;
		if (now >= until) {
			this.#cooldownUntil.delete(key);
			return true;
		}
		return false;
	}

	/**
	 * Select the highest-quality available candidate for the requested tier,
	 * skipping dead/rate-limited and disqualified low/broken models.
	 */
	select(preferredTier: "fast" | "pro", now = Date.now()): FallbackCandidate | undefined {
		const liveEligible = this.#candidates.filter(
			c =>
				this.isAvailable(c, now) &&
				!isDisqualifiedFallbackModel(c.modelId, c.contextWindow, preferredTier, Boolean(c.isRoleModel)),
		);
		if (liveEligible.length > 0) {
			liveEligible.sort(
				(a, b) => scoreFallbackModelQuality(b, preferredTier) - scoreFallbackModelQuality(a, preferredTier),
			);
			return liveEligible[0];
		}

		// Fallback to any non-dead, non-globally-disqualified available candidate
		const anyLive = this.#candidates.filter(
			c => this.isAvailable(c, now) && !isDisqualifiedFallbackModel(c.modelId, c.contextWindow, undefined, Boolean(c.isRoleModel)),
		);
		if (anyLive.length > 0) {
			anyLive.sort(
				(a, b) => scoreFallbackModelQuality(b, preferredTier) - scoreFallbackModelQuality(a, preferredTier),
			);
			return anyLive[0];
		}

		// Never return a dead model; if all non-dead are merely in cooldown, return the strongest non-dead candidate.
		const nonDead = this.#candidates.filter(c => !this.isDead(c));
		if (nonDead.length === 0) return undefined;
		nonDead.sort(
			(a, b) => scoreFallbackModelQuality(b, preferredTier) - scoreFallbackModelQuality(a, preferredTier),
		);
		return nonDead[0];
	}
}
