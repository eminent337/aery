/**
 * Live desktop input for Wayland/Hyprland — the Aery app-control port (D002/D004).
 *
 * Backends, in priority order:
 *  1. `ydotool`  — uinput-based, works on native Wayland AND XWayland (mouse+keyboard).
 *     Requires the `ydotoold` daemon and /dev/uinput access (udev rule, see
 *     study/notes/app-control-port-design.md).
 *  2. `wtype`    — wlroots virtual-keyboard protocol (keyboard/type only; no root).
 *  3. `xdotool`  — X11/XTest; only reaches XWayland windows under Hyprland.
 *
 * CLI contract grounded from ReimuNotMoe/ydotool v1 source (Client/tool_click.c,
 * Client/tool_key.c, README): `mousemove --absolute -x N -y N`, `click <hex>` where
 * low nibble 0=LEFT 1=RIGHT 2=MIDDLE and bit 0x40=down 0x80=up (0xC0 = left click,
 * 0x40 = left down, 0x80 = left up — so drag = down→move→up), `key <code>:<0|1>`,
 * `type <text>` (layout-aware). All functions here are PURE builders / probes; the
 * tool executes the returned argv lists with runCmd + inter-step sleeps.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";
import { resolveWlrootsBridge, resolveActiveLinuxBridge, type ActiveBridge } from "./native-bridge";

const execFileAsync = promisify(execFile);

import * as net from "node:net";

/** --- Backend probe ---------------------------------------------------- */

export interface BackendProbe {
	wlrootsBridge?: string | null;
	activeBridge?: ActiveBridge | null;
	ydotool: boolean;
	ydotoold: boolean;
	xdotool: boolean;
	wtype: boolean;
	cliclick?: boolean;
	osascript?: boolean;
	powershell?: boolean;
}

async function hasBin(name: string): Promise<boolean> {
	try {
		if (process.platform === "win32") {
			const res = await execFileAsync("where", [name], { timeout: 3000 });
			return res.stdout.trim().length > 0;
		}
		const res = await execFileAsync("sh", ["-c", `command -v ${name}`], { timeout: 3000 });
		return res.stdout.trim().length > 0;
	} catch {
		return false;
	}
}

/** Cached probe: binary presence never changes mid-session and the daemon
 *  socket only flips from absent→present (ensureYdotoold's own re-probe
 *  covers that transition), so each live_* call doesn't need 4 fresh
 *  subprocesses. `clearProbeCache()` resets for tests. */
let probeCache: BackendProbe | null = null;

export async function probeBackends(): Promise<BackendProbe> {
	if (probeCache) {
		// Re-check only the daemon socket (cheap existsSync, no subprocess) —
		// this is the one bit that can flip from absent to present.
		if (!probeCache.ydotoold && (await hasYdotooldSocket())) {
			probeCache = { ...probeCache, ydotoold: true };
		}
		return probeCache;
	}
	const [ydotool, xdotool, wtype, cliclick, osascript, powershell, pwsh] = await Promise.all([
		hasBin("ydotool"),
		hasBin("xdotool"),
		hasBin("wtype"),
		hasBin("cliclick"),
		hasBin("osascript"),
		hasBin("powershell"),
		hasBin("pwsh"),
	]);
	probeCache = {
		wlrootsBridge: resolveWlrootsBridge(),
		activeBridge: resolveActiveLinuxBridge(),
		ydotool,
		ydotoold: await hasYdotooldSocket(),
		xdotool,
		wtype,
		cliclick,
		osascript,
		powershell: powershell || pwsh,
	};
	return probeCache;
}

/** Test hook: drop the cached probe so the next call re-detects. */
export function clearProbeCache(): void {
	probeCache = null;
}

async function hasYdotooldSocket(): Promise<boolean> {
	const runtimeDir =
		process.env.XDG_RUNTIME_DIR || (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : "");
	return (
		fs.existsSync("/tmp/.ydotool_socket") || (runtimeDir.length > 0 && fs.existsSync(`${runtimeDir}/.ydotool_socket`))
	);
}

/**
 * Start the ydotool daemon if it is installed but not running. ydotoold is a
 * foreground daemon: it binds /dev/uinput and serves the ydotool CLI over a
 * unix socket. Without it, every live input action fails with "no-daemon".
 * We launch it detached (setsid + nohup, stdin from /dev/null) so it survives
 * this process and keeps running until logout/reboot. Best-effort: never
 * throws; callers fall back to the "no-daemon" error if the socket is still
 * absent afterwards. Returns true when the daemon socket is up.
 */
export async function ensureYdotoold(signal?: AbortSignal): Promise<boolean> {
	if (await hasYdotooldSocket()) return true;
	const present = await hasBin("ydotool");
	if (!present) return false;
	const started = await execFileAsync(
		"setsid",
		["sh", "-c", "nohup ydotoold >/dev/null 2>&1 </dev/null & sleep 0.4"],
		{ timeout: 8000, signal },
	)
		.then(() => true)
		.catch(() => false);
	if (!started) return false;
	// Give the daemon a moment to open /dev/uinput and bind the socket.
	for (let i = 0; i < 5; i++) {
		if (await hasYdotooldSocket()) return true;
		await new Promise(r => setTimeout(r, 200));
	}
	return hasYdotooldSocket();
}

/** What kind of device an input action needs. */
export type InputKind = "pointer" | "keyboard" | "type";

export type LiveBackend =
	| "wlroots-bridge"
	| "native-bridge"
	| "ydotool"
	| "wtype"
	| "xdotool"
	| "cliclick"
	| "osascript"
	| "powershell";

