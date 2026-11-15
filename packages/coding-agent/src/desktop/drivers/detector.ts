import { execSync } from "node:child_process";
import { hyprlandDriver } from "./hyprland";
import type { DesktopDriver } from "./types";
import { waylandWtypeDriver } from "./wayland-wtype";
import { x11Driver } from "./x11";

export const macosDriver: DesktopDriver = {
	name: "macos",
	platform: "darwin",
};

export const windowsDriver: DesktopDriver = {
	name: "windows",
	platform: "win32",
};

export const swayDriver: DesktopDriver = {
	name: "sway",
	platform: "linux",
};

function defaultHasBinary(bin: string): boolean {
	try {
		execSync(`which ${bin}`, { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function defaultIsYdotooldRunning(): boolean {
	try {
		const out = execSync("pgrep -x ydotoold", { stdio: "pipe" }).toString();
		return Boolean(out.trim());
	} catch {
		return false;
	}
}

export function resolveDriverChain(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	hasBinary: (bin: string) => boolean = defaultHasBinary,
	isYdotooldRunning: () => boolean = defaultIsYdotooldRunning,
): DesktopDriver[] {
	if (platform === "darwin") return [macosDriver];
	if (platform === "win32") return [windowsDriver];

	const drivers: DesktopDriver[] = [];

	// 1. Wayland Compositor Priority (Hyprland / Sway)
	const isHyprland = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE || env.WAYLAND_DISPLAY?.includes("hypr"));
	const isSway = Boolean(env.SWAYSOCK);

	if (isHyprland) {
		drivers.push(hyprlandDriver);
	} else if (isSway) {
		drivers.push(swayDriver);
	}

	// 2. Wayland Zero-Daemon Keyboard Injection (wtype)
	if (env.WAYLAND_DISPLAY && hasBinary("wtype")) {
		drivers.push(waylandWtypeDriver);
	}

	// 3. X11 / XWayland driver fallback
	if (env.DISPLAY && hasBinary("xdotool")) {
		drivers.push(x11Driver);
	}

	return drivers;
}
