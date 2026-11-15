import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface AtspiElement {
	name: string;
	role: string;
	x: number;
	y: number;
	w: number;
	h: number;
	states?: string[];
	actions?: string[];
}

export interface AtspiWindow {
	window: string;
	elements: AtspiElement[];
}

export interface AtspiApp {
	app: string;
	pid: number;
	windows: AtspiWindow[];
}

export interface AtspiQueryOptions {
	pid?: number;
	timeoutMs?: number;
}

export interface AtspiClickTarget {
	text: string;
	x: number;
	y: number;
	w: number;
	h: number;
	role: string;
	source: "atspi";
}

const ATSPI_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "atspi-elements.py");

export async function fetchAtspiElements(options: AtspiQueryOptions = {}): Promise<AtspiElement[]> {
	const args: string[] = [ATSPI_SCRIPT_PATH];
	if (options.pid !== undefined && Number.isFinite(options.pid) && options.pid > 0) {
		args.push(`--pid=${options.pid}`);
	}

	const timeoutMs = options.timeoutMs ?? 2000;
	const { promise, resolve } = Promise.withResolvers<AtspiElement[]>();

	const proc = spawn("python3", args, {
		stdio: ["ignore", "pipe", "ignore"],
		env: {
			...process.env,
			PYTHONUNBUFFERED: "1",
		},
	});

	let stdout = "";
	const timer = setTimeout(() => {
		try {
			proc.kill("SIGTERM");
		} catch {
			// process already exited
		}
		resolve([]);
	}, timeoutMs);

	proc.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString();
	});

	proc.on("error", () => {
		clearTimeout(timer);
		resolve([]);
	});

	proc.on("close", () => {
		clearTimeout(timer);
		try {
			const jsonStart = stdout.indexOf("[");
			if (jsonStart === -1) {
				resolve([]);
				return;
			}
			const parsed = JSON.parse(stdout.slice(jsonStart)) as AtspiApp[];
			const elements: AtspiElement[] = [];
			for (const app of parsed) {
				if (!Array.isArray(app.windows)) continue;
				for (const win of app.windows) {
					if (!Array.isArray(win.elements)) continue;
					for (const el of win.elements) {
						if (el.name && el.w > 0 && el.h > 0 && el.x > -100000 && el.y > -100000) {
							elements.push(el);
						}
					}
				}
			}
			resolve(elements);
		} catch {
			resolve([]);
		}
	});

	return promise;
}

export function atspiElementsToClickTargets(
	elements: readonly AtspiElement[],
	frameOrigin?: { x: number; y: number },
): AtspiClickTarget[] {
	const ox = frameOrigin?.x ?? 0;
	const oy = frameOrigin?.y ?? 0;
	const targets: AtspiClickTarget[] = [];
	for (const el of elements) {
		const fx = el.x - ox;
		const fy = el.y - oy;
		if (fx >= 0 && fy >= 0) {
			targets.push({
				text: el.name,
				x: fx,
				y: fy,
				w: el.w,
				h: el.h,
				role: el.role,
				source: "atspi",
			});
		}
	}
	return targets;
}