/** Backend resolver — pure decision given probe + target window compositor. */
export function resolveBackend(
	probe: BackendProbe,
	windowXwayland: boolean | undefined,
	kind: InputKind,
	platform: NodeJS.Platform = process.platform,
): LiveBackend | "none" | "no-daemon" {
	if (platform === "darwin") {
		if (probe.cliclick) return "cliclick";
		if (probe.osascript) return "osascript";
		return "none";
	}
	if (platform === "win32") {
		if (probe.powershell) return "powershell";
		return "none";
	}
	if (probe.activeBridge) return "native-bridge";
	if (probe.wlrootsBridge) return "wlroots-bridge";
	if (kind !== "pointer" && probe.wtype) return "wtype";
	if (probe.ydotool && probe.ydotoold) return "ydotool";
	// XWayland windows can be reached by xdotool (native Wayland windows cannot).
	if (windowXwayland && probe.xdotool) return "xdotool";
	if (probe.xdotool) return "xdotool";
	if (probe.ydotool && !probe.ydotoold) return "no-daemon";
	return "none";
}

/**
 * Every viable backend for an action kind, best first. Used as an execution
 * fallback chain: if the primary backend's command fails at runtime (glitch,
 * dropped chord, unsupported glyph), the tool retries down this list.
 * Priority: native-bridge → ydotool (uinput — works native Wayland + XWayland)
 * → xdotool (XTest — XWayland only) → wtype (virtual-keyboard protocol).
 */
export function resolveBackendChain(
	probe: BackendProbe,
	windowXwayland: boolean | undefined,
	kind: InputKind,
	platform: NodeJS.Platform = process.platform,
): LiveBackend[] {
	const chain: LiveBackend[] = [];
	if (platform === "darwin") {
		if (probe.cliclick) chain.push("cliclick");
		if (probe.osascript) chain.push("osascript");
		return chain;
	}
	if (platform === "win32") {
		if (probe.powershell) chain.push("powershell");
		return chain;
	}
	if (probe.activeBridge) chain.push("native-bridge");
	else if (probe.wlrootsBridge) chain.push("wlroots-bridge");
	if (probe.ydotool && probe.ydotoold) chain.push("ydotool");
	if (kind !== "pointer") {
		if (probe.wtype) chain.push("wtype");
		if (windowXwayland && probe.xdotool) chain.push("xdotool");
		else if (probe.xdotool) chain.push("xdotool");
	} else if (windowXwayland && probe.xdotool) {
		chain.push("xdotool");
	} else if (probe.xdotool) {
		chain.push("xdotool");
	}
	return chain;
}

/** --- Coordinate frame (TARS-style round-trip) ------------------------- */

/**
 * The model-visible frame is the last screenshot the tool returned: a window or the
 * full display, downscaled to ≤ maxWidth×maxHeight. Every live_* coordinate is given
 * in that frame; `frameToPhysical` maps it back to compositor pixel space.
 */
export interface InputFrame {
	kind: "window" | "fullscreen";
	atX: number;
	atY: number;
	/** Physical (raw capture) pixels. */
	physW: number;
	physH: number;
	/** Model-visible (downscaled) pixels. */
	scaledW: number;
	scaledH: number;
	/** hyprctl client address the frame was captured from (window frames only). */
	address?: string;
}

export function frameScaleX(frame: InputFrame): number {
	return frame.scaledW / frame.physW;
}

export function frameScaleY(frame: InputFrame): number {
	return frame.scaledH / frame.physH;
}

/** Map a click at frame-pixel (cx, cy) to compositor pixel space. */
export function frameToPhysical(frame: InputFrame, cx: number, cy: number): { x: number; y: number } {
	const sx = frameScaleX(frame);
	const sy = frameScaleY(frame);
	// Clamp into the frame first, then scale — the right/bottom edge maps exactly to physW/H.
	const fx = Math.min(Math.max(cx, 0), frame.scaledW);
	const fy = Math.min(Math.max(cy, 0), frame.scaledH);
	return {
		x: Math.round(frame.atX + fx / sx),
		y: Math.round(frame.atY + fy / sy),
	};
}

/** --- Keyboard spec → evdev keycodes (linux/input-event-codes.h) -------- */

const KEY: Record<string, number> = {
	escape: 1,
	esc: 1,
	"1": 2,
	"2": 3,
	"3": 4,
	"4": 5,
	"5": 6,
	"6": 7,
	"7": 8,
	"8": 9,
	"9": 10,
	"0": 11,
	"-": 12,
	"=": 13,
	backspace: 14,
	tab: 15,
	q: 16,
	w: 17,
	e: 18,
	r: 19,
	t: 20,
	y: 21,
	u: 22,
	i: 23,
	o: 24,
	p: 25,
	"[": 26,
	"]": 27,
	enter: 28,
	return: 28,
	a: 30,
	s: 31,
	d: 32,
	f: 33,
	g: 34,
	h: 35,
	j: 36,
	k: 37,
	l: 38,
	";": 39,
	"'": 40,
	"`": 41,
	"\\": 43,
	z: 44,
	x: 45,
	c: 46,
	v: 47,
	b: 48,
	n: 49,
	m: 50,
	",": 51,
	".": 52,
	"/": 53,
	space: 57,
	" ": 57,
	f1: 59,
	f2: 60,
	f3: 61,
	f4: 62,
	f5: 63,
	f6: 64,
	f7: 65,
	f8: 66,
	f9: 67,
	f10: 68,
	f11: 87,
	f12: 88,
	leftctrl: 29,
	ctrl: 29,
	control: 29,
	leftshift: 42,
	shift: 42,
	leftalt: 56,
	alt: 56,
	leftsuper: 125,
	super: 125,
	win: 125,
	meta: 125,
	mod4: 125,
	cmd: 125,
	command: 125,
	rightctrl: 97,
	rightshift: 54,
	rightalt: 100,
	rightsuper: 126,
	capslock: 58,
	numlock: 69,
	scrolllock: 70,
	home: 102,
	up: 103,
	arrowup: 103,
	pageup: 104,
	pgup: 104,
	page_up: 104,
	left: 105,
	arrowleft: 105,
	right: 106,
	arrowright: 106,
	end: 107,
	down: 108,
	arrowdown: 108,
	pagedown: 109,
	pgdn: 109,
	page_down: 109,
	insert: 110,
	delete: 111,
	del: 111,
};

