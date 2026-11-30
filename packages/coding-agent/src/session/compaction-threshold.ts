/**
 * Customizable Auto-Compaction Threshold Override.
 *
 * Inspired by Antigravity CLI v1.5.15 (`AGY_CLI_AUTO_COMPACT_OVERRIDE`):
 * - Accepts exact token count (`700000`), `K`/`M` shorthand (`800K`, `0.5M`),
 *   or percentage (`80%`) up to the active model's context window.
 * - Formats a clean threshold summary for `/context` and `/model`.
 */

export interface ResolvedCompactionThreshold {
	raw: string;
	thresholdTokens: number;
	percentOfWindow: number;
	clampedToWindow: boolean;
}

/**
 * Parse a human-friendly compaction threshold string against a model's context window.
 * Returns `null` if the input is empty or invalid.
 */
export function parseAutoCompactOverride(
	rawInput: string | undefined,
	contextWindow: number,
): ResolvedCompactionThreshold | null {
	if (!rawInput || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
	const raw = rawInput.trim();
	if (!raw) return null;

	let targetTokens: number | null = null;
	const pctMatch = /^(\d+(?:\.\d+)?)\s*%$/.exec(raw);
	if (pctMatch) {
		const pct = Number(pctMatch[1]);
		if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
			targetTokens = Math.floor((contextWindow * pct) / 100);
		}
	} else {
		const unitMatch = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(raw);
		if (unitMatch) {
			const base = Number(unitMatch[1]);
			const unit = unitMatch[2]?.toLowerCase();
			const mult = unit === "m" ? 1_000_000 : unit === "k" ? 1_000 : 1;
			if (Number.isFinite(base) && base > 0) {
				targetTokens = Math.floor(base * mult);
			}
		}
	}

	if (targetTokens === null || targetTokens <= 0) return null;
	const clampedToWindow = targetTokens > contextWindow;
	const thresholdTokens = Math.min(targetTokens, contextWindow);
	const percentOfWindow = Math.round((thresholdTokens / contextWindow) * 1000) / 10;

	return {
		raw,
		thresholdTokens,
		percentOfWindow,
		clampedToWindow,
	};
}

/**
 * Resolve active override from `AERY_AUTO_COMPACT_OVERRIDE` or `AGY_CLI_AUTO_COMPACT_OVERRIDE`.
 */
export function getEnvAutoCompactOverride(contextWindow: number): ResolvedCompactionThreshold | null {
	const raw = process.env.AERY_AUTO_COMPACT_OVERRIDE ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
	return parseAutoCompactOverride(raw, contextWindow);
}

/**
 * Evaluate whether compaction should trigger, honoring any configured override first.
 */
export function shouldCompactWithOverride(
	contextTokens: number,
	contextWindow: number,
	overrideInput: string | undefined,
	defaultCheck: () => boolean,
): boolean {
	const resolved = parseAutoCompactOverride(overrideInput, contextWindow);
	if (resolved) {
		return contextTokens >= resolved.thresholdTokens;
	}
	return defaultCheck();
}

export function formatCompactionThresholdSummary(contextWindow: number, overrideInput?: string): string {
	const resolved =
		parseAutoCompactOverride(overrideInput, contextWindow) ?? getEnvAutoCompactOverride(contextWindow);
	if (!resolved) {
		return `Auto-compaction threshold: default (context window ${contextWindow.toLocaleString()} tokens)`;
	}
	return `Auto-compaction threshold: ${resolved.thresholdTokens.toLocaleString()} tokens (${resolved.percentOfWindow}% of ${contextWindow.toLocaleString()}, override="${resolved.raw}")`;
}
