import { describe, expect, it } from "bun:test";
import { resolveDriverChain } from "../src/desktop/drivers/detector";
import type { DesktopDriver } from "../src/desktop/drivers/types";

describe("Desktop Driver Detection & Zero-Daemon Fallback", () => {
	it("resolves wayland-wtype and hyprland when ydotoold is down on Hyprland", () => {
		const chain = resolveDriverChain("linux", {
			WAYLAND_DISPLAY: "wayland-1",
			HYPRLAND_INSTANCE_SIGNATURE: "mock_signature_1234",
		}, () => true, () => false); // hasBinary = true, isYdotooldRunning = false

		expect(chain.length).toBeGreaterThan(0);
		expect(chain.some((d: DesktopDriver) => d.name === "hyprland")).toBe(true);
		expect(chain.some((d: DesktopDriver) => d.name === "wayland-wtype")).toBe(true);
		expect(chain.every((d: DesktopDriver) => d.name !== "no-daemon")).toBe(true);
	});

	it("resolves sway and wayland-wtype on Sway Wayland compositor", () => {
		const chain = resolveDriverChain("linux", {
			WAYLAND_DISPLAY: "wayland-1",
			SWAYSOCK: "/run/user/1000/sway-ipc.sock",
		}, () => true, () => false);

		expect(chain.length).toBeGreaterThan(0);
		expect(chain.some((d: DesktopDriver) => d.name === "sway")).toBe(true);
		expect(chain.some((d: DesktopDriver) => d.name === "wayland-wtype")).toBe(true);
	});

	it("resolves x11 driver on X11 display", () => {
		const chain = resolveDriverChain("linux", {
			DISPLAY: ":0",
		}, () => true, () => false);

		expect(chain.some((d: DesktopDriver) => d.name === "x11")).toBe(true);
	});

	it("resolves macos driver on darwin platform", () => {
		const chain = resolveDriverChain("darwin", {});
		expect(chain.some((d: DesktopDriver) => d.name === "macos")).toBe(true);
	});

	it("resolves windows driver on win32 platform", () => {
		const chain = resolveDriverChain("win32", {});
		expect(chain.some((d: DesktopDriver) => d.name === "windows")).toBe(true);
	});
});