/** Parse one chord token (`Return`, `ctrl+l`, `ctrl+shift+t`) → keycodes in order. */
export function parseChord(token: string): number[] | undefined {
	const parts = token.toLowerCase().split("+");
	const codes: number[] = [];
	for (const part of parts) {
		const trimmed = part.trim();
		if (!trimmed) return undefined;
		const code = KEY[trimmed];
		if (code === undefined) return undefined;
		codes.push(code);
	}
	return codes.length > 0 ? codes : undefined;
}

/** Expand a `keys` spec into evdev events (`<code>:<0|1>`) for `ydotool key`. */
export function specToYdotoolEvents(spec: string): string[] | { error: string } {
	const events: string[] = [];
	const tokens = spec.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { error: "keys spec is empty" };
	for (const token of tokens) {
		const codes = parseChord(token);
		if (!codes)
			return {
				error: `unknown key token "${token}" (known names: Return, Tab, space, ctrl+l, super+Return, F1-F12, arrows, Home/End/Page_Up/Page_Down…)`,
			};
		// Press in order; release in reverse so modifier chords stay clean.
		for (const c of codes) events.push(`${c}:1`);
		for (let i = codes.length - 1; i >= 0; i--) events.push(`${codes[i]}:0`);
	}
	return events;
}

/** Map a canonical token to an xdotool/wtype keysym name (X11 / wlroots path). */
export function toXdotoolKeyName(token: string): string | undefined {
	const t = token.toLowerCase();
	const simple: Record<string, string> = {
		return: "Return",
		enter: "Return",
		tab: "Tab",
		space: "space",
		escape: "Escape",
		esc: "Escape",
		backspace: "BackSpace",
		delete: "Delete",
		del: "Delete",
		insert: "Insert",
		home: "Home",
		end: "End",
		up: "Up",
		arrowup: "Up",
		down: "Down",
		arrowdown: "Down",
		left: "Left",
		arrowleft: "Left",
		right: "Right",
		arrowright: "Right",
		pageup: "Page_Up",
		pgup: "Page_Up",
		page_up: "Page_Up",
		pagedown: "Page_Down",
		pgdn: "Page_Down",
		page_down: "Page_Down",
		ctrl: "ctrl",
		control: "ctrl",
		alt: "alt",
		shift: "shift",
		super: "Super_L",
		win: "Super_L",
		meta: "Super_L",
		cmd: "Super_L",
		command: "Super_L",
	};
	if (simple[t]) return simple[t];
	if (/^f([1-9]|1[0-2])$/.test(t)) return t.charAt(0).toUpperCase() + t.slice(1);
	// xdotool/wtype use lowercase keysyms for letters and plain digits for numbers.
	if (/^[a-z0-9]$/.test(t)) return t;
	return undefined;
}

export function specToXdotoolArgs(spec: string): string[] | { error: string } {
	const tokens = spec.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { error: "keys spec is empty" };
	const names: string[] = [];
	for (const token of tokens) {
		const parts = token.toLowerCase().split("+");
		const mapped: string[] = [];
		for (const p of parts) {
			const name = toXdotoolKeyName(p.trim());
			if (!name) return { error: `unknown key token "${token}"` };
			mapped.push(name);
		}
		names.push(mapped.join("+"));
	}
	return names;
}

/** --- Text typing policy ---------------------------------------------- */

/** Chars ydotool `type` can emit layout-dependently with high confidence. */
export function isDirectTypeable(text: string): boolean {
	// ASCII printable except newline (newline needs an Enter keypress) is direct;
	// everything else goes through the clipboard (wl-copy) + Ctrl+V paste path.
	// Empty text is trivially typeable (no-op).
	return text.length === 0 || /^[\x20-\x7e]+$/.test(text);
}

/** Split text on newlines so each chunk can be typed + Enter pressed between. */
export function splitForEnterTyping(text: string): string[] {
	return text.replace(/\r\n/g, "\n").split("\n");
}

/** --- Command builders -------------------------------------------------
 * Each function returns an ordered list of argv arrays (no shell). The tool runs
 * them sequentially with runCmd and a short settle between consecutive steps.
 */

export const YDO_LEFT = "0xC0";
export const YDO_RIGHT = "0xC1";
export const YDO_MIDDLE = "0xC2";
export const YDO_DOWN = "0x40"; // left button down (bit 0x40)
export const YDO_UP = "0x80"; // left button up (bit 0x80)
export const YDO_CTRL_V = ["29:1", "47:1", "47:0", "29:0"]; // Ctrl+V chord

export function ydoMove(x: number, y: number): string[] {
	return ["ydotool", "mousemove", "--absolute", "-x", String(Math.round(x)), "-y", String(Math.round(y))];
}

/** RELATIVE uinput move for held-button client motion only. The ydotoold
 * virtual device is REL-only (no ABS_X/Y), and compositor pointer acceleration
 * makes free relative deltas nonlinear. Never use this to aim or nudge a
 * precise cursor position; use the compositor warp, then verify drag endpoints
 * after the gesture. Clamp to ±600 so a stray value cannot fling the pointer. */
export function ydoMoveRelative(dx: number, dy: number): string[] {
	const clamp = (v: number) => Math.max(-600, Math.min(600, Math.round(v)));
	return ["ydotool", "mousemove", "-x", String(clamp(dx)), "-y", String(clamp(dy))];
}

