/**
 * Zero-Steal Foreground Lease, Atomic Restore, User-Takeover Yield & Stage Mode.
 *
 * Ports Google Antigravity Desktop v2.40.0 `fgStage.js` and foreground-restore
 * semantics to Linux (Hyprland + X11 fallback):
 * - Captures the user's cursor and active window before any foreground HID step.
 * - Detects real user mouse/focus takeover (`USER_TAKEOVER`) and yields immediately.
 * - Atomically restores the user's previous active window and cursor in `finally`.
 * - Optional side-by-side Stage Mode (`fgStageLayout`: 38% user / 62% agent app).
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hyprMoveCursor } from "../tools/live-input";

const execFileAsync = promisify(execFile);

export const FG_STAGE_HUB_RATIO = 0.38;
export const FG_STAGE_GAP_PT = 12;
export const FG_STAGE_MIN_DISPLAY_WIDTH_PT = 1280;
export const USER_TAKEOVER_DRIFT_PX = 28;

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface UserDesktopSnapshot {
	cursor?: { x: number; y: number };
	windowAddress?: string;
	windowTitle?: string;
	windowClass?: string;
	x11WindowId?: string;
	capturedAt: number;
}

export interface RestoreOutcome {
	restoredFront: boolean;
	restoredPointer: boolean;
	skippedReason?: string;
}

export interface LeaseContext {
	readonly initialSnapshot: UserDesktopSnapshot;
	setExpectedCursor(x: number, y: number): void;
	setExpectedWindow(address?: string): void;
	assertNoTakeover(): Promise<void>;
}

export interface LeaseOps {
	captureSnapshot(): Promise<UserDesktopSnapshot>;
	restoreFocus(snapshot: UserDesktopSnapshot): Promise<boolean>;
	restoreCursor(cursor: { x: number; y: number }): Promise<boolean>;
}

export class UserTakeoverError extends Error {
	readonly code = "USER_TAKEOVER";
	constructor(message: string) {
		super(message);
		this.name = "UserTakeoverError";
	}
}

/**
 * Pure: computes non-overlapping left user/Hub (~38%) + right controlled-app (~62%)
 * rectangles with a `gap` px gutter inside `workArea` (direct port of AGY `fgStageLayout`).
 */
export function fgStageLayout(
	workArea: Rect,
	gap = FG_STAGE_GAP_PT,
	ratio = FG_STAGE_HUB_RATIO,
): { hub: Rect; app: Rect } {
	const x = Number.isFinite(workArea.x) ? Math.round(workArea.x) : 0;
	const y = Number.isFinite(workArea.y) ? Math.round(workArea.y) : 0;
	const width = Number.isFinite(workArea.width) && workArea.width > 0 ? Math.round(workArea.width) : 0;
	const height = Number.isFinite(workArea.height) && workArea.height > 0 ? Math.round(workArea.height) : 0;
	const clampedRatio = Number.isFinite(ratio) ? Math.max(0.1, Math.min(0.9, ratio)) : FG_STAGE_HUB_RATIO;
	const requestedGap = Number.isFinite(gap) && gap >= 0 ? Math.round(gap) : FG_STAGE_GAP_PT;
	const effectiveGap = width >= 200 ? Math.min(requestedGap, width) : Math.min(requestedGap, Math.floor(width / 10));
	const usableWidth = Math.max(0, width - effectiveGap);
	const hubWidth = Math.round(usableWidth * clampedRatio);
	const appWidth = Math.max(0, usableWidth - hubWidth);
	return {
		hub: { x, y, width: hubWidth, height },
		app: { x: x + hubWidth + effectiveGap, y, width: appWidth, height },
	};
}

/** Pure helper checking whether cursor drift exceeded `thresholdPx`. */
export function isCursorTakenOver(
	expected: { x: number; y: number } | undefined,
	actual: { x: number; y: number } | undefined,
	thresholdPx = USER_TAKEOVER_DRIFT_PX,
): boolean {
	if (!expected || !actual) return false;
	return Math.hypot(actual.x - expected.x, actual.y - expected.y) > thresholdPx;
}

