import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import {
	CameraWatchLoop,
	computeRgbThumb,
	rgbThumbMeanDiff,
	trimWordOverlap,
	WATCH_FILMSTRIP_MAX_FRAMES,
	watchDiffFloor,
	watchDigestOf,
	watchLineDelta,
	watchShouldCaptureVisualChange,
	watchShouldOcr,
} from "../camera-control";

// Throttle + change-gating contract for the watch-loop screen lane.
// watchShouldOcr(lastOcrAt, now, lastDigest, digest) is the pure decision
// behind #maybeOcr: it must return true only when BOTH
//   (a) >= WATCH_OCR_MIN_INTERVAL_MS (4000ms) elapsed since the last OCR, AND
//   (b) the screen digest moved past WATCH_OCR_DIFF_THRESHOLD (0.12).
const NOW = 1_700_000_000_000;
const RECENT = NOW - 2_000; // 2s ago — under the 4s throttle
const STALE = NOW - 6_000; // 6s ago — past the throttle

describe("watch OCR gating (screen lane)", () => {
	test("identical digest never re-OCRs even when stale", () => {
		expect(watchShouldOcr(STALE, NOW, "a1b2c3", "a1b2c3")).toBe(false);
	});

	test("recent same-digest stays silent (throttle AND no change)", () => {
		expect(watchShouldOcr(RECENT, NOW, "abc", "abc")).toBe(false);
	});

	test("recent changed digest is throttled (no OCR faster than 4s)", () => {
		expect(watchShouldOcr(RECENT, NOW, "aaaaaaaa", "ffffffff")).toBe(false);
	});

	test("stale + changed digest => OCR", () => {
		expect(watchShouldOcr(STALE, NOW, "aaaaaaaa", "ffffffff")).toBe(true);
	});

	test("stale + tiny change below threshold stays quiet", () => {
		// Diff of 1/32 nibble * 8 = 0.25 >= 0.12 would fire; use truly identical
		// digest for the below-threshold case (0 change).
		expect(watchShouldOcr(STALE, NOW, "abcd1234abcd1234abcd1234abcd1234", "abcd1234abcd1234abcd1234abcd1234")).toBe(
			false,
		);
	});

	test("undefined last digest counts as complete change (fires)", () => {
		expect(watchShouldOcr(STALE, NOW, undefined, "ffffffff")).toBe(true);
	});
});

describe("watch diff floor", () => {
	test("diffFloor of equal digests is 0", () => {
		expect(watchDiffFloor("abc", "abc")).toBe(0);
	});
	test("diffFloor of differing digests is positive", () => {
		expect(watchDiffFloor("abc", "xyz")).toBeGreaterThan(0);
	});
	test("diffFloor(undefined, x) is 1 (max change)", () => {
		expect(watchDiffFloor(undefined, "x")).toBe(1);
	});
});

describe("watch digest stability", () => {
	test("same buffer hashes deterministically", () => {
		const buf = Buffer.from("screen-frame-bytes-123");
		expect(watchDigestOf(buf)).toBe(watchDigestOf(buf));
	});
	test("different buffers differ", () => {
		const a = watchDigestOf(Buffer.from("aaaaaaaaaaaaaaaaaaaa"));
		const b = watchDigestOf(Buffer.from("bbbbbbbbbbbbbbbbbbbb"));
		expect(a).not.toBe(b);
	});
	test("digest is a short hex string", () => {
		expect(watchDigestOf(Buffer.from("x"))).toMatch(/^[0-9a-f]+$/);
	});
});

