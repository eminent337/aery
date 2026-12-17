/**
 * Grounding backends: OmniParser V2 and AT-SPI2 accessibility tree.
 *
 * Speaks the real `omnitool/omniparserserver` protocol:
 *   POST <url>/parse/  {"base64_image": "<png base64>"}
 *     -> {"som_image_base64": ..., "parsed_content_list": [...], "latency": s}
 *   GET  <url>/probe/  -> {"message": "Omniparser API ready"}
 *
 * Two details of that protocol drive this whole file, and both were wrong in
 * a naive first pass:
 *
 * 1. COORDINATES ARE 0..1 RATIOS, NOT PIXELS. `get_som_labeled_img` is called
 *    with `output_coord_in_ratio=True`, so every `bbox` is `[x1/W, y1/H,
 *    x2/W, y2/H]`. tesseract boxes are pixel-space, so these MUST be scaled by
 *    the frame's own dimensions before they reach `OcrWordBox` — otherwise
 *    every click lands in the top-left pixel corner.
 * 2. THE PAYLOAD IS BASE64, NOT A PATH. `file://` URLs would only work for a
 *    server sharing our filesystem.
 *
 * The result carries both `text` (OmniParser's own EasyOCR pass, box+content)
 * and `icon` (YOLOv9 detector + Florence caption) elements, so this backend
 * can serve the whole read as well as the click targets.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { type Settings, Settings as SettingsClass } from "../config/settings";
import { detectUiRegionsFromPng } from "../desktop/local-icon-detector";
import { type OcrFrameResult, type OcrWordBox, ocrFrame } from "./screen-ocr";

/** One element of OmniParser's `parsed_content_list`. */
export interface OmniParserElement {
	/** "text" (OCR'd label) or "icon" (detected widget). */
	type?: "text" | "icon";
	/** [x1, y1, x2, y2] as 0..1 RATIOS of the frame width/height. */
	bbox?: number[];
	/** True when the element is judged interactable. */
	interactivity?: boolean;
	/** OCR string for text elements, Florence caption for icons. */
	content?: string | null;
	/** Upstream provenance, e.g. "box_ocr_content_ocr". */
	source?: string;
}

/** Confidence for boxes OmniParser does not score. */
const UNSCORED_CONFIDENCE = 0.85;

/**
 * Resolve the grounding backend for a frame and run it.
 *
 * - `"tesseract"` (default): `ocrFrame(imgPath, opts)` verbatim, unchanged.
 * - `"omniparser"`: POSTs the frame to the OmniParser server. Any transport
 *   error, non-2xx, malformed body, timeout, OR an empty element list falls
 *   back to tesseract — the reading is never lost to an optional backend.
 */
export async function groundingFrame(
	imgPath: string,
	// Optional so call sites with no settings handle (desktop-control reads no
	// settings today) keep working; falls back to the process singleton.
	settings?: Settings,
	opts: { lang?: string; timeoutMs?: number } = {},
): Promise<OcrFrameResult> {
	let backend: string;
	let serverUrl: string | undefined = "";
	let timeoutMs = 30_000;
	try {
		const s = settings ?? SettingsClass.instance;
		backend = String(s.get("tools.grounding.backend" as any) ?? "tesseract");
		serverUrl = s.get("tools.grounding.omniparser.serverUrl" as any) as string | undefined;
		timeoutMs = opts.timeoutMs ?? Number(s.get("tools.grounding.omniparser.timeoutMs" as any) ?? 30_000);
	} catch {
		// Settings not initialized (e.g. an early tool call). Tesseract is the
		// proven path, so an unavailable singleton must not change behavior.
		return ocrFrame(imgPath, opts);
	}
	if (backend === "omniparser") {
		const attempt = await runOmniParser(imgPath, serverUrl, timeoutMs);
		if (attempt) return attempt;
	}
	if (backend === "local_ui") {
		try {
			const png = await readFile(imgPath);
			const words = detectUiRegionsFromPng(png);
			if (words.length > 0) {
				return {
					text: words.map(w => w.text).join(" "),
					words,
					mode: "native",
					ms: 0,
				};
			}
		} catch {
			// Fall back to tesseract
		}
	}
	return ocrFrame(imgPath, opts);
}

/**
 * Query an OmniParser server for interactable boxes.
 * Returns null on any failure so the caller can fall back to tesseract.
 */
