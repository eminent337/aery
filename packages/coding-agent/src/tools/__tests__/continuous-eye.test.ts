import { describe, expect, it } from "bun:test";
import {
	LiveScreenFeeder,
	type LiveScreenSource,
	type ScreenFrameChunk,
} from "../../voice/screen-feeder";
import {
	attachContinuousEyeFrame,
	ContinuousEyeSession,
	formatEyeFrameSummary,
	shouldAttachContinuousEyeForBrowser,
	shouldAttachContinuousEyeForDesktop,
} from "../continuous-eye";
import type { CompressedSomScreen } from "../../desktop/set-of-mark";

// Minimal valid JPEG SOI + EOI marker bytes so LiveScreenFeeder treats buffer as JPEG directly.
function makeFakeJpeg(tag: number): Buffer {
	return Buffer.from([0xff, 0xd8, 0xff, 0xe0, tag & 0xff, (tag >> 8) & 0xff, 0xff, 0xd9]);
}

describe("LiveScreenFeeder backward compatibility and extensions", () => {
	it("preserves /live source cycling, frame events, and captureNow return value", async () => {
		let counter = 1;
		const received: ScreenFrameChunk[] = [];
		const feeder = new LiveScreenFeeder({
			fps: 1,
			source: "full",
			captureFrame: async (_source: LiveScreenSource) => makeFakeJpeg(counter++),
		});
		feeder.on("frame", (chunk: ScreenFrameChunk) => received.push(chunk));

		feeder.start();
		const chunk = await feeder.captureNow();
		expect(chunk).not.toBeNull();
		expect(chunk?.mimeType).toBe("image/jpeg");
		expect(chunk?.source).toBe("full");
		expect(feeder.latestFrame).toEqual(chunk!);
		expect(received.length).toBeGreaterThanOrEqual(1);

		expect(feeder.cycleSource()).toBe("window");
		expect(feeder.cycleSource()).toBe("camera");
		expect(feeder.cycleSource()).toBe("off");
		expect(feeder.cycleSource()).toBe("full");

		feeder.stop();
		expect(feeder.isRunning).toBe(false);
	});

	it("supports setTarget for windowQuery and region descriptions", () => {
		const feeder = new LiveScreenFeeder({
			captureFrame: async () => makeFakeJpeg(42),
		});
		feeder.setTarget({ source: "window", windowQuery: "chrome" });
		expect(feeder.currentSource).toBe("window");
		expect(feeder.currentViewDesc).toBe('window "chrome"');

		feeder.setTarget({ source: "full", region: { x: 10, y: 20, w: 640, h: 480 } });
		expect(feeder.currentViewDesc).toBe("region 10,20 640x480");

		feeder.setTarget({ source: "full" });
		expect(feeder.currentViewDesc).toBe("full display");
	});
});

