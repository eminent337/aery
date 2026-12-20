/**
 * Zero-Egress Bounded Script Mode Mediator (Port of AGY v2.40.0 `scriptMediator.js`).
 *
 * Lets Aery execute multi-step conditional desktop automation scripts in ONE LLM
 * turn inside an isolated `node:vm` context with ZERO network, filesystem, or
 * process globals (`fetch`, `require`, `process`, `Bun` all removed).
 *
 * Enforces AGY's exact op/screenshot/AX-byte budgets and separates catchable UI
 * misses (`STALE_REF`, `ELEMENT_NOT_FOUND`, etc.) from fatal policy/human fences
 * (`USER_TAKEOVER`, `SECURE_FIELD_REFUSED`, `APP_POLICY_DENIED`, budget exhaustion).
 */

import * as vm from "node:vm";
import { BackgroundDriverError, type LinuxBackgroundDriver } from "./background-driver";
import type { ForegroundLeaseManager } from "./fg-lease";

export const SCRIPT_LIMITS = {
	maxSourceBytes: 64 * 1024,
	maxMutatingOps: 64,
	maxReadOps: 128,
	maxAxSnapshotBytes: 1024 * 1024,
	maxScreenshots: 16,
	maxConsecutiveErrors: 8,
	ledgerSize: 24,
	maxSleepMs: 10_000,
	minInputGapMs: 30,
	defaultTimeoutMs: 30_000,
	maxTimeoutMs: 60_000,
} as const;

export const CATCHABLE_SCRIPT_CODES = new Set<string>([
	"STALE_REF",
	"ELEMENT_NOT_FOUND",
	"AX_ACTION_FAILED",
	"ACTION_NOT_SUPPORTED",
	"VALUE_NOT_APPLIED",
	"NO_AX_ACTION",
	"SELECTION_UNCHANGED",
	"NO_WINDOW",
	"WINDOW_MINIMIZED_OR_CLOSED",
	"WINDOW_OFF_DISPLAY",
	"INVALID_ARGUMENT",
	"NO_WINDOW_SCREENSHOT",
	"WINDOW_NOT_FOUND",
	"WINDOW_GEOMETRY_CHANGED",
	"HOVER_OCCLUDED",
]);

export class DesktopScriptError extends Error {
	readonly code: string;
	readonly catchable: boolean;
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.name = "DesktopScriptError";
		this.code = code;
		this.catchable = CATCHABLE_SCRIPT_CODES.has(code);
	}
}

export interface ScriptLedgerEntry {
	seq: number;
	method: string;
	ok: boolean;
	errorCode?: string;
	ms: number;
}

export interface ScriptStats {
	mutatingOps: number;
	readOps: number;
	screenshots: number;
	axSnapshotBytes: number;
	elapsedMs: number;
}

export interface ScriptRunResult {
	ok: boolean;
	result?: unknown;
	errorCode?: string;
	errorMessage?: string;
	ledger: ScriptLedgerEntry[];
	stats: ScriptStats;
	screenshots: Array<{ app: string; base64Png: string; widthPoints: number; heightPoints: number }>;
}

export interface ScriptForegroundCallbacks {
	click?: (x: number, y: number) => Promise<unknown>;
	typeText?: (text: string) => Promise<unknown>;
	keyCombo?: (keys: string) => Promise<unknown>;
	scroll?: (dy: number) => Promise<unknown>;
}

export interface RunDesktopScriptOptions {
	source: string;
	driver: LinuxBackgroundDriver;
	lease: ForegroundLeaseManager;
	allowedApps?: string[];
	foreground?: boolean;
	timeoutMs?: number;
	assertSafe?: (app: string | undefined, method: string) => Promise<void> | void;
	fgCallbacks?: ScriptForegroundCallbacks;
}

const READ_METHODS = new Set([
	"axSnapshot",
	"windowScreenshot",
	"sleep",
	"releaseForeground",
]);

const INPUT_METHODS = new Set(["click", "typeText", "keyCombo", "scroll"]);