async function runOmniParser(
	imgPath: string,
	serverUrl: string | undefined,
	timeoutMs: number,
): Promise<OcrFrameResult | null> {
	try {
		const t0 = Date.now();
		const png = await readFile(imgPath);
		// Match the reference client: send a bare base64 string, no data: prefix.
		const base64Image = png.toString("base64");
		if (!serverUrl) return null;
		const res = await fetch(`${serverUrl.replace(/\/+$/, "")}/parse/`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ base64_image: base64Image }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as {
			parsed_content_list?: OmniParserElement[];
			latency?: number;
		};
		const elements = data.parsed_content_list;
		if (!Array.isArray(elements) || elements.length === 0) return null;

		// Ratio coords -> frame pixels. Dimension probing is best-effort: if it
		// fails we cannot scale correctly, and a silently-unscaled box is worse
		// than no box, so fall back rather than hand back garbage.
		const dims = await pngDims(png);
		if (!dims) return null;
		const words = elements.map(el => toWordBox(el, dims)).filter((w): w is OcrWordBox => w !== null);
		if (words.length === 0) return null;

		return {
			// Reading built in OmniParser's own order so element IDs stay stable
			// with what the annotated overlay shows the model.
			text: words.map(w => w.text).join("\n"),
			mode: "native",
			ms: Date.now() - t0,
			words,
		};
	} catch {
		return null;
	}
}

/** Read width/height straight from the PNG IHDR chunk — no `identify` fork. */
export async function pngDims(png: Buffer): Promise<[number, number] | null> {
	// 8-byte signature, then an IHDR chunk whose first 8 bytes are length+type.
	if (png.length < 24) return null;
	if (png.readUInt32BE(0) !== 0x89504e47) return null;
	if (png.toString("ascii", 12, 16) !== "IHDR") return null;
	const w = png.readUInt32BE(16);
	const h = png.readUInt32BE(20);
	return w > 0 && h > 0 ? [w, h] : null;
}

/**
 * Convert one OmniParser element into a click-target box, or null when it
 * cannot be used. Elements are dropped when the box is missing, not four
 * numbers, or degenerate (zero/negative area) — a zero-area box is not
 * clickable and would hand the model an un-clickable target.
 *
 * Ratio coords are multiplied by the frame's pixel dimensions so the result
 * lands in the same pixel space as tesseract's TSV boxes; every caller
 * downstream (crop folding, click dispatch) assumes pixel space.
 */
export function toWordBox(el: OmniParserElement, dims: [number, number]): OcrWordBox | null {
	const bbox = el.bbox;
	if (!bbox || bbox.length !== 4) return null;
	const [rx1, ry1, rx2, ry2] = bbox;
	if (![rx1, ry1, rx2, ry2].every(n => Number.isFinite(n))) return null;
	const x1 = Math.max(0, Math.round(rx1 * dims[0]));
	const y1 = Math.max(0, Math.round(ry1 * dims[1]));
	const x2 = Math.min(dims[0], Math.round(rx2 * dims[0]));
	const y2 = Math.min(dims[1], Math.round(ry2 * dims[1]));
	const w = x2 - x1;
	const h = y2 - y1;
	if (w <= 0 || h <= 0) return null;
	const content = el.content?.trim() ?? "";
	return {
		text: content || (el.type === "icon" ? "icon" : "text"),
		x: x1,
		y: y1,
		w,
		h,
		// OmniParser publishes no per-box score over HTTP; this reflects
		// "detected, plausible" and stays inside the 0..1 range
		// normalizeOcrConfidence expects.
		confidence: UNSCORED_CONFIDENCE,
		kind: el.type === "icon" ? "icon" : "text",
		caption: content || undefined,
		source: "omniparser",
	};
}

// ── AT-SPI2 accessibility tree grounding ─────────────────────────────
//
// Queries the Linux accessibility bus for interactive elements in a window.
// Returns OcrWordBox[] in frame-px space so they merge seamlessly with OCR.
//
// Coordinate flow:
//   atspi-elements.py returns WINDOW_COORDS (relative to window top-left)
//   + Hyprland IPC gives window screen position (win.at)
//   = screen-absolute coords
//   ÷ frame scale factor
//   = frame-px coords (same space as tesseract boxes)

/** JSON shape returned by atspi-elements.py per element. */
interface AtspiElement {
	name: string;
	role: string;
	x: number;
	y: number;
	w: number;
	h: number;
	states: string[];
	actions: string[];
}

