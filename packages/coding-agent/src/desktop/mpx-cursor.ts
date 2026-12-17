/**
 * Cua-inspired X11 MPX (Multi-Pointer X) Dual-Cursor Manager.
 *
 * Creates an independent virtual master pointer + keyboard pair via
 * `xinput create-master` so Aery can drive X11/XWayland windows without
 * hijacking the user's primary mouse pointer or keyboard focus.
 * Fails closed with structured diagnostics when `xinput` or `DISPLAY` is absent.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface MpxMasterInfo {
	name: string;
	pointerId: number;
	keyboardId?: number;
}

export function parseXinputMasterIds(listOutput: string, masterName: string): MpxMasterInfo | null {
	const escaped = masterName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const ptrRegex = new RegExp(`${escaped}\\s+pointer\\s+id=(\\d+)`, "i");
	const kbdRegex = new RegExp(`${escaped}\\s+keyboard\\s+id=(\\d+)`, "i");
	const ptrMatch = ptrRegex.exec(listOutput);
	if (!ptrMatch) return null;
	const kbdMatch = kbdRegex.exec(listOutput);
	return {
		name: masterName,
		pointerId: Number.parseInt(ptrMatch[1], 10),
		keyboardId: kbdMatch ? Number.parseInt(kbdMatch[1], 10) : undefined,
	};
}

export class MpxCursorManager {
	#active: MpxMasterInfo | null = null;

	get status(): { active: boolean; master: MpxMasterInfo | null } {
		return { active: this.#active !== null, master: this.#active };
	}

	async start(masterName = "AeryAgent"): Promise<{ ok: true; master: MpxMasterInfo } | { ok: false; error: string; message: string }> {
		if (process.platform !== "linux") {
			return { ok: false, error: "unsupported_platform", message: "X11 MPX dual-cursor is Linux X11/XWayland only." };
		}
		if (!process.env.DISPLAY) {
			return {
				ok: false,
				error: "no_x11_display",
				message: "DISPLAY is not set (Wayland-only session without XWayland DISPLAY). MPX requires X11/XWayland.",
			};
		}
		if (this.#active) {
			return { ok: true, master: this.#active };
		}

		try {
			const { stdout: beforeList } = await execFileAsync("xinput", ["list"], { timeout: 3000 });
			const existing = parseXinputMasterIds(beforeList, masterName);
			if (existing) {
				this.#active = existing;
				return { ok: true, master: existing };
			}

			await execFileAsync("xinput", ["create-master", masterName], { timeout: 3000 });
			const { stdout: afterList } = await execFileAsync("xinput", ["list"], { timeout: 3000 });
			const created = parseXinputMasterIds(afterList, masterName);
			if (!created) {
				return {
					ok: false,
					error: "mpx_parse_failed",
					message: `xinput create-master "${masterName}" succeeded but master ID was not found in xinput list.`,
				};
			}
			this.#active = created;
			return { ok: true, master: created };
		} catch (err: any) {
			if (err?.code === "ENOENT") {
				return {
					ok: false,
					error: "xinput_missing",
					message: "'xinput' is not installed (install xorg-xinput to enable X11 MPX dual-cursor).",
				};
			}
			return {
				ok: false,
				error: "mpx_start_failed",
				message: err?.message ?? String(err),
			};
		}
	}

	async stop(): Promise<{ ok: boolean; removed?: MpxMasterInfo; message: string }> {
		if (!this.#active) {
			return { ok: true, message: "No active MPX agent cursor." };
		}
		const target = this.#active;
		try {
			await execFileAsync("xinput", ["remove-master", String(target.pointerId)], { timeout: 3000 });
			this.#active = null;
			return { ok: true, removed: target, message: `Removed MPX master "${target.name}" (id=${target.pointerId}).` };
		} catch (err: any) {
			this.#active = null;
			return { ok: false, removed: target, message: `Failed to remove MPX master: ${err?.message ?? String(err)}` };
		}
	}
}