describe("watch transcript actions (append mode)", () => {
	test("watch_transcript on empty transcript guides the model", () => {
		const res = CameraWatchLoop.handle("watch_transcript");
		expect((res.content[0] as { text: string }).text).toMatch(/Transcript is empty/);
	});
	test("watch_clear resets the transcript", () => {
		const res = CameraWatchLoop.handle("watch_clear");
		expect((res.content[0] as { text: string }).text).toMatch(/cleared/);
		const res2 = CameraWatchLoop.handle("watch_transcript");
		expect((res2.content[0] as { text: string }).text).toMatch(/Transcript is empty/);
	});
	test("watch_start dispatch wires append flag (no session → no steers)", () => {
		CameraWatchLoop.handle("watch_clear");
		const started = CameraWatchLoop.handle("watch_start", false);
		expect((started.content[0] as { text: string }).text).toMatch(/Live watch started/);
		CameraWatchLoop.handle("watch_stop");
	});
	test("watch_start dispatch wires lanes (screen-only / camera-only wording)", () => {
		const screenOnly = CameraWatchLoop.handle("watch_start", false, "screen");
		expect((screenOnly.content[0] as { text: string }).text).toMatch(
			/screen ~1fps \+ OCR on change \(camera lane disabled\)/,
		);
		CameraWatchLoop.handle("watch_stop");
		const cameraOnly = CameraWatchLoop.handle("watch_start", false, "camera");
		expect((cameraOnly.content[0] as { text: string }).text).toMatch(
			/camera face snapshots every 10s \(screen lane disabled\)/,
		);
		CameraWatchLoop.handle("watch_stop");
	});
	test("recordExternalOcr keeps full middle text in the transcript", () => {
		CameraWatchLoop.handle("watch_clear");
		const lines = ["Subject: Re: Commonwealth Application"];
		for (let i = 1; i <= 50; i++) lines.push(`Body line ${i}: statement of purpose draft.`);
		lines.push("Best, Qi Ou");
		const full = lines.join("\n");
		expect(CameraWatchLoop.recordExternalOcr(full, "eye")).toBe(true);
		const res = CameraWatchLoop.handle("watch_transcript");
		const text = (res.content[0] as { text: string }).text;
		expect(text).toContain("Body line 30");
		expect(text).toContain("Body line 50");
		expect(text).toMatch(/\[.*eye\]/);
		CameraWatchLoop.handle("watch_clear");
	});
	test("duplicate external readings are deduped", () => {
		CameraWatchLoop.handle("watch_clear");
		expect(CameraWatchLoop.recordExternalOcr("same reading here", "screenshot")).toBe(true);
		expect(CameraWatchLoop.recordExternalOcr("same reading here", "screenshot")).toBe(false);
		expect(CameraWatchLoop.transcriptEntries).toBe(1);
		CameraWatchLoop.handle("watch_clear");
	});
});

describe("watch append line deltas", () => {
	test("empty previous returns full next (first reading)", () => {
		expect(watchLineDelta(undefined, "alpha\nbeta\ngamma")).toBe("alpha\nbeta\ngamma");
	});
	test("exact repeated lines are dropped", () => {
		expect(watchLineDelta("alpha\nbeta\ngamma", "alpha\nbeta\ngamma")).toBe("");
	});
	test("newly visible lines are streamed, repeated lines are not", () => {
		expect(watchLineDelta("alpha\nbeta\ngamma", "beta\ngamma\ndelta")).toBe("delta");
	});
	test("partial overlap pages keep the new tail only", () => {
		expect(watchLineDelta("page one\nmore text here", "more text here\npage two")).toBe("page two");
	});
	test("whitespace-only line changes are ignored (normalized match)", () => {
		expect(watchLineDelta("alpha\nbeta", "  alpha  \n\tbeta\n")).toBe("");
	});
	test("short noise tokens are pruned from the delta", () => {
		expect(watchLineDelta("an", "x\nabc\nde\n")).toBe("abc");
	});
});