export function ydoClickButton(code: string, count = 1, nextDelayMs?: number): string[] {
	const argv = ["ydotool", "click"];
	if (count > 1) {
		argv.push("--repeat", String(Math.min(count, 20)), "--next-delay", String(nextDelayMs ?? 40));
	} else if (nextDelayMs !== undefined) {
		argv.push("-D", String(nextDelayMs));
	}
	argv.push(code);
	return argv;
}

export function ydoKeyEvents(events: string[]): string[] {
	return ["ydotool", "key", "-d", "24", ...events];
}

export type ScrollDirection = "up" | "down" | "left" | "right";

/**
 * Clear a focused field: select all, then delete. Two separate guarded argv
 * steps so focus is revalidated between them. Returns one empty argv list per
 * call-site convention with ydoPageScroll/xdoWheelScroll.
 */
export function ydoClearField(): string[][] {
	// 29 = KEY_LEFTCTRL, 30 = KEY_A, 111 = KEY_DELETE
	return [ydoKeyEvents(["29:1", "30:1", "30:0", "29:0"]), ydoKeyEvents(["111:1", "111:0"])];
}

/**
 * Native Wayland wheel scroll using ydotool mousemove -w.
 * Emits REL_WHEEL/REL_HWHEEL relative events.
 * Direction mapping:
 * - 'down': dy = -1 (downwards wheel rotation)
 * - 'up': dy = 1 (upwards wheel rotation)
 * - 'left': dx = -1 (leftwards wheel rotation)
 * - 'right': dx = 1 (rightwards wheel rotation)
 */
export function ydoWheelScroll(direction: ScrollDirection, count = 1): string[][] {
	const steps = Math.max(0, Math.min(20, Math.trunc(count)));
	const dx = direction === "left" ? "-1" : direction === "right" ? "1" : "0";
	const dy = direction === "up" ? "1" : direction === "down" ? "-1" : "0";
	return Array.from({ length: steps }, () => ["ydotool", "mousemove", "-w", "--", dx, dy]);
}

/**
 * Native Wayland keyboard scroll fallback: one count is one visual PageUp/PageDown step.
 * Keep each key press separate so callers can revalidate focus between steps.
 */
export function ydoPageScroll(direction: ScrollDirection, count = 1): string[][] {
	const key = direction === "up" ? 104 : direction === "down" ? 109 : direction === "left" ? 105 : 106;
	const steps = Math.max(0, Math.min(20, Math.trunc(count)));
	return Array.from({ length: steps }, () => ydoKeyEvents([`${key}:1`, `${key}:0`]));
}

/** XWayland path: one argv per real wheel notch for the same guard granularity. */
export function xdoWheelScroll(direction: ScrollDirection, count = 1): string[][] {
	const button = direction === "up" ? "4" : direction === "down" ? "5" : direction === "left" ? "6" : "7";
	const steps = Math.max(0, Math.min(20, Math.trunc(count)));
	return Array.from({ length: steps }, () => ["xdotool", "click", button]);
}

/** xdotool (XWayland) builders. */
export function xdoMove(x: number, y: number): string[] {
	return ["xdotool", "mousemove", "--sync", String(Math.round(x)), String(Math.round(y))];
}

/** Paced glide script for ONE `xdotool -` process: a `mousemove --sync` per
 *  hop with that hop's dwell inline. The whole journey costs a single spawn
 *  and the cadence is exact — measured 0.66 ms/hop of overhead versus
 *  6.19 ms when spawning xdotool per hop, and unlike a spawn loop the sleep is
 *  real rather than a race against process startup.
 *
 *  When `frame` is supplied, each sleep is rounded UP to a whole number of
 *  display frames so every hop is revealed on a frame boundary (no skipped
 *  frames, no ragged 1px/2px/0px frame-to-frame advance). Omitting `frame`
 *  reproduces the unaligned script byte-for-byte. */
export function xdoGlideScript(hops: Array<{ x: number; y: number; gapMs: number }>, frame?: number): string {
	const lines: string[] = [];
	for (const h of hops) {
		lines.push(`mousemove --sync ${Math.round(h.x)} ${Math.round(h.y)}`);
		const gap = frame !== undefined && frame > 0 ? frameAlignedGap(h.gapMs, frame) : h.gapMs;
		if (gap > 0) lines.push(`sleep ${(gap / 1000).toFixed(3)}`);
	}
	return `${lines.join("\n")}\n`;
}

/**
 * Display frame interval in ms, detected once from the compositor and cached.
 *
 * A pointer hop is only VISIBLE if the compositor renders a frame after it, so
 * the true cadence floor is one frame. A cadence that isn't frame-aligned makes
 * some frames advance the pointer 1px, others 2px, others 0px — a visible
 * beat. Frame-aligning every hop removes that. Defaults to 60Hz (16.667ms) when
 * detection is unavailable; detection failures are non-fatal by design.
 */
let frameMsCache: number | null = null;

export function cachedFrameMs(): number | null {
	return frameMsCache;
}

