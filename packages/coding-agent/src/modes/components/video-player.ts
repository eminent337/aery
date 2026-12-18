import { type ChildProcessByStdio, spawn } from "node:child_process";
import * as path from "node:path";
import type { Readable } from "node:stream";
import {
	type Component,
	encodeKittyDeleteImage,
	getCellDimensions,
	Image,
	ImageProtocol,
	matchesKey,
	TERMINAL,
	truncateToWidth,
} from "@aryee337/aery-tui";
import { acquireStableImageId } from "@aryee337/aery-tui/kitty-graphics";

/**
 * Inline flicker-free terminal video player.
 *
 * Uses async `ffprobe` + a single async `ffmpeg` `image2pipe` PNG stream scaled to
 * the exact terminal preview viewport (zero temp files on disk, starts playing as
 * soon as frame #1 decodes). Frames 1..N reuse the same stable Kitty graphics ID
 * with `replaceInPlace: true` so the terminal swaps GPU textures atomically
 * without blank black flicker between frames.
 */

const VIDEO_PLAYER_TARGET_FPS = 12;
const VIDEO_PLAYER_MAX_FRAMES = 360;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface StreamMetadata {
	durationSeconds: number;
	widthPx: number;
	heightPx: number;
}

/** Static status lookup table (Record per house rules). */
const STATUS_LABEL: Record<string, string> = { playing: "playing", paused: "paused" };

export interface VideoPlayerTheme {
	fallbackColor: (str: string) => string;
	accentColor: (str: string) => string;
	dimColor: (str: string) => string;
	successColor: (str: string) => string;
}

export interface VideoPlayerOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	imageKey?: string;
	/** Whether the player listens to `alt+r` to restart (disable in Studio where `alt+r` cycles resolution). */
	enableAltRRestart?: boolean;
}

/** Outcome when the player could not start (missing ffmpeg, corrupt file, ...). */
export interface VideoPlayerSetup {
	ready: boolean;
	error?: string;
}

/**
 * Extract complete PNG frames from a growing stream buffer by walking exact PNG chunks
 * (signature -> IHDR/IDAT/... -> IEND), avoiding fragile byte-pattern scans inside IDAT.
 */
export function extractCompletePngFrames(buffer: Buffer): { frames: Buffer[]; remainder: Buffer } {
	const frames: Buffer[] = [];
	let cursor = 0;

	while (cursor + 8 <= buffer.length) {
		if (!buffer.subarray(cursor, cursor + 8).equals(PNG_SIGNATURE)) {
			const nextSig = buffer.indexOf(PNG_SIGNATURE, cursor);
			if (nextSig === -1) {
				cursor = Math.max(0, buffer.length - 7);
				break;
			}
			cursor = nextSig;
			continue;
		}

		let pos = cursor + 8;
		let foundIend = false;
		let truncated = false;

		while (pos + 12 <= buffer.length) {
			const chunkLen = buffer.readUInt32BE(pos);
			const totalChunk = 12 + chunkLen;
			if (pos + totalChunk > buffer.length) {
				truncated = true;
				break;
			}
			const chunkType = buffer.toString("ascii", pos + 4, pos + 8);
			pos += totalChunk;
			if (chunkType === "IEND") {
				foundIend = true;
				break;
			}
		}

		if (!foundIend) {
			if (!truncated && pos + 12 > buffer.length) {
				// Partial chunk header waiting for more bytes
			}
			break;
		}

		frames.push(buffer.subarray(cursor, pos));
		cursor = pos;
	}

	return {
		frames,
		remainder: cursor > 0 ? buffer.subarray(cursor) : buffer,
	};
}

