/**
 * Continuous Live Eye Session Controller.
 *
 * Gives Aery's normal agent (desktop_control + browser) the continuous visual
 * eye from `/live` (`LiveScreenFeeder`) + Set-of-Mark (`[1]..[N]` badges) with
 * zero audio/speech dependencies.
 *
 * The agent can:
 * - start(view): Turn on continuous vision (`full`, `active_window`, app/window query, or `region`)
 * - setView(view): Switch views on the fly without restarting
 * - capturePostAction(): Automatically grab a fresh JPEG frame (and Set-of-Mark badges when enabled)
 * - resolveMark(markId): Map a numbered badge `[1]..[N]` to exact screen coordinates with focus guard
 * - stop(): Turn off continuous vision when done (also auto-stops on idle timeout or session dispose)
 */

import type { ImageContent } from "@aryee337/aery-ai";
import type { AgentToolResult } from "@aryee337/aery-core";
import {
	type CompressedSomScreen,
	getHyprlandActiveWindow,
	paintSetOfMarkJpeg,
	scanLinuxSomScreen,
	type SomElement,
} from "../desktop/set-of-mark";
import {
	LiveScreenFeeder,
	type LiveScreenSource,
	type ScreenFeederOptions,
	type ScreenFrameChunk,
	type ScreenRegion,
} from "../voice/screen-feeder";

export const DEFAULT_CONTINUOUS_EYE_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_POST_ACTION_SETTLE_MS = 180;

export interface ContinuousEyeView {
	/** "full" | "fullscreen" | "active_window" | "window" | "camera" | specific app/window title or class. */
	target?: string;
	/** Optional explicit physical-pixel crop rectangle. */
	region?: ScreenRegion;
	/** Paint numbered Set-of-Mark badges `[1]..[N]` for effortless `click_mark` / `type_mark` (default: true). */
	marks?: boolean;
}

export interface ContinuousEyeFrame {
	image: ImageContent;
	viewDesc: string;
	timestamp: number;
	fallbackToFull?: boolean;
	originX?: number;
	originY?: number;
	captureWidth?: number;
	captureHeight?: number;
	/** Numbered `[1]..[N]` interactive elements list when Set-of-Mark is active. */
	marksText?: string;
	marksCount?: number;
}

export type ResolveMarkResult =
	| { ok: true; element: SomElement }
	| { ok: false; error: "no_scan" | "mark_not_found" | "window_changed"; message: string };

export interface ContinuousEyeOptions {
	idleTimeoutMs?: number;
	fps?: number;
	maxWidth?: number;
	maxHeight?: number;
	quality?: number;
	/** Default Set-of-Mark toggle (default: true). */
	defaultMarks?: boolean;
	createFeeder?: (options: ScreenFeederOptions) => LiveScreenFeeder;
	/** Injectable Set-of-Mark hooks for deterministic unit tests. */
	scanSom?: (rawBuf: Buffer) => Promise<CompressedSomScreen>;
	paintMarks?: (
		rawBuf: Buffer,
		som: CompressedSomScreen,
		maxW: number,
		maxH: number,
		quality: number,
	) => Promise<Buffer>;
	getActiveWindow?: () => Promise<{ address?: string; title?: string } | null>;
}

/** Read-only desktop_control actions that skip duplicate post-action capture. */
const READ_ONLY_DESKTOP_ACTIONS = new Set([
	"live_eye",
	"screenshot",
	"list_windows",
	"cursor_pos",
	"display_info",
	"live_mode_status",
	"live_backend_probe",
	"snapshot",
	"accessibility_snapshot",
	"find_element",
]);

/** Returns true when a desktop_control action mutates UI state and should auto-attach a continuous eye frame. */
export function shouldAttachContinuousEyeForDesktop(action: string): boolean {
	return !READ_ONLY_DESKTOP_ACTIONS.has(action);
}

/** Returns true when a browser action mutates browser state and should auto-attach a continuous eye frame. */
export function shouldAttachContinuousEyeForBrowser(action: string): boolean {
	return action === "open" || action === "run" || action === "run_script";
}

