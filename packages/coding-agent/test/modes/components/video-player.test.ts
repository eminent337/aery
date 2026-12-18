import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractCompletePngFrames, VideoPlayer, type VideoPlayerTheme } from "@aryee337/aery/modes/components/video-player";
import { ImageProtocol, TERMINAL } from "@aryee337/aery-tui";

const TEST_THEME: VideoPlayerTheme = {
	fallbackColor: s => s,
	accentColor: s => s,
	dimColor: s => s,
	successColor: s => s,
};

describe("VideoPlayer async streaming & flicker-free rendering", () => {
	let tmpDir: string;
	let videoPath: string;
	const mutableTerm = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
	const origProtocol = mutableTerm.imageProtocol;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-vplayer-test-"));
		videoPath = path.join(tmpDir, "clip.mp4");
		const res = spawnSync(
			"ffmpeg",
			["-y", "-f", "lavfi", "-i", "color=c=0x2288ee:s=320x240:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath],
			{ stdio: "pipe" },
		);
		if (res.status !== 0) {
			throw new Error(`ffmpeg failed in test setup: ${res.stderr?.toString()}`);
		}
		mutableTerm.imageProtocol = ImageProtocol.Kitty;
	});

	afterEach(() => {
		mutableTerm.imageProtocol = origProtocol;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("extracts complete PNG frames without splitting IDAT chunks", () => {
		const onePx = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"base64",
		);
		const partial = Buffer.concat([onePx, onePx.subarray(0, 18)]);
		const { frames, remainder } = extractCompletePngFrames(partial);
		expect(frames).toHaveLength(1);
		expect(frames[0]?.equals(onePx)).toBe(true);
		expect(remainder.length).toBe(18);
	});

	it("streams scaled frames in-memory, omits a=d on subsequent frames, and cleans up cleanly", async () => {
		const player = new VideoPlayer(videoPath, TEST_THEME, { maxWidthCells: 40, maxHeightCells: 12 });
		let renders = 0;
		const setup = await player.start({
			addInputListener: () => () => {},
			requestRender: () => {
				renders++;
			},
		});

		expect(setup.ready).toBe(true);
		expect(player.frameCount).toBeGreaterThanOrEqual(1);
		expect(player.isPlaying).toBe(true);

		// First rendered frame should emit initial Kitty placement (`a=d,d=I` + `a=T`).
		const firstLines = player.render(80);
		const firstImg = firstLines.find(l => TERMINAL.isImageLine(l));
		expect(firstImg).toBeDefined();
		expect(firstImg).toContain("a=d,d=I,i=");

		// Wait briefly for remaining frames to stream, then advance/seek cleanly.
		await Bun.sleep(250);
		player.seek(0.2);
		const secondLines = player.render(80);
		const secondImg = secondLines.find(l => TERMINAL.isImageLine(l));
		expect(secondImg).toBeDefined();
		// Subsequent frames swap atomically in-place without flashing blank (`a=d,d=I` omitted).
		expect(secondImg).not.toContain("a=d,d=I");
		expect(secondImg).toContain("p=1");

		player.togglePlay();
		expect(player.isPlaying).toBe(false);
		player.restart();
		expect(player.isPlaying).toBe(true);
		expect(player.frameIndex).toBe(0);
		expect(renders).toBeGreaterThan(0);

		player.close();
		expect(player.render(80)).toEqual([]);
	});
});
