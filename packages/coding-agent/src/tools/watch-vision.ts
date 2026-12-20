/**
 * Visual intelligence helpers for Aery's live Eye (`CameraWatchLoop`).
 *
 * Ported from `video-watch` (`frames.py`, `sheets.py`, `transcribe.py`):
 * 1. Perceptual 16×16 RGB thumbnail delta gate (ignores blinking cursors,
 *    clock ticks, and JPEG re-compression noise).
 * 2. Rolling word-overlap deduplication for scrolling captions / feeds.
 * 3. Timestamped contact-sheet filmstrip tiling (`HH:MM:SS` labels via ffmpeg).
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Thumbnail dimension for perceptual frame-delta gating (16×16 RGB = 768 bytes). */
export const WATCH_RGB_THUMB_SIZE = 16;
export const WATCH_RGB_THUMB_BYTES = WATCH_RGB_THUMB_SIZE * WATCH_RGB_THUMB_SIZE * 3;
/** Mean per-channel RGB difference (0–255) above which a frame counts as a real visual change. */
export const WATCH_RGB_DIFF_THRESHOLD = 2.0;
/** Maximum distinct screen-change frames retained in the live visual filmstrip ring buffer. */
export const WATCH_FILMSTRIP_MAX_FRAMES = 12;

/**
 * Downscale an image to a 16×16 raw RGB24 buffer (768 bytes) using ffmpeg.
 * Returns `null` if ffmpeg is unavailable or decoding fails so callers fall back
 * cleanly to byte-digest gating.
 */
export async function computeRgbThumb(imagePath: string): Promise<Uint8Array | null> {
	try {
		const { stdout } = await execFileAsync(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-i",
				imagePath,
				"-vf",
				`scale=${WATCH_RGB_THUMB_SIZE}:${WATCH_RGB_THUMB_SIZE}:flags=area`,
				"-frames:v",
				"1",
				"-f",
				"rawvideo",
				"-pix_fmt",
				"rgb24",
				"pipe:1",
			],
			{ encoding: "buffer", timeout: 2000, maxBuffer: 4096 },
		);
		const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
		if (buf.length !== WATCH_RGB_THUMB_BYTES) return null;
		return new Uint8Array(buf);
	} catch {
		return null;
	}
}

/**
 * Mean absolute per-channel difference (0–255) between two RGB24 thumbnails.
 * Returns `255` when either thumbnail is missing or lengths do not match.
 */
export function rgbThumbMeanDiff(a: Uint8Array | undefined | null, b: Uint8Array | undefined | null): number {
	if (!a || !b || a.length === 0 || a.length !== b.length) return 255;
	let sum = 0;
	for (let i = 0; i < a.length; i++) {
		sum += Math.abs(a[i]! - b[i]!);
	}
	return sum / a.length;
}

/**
 * Unified change gate: enforces throttle interval, prefers perceptual 16×16 RGB
 * delta when both thumbnails are valid, and falls back to byte-digest diffFloor.
 */
export function watchShouldCaptureVisualChange(
	lastAt: number,
	now: number,
	lastThumb: Uint8Array | undefined | null,
	nextThumb: Uint8Array | undefined | null,
	lastDigest: string | undefined,
	nextDigest: string,
	fallbackDiffFloor: (a: string | undefined, b: string | undefined) => number,
	options?: {
		minIntervalMs?: number;
		rgbThreshold?: number;
		fallbackDiffThreshold?: number;
	},
): boolean {
	const minIntervalMs = options?.minIntervalMs ?? 4000;
	if (now - lastAt < minIntervalMs) return false;
	const rgbThreshold = options?.rgbThreshold ?? WATCH_RGB_DIFF_THRESHOLD;
	if (
		lastThumb &&
		nextThumb &&
		lastThumb.length === WATCH_RGB_THUMB_BYTES &&
		nextThumb.length === WATCH_RGB_THUMB_BYTES
	) {
		return rgbThumbMeanDiff(lastThumb, nextThumb) > rgbThreshold;
	}
	const fallbackThreshold = options?.fallbackDiffThreshold ?? 0.12;
	return fallbackDiffFloor(lastDigest, nextDigest) >= fallbackThreshold;
}

function normalizeWord(word: string): string {
	return word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
}

function containsWordSequence(haystack: string[], needle: string[]): boolean {
	if (needle.length === 0) return true;
	if (needle.length > haystack.length) return false;
	for (let i = 0; i <= haystack.length - needle.length; i++) {
		let matched = true;
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				matched = false;
				break;
			}
		}
		if (matched) return true;
	}
	return false;
}

/**
 * Strip overlapping leading words of `next` that already appeared at the end
 * of `previous` (rolling captions, live subtitles, scrolling feeds).
 */