function resolveViewToFeederTarget(view: ContinuousEyeView = {}): {
	source: LiveScreenSource;
	windowQuery?: string;
	region?: ScreenRegion;
} {
	if (view.region && view.region.w > 0 && view.region.h > 0) {
		return { source: "full", region: view.region };
	}
	const raw = (view.target ?? "full").trim();
	const lower = raw.toLowerCase();
	if (!raw || lower === "full" || lower === "fullscreen" || lower === "fullview") {
		return { source: "full" };
	}
	if (lower === "window" || lower === "active_window" || lower === "active") {
		return { source: "window" };
	}
	if (lower === "camera" || lower === "webcam") {
		return { source: "camera" };
	}
	return { source: "window", windowQuery: raw };
}

function chunkToEyeFrame(chunk: ScreenFrameChunk): ContinuousEyeFrame {
	return {
		image: {
			type: "image",
			data: chunk.data,
			mimeType: chunk.mimeType,
		},
		viewDesc: chunk.viewDesc ?? chunk.source,
		timestamp: chunk.timestamp,
		originX: chunk.originX,
		originY: chunk.originY,
		captureWidth: chunk.captureWidth,
		captureHeight: chunk.captureHeight,
		...(chunk.fallbackToFull ? { fallbackToFull: true } : {}),
	};
}

/** Formats coordinate origin/size metadata + optional Set-of-Mark list for the LLM. */
export function formatEyeFrameSummary(frame: ContinuousEyeFrame): string {
	const coords =
		frame.captureWidth && frame.captureHeight
			? ` | origin=(${frame.originX ?? 0},${frame.originY ?? 0}) size=${frame.captureWidth}x${frame.captureHeight}`
			: "";
	const header = `[Live Eye: ${frame.viewDesc}${coords}]`;
	if (frame.marksText && (frame.marksCount ?? 0) > 0) {
		return `${header}\nInteractive marks (${frame.marksCount}) - use click_mark(mark_id) or type_mark(mark_id, text):\n${frame.marksText}`;
	}
	return header;
}

export class ContinuousEyeSession {
	private feeder?: LiveScreenFeeder;
	private idleTimer?: NodeJS.Timeout;
	private marksEnabled: boolean;
	private lastSomScreen?: CompressedSomScreen;
	private readonly idleTimeoutMs: number;
	private readonly maxWidth: number;
	private readonly maxHeight: number;
	private readonly quality: number;
	private readonly feederDefaults: ScreenFeederOptions;
	private readonly createFeeder: (options: ScreenFeederOptions) => LiveScreenFeeder;
	private readonly scanSom: (rawBuf: Buffer) => Promise<CompressedSomScreen>;
	private readonly paintMarks: (
		rawBuf: Buffer,
		som: CompressedSomScreen,
		maxW: number,
		maxH: number,
		quality: number,
	) => Promise<Buffer>;
	private readonly getActiveWindowFn: () => Promise<{ address?: string; title?: string } | null>;

	constructor(options: ContinuousEyeOptions = {}) {
		this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_CONTINUOUS_EYE_IDLE_MS;
		this.maxWidth = options.maxWidth ?? 1280;
		this.maxHeight = options.maxHeight ?? 720;
		this.quality = options.quality ?? 74;
		this.marksEnabled = options.defaultMarks ?? true;
		this.feederDefaults = {
			fps: options.fps ?? 1.0,
			maxWidth: this.maxWidth,
			maxHeight: this.maxHeight,
			quality: this.quality,
			enableChangeGate: true,
		};
		this.createFeeder = options.createFeeder ?? (opts => new LiveScreenFeeder(opts));
		this.scanSom = options.scanSom ?? scanLinuxSomScreen;
		this.paintMarks = options.paintMarks ?? paintSetOfMarkJpeg;
		this.getActiveWindowFn =
			options.getActiveWindow ??
			(async () => (await getHyprlandActiveWindow()) ?? null);
	}

	get isActive(): boolean {
		return Boolean(this.feeder?.isRunning && this.feeder.currentSource !== "off");
	}

