/**
 * Wayland Dual-Cursor / `libei` (Emulated Input Server) Probe & Controller.
 *
 * Detects whether the active Wayland session exposes an EIS socket
 * (`LIBEI_SOCKET`) or `org.freedesktop.portal.RemoteDesktop.ConnectToEIS`,
 * enabling independent virtual pointer/keyboard control on Wayland compositors
 * without stealing the user's physical cursor.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { probeXdgDesktopPortal } from "./xdg-portal";

export interface LibeiProbeResult {
	supported: boolean;
	eisSocket: string | null;
	portalRemoteDesktop: boolean;
	note: string;
}

export async function probeWaylandLibei(): Promise<LibeiProbeResult> {
	if (process.platform !== "linux" || !process.env.WAYLAND_DISPLAY) {
		return {
			supported: false,
			eisSocket: null,
			portalRemoteDesktop: false,
			note: "Not running in a Linux Wayland session.",
		};
	}

	const envSocket = process.env.LIBEI_SOCKET?.trim() || null;
	if (envSocket && fs.existsSync(envSocket)) {
		return {
			supported: true,
			eisSocket: envSocket,
			portalRemoteDesktop: false,
			note: `Direct EIS socket ready at ${envSocket}.`,
		};
	}

	const xdgRuntime = process.env.XDG_RUNTIME_DIR;
	if (xdgRuntime) {
		const candidate = path.join(xdgRuntime, "eis-0");
		if (fs.existsSync(candidate)) {
			return {
				supported: true,
				eisSocket: candidate,
				portalRemoteDesktop: false,
				note: `Compositor EIS socket ready at ${candidate}.`,
			};
		}
	}

	const portal = await probeXdgDesktopPortal().catch(() => null);
	if (portal?.remoteDesktop) {
		return {
			supported: true,
			eisSocket: null,
			portalRemoteDesktop: true,
			note: "Wayland ConnectToEIS available via org.freedesktop.portal.RemoteDesktop.",
		};
	}

	return {
		supported: false,
		eisSocket: null,
		portalRemoteDesktop: false,
		note: "No libei/EIS socket or RemoteDesktop portal detected on this Wayland compositor.",
	};
}