export async function runDesktopScript(opts: RunDesktopScriptOptions): Promise<ScriptRunResult> {
	const startedAt = Date.now();
	const ledger: ScriptLedgerEntry[] = [];
	const ledgerReads: boolean[] = [];
	const screenshots: Array<{ app: string; base64Png: string; widthPoints: number; heightPoints: number }> = [];
	const boundApps = new Set<string>();

	const stats: ScriptStats = {
		mutatingOps: 0,
		readOps: 0,
		screenshots: 0,
		axSnapshotBytes: 0,
		elapsedMs: 0,
	};
	let consecutiveErrors = 0;
	let lastInputAt = 0;
	let seq = 0;
	let fatalError: DesktopScriptError | null = null;
	const getFatalError = (): DesktopScriptError | null => fatalError;

	const allowedSet =
		opts.allowedApps && opts.allowedApps.length > 0
			? new Set(opts.allowedApps.map(a => a.trim().toLowerCase()).filter(Boolean))
			: null;

	const pushLedger = (method: string, ok: boolean, isRead: boolean, ms: number, errorCode?: string) => {
		const entry: ScriptLedgerEntry = { seq: ++seq, method, ok, ms, ...(errorCode ? { errorCode } : {}) };
		if (ledger.length >= SCRIPT_LIMITS.ledgerSize) {
			const readIdx = ledgerReads.indexOf(true);
			const dropIdx = readIdx >= 0 ? readIdx : 0;
			ledger.splice(dropIdx, 1);
			ledgerReads.splice(dropIdx, 1);
		}
		ledger.push(entry);
		ledgerReads.push(isRead);
	};

	const sourceBytes = Buffer.byteLength(opts.source, "utf8");
	if (sourceBytes === 0 || sourceBytes > SCRIPT_LIMITS.maxSourceBytes) {
		return {
			ok: false,
			errorCode: "INVALID_ARGUMENT",
			errorMessage: `Script source must be 1..${SCRIPT_LIMITS.maxSourceBytes} bytes (got ${sourceBytes}).`,
			ledger,
			stats: { ...stats, elapsedMs: Date.now() - startedAt },
			screenshots,
		};
	}

	const checkAllowedApp = (app: string | undefined) => {
		if (!allowedSet || !app) return;
		const al = app.trim().toLowerCase();
		const ok = [...allowedSet].some(a => al === a || al.includes(a) || a.includes(al));
		if (!ok) {
			throw new DesktopScriptError("APP_POLICY_DENIED", `App "${app}" is outside allowed_apps.`);
		}
	};

	const invoke = async <T>(
		method: string,
		appHint: string | undefined,
		fn: () => Promise<T>,
		overrideIsRead?: boolean,
	): Promise<T> => {
		if (fatalError) throw fatalError;
		const t0 = Date.now();
		const isRead = overrideIsRead ?? READ_METHODS.has(method);

		try {
			checkAllowedApp(appHint);
			if (opts.assertSafe) await opts.assertSafe(appHint, method);

			if (isRead) {
				if (stats.readOps >= SCRIPT_LIMITS.maxReadOps) {
					throw new DesktopScriptError("OP_BUDGET_EXCEEDED", `Read op budget (${SCRIPT_LIMITS.maxReadOps}) exceeded.`);
				}
				stats.readOps++;
			} else {
				if (stats.mutatingOps >= SCRIPT_LIMITS.maxMutatingOps) {
					throw new DesktopScriptError(
						"OP_BUDGET_EXCEEDED",
						`Mutating op budget (${SCRIPT_LIMITS.maxMutatingOps}) exceeded.`,
					);
				}
				stats.mutatingOps++;
			}

			if (INPUT_METHODS.has(method)) {
				if (!opts.foreground) {
					throw new DesktopScriptError(
						"FOREGROUND_NOT_DECLARED",
						`Method "${method}" requires foreground: true.`,
					);
				}
				const gap = Date.now() - lastInputAt;
				if (gap < SCRIPT_LIMITS.minInputGapMs) {
					await new Promise(r => setTimeout(r, SCRIPT_LIMITS.minInputGapMs - gap));
				}
				lastInputAt = Date.now();
			}

			const out = await fn();
			consecutiveErrors = 0;
			pushLedger(method, true, isRead, Date.now() - t0);
			return out;
		} catch (rawErr: any) {
			const code =
				rawErr instanceof DesktopScriptError || rawErr instanceof BackgroundDriverError
					? rawErr.code
					: rawErr?.code === "USER_TAKEOVER"
						? "USER_TAKEOVER"
						: "ACTION_FAILED";
			const msg = rawErr?.message ?? String(rawErr);
			const scriptErr = new DesktopScriptError(code, msg);
			consecutiveErrors++;
			pushLedger(method, false, isRead, Date.now() - t0, code);

			if (!scriptErr.catchable || consecutiveErrors >= SCRIPT_LIMITS.maxConsecutiveErrors) {
				fatalError =
					consecutiveErrors >= SCRIPT_LIMITS.maxConsecutiveErrors && scriptErr.catchable
						? new DesktopScriptError(
								"OP_BUDGET_EXCEEDED",
								`Too many consecutive errors (${SCRIPT_LIMITS.maxConsecutiveErrors}). Last: ${msg}`,
							)
						: scriptErr;
				throw fatalError;
			}
			throw scriptErr;
		}
	};

	const desktopApi = Object.freeze({
		bindApp: (app: string) =>
			invoke(
				"bindApp",
				app,
				async () => {
					const info = await opts.driver.bindApp(String(app));
					boundApps.add(String(app).trim().toLowerCase());
					return info;
				},
				boundApps.has(String(app).trim().toLowerCase()),
			),
		axSnapshot: (
			app: string,
			snapOpts?: { windowId?: string; baseSnapshotId?: string; maxDepth?: number; interactiveOnly?: boolean },
		) =>
			invoke("axSnapshot", app, async () => {
				const res = await opts.driver.axSnapshot(String(app), snapOpts);
				const bytes = Buffer.byteLength(res.text, "utf8");
				if (stats.axSnapshotBytes + bytes > SCRIPT_LIMITS.maxAxSnapshotBytes) {
					throw new DesktopScriptError(
						"OP_BUDGET_EXCEEDED",
						`AX snapshot byte budget (${SCRIPT_LIMITS.maxAxSnapshotBytes}) exceeded.`,
					);
				}
				stats.axSnapshotBytes += bytes;
				return res;
			}),
		axPress: (ref: string) => invoke("axPress", undefined, () => opts.driver.axPress(String(ref))),
		axSetValue: (ref: string, value: string) =>
			invoke("axSetValue", undefined, () => opts.driver.axSetValue(String(ref), String(value))),
		axSelect: (ref: string) => invoke("axSelect", undefined, () => opts.driver.axSelect(String(ref))),
		axScroll: (ref: string, dy = 3, appHint?: string) =>
			invoke("axScroll", appHint, () => opts.driver.axScroll(String(ref), Number(dy) || 3, appHint)),
		axType: (target: { ref?: string; app?: string }, text: string) =>
			invoke("axType", target?.app, () => opts.driver.axType(target ?? {}, String(text))),
		axKey: (target: { ref?: string; app?: string }, keys: string) =>
			invoke("axKey", target?.app, () => opts.driver.axKey(target ?? {}, String(keys))),
		axMenu: (app: string, menuPath: string[]) =>
			invoke("axMenu", app, () => opts.driver.axMenu(String(app), menuPath)),
		windowScreenshot: (app: string, shotOpts?: { maxLongEdge?: number }) =>
			invoke("windowScreenshot", app, async () => {
				if (stats.screenshots >= SCRIPT_LIMITS.maxScreenshots) {
					throw new DesktopScriptError(
						"SCREENSHOT_BUDGET_EXCEEDED",
						`Screenshot budget (${SCRIPT_LIMITS.maxScreenshots}) exceeded.`,
					);
				}
				const shot = await opts.driver.windowScreenshot(String(app), shotOpts);
				stats.screenshots++;
				screenshots.push({
					app: shot.appName,
					base64Png: shot.base64Png,
					widthPoints: shot.widthPoints,
					heightPoints: shot.heightPoints,
				});
				return {
					appName: shot.appName,
					windowId: shot.windowId,
					widthPoints: shot.widthPoints,
					heightPoints: shot.heightPoints,
					captureMethod: shot.captureMethod,
				};
			}),
		sleep: (ms: number) =>
			invoke("sleep", undefined, async () => {
				const clamped = Math.max(0, Math.min(SCRIPT_LIMITS.maxSleepMs, Math.round(Number(ms) || 0)));
				await new Promise(r => setTimeout(r, clamped));
				return { sleptMs: clamped };
			}),
		releaseForeground: () =>
			invoke("releaseForeground", undefined, async () => {
				await opts.lease.exitStageMode();
				return { released: true };
			}),
		click: (x: number, y: number) =>
			invoke("click", undefined, async () => {
				if (!opts.fgCallbacks?.click) {
					throw new DesktopScriptError("ACTION_NOT_SUPPORTED", "Foreground click handler unavailable.");
				}
				return opts.fgCallbacks.click(Number(x), Number(y));
			}),
		typeText: (text: string) =>
			invoke("typeText", undefined, async () => {
				if (!opts.fgCallbacks?.typeText) {
					throw new DesktopScriptError("ACTION_NOT_SUPPORTED", "Foreground typeText handler unavailable.");
				}
				return opts.fgCallbacks.typeText(String(text));
			}),
		keyCombo: (keys: string) =>
			invoke("keyCombo", undefined, async () => {
				if (!opts.fgCallbacks?.keyCombo) {
					throw new DesktopScriptError("ACTION_NOT_SUPPORTED", "Foreground keyCombo handler unavailable.");
				}
				return opts.fgCallbacks.keyCombo(String(keys));
			}),
		scroll: (dy: number) =>
			invoke("scroll", undefined, async () => {
				if (!opts.fgCallbacks?.scroll) {
					throw new DesktopScriptError("ACTION_NOT_SUPPORTED", "Foreground scroll handler unavailable.");
				}
				return opts.fgCallbacks.scroll(Number(dy));
			}),
	});

	// Zero-egress sandbox: no fetch, require, process, Bun, fs, or timers beyond controlled desktop.sleep
	const sandbox = vm.createContext({
		desktop: desktopApi,
		fetch: undefined,
		process: undefined,
		require: undefined,
		Bun: undefined,
		globalThis: undefined,
		module: undefined,
		exports: undefined,
		console: Object.freeze({ log: () => {}, warn: () => {}, error: () => {} }),
	});

	const timeoutMs = Math.max(500, Math.min(SCRIPT_LIMITS.maxTimeoutMs, opts.timeoutMs ?? SCRIPT_LIMITS.defaultTimeoutMs));
	const wrapped = `(async () => {\n${opts.source}\n})()`;

	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const compiled = new vm.Script(wrapped, { filename: "desktop-script.js" });
		const promise = Promise.resolve(compiled.runInContext(sandbox, { timeout: timeoutMs }));
		const result = await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new DesktopScriptError("SCRIPT_TIMEOUT", `Script timed out after ${timeoutMs}ms.`)),
					timeoutMs,
				);
			}),
		]);
		stats.elapsedMs = Date.now() - startedAt;
		const fatal = getFatalError();
		if (fatal) {
			return {
				ok: false,
				errorCode: fatal.code,
				errorMessage: fatal.message,
				ledger,
				stats,
				screenshots,
			};
		}
		let plainResult: unknown = result;
		if (result !== undefined) {
			try {
				plainResult = JSON.parse(JSON.stringify(result));
			} catch {
				plainResult = String(result);
			}
		}
		return { ok: true, result: plainResult, ledger, stats, screenshots };
	} catch (err: any) {
		stats.elapsedMs = Date.now() - startedAt;
		const finalErr = getFatalError() ?? err;
		const code =
			finalErr instanceof DesktopScriptError || finalErr instanceof BackgroundDriverError
				? finalErr.code
				: "SCRIPT_ERROR";
		return {
			ok: false,
			errorCode: code,
			errorMessage: finalErr?.message ?? String(finalErr),
			ledger,
			stats,
			screenshots,
		};
	} finally {
		if (timer) clearTimeout(timer);
	}
}
