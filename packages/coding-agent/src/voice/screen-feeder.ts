/**
 * Live Screen / Window / Camera Feeder for Google Gemini Multimodal Live API.
 *
 * Continuously samples the selected visual source in-memory and emits true
 * base64-encoded JPEG frames (`image/jpeg`) over the live WebSocket.
 *
 * Sources:
 * - "full": full desktop via Aery's zero-disk captureBuffer
 * - "window": active window geometry
 * - "camera": local V4L2 webcam (/dev/video0) via ffmpeg single-frame MJPEG
 * - "off": paused without disconnecting the live session
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { detectPlatformDriver } from "../tools/desktop-drivers";
import { encodeJpegBuffer } from "../tools/screen-buffer";

export type LiveScreenSource = "full" | "window" | "camera" | "off";

export const LIVE_SCREEN_SOURCE_ORDER: readonly LiveScreenSource[] = ["full", "window", "camera", "off"];

export interface ScreenFeederOptions {
	/** Frames per second to target (default: 1.0, range: 0.2 - 5.0). */
	fps?: number;
	/** Max resolution width (default: 1280 for optimal live token streaming). */
	maxWidth?: number;
	/** Max resolution height (default: 720 for optimal live token streaming). */
	maxHeight?: number;
	/** JPEG compression quality 1-100 (default: 70). */
	quality?: number;
	/** Initial visual source (default: "full"). */
	source?: LiveScreenSource;
	/** Optional explicit crop geometry (overrides active-window detection when source="window"). */
	geometry?: string;
	/** V4L2 device path when source="camera" (default: "/dev/video0"). */
	cameraDevice?: string;
	/** Skip duplicate frames when the screen has zero visual changes (default: true). */
	enableChangeGate?: boolean;
	/** Optional custom frame capture hook for deterministic unit tests. */
	captureFrame?: (source: LiveScreenSource) => Promise<Buffer | null>;
}

export interface ScreenFrameChunk {
	mimeType: "image/jpeg";
	data: string; // Base64 true JPEG
	timestamp: number;
	source: LiveScreenSource;
}

export class LiveScreenFeeder extends EventEmitter {
	private running = false;
	private timer?: NodeJS.Timeout;
	private fps: number;
	private maxWidth: number;
	private maxHeight: number;
	private quality: number;
	private source: LiveScreenSource;
	private geometry?: string;
	private cameraDevice: string;
	private enableChangeGate: boolean;
	private captureFrameOverride?: (source: LiveScreenSource) => Promise<Buffer | null>;
	private lastFrameHash?: string;
	private inFlight = false;

	constructor(options: ScreenFeederOptions = {}) {
		super();
		this.fps = Math.max(0.2, Math.min(5, options.fps ?? 1.0));
		this.maxWidth = options.maxWidth ?? 1280;
		this.maxHeight = options.maxHeight ?? 720;
		this.quality = options.quality ?? 70;
		this.source = options.source ?? "full";
		this.geometry = options.geometry;
		this.cameraDevice = options.cameraDevice ?? "/dev/video0";
		this.enableChangeGate = options.enableChangeGate ?? true;
		this.captureFrameOverride = options.captureFrame;
	}

	/** Start continuous frame sampling. */
	start(): void {
		if (this.running) return;
		this.running = true;
		const intervalMs = Math.round(1000 / this.fps);
		this.timer = setInterval(() => void this.sampleTick(), intervalMs);
		void this.sampleTick();
	}

	/** Stop sampling. */
	stop(): void {
		this.running = false;
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}

	get isRunning(): boolean {
		return this.running;
	}

	get currentSource(): LiveScreenSource {
		return this.source;
	}

	/** Switch visual source at runtime without reconnecting. */
	setSource(source: LiveScreenSource): void {
		if (this.source === source) return;
		this.source = source;
		this.lastFrameHash = undefined;
		this.emit("sourceChanged", source);
		if (this.running && source !== "off") {
			void this.sampleTick();
		}
	}

	/** Cycle through full -> window -> camera -> off -> full. */
	cycleSource(): LiveScreenSource {
		const idx = LIVE_SCREEN_SOURCE_ORDER.indexOf(this.source);
		const next = LIVE_SCREEN_SOURCE_ORDER[(idx + 1) % LIVE_SCREEN_SOURCE_ORDER.length]!;
		this.setSource(next);
		return next;
	}