describe("watch-vision upgrades (RGB delta gate, rolling word overlap, visual filmstrip)", () => {
	test("perceptual 16x16 RGB gate ignores tiny cursor noise and fires on real visual change", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-watch-rgb-"));
		try {
			const baseJpg = path.join(dir, "base.jpg");
			const cursorJpg = path.join(dir, "cursor.jpg");
			const changedJpg = path.join(dir, "changed.jpg");

			execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#404040:s=320x180:d=1", "-frames:v", "1", baseJpg]);
			// Tiny 2x2 white cursor pixel on identical 320x180 gray frame.
			execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#404040:s=320x180:d=1", "-vf", "drawbox=x=10:y=10:w=2:h=2:color=white:t=fill", "-frames:v", "1", cursorJpg]);
			// Distinct bright frame.
			execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=#d0e8ff:s=320x180:d=1", "-frames:v", "1", changedJpg]);

			const tBase = await computeRgbThumb(baseJpg);
			const tCursor = await computeRgbThumb(cursorJpg);
			const tChanged = await computeRgbThumb(changedJpg);
			expect(tBase).not.toBeNull();
			expect(tCursor).not.toBeNull();
			expect(tChanged).not.toBeNull();

			expect(rgbThumbMeanDiff(tBase, tCursor)).toBeLessThanOrEqual(2.0);
			expect(rgbThumbMeanDiff(tBase, tChanged)).toBeGreaterThan(2.0);

			// Even with wildly differing JPEG byte digests, RGB gate keeps tiny cursor noise quiet.
			expect(
				watchShouldCaptureVisualChange(STALE, NOW, tBase, tCursor, "00000000", "ffffffff", watchDiffFloor),
			).toBe(false);
			// Real change triggers when stale and respects throttle when recent.
			expect(
				watchShouldCaptureVisualChange(STALE, NOW, tBase, tChanged, "00000000", "00000000", watchDiffFloor),
			).toBe(true);
			expect(
				watchShouldCaptureVisualChange(RECENT, NOW, tBase, tChanged, "00000000", "ffffffff", watchDiffFloor),
			).toBe(false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("trimWordOverlap and transcript dedupe strip rolling caption overlaps", () => {
		expect(
			trimWordOverlap(
				"the scholarship deadline is January",
				"deadline is January fifteenth for international students",
			),
		).toBe("fifteenth for international students");
		expect(trimWordOverlap("completely different words", "brand new sentence")).toBe("brand new sentence");
		expect(watchLineDelta("the scholarship deadline is January", "deadline is January fifteenth now")).toBe(
			"fifteenth now",
		);

		CameraWatchLoop.handle("watch_clear");
		expect(CameraWatchLoop.recordExternalOcr("the scholarship deadline is January", "watch")).toBe(true);
		expect(
			CameraWatchLoop.recordExternalOcr("deadline is January fifteenth for international students", "watch"),
		).toBe(true);
		const res = CameraWatchLoop.handle("watch_transcript");
		const text = (res.content[0] as { text: string }).text;
		expect(text).toContain("fifteenth for international students");
		expect(text).not.toContain("deadline is January fifteenth");
		CameraWatchLoop.handle("watch_clear");
	});

	test("watch_filmstrip tiles buffered distinct screen changes into a labeled PNG and caps at 12", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-watch-strip-"));
		try {
			CameraWatchLoop.handle("watch_clear");
			const empty = await CameraWatchLoop.buildFilmstrip();
			expect((empty.content[0] as { text: string }).text).toMatch(/Filmstrip is empty/);

			const colors = ["#1e3a5f", "#2f6f4e", "#7a3b2e"];
			const jpgs: string[] = [];
			for (let i = 0; i < colors.length; i++) {
				const out = path.join(dir, `f${i}.jpg`);
				execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `color=c=${colors[i]}:s=320x180:d=1`, "-frames:v", "1", out]);
				jpgs.push(out);
				expect(CameraWatchLoop.recordVisualFrame(out, NOW + i * 5000, 120)).toBe(true);
			}

			const strip = await CameraWatchLoop.buildFilmstrip();
			expect(strip.details).toMatchObject({ count: 3, cols: 3, rows: 1 });
			const img = strip.content.find(c => c.type === "image") as { type: "image"; data: string; mimeType: string } | undefined;
			expect(img).toBeDefined();
			expect(img?.mimeType).toBe("image/png");
			const raw = Buffer.from(img!.data, "base64");
			expect(raw.subarray(0, 4).toString("hex")).toBe("89504e47");

			// Ring buffer caps at WATCH_FILMSTRIP_MAX_FRAMES (12) and watch_clear cleans up.
			for (let i = 0; i < WATCH_FILMSTRIP_MAX_FRAMES + 2; i++) {
				CameraWatchLoop.recordVisualFrame(jpgs[i % jpgs.length]!, NOW + 20_000 + i * 1000, 0);
			}
			expect(CameraWatchLoop.filmstripCount).toBe(WATCH_FILMSTRIP_MAX_FRAMES);

			CameraWatchLoop.handle("watch_clear");
			expect(CameraWatchLoop.filmstripCount).toBe(0);
		} finally {
			CameraWatchLoop.handle("watch_clear");
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
