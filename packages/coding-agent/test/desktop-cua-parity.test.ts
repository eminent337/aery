import { describe, expect, it } from "bun:test";
import { invokeMenuPath, parseMenuPath } from "../src/desktop/accessibility-bridge";
import { parseXinputMasterIds } from "../src/desktop/mpx-cursor";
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

	it("parseMenuPath and invokeMenuPath walk menu levels step-by-step and fail closed", async () => {
		expect(parseMenuPath("File > Export > PDF")).toEqual(["File", "Export", "PDF"]);
		expect(parseMenuPath(["Edit", "Find"])).toEqual(["Edit", "Find"]);

		const calls: Array<{ action: string; name?: string; ref?: string }> = [];
		const okRes = await invokeMenuPath(
			{ menu_path: "File > Save As", app: "gedit" },
			undefined,
			async params => {
				calls.push({ action: params.action, name: params.name, ref: params.ref });
				if (params.action === "find_element") {
					return {
						content: [{ type: "text", text: "found" }],
						details: { ref_id: params.name === "File" ? "@m1" : "@m2" },
					};
				}
				return { content: [{ type: "text", text: "clicked" }], details: { ok: true } };
			},
		);
		expect((okRes.details as any)?.invokedRefs).toEqual([
			{ segment: "File", ref: "@m1" },
			{ segment: "Save As", ref: "@m2" },
		]);
		expect(calls.map(c => c.action)).toEqual(["find_element", "click", "find_element", "click"]);

		const failRes = await invokeMenuPath(
			{ menu_path: ["File", "MissingItem"] },
			undefined,
			async params => {
				if (params.action === "find_element" && params.name === "MissingItem") {
					return { content: [{ type: "text", text: "not found" }], details: { error: "NOT_FOUND" } };
				}
				if (params.action === "find_element") {
					return { content: [{ type: "text", text: "found" }], details: { ref_id: "@m1" } };
				}
				return { content: [{ type: "text", text: "clicked" }], details: { ok: true } };
			},
		);
		expect((failRes.details as any)?.error).toBe("menu_step_not_found");
		expect((failRes.details as any)?.failedStep).toBe(1);
	});

	it("DesktopControlTool validates set_window_frame and invoke_menu parameters", async () => {
		const tool = new DesktopControlTool({
			cwd: process.cwd(),
			hasUI: false,
		} as any);

		const badMenu = await tool.execute("m1", { action: "invoke_menu" });
		expect((badMenu.details as any)?.error).toBe("invalid_menu_path");

		const badFrame = await tool.execute("f1", { action: "set_window_frame", query: "Brave" });
		expect(["invalid_frame", "unsupported_platform"]).toContain((badFrame.details as any)?.error);
	});

	it("parses xinput MPX master IDs and handles mpx_cursor status/start cleanly", async () => {
		const sampleXinput = [
			"⎡ Virtual core pointer                    \tid=2\t[master pointer  (3)]",
			"⎣ Virtual core keyboard                   \tid=3\t[master keyboard (2)]",
			"⎡ AeryAgent pointer                       \tid=14\t[master pointer  (15)]",
			"⎣ AeryAgent keyboard                      \tid=15\t[master keyboard (14)]",
		].join("\n");

		expect(parseXinputMasterIds(sampleXinput, "AeryAgent")).toEqual({
			name: "AeryAgent",
			pointerId: 14,
			keyboardId: 15,
		});

		const tool = new DesktopControlTool({
			cwd: process.cwd(),
			hasUI: false,
		} as any);
		const statusRes = await tool.execute("mpx1", { action: "mpx_cursor", mode: "status" });
		expect((statusRes.details as any)?.active).toBe(false);

		const startRes = await tool.execute("mpx2", { action: "mpx_cursor", mode: "start" });
		expect(["no_x11_display", "xinput_missing", "unsupported_platform"]).toContain((startRes.details as any)?.error);
	});
});