export function trimWordOverlap(previous: string | undefined, next: string, minOverlapWords = 2): string {
	const nextTrimmed = next.trim();
	if (!nextTrimmed) return "";
	const prevTrimmed = (previous ?? "").trim();
	if (!prevTrimmed) return nextTrimmed;

	const prevWords = prevTrimmed.split(/\s+/);
	const nextWords = nextTrimmed.split(/\s+/);
	const prevNorm = prevWords.map(normalizeWord).filter(Boolean);
	const nextNormPairs = nextWords.map(raw => ({ raw, norm: normalizeWord(raw) }));
	const nextNorm = nextNormPairs.filter(p => p.norm.length > 0).map(p => p.norm);

	if (nextNorm.length === 0) return "";
	if (containsWordSequence(prevNorm, nextNorm)) return "";

	const maxK = Math.min(prevNorm.length, nextNorm.length);
	let overlapNormCount = 0;
	for (let k = maxK; k >= minOverlapWords; k--) {
		let matched = true;
		for (let i = 0; i < k; i++) {
			if (prevNorm[prevNorm.length - k + i] !== nextNorm[i]) {
				matched = false;
				break;
			}
		}
		if (matched) {
			overlapNormCount = k;
			break;
		}
	}

	if (overlapNormCount === 0) return nextTrimmed;

	// Map normalized overlap count back to the original token slice index.
	let consumedNorm = 0;
	let sliceIdx = 0;
	for (; sliceIdx < nextNormPairs.length; sliceIdx++) {
		if (nextNormPairs[sliceIdx]!.norm.length > 0) {
			consumedNorm++;
			if (consumedNorm === overlapNormCount) {
				sliceIdx++;
				break;
			}
		}
	}
	return nextWords.slice(sliceIdx).join(" ").trim();
}

/** Format a Unix millisecond timestamp as local 24-hour `HH:MM:SS`. */
export function formatFilmstripTimestamp(ms: number): string {
	const d = new Date(ms);
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	const ss = String(d.getSeconds()).padStart(2, "0");
	return `${hh}:${mm}:${ss}`;
}

/** Escape characters reserved by ffmpeg's `drawtext` filter expression syntax. */
export function escapeDrawtext(text: string): string {
	return text.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

export interface WatchContactSheetResult {
	ok: boolean;
	path?: string;
	cols: number;
	rows: number;
	count: number;
	error?: string;
}

/**
 * Tile timestamped watch frames into one PNG contact sheet via ffmpeg `xstack`
 * with burned-in `HH:MM:SS` labels (automatically retries without `drawtext`
 * if ffmpeg lacks libfreetype).
 */
export async function buildWatchContactSheet(
	frames: ReadonlyArray<{ path: string; at: number }>,
	outPath: string,
	options?: { cols?: number; tileWidth?: number; tileHeight?: number },
): Promise<WatchContactSheetResult> {
	const valid = frames.filter(f => {
		try {
			return fs.existsSync(f.path);
		} catch {
			return false;
		}
	});
	if (valid.length === 0) {
		return { ok: false, cols: 0, rows: 0, count: 0, error: "No filmstrip frames available" };
	}

	const cols = Math.max(1, Math.min(options?.cols ?? 4, valid.length));
	const rows = Math.ceil(valid.length / cols);
	const tileWidth = Math.max(160, Math.min(960, Math.round(options?.tileWidth ?? 360)));
	const tileHeight = Math.max(100, Math.round(options?.tileHeight ?? Math.round((tileWidth * 9) / 16 / 2) * 2));
	const pad = 6;

	const runFfmpeg = async (useDrawtext: boolean): Promise<void> => {
		const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
		const filters: string[] = [];
		const layoutParts: string[] = [];

		for (let i = 0; i < valid.length; i++) {
			const frame = valid[i]!;
			args.push("-i", frame.path);
			const r = Math.floor(i / cols);
			const c = i % cols;
			let filter =
				`[${i}:v]scale=${tileWidth}:${tileHeight}:force_original_aspect_ratio=decrease,` +
				`pad=${tileWidth}:${tileHeight}:(ow-iw)/2:(oh-ih)/2:color=#111318,setsar=1`;
			if (useDrawtext) {
				const label = escapeDrawtext(formatFilmstripTimestamp(frame.at));
				filter +=
					`,drawtext=text='${label}':x=8:y=8:fontsize=18:fontcolor=white:` +
					`box=1:boxcolor=black@0.72:boxborderw=5`;
			}
			filters.push(`${filter}[v${i}]`);
			layoutParts.push(`${c * (tileWidth + pad)}_${r * (tileHeight + pad)}`);
		}

		let fc: string;
		let mapLabel: string;
		if (valid.length === 1) {
			fc = filters[0]!;
			mapLabel = "[v0]";
		} else {
			const inputs = valid.map((_, i) => `[v${i}]`).join("");
			fc = `${filters.join(";")};${inputs}xstack=inputs=${valid.length}:layout=${layoutParts.join("|")}:fill=#0b0d12[out]`;
			mapLabel = "[out]";
		}

		args.push("-filter_complex", fc, "-map", mapLabel, "-frames:v", "1", outPath);
		await execFileAsync("ffmpeg", args, { timeout: 30_000 });
	};

	try {
		await runFfmpeg(true);
	} catch (err) {
		const msg = String(err);
		if (/drawtext|No such filter|freetype/i.test(msg)) {
			try {
				await runFfmpeg(false);
			} catch (retryErr) {
				return { ok: false, cols, rows, count: valid.length, error: String(retryErr) };
			}
		} else {
			return { ok: false, cols, rows, count: valid.length, error: msg };
		}
	}

	try {
		const stat = fs.statSync(outPath);
		if (!stat.isFile() || stat.size === 0) {
			return { ok: false, cols, rows, count: valid.length, error: "Contact sheet output was empty" };
		}
	} catch (err) {
		return { ok: false, cols, rows, count: valid.length, error: String(err) };
	}

	return { ok: true, path: outPath, cols, rows, count: valid.length };
}
