/**
 * XDG Desktop Portal (`ScreenCast`, `RemoteDesktop`, `Clipboard`) probe for
 * GNOME / KDE Plasma Wayland desktops (inspired by `@ant/claude-native`).
 */

import { execFile } from "node:child_process";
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