function runFfprobeAsync(videoPath: string, timeoutMs = 10_000): Promise<StreamMetadata | { error: string }> {
	return new Promise(resolve => {
		let stdout = "";
		let settled = false;
		const finish = (res: StreamMetadata | { error: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(res);
		};

		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn(
				"ffprobe",
				[
					"-v",
					"error",
					"-select_streams",
					"v:0",
					"-show_entries",
					"stream=width,height,duration",
					"-show_entries",
					"format=duration",
					"-of",
					"json",
					videoPath,
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
		} catch (err) {
			finish({ error: err instanceof Error ? err.message : "ffprobe spawn failed" });
			return;
		}

		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
			finish({ error: "ffprobe timed out" });
		}, timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.on("error", err => {
			finish({ error: err.message });
		});
		child.on("close", code => {
			if (code !== 0 || !stdout.trim()) {
				finish({ error: "ffprobe could not read the video" });
				return;
			}
			try {
				const parsed = JSON.parse(stdout) as {
					streams?: Array<{ width?: number; height?: number; duration?: string }>;
					format?: { duration?: string };
				};
				const stream = parsed.streams?.[0];
				if (!stream?.width || !stream?.height) {
					finish({ error: "video metadata missing dimensions" });
					return;
				}
				const durationRaw = stream.duration ?? parsed.format?.duration ?? "0";
				const duration = Number.parseFloat(durationRaw);
				if (!Number.isFinite(duration) || duration <= 0) {
					finish({ error: "video metadata missing duration" });
					return;
				}
				finish({ widthPx: stream.width, heightPx: stream.height, durationSeconds: duration });
			} catch {
				finish({ error: "ffprobe returned invalid metadata" });
			}
		});
	});
}

export class VideoPlayer implements Component {
	#metadata: StreamMetadata | undefined;
	#frameData: string[] = [];
	#effectiveFps = VIDEO_PLAYER_TARGET_FPS;
	#frameMs = Math.round(1000 / VIDEO_PLAYER_TARGET_FPS);
	#streamFinished = false;
	#ffmpegProc: ChildProcessByStdio<null, Readable, Readable> | undefined;
	#setup: VideoPlayerSetup = { ready: false };
	#playing = false;
	#frameIndex = 0;
	#hasPlacedOnce = false;
	#currentImage: Image | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;
	#ui:
		| {
				addInputListener(listener: (data: string) => { consume?: boolean } | undefined): () => void;
				requestRender(): void;
		  }
		| undefined;
	#removeListener: (() => void) | undefined;
	#theme: VideoPlayerTheme;
	#options: VideoPlayerOptions;
	#closed = false;

	constructor(
		private readonly videoPath: string,
		theme: VideoPlayerTheme,
		options: VideoPlayerOptions = {},
	) {
		this.#theme = theme;
		this.#options = options;
	}

	get setup(): VideoPlayerSetup {
		return this.#setup;
	}

	get isPlaying(): boolean {
		return this.#playing;
	}

	get frameCount(): number {
		return this.#frameData.length;
	}

	get frameIndex(): number {
		return this.#frameIndex;
	}

	get streamFinished(): boolean {
		return this.#streamFinished;
	}

	get #imageKey(): string {
		return this.#options.imageKey ?? `vplayer:${this.videoPath}`;
	}

	async start(ui: {
		addInputListener(listener: (data: string) => { consume?: boolean } | undefined): () => void;
		requestRender(): void;
	}): Promise<VideoPlayerSetup> {
		this.#ui = ui;
		this.#removeListener = ui.addInputListener(data => this.#handleGlobalKey(data));

		const probe = await runFfprobeAsync(this.videoPath);
		if ("error" in probe) {
			this.#setup = { ready: false, error: probe.error };
			return this.#setup;
		}
		if (this.#closed) {
			this.#setup = { ready: false, error: "player closed" };
			return this.#setup;
		}

		this.#metadata = probe;
		const effectiveFps = Math.max(
			1,
			Math.min(VIDEO_PLAYER_TARGET_FPS, Math.floor(VIDEO_PLAYER_MAX_FRAMES / probe.durationSeconds) || 1),
		);
		this.#effectiveFps = effectiveFps;
		this.#frameMs = Math.max(33, Math.round(1000 / effectiveFps));

		const setup = await this.#startStreamingFrames(probe, effectiveFps);
		this.#setup = setup;
		if (setup.ready && !this.#closed) {
			this.#playing = true;
			this.#restartTimer();
			this.#loadCurrentImage();
			this.#ui?.requestRender();
		}
		return setup;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		this.#removeListener?.();
		this.#removeListener = undefined;
		if (this.#ffmpegProc) {
			try {
				this.#ffmpegProc.kill("SIGKILL");
			} catch {}
			this.#ffmpegProc = undefined;
		}
		this.#frameData = [];
		this.#currentImage = undefined;
		if (TERMINAL.imageProtocol === ImageProtocol.Kitty && process.stdout.isTTY) {
			try {
				const imageId = acquireStableImageId(this.#imageKey);
				process.stdout.write(encodeKittyDeleteImage(imageId));
			} catch {
				// Best-effort cleanup
			}
		}
	}

	togglePlay(): void {
		if (this.#closed || !this.#metadata) return;
		this.#playing = !this.#playing;
		this.#restartTimer();
		this.#ui?.requestRender();
	}

	seek(deltaSeconds: number): void {
		if (this.#closed || !this.#metadata || this.#frameData.length === 0) return;
		const deltaFrames = Math.round(deltaSeconds * this.#effectiveFps);
		const total = this.#frameData.length;
		let next = this.#frameIndex + deltaFrames;
		if (next < 0) next = 0;
		if (next >= total) next = total - 1;
		this.#frameIndex = next;
		this.#loadCurrentImage();
		this.#ui?.requestRender();
	}

	restart(): void {
		if (this.#closed || !this.#metadata) return;
		this.#frameIndex = 0;
		this.#playing = true;
		this.#restartTimer();
		this.#loadCurrentImage();
		this.#ui?.requestRender();
	}

	/** Global alt-chord handler — consumes only player chords, passes everything else through. */
	#handleGlobalKey(data: string): { consume?: boolean } | undefined {
		if (this.#closed || !this.#metadata) return undefined;
		if (matchesKey(data, "alt+p")) {
			this.togglePlay();
			return { consume: true };
		}
		if (matchesKey(data, "alt+left")) {
			this.seek(-2);
			return { consume: true };
		}
		if (matchesKey(data, "alt+right")) {
			this.seek(2);
			return { consume: true };
		}
		if (matchesKey(data, "alt+0") || (this.#options.enableAltRRestart !== false && matchesKey(data, "alt+r"))) {
			this.restart();
			return { consume: true };
		}
		if (matchesKey(data, "alt+x")) {
			this.close();
			this.#ui?.requestRender();
			return { consume: true };
		}
		return undefined;
	}

	#restartTimer(): void {
		if (this.#timer !== undefined) clearInterval(this.#timer);
		this.#timer = undefined;
		if (this.#playing && this.#metadata) {
			this.#timer = setInterval(() => this.#advanceFrame(), this.#frameMs);
		}
	}

	#advanceFrame(): void {
		if (!this.#metadata || !this.#playing || this.#frameData.length === 0) return;
		const total = this.#frameData.length;
		// While still streaming, hold cleanly on the newest decoded frame rather than wrapping prematurely.
		if (!this.#streamFinished && this.#frameIndex + 1 >= total) {
			return;
		}
		this.#frameIndex = (this.#frameIndex + 1) % total;
		this.#loadCurrentImage();
		this.#ui?.requestRender();
	}

	#startStreamingFrames(meta: StreamMetadata, fps: number): Promise<VideoPlayerSetup> {
		return new Promise(resolve => {
			const cellDims = getCellDimensions();
			const maxWCells = this.#options.maxWidthCells ?? 60;
			const maxHCells = this.#options.maxHeightCells ?? Math.max(6, Math.min(18, (process.stdout.rows || 40) - 16));
			const targetPxW = Math.max(64, Math.min(640, Math.floor((maxWCells * cellDims.widthPx) / 2) * 2));
			const targetPxH = Math.max(48, Math.min(360, Math.floor((maxHCells * cellDims.heightPx) / 2) * 2));

			let resolved = false;
			const resolveOnce = (res: VideoPlayerSetup) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(firstFrameTimer);
				resolve(res);
			};

			let stderrBuf = "";
			let pendingBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
			let child: ChildProcessByStdio<null, Readable, Readable>;

			try {
				child = spawn(
					"ffmpeg",
					[
						"-v",
						"error",
						"-i",
						this.videoPath,
						"-vf",
						`fps=${fps},scale=${targetPxW}:${targetPxH}:force_original_aspect_ratio=decrease`,
						"-frames:v",
						String(VIDEO_PLAYER_MAX_FRAMES),
						"-f",
						"image2pipe",
						"-vcodec",
						"png",
						"-",
					],
					{ stdio: ["ignore", "pipe", "pipe"] },
				);
				this.#ffmpegProc = child;
			} catch (err) {
				resolveOnce({ ready: false, error: err instanceof Error ? err.message : "ffmpeg spawn failed" });
				return;
			}

			const firstFrameTimer = setTimeout(() => {
				if (!resolved) {
					try {
						child.kill("SIGKILL");
					} catch {}
					resolveOnce({ ready: false, error: "timed out decoding first frame" });
				}
			}, 15_000);

			child.stderr.on("data", (chunk: Buffer) => {
				if (stderrBuf.length < 512) stderrBuf += chunk.toString("utf8");
			});

			child.stdout.on("data", (chunk: Buffer) => {
				if (this.#closed) return;
				pendingBuf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, chunk]) : chunk;
				const { frames, remainder } = extractCompletePngFrames(pendingBuf);
				pendingBuf = remainder;
				for (const frame of frames) {
					if (this.#frameData.length >= VIDEO_PLAYER_MAX_FRAMES) break;
					this.#frameData.push(frame.toString("base64"));
					if (this.#frameData.length === 1) {
						resolveOnce({ ready: true });
					}
				}
			});

			child.on("error", err => {
				this.#streamFinished = true;
				resolveOnce({ ready: false, error: err.message });
			});

			child.on("close", code => {
				this.#streamFinished = true;
				if (this.#ffmpegProc === child) this.#ffmpegProc = undefined;
				if (!resolved) {
					const errText = stderrBuf.trim().slice(0, 200);
					resolveOnce({
						ready: false,
						error: errText || (code !== 0 ? `ffmpeg exited with code ${code}` : "no frames could be extracted"),
					});
				}
			});
		});
	}

	#loadCurrentImage(): void {
		if (!this.#metadata || this.#closed) return;
		const frameIdx = this.#frameIndex;
		const b64 = this.#frameData[frameIdx];
		if (!b64) return;
		const maxWCells = this.#options.maxWidthCells ?? 60;
		const maxHCells = this.#options.maxHeightCells ?? Math.max(6, Math.min(18, (process.stdout.rows || 40) - 16));
		this.#currentImage = new Image(
			b64,
			"image/png",
			{ fallbackColor: this.#theme.fallbackColor },
			{
				filename: path.basename(this.videoPath),
				maxWidthCells: maxWCells,
				maxHeightCells: maxHCells,
				imageKey: this.#imageKey,
				replaceInPlace: this.#hasPlacedOnce,
				centerHorizontally: true,
			},
			{ widthPx: this.#metadata.widthPx, heightPx: this.#metadata.heightPx },
		);
	}

	invalidate(): void {
		this.#currentImage?.invalidate();
	}

	#controlsLine(width: number): string[] {
		const state = this.#playing ? STATUS_LABEL.playing : STATUS_LABEL.paused;
		const total = this.#metadata?.durationSeconds ?? 0;
		const elapsed = Math.min(total, this.#frameIndex / this.#effectiveFps);
		const fmt = (s: number): string => {
			const m = Math.floor(s / 60);
			const sec = Math.floor(s % 60);
			return `${m}:${String(sec).padStart(2, "0")}`;
		};
		const ratio = total > 0 ? Math.max(0, Math.min(1, elapsed / total)) : 0;
		const barWidth = 14;
		const knob = Math.round(ratio * barWidth);
		const bar = `${"━".repeat(knob)}●${"─".repeat(Math.max(0, barWidth - knob))}`;
		const controls = this.#theme.accentColor(`${this.#playing ? "⏸" : "▶"} ${state}  ${bar} ${fmt(elapsed)} / ${fmt(total)}`);
		const keys = this.#theme.dimColor("alt+p play/pause · alt+←/→ seek · alt+0 restart · alt+x close");
		const line = `${controls}   ${keys}`;
		return [truncateToWidth(line, Math.max(10, width - 2))];
	}

	render(width: number): string[] {
		if (this.#closed) return [];
		if (!this.#setup.ready) {
			return [this.#theme.dimColor(`[Video player unavailable: ${this.#setup.error ?? "unknown error"}]`)];
		}
		if (!TERMINAL.imageProtocol) {
			return [this.#theme.fallbackColor(`[Video: ${path.basename(this.videoPath)}]`), ...this.#controlsLine(width)];
		}
		const lines: string[] = [];
		if (this.#currentImage) {
			const rendered = this.#currentImage.render(width);
			this.#hasPlacedOnce = true;
			lines.push(...rendered);
		} else {
			lines.push(this.#theme.dimColor("Decoding first frame…"));
		}
		lines.push(...this.#controlsLine(width));
		return lines;
	}
}
