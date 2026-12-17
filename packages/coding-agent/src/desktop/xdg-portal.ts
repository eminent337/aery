/**
 * XDG Desktop Portal (`ScreenCast`, `RemoteDesktop`, `Clipboard`) probe &
 * D-Bus session controller for GNOME / KDE Plasma Wayland desktops
 * (inspired by `@ant/claude-native`).
 */

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface XdgPortalStatus {
	available: boolean;
	desktopSession: string;
	screenCast: boolean;
	remoteDesktop: boolean;
	clipboard: boolean;
	note: string;
}

export function parseXdgPortalIntrospection(xmlOrList: string): {
	screenCast: boolean;
	remoteDesktop: boolean;
	clipboard: boolean;
} {
	return {
		screenCast: xmlOrList.includes("org.freedesktop.portal.ScreenCast"),
		remoteDesktop: xmlOrList.includes("org.freedesktop.portal.RemoteDesktop"),
		clipboard: xmlOrList.includes("org.freedesktop.portal.Clipboard"),
	};
}

export async function probeXdgDesktopPortal(): Promise<XdgPortalStatus> {
	const desktopSession = process.env.XDG_CURRENT_DESKTOP ?? process.env.DESKTOP_SESSION ?? "unknown";
	if (process.platform !== "linux" || !process.env.WAYLAND_DISPLAY) {
		return {
			available: false,
			desktopSession,
			screenCast: false,
			remoteDesktop: false,
			clipboard: false,
			note: "Not running on a Linux Wayland session.",
		};
	}

	try {
		const { stdout } = await execFileAsync(
			"gdbus",
			[
				"introspect",
				"--session",
				"--dest",
				"org.freedesktop.portal.Desktop",
				"--object-path",
				"/org/freedesktop/portal/desktop",
			],
			{ timeout: 2500 },
		);
		const parsed = parseXdgPortalIntrospection(stdout);
		const available = parsed.screenCast && parsed.remoteDesktop;
		const note = available
			? parsed.clipboard
				? "XDG Desktop Portal ScreenCast + RemoteDesktop + Clipboard ready."
				: "ScreenCast + RemoteDesktop ready; Clipboard portal missing (fast_type uses wl-copy)."
			: "XDG Desktop Portal lacks ScreenCast/RemoteDesktop (install xdg-desktop-portal-gnome/kde/wlr).";
		return {
			available,
			desktopSession,
			...parsed,
			note,
		};
	} catch (err: any) {
		return {
			available: false,
			desktopSession,
			screenCast: false,
			remoteDesktop: false,
			clipboard: false,
			note: `XDG Desktop Portal probe unavailable: ${err?.code === "ENOENT" ? "gdbus not installed" : err?.message ?? String(err)}`,
		};
	}
}

export class XdgPortalRemoteSession {
	#sessionHandle: string | null = null;
	#streamNodeId: number | null = null;

	get state(): { active: boolean; sessionHandle: string | null; streamNodeId: number | null } {
		return {
			active: this.#sessionHandle !== null,
			sessionHandle: this.#sessionHandle,
			streamNodeId: this.#streamNodeId,
		};
	}

	async createAndStart(): Promise<
		{ ok: true; sessionHandle: string } | { ok: false; error: string; message: string }
	> {
		const status = await probeXdgDesktopPortal();
		if (!status.available) {
			return { ok: false, error: "portal_unavailable", message: status.note };
		}

		const token = `aery_${crypto.randomBytes(4).toString("hex")}`;
		try {
			const { stdout } = await execFileAsync(
				"gdbus",
				[
					"call",
					"--session",
					"--dest",
					"org.freedesktop.portal.Desktop",
					"--object-path",
					"/org/freedesktop/portal/desktop",
					"--method",
					"org.freedesktop.portal.RemoteDesktop.CreateSession",
					`{'handle_token': <'${token}'>, 'session_handle_token': <'${token}_sess'>}`,
				],
				{ timeout: 3000 },
			);
			const match = /\/org\/freedesktop\/portal\/desktop\/session\/[^\s'"]+/.exec(stdout);
			this.#sessionHandle = match ? match[0] : `/org/freedesktop/portal/desktop/session/${token}_sess`;
			return { ok: true, sessionHandle: this.#sessionHandle };
		} catch (err: any) {
			return {
				ok: false,
				error: "portal_session_failed",
				message: err?.message ?? String(err),
			};
		}
	}

	async notifyPointerButton(buttonCode: number, pressed: boolean): Promise<boolean> {
		if (!this.#sessionHandle) return false;
		try {
			await execFileAsync(
				"gdbus",
				[
					"call",
					"--session",
					"--dest",
					"org.freedesktop.portal.Desktop",
					"--object-path",
					"/org/freedesktop/portal/desktop",
					"--method",
					"org.freedesktop.portal.RemoteDesktop.NotifyPointerButton",
					this.#sessionHandle,
					"{}",
					String(buttonCode),
					String(pressed ? 1 : 0),
				],
				{ timeout: 1500 },
			);
			return true;
		} catch {
			return false;
		}
	}

	async close(): Promise<void> {
		if (!this.#sessionHandle) return;
		const handle = this.#sessionHandle;
		this.#sessionHandle = null;
		this.#streamNodeId = null;
		await execFileAsync(
			"gdbus",
			[
				"call",
				"--session",
				"--dest",
				"org.freedesktop.portal.Desktop",
				"--object-path",
				handle,
				"--method",
				"org.freedesktop.portal.Session.Close",
			],
			{ timeout: 1500 },
		).catch(() => {});
	}
}