/** Test seam: inject a known frame interval (positive ms) or null to clear. */
export function setFrameMsForTesting(ms: number | null): void {
	frameMsCache = ms !== null && Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Parse the frame interval (ms) out of `hyprctl monitors` output. The active
 * mode looks like `1920x1080@60.04900 at 0x0`; we take the FIRST monitor's
 * refresh, which is the focused/primary display. Returns null when the output
 * doesn't contain a usable rate.
 */
export function parseFrameMs(monitorsOut: string): number | null {
	// Match the first `WxH@<rate>` token; the rate may be `60.04900` or `60`.
	const m = /@\s*(\d+(?:\.\d+)?)/.exec(monitorsOut);
	if (!m) return null;
	const hz = Number(m[1]);
	if (!Number.isFinite(hz) || hz <= 0) return null;
	return 1000 / hz;
}

/**
 * The effective frame interval, detecting it from the compositor on first use.
 * Never throws: any failure falls back to the 60Hz default.
 */
export async function frameMs(): Promise<number> {
	if (frameMsCache !== null) return frameMsCache;
	try {
		const { stdout } = await execFileAsync("hyprctl", ["monitors"], { timeout: 3000 });
		const parsed = parseFrameMs(stdout);
		if (parsed !== null) {
			frameMsCache = parsed;
			return parsed;
		}
	} catch {
		/* hyprctl unavailable (e.g. X11/other compositor) — use the default */
	}
	frameMsCache = 1000 / 60;
	return frameMsCache;
}

/**
 * Frame-align an inter-hop dwell: the wait AFTER a hop, before the next one.
 *
 * The compositor only reveals the pointer on a frame boundary, so a hop wait
 * that isn't a whole number of frames either skips a frame (invisible) or
 * straddles one (visible beat). Rounding the wait UP to the next whole frame
 * boundary makes every hop land on a frame while NEVER dispatching a hop
 * earlier than the profile asked for (a hop is not allowed to overtake its own
 * requested pace).
 *
 * Rounding UP (ceil, not round) is what preserves the pace ladder on 60Hz:
 *   brisk      10ms -> 1 frame (16.65ms)  [was sub-frame, read as one frame]
 *   natural    16ms -> 1 frame (16.65ms)  [already essentially frame-locked]
 *   deliberate 24ms -> 2 frames (33.30ms) [24ms is not representable at 60Hz]
 * Pace is additionally carried by the spatial hopPx (brisk 30 / natural 24 /
 * deliberate 16), so the three paces stay distinct even where their dwell
 * collapses to the same frame multiple: on 60Hz that is 1.80 / 1.44 px per ms
 * for brisk/natural, and 0.48 for deliberate (whose dwell doubles to 2 frames).
 *
 * `gapMs` of 0 (the no-dwell benchmark ceiling) stays 0 — it deliberately
 * measures raw emission cost, not paced motion.
 */
export function frameAlignedGap(gapMs: number, frame: number): number {
	if (gapMs <= 0) return 0;
	if (!(frame > 0)) return gapMs;
	const frames = Math.max(1, Math.ceil(gapMs / frame - 1e-9));
	return Math.round(frames * frame * 1000) / 1000; // 3dp like the xdo script
}

/** Absolute path of the Hyprland command socket for this session, or null when
 *  the compositor did not advertise a usable instance signature. */
export function hyprCommandSocketPath(env: NodeJS.ProcessEnv = process.env): string | null {
	const sig = env.HYPRLAND_INSTANCE_SIGNATURE;
	if (!sig) return null;
	const runtime = env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
	const sockPath = `${runtime}/hypr/${sig}/.socket.sock`;
	try {
		if (fs.existsSync(sockPath)) return sockPath;
	} catch {}
	return null;
}

/**
 * One Hyprland IPC command over its unix socket. The compositor CLOSES the
 * connection after answering a single request (verified: a second write on the
 * same socket raises EPIPE), so each command gets its own connection — still
 * ~0.82 ms measured against ~12-15 ms for a `hyprctl` spawn, because it skips
 * fork/exec entirely.
 */
export function hyprIpcDispatch(cmd: string, timeoutMs = 3000): Promise<string> {
	return new Promise((resolve, reject) => {
		const sockPath = hyprCommandSocketPath();
		if (!sockPath) {
			reject(new Error("HYPRLAND_INSTANCE_SIGNATURE is not set"));
			return;
		}
		const socket = net.connect(sockPath);
		let out = "";
		let settled = false;
		const finish = (err: Error | null, value: string): void => {
			if (settled) return;
			settled = true;
			socket.destroy();
			if (err) reject(err);
			else resolve(value);
		};
		socket.setTimeout(timeoutMs, () => finish(new Error(`hyprland IPC timed out: ${cmd}`), ""));
		socket.on("error", err => finish(err, ""));
		socket.on("data", chunk => {
			out += chunk.toString("utf8");
		});
		// Hyprland replies and then closes the connection itself, so resolve on
		// 'close' — it always fires after the final 'data' chunk has arrived.
		socket.on("close", () => finish(null, out));
		socket.on("connect", () => socket.write(cmd));
	});
}

export const hyprIpcQuery = hyprIpcDispatch;

/** Warp mouse cursor instantly over Hyprland IPC socket (<1ms). */
export async function hyprFastMoveCursor(x: number, y: number): Promise<boolean> {
	if (!hyprCommandSocketPath()) return false;
	try {
		let reply = await hyprIpcDispatch(`dispatch hl.dsp.cursor.move({ x = ${Math.round(x)}, y = ${Math.round(y)} })`);
		if (reply.trim() === "ok") return true;
		reply = await hyprIpcDispatch(`dispatch movecursor ${Math.round(x)} ${Math.round(y)}`);
		return reply.trim() === "ok";
	} catch {
		return false;
	}
}

/** Errors from a paced socket glide, with the hop index that failed (or how
 *  many hops actually landed before an early stop). */
export interface HyprGlideResult {
	ok: boolean;
	/** Hops the compositor acknowledged. */
	applied: number;
	error?: string;
	/** True when the glide stopped because its AbortSignal fired — the caller
	 *  should report a cancellation, not a backend failure. */
	aborted?: boolean;
}

/**
 * Glide through a whole trajectory as ONE operation: each hop is a `movecursor`
 * dispatch over the Hyprland IPC socket, with our own dwell between hops.
 *
 * Why not `hyprctl --batch`: batching is faster still (~0.26 ms/hop) but it
 * cannot carry an inter-hop delay, so the pointer would arrive in a single
 * compositor tick — a teleport, not a glide. The socket keeps the visible
 * cadence while removing the per-hop process spawn that dominated the wall
 * clock. The caller's focus guard runs before and after, so a journey that
 * loses focus mid-run still fails its final report.
 */
export async function hyprGlidePaced(
	hops: Array<{ x: number; y: number; gapMs: number }>,
	options: {
		timeoutMs?: number;
		/** Display frame interval (ms) to frame-lock the cadence to. When
		 *  omitted, NO frame lock is applied and the pacing is exactly the
		 *  pre-frame-lock behaviour (the emitter then sends no extra compositor
		 *  request). Production callers pass the value from `frameMs()`. */
		frameMs?: number;
		/** Cooperative cancellation, checked at the top of every iteration.
		 *  Aborting never shortens a dispatched hop's dwell and never induces
		 *  a catch-up burst — the glide simply stops before the NEXT hop. */
		signal?: AbortSignal;
		/** Called after each acknowledged hop, before its dwell:
		 *  (applied, total). Exceptions are swallowed so a progress observer
		 *  can never break the glide itself. */
		onHop?: (applied: number, total: number) => void;
	} = {},
): Promise<HyprGlideResult> {
	const timeoutMs = options.timeoutMs ?? 8000;
	const frame = options.frameMs !== undefined && options.frameMs > 0 ? options.frameMs : null;
	let applied = 0;
	// Frame-lock grid origin: the first hop's dispatch. Anchoring the frame
	// boundaries to the glide's own start (rather than to absolute multiples
	// of frameMs) is what makes the lock stick — see the dwell comment below.
	let glideOrigin: number | null = null;
	// Spend the round trip OUT of the dwell. `hop.gapMs` stays the pause that
	// follows that hop — the trajectory's corner taper is written against it —
	// but the IPC round trip, which previously piled on top (cadence was
	// dwell + spawn), is now deducted from it. Spacing therefore equals the
	// dwell itself, the same cadence the per-hop xdotool script produces. A
	// round trip that outlasts the dwell just skips that pause: one late hop,
	// never a catch-up burst, because every hop is anchored to its own
	// dispatch rather than to a schedule it can fall behind.
	//
	// FRAME LOCK: the next hop is additionally held to the next display frame
	// boundary, so every hop is revealed on a frame (none is skipped, and no
	// frame advances the pointer by a ragged 1px/2px/0px). The lock only ever
	// pushes a hop LATER to the next boundary — never earlier than the profile's
	// requested dwell — and because it is anchored to THIS hop's own dispatch,
	// an overrunning round trip still yields exactly one late hop, never a
	// catch-up burst.
	for (const [i, hop] of hops.entries()) {
		// Abort is checked BEFORE dispatching a hop, never during a dwell:
		// a hop that was already revealed keeps its full frame-locked pause
		// (the lock's never-shorter contract), then the glide stops cleanly
		// at the top of the next iteration — bounded by one hop's cadence,
		// with no catch-up burst possible (each hop anchors to its own
		// dispatch, and no further dispatch happens).
		if (options.signal?.aborted) {
			return { ok: false, applied, error: "aborted", aborted: true };
		}
		const dispatched = performance.now();
		// The glide's frame grid starts at its own first hop.
		if (glideOrigin === null) glideOrigin = dispatched;
		try {
			let reply = await hyprIpcDispatch(
				`dispatch hl.dsp.cursor.move({ x = ${Math.round(hop.x)}, y = ${Math.round(hop.y)} })`,
				timeoutMs,
			);
			if (reply.trim() !== "ok") {
				reply = await hyprIpcDispatch(`dispatch movecursor ${Math.round(hop.x)} ${Math.round(hop.y)}`, timeoutMs);
			}
			// A successful dispatch answers `ok`; anything else is a refusal
			// (e.g. `Invalid dispatcher`) and fails the whole journey closed.
			if (reply.trim() !== "ok") {
				return { ok: false, applied, error: `hop ${i} refused: ${reply.trim().slice(0, 120)}` };
			}
		} catch (err: unknown) {
			return { ok: false, applied, error: `hop ${i} failed: ${err instanceof Error ? err.message : String(err)}` };
		}
		applied++;
		try {
			options.onHop?.(applied, hops.length);
		} catch {
			// Progress observers are advisory — a throwing observer must
			// never fail or stall the glide.
		}
		// FRAME LOCK: hold the next hop to the next display-frame boundary on
		// THIS GLIDE'S OWN grid, anchored at the first hop's dispatch. Rounding
		// up to an absolute multiple of frameMs (the previous form) snapped to
		// the epoch grid, where dispatch times are arbitrarily aligned — so a
		// sub-millisecond timer overshoot crossed a boundary and cost a FULL
		// extra frame on essentially every hop (measured: median 1.99 frames).
		// Anchored, every hop lands k*frame after the start: one hop per frame,
		// and lateness degrades gracefully instead of doubling.
		//
		// Both frozen contracts hold: `max(…, dispatched + gapMs)` is the
		// never-shorter-than-requested-dwell rule, and because the target is
		// the next boundary strictly after the ack, an overrunning round trip
		// still yields exactly one late hop — never a catch-up burst.
		const now = performance.now();
		const earliestNext = dispatched + hop.gapMs;
		const nextBoundary =
			frame === null
				? earliestNext
				: glideOrigin === null
					? earliestNext
					: glideOrigin + (Math.floor((now - glideOrigin) / frame) + 1) * frame;
		const wait = (frame === null ? earliestNext : Math.max(earliestNext, nextBoundary)) - now;
		if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait));
	}
	return { ok: true, applied };
}

