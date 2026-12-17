import { describe, expect, it } from "bun:test";
import {
	BrowserScreenshotDedup,
	buildBrowserSampleScript,
	evaluateBrowserPredicates,
	runBrowserVerifyLoop,
} from "../src/tools/browser/verify-and-dedup";

describe("Browser Tool: Screenshot Hash-Dedup & verify_state", () => {
	it("deduplicates identical consecutive screenshots per tab and respects force=true", () => {
		const dedup = new BrowserScreenshotDedup();
		const img1 = [{ type: "image", data: "AAAA1111" }];
		const img2 = [{ type: "image", data: "BBBB2222" }];

		// First capture emits image
		const first = dedup.deduplicateDisplays("main", img1, false);
		expect(first.deduplicatedCount).toBe(0);
		expect(first.items[0].type).toBe("image");

		// Identical second capture deduplicates
		const second = dedup.deduplicateDisplays("main", img1, false);
		expect(second.deduplicatedCount).toBe(1);
		expect(second.items[0].type).toBe("text");
		expect((second.items[0] as any).text).toContain("Screenshot unchanged");

		// force=true overrides dedup
		const forced = dedup.deduplicateDisplays("main", img1, true);
		expect(forced.deduplicatedCount).toBe(0);
		expect(forced.items[0].type).toBe("image");

		// Changed screenshot emits image
		const changed = dedup.deduplicateDisplays("main", img2, false);
		expect(changed.deduplicatedCount).toBe(0);
		expect(changed.items[0].type).toBe("image");
	});

	it("evaluates DOM/URL/title/text predicates and polls stable_samples", async () => {
		const evalRes = evaluateBrowserPredicates(
			[
				{ url_contains: "dashboard" },
				{ title_contains: "Home" },
				{ selector_visible: "#submit-btn" },
				{ text_contains: "Welcome", text_not_contains: "Error" },
			],
			{
				url: "https://app.example.com/dashboard",
				title: "Home - Portal",
				bodyText: "Welcome back, user!",
				existingSelectors: { "#submit-btn": true },
				visibleSelectors: { "#submit-btn": true },
			},
		);
		expect(evalRes.allSatisfied).toBe(true);

		let calls = 0;
		const loopRes = await runBrowserVerifyLoop({
			expect: [{ selector_visible: "#ready" }],
			timeoutMs: 1000,
			stableSamples: 2,
			pollIntervalMs: 40,
			sampleFn: async () => {
				calls += 1;
				return {
					url: "https://app.example.com",
					title: "App",
					bodyText: calls === 1 ? "Loading" : "Ready",
					existingSelectors: { "#ready": calls >= 2 },
					visibleSelectors: { "#ready": calls >= 2 },
				};
			},
		});
		expect(loopRes.satisfied).toBe(true);
		expect(loopRes.samplesChecked).toBe(3);
		expect(loopRes.consecutiveSatisfied).toBe(2);
	});

	it("buildBrowserSampleScript embeds deduplicated selectors safely", () => {
		const script = buildBrowserSampleScript([
			{ selector_exists: "#a" },
			{ selector_visible: "#a" },
			{ selector_visible: ".btn" },
		]);
		expect(script).toContain('["#a",".btn"]');
	});
});
