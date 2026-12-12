import { beforeAll, describe, expect, it } from "bun:test";
import { computeEffectiveContextMetrics } from "../../src/modes/components/status-line/context-thresholds";
import { renderSegment } from "../../src/modes/components/status-line/segments";
import type { SegmentContext } from "../../src/modes/components/status-line/types";
import { initTheme } from "../../src/modes/theme/theme";

function stripAnsi(s: string): string {
	return s.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("Compaction-aligned status bar ctx%", () => {
	beforeAll(async () => {
		await initTheme();
	});
	it("aligns contextPercent and effectiveWindow to compactionThresholdTokens when autoCompactEnabled is true", () => {
		const metrics = computeEffectiveContextMetrics({
			usedTokens: 100_000,
			contextWindow: 1_000_000,
			autoCompactEnabled: true,
			compactionThresholdTokens: 200_000,
		});
		expect(metrics.compactionAligned).toBe(true);
		expect(metrics.effectiveWindow).toBe(200_000);
		expect(metrics.contextPercent).toBeCloseTo(50, 5);
	});

	it("uses raw contextWindow when autoCompactEnabled is false or no threshold is tighter", () => {
		const offMetrics = computeEffectiveContextMetrics({
			usedTokens: 100_000,
			contextWindow: 1_000_000,
			autoCompactEnabled: false,
			compactionThresholdTokens: 200_000,
		});
		expect(offMetrics.compactionAligned).toBe(false);
		expect(offMetrics.effectiveWindow).toBe(1_000_000);
		expect(offMetrics.contextPercent).toBeCloseTo(10, 5);
	});

	it("renders context_pct against effectiveContextWindow while context_total keeps raw contextWindow", () => {
		const ctx = {
			width: 120,
			options: {},
			planMode: null,
			loopMode: null,
			goalMode: null,
			usageStats: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0, tokensPerSecond: null },
			contextPercent: 50,
			contextWindow: 1_000_000,
			effectiveContextWindow: 200_000,
			compactionThresholdTokens: 200_000,
			usedTokens: 100_000,
			autoCompactEnabled: true,
			subagentCount: 0,
			sessionStartTime: Date.now(),
			git: { branch: null, status: null, pr: null },
			usage: null,
		} as unknown as SegmentContext;

		const pctRendered = stripAnsi(renderSegment("context_pct", ctx).content);
		const totalRendered = stripAnsi(renderSegment("context_total", ctx).content);
		expect(pctRendered).toContain("50.0%");
		expect(pctRendered).toContain("200");
		expect(totalRendered).toContain("1M");
	});
});
