/**
 * Cross-Provider Auto-Fallback & Speed/Pro Task Router.
 *
 * Automatically fails over across configured provider/model candidates when a
 * provider hits 429 rate limits or transient outages, parking rate-limited
 * candidates for a bounded cooldown window.
 */

export interface FallbackCandidate {
	provider: string;
	modelId: string;
	tier: "fast" | "pro";
}

export class ProviderFallbackRouter {
	readonly #candidates: FallbackCandidate[];
	readonly #cooldownUntil = new Map<string, number>();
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

	isAvailable(candidate: FallbackCandidate, now = Date.now()): boolean {
		const until = this.#cooldownUntil.get(this.#key(candidate));
		if (!until) return true;
		if (now >= until) {
			this.#cooldownUntil.delete(this.#key(candidate));
			return true;
		}
		return false;
	}

	/**
	 * Select the best available candidate for the requested tier, falling back
	 * across providers if the primary is rate-limited.
	 */
	select(preferredTier: "fast" | "pro", now = Date.now()): FallbackCandidate | undefined {
		const matchingTier = this.#candidates.filter(c => c.tier === preferredTier && this.isAvailable(c, now));
		if (matchingTier.length > 0) return matchingTier[0];
		const anyAvailable = this.#candidates.find(c => this.isAvailable(c, now));
		return anyAvailable ?? this.#candidates[0];
	}
}