/** Exact pointer warp via the compositor (Hyprland). ydotool's virtual device has no
 * ABS_X/ABS_Y capability — "absolute" moves are relative-delta accumulations that
 * pointer-accel skew, so never use them to aim; position with movecursor, inject
 * buttons/keys with ydotool. */
export function hyprMoveCursor(x: number, y: number): string[] {
	return ["hyprctl", "dispatch", `hl.dsp.cursor.move({ x = ${Math.round(x)}, y = ${Math.round(y)} })`];
}

export function xdoClick(x: number, y: number, button: "left" | "right" | "middle", count = 1): string[] {
	const btn = button === "left" ? "1" : button === "right" ? "3" : "2";
	const argv = ["xdotool", "mousemove", "--sync", String(Math.round(x)), String(Math.round(y)), "click"];
	if (count > 1) argv.push("--repeat", String(Math.min(count, 20)), "--delay", "80");
	argv.push(btn);
	return argv;
}

export function xdoDrag(x1: number, y1: number, x2: number, y2: number): string[] {
	return [
		"xdotool",
		"mousemove",
		"--sync",
		String(Math.round(x1)),
		String(Math.round(y1)),
		"mousedown",
		"1",
		"mousemove",
		"--sync",
		String(Math.round(x2)),
		String(Math.round(y2)),
		"mouseup",
		"1",
	];
}

