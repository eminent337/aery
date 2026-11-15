import { spawn } from "node:child_process";
import type { DesktopDriver, DriverClickOptions, DriverTypeOptions } from "./types";

function runXdotool(args: string[]): Promise<{ ok: boolean; stdout: string; error?: string }> {
	return new Promise((resolve) => {
		const child = spawn("xdotool", args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let settled = false;

		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				try { child.kill("SIGKILL"); } catch {}
				resolve({ ok: false, stdout: "", error: "xdotool timed out after 3500ms" });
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
				resolve({ ok: false, stdout, error: stderr.trim() || `xdotool exited with code ${code}` });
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

export const x11Driver: DesktopDriver = {
	name: "x11",
	platform: "linux",

	async moveCursor(x: number, y: number): Promise<{ ok: boolean; error?: string }> {
		const res = await runXdotool(["mousemove", `${Math.round(x)}`, `${Math.round(y)}`]);
		return { ok: res.ok, error: res.error };
	},

	async click(x: number, y: number, options?: DriverClickOptions): Promise<{ ok: boolean; error?: string }> {
		const btn = options?.button === "right" ? "3" : options?.button === "middle" ? "2" : "1";
		const count = options?.clickCount ?? 1;
		const repeatArgs = count > 1 ? ["--repeat", `${count}`] : [];
		const res = await runXdotool(["mousemove", `${Math.round(x)}`, `${Math.round(y)}`, "click", ...repeatArgs, btn]);
		return { ok: res.ok, error: res.error };
	},

	async typeText(text: string, options?: DriverTypeOptions): Promise<{ ok: boolean; error?: string }> {
		const res = await runXdotool(["type", "--delay", "12", "--", text]);
		if (!res.ok) return res;
		if (options?.pressEnter) {
			return runXdotool(["key", "Return"]);
		}
		return { ok: true };
	},

	async pressKey(key: string): Promise<{ ok: boolean; error?: string }> {
		return runXdotool(["key", key]);
	},

	async focusWindow(target: string): Promise<{ ok: boolean; error?: string }> {
		const search = await runXdotool(["search", "--name", target]);
		if (!search.ok || !search.stdout.trim()) {
			return { ok: false, error: `Window "${target}" not found` };
		}
		const winId = search.stdout.trim().split("\n")[0];
		return runXdotool(["windowactivate", "--sync", winId]);
	},
};
