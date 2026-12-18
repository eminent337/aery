import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MediaStateManager } from "@aryee337/aery/modes/components/studio/media-state";
import { AeryMediaStudioOverlay } from "@aryee337/aery/modes/components/studio/media-studio-overlay";
import { initTheme } from "@aryee337/aery/modes/theme/theme";
import { ImageProtocol, TERMINAL, TUI, visibleWidth } from "@aryee337/aery-tui";
import { isKittyProtocolActive, setKittyProtocolActive } from "@aryee337/aery-tui/keys";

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

	it("opens History view with alt+h, filters/sorts, respects narrow width, and returns on Escape without closing studio", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-studio-hist-ui-"));
		const mgr = MediaStateManager.instance();
		const loadedPaths: string[] = [];
		try {
			const imgDir = path.join(tmpDir, "images");
			const vidDir = path.join(tmpDir, "videos");
			fs.mkdirSync(imgDir, { recursive: true });
			fs.mkdirSync(vidDir, { recursive: true });

			const imgPath = path.join(imgDir, "sunset.png");
			const vidPath = path.join(vidDir, "waves.mp4");
			fs.writeFileSync(imgPath, Buffer.alloc(2048, 3));
			fs.writeFileSync(
				`${imgPath}.meta.json`,
				JSON.stringify({ prompt: "golden sunset compass", provider: "antigravity", model: "flash", timestamp: 2000 }),
			);
			fs.writeFileSync(vidPath, Buffer.alloc(4096, 5));
			fs.writeFileSync(
				`${vidPath}.meta.json`,
				JSON.stringify({ prompt: "calm ocean clip", provider: "agnes", model: "v2.5", timestamp: 3000 }),
			);
			loadedPaths.push(imgPath, vidPath);

			await mgr.loadGalleryFromDisk(tmpDir);

			const studio = new AeryMediaStudioOverlay();
			let closed = 0;
			studio.onClose = () => {
				closed++;
			};

			// Open History view via alt+h
			studio.handleInput("\x1bh");
			let out = plain(studio.render(110));
			expect(out).toContain("[● History ·");
			expect(out).toContain("[All] (Images) (Videos)");
			expect(out).toContain("calm ocean clip");
			expect(out).toContain("golden sunset compass");

			// Narrow terminal (60 cols) never overflows and keeps exact height
			const narrowLines = studio.render(60);
			expect(narrowLines.length).toBe(process.stdout.rows || 40);
			for (const l of narrowLines) {
				expect(visibleWidth(l)).toBeLessThanOrEqual(60);
			}

			// Filter 'f' -> Images only
			studio.handleInput("f");
			out = plain(studio.render(110));
			expect(out).toContain("(All) [Images] (Videos)");
			expect(out).toContain("golden sunset compass");
			expect(out).not.toContain("calm ocean clip");

			// Sort 't' cycles newest -> oldest -> size
			studio.handleInput("t");
			out = plain(studio.render(110));
			expect(out).toContain("sort: oldest");

			// Escape returns to Create view without closing Studio
			studio.handleInput("\x1b");
			expect(closed).toBe(0);
			expect(plain(studio.render(110))).toContain("[● Image]");

			// Pressing alt+h then Enter selects item back in Create view
			studio.handleInput("\x1bh");
			studio.handleInput("\r");
			expect(closed).toBe(0);
			expect(plain(studio.render(110))).toContain("[● Image]");

			studio.dispose();
		} finally {
			for (const p of loadedPaths) {
				await mgr.deleteGalleryItem(p);
			}
			mgr.setStatusMessage(undefined);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("supports Save-to-Dir dock, Delete confirmation dock, and Open New canvas cleanly", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-studio-ops-ui-"));
		const exportDir = path.join(tmpDir, "saved-output");
		const mgr = MediaStateManager.instance();
		const loadedPaths: string[] = [];
		try {
			const imgDir = path.join(tmpDir, "studio", "images");
			fs.mkdirSync(imgDir, { recursive: true });
			const imgPath = path.join(imgDir, "hero.png");
			const onePixelPng = Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
				"base64",
			);
			// Pad PNG comment/trailing bytes slightly or keep > 1024 bytes so loadGalleryFromDisk loads it.
			fs.writeFileSync(imgPath, Buffer.concat([onePixelPng, Buffer.alloc(1100, 0)]));
			fs.writeFileSync(
				`${imgPath}.meta.json`,
				JSON.stringify({ prompt: "nebula lighthouse", provider: "antigravity", model: "flash", timestamp: 5000 }),
			);
			loadedPaths.push(imgPath);

			await mgr.loadGalleryFromDisk(path.join(tmpDir, "studio"));
			const idx = mgr.getSnapshot().gallery.findIndex(g => g.path === imgPath);
			expect(idx).toBeGreaterThanOrEqual(0);
			mgr.selectIndex(idx);

			const studio = new AeryMediaStudioOverlay();
			let closed = 0;
			studio.onClose = () => {
				closed++;
			};

			// Open Save-to-Dir dock via alt+s, cancel once with Esc, then re-open and confirm Enter
			studio.handleInput("\x1bs");
			expect(plain(studio.render(110))).toContain("Save Copy to Directory");
			studio.handleInput("\x1b");
			expect(closed).toBe(0);
			expect(plain(studio.render(110))).not.toContain("Save Copy to Directory");

			// Clear prompt and test alt+n (Open New canvas)
			for (const ch of "draft prompt") studio.handleInput(ch);
			expect(plain(studio.render(110))).toContain("prompt > draft prompt");
			studio.handleInput("\x1bn");
			const newOut = plain(studio.render(110));
			expect(newOut).toContain("prompt > ▊");
			expect(newOut).toContain("Started new canvas");
			expect(closed).toBe(0);

			// Jump back to History, save item to exportDir, then test Delete confirm (n cancels, y deletes)
			studio.handleInput("\x1bh");
			const histLines = plain(studio.render(110));
			expect(histLines).toContain("nebula lighthouse");

			// Open Save dock in History view ('s'), replace path with exportDir using ctrl+u then typing
			studio.handleInput("s");
			expect(plain(studio.render(110))).toContain("Save Copy to Directory");
			studio.handleInput("\x15"); // ctrl+u clears prefilled input
			for (const ch of exportDir) studio.handleInput(ch);
			studio.handleInput("\r");
			await Bun.sleep(60);

			const exportedFile = path.join(exportDir, "nebula-lighthouse.png");
			expect(fs.existsSync(exportedFile)).toBe(true);
			expect(plain(studio.render(110))).toContain("Saved →");

			// Open Delete confirm ('d'), cancel with 'n' (file stays on disk)
			studio.handleInput("d");
			expect(plain(studio.render(110))).toContain("Confirm Delete");
			studio.handleInput("n");
			expect(fs.existsSync(imgPath)).toBe(true);

			// Open Delete confirm ('d'), confirm with 'y' (file unlinked from disk)
			studio.handleInput("d");
			studio.handleInput("y");
			await Bun.sleep(60);
			expect(fs.existsSync(imgPath)).toBe(false);
			expect(mgr.getSnapshot().gallery.some(g => g.path === imgPath)).toBe(false);

			studio.dispose();
		} finally {
			for (const p of loadedPaths) {
				await mgr.deleteGalleryItem(p);
			}
			mgr.setStatusMessage(undefined);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("handles NumLock modifyOtherKeys alt+a/d/r/m + F3-F6 shortcuts and keeps ratio visible at 80 cols", () => {
		const studio = new AeryMediaStudioOverlay();
		const mgr = MediaStateManager.instance();
		const prevImgRatio = mgr.imageSettings.aspectRatio;
		const prevVidDur = mgr.videoSettings.duration;
		const prevVidRes = mgr.videoSettings.resolution;

		try {
			// NumLock + Alt modifyOtherKeys sequences
			studio.handleInput("\x1b[27;131;97~"); // alt+a (NumLock) -> image ratio
			expect(mgr.imageSettings.aspectRatio).not.toBe(prevImgRatio);
			const out80 = plain(studio.render(80));
			expect(out80).toContain(`ratio ${mgr.imageSettings.aspectRatio}`);
			expect(out80).toContain(`Aspect ratio: ${mgr.imageSettings.aspectRatio}`);

			studio.handleInput("\t"); // switch to video mode
			studio.handleInput("\x1b[27;131;100~"); // alt+d (NumLock) -> duration
			studio.handleInput("\x1b[27;131;114~"); // alt+r (NumLock) -> resolution
			expect(mgr.videoSettings.duration).not.toBe(prevVidDur);
			expect(mgr.videoSettings.resolution).not.toBe(prevVidRes);
			const vidOut80 = plain(studio.render(80));
			expect(vidOut80).toContain(`len ${mgr.videoSettings.duration}s`);
			expect(vidOut80).toContain(`res ${mgr.videoSettings.resolution}`);

			// alt+m (NumLock) opens model picker, Esc closes it
			studio.handleInput("\x1b[27;131;109~");
			expect(studio.isPickerOpen).toBe(true);
			studio.handleInput("\x1b");
			expect(studio.isPickerOpen).toBe(false);

			// Function key alias F4 cycles video ratio
			const beforeF4 = mgr.videoSettings.ratio;
			studio.handleInput("\x1bOS"); // F4 (SS3)
			expect(mgr.videoSettings.ratio).not.toBe(beforeF4);
		} finally {
			mgr.setStatusMessage(undefined);
			studio.dispose();
		}
	});

	it("submits via Kitty Enter after alt+n, clears Started new canvas, and displays failure on Studio Canvas", async () => {
		const prevKitty = isKittyProtocolActive();
		const mgr = MediaStateManager.instance();
		const prevSpec = mgr.getContextSpec();
		const studio = new AeryMediaStudioOverlay();
		try {
			setKittyProtocolActive(true);
			mgr.setContext(undefined);

			studio.handleInput("\t"); // Video mode
			studio.handleInput("\x1bn"); // alt+n -> Started new canvas
			expect(plain(studio.render(100))).toContain("Started new canvas");

			for (const ch of "ocean waves") studio.handleInput(ch);
			studio.handleInput("\x1b[13u"); // Kitty Enter
			await Bun.sleep(20);

			const out = plain(studio.render(100));
			expect(out).not.toContain("Started new canvas");
			expect(out).toContain("video generation failed");
			expect(out).toContain("studio not attached to a session");
			expect(out).toContain("video failed: studio not attached to a session");
		} finally {
			setKittyProtocolActive(prevKitty);
			mgr.setContext(prevSpec);
			mgr.setStatusMessage(undefined);
			studio.dispose();
		}
	});
});
