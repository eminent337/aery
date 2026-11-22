import { describe, expect, it } from "bun:test";
import {
	LiveScreenFeeder,
	type LiveScreenSource,
	type ScreenFrameChunk,
} from "../../voice/screen-feeder";
import {
	attachContinuousEyeFrame,
	ContinuousEyeSession,
	shouldAttachContinuousEyeForBrowser,
	shouldAttachContinuousEyeForDesktop,
} from "../continuous-eye";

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

	it("classifies mutating vs read-only desktop and browser actions accurately", () => {
		expect(shouldAttachContinuousEyeForDesktop("click_at")).toBe(true);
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
