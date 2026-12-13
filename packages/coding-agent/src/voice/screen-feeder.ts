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

export interface ScreenRegion {
	x: number;
	y: number;
	w: number;
	h: number;
}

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
	/** Optional app/window title or class substring to lock onto when source="window". */
	windowQuery?: string;
	/** Optional explicit screen crop rectangle (overrides source geometry when set). */
	region?: ScreenRegion;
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
	/** Human-readable description of what was captured (e.g. full, window title, region). */
	viewDesc?: string;
	/** True when a requested windowQuery was not found and capture fell back to full desktop. */
	fallbackToFull?: boolean;
	/** Physical screen X origin of the captured rectangle (0 for full display). */
	originX?: number;
	/** Physical screen Y origin of the captured rectangle (0 for full display). */
	originY?: number;
	/** Physical pixel width of the captured rectangle before downscaling. */
	captureWidth?: number;
	/** Physical pixel height of the captured rectangle before downscaling. */
	captureHeight?: number;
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
	private windowQuery?: string;
	private region?: ScreenRegion;
	private cameraDevice: string;
	private enableChangeGate: boolean;
	private captureFrameOverride?: (source: LiveScreenSource) => Promise<Buffer | null>;
	private lastFrameHash?: string;
	private lastFrame?: ScreenFrameChunk;
	private lastViewDesc = "full display";
	private lastFallbackToFull = false;
	private lastOriginX = 0;
	private lastOriginY = 0;
	private lastCaptureWidth?: number;
	private lastCaptureHeight?: number;
	private inFlightPromise?: Promise<ScreenFrameChunk | null>;

	constructor(options: ScreenFeederOptions = {}) {
		super();
		this.fps = Math.max(0.2, Math.min(5, options.fps ?? 1.0));
		this.maxWidth = options.maxWidth ?? 1280;
		this.maxHeight = options.maxHeight ?? 720;
		this.quality = options.quality ?? 70;
		this.source = options.source ?? "full";
		this.geometry = options.geometry;
		this.windowQuery = options.windowQuery;
		this.region = options.region;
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

	get latestFrame(): ScreenFrameChunk | undefined {
		return this.lastFrame;
	}

	get currentViewDesc(): string {
		if (this.region) {
			return `region ${this.region.x},${this.region.y} ${this.region.w}x${this.region.h}`;
		}
		if (this.source === "window" && this.windowQuery) {
			return `window "${this.windowQuery}"`;
		}
		if (this.source === "window") {
			return "active window";
		}
		if (this.source === "camera") {
			return `camera (${this.cameraDevice})`;
		}
		if (this.source === "off") {
			return "off";
		}
		return "full display";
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

	/** Switch visual source, window/app query, and/or region crop atomically. */
	setTarget(target: {
		source?: LiveScreenSource;
		windowQuery?: string;
		region?: ScreenRegion;
		geometry?: string;
	}): void {
		if (target.source !== undefined) {
			this.source = target.source;
		}
		this.windowQuery = target.windowQuery;
		this.region = target.region;
		this.geometry = target.geometry;
		this.lastFrameHash = undefined;
		this.emit("sourceChanged", this.source);
		if (this.running && this.source !== "off") {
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
	async captureNow(): Promise<ScreenFrameChunk | null> {
		if (!this.running || this.source === "off") return null;
		if (this.inFlightPromise) {
			await this.inFlightPromise;
		}
		if (!this.running || (this.source as string) === "off") return null;
		this.lastFrameHash = undefined;
		return this.sampleTick();
	}

	/** Capture a raw PNG/image buffer from the current source (for Set-of-Mark scanning). */
	async captureRawBuffer(): Promise<Buffer | null> {
		const targetSource = this.source === "off" ? "full" : this.source;
		return this.captureSourceBuffer(targetSource);
	}

	/** Public single-tick trigger (also useful in tests). */
	async sampleTick(): Promise<ScreenFrameChunk | null> {
		if (!this.running || this.source === "off") return null;
		if (this.inFlightPromise) return this.inFlightPromise;

		const run = (async (): Promise<ScreenFrameChunk | null> => {
			try {
				this.lastFallbackToFull = false;
				this.lastViewDesc = this.currentViewDesc;
				this.lastOriginX = 0;
				this.lastOriginY = 0;
				this.lastCaptureWidth = undefined;
				this.lastCaptureHeight = undefined;
				const rawBuf = await this.captureSourceBuffer(this.source);
				if (!rawBuf || rawBuf.length === 0) return null;

				if (this.enableChangeGate) {
					const sampleHash = this.computeSampleHash(rawBuf);
					if (this.lastFrameHash && this.lastFrameHash === sampleHash) {
						return this.lastFrame ?? null;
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
					viewDesc: this.lastViewDesc,
					originX: this.lastOriginX,
					originY: this.lastOriginY,
					...(this.lastCaptureWidth !== undefined ? { captureWidth: this.lastCaptureWidth } : {}),
					...(this.lastCaptureHeight !== undefined ? { captureHeight: this.lastCaptureHeight } : {}),
					...(this.lastFallbackToFull ? { fallbackToFull: true } : {}),
				};

				this.lastFrame = chunk;
				this.emit("frame", chunk);
				return chunk;
			} catch (err) {
				this.emit("error", err);
				return null;
			} finally {
				this.inFlightPromise = undefined;
			}
		})();

		this.inFlightPromise = run;
		return run;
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
		if (this.region && this.region.w > 0 && this.region.h > 0) {
			geometry = `${this.region.x},${this.region.y} ${this.region.w}x${this.region.h}`;
			this.lastViewDesc = `region ${geometry}`;
			this.lastOriginX = this.region.x;
			this.lastOriginY = this.region.y;
			this.lastCaptureWidth = this.region.w;
			this.lastCaptureHeight = this.region.h;
		} else if (source === "window") {
			if (this.geometry) {
				geometry = this.geometry;
			} else if (this.windowQuery) {
				const resolved = await this.resolveWindowQueryGeometry(this.windowQuery);
				if (resolved) {
					geometry = resolved.geometry;
					this.lastViewDesc = `window "${resolved.title}" (${resolved.appClass})`;
					this.lastOriginX = resolved.x;
					this.lastOriginY = resolved.y;
					this.lastCaptureWidth = resolved.w;
					this.lastCaptureHeight = resolved.h;
				} else {
					geometry = undefined;
					this.lastFallbackToFull = true;
					this.lastViewDesc = `full display (window "${this.windowQuery}" not found)`;
				}
			} else {
				const resolved = await this.resolveActiveWindowGeometry();
				if (resolved) {
					geometry = resolved.geometry;
					this.lastViewDesc = resolved.desc;
					this.lastOriginX = resolved.x;
					this.lastOriginY = resolved.y;
					this.lastCaptureWidth = resolved.w;
					this.lastCaptureHeight = resolved.h;
				}
			}
		}
		const cap = await driver.capture.captureBuffer(geometry);
		if (cap.code !== 0 || !cap.buffer) return null;
		return cap.buffer;
	}

	private async resolveWindowQueryGeometry(
		query: string,
	): Promise<{ geometry: string; title: string; appClass: string; x: number; y: number; w: number; h: number } | undefined> {
		try {
			const driver = detectPlatformDriver();
			const windows = await driver.windows.listWindows();
			const q = query.trim().toLowerCase();
			if (!q) return undefined;
			const match = windows.find(
				w => w.title?.toLowerCase().includes(q) || w.class?.toLowerCase().includes(q),
			);
			if (match) {
				const w = match.size?.[0] ?? 0;
				const h = match.size?.[1] ?? 0;
				const x = match.at?.[0] ?? 0;
				const y = match.at?.[1] ?? 0;
				if (w > 0 && h > 0) {
					return {
						geometry: `${x},${y} ${w}x${h}`,
						title: match.title || match.class || query,
						appClass: match.class || "unknown",
						x,
						y,
						w,
						h,
					};
				}
			}
		} catch {}
		return undefined;
	}

	private async resolveActiveWindowGeometry(): Promise<
		{ geometry: string; desc: string; x: number; y: number; w: number; h: number } | undefined
	> {
		try {
			const driver = detectPlatformDriver();
			const windows = await driver.windows.listWindows();
			const active = windows.find(w => w.focused) ?? windows[0];
			if (active) {
				const w = active.size?.[0] ?? 0;
				const h = active.size?.[1] ?? 0;
				const x = active.at?.[0] ?? 0;
				const y = active.at?.[1] ?? 0;
				if (w > 0 && h > 0) {
					return {
						geometry: `${x},${y} ${w}x${h}`,
						desc: active.title ? `window "${active.title}" (${active.class || "unknown"})` : "active window",
						x,
						y,
						w,
						h,
					};
				}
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
