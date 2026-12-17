/**
 * Deterministic Desktop Macro Recorder & Replayer.
 *
 * Records verified `desktop_control` steps (`click`, `live_type`, `live_key`,
 * `invoke_menu`, `set_window_frame`, `verify_state`) into reusable JSON macros
 * under `~/.aery/agent/desktop-macros/<name>.json` so repetitive desktop/portal
 * workflows can be replayed in 1 turn with zero intermediate LLM latency.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export interface RecordedMacroStep {
	action: string;
	params: Record<string, unknown>;
	recordedAt: number;
}

export interface DesktopMacro {
	name: string;
	createdAt: string;
	steps: RecordedMacroStep[];
}

const RECORDABLE_ACTIONS = new Set([
	"click",
	"live_click",
	"click_mark",
	"type",
	"type_text",
	"live_type",
	"type_mark",
	"live_key",
	"press_key",
	"hotkey",
	"scroll",
	"live_scroll",
	"invoke_menu",
	"set_window_frame",
	"focus_window",
	"verify_state",
	"wait",
]);

function sanitizeMacroName(name: string): string {
	return name.trim().replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
}

export function getMacrosDir(baseDir = path.join(os.homedir(), ".aery", "agent", "desktop-macros")): string {
	return baseDir;
}

export class DesktopMacroRecorder {
	#recordingName: string | null = null;
	#steps: RecordedMacroStep[] = [];
	#baseDir: string;

	constructor(baseDir?: string) {
		this.#baseDir = getMacrosDir(baseDir);
	}

	get status(): { recording: boolean; name: string | null; stepCount: number } {
		return {
			recording: this.#recordingName !== null,
			name: this.#recordingName,
			stepCount: this.#steps.length,
		};
	}

	start(name: string): { ok: true; name: string } | { ok: false; error: string } {
		const safe = sanitizeMacroName(name);
		if (!safe) return { ok: false, error: "Macro name must contain letters or digits." };
		this.#recordingName = safe;
		this.#steps = [];
		return { ok: true, name: safe };
	}

	recordIfActive(action: string, params: Record<string, unknown>): void {
		if (!this.#recordingName || !RECORDABLE_ACTIONS.has(action)) return;
		const cleanParams: Record<string, unknown> = { ...params };
		// Strip one-use capture_id so replayed macros don't fail on stale capture IDs
		delete cleanParams.capture_id;
		this.#steps.push({
			action,
			params: cleanParams,
			recordedAt: Date.now(),
		});
	}

	async stopAndSave(): Promise<{ ok: true; macro: DesktopMacro; filePath: string } | { ok: false; error: string }> {
		if (!this.#recordingName) {
			return { ok: false, error: "No macro recording is currently active." };
		}
		const macro: DesktopMacro = {
			name: this.#recordingName,
			createdAt: new Date().toISOString(),
			steps: [...this.#steps],
		};
		const filePath = path.join(this.#baseDir, `${macro.name}.json`);
		await fs.mkdir(this.#baseDir, { recursive: true });
		await fs.writeFile(filePath, `${JSON.stringify(macro, null, 2)}\n`, "utf-8");
		this.#recordingName = null;
		this.#steps = [];
		return { ok: true, macro, filePath };
	}

	async loadMacro(name: string): Promise<DesktopMacro | null> {
		const safe = sanitizeMacroName(name);
		if (!safe) return null;
		try {
			const raw = await fs.readFile(path.join(this.#baseDir, `${safe}.json`), "utf-8");
			const parsed = JSON.parse(raw) as DesktopMacro;
			if (!parsed || !Array.isArray(parsed.steps)) return null;
			return parsed;
		} catch {
			return null;
		}
	}

	async listMacros(): Promise<Array<{ name: string; stepCount: number; createdAt: string }>> {
		try {
			const entries = await fs.readdir(this.#baseDir);
			const out: Array<{ name: string; stepCount: number; createdAt: string }> = [];
			for (const entry of entries) {
				if (!entry.endsWith(".json")) continue;
				const loaded = await this.loadMacro(entry.slice(0, -5));
				if (loaded) {
					out.push({ name: loaded.name, stepCount: loaded.steps.length, createdAt: loaded.createdAt });
				}
			}
			return out;
		} catch {
			return [];
		}
	}
}