export function xdoType(text: string, delayMs = 40): string[] {
	return ["xdotool", "type", "--delay", String(delayMs), text];
}

/** wtype (wlroots virtual keyboard) builders — keyboard/type only. */
export function wtypeChord(token: string): { argv: string[]; ok: true } | { error: string } {
	const parts = token.toLowerCase().split("+");
	const keys: string[] = [];
	const mods: string[] = [];
	const modMap: Record<string, string> = {
		ctrl: "ctrl",
		control: "ctrl",
		alt: "alt",
		shift: "shift",
		super: "super",
		win: "super",
		meta: "super",
	};
	for (const p of parts) {
		const t = p.trim();
		if (modMap[t]) {
			mods.push(modMap[t]);
			continue;
		}
		const name = toXdotoolKeyName(t);
		if (!name) return { error: `wtype cannot emit key "${t}"` };
		keys.push(name);
	}
	if (keys.length !== 1) return { error: `wtype expects one key per chord (got "${token}")` };
	const argv = ["wtype"];
	for (const m of mods) argv.push("-M", m);
	argv.push("-k", keys[0]);
	for (const m of mods) argv.push("-m", m);
	return { argv, ok: true };
}

export function wtypeText(text: string): string[] {
	return ["wtype", text];
}

/** --- macOS input builders (cliclick + native osascript/JXA) ---------- */

export function cliclickMove(x: number, y: number): string[] {
	return ["cliclick", `m:${Math.round(x)},${Math.round(y)}`];
}

export function cliclickClick(x: number, y: number, button: "left" | "right" | "middle" = "left", count = 1): string[] {
	const rx = Math.round(x);
	const ry = Math.round(y);
	if (button === "right") return ["cliclick", `rc:${rx},${ry}`];
	if (button === "middle") return ["cliclick", `mc:${rx},${ry}`];
	if (count === 2) return ["cliclick", `dc:${rx},${ry}`];
	if (count === 3) return ["cliclick", `tc:${rx},${ry}`];
	if (count > 1) {
		const actions: string[] = [];
		for (let i = 0; i < count; i++) actions.push(`c:${rx},${ry}`);
		return ["cliclick", ...actions];
	}
	return ["cliclick", `c:${rx},${ry}`];
}

export function cliclickDrag(x1: number, y1: number, x2: number, y2: number): string[] {
	return ["cliclick", `dd:${Math.round(x1)},${Math.round(y1)}`, `du:${Math.round(x2)},${Math.round(y2)}`];
}

export function cliclickType(text: string): string[] {
	return ["cliclick", `t:${text}`];
}

export function cliclickKey(spec: string): string[] {
	const key = spec.toLowerCase().trim();
	const keyMap: Record<string, string> = {
		return: "return",
		enter: "return",
		tab: "tab",
		space: "space",
		backspace: "delete",
		delete: "delete",
		escape: "esc",
		esc: "esc",
		up: "arrow-up",
		down: "arrow-down",
		left: "arrow-left",
		right: "arrow-right",
	};
	if (keyMap[key]) {
		return ["cliclick", `kp:${keyMap[key]}`];
	}
	return ["cliclick", `kp:${key}`];
}

export function osascriptMove(x: number, y: number): string[] {
	const script = `ObjC.import("CoreGraphics"); $.CGWarpMouseCursorPosition({x: ${Math.round(x)}, y: ${Math.round(y)}});`;
	return ["osascript", "-l", "JavaScript", "-e", script];
}

export function osascriptClick(
	x: number,
	y: number,
	button: "left" | "right" | "middle" = "left",
	count = 1,
): string[] {
	const rx = Math.round(x);
	const ry = Math.round(y);
	const isRight = button === "right";
	const downConst = isRight ? "$.kCGEventRightMouseDown" : "$.kCGEventLeftMouseDown";
	const upConst = isRight ? "$.kCGEventRightMouseUp" : "$.kCGEventLeftMouseUp";
	const btnConst = isRight ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft";
	const script = `ObjC.import("CoreGraphics");
var pt = {x: ${rx}, y: ${ry}};
$.CGWarpMouseCursorPosition(pt);
for (var i = 0; i < ${count}; i++) {
	var down = $.CGEventCreateMouseEvent(null, ${downConst}, pt, ${btnConst});
	var up = $.CGEventCreateMouseEvent(null, ${upConst}, pt, ${btnConst});
	$.CGEventPost($.kCGHIDEventTap, down);
	$.CGEventPost($.kCGHIDEventTap, up);
}`;
	return ["osascript", "-l", "JavaScript", "-e", script];
}

