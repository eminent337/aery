import { describe, expect, it } from "bun:test";
import {
	CaptureTargetRegistry,
	evaluateVerifyPredicates,
	runVerifyStateLoop,
} from "../src/desktop/exact-target";
import { DesktopControlTool } from "../src/tools/desktop-control";

describe("Cua-inspired Desktop Control upgrades", () => {
	it("enforces one-use capture_id, staleness, and fail-closed window matching", () => {
		const reg = new CaptureTargetRegistry();
		const capId = reg.registerCapture(
			{ windowAddress: "0xabc", windowTitle: "Calculator", pid: 4242 },
			1000,
		);

		// Mismatched window refuses without consuming
		const mismatch = reg.consumeCapture(
			capId,
			{ windowAddress: "0xdef", windowTitle: "Terminal", pid: 9999 },
			{ now: 1200 },
		);
		expect(mismatch.ok).toBe(false);
		if (!mismatch.ok) expect(mismatch.reason).toBe("window_mismatch");

		// Matching window consumes once
		const ok = reg.consumeCapture(
			capId,
			{ windowAddress: "0xabc", windowTitle: "Calculator", pid: 4242 },
			{ now: 1300 },
		);
		expect(ok.ok).toBe(true);

		// Second use refuses with already_consumed
		const replay = reg.consumeCapture(
			capId,
			{ windowAddress: "0xabc", windowTitle: "Calculator", pid: 4242 },
			{ now: 1400 },
		);
		expect(replay.ok).toBe(false);
		if (!replay.ok) expect(replay.reason).toBe("already_consumed");

		// Stale capture refuses
		const staleId = reg.registerCapture({ windowAddress: "0xabc", pid: 4242 }, 1000);
		const stale = reg.consumeCapture(staleId, { windowAddress: "0xabc", pid: 4242 }, { now: 20_000, maxAgeMs: 15_000 });
		expect(stale.ok).toBe(false);
		if (!stale.ok) expect(stale.reason).toBe("stale");
	});

	it("evaluates verify_state predicates with tri-valued logic where unknown never implies success", () => {
		const unknownRes = evaluateVerifyPredicates(
			[{ window: { title_contains: "Calc", focused: true } }, { element: { role: "button", name: "42" } }],
			{
				window: { title: "Calculator", focused: true },
				accessibilityAvailable: false,
				accessibilityRoot: null,
			},
		);
		expect(unknownRes.status).toBe("unknown");
		expect(unknownRes.evaluations[0].status).toBe("satisfied");
		expect(unknownRes.evaluations[1].status).toBe("unknown");

		const satisfiedRes = evaluateVerifyPredicates(
			[
				{ window: { title_contains: "Calc", focused: true } },
				{ element: { role: "text", name: "42", enabled: true } },
				{ text: { contains: "42", not_contains: "Error" } },
			],
			{
				window: { title: "Calculator", focused: true, visible: true },
				accessibilityAvailable: true,
				accessibilityRoot: {
					role: "window",
					children: [{ role: "text", name: "42", enabled: true }],
				},
				ocrText: "Result: 42",
			},
		);
		expect(satisfiedRes.status).toBe("satisfied");
	});

	it("runVerifyStateLoop waits for consecutive stable_samples before succeeding", async () => {
		let calls = 0;
		const res = await runVerifyStateLoop({
			expect: [{ window: { title_contains: "Done" } }],
			timeoutMs: 1000,
			stableSamples: 2,
			pollIntervalMs: 50,
			sampleFn: async () => {
				calls += 1;
				return {
					window: { title: calls === 1 ? "Loading" : "Done - Ready", focused: true },
				};
			},
		});
		expect(res.satisfied).toBe(true);
		expect(res.status).toBe("satisfied");
		expect(res.samplesChecked).toBe(3);
		expect(res.consecutiveSatisfied).toBe(2);
	});

	it("DesktopControlTool refuses delivery='background' without semantic ref", async () => {
		const tool = new DesktopControlTool({
			cwd: process.cwd(),
			hasUI: false,
		} as any);
		const result = await tool.execute("t1", {
			action: "click",
			x: 100,
			y: 200,
			delivery: "background",
		});
		expect((result.details as any)?.error).toBe("background_route_unavailable");
	});
});