describe("ContinuousEyeSession lifecycle and auto-attach", () => {
	it("runs start -> setView -> capturePostAction -> stop cleanly", async () => {
		let seq = 10;
		const eye = new ContinuousEyeSession({
			idleTimeoutMs: 60_000,
			defaultMarks: false,
			createFeeder: opts =>
				new LiveScreenFeeder({
					...opts,
					captureFrame: async () => makeFakeJpeg(seq++),
				}),
		});

		expect(eye.isActive).toBe(false);
		expect(await eye.capturePostAction(0)).toBeNull();

		const initial = await eye.start({ target: "full" });
		expect(eye.isActive).toBe(true);
		expect(initial?.image.type).toBe("image");
		expect(initial?.image.mimeType).toBe("image/jpeg");
		expect(initial?.viewDesc).toBe("full display");

		const switched = await eye.setView({ target: "firefox" });
		expect(switched?.viewDesc).toBe('window "firefox"');

		const regionView = await eye.setView({ region: { x: 0, y: 0, w: 800, h: 600 } });
		expect(regionView?.viewDesc).toBe("region 0,0 800x600");

		const postAction = await eye.capturePostAction(0);
		expect(postAction?.image.type).toBe("image");

		eye.stop();
		expect(eye.isActive).toBe(false);
		expect(await eye.capturePostAction(0)).toBeNull();
	});

	it("auto-stops after idleTimeoutMs", async () => {
		let seq = 1;
		const eye = new ContinuousEyeSession({
			idleTimeoutMs: 40,
			defaultMarks: false,
			createFeeder: opts =>
				new LiveScreenFeeder({
					...opts,
					captureFrame: async () => makeFakeJpeg(seq++),
				}),
		});

		await eye.start({ target: "full" });
		expect(eye.isActive).toBe(true);
		await new Promise(resolve => setTimeout(resolve, 90));
		expect(eye.isActive).toBe(false);
	});

	it("attaches live JPEG image and liveEye details marker onto mutating tool results", async () => {
		let seq = 100;
		const eye = new ContinuousEyeSession({
			idleTimeoutMs: 60_000,
			defaultMarks: false,
			createFeeder: opts =>
				new LiveScreenFeeder({
					...opts,
					captureFrame: async () => makeFakeJpeg(seq++),
				}),
		});
		await eye.start({ target: "full" });

		const baseResult = {
			content: [{ type: "text" as const, text: "Clicked (100, 200)" }],
			details: { action: "click_at" },
		};
		const enriched = await attachContinuousEyeFrame(baseResult, eye, 0);
		expect(enriched.content.some(p => p.type === "image")).toBe(true);
		expect((enriched.details as { liveEye?: { continuous?: boolean } })?.liveEye?.continuous).toBe(true);

		eye.stop();
		const untouched = await attachContinuousEyeFrame(baseResult, eye, 0);
		expect(untouched.content.some(p => p.type === "image")).toBe(false);
	});

	it("paints Set-of-Mark badges, resolves mark_id to exact pixels, and guards against window switch", async () => {
		let activeAddr = "0xaaa";
		const fakeSom: CompressedSomScreen = {
			displayWidth: 1920,
			displayHeight: 1080,
			activeWindow: {
				address: "0xaaa",
				title: "Browser",
				class: "firefox",
				atX: 0,
				atY: 0,
				width: 1920,
				height: 1080,
				displayWidth: 1920,
				displayHeight: 1080,
			},
			elements: new Map([
				[
					1,
					{
						index: 1,
						role: "button",
						label: "Submit",
						box: { left: 400, top: 200, right: 500, bottom: 240 },
						centerX: 450,
						centerY: 220,
						normX: 234,
						normY: 204,
						clickable: true,
						editable: false,
						scrollable: false,
						focused: false,
						source: "atspi",
					},
				],
			]),
			ordered: [
				{
					index: 1,
					role: "button",
					label: "Submit",
					box: { left: 400, top: 200, right: 500, bottom: 240 },
					centerX: 450,
					centerY: 220,
					normX: 234,
					normY: 204,
					clickable: true,
					editable: false,
					scrollable: false,
					focused: false,
					source: "atspi",
				},
			],
			text: '[1] button "Submit" clickable (450, 220)',
			stabilityHash: 123456,
		};

		const paintedJpeg = makeFakeJpeg(999);
		const eye = new ContinuousEyeSession({
			idleTimeoutMs: 60_000,
			defaultMarks: true,
			createFeeder: opts =>
				new LiveScreenFeeder({
					...opts,
					captureFrame: async () => makeFakeJpeg(1),
				}),
			scanSom: async () => fakeSom,
			paintMarks: async () => paintedJpeg,
			getActiveWindow: async () => ({ address: activeAddr, title: activeAddr === "0xaaa" ? "Browser" : "Other" }),
		});

		const frame = await eye.start({ target: "full", marks: true });
		expect(frame?.marksCount).toBe(1);
		expect(frame?.marksText).toContain('[1] button "Submit"');
		expect(frame?.image.data).toBe(paintedJpeg.toString("base64"));

		const summary = formatEyeFrameSummary({
			...frame!,
			originX: 100,
			originY: 50,
			captureWidth: 800,
			captureHeight: 600,
		});
		expect(summary).toContain("origin=(100,50) size=800x600");
		expect(summary).toContain("click_mark(mark_id)");

		// Exact hit
		const hit = await eye.resolveMark(1);
		expect(hit.ok).toBe(true);
		if (hit.ok) {
			expect(hit.element.centerX).toBe(450);
			expect(hit.element.centerY).toBe(220);
		}

		// Out-of-range mark
		const miss = await eye.resolveMark(99);
		expect(miss.ok).toBe(false);
		if (!miss.ok) expect(miss.error).toBe("mark_not_found");

		// Focus guard refuses if active window changed
		activeAddr = "0xbbb";
		const drifted = await eye.resolveMark(1);
		expect(drifted.ok).toBe(false);
		if (!drifted.ok) expect(drifted.error).toBe("window_changed");

		eye.stop();
		const afterStop = await eye.resolveMark(1);
		expect(afterStop.ok).toBe(false);
		if (!afterStop.ok) expect(afterStop.error).toBe("no_scan");
	});

	it("classifies mutating vs read-only desktop and browser actions accurately", () => {
		expect(shouldAttachContinuousEyeForDesktop("click_at")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("click_mark")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("type_mark")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("type_text")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("run")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("live_click")).toBe(true);
		expect(shouldAttachContinuousEyeForDesktop("list_windows")).toBe(false);
		expect(shouldAttachContinuousEyeForDesktop("live_eye")).toBe(false);
		expect(shouldAttachContinuousEyeForDesktop("cursor_pos")).toBe(false);

		expect(shouldAttachContinuousEyeForBrowser("open")).toBe(true);
		expect(shouldAttachContinuousEyeForBrowser("run")).toBe(true);
		expect(shouldAttachContinuousEyeForBrowser("close")).toBe(false);
	});
});