async function hyprDispatchSmart(luaExpr: string, classicArgs: string[]): Promise<boolean> {
	try {
		const { stdout } = await execFileAsync("hyprctl", ["dispatch", luaExpr], { timeout: 2000 });
		if (!/invalid|unknown|\berr(or)?\b/i.test(stdout)) return true;
	} catch {
		// fall through to classic dispatcher syntax
	}
	try {
		const { stdout } = await execFileAsync("hyprctl", ["dispatch", ...classicArgs], { timeout: 2000 });
		return !/invalid|unknown|\berr(or)?\b/i.test(stdout);
	} catch {
		return false;
	}
}

const defaultLeaseOps: LeaseOps = {
	async captureSnapshot(): Promise<UserDesktopSnapshot> {
		const snap: UserDesktopSnapshot = { capturedAt: Date.now() };
		if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
			try {
				const { stdout } = await execFileAsync("hyprctl", ["cursorpos"], { timeout: 2000 });
				const m = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(stdout.trim());
				if (m) snap.cursor = { x: Number(m[1]), y: Number(m[2]) };
			} catch {
				// best effort
			}
			try {
				const { stdout } = await execFileAsync("hyprctl", ["activewindow", "-j"], { timeout: 2000 });
				const win = JSON.parse(stdout) as { address?: string; title?: string; class?: string };
				if (win?.address) snap.windowAddress = win.address;
				if (win?.title) snap.windowTitle = win.title;
				if (win?.class) snap.windowClass = win.class;
			} catch {
				// best effort
			}
			return snap;
		}
		if (process.env.DISPLAY) {
			try {
				const { stdout } = await execFileAsync("xdotool", ["getmouselocation", "--shell"], { timeout: 2000 });
				const xm = /^X=(\d+)$/m.exec(stdout);
				const ym = /^Y=(\d+)$/m.exec(stdout);
				if (xm && ym) snap.cursor = { x: Number(xm[1]), y: Number(ym[1]) };
			} catch {
				// best effort
			}
			try {
				const { stdout } = await execFileAsync("xdotool", ["getactivewindow"], { timeout: 2000 });
				const wid = stdout.trim();
				if (/^\d+$/.test(wid)) snap.x11WindowId = wid;
			} catch {
				// best effort
			}
		}
		return snap;
	},

	async restoreFocus(snapshot: UserDesktopSnapshot): Promise<boolean> {
		if (process.env.HYPRLAND_INSTANCE_SIGNATURE && snapshot.windowAddress) {
			return hyprDispatchSmart(`hl.dsp.focus({ window = "address:${snapshot.windowAddress}" })`, [
				"focuswindow",
				`address:${snapshot.windowAddress}`,
			]);
		}
		if (process.env.DISPLAY && snapshot.x11WindowId) {
			try {
				await execFileAsync("xdotool", ["windowactivate", snapshot.x11WindowId], { timeout: 2000 });
				return true;
			} catch {
				return false;
			}
		}
		return false;
	},

	async restoreCursor(cursor: { x: number; y: number }): Promise<boolean> {
		const rx = Math.round(cursor.x);
		const ry = Math.round(cursor.y);
		if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
			const [, , luaArg] = hyprMoveCursor(rx, ry);
			return hyprDispatchSmart(luaArg!, ["movecursor", String(rx), String(ry)]);
		}
		if (process.env.DISPLAY) {
			try {
				await execFileAsync("xdotool", ["mousemove", String(rx), String(ry)], { timeout: 2000 });
				return true;
			} catch {
				return false;
			}
		}
		return false;
	},
};

interface SavedStageEntry {
	address: string;
	wasFloating: boolean;
	at: [number, number];
	size: [number, number];
}

export class ForegroundLeaseManager {
	#ops: LeaseOps;
	#stageEntry: SavedStageEntry | null = null;
	#driftThresholdPx: number;