	/** Immediately capture and emit a fresh frame (bypassing the duplicate-frame gate). */
	async captureNow(): Promise<void> {
		if (!this.running || this.source === "off") return;
		this.lastFrameHash = undefined;
		await this.sampleTick();
	}

	/** Capture a raw PNG/image buffer from the current source (for Set-of-Mark scanning). */
	async captureRawBuffer(): Promise<Buffer | null> {
		const targetSource = this.source === "off" ? "full" : this.source;
		return this.captureSourceBuffer(targetSource);
	}

	/** Public single-tick trigger (also useful in tests). */
	async sampleTick(): Promise<void> {
		if (!this.running || this.inFlight || this.source === "off") return;
		this.inFlight = true;

		try {
			const rawBuf = await this.captureSourceBuffer(this.source);
			if (!rawBuf || rawBuf.length === 0) return;

			if (this.enableChangeGate) {
				const sampleHash = this.computeSampleHash(rawBuf);
				if (this.lastFrameHash && this.lastFrameHash === sampleHash) {
					return;
				}
				this.lastFrameHash = sampleHash;
			}

			const jpegBuf =
				rawBuf.length >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xd8
					? rawBuf
					: await encodeJpegBuffer(rawBuf, this.maxWidth, this.maxHeight, this.quality);

			const chunk: ScreenFrameChunk = {
				mimeType: "image/jpeg",
				data: jpegBuf.toString("base64"),
				timestamp: Date.now(),
				source: this.source,
			};

			this.emit("frame", chunk);
		} catch (err) {
			this.emit("error", err);
		} finally {
			this.inFlight = false;
		}
	}

	private async captureSourceBuffer(source: LiveScreenSource): Promise<Buffer | null> {
		if (this.captureFrameOverride) {
			return this.captureFrameOverride(source);
		}
		if (source === "camera") {
			return this.captureCameraFrame();
		}
		const driver = detectPlatformDriver();
		let geometry: string | undefined;
		if (source === "window") {
			geometry = this.geometry ?? (await this.resolveActiveWindowGeometry());
		}
		const cap = await driver.capture.captureBuffer(geometry);
		if (cap.code !== 0 || !cap.buffer) return null;
		return cap.buffer;
	}

	private async resolveActiveWindowGeometry(): Promise<string | undefined> {
		try {
			const driver = detectPlatformDriver();
			const windows = await driver.windows.listWindows();
			const active = windows.find(w => w.focused) ?? windows[0];
			if (active && active.width > 0 && active.height > 0) {
				return `${active.x},${active.y} ${active.width}x${active.height}`;
			}
		} catch {}
		return undefined;
	}

	private captureCameraFrame(): Promise<Buffer | null> {
		return new Promise((resolve, reject) => {
			const proc = spawn(
				"ffmpeg",
				[
					"-hide_banner",
					"-loglevel",
					"error",
					"-f",
					"v4l2",
					"-i",
					this.cameraDevice,
					"-frames:v",
					"1",
					"-vf",
					`scale='min(${this.maxWidth},iw)':'min(${this.maxHeight},ih)':force_original_aspect_ratio=decrease`,
					"-f",
					"image2pipe",
					"-vcodec",
					"mjpeg",
					"pipe:1",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);

			const chunks: Buffer[] = [];
			let stderr = "";
			const timer = setTimeout(() => {
				try {
					proc.kill("SIGKILL");
				} catch {}
				resolve(null);
			}, 4000);

			proc.stdout.on("data", (c: Buffer) => chunks.push(c));
			proc.stderr.on("data", (c: Buffer) => {
				stderr += c.toString();
			});
			proc.on("close", code => {
				clearTimeout(timer);
				if (code !== 0) {
					return reject(new Error(`Camera capture failed (${this.cameraDevice}): ${stderr.slice(0, 160)}`));
				}
				const buf = Buffer.concat(chunks);
				resolve(buf.length > 0 ? buf : null);
			});
			proc.on("error", err => {
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	/** Lightweight sampling hash for change detection without full MD5/SHA256 overhead. */
	private computeSampleHash(buf: Buffer): string {
		let hash = 0;
		const step = Math.max(1, Math.floor(buf.length / 32));
		for (let i = 0; i < buf.length; i += step) {
			hash = ((hash << 5) - hash + buf[i]!) | 0;
		}
		return `${buf.length}-${hash}`;
	}
}