export function osascriptDrag(x1: number, y1: number, x2: number, y2: number): string[] {
	const script = `ObjC.import("CoreGraphics");
var p1 = {x: ${Math.round(x1)}, y: ${Math.round(y1)}};
var p2 = {x: ${Math.round(x2)}, y: ${Math.round(y2)}};
$.CGWarpMouseCursorPosition(p1);
var down = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, p1, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, down);
var drag = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDragged, p2, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, drag);
var up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, p2, $.kCGMouseButtonLeft);
$.CGEventPost($.kCGHIDEventTap, up);`;
	return ["osascript", "-l", "JavaScript", "-e", script];
}

export function osascriptType(text: string): string[] {
	const escaped = JSON.stringify(text);
	const script = `tell application "System Events" to keystroke ${escaped}`;
	return ["osascript", "-e", script];
}

export function osascriptKey(spec: string): string[] {
	const lower = spec.toLowerCase().trim();
	const keyCodes: Record<string, number> = {
		return: 36,
		enter: 36,
		tab: 48,
		space: 49,
		backspace: 51,
		delete: 51,
		escape: 53,
		esc: 53,
		up: 126,
		down: 125,
		left: 123,
		right: 124,
	};
	if (keyCodes[lower]) {
		return ["osascript", "-e", `tell application "System Events" to key code ${keyCodes[lower]}`];
	}
	if (lower.includes("+")) {
		const parts = lower.split("+").map(p => p.trim());
		const key = parts[parts.length - 1];
		const mods = parts.slice(0, -1);
		const appleMods = mods
			.map(m => {
				if (m === "ctrl" || m === "control") return "control down";
				if (m === "cmd" || m === "command" || m === "super") return "command down";
				if (m === "alt" || m === "opt" || m === "option") return "option down";
				if (m === "shift") return "shift down";
				return "";
			})
			.filter(Boolean);
		const modStr = appleMods.length > 0 ? ` using {${appleMods.join(", ")}}` : "";
		if (keyCodes[key]) {
			return ["osascript", "-e", `tell application "System Events" to key code ${keyCodes[key]}${modStr}`];
		}
		return ["osascript", "-e", `tell application "System Events" to keystroke "${key}"${modStr}`];
	}
	return ["osascript", "-e", `tell application "System Events" to keystroke "${spec}"`];
}

/** --- Windows input builders (PowerShell + Win32/SendKeys) ------------ */

export function powershellMove(x: number, y: number): string[] {
	const cmd = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${Math.round(x)}, ${Math.round(y)})`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export function powershellClick(
	x: number,
	y: number,
	button: "left" | "right" | "middle" = "left",
	count = 1,
): string[] {
	const rx = Math.round(x);
	const ry = Math.round(y);
	const downFlag = button === "right" ? "0x08" : button === "middle" ? "0x20" : "0x02";
	const upFlag = button === "right" ? "0x10" : button === "middle" ? "0x40" : "0x04";
	const cmd = `
Add-Type -AssemblyName System.Windows.Forms
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${rx}, ${ry})
$sig = @'
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
'@
Add-Type -MemberDefinition $sig -Name MouseClick -Namespace Win32API
for ($i = 0; $i -lt ${count}; $i++) {
	[Win32API.MouseClick]::mouse_event(${downFlag}, 0, 0, 0, 0)
	[Win32API.MouseClick]::mouse_event(${upFlag}, 0, 0, 0, 0)
}`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export function powershellDrag(x1: number, y1: number, x2: number, y2: number): string[] {
	const cmd = `
Add-Type -AssemblyName System.Windows.Forms
$sig = @'
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
'@
Add-Type -MemberDefinition $sig -Name MouseDrag -Namespace Win32API
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${Math.round(x1)}, ${Math.round(y1)})
[Win32API.MouseDrag]::mouse_event(0x02, 0, 0, 0, 0)
Start-Sleep -Milliseconds 50
[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${Math.round(x2)}, ${Math.round(y2)})
Start-Sleep -Milliseconds 50
[Win32API.MouseDrag]::mouse_event(0x04, 0, 0, 0, 0)`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export function powershellType(text: string): string[] {
	const escaped = text.replace(/[{}[\]()+^%~]/g, "{$&}");
	const cmd = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped.replace(/'/g, "''")}')`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export function powershellKey(spec: string): string[] {
	const lower = spec.toLowerCase().trim();
	const keyMap: Record<string, string> = {
		return: "{ENTER}",
		enter: "{ENTER}",
		tab: "{TAB}",
		space: " ",
		backspace: "{BACKSPACE}",
		delete: "{DELETE}",
		escape: "{ESC}",
		esc: "{ESC}",
		up: "{UP}",
		down: "{DOWN}",
		left: "{LEFT}",
		right: "{RIGHT}",
	};
	let send = keyMap[lower];
	if (!send) {
		if (lower.includes("+")) {
			const parts = lower.split("+").map(p => p.trim());
			const key = parts[parts.length - 1];
			let prefix = "";
			for (let i = 0; i < parts.length - 1; i++) {
				const m = parts[i];
				if (m === "ctrl" || m === "control") prefix += "^";
				else if (m === "alt") prefix += "%";
				else if (m === "shift") prefix += "+";
			}
			const base = keyMap[key] || key;
			send = `${prefix}${base}`;
		} else {
			send = spec.replace(/[{}[\]()+^%~]/g, "{$&}");
		}
	}
	const cmd = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${send.replace(/'/g, "''")}')`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export function powershellWheelScroll(direction: ScrollDirection, count = 1): string[] {
	const isHorizontal = direction === "left" || direction === "right";
	const flag = isHorizontal ? "0x01000" : "0x0800";
	const delta = direction === "up" || direction === "right" ? 120 * count : -120 * count;
	const cmd = `
$sig = @'
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
'@
Add-Type -MemberDefinition $sig -Name MouseWheel -Namespace Win32API
[Win32API.MouseWheel]::mouse_event(${flag}, 0, 0, ${delta}, 0)`;
	return ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}
