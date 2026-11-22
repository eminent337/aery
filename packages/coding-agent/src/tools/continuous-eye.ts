/**
 * Continuous Live Eye Session Controller.
 *
 * Gives Aery's normal agent (desktop_control + browser) the continuous visual
 * eye from `/live` (`LiveScreenFeeder`) with zero audio/speech dependencies.
 *
 * The agent can:
 * - start(view): Turn on continuous vision (`full`, `active_window`, app/window query, or `region`)
 * - setView(view): Switch views on the fly without restarting
 * - capturePostAction(): Automatically grab a fresh JPEG frame after mutating desktop/browser actions
 * - stop(): Turn off continuous vision when done (also auto-stops on idle timeout or session dispose)
 */

import type { ImageContent } from "@aryee337/aery-ai";
import type { AgentToolResult } from "@aryee337/aery-core";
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
}

export interface ContinuousEyeFrame {
	image: ImageContent;
	viewDesc: string;
	timestamp: number;
	fallbackToFull?: boolean;
}

export interface ContinuousEyeOptions {
	idleTimeoutMs?: number;
	fps?: number;
	maxWidth?: number;
	maxHeight?: number;
	quality?: number;
	createFeeder?: (options: ScreenFeederOptions) => LiveScreenFeeder;
}

/** Mutating desktop_control actions that should auto-attach a fresh continuous eye frame when active. */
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
	return action === "open" || action === "run";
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
		...(chunk.fallbackToFull ? { fallbackToFull: true } : {}),
	};
}

export class ContinuousEyeSession {
	private feeder?: LiveScreenFeeder;
	private idleTimer?: NodeJS.Timeout;
	private readonly idleTimeoutMs: number;
	private readonly feederDefaults: ScreenFeederOptions;
	private readonly createFeeder: (options: ScreenFeederOptions) => LiveScreenFeeder;

	constructor(options: ContinuousEyeOptions = {}) {
		this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_CONTINUOUS_EYE_IDLE_MS;
		this.feederDefaults = {
			fps: options.fps ?? 1.0,
			maxWidth: options.maxWidth ?? 1280,
			maxHeight: options.maxHeight ?? 720,
			quality: options.quality ?? 72,
			enableChangeGate: true,
		};
		this.createFeeder = options.createFeeder ?? (opts => new LiveScreenFeeder(opts));
	}

	get isActive(): boolean {
		return Boolean(this.feeder?.isRunning && this.feeder.currentSource !== "off");
	}

	get currentViewDesc(): string {
		return this.feeder?.currentViewDesc ?? "off";
	}

	/** Start continuous vision on the requested view and return the initial JPEG frame. */
	async start(view: ContinuousEyeView = {}): Promise<ContinuousEyeFrame | null> {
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
		const chunk = (await this.feeder.captureNow()) ?? this.feeder.latestFrame;
		return chunk ? chunkToEyeFrame(chunk) : null;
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
		const chunk = (await this.feeder.captureNow()) ?? this.feeder.latestFrame;
		return chunk ? chunkToEyeFrame(chunk) : null;
	}

	/** Stop continuous vision and clear timers. */
	stop(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.feeder) {
			this.feeder.stop();
			this.feeder = undefined;
		}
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
 * Append a fresh continuous eye JPEG frame onto an existing tool result
 * (tagging `details.liveEye` so AgentSession's sweeper keeps only the newest frame).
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
	const note = frame.fallbackToFull
		? `[Live Eye (${frame.viewDesc})]`
		: `[Live Eye: ${frame.viewDesc}]`;

	const nextContent = alreadyHasImage
		? existingContent
		: [...existingContent, { type: "text" as const, text: note }, frame.image];

	const nextDetails = {
		...(result.details && typeof result.details === "object" ? result.details : {}),
		liveEye: { at: frame.timestamp, continuous: true, viewDesc: frame.viewDesc },
	} as TDetails;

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