interface AtspiWindow {
	window: string;
	elements: AtspiElement[];
}

interface AtspiApp {
	app: string;
	pid: number;
	windows: AtspiWindow[];
}

/** Path to the AT-SPI2 helper script, co-located with this file. */
const ATSPI_SCRIPT = path.join(import.meta.dirname ?? "", "atspi-elements.py");

/**
 * GTK and Qt report unmapped widgets at INT32_MIN rather than omitting them.
 * Any coordinate at or below this is "no real position", never a click target.
 */
const ATSPI_COORD_SENTINEL = -2147483648;

/**
 * Query AT-SPI2 for interactive elements belonging to a window.
 *
 * @param pid         Process ID of the target application
 * @param winAt       Window top-left in screen-absolute px (from Hyprland IPC)
 * @param frameDims   [width, height] of the downscaled frame the click targets
 *                    will be resolved against
 * @param screenDims  [width, height] of the physical screen
 * @param timeoutMs   Hard timeout for the helper process (default 3000)
 * @param envOverride Session/runtime variables for the helper. The headless
 *                    path passes its PRIVATE bus here so the query talks to
 *                    the app in :99 and never to the user's live session.
 * @returns           Word boxes in frame-px space, or empty array on failure
 */
export async function queryAtspiElements(
	pid: number,
	winAt: [number, number],
	frameDims: [number, number],
	screenDims: [number, number],
	timeoutMs = 3000,
	envOverride?: NodeJS.ProcessEnv,
): Promise<OcrWordBox[]> {
	try {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		// The Atspi GObject binding opens its own at-spi2-*/socket, which does
		// not exist on most setups and makes the child block instead of fail.
		// The helper resolves the real address itself, but pass through the
		// session/runtime vars it needs to find the a11y bus in the first place.
		const child = execFile(
			"python3",
			[ATSPI_SCRIPT, `--pid=${pid}`],
			{
				timeout: timeoutMs,
				maxBuffer: 512 * 1024,
				env: {
					...process.env,
					DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? "",
					XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "/run/user/1000",
					NO_AT_BRIDGE: "0",
					PYTHONUNBUFFERED: "1",
					...envOverride,
				},
			},
			(err, out) => {
				if (err) reject(err);
				else resolve(out);
			},
		);
		// Hard kill if the child outlives the timeout (GObject can block signals)
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("atspi timeout"));
		}, timeoutMs + 500);
		child.on("exit", () => clearTimeout(timer));
		const stdout = await promise;

		const apps: AtspiApp[] = JSON.parse(stdout);
		return atspiBoxesToWordBoxes(apps, winAt, frameDims, screenDims);
	} catch {
		// AT-SPI2 is best-effort — OCR always works as the baseline
		return [];
	}
}

/**
 * Convert raw helper output into frame-space click-target boxes.
 *
 * Pure and exported so the coordinate math can be tested without a live
 * accessibility bus: window-relative + window position -> screen-absolute,
 * then scaled into the (possibly downscaled) reading frame and clipped.
 */
export function atspiBoxesToWordBoxes(
	apps: AtspiApp[],
	winAt: [number, number],
	frameDims: [number, number],
	screenDims: [number, number],
): OcrWordBox[] {
	if (!Array.isArray(apps) || apps.length === 0) return [];

	// Scale factors: screen-absolute → frame-px
	const scaleX = frameDims[0] / screenDims[0];
	const scaleY = frameDims[1] / screenDims[1];
	if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY) || scaleX <= 0 || scaleY <= 0) {
		return [];
	}

	const boxes: OcrWordBox[] = [];
	for (const app of apps) {
		for (const win of app.windows ?? []) {
			for (const el of win.elements ?? []) {
				if (el.w <= 0 || el.h <= 0) continue;
				if (!el.name && !el.role) continue;
				// GTK reports unmapped widgets at INT32_MIN. Treat that as
				// unusable geometry rather than a real off-screen position.
				if (el.x <= ATSPI_COORD_SENTINEL || el.y <= ATSPI_COORD_SENTINEL) continue;

				// WINDOW_COORDS + window position → screen-absolute
				const absX = el.x + winAt[0];
				const absY = el.y + winAt[1];

				// Screen-absolute → frame-px
				const fx = Math.round(absX * scaleX);
				const fy = Math.round(absY * scaleY);
				const fw = Math.round(el.w * scaleX);
				const fh = Math.round(el.h * scaleY);

				if (fx < 0 || fy < 0 || fw <= 0 || fh <= 0) continue;
				if (fx >= frameDims[0] || fy >= frameDims[1]) continue;

				boxes.push({
					text: el.name || el.role,
					x: fx,
					y: fy,
					w: Math.min(fw, frameDims[0] - fx),
					h: Math.min(fh, frameDims[1] - fy),
					// AT-SPI2 bounds are exact (from the UI toolkit), not estimated
					confidence: 0.98,
					kind: "text",
					source: "atspi",
				});
			}
		}
	}
	return boxes;
}

