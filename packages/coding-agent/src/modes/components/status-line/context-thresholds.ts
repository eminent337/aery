import { formatNumber } from "@aryee337/aery-utils";
import type { ThemeColor } from "../../../modes/theme/theme";

export type ContextUsageLevel = "normal" | "warning" | "purple" | "error";

const CONTEXT_WARNING_PERCENT_THRESHOLD = 50;
const CONTEXT_WARNING_TOKEN_THRESHOLD = 150_000;
const CONTEXT_PURPLE_PERCENT_THRESHOLD = 70;
const CONTEXT_PURPLE_TOKEN_THRESHOLD = 270_000;
const CONTEXT_ERROR_PERCENT_THRESHOLD = 90;
const CONTEXT_ERROR_TOKEN_THRESHOLD = 500_000;

function reachesThreshold(
	contextPercent: number,
	contextWindow: number,
	percentThreshold: number,
	tokenThreshold: number,
): boolean {
	if (!Number.isFinite(contextPercent) || contextPercent <= 0) {
		return false;
	}

	if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
		return contextPercent >= percentThreshold;
	}

	const tokenPercentThreshold = (tokenThreshold / contextWindow) * 100;
	return contextPercent >= Math.min(percentThreshold, tokenPercentThreshold);
}

export function getContextUsageLevel(contextPercent: number, contextWindow: number): ContextUsageLevel {
	if (
		reachesThreshold(contextPercent, contextWindow, CONTEXT_ERROR_PERCENT_THRESHOLD, CONTEXT_ERROR_TOKEN_THRESHOLD)
	) {
		return "error";
	}

	if (
		reachesThreshold(contextPercent, contextWindow, CONTEXT_PURPLE_PERCENT_THRESHOLD, CONTEXT_PURPLE_TOKEN_THRESHOLD)
	) {
		return "purple";
	}

	if (
		reachesThreshold(
			contextPercent,
			contextWindow,
			CONTEXT_WARNING_PERCENT_THRESHOLD,
			CONTEXT_WARNING_TOKEN_THRESHOLD,
		)
	) {
		return "warning";
	}

	return "normal";
}

/**
 * Format context usage as `<usedTokens>/<window> (<percent>%)` or `<percent>%/<window>`.
 * When `usedTokens` is supplied: formats as `${formatNumber(usedTokens)}/${formatNumber(contextWindow)} (${pct})`.
 * If `usedTokens` is omitted: preserves legacy `${pct}/${formatNumber(contextWindow)}`.
 * A `null`/`undefined` percent (unknown, e.g. right after compaction) renders as `?`.
 */
export function formatContextUsage(
	contextPercent: number | null | undefined,
	contextWindow: number,
	usedTokens?: number | null,
): string {
	const pct = contextPercent === null || contextPercent === undefined ? "?" : `${contextPercent.toFixed(1)}%`;
	if (typeof usedTokens === "number" && Number.isFinite(usedTokens)) {
		return `${formatNumber(usedTokens)}/${formatNumber(contextWindow)} (${pct})`;
	}
	return `${pct}/${formatNumber(contextWindow)}`;
}

export function getContextUsageThemeColor(level: ContextUsageLevel): ThemeColor {
	switch (level) {
		case "error":
			return "error";
		case "purple":
			return "thinkingHigh";
		case "warning":
			return "warning";
		case "normal":
			return "statusLineContext";
	}
}

export interface EffectiveContextMetrics {
	contextPercent: number;
	effectiveWindow: number;
	compactionAligned: boolean;
}

/**
 * Align displayed context percentage with the active auto-compaction ceiling
 * (when auto-compaction is enabled and the threshold is tighter than the raw
 * contextWindow), so `ctx %` reflects proximity to auto-compaction.
 */
export function computeEffectiveContextMetrics(params: {
	usedTokens: number;
	contextWindow: number;
	autoCompactEnabled: boolean;
	compactionThresholdTokens?: number;
}): EffectiveContextMetrics {
	const { usedTokens, contextWindow, autoCompactEnabled, compactionThresholdTokens } = params;
	if (
		autoCompactEnabled &&
		typeof compactionThresholdTokens === "number" &&
		Number.isFinite(compactionThresholdTokens) &&
		compactionThresholdTokens > 0 &&
		(contextWindow <= 0 || compactionThresholdTokens < contextWindow)
	) {
		return {
			contextPercent: (usedTokens / compactionThresholdTokens) * 100,
			effectiveWindow: compactionThresholdTokens,
			compactionAligned: true,
		};
	}

	return {
		contextPercent: contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0,
		effectiveWindow: contextWindow,
		compactionAligned: false,
	};
}
