import { spawn } from "node:child_process";
import type { DesktopDriver, DriverClickOptions, WindowInfo } from "./types";

function runHyprctl(args: string[]): Promise<{ ok: boolean; stdout: string; error?: string }> {
	return new Promise((resolve) => {
		const child = spawn("hyprctl", args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				try { child.kill("SIGKILL"); } catch {}
				resolve({ ok: false, stdout: "", error: "hyprctl timed out after 3500ms" });
			}
		}, 3500);

		child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
		child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve({ ok: true, stdout });
			} else {
				resolve({ ok: false, stdout, error: stderr.trim() || `hyprctl exited with code ${code}` });
			}
		});

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok: false, stdout: "", error: err.message });
		});
	});
}

export const hyprlandDriver: DesktopDriver = {
	name: "hyprland",
	platform: "linux",

	async moveCursor(x: number, y: number): Promise<{ ok: boolean; error?: string }> {
		const res = await runHyprctl(["dispatch", "movecursor", `${Math.round(x)}`, `${Math.round(y)}`]);
		return { ok: res.ok, error: res.error };
	},

	async click(x: number, y: number, options?: DriverClickOptions): Promise<{ ok: boolean; error?: string }> {
		// First move to coordinate
		const move = await this.moveCursor!(x, y);
		if (!move.ok) return move;

		// Hyprland mouse click dispatch: mouse 0 1 (press), mouse 0 0 (release)
		// Mouse codes: 0 = left, 1 = right, 2 = middle
		const buttonCode = options?.button === "right" ? "1" : options?.button === "middle" ? "2" : "0";
		const count = options?.clickCount ?? 1;

		for (let i = 0; i < count; i++) {
			await runHyprctl(["dispatch", "mouse", buttonCode, "1"]);
			await runHyprctl(["dispatch", "mouse", buttonCode, "0"]);
		}

		return { ok: true };
	},

	async focusWindow(target: string): Promise<{ ok: boolean; error?: string }> {
		// Target can be an address (0x...) or title/class substring
		const arg = target.startsWith("0x") ? `address:${target}` : `title:${target}`;
		const res = await runHyprctl(["dispatch", "focuswindow", arg]);
		return { ok: res.ok, error: res.error };
	},

	async getActiveWindow(): Promise<WindowInfo | null> {
		const res = await runHyprctl(["-j", "activewindow"]);
		if (!res.ok || !res.stdout.trim()) return null;

		try {
			const data = JSON.parse(res.stdout);
			return {
				id: data.address ?? "",
				title: data.title ?? "",
				appName: data.class ?? "",
				x: data.at?.[0] ?? 0,
				y: data.at?.[1] ?? 0,
				width: data.size?.[0] ?? 0,
				height: data.size?.[1] ?? 0,
				isFocused: true,
			};
		} catch {
			return null;
		}
	},

	async listWindows(): Promise<WindowInfo[]> {
		const res = await runHyprctl(["-j", "clients"]);
		if (!res.ok || !res.stdout.trim()) return [];

		try {
			const clients = JSON.parse(res.stdout);
			if (!Array.isArray(clients)) return [];
			return clients.map((c: any) => ({
				id: c.address ?? "",
				title: c.title ?? "",
				appName: c.class ?? "",
				x: c.at?.[0] ?? 0,
				y: c.at?.[1] ?? 0,
				width: c.size?.[0] ?? 0,
				height: c.size?.[1] ?? 0,
				isFocused: Boolean(c.focusHistoryID === 0),
			}));
		} catch {
			return [];
		}
	},
};
