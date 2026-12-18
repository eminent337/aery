import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MediaStateManager } from "@aryee337/aery/modes/components/studio/media-state";
import { AeryMediaStudioOverlay } from "@aryee337/aery/modes/components/studio/media-studio-overlay";
import { initTheme } from "@aryee337/aery/modes/theme/theme";
import { ImageProtocol, TERMINAL, TUI, visibleWidth } from "@aryee337/aery-tui";

/** Strip ANSI colors so assertions don't depend on terminal styling. */
function plain(rendered: string[]): string {
	return rendered.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}

beforeAll(async () => {
	await initTheme();
});

describe("AeryMediaStudioOverlay", () => {
	it("fills the terminal height exactly like /hub (not a bottom panel)", () => {
		const studio = new AeryMediaStudioOverlay();
		const lines = studio.render(120);

		const termHeight = process.stdout.rows || 40;
		expect(lines.length).toBe(termHeight);

		const output = plain(lines);
		expect(output).toContain("✦ Aery Media Studio");
		expect(output).toContain("[● Image]");
		expect(output).toContain("(  Video )");
		expect(output).toContain("model: auto (best free)");
		expect(output).toContain("[enter] render");
		studio.dispose();
	});

	it("toggles Image/Video mode with Tab", () => {
		const studio = new AeryMediaStudioOverlay();
		studio.handleInput("\t");
		const output = plain(studio.render(120));
		expect(output).toContain("(  Image )");
		expect(output).toContain("[● Video]");
		studio.dispose();
	});

	it("closes on Escape when picker is not open", () => {
		const studio = new AeryMediaStudioOverlay();
		let closed = 0;
		studio.onClose = () => {
			closed++;
		};
		studio.handleInput("\x1b");
		expect(closed).toBe(1);
		studio.dispose();
	});

	it("cancels the model picker on Escape without closing studio", () => {
		const studio = new AeryMediaStudioOverlay();
		let closed = 0;
		studio.onClose = () => {
			closed++;
		};

		// Open picker with alt+m
		studio.handleInput("\x1bm");
		// Press Escape to cancel picker
		studio.handleInput("\x1b");

		// Studio should still be open!
		expect(closed).toBe(0);

		// Pressing Escape again closes studio
		studio.handleInput("\x1b");
		expect(closed).toBe(1);
		studio.dispose();
	});

	it("never overflows line width on narrow terminals (60 cols)", () => {
		const studio = new AeryMediaStudioOverlay();
		const lines = studio.render(60);
		for (const line of lines) {
			if (TERMINAL.isImageLine(line)) continue;
			expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		}
		studio.dispose();
	});

	it("emits Kitty image lines unwrapped without box borders so graphics placement is never corrupted", () => {
		const tmpPng = path.join(os.tmpdir(), `aery-studio-test-${Date.now()}.png`);
		const onePixelPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"base64",
		);
		fs.writeFileSync(tmpPng, onePixelPng);

		const mutableTerm = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
		const prevProtocol = mutableTerm.imageProtocol;
		mutableTerm.imageProtocol = ImageProtocol.Kitty;
		const snapSpy = spyOn(MediaStateManager.instance(), "getSnapshot").mockReturnValue({
			jobs: [],
			gallery: [
				{
					id: "test-img-1",
					kind: "image",
					path: tmpPng,
					prompt: "test kitty preview",
					provider: "test",
					model: "test-model",
				} as any,
			],
			selectedIndex: 0,
		});

		try {
			const studio = new AeryMediaStudioOverlay();
			const lines = studio.render(100);
			const imageLines = lines.filter(l => TERMINAL.isImageLine(l));
			expect(imageLines.length).toBeGreaterThan(0);
			for (const imgLine of imageLines) {
				expect(imgLine.startsWith("│")).toBe(false);
				expect(imgLine.endsWith("│")).toBe(false);
				expect(imgLine).toContain("a=d,d=I,i=");
				expect(imgLine).toContain("p=1");
			}
			studio.dispose();
		} finally {
			snapSpy.mockRestore();
			mutableTerm.imageProtocol = prevProtocol;
			try {
				fs.unlinkSync(tmpPng);
			} catch {
				// ignore
			}
		}
	});

	it("does not close when typing 'q' and lets user type full prompts", () => {
		const studio = new AeryMediaStudioOverlay();
		let closed = 0;
		studio.onClose = () => {
			closed++;
		};
		for (const ch of "a quiet queen") {
			studio.handleInput(ch);
		}
		expect(closed).toBe(0);
		const output = plain(studio.render(100));
		expect(output).toContain("prompt > a quiet queen");
		studio.dispose();
	});

	it("syncs alt+a / alt+d / alt+r directly with MediaStateManager and updates the header", () => {
		const studio = new AeryMediaStudioOverlay();
		const mgr = MediaStateManager.instance();
		const prevImgRatio = mgr.imageSettings.aspectRatio;
		const prevVidDur = mgr.videoSettings.duration;
		const prevVidRes = mgr.videoSettings.resolution;

		studio.handleInput("\x1ba"); // alt+a in image mode
		expect(mgr.imageSettings.aspectRatio).not.toBe(prevImgRatio);
		expect(plain(studio.render(120))).toContain(`ratio ${mgr.imageSettings.aspectRatio}`);

		studio.handleInput("\t"); // switch to video mode
		studio.handleInput("\x1bd"); // alt+d video duration
		studio.handleInput("\x1br"); // alt+r video resolution
		expect(mgr.videoSettings.duration).not.toBe(prevVidDur);
		expect(mgr.videoSettings.resolution).not.toBe(prevVidRes);
		const videoOut = plain(studio.render(120));
		expect(videoOut).toContain(`len ${mgr.videoSettings.duration}s`);
		expect(videoOut).toContain(`res ${mgr.videoSettings.resolution}`);
		studio.dispose();
	});

	it("surfaces failed job errors without shifting the hero canvas row position", () => {
		const studio = new AeryMediaStudioOverlay();
		const findHeroIdx = (lines: string[]) => lines.findIndex(l => l.includes("Studio Canvas"));

		const snapSpy = spyOn(MediaStateManager.instance(), "getSnapshot");
		snapSpy.mockReturnValue({ jobs: [], gallery: [], selectedIndex: -1 });
		const idleHeroRow = findHeroIdx(studio.render(100));

		snapSpy.mockReturnValue({
			jobs: [{ id: "j1", kind: "image", subject: "sunset", status: "running", note: "rendering..." } as any],
			gallery: [],
			selectedIndex: -1,
		});
		const runningOut = studio.render(100);
		expect(findHeroIdx(runningOut)).toBe(idleHeroRow);

		snapSpy.mockReturnValue({
			jobs: [
				{
					id: "j1",
					kind: "image",
					subject: "sunset",
					status: "failed",
					error: "missing API key",
					finishedAt: Date.now(),
				} as any,
			],
			gallery: [],
			selectedIndex: -1,
		});
		const failedOut = studio.render(100);
		expect(findHeroIdx(failedOut)).toBe(idleHeroRow);
		expect(plain(failedOut)).toContain("missing API key");

		snapSpy.mockRestore();
		studio.dispose();
	});

	it("loads persisted gallery images and videos from disk while ignoring corrupt stubs", async () => {
		const tmpStudioDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-studio-disk-"));
		try {
			const imgDir = path.join(tmpStudioDir, "images");
			const vidDir = path.join(tmpStudioDir, "videos");
			fs.mkdirSync(imgDir, { recursive: true });
			fs.mkdirSync(vidDir, { recursive: true });

			const realPng = path.join(imgDir, "2026-12-18T10-00-00Z.png");
			const stubMp4 = path.join(vidDir, "tiny-stub.mp4");
			const realMp4 = path.join(vidDir, "2026-12-18T10-01-00Z.mp4");
			fs.writeFileSync(realPng, Buffer.alloc(2048, 7));
			fs.writeFileSync(`${realPng}.meta.json`, JSON.stringify({ prompt: "obsidian citadel", provider: "agnes", model: "flash" }));
			fs.writeFileSync(stubMp4, Buffer.alloc(18, 1));
			fs.writeFileSync(realMp4, Buffer.alloc(4096, 9));

			const mgr = new MediaStateManager();
			const count = await mgr.loadGalleryFromDisk(tmpStudioDir);
			expect(count).toBe(2);
			const snap = mgr.getSnapshot();
			expect(snap.gallery).toHaveLength(2);
			expect(snap.gallery.some(g => g.prompt === "obsidian citadel" && g.provider === "agnes")).toBe(true);
			expect(snap.gallery.some(g => g.path === realMp4 && g.kind === "video")).toBe(true);
			expect(snap.gallery.some(g => g.path === stubMp4)).toBe(false);
		} finally {
			fs.rmSync(tmpStudioDir, { recursive: true, force: true });
		}
	});

	it("preserves Kitty APC sequences when AeryMediaStudioOverlay renders via TUI overlay compositor", async () => {
		const tmpPng = path.join(os.tmpdir(), `aery-studio-tui-${Date.now()}.png`);
		const onePixelPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"base64",
		);
		fs.writeFileSync(tmpPng, onePixelPng);

		const mutableTerm = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
		const prevProtocol = mutableTerm.imageProtocol;
		mutableTerm.imageProtocol = ImageProtocol.Kitty;
		const snapSpy = spyOn(MediaStateManager.instance(), "getSnapshot").mockReturnValue({
			jobs: [],
			gallery: [
				{
					id: "test-img-tui",
					kind: "image",
					path: tmpPng,
					prompt: "tui overlay kitty",
					provider: "test",
					model: "test-model",
				} as any,
			],
			selectedIndex: 0,
		});

		try {
			const studio = new AeryMediaStudioOverlay();
			const writes: string[] = [];
			const tui = new TUI({
				start: () => {},
				stop: () => {},
				write: (chunk: string) => {
					writes.push(chunk);
				},
				hideCursor: () => {},
				showCursor: () => {},
				clearScreen: () => {},
				columns: 100,
				rows: process.stdout.rows || 40,
			} as any);
			tui.addChild({ render: () => Array.from({ length: 10 }, () => "base"), invalidate: () => {} });
			tui.showOverlay(studio, { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: 0 });
			tui.start();
			await Bun.sleep(30);
			tui.stop();

			const outputBytes = writes.join("");
			expect(outputBytes).toContain("\x1b_Ga=T,f=100,C=1,q=2");
			expect(outputBytes).toContain(",p=1;");
			studio.dispose();
		} finally {
			snapSpy.mockRestore();
			mutableTerm.imageProtocol = prevProtocol;
			try {
				fs.unlinkSync(tmpPng);
			} catch {}
		}
	});
});