	get currentViewDesc(): string {
		return this.feeder?.currentViewDesc ?? "off";
	}

	get isMarksEnabled(): boolean {
		return this.marksEnabled;
	}

	get latestSom(): CompressedSomScreen | undefined {
		return this.lastSomScreen;
	}

	/** Start continuous vision on the requested view and return the initial JPEG frame (with marks if enabled). */
	async start(view: ContinuousEyeView = {}): Promise<ContinuousEyeFrame | null> {
		if (view.marks !== undefined) {
			this.marksEnabled = view.marks;
		}
		const target = resolveViewToFeederTarget(view);
		if (!this.feeder) {
			this.feeder = this.createFeeder({
				...this.feederDefaults,
				source: target.source,
				windowQuery: target.windowQuery,
				region: target.region,
			});
			this.feeder.on("error", () => {});
			this.feeder.start();
		} else {
			this.feeder.setTarget(target);
			if (!this.feeder.isRunning) {
				this.feeder.start();
			}
		}
		this.bumpIdleTimer();
		return this.captureFrameWithOptionalMarks();
	}

	/** Switch active view live (`full`, `active_window`, app/window query, or `region`) and return fresh frame. */
	async setView(view: ContinuousEyeView): Promise<ContinuousEyeFrame | null> {
		return this.start(view);
	}

	/** Capture a fresh post-action frame when active (waits briefly for UI to settle). */
	async capturePostAction(settleMs = DEFAULT_POST_ACTION_SETTLE_MS): Promise<ContinuousEyeFrame | null> {
		if (!this.isActive || !this.feeder) return null;
		this.bumpIdleTimer();
		if (settleMs > 0) {
			await new Promise(resolve => setTimeout(resolve, settleMs));
		}
		if (!this.isActive || !this.feeder) return null;
		return this.captureFrameWithOptionalMarks();
	}

	/** Resolve a Set-of-Mark badge ID `[1]..[N]` to its exact screen element with a live active-window check. */
	async resolveMark(markId: number): Promise<ResolveMarkResult> {
		if (!this.lastSomScreen) {
			return {
				ok: false,
				error: "no_scan",
				message:
					'No active Set-of-Mark snapshot. Turn on continuous vision with live_eye {"eye_action":"start","marks":true} first.',
			};
		}
		const el = this.lastSomScreen.elements.get(markId);
		if (!el) {
			return {
				ok: false,
				error: "mark_not_found",
				message: `Mark [${markId}] not found (available: 1..${this.lastSomScreen.ordered.length}). Re-check the latest Live Eye frame.`,
			};
		}
		const expectedAddr = this.lastSomScreen.activeWindow?.address;
		if (expectedAddr) {
			try {
				const liveWin = await this.getActiveWindowFn();
				if (liveWin?.address && liveWin.address !== expectedAddr) {
					return {
						ok: false,
						error: "window_changed",
						message: `Active window changed from "${this.lastSomScreen.activeWindow?.title ?? "unknown"}" to "${liveWin.title ?? "unknown"}". Check the refreshed Live Eye frame before clicking.`,
					};
				}
			} catch {}
		}
		return { ok: true, element: el };
	}

