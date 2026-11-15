import { spawn } from "node:child_process";
import type { DesktopDriver, DriverTypeOptions } from "./types";

function runWtype(args: string[]): Promise<{ ok: boolean; error?: string }> {
	return new Promise((resolve) => {
		const child = spawn("wtype", args, { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				try { child.kill("SIGKILL"); } catch {}
				resolve({ ok: false, error: "wtype timed out after 3500ms" });
			}
		}, 3500);

		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (code === 0) {
				resolve({ ok: true });
			} else {
				resolve({ ok: false, error: stderr.trim() || `wtype exited with code ${code}` });
			}
		});

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ ok: false, error: err.message });
		});
	});
}

export const waylandWtypeDriver: DesktopDriver = {
	name: "wayland-wtype",
	platform: "linux",

	async typeText(text: string, options?: DriverTypeOptions): Promise<{ ok: boolean; error?: string }> {
		const args = ["--", text];
		const res = await runWtype(args);
		if (!res.ok) return res;

		if (options?.pressEnter) {
			return runWtype(["-k", "Return"]);
		}
		return { ok: true };
	},

	async pressKey(key: string): Promise<{ ok: boolean; error?: string }> {
		// Parse modifiers like "ctrl+c", "alt+Tab", "ctrl+shift+v"
		const parts = key.split("+").map(p => p.trim());
		const mainKey = parts[parts.length - 1];
		const modifiers = parts.slice(0, parts.length - 1);

		const args: string[] = [];
		for (const mod of modifiers) {
			const m = mod.toLowerCase();
			if (m === "ctrl" || m === "control") args.push("-M", "ctrl");
			else if (m === "alt") args.push("-M", "alt");
			else if (m === "shift") args.push("-M", "shift");
			else if (m === "super" || m === "win" || m === "meta") args.push("-M", "logo");
		}

		args.push("-k", mainKey);

		// Release modifiers after key press
		for (const mod of modifiers) {
			const m = mod.toLowerCase();
			if (m === "ctrl" || m === "control") args.push("-m", "ctrl");
			else if (m === "alt") args.push("-m", "alt");
			else if (m === "shift") args.push("-m", "shift");
			else if (m === "super" || m === "win" || m === "meta") args.push("-m", "logo");
		}

		return runWtype(args);
	},
};
