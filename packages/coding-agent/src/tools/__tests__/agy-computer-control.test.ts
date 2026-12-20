import { describe, expect, test } from "bun:test";
import {
	AX_SNAPSHOT_TRUNCATED_NOTICE,
	AxBaselineStore,
	computeAxDiff,
	MAX_AX_DIFF_CHAIN,
	parseAxSnapshot,
	truncateSnapshot,
} from "../../desktop/ax-diff";
import {
	BackgroundDriverError,
	canFallbackToForeground,
	type LinuxBackgroundDriver,
	normalizeMenuPath,
	validateAxTypeText,
} from "../../desktop/background-driver";
import {
	FG_STAGE_GAP_PT,
	fgStageLayout,
	ForegroundLeaseManager,
	type UserDesktopSnapshot,
} from "../../desktop/fg-lease";
import { runDesktopScript, SCRIPT_LIMITS } from "../../desktop/script-mediator";

describe("AGY v2.40 computer control port", () => {
	test("truncateSnapshot cuts cleanly on line boundary with notice and never splits a ref", () => {
		const lines = Array.from({ length: 40 }, (_, i) => `s1:e${i + 1} button "Item ${i + 1}"`);
		const text = lines.join("\n");
		const res = truncateSnapshot(text, 300);
		expect(res.truncated).toBe(true);
		expect(res.text.endsWith(AX_SNAPSHOT_TRUNCATED_NOTICE)).toBe(true);
		expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(300);
		const bodyLines = res.text.split("\n").slice(0, -1);
		for (const bl of bodyLines) {
			expect(bl).toMatch(/^s1:e\d+ button "Item \d+"$/);
		}
	});

	test("AxBaselineStore produces compact diffs, keeps refs stable, and enforces chain limit", () => {
		const store = new AxBaselineStore();
		const key = { actorId: "a1", appId: "Brave", windowId: "w1", includeMenubar: false };
		const full1 = [
			's1:e1 window "Brave"',
			'  s1:e2 button "Back"',
			'  s1:e3 button "Reload"',
			'  s1:e4 entry "URL" val="https://a.test"',
			'  s1:e5 button "Tab 1"',
			'  s1:e6 button "Tab 2"',
			'  s1:e7 button "Tab 3"',
			'  s1:e8 button "Tab 4"',
		].join("\n");
		const first = store.finish(key, full1);
		expect(first.isDiff).toBe(false);

		const full2 = [
			's2:e1 window "Brave"',
			'  s2:e2 button "Back"',
			'  s2:e3 button "Reload"',
			'  s2:e4 entry "URL" val="https://b.test"',
			'  s2:e5 button "Tab 1"',
			'  s2:e6 button "Tab 2"',
			'  s2:e7 button "Tab 3"',
			'  s2:e8 button "Tab 4"',
		].join("\n");
		const aliases = ["s2:e1", "s2:e2", "s2:e3", "s2:e4", "s2:e5", "s2:e6", "s2:e7", "s2:e8"];
		const diff1 = store.finish(key, full2, { baseId: first.snapshotId, aliases });
		expect(diff1.isDiff).toBe(true);
		expect(diff1.opsCount).toBe(1);
		// Surviving ref stays s1:e4 (baseline ref stability)
		expect(diff1.text).toContain('~   s1:e4 entry "URL" val="https://b.test"');

		// Chain limit (MAX_AX_DIFF_CHAIN = 3)
		const diff2 = store.finish(key, full2, { baseId: diff1.snapshotId, aliases });
		expect(diff2.isDiff).toBe(true);
		const diff3 = store.finish(key, full2, { baseId: diff2.snapshotId, aliases });
		expect(diff3.isDiff).toBe(true);
		const diff4 = store.finish(key, full2, { baseId: diff3.snapshotId, aliases });
		expect(MAX_AX_DIFF_CHAIN).toBe(3);
		expect(diff4.isDiff).toBe(false);
		expect(diff4.fallbackReason).toBe("chain");
	});

	test("computeAxDiff falls back on high churn (>40%)", () => {
		const base = parseAxSnapshot(
			['s1:e1 window "A"', '  s1:e2 button "1"', '  s1:e3 button "2"', '  s1:e4 button "3"'].join("\n"),
		)!;
		const next = parseAxSnapshot(
			['s2:e1 window "A"', '  s2:e2 button "X"', '  s2:e3 button "Y"', '  s2:e4 button "Z"'].join("\n"),
		)!;
		const res = computeAxDiff(base, next, ["s2:e1", "", "", ""], 1000);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.reason).toBe("churn");
	});

	test("fgStageLayout computes non-overlapping 38/62 stage rects with gap", () => {
		const layout = fgStageLayout({ x: 0, y: 0, width: 1920, height: 1080 });
		expect(layout.hub.width + FG_STAGE_GAP_PT + layout.app.width).toBe(1920);
		expect(layout.app.x).toBe(layout.hub.width + FG_STAGE_GAP_PT);
		expect(layout.hub.height).toBe(1080);
		expect(layout.app.height).toBe(1080);
		expect(layout.hub.width).toBeLessThan(layout.app.width);
	});

	test("ForegroundLeaseManager restores focus/cursor on completion and yields on USER_TAKEOVER", async () => {
		let cursor = { x: 100, y: 200 };
		let active = "0xUSER";
		let restoredFocusCalls = 0;
		let restoredCursorCalls = 0;

		const lease = new ForegroundLeaseManager({
			captureSnapshot: async (): Promise<UserDesktopSnapshot> => ({
				cursor: { ...cursor },
				windowAddress: active,
				capturedAt: Date.now(),
			}),
			restoreFocus: async snap => {
				restoredFocusCalls++;
				active = snap.windowAddress ?? active;
				return true;
			},
			restoreCursor: async c => {
				restoredCursorCalls++;
				cursor = { ...c };
				return true;
			},
		});

		// Normal action moves cursor then gets restored atomically
		const normal = await lease.withAtomicRestore({ restore: true }, async ctx => {
			cursor = { x: 800, y: 500 };
			ctx.setExpectedCursor(800, 500);
			active = "0xAGENT";
			ctx.setExpectedWindow("0xAGENT");
			await ctx.assertNoTakeover();
			return "ok";
		});
		expect(normal.value).toBe("ok");
		expect(normal.restore.restoredFront).toBe(true);
		expect(normal.restore.restoredPointer).toBe(true);
		expect(active).toBe("0xUSER");
		expect(cursor).toEqual({ x: 100, y: 200 });
		expect(restoredFocusCalls).toBe(1);
		expect(restoredCursorCalls).toBe(1);

		// User moves mouse 120px away -> USER_TAKEOVER aborts and skips restore
		await expect(
			lease.withAtomicRestore({ restore: true }, async ctx => {
				cursor = { x: 800, y: 500 };
				ctx.setExpectedCursor(800, 500);
				// User jerks pointer
				cursor = { x: 920, y: 500 };
				await ctx.assertNoTakeover();
			}),
		).rejects.toThrow(/USER_TAKEOVER/);
		expect(restoredCursorCalls).toBe(1);
	});

	test("background driver validators refuse control chars, bad menu paths, and unsafe foreground fallback", () => {
		expect("error" in normalizeMenuPath(["File"])).toBe(true);
		expect("error" in normalizeMenuPath(["File", "Save\nAs"])).toBe(true);
		expect(normalizeMenuPath(["File", " Save As "])).toEqual({ path: ["File", "Save As"] });

		expect(validateAxTypeText("")).toBeDefined();
		expect(validateAxTypeText("hello\nworld")).toBeDefined();
		expect(validateAxTypeText("hello world")).toBeUndefined();

		expect(canFallbackToForeground("NO_AX_ACTION")).toBe(true);
		expect(canFallbackToForeground("SECURE_FIELD_REFUSED")).toBe(false);
		expect(canFallbackToForeground("APP_POLICY_DENIED")).toBe(false);
		expect(canFallbackToForeground("USER_TAKEOVER")).toBe(false);
		expect(canFallbackToForeground("EMERGENCY_STOP")).toBe(false);
	});

	test("runDesktopScript enforces zero-egress sandbox, catchable UI misses, fatal kills, and budgets", async () => {
		let pressCalls = 0;
		const fakeDriver = {
			bindApp: async (app: string) => ({
				appName: app,
				windowId: "w1",
				supportsAtspi: true,
				supportsX11Bg: false,
			}),
			axSnapshot: async (app: string) => ({
				snapshotId: "snap-1",
				appName: app,
				windowId: "w1",
				text: 's1:e1 window "Test"',
				truncated: false,
				isDiff: false,
				opsCount: 0,
				elementCount: 1,
			}),
			axPress: async (ref: string) => {
				pressCalls++;
				if (ref === "s1:e_stale") throw new BackgroundDriverError("STALE_REF", "gone");
				if (ref === "s1:e_pw") throw new BackgroundDriverError("SECURE_FIELD_REFUSED", "password field");
				return { ok: true as const, ref, action: "click" };
			},
			axSetValue: async () => ({ ok: true as const, ref: "s1:e1", value: "v" }),
			axSelect: async () => ({ ok: true as const, ref: "s1:e1" }),
			axScroll: async () => ({ ok: true as const, method: "atspi_scroll_to" }),
			axType: async () => ({ ok: true as const, method: "atspi_insert_text" }),
			axKey: async () => ({ ok: true as const, method: "x11_bg_key" }),
			axMenu: async () => ({ ok: true as const, appName: "Test", menuPath: ["File", "Save"] }),
			windowScreenshot: async () => ({
				base64Png: "AA==",
				mimeType: "image/png" as const,
				widthPoints: 800,
				heightPoints: 600,
				scaleFactor: 1,
				windowId: "w1",
				appName: "Test",
				captureMethod: "hyprland_grim" as const,
			}),
		} as unknown as LinuxBackgroundDriver;
		const lease = new ForegroundLeaseManager({
			captureSnapshot: async () => ({ capturedAt: Date.now() }),
			restoreFocus: async () => false,
			restoreCursor: async () => false,
		});

		// 1. Zero-egress check + catchable STALE_REF recovery inside script
		const okRun = await runDesktopScript({
			driver: fakeDriver,
			lease,
			source: `
				const globalsSafe = (typeof fetch === "undefined") && (typeof process === "undefined") && (typeof require === "undefined");
				await desktop.bindApp("Brave");
				let recovered = false;
				try { await desktop.axPress("s1:e_stale"); } catch (e) { recovered = String(e.message).includes("STALE_REF"); }
				await desktop.axPress("s1:e_ok");
				return { globalsSafe, recovered };
			`,
		});
		expect(okRun.ok).toBe(true);
		expect(okRun.result).toEqual({ globalsSafe: true, recovered: true });
		expect(pressCalls).toBe(2);
		expect(okRun.ledger.length).toBeGreaterThanOrEqual(3);

		// 2. Fatal SECURE_FIELD_REFUSED cannot be swallowed
		const pwRun = await runDesktopScript({
			driver: fakeDriver,
			lease,
			source: `
				try { await desktop.axPress("s1:e_pw"); } catch (e) {}
				return "should-not-win";
			`,
		});
		expect(pwRun.ok).toBe(false);
		expect(pwRun.errorCode).toBe("SECURE_FIELD_REFUSED");

		// 3. Foreground click without foreground: true fails immediately
		const fgRun = await runDesktopScript({
			driver: fakeDriver,
			lease,
			source: `await desktop.click(10, 10);`,
		});
		expect(fgRun.ok).toBe(false);
		expect(fgRun.errorCode).toBe("FOREGROUND_NOT_DECLARED");

		// 4. Screenshot budget enforced
		const shotRun = await runDesktopScript({
			driver: fakeDriver,
			lease,
			source: `
				for (let i = 0; i < ${SCRIPT_LIMITS.maxScreenshots + 2}; i++) {
					await desktop.windowScreenshot("Brave");
				}
			`,
		});
		expect(shotRun.ok).toBe(false);
		expect(shotRun.errorCode).toBe("SCREENSHOT_BUDGET_EXCEEDED");
	});
});