	/** Stop continuous vision and clear timers/state. */
	stop(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.feeder) {
			this.feeder.stop();
			this.feeder = undefined;
		}
		this.lastSomScreen = undefined;
	}

	private async captureFrameWithOptionalMarks(): Promise<ContinuousEyeFrame | null> {
		if (!this.feeder) return null;
		const chunk = (await this.feeder.captureNow()) ?? this.feeder.latestFrame;
		if (!chunk) return null;

		const baseFrame = chunkToEyeFrame(chunk);
		if (!this.marksEnabled || chunk.source === "camera") {
			return baseFrame;
		}

		try {
			const rawBuf = await this.feeder.captureRawBuffer();
			if (rawBuf && rawBuf.length > 0) {
				const som = await this.scanSom(rawBuf);
				this.lastSomScreen = som;
				if (som.ordered.length > 0) {
					// Paint badges while boxes are still in rawBuf's local crop coordinate space
					try {
						const painted = await this.paintMarks(rawBuf, som, this.maxWidth, this.maxHeight, this.quality);
						if (painted && painted.length > 0) {
							baseFrame.image = {
								type: "image",
								data: painted.toString("base64"),
								mimeType: "image/jpeg",
							};
						}
					} catch {
						// Keep unpainted JPEG + numbered marks text if Pillow fails
					}
					// Shift OCR click centers into full-screen physical pixels when viewing a cropped window/region
					const offsetX = chunk.originX ?? 0;
					const offsetY = chunk.originY ?? 0;
					if (offsetX !== 0 || offsetY !== 0) {
						for (const el of som.ordered) {
							if (el.source === "ocr") {
								el.centerX += offsetX;
								el.centerY += offsetY;
							}
						}
					}
					baseFrame.marksText = som.text;
					baseFrame.marksCount = som.ordered.length;
				}
			}
		} catch {
			// Best-effort Set-of-Mark; never block returning the visual frame
		}

		return baseFrame;
	}

	private bumpIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
		}
		if (this.idleTimeoutMs > 0 && Number.isFinite(this.idleTimeoutMs)) {
			this.idleTimer = setTimeout(() => {
				this.stop();
			}, this.idleTimeoutMs);
			if (typeof this.idleTimer.unref === "function") {
				this.idleTimer.unref();
			}
		}
	}
}

/**
 * Append a fresh continuous eye JPEG frame (plus origin/size metadata and Set-of-Mark list)
 * onto an existing tool result, tagging `details.liveEye` so AgentSession's sweeper keeps
 * only the newest frame in context.
 */
export async function attachContinuousEyeFrame<TDetails extends Record<string, unknown> | undefined>(
	result: AgentToolResult<TDetails>,
	eye: ContinuousEyeSession | undefined,
	settleMs = DEFAULT_POST_ACTION_SETTLE_MS,
): Promise<AgentToolResult<TDetails>> {
	if (!eye || !eye.isActive) return result;
	const frame = await eye.capturePostAction(settleMs);
	if (!frame) return result;

	const existingContent = Array.isArray(result.content) ? result.content : [];
	const alreadyHasImage = existingContent.some(part => part.type === "image");
	const summary = formatEyeFrameSummary(frame);

	const nextContent = alreadyHasImage
		? existingContent
		: [...existingContent, { type: "text" as const, text: summary }, frame.image];

	const nextDetails = {
		...(result.details && typeof result.details === "object" ? result.details : {}),
		liveEye: {
			at: frame.timestamp,
			continuous: true,
			viewDesc: frame.viewDesc,
			...(frame.marksCount !== undefined ? { marksCount: frame.marksCount } : {}),
		},
	} as unknown as TDetails;

	return {
		...result,
		content: nextContent,
		details: nextDetails,
	};
}

// Per-session registry (keyed by ToolSession object identity so each session is isolated and GC-safe).
const sessionEyeMap = new WeakMap<object, ContinuousEyeSession>();
const activeSessions = new Set<ContinuousEyeSession>();

export function getContinuousEyeSession(sessionKey: object | undefined): ContinuousEyeSession | undefined {
	if (!sessionKey) return undefined;
	let eye = sessionEyeMap.get(sessionKey);
	if (!eye) {
		eye = new ContinuousEyeSession();
		sessionEyeMap.set(sessionKey, eye);
		activeSessions.add(eye);
	}
	return eye;
}

export function stopContinuousEyeSession(sessionKey: object | undefined): void {
	if (!sessionKey) return;
	const eye = sessionEyeMap.get(sessionKey);
	if (eye) {
		eye.stop();
		activeSessions.delete(eye);
		sessionEyeMap.delete(sessionKey);
	}
}

/** Safety cleanup helper for process/session teardown. */
export function stopAllContinuousEyeSessions(): void {
	for (const eye of activeSessions) {
		eye.stop();
	}
	activeSessions.clear();
}
