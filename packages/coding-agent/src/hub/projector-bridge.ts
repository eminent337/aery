import { type ChildProcess, execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";
import type { CDPSession, Page } from "puppeteer-core";

const execFileAsync = promisify(execFile);

const MAX_ACTIVITY_ITEMS = 200;
const MAX_DIFF_BYTES = 64 * 1024;
const FILE_MUTATING_TOOLS = new Set(["edit", "write", "bash", "notebook_edit"]);

export interface ProjectorPageSummary {
	id: string;
	label: string;
	url: string;
	title: string;
}

export interface ProjectorActivityItem {
	id: string;
	kind: "agent" | "tool" | "message";
	title: string;
	detail?: string;
	status: "running" | "done" | "error";
	timestamp: number;
}

export interface ProjectorFileChange {
	path: string;
	status: string;
	diff: string;
}

export type ProjectorInputEvent =
	| { kind: "click"; x: number; y: number; button?: 1 | 2 | 3 }
	| { kind: "mousedown"; x: number; y: number; button?: 1 | 2 | 3 }
	| { kind: "mouseup"; x: number; y: number; button?: 1 | 2 | 3 }
	| { kind: "move"; x: number; y: number }
	| { kind: "wheel"; deltaX: number; deltaY: number }
	| { kind: "key"; key?: string; text?: string; modifiers?: Array<"Control" | "Alt" | "Meta" | "Shift"> };

export type ProjectorListener = (type: string, payload: unknown) => void;

export type ProjectorAgentActionState =
	| "idle"
	| "browsing"
	| "clicking"
	| "scrolling"
	| "typing"
	| "thinking"
	| "loading"
	| "done";

export interface ProjectorAgentCursor {
	state: ProjectorAgentActionState;
	label?: string;
	x?: number;
	y?: number;
	viewportWidth?: number;
	viewportHeight?: number;
	toolName?: string;
	timestamp: number;
}

export interface ProjectorSelectedElement {
	tag: string;
	id?: string;
	classes: string[];
	selector: string;
	text: string;
	rect: { x: number; y: number; width: number; height: number };
	styles: Record<string, string>;
	url: string;
	pageTitle: string;
	timestamp: number;
}

/**
 * Format an inspected DOM element into a structured annotation block
 * compatible with Claude Desktop's preview element context format.
 */
export function formatElementAnnotationContext(el: ProjectorSelectedElement): string {
	const classStr = el.classes.length > 0 ? `.${el.classes.join(".")}` : "";
	const idStr = el.id ? `#${el.id}` : "";
	const styleSummary = Object.entries(el.styles)
		.map(([k, v]) => `${k}: ${v}`)
		.join("; ");
	return [
		"<preview-annotation-context>",
		`url: ${el.url}`,
		`title: ${el.pageTitle}`,
		`element: <${el.tag}${idStr}${classStr}>`,
		`selector: ${el.selector}`,
		`rect: x=${Math.round(el.rect.x)} y=${Math.round(el.rect.y)} w=${Math.round(el.rect.width)} h=${Math.round(el.rect.height)}`,
		styleSummary ? `styles: ${styleSummary}` : "",
		el.text ? `text: ${el.text}` : "",
		"</preview-annotation-context>",
	]
		.filter(Boolean)
		.join("\n");
}

/** Infer Browsercast agent cursor state, label, and optional coordinates from a tool call. */
export function inferAgentCursorFromTool(
	toolName: string,
	args: unknown,
): Omit<ProjectorAgentCursor, "timestamp"> {
	const rec = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const action = typeof rec.action === "string" ? rec.action.trim().toLowerCase() : "";
	const rawX = typeof rec.x === "number" && Number.isFinite(rec.x) ? rec.x : undefined;
	const rawY = typeof rec.y === "number" && Number.isFinite(rec.y) ? rec.y : undefined;
	const coords = rawX !== undefined && rawY !== undefined ? { x: rawX, y: rawY } : {};

	if (toolName === "browser") {
		if (action === "click_element") {
			return { state: "clicking", label: `Click element #${String(rec.index ?? "")}`, ...coords };
		}
		if (action === "open") {
			return { state: "loading", label: typeof rec.url === "string" ? `Open ${rec.url}` : "Open browser tab" };
		}
		if (action === "run_script" || action === "run") {
			return { state: "browsing", label: action === "run_script" ? "Running bounded script" : "Running browser script" };
		}
		if (action === "webmcp_call_tool" || action === "webmcp_list_tools") {
			return { state: "browsing", label: typeof rec.tool_name === "string" ? `WebMCP: ${rec.tool_name}` : "WebMCP bridge" };
		}
		if (action === "vault_fill" || action === "import_cookies" || action === "human_login") {
			return { state: "typing", label: `Browser auth (${action})` };
		}
		return { state: "browsing", label: action ? `Browser: ${action}` : "Browser" };
	}

	if (toolName === "desktop_control" || toolName === "desktop_accessibility") {
		if (action.includes("click")) {
			return { state: "clicking", label: typeof rec.ref === "string" ? `Click ${rec.ref}` : "Desktop click", ...coords };
		}
		if (action === "type" || action === "set_value" || action === "press" || action === "press_key") {
			return { state: "typing", label: typeof rec.ref === "string" ? `Type in ${rec.ref}` : "Desktop typing", ...coords };
		}
		if (action.includes("scroll")) {
			return { state: "scrolling", label: "Desktop scroll", ...coords };
		}
		return { state: "browsing", label: action ? `${toolName}: ${action}` : toolName, ...coords };
	}

	if (toolName === "colab" || toolName === "whatsapp" || toolName === "gmail") {
		return { state: "browsing", label: action ? `${toolName}: ${action}` : toolName };
	}

	return { state: "thinking", label: action ? `${toolName}: ${action}` : `Running ${toolName}` };
}

type RegisteredSource =
	| { kind: "browser"; id: string; label: string; page: Page; title: string; onClose?: () => void | Promise<void> }
	| { kind: "xvfb"; id: string; label: string; display: string; width: number; height: number; fps: number; title: string };

const MAX_JPEG_REMAINDER_BYTES = 4 * 1024 * 1024;
const X11_KEY_ALIASES: Record<string, string> = {
	Enter: "Return",
	Backspace: "BackSpace",
	Escape: "Escape",
	Tab: "Tab",
	" ": "space",
	ArrowUp: "Up",
	ArrowDown: "Down",
	ArrowLeft: "Left",
	ArrowRight: "Right",
	Delete: "Delete",
	Home: "Home",
	End: "End",
	PageUp: "Page_Up",
	PageDown: "Page_Down",
	Insert: "Insert",
	"-": "minus",
	"=": "equal",
	"/": "slash",
	".": "period",
	",": "comma",
	";": "semicolon",
	"'": "apostrophe",
	"[": "bracketleft",
	"]": "bracketright",
	"\\": "backslash",
	"`": "grave",
};

const X11_MODIFIER_ALIASES: Record<string, string> = {
	Control: "ctrl",
	Alt: "alt",
	Meta: "super",
	Shift: "shift",
};

/** Extract complete JPEG images (SOI FF D8 .. EOI FF D9) from an ffmpeg image2pipe chunk stream. */
export function extractJpegFrames(buffer: Buffer): { frames: Buffer[]; remainder: Buffer } {
	const frames: Buffer[] = [];
	let pos = 0;
	while (pos < buffer.length - 1) {
		const soi = buffer.indexOf(Buffer.from([0xff, 0xd8]), pos);
		if (soi < 0) {
			return { frames, remainder: Buffer.alloc(0) };
		}
		const eoi = buffer.indexOf(Buffer.from([0xff, 0xd9]), soi + 2);
		if (eoi < 0) {
			const tail = buffer.subarray(soi);
			return {
				frames,
				remainder: tail.length > MAX_JPEG_REMAINDER_BYTES ? Buffer.alloc(0) : Buffer.from(tail),
			};
		}
		frames.push(Buffer.from(buffer.subarray(soi, eoi + 2)));
		pos = eoi + 2;
	}
	return { frames, remainder: Buffer.alloc(0) };
}

/** Translate browser KeyboardEvent key + modifiers to an xdotool key chord string. */
export function mapBrowserKeyToX11(key: string, modifiers?: Array<"Control" | "Alt" | "Meta" | "Shift">): string {
	const mappedMods = (modifiers ?? [])
		.map(m => X11_MODIFIER_ALIASES[m])
		.filter((m): m is string => Boolean(m));
	const mappedKey = X11_KEY_ALIASES[key] ?? (/^F([1-9]|1[0-2])$/.test(key) ? key : key.length === 1 ? key.toLowerCase() : key);
	return [...mappedMods, mappedKey].join("+");
}

function sanitizeArgs(toolName: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	if (toolName === "vault") {
		const record = args as Record<string, unknown>;
		return JSON.stringify({
			action: record.action,
			origin: record.origin,
			label: record.label,
			env_var: record.env_var,
		});
	}
	try {
		const raw = JSON.stringify(args);
		return raw.length > 240 ? `${raw.slice(0, 240)}...` : raw;
	} catch {
		return undefined;
	}
}

/**
 * Non-intrusive bridge between Aery's headless browser pages, AgentSession events,
 * workspace git diffs, and /projector WebSocket viewers.
 */
export class ProjectorBridge {
	static #instance: ProjectorBridge | undefined;

	static getInstance(): ProjectorBridge {
		if (!ProjectorBridge.#instance) {
			ProjectorBridge.#instance = new ProjectorBridge();
		}
		return ProjectorBridge.#instance;
	}

	static resetForTest(): void {
		const inst = ProjectorBridge.#instance;
		if (inst) {
			void inst.#stopScreencast();
			inst.#sessionUnsubscribe?.();
		}
		ProjectorBridge.#instance = undefined;
	}

	#pages = new Map<string, RegisteredSource>();
	#viewers = new Set<string>();
	#listeners = new Set<ProjectorListener>();
	#selectedPageId: string | undefined;
	#controlEnabled = false;
	#activeSourceId: string | undefined;
	#activeCdp: CDPSession | undefined;
	#activeCdpPageId: string | undefined;
	#activeFrameHandler: ((payload: { data: string; sessionId: number }) => void) | undefined;
	#activeNavCleanup: (() => void) | undefined;
	#framePollerTimer: ReturnType<typeof setInterval> | undefined;
	#lastScreencastFrameAt = 0;
	#lastFrameSignature = "";
	#captureInFlight = false;
	#browserInputQueue: Promise<void> = Promise.resolve();
	#pendingMoveEvent: { x: number; y: number } | null = null;
	#activeXvfbProc: ChildProcess | undefined;
	#activeXvfbPageId: string | undefined;
	#activeXvfbInputProc: ChildProcess | undefined;
	#activeXvfbInputDisplay: string | undefined;
	#xvfbInputQueue: Promise<void> = Promise.resolve();
	#lastFrameByPage = new Map<
		string,
		{
			pageId: string;
			url: string;
			title: string;
			data: string;
			viewportWidth?: number;
			viewportHeight?: number;
			timestamp: number;
		}
	>();
	#activity: ProjectorActivityItem[] = [];
	#changes: ProjectorFileChange[] = [];
	#cursor: ProjectorAgentCursor = { state: "idle", label: "Idle", timestamp: Date.now() };
	#lastSelectedElement: ProjectorSelectedElement | null = null;
	#cwd = process.cwd();
	#sessionUnsubscribe: (() => void) | undefined;
	#boundSession: unknown;

	getAgentCursor(): ProjectorAgentCursor {
		return { ...this.#cursor };
	}

	setAgentCursor(update: Partial<ProjectorAgentCursor> & { state: ProjectorAgentActionState }): void {
		this.#cursor = {
			...update,
			state: update.state,
			timestamp: Date.now(),
		};
		this.#emit("projector_cursor", this.#cursor);
	}

	setCwd(cwd: string): void {
		this.#cwd = cwd;
	}

	subscribe(listener: ProjectorListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#emit(type: string, payload: unknown): void {
		for (const listener of this.#listeners) {
			try {
				listener(type, payload);
			} catch {}
		}
	}

	registerPage(id: string, label: string, page: Page, onClose?: () => void | Promise<void>): void {
		const entry: RegisteredSource = { kind: "browser", id, label, page, title: label, onClose };
		this.#pages.set(id, entry);
		if (!this.#selectedPageId) {
			this.#selectedPageId = id;
		}
		try {
			page.on("close", () => {
				this.unregisterPage(id);
			});
		} catch {}
		void page
			.title()
			.then(title => {
				if (title && this.#pages.get(id) === entry) {
					entry.title = title;
					this.#emit("projector_pages", this.getPagesState());
				}
			})
			.catch(() => {});
		this.#emit("projector_pages", this.getPagesState());
		if (this.#viewers.size > 0 && this.#selectedPageId === id) {
			void this.#ensureScreencast();
		}
	}

	registerXvfbDisplay(
		id: string,
		label: string,
		options: { display: string; width: number; height: number; fps?: number; select?: boolean },
	): void {
		const existing = this.#pages.get(id);
		const entry: RegisteredSource = {
			kind: "xvfb",
			id,
			label,
			display: options.display,
			width: options.width,
			height: options.height,
			fps: options.fps ?? 24,
			title: label,
		};
		this.#pages.set(id, entry);
		const isAlreadyStreamingSame =
			existing?.kind === "xvfb" &&
			this.#activeSourceId === id &&
			existing.display === entry.display &&
			existing.width === entry.width &&
			existing.height === entry.height &&
			existing.fps === entry.fps;
		if (!this.#selectedPageId || options.select) {
			this.#selectedPageId = id;
		}
		this.#emit("projector_pages", this.getPagesState());
		if (this.#viewers.size > 0 && this.#selectedPageId === id && !isAlreadyStreamingSame) {
			void this.#ensureScreencast();
		}
	}

	unregisterXvfbDisplay(id: string): void {
		this.unregisterPage(id);
	}

	unregisterPage(id: string): void {
		if (!this.#pages.delete(id)) return;
		this.#lastFrameByPage.delete(id);
		if (this.#activeSourceId === id || this.#activeCdpPageId === id || this.#activeXvfbPageId === id) {
			void this.#stopScreencast();
		}
		if (this.#selectedPageId === id) {
			this.#selectedPageId = this.#pages.keys().next().value;
		}
		this.#emit("projector_pages", this.getPagesState());
		if (this.#viewers.size > 0 && this.#selectedPageId) {
			void this.#ensureScreencast();
		}
	}

	listPages(): ProjectorPageSummary[] {
		return Array.from(this.#pages.values()).map(entry => {
			if (entry.kind === "xvfb") {
				return {
					id: entry.id,
					label: entry.label,
					url: `xvfb://${entry.display} (${entry.width}x${entry.height})`,
					title: entry.title,
				};
			}
			let url = "";
			try {
				url = entry.page.url();
			} catch {}
			return {
				id: entry.id,
				label: entry.label,
				url,
				title: entry.title,
			};
		});
	}

	getPagesState(): { pages: ProjectorPageSummary[]; selectedPageId: string | null; controlEnabled: boolean } {
		return {
			pages: this.listPages(),
			selectedPageId: this.#selectedPageId ?? null,
			controlEnabled: this.#controlEnabled,
		};
	}

	getActivity(): ProjectorActivityItem[] {
		return [...this.#activity];
	}

	getChanges(): ProjectorFileChange[] {
		return [...this.#changes];
	}

	getLastSelectedElement(): ProjectorSelectedElement | null {
		return this.#lastSelectedElement;
	}

	/**
	 * Inspect the DOM element at viewport coordinates `(x, y)` on the active browser page,
	 * emit `projector_element_selected`, and return structured annotation metadata.
	 */
	async inspectElementAt(x: number, y: number): Promise<ProjectorSelectedElement | null> {
		if (!this.#selectedPageId) return null;
		const target = this.#pages.get(this.#selectedPageId);
		if (!target || target.kind !== "browser") return null;

		try {
			const result = await target.page.evaluate((px: number, py: number) => {
				const doc = (globalThis as any).document;
				const win = (globalThis as any).window;
				if (!doc || typeof doc.elementFromPoint !== "function") return null;
				const el = doc.elementFromPoint(px, py);
				if (!el) return null;

				const buildSelector = (node: any): string => {
					if (node.id) return `#${String(node.id)}`;
					const parts: string[] = [];
					let cur = node;
					for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
						let seg = String(cur.tagName || "div").toLowerCase();
						if (cur.id) {
							parts.unshift(`#${String(cur.id)}`);
							break;
						}
						if (typeof cur.className === "string" && cur.className.trim()) {
							const cls = cur.className.trim().split(/\s+/).slice(0, 2).join(".");
							if (cls) seg += `.${cls}`;
						}
						parts.unshift(seg);
						cur = cur.parentElement;
					}
					return parts.join(" > ");
				};

				const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { x: px, y: py, width: 0, height: 0 };
				const cs = win && typeof win.getComputedStyle === "function" ? win.getComputedStyle(el) : null;
				const classList: string[] = typeof el.className === "string"
					? String(el.className).trim().split(/\s+/).filter(Boolean).slice(0, 8)
					: [];
				const styles: Record<string, string> = cs
					? {
							color: String(cs.color || ""),
							backgroundColor: String(cs.backgroundColor || ""),
							fontSize: String(cs.fontSize || ""),
							display: String(cs.display || ""),
							position: String(cs.position || ""),
						}
					: {};
				return {
					tag: String(el.tagName || "div").toLowerCase(),
					...(el.id ? { id: String(el.id) } : {}),
					classes: classList,
					selector: buildSelector(el),
					text: String(el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240),
					rect: {
						x: Number(rect.x) || 0,
						y: Number(rect.y) || 0,
						width: Number(rect.width) || 0,
						height: Number(rect.height) || 0,
					},
					styles,
					url: String(doc.location?.href || ""),
					pageTitle: String(doc.title || ""),
				};
			}, x, y);

			if (!result) return null;
			const selected: ProjectorSelectedElement = {
				...result,
				timestamp: Date.now(),
			};
			this.#lastSelectedElement = selected;
			this.#emit("projector_element_selected", {
				element: selected,
				annotation: formatElementAnnotationContext(selected),
			});
			return selected;
		} catch {
			return null;
		}
	}

	getViewerCount(): number {
		return this.#viewers.size;
	}

	async addViewer(viewerId: string): Promise<void> {
		const hadViewers = this.#viewers.size > 0;
		this.#viewers.add(viewerId);
		if (this.#pages.size === 0 && fs.existsSync("/tmp/.X99-lock")) {
			let width = 1600;
			let height = 900;
			try {
				const { stdout } = await execFileAsync("xdotool", ["getdisplaygeometry"], {
					env: { ...process.env, DISPLAY: ":99", WAYLAND_DISPLAY: "" },
					timeout: 1_500,
				});
				const m = /(\d+)\s+(\d+)/.exec(stdout);
				if (m) {
					width = Number(m[1]) || 1600;
					height = Number(m[2]) || 900;
				}
			} catch {}
			this.registerXvfbDisplay("xvfb:99", "Desktop App (Xvfb :99)", {
				display: ":99",
				width,
				height,
			});
		}
		if (!hadViewers) {
			await this.#ensureScreencast();
		}
	}

	async removeViewer(viewerId: string): Promise<void> {
		this.#viewers.delete(viewerId);
		if (this.#viewers.size === 0) {
			this.#controlEnabled = false;
			await this.#stopScreencast();
		}
	}

	async selectPage(pageId: string): Promise<void> {
		const target = this.#pages.get(pageId);
		if (!target) return;
		this.#selectedPageId = pageId;
		if (target.kind === "browser" && typeof target.page.bringToFront === "function") {
			await target.page.bringToFront().catch(() => {});
		}
		this.#emit("projector_pages", this.getPagesState());
		if (this.#viewers.size > 0) {
			await this.#ensureScreencast();
		}
	}

	async closePage(pageId: string): Promise<boolean> {
		const target = this.#pages.get(pageId);
		if (!target) return false;
		this.unregisterPage(pageId);
		if (target.kind === "browser") {
			if (target.onClose) {
				try {
					await target.onClose();
				} catch {}
			} else {
				try {
					const alreadyClosed = typeof target.page.isClosed === "function" ? target.page.isClosed() : false;
					if (!alreadyClosed && typeof target.page.close === "function") {
						await target.page.close();
					}
				} catch {}
			}
		}
		return true;
	}

	setControlMode(enabled: boolean): void {
		this.#controlEnabled = Boolean(enabled);
		this.#emit("projector_pages", this.getPagesState());
	}

	async dispatchInput(event: ProjectorInputEvent): Promise<void> {
		if (!this.#controlEnabled || !this.#selectedPageId) return;
		const target = this.#pages.get(this.#selectedPageId);
		if (!target) return;
		if (target.kind === "xvfb") {
			this.#enqueueXvfbInput(target, event);
			return;
		}
		// Coalesce high-frequency mousemove events so they never starve clicks/keystrokes
		if (event.kind === "move") {
			const hadPending = this.#pendingMoveEvent !== null;
			this.#pendingMoveEvent = { x: event.x, y: event.y };
			if (hadPending) return;
		}
		const targetPageId = this.#selectedPageId;
		this.#browserInputQueue = this.#browserInputQueue
			.then(async () => {
				if (!this.#controlEnabled) return;
				const currentTarget = this.#pages.get(targetPageId);
				if (!currentTarget || currentTarget.kind !== "browser" || currentTarget.page.isClosed()) return;
				const buttonOpt =
					"button" in event && event.button
						? {
								button: (event.button === 3 ? "right" : event.button === 2 ? "middle" : "left") as
									| "left"
									| "right"
									| "middle",
							}
						: undefined;
				try {
					if (event.kind === "move") {
						const latest = this.#pendingMoveEvent;
						this.#pendingMoveEvent = null;
						if (latest) {
							await currentTarget.page.mouse.move(latest.x, latest.y);
						}
						return;
					}
					if (event.kind === "click") {
						await currentTarget.page.bringToFront?.().catch(() => {});
						if (buttonOpt) await currentTarget.page.mouse.click(event.x, event.y, buttonOpt);
						else await currentTarget.page.mouse.click(event.x, event.y);
					} else if (event.kind === "mousedown") {
						await currentTarget.page.bringToFront?.().catch(() => {});
						await currentTarget.page.mouse.move(event.x, event.y);
						if (buttonOpt) await currentTarget.page.mouse.down(buttonOpt);
						else await currentTarget.page.mouse.down();
					} else if (event.kind === "mouseup") {
						await currentTarget.page.mouse.move(event.x, event.y);
						if (buttonOpt) await currentTarget.page.mouse.up(buttonOpt);
						else await currentTarget.page.mouse.up();
					} else if (event.kind === "wheel") {
						await currentTarget.page.mouse.wheel({ deltaX: event.deltaX, deltaY: event.deltaY });
					} else if (event.kind === "key") {
						const mods = (event.modifiers ?? []).filter(m => ["Control", "Alt", "Meta", "Shift"].includes(m));
						if (event.text && mods.length === 0) {
							await currentTarget.page.keyboard.type(event.text);
						} else if (event.key) {
							for (const m of mods) await currentTarget.page.keyboard.down(m as any);
							try {
								await currentTarget.page.keyboard.press(event.key as any);
							} finally {
								for (const m of [...mods].reverse()) await currentTarget.page.keyboard.up(m as any);
							}
						}
					}
					// Force a quick frame capture after interactive clicks/scrolls/keys so Take Control feels instant
					if (event.kind === "click" || event.kind === "mouseup" || event.kind === "wheel" || event.kind === "key") {
						setTimeout(() => {
							void this.#captureBrowserSnapshotNow(targetPageId, true);
						}, 75).unref?.();
					}
				} catch {}
			})
			.catch(() => {});
		await this.#browserInputQueue;
	}

	#ensureXvfbInputProc(display: string): ChildProcess | undefined {
		if (
			this.#activeXvfbInputProc &&
			this.#activeXvfbInputDisplay === display &&
			!this.#activeXvfbInputProc.killed &&
			this.#activeXvfbInputProc.exitCode === null &&
			this.#activeXvfbInputProc.stdin?.writable
		) {
			return this.#activeXvfbInputProc;
		}
		this.#stopXvfbInputProc();
		try {
			const proc = spawn("xdotool", ["-"], {
				env: { ...process.env, DISPLAY: display, WAYLAND_DISPLAY: "" },
				stdio: ["pipe", "ignore", "ignore"],
			});
			this.#activeXvfbInputProc = proc;
			this.#activeXvfbInputDisplay = display;
			proc.on("exit", () => {
				if (this.#activeXvfbInputProc === proc) {
					this.#activeXvfbInputProc = undefined;
					this.#activeXvfbInputDisplay = undefined;
				}
			});
			proc.on("error", () => {
				if (this.#activeXvfbInputProc === proc) {
					this.#activeXvfbInputProc = undefined;
					this.#activeXvfbInputDisplay = undefined;
				}
			});
			return proc;
		} catch {
			return undefined;
		}
	}

	#stopXvfbInputProc(): void {
		const proc = this.#activeXvfbInputProc;
		this.#activeXvfbInputProc = undefined;
		this.#activeXvfbInputDisplay = undefined;
		if (!proc) return;
		try {
			proc.stdin?.end();
			proc.kill("SIGTERM");
		} catch {}
	}

	#focusXvfbWindowUnderPointer(env: NodeJS.ProcessEnv): void {
		void execFileAsync(
			"sh",
			["-c", 'eval "$(xdotool getmouselocation --shell)" 2>/dev/null && [ -n "$WINDOW" ] && [ "$WINDOW" != "0" ] && xdotool windowfocus "$WINDOW" 2>/dev/null || true'],
			{ env, timeout: 1_500 },
		).catch(() => {});
	}

	#enqueueXvfbInput(
		source: Extract<RegisteredSource, { kind: "xvfb" }>,
		event: ProjectorInputEvent,
	): void {
		const env = { ...process.env, DISPLAY: source.display, WAYLAND_DISPLAY: "" };

		// Fast path: persistent `xdotool -` stdin pipe (<1ms, zero subprocess fork overhead)
		if (event.kind === "move") {
			const proc = this.#ensureXvfbInputProc(source.display);
			if (proc?.stdin?.writable) {
				proc.stdin.write(`mousemove ${Math.round(event.x)} ${Math.round(event.y)}\n`);
			}
			return;
		}
		if (event.kind === "click") {
			const proc = this.#ensureXvfbInputProc(source.display);
			if (proc?.stdin?.writable) {
				proc.stdin.write(`mousemove ${Math.round(event.x)} ${Math.round(event.y)} click ${event.button ?? 1}\n`);
			}
			this.#focusXvfbWindowUnderPointer(env);
			return;
		}
		if (event.kind === "mousedown") {
			const proc = this.#ensureXvfbInputProc(source.display);
			if (proc?.stdin?.writable) {
				proc.stdin.write(`mousemove ${Math.round(event.x)} ${Math.round(event.y)} mousedown ${event.button ?? 1}\n`);
			}
			this.#focusXvfbWindowUnderPointer(env);
			return;
		}
		if (event.kind === "mouseup") {
			const proc = this.#ensureXvfbInputProc(source.display);
			if (proc?.stdin?.writable) {
				proc.stdin.write(`mousemove ${Math.round(event.x)} ${Math.round(event.y)} mouseup ${event.button ?? 1}\n`);
			}
			return;
		}
		if (event.kind === "wheel") {
			const useVert = Math.abs(event.deltaY) >= Math.abs(event.deltaX);
			const primaryDelta = useVert ? event.deltaY : event.deltaX;
			if (primaryDelta === 0) return;
			const btn = useVert ? (primaryDelta < 0 ? "4" : "5") : primaryDelta < 0 ? "6" : "7";
			const repeat = Math.min(5, Math.max(1, Math.round(Math.abs(primaryDelta) / 40)));
			const proc = this.#ensureXvfbInputProc(source.display);
			if (proc?.stdin?.writable) {
				proc.stdin.write(`click --repeat ${repeat} ${btn}\n`);
			}
			return;
		}
		if (event.kind === "key") {
			const mods = (event.modifiers ?? []).filter(m => ["Control", "Alt", "Meta", "Shift"].includes(m));
			if (event.text && mods.length === 0) {
				const text = event.text;
				this.#xvfbInputQueue = this.#xvfbInputQueue
					.then(async () => {
						await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--", text], {
							env,
							timeout: 2_500,
						}).catch(() => {});
					})
					.catch(() => {});
				return;
			}
			if (event.key) {
				const chord = mapBrowserKeyToX11(event.key, mods);
				const proc = this.#ensureXvfbInputProc(source.display);
				if (proc?.stdin?.writable && /^[A-Za-z0-9_+]+$/.test(chord)) {
					proc.stdin.write(`key --clearmodifiers ${chord}\n`);
					return;
				}
				this.#xvfbInputQueue = this.#xvfbInputQueue
					.then(async () => {
						await execFileAsync("xdotool", ["key", "--clearmodifiers", chord], {
							env,
							timeout: 2_500,
						}).catch(() => {});
					})
					.catch(() => {});
			}
		}
	}

	bindSession(session: { subscribe?: (cb: (event: any) => void) => () => void } | undefined): void {
		if (!session?.subscribe || this.#boundSession === session) return;
		this.#sessionUnsubscribe?.();
		this.#boundSession = session;
		this.#sessionUnsubscribe = session.subscribe(event => {
			this.#handleSessionEvent(event);
		});
	}

	#pushActivity(item: ProjectorActivityItem): void {
		this.#activity.push(item);
		if (this.#activity.length > MAX_ACTIVITY_ITEMS) {
			this.#activity.splice(0, this.#activity.length - MAX_ACTIVITY_ITEMS);
		}
		this.#emit("projector_activity", { item, items: this.#activity });
	}

	#handleSessionEvent(event: any): void {
		if (!event || typeof event !== "object") return;
		const now = Date.now();
		if (event.type === "agent_start") {
			this.setAgentCursor({ state: "thinking", label: "Thinking..." });
			this.#pushActivity({ id: `agent-${now}`, kind: "agent", title: "Agent turn started", status: "running", timestamp: now });
		} else if (event.type === "agent_end") {
			this.setAgentCursor({ state: "done", label: "Done" });
			this.#pushActivity({ id: `agent-${now}`, kind: "agent", title: "Agent turn finished", status: "done", timestamp: now });
			void this.refreshChanges();
		} else if (event.type === "tool_execution_start") {
			const toolName = String(event.toolName ?? "tool");
			this.setAgentCursor({
				...inferAgentCursorFromTool(toolName, event.args),
				toolName,
			});
			this.#pushActivity({
				id: String(event.toolCallId ?? `tool-${now}`),
				kind: "tool",
				title: `Running ${toolName}`,
				detail: sanitizeArgs(toolName, event.args),
				status: "running",
				timestamp: now,
			});
		} else if (event.type === "tool_execution_end") {
			const toolName = String(event.toolName ?? "tool");
			const isError = Boolean(event.isError);
			this.setAgentCursor({
				state: "thinking",
				label: `${toolName} ${isError ? "failed" : "completed"}`,
				toolName,
			});
			this.#pushActivity({
				id: `${String(event.toolCallId ?? now)}-end`,
				kind: "tool",
				title: `${toolName} ${isError ? "failed" : "completed"}`,
				status: isError ? "error" : "done",
				timestamp: now,
			});
			if (FILE_MUTATING_TOOLS.has(toolName)) {
				void this.refreshChanges();
			}
		}
	}

	async refreshChanges(): Promise<ProjectorFileChange[]> {
		try {
			const { stdout } = await execFileAsync("git", ["status", "--short"], { cwd: this.#cwd, timeout: 4_000 });
			const lines = stdout
				.split("\n")
				.map(l => l.trimEnd())
				.filter(Boolean)
				.slice(0, 40);
			const next: ProjectorFileChange[] = [];
			for (const line of lines) {
				const status = line.slice(0, 2).trim() || "M";
				const filePath = line.slice(3).trim();
				if (!filePath) continue;
				let diff = "";
				try {
					const diffRes = await execFileAsync("git", ["diff", "--", filePath], {
						cwd: this.#cwd,
						timeout: 4_000,
						maxBuffer: MAX_DIFF_BYTES * 2,
					});
					diff = diffRes.stdout || "";
					if (!diff && status === "??") {
						diff = `[untracked file: ${filePath}]`;
					}
					if (diff.length > MAX_DIFF_BYTES) {
						diff = `${diff.slice(0, MAX_DIFF_BYTES)}\n... [truncated]`;
					}
				} catch {}
				next.push({ path: filePath, status, diff });
			}
			this.#changes = next;
			this.#emit("projector_changes", { files: next, cwd: this.#cwd });
			return next;
		} catch {
			return this.#changes;
		}
	}

	getLastFrame(pageId?: string): { pageId: string; url: string; title: string; data: string; timestamp: number } | undefined {
		const targetId = pageId ?? this.#selectedPageId;
		return targetId ? this.#lastFrameByPage.get(targetId) : undefined;
	}

	#emitBrowserFrame(
		targetId: string,
		entry: Extract<RegisteredSource, { kind: "browser" }>,
		base64Data: string,
		forceEmit = false,
	): void {
		const sig = `${base64Data.length}:${base64Data.slice(0, 64)}:${base64Data.slice(-64)}`;
		if (!forceEmit && sig === this.#lastFrameSignature) return;
		this.#lastFrameSignature = sig;
		let url = "";
		try {
			url = entry.page.url();
		} catch {}
		const vp = typeof entry.page.viewport === "function" ? entry.page.viewport() : null;
		const frame = {
			pageId: targetId,
			url,
			title: entry.title,
			data: base64Data,
			...(vp?.width && vp?.height ? { viewportWidth: vp.width, viewportHeight: vp.height } : {}),
			timestamp: Date.now(),
		};
		this.#lastFrameByPage.set(targetId, frame);
		this.#emit("projector_frame", frame);
	}

	async #captureBrowserSnapshotNow(targetId: string, forceEmit = false): Promise<void> {
		if (this.#captureInFlight) return;
		if (this.#viewers.size === 0 || this.#activeSourceId !== targetId) return;
		const cdp = this.#activeCdp;
		const entry = this.#pages.get(targetId);
		if (!cdp || !entry || entry.kind !== "browser") return;
		if (typeof entry.page.isClosed === "function" && entry.page.isClosed()) {
			this.unregisterPage(targetId);
			return;
		}
		this.#captureInFlight = true;
		try {
			const shot = (await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 65 })) as {
				data?: string;
			};
			if (shot?.data && this.#activeCdp === cdp) {
				this.#emitBrowserFrame(targetId, entry, shot.data, forceEmit);
			}
		} catch {
			// Ignore transient screenshot errors during navigation
		} finally {
			this.#captureInFlight = false;
		}
	}

	async #ensureScreencast(): Promise<void> {
		if (this.#viewers.size === 0 || !this.#selectedPageId) return;
		if (this.#activeSourceId === this.#selectedPageId && (this.#activeCdp || this.#activeXvfbProc)) return;
		await this.#stopScreencast();

		const targetId = this.#selectedPageId;
		const entry = this.#pages.get(targetId);
		if (!entry) return;

		if (entry.kind === "xvfb") {
			this.#startXvfbScreencast(targetId, entry);
			return;
		}

		try {
			if (entry.page.isClosed()) {
				this.unregisterPage(targetId);
				return;
			}
			const cdp = await entry.page.createCDPSession();
			this.#lastScreencastFrameAt = 0;
			this.#lastFrameSignature = "";
			const onFrame = (payload: { data: string; sessionId: number }) => {
				if (this.#activeCdp !== cdp) return;
				this.#lastScreencastFrameAt = Date.now();
				void cdp.send("Page.screencastFrameAck", { sessionId: payload.sessionId }).catch(() => {});
				this.#emitBrowserFrame(targetId, entry, payload.data, false);
			};
			cdp.on("Page.screencastFrame", onFrame);
			await cdp.send("Page.startScreencast", {
				format: "jpeg",
				quality: 75,
				maxWidth: 1920,
				maxHeight: 1080,
				everyNthFrame: 1,
			});
			this.#activeSourceId = targetId;
			this.#activeCdp = cdp;
			this.#activeCdpPageId = targetId;
			this.#activeFrameHandler = onFrame;

			// Refresh immediately whenever the main frame navigates (cross-origin navigations often stall Page.startScreencast)
			const onFrameNavigated = (frame: unknown) => {
				if (this.#activeCdp !== cdp) return;
				if (typeof entry.page.mainFrame === "function" && frame !== entry.page.mainFrame()) return;
				setTimeout(() => {
					void this.#captureBrowserSnapshotNow(targetId, true);
				}, 180).unref?.();
			};
			if (typeof entry.page.on === "function") {
				entry.page.on("framenavigated", onFrameNavigated);
				this.#activeNavCleanup = () => {
					try {
						entry.page.off?.("framenavigated", onFrameNavigated);
					} catch {}
				};
			}

			// Stall watchdog / fallback poller: in headless Chromium, Page.startScreencast often stops emitting
			// after the initial paint or navigation. Whenever CDP screencast is silent >= 600ms, capture a fresh
			// JPEG snapshot automatically (deduplicated so static pages send zero redundant frames).
			const poller = setInterval(() => {
				if (this.#activeCdp !== cdp || this.#viewers.size === 0) return;
				if (Date.now() - this.#lastScreencastFrameAt >= 600) {
					void this.#captureBrowserSnapshotNow(targetId, false);
				}
			}, 450);
			poller.unref?.();
			this.#framePollerTimer = poller;

			// Emit an immediate snapshot so static / already-loaded pages appear right away
			await this.#captureBrowserSnapshotNow(targetId, true);
		} catch {
			await this.#stopScreencast();
		}
	}

	#startXvfbScreencast(
		targetId: string,
		entry: Extract<RegisteredSource, { kind: "xvfb" }>,
	): void {
		const url = `xvfb://${entry.display} (${entry.width}x${entry.height})`;
		const proc = spawn(
			"ffmpeg",
			[
				"-loglevel",
				"error",
				"-fflags",
				"nobuffer",
				"-flags",
				"low_delay",
				"-f",
				"x11grab",
				"-draw_mouse",
				"1",
				"-framerate",
				String(entry.fps),
				"-video_size",
				`${entry.width}x${entry.height}`,
				"-i",
				`${entry.display}.0+0,0`,
				"-c:v",
				"mjpeg",
				"-q:v",
				"7",
				"-f",
				"image2pipe",
				"pipe:1",
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		this.#activeSourceId = targetId;
		this.#activeXvfbProc = proc;
		this.#activeXvfbPageId = targetId;

		let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
		proc.stdout?.on("data", (chunk: Buffer) => {
			if (this.#activeXvfbProc !== proc) return;
			const combined = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
			const { frames, remainder } = extractJpegFrames(combined);
			pending = remainder;
			if (frames.length === 0) return;
			const latest = frames[frames.length - 1]!;
			const frame = {
				pageId: targetId,
				url,
				title: entry.title,
				data: latest.toString("base64"),
				timestamp: Date.now(),
			};
			this.#lastFrameByPage.set(targetId, frame);
			this.#emit("projector_frame", frame);
		});
		proc.on("error", () => {
			if (this.#activeXvfbProc === proc) {
				this.#activeXvfbProc = undefined;
				this.#activeXvfbPageId = undefined;
				if (this.#activeSourceId === targetId) this.#activeSourceId = undefined;
			}
		});
		proc.on("exit", () => {
			if (this.#activeXvfbProc === proc) {
				this.#activeXvfbProc = undefined;
				this.#activeXvfbPageId = undefined;
				if (this.#activeSourceId === targetId) this.#activeSourceId = undefined;
			}
		});
	}

	async #stopScreencast(): Promise<void> {
		this.#activeSourceId = undefined;
		if (this.#framePollerTimer) {
			clearInterval(this.#framePollerTimer);
			this.#framePollerTimer = undefined;
		}
		if (this.#activeNavCleanup) {
			this.#activeNavCleanup();
			this.#activeNavCleanup = undefined;
		}
		this.#lastFrameSignature = "";
		this.#captureInFlight = false;
		const xvfbProc = this.#activeXvfbProc;
		this.#activeXvfbProc = undefined;
		this.#activeXvfbPageId = undefined;
		if (xvfbProc) {
			try {
				xvfbProc.kill("SIGTERM");
			} catch {}
		}
		this.#stopXvfbInputProc();

		const cdp = this.#activeCdp;
		const handler = this.#activeFrameHandler;
		this.#activeCdp = undefined;
		this.#activeCdpPageId = undefined;
		this.#activeFrameHandler = undefined;
		if (!cdp) return;
		try {
			if (handler) {
				cdp.off("Page.screencastFrame", handler);
			}
			await cdp.send("Page.stopScreencast");
		} catch {}
		try {
			await cdp.detach();
		} catch {}
	}
}