	constructor(ops: LeaseOps = defaultLeaseOps, driftThresholdPx = USER_TAKEOVER_DRIFT_PX) {
		this.#ops = ops;
		this.#driftThresholdPx = driftThresholdPx;
	}

	captureUserSnapshot(): Promise<UserDesktopSnapshot> {
		return this.#ops.captureSnapshot();
	}

	async detectUserTakeover(
		expectedCursor?: { x: number; y: number },
		expectedWindowAddress?: string,
	): Promise<{ takenOver: boolean; reason?: string; current?: UserDesktopSnapshot }> {
		const current = await this.#ops.captureSnapshot();
		if (isCursorTakenOver(expectedCursor, current.cursor, this.#driftThresholdPx)) {
			const dist = Math.round(
				Math.hypot(current.cursor!.x - expectedCursor!.x, current.cursor!.y - expectedCursor!.y),
			);
			return {
				takenOver: true,
				reason: `User moved the pointer (${dist}px drift from agent position).`,
				current,
			};
		}
		if (expectedWindowAddress && current.windowAddress && current.windowAddress !== expectedWindowAddress) {
			return {
				takenOver: true,
				reason: `User switched active window away from ${expectedWindowAddress}.`,
				current,
			};
		}
		return { takenOver: false, current };
	}

	/**
	 * Runs a foreground action while recording the user's original focus/cursor,
	 * checking for real user takeover, and restoring the user's desktop in `finally`.
	 */
	async withAtomicRestore<T>(
		opts: { restore?: boolean; skipTakeoverCheck?: boolean },
		fn: (ctx: LeaseContext) => Promise<T>,
	): Promise<{ value: T; restore: RestoreOutcome }> {
		const initialSnapshot = await this.#ops.captureSnapshot();
		let expectedCursor = initialSnapshot.cursor;
		let expectedWindow = initialSnapshot.windowAddress;
		let userTookOver = false;

		const ctx: LeaseContext = {
			initialSnapshot,
			setExpectedCursor(x: number, y: number) {
				expectedCursor = { x, y };
			},
			setExpectedWindow(address?: string) {
				expectedWindow = address;
			},
			assertNoTakeover: async () => {
				if (opts.skipTakeoverCheck) return;
				const check = await this.detectUserTakeover(expectedCursor, expectedWindow);
				if (check.takenOver) {
					userTookOver = true;
					throw new UserTakeoverError(
						`USER_TAKEOVER: ${check.reason ?? "the user took control of the desktop."} Yielding control immediately.`,
					);
				}
			},
		};

		const restoreOutcome: RestoreOutcome = { restoredFront: false, restoredPointer: false };
		try {
			const value = await fn(ctx);
			return { value, restore: restoreOutcome };
		} finally {
			if (opts.restore === false) {
				restoreOutcome.skippedReason = "restore_disabled";
			} else if (userTookOver) {
				restoreOutcome.skippedReason = "user_takeover";
			} else {
				const latest = await this.#ops.captureSnapshot();
				const userMoved =
					expectedCursor && isCursorTakenOver(expectedCursor, latest.cursor, this.#driftThresholdPx);
				if (userMoved) {
					restoreOutcome.skippedReason = "user_moved_pointer";
				} else {
					if (initialSnapshot.windowAddress || initialSnapshot.x11WindowId) {
						restoreOutcome.restoredFront = await this.#ops.restoreFocus(initialSnapshot);
					}
					if (initialSnapshot.cursor) {
						restoreOutcome.restoredPointer = await this.#ops.restoreCursor(initialSnapshot.cursor);
					}
				}
			}
		}
	}

	/**
	 * Side-by-side Stage Mode on Hyprland: moves the target app to the right 62%
	 * of the active monitor so the user retains the left 38% undisturbed.
	 */
	async enterStageMode(appQuery: string): Promise<{ ok: boolean; layout?: { hub: Rect; app: Rect }; message: string }> {
		if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) {
			return { ok: false, message: "Stage Mode window tiling requires Hyprland." };
		}
		try {
			const [clientsRaw, monitorsRaw] = await Promise.all([
				execFileAsync("hyprctl", ["clients", "-j"], { timeout: 2500 }),
				execFileAsync("hyprctl", ["monitors", "-j"], { timeout: 2500 }),
			]);
			const clients = JSON.parse(clientsRaw.stdout) as Array<{
				address: string;
				title: string;
				class: string;
				floating: boolean;
				at: [number, number];
				size: [number, number];
			}>;
			const monitors = JSON.parse(monitorsRaw.stdout) as Array<{
				focused?: boolean;
				x: number;
				y: number;
				width: number;
				height: number;
			}>;
			const mon = monitors.find(m => m.focused) ?? monitors[0];
			if (!mon || mon.width < FG_STAGE_MIN_DISPLAY_WIDTH_PT) {
				return {
					ok: false,
					message: `Display width (${mon?.width ?? 0}px) is below ${FG_STAGE_MIN_DISPLAY_WIDTH_PT}px Stage Mode minimum.`,
				};
			}
			const q = appQuery.trim().toLowerCase();
			const target = clients.find(
				c => (c.class ?? "").toLowerCase().includes(q) || (c.title ?? "").toLowerCase().includes(q),
			);
			if (!target) {
				return { ok: false, message: `No Hyprland window matched "${appQuery}".` };
			}
			if (this.#stageEntry && this.#stageEntry.address !== target.address) {
				await this.exitStageMode();
			}
			const layout = fgStageLayout({ x: mon.x, y: mon.y, width: mon.width, height: mon.height });
			if (!this.#stageEntry) {
				this.#stageEntry = {
					address: target.address,
					wasFloating: Boolean(target.floating),
					at: target.at,
					size: target.size,
				};
			}
			if (!target.floating) {
				await execFileAsync("hyprctl", ["dispatch", "togglefloating", `address:${target.address}`], {
					timeout: 2000,
				});
			}
			const sizeArg = `exact ${layout.app.width} ${layout.app.height},address:${target.address}`;
			const moveArg = `exact ${layout.app.x} ${layout.app.y},address:${target.address}`;
			await hyprDispatchSmart(`hl.dsp.resizewindowpixel(${JSON.stringify(sizeArg)})`, ["resizewindowpixel", sizeArg]);
			await hyprDispatchSmart(`hl.dsp.movewindowpixel(${JSON.stringify(moveArg)})`, ["movewindowpixel", moveArg]);
			return {
				ok: true,
				layout,
				message: `Staged "${target.class}" at right 62% (${layout.app.width}x${layout.app.height} @ ${layout.app.x},${layout.app.y}).`,
			};
		} catch (err: any) {
			return { ok: false, message: `Stage Mode failed: ${err?.message ?? String(err)}` };
		}
	}

	async exitStageMode(): Promise<{ ok: boolean; message: string }> {
		const entry = this.#stageEntry;
		this.#stageEntry = null;
		if (!entry || !process.env.HYPRLAND_INSTANCE_SIGNATURE) {
			return { ok: true, message: "No active staged window to restore." };
		}
		try {
			const sizeArg = `exact ${entry.size[0]} ${entry.size[1]},address:${entry.address}`;
			const moveArg = `exact ${entry.at[0]} ${entry.at[1]},address:${entry.address}`;
			await hyprDispatchSmart(`hl.dsp.resizewindowpixel(${JSON.stringify(sizeArg)})`, ["resizewindowpixel", sizeArg]);
			await hyprDispatchSmart(`hl.dsp.movewindowpixel(${JSON.stringify(moveArg)})`, ["movewindowpixel", moveArg]);
			if (!entry.wasFloating) {
				await execFileAsync("hyprctl", ["dispatch", "togglefloating", `address:${entry.address}`], {
					timeout: 2000,
				});
			}
			return { ok: true, message: `Restored staged window ${entry.address}.` };
		} catch (err: any) {
			return { ok: false, message: `Failed to restore staged window: ${err?.message ?? String(err)}` };
		}
	}
}