/**
 * Query accessibility elements for a focused window and merge them into an
 * existing vision reading.
 *
 * Everything here is best-effort: a disabled setting, a window with no pid, a
 * missing accessibility bus, or a wedged peer all resolve to "vision only",
 * which is the path that worked before this existed. It never throws and never
 * blocks for longer than `timeoutMs`.
 */
export async function groundWindowWithAtspi(
	vision: OcrWordBox[],
	window: { pid?: number; at: [number, number]; size: [number, number] } | null | undefined,
	frame:
		| { atX?: number; atY?: number; scaledW: number; scaledH: number; physW: number; physH: number }
		| null
		| undefined,
	settings?: Settings,
	envOverride?: NodeJS.ProcessEnv,
): Promise<OcrWordBox[]> {
	try {
		if (!window?.pid || !frame) return vision;
		// A window frame's physical extent is the window itself, so its size
		// doubles as the coordinate space AT-SPI's WINDOW_COORDS live in.
		if (window.size[0] <= 0 || window.size[1] <= 0) return vision;
		if (frame.physW <= 0 || frame.physH <= 0) return vision;

		const s = settings ?? SettingsClass.instance;
		if (!s.get("tools.grounding.atspi.enabled" as any)) return vision;
		const timeoutMs = Number(s.get("tools.grounding.atspi.timeoutMs" as any) ?? 3000);

		// AT-SPI hands back WINDOW-relative pixels, so the conversion has to
		// place the window inside the captured frame before scaling. For a
		// window capture the frame origin IS the window origin, so this is zero
		// and the scale is just the capture's own downscale; for a fullscreen
		// capture it is the window's real position.
		const winAt: [number, number] = [window.at[0] - (frame.atX ?? 0), window.at[1] - (frame.atY ?? 0)];

		const boxes = await queryAtspiElements(
			window.pid,
			winAt,
			[frame.scaledW, frame.scaledH],
			// The scale divisor has to be the frame's PHYSICAL extent, not the
			// monitor size: using the monitor here would double-scale every
			// window capture, because a window frame's physical extent is the
			// window.
			[frame.physW, frame.physH],
			timeoutMs,
			envOverride,
		);
		return mergeGroundingBoxes(vision, boxes);
	} catch {
		// Settings unavailable, helper missing, anything at all — OCR stands.
		return vision;
	}
}

/**
 * Merge accessibility boxes with vision boxes, exact bounds winning.
 *
 * AT-SPI2 coordinates come from the UI toolkit itself, so where an
 * accessibility box covers an OCR box we drop the OCR estimate rather than
 * keeping both: a duplicate at nearly the same place wastes a click-target slot
 * and makes the model choose between a right answer and an approximate one.
 *
 * Overlap is tested on the OCR box's centre, so a large label that merely
 * brushes an element still contributes its own words elsewhere.
 */
export function mergeGroundingBoxes(vision: OcrWordBox[], atspi: OcrWordBox[]): OcrWordBox[] {
	if (atspi.length === 0) return vision;
	if (vision.length === 0) return atspi;

	// A couple of px of slack absorbs sub-pixel rounding at the frame edges.
	const pad = 2;
	const covers = (cx: number, cy: number, box: OcrWordBox): boolean => {
		return cx >= box.x - pad && cx <= box.x + box.w + pad && cy >= box.y - pad && cy <= box.y + box.h + pad;
	};

	const kept = vision.filter(b => {
		const cx = b.x + b.w / 2;
		const cy = b.y + b.h / 2;
		return !atspi.some(a => covers(cx, cy, a));
	});
	return [...atspi, ...kept];
}

// Re-export for convenience in callers that only need the types.
export type { OcrFrameResult, OcrWordBox };
