/**
 * Set-of-Mark (SoM) Visual Grounding & Compressed UI Tree for Linux Desktop Control.
 *
 * Inspired by OpenPhoneUse (MarkLayout + TreeCompressor + stabilityHash) and CUA
 * (Wayland window-origin + AT-SPI coordinate reconstruction + focus verification):
 * - Collects visible interactive UI elements via AT-SPI2 + Hyprland geometry + OCR fallback.
 * - Compresses them into a compact numbered list: `[1] button "Send" clickable (540, 180)`.
 * - Places non-overlapping corner badges `[1]..[N]` via pure geometry (`placeMarks`).
 * - Paints the badges directly onto an in-memory JPEG frame via Pillow (`paintSetOfMarkJpeg`).
 * - Provides digit-invariant structural hashing (`computeSomStabilityHash`) for smart settling.
 */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { encodeJpegBuffer, probePngDimensions } from "../tools/screen-buffer";
import { parseTsvWordBoxes, runTessTsvBuffer } from "../tools/screen-ocr";

const execFileAsync = promisify(execFile);

export interface RectBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export interface RawUiElement {
	role: string;
	label: string;
	box: RectBox;
	clickable?: boolean;
	editable?: boolean;
	scrollable?: boolean;
	focused?: boolean;
	source: "atspi" | "ocr";
}

export interface SomElement {
	index: number;
	role: string;
	label: string;
	box: RectBox;
	centerX: number;
	centerY: number;
	/** 0..1000 normalized screen X */
	normX: number;
	/** 0..1000 normalized screen Y */
	normY: number;
	clickable: boolean;
	editable: boolean;
	scrollable: boolean;
	focused: boolean;
	source: "atspi" | "ocr";
}

export interface PlacedMarkTag {
	index: number;
	label: string;
	box: RectBox;
	tag: RectBox;
	pad: number;
}

export interface ActiveWindowSnapshot {
	address: string;
	title: string;
	class: string;
	atX: number;
	atY: number;
	width: number;
	height: number;
	displayWidth: number;
	displayHeight: number;
}

export interface CompressedSomScreen {
	text: string;
	elements: Map<number, SomElement>;
	ordered: SomElement[];
	displayWidth: number;
	displayHeight: number;
	activeWindow?: ActiveWindowSnapshot;
	stabilityHash: number;
}

export function boxesOverlap(a: RectBox, b: RectBox): boolean {
	return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

export function clipBox(box: RectBox, width: number, height: number): RectBox {
	const left = Math.max(0, Math.min(width, box.left));
	const top = Math.max(0, Math.min(height, box.top));
	const right = Math.max(left, Math.min(width, box.right));
	const bottom = Math.max(top, Math.min(height, box.bottom));
	return { left, top, right, bottom };
}

/**
 * Pure-geometry Set-of-Mark corner badge placement (ported from OpenPhoneUse MarkLayout).
 * Tests 5 corners per element box and picks the first corner that overlaps no previously placed tag.
 */
export function placeMarks(
	elements: readonly SomElement[],
	displayWidth: number,
	displayHeight: number,
	imageWidth: number,
	imageHeight: number,
	maxTags = 100,
): PlacedMarkTag[] {
	if (displayWidth <= 0 || displayHeight <= 0 || imageWidth <= 0 || imageHeight <= 0) return [];
	const scaleX = imageWidth / displayWidth;
	const scaleY = imageHeight / displayHeight;
	const fontSize = Math.max(11, Math.min(24, Math.round(Math.max(imageWidth, imageHeight) / 65)));
	const pad = Math.max(2, Math.round(fontSize / 5));
	const tagH = fontSize + 2 * pad;
	const placed: PlacedMarkTag[] = [];

	for (const el of elements.slice(0, maxTags)) {
		const box: RectBox = {
			left: Math.max(0, Math.min(imageWidth, el.box.left * scaleX)),
			top: Math.max(0, Math.min(imageHeight, el.box.top * scaleY)),
			right: Math.max(0, Math.min(imageWidth, el.box.right * scaleX)),
			bottom: Math.max(0, Math.min(imageHeight, el.box.bottom * scaleY)),
		};
		if (box.right - box.left < 2 || box.bottom - box.top < 2) continue;

		const label = String(el.index);
		const approxCharW = fontSize * 0.65;
		const tagW = Math.ceil(label.length * approxCharW) + 2 * pad;

		const candidateOrigins: Array<[number, number]> = [
			[box.left, box.top],
			[box.right - tagW, box.top],
			[box.left, box.bottom - tagH],
			[box.right - tagW, box.bottom - tagH],
			[box.left, box.top - tagH],
		];

		const candidates: RectBox[] = candidateOrigins.map(([x, y]) => {
			const l = Math.max(0, Math.min(imageWidth - tagW, x));
			const t = Math.max(0, Math.min(imageHeight - tagH, y));
			return { left: l, top: t, right: l + tagW, bottom: t + tagH };
		});

		const chosen = candidates.find(c => placed.every(p => !boxesOverlap(p.tag, c))) ?? candidates[0]!;
		placed.push({ index: el.index, label, box, tag: chosen, pad });
	}

	return placed;
}

/** Digit-invariant structural hash so ticking clocks/counters do not break stability checks. */
export function computeSomStabilityHash(elements: readonly SomElement[], windowTitle = ""): number {
	let h = 2166136261;
	const mix = (str: string) => {
		for (let i = 0; i < str.length; i++) {
			h ^= str.charCodeAt(i);
			h = Math.imul(h, 16777619);
		}
	};
	mix(windowTitle.replace(/\d+/g, "0"));
	for (const el of elements) {
		mix(el.role);
		mix(el.label.replace(/\d+/g, "0").slice(0, 40));
		h ^= (el.clickable ? 1 : 0) | (el.editable ? 2 : 0) | (el.focused ? 4 : 0);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

/**
 * Compress raw AT-SPI + OCR elements into a clean, deduplicated numbered list with 0..1000 coords.
 */
export function compressUiElements(
	raw: readonly RawUiElement[],
	displayWidth: number,
	displayHeight: number,
	activeWindow?: ActiveWindowSnapshot,
	maxElements = 80,
): CompressedSomScreen {
	const kept: SomElement[] = [];
	const elements = new Map<number, SomElement>();

	// Prefer AT-SPI elements first, then OCR elements that do not heavily overlap existing centers
	const sorted = [...raw].sort((a, b) => {
		if (a.source !== b.source) return a.source === "atspi" ? -1 : 1;
		if (Math.abs(a.box.top - b.box.top) > 12) return a.box.top - b.box.top;
		return a.box.left - b.box.left;
	});

	for (const item of sorted) {
		if (kept.length >= maxElements) break;
		const clipped = clipBox(item.box, displayWidth, displayHeight);
		const w = clipped.right - clipped.left;
		const h = clipped.bottom - clipped.top;
		if (w < 6 || h < 6) continue;
		// Skip giant full-screen container boxes
		if (w > displayWidth * 0.92 && h > displayHeight * 0.92) continue;

		const label = item.label.replace(/\s+/g, " ").trim().slice(0, 72);
		const role = (item.role || "element").toLowerCase();
		if (!label && !item.editable && !item.clickable) continue;

		const centerX = Math.round((clipped.left + clipped.right) / 2);
		const centerY = Math.round((clipped.top + clipped.bottom) / 2);

		// Deduplicate near-identical centers (within 14px)
		const duplicate = kept.some(k => Math.abs(k.centerX - centerX) <= 14 && Math.abs(k.centerY - centerY) <= 14);
		if (duplicate) continue;

		const index = kept.length + 1;
		const som: SomElement = {
			index,
			role,
			label,
			box: clipped,
			centerX,
			centerY,
			normX: Math.max(0, Math.min(1000, Math.round((centerX / displayWidth) * 1000))),
			normY: Math.max(0, Math.min(1000, Math.round((centerY / displayHeight) * 1000))),
			clickable: item.clickable ?? true,
			editable: item.editable ?? false,
			scrollable: item.scrollable ?? false,
			focused: item.focused ?? false,
			source: item.source,
		};
		kept.push(som);
		elements.set(index, som);
	}

	const headerWindow = activeWindow ? `${activeWindow.title || activeWindow.class} (${activeWindow.class})` : "desktop";
	const lines: string[] = [
		`window: ${headerWindow} | screen ${displayWidth}x${displayHeight} | marks: ${kept.length}`,
	];
	for (const el of kept) {
		const flags: string[] = [];
		if (el.clickable) flags.push("clickable");
		if (el.editable) flags.push("editable");
		if (el.scrollable) flags.push("scrollable");
		if (el.focused) flags.push("focused");
		lines.push(
			`[${el.index}] ${el.role} "${el.label}"${flags.length ? ` ${flags.join(" ")}` : ""} (${el.normX},${el.normY})`,
		);
	}

	const stabilityHash = computeSomStabilityHash(kept, activeWindow?.title ?? "");
	return {
		text: lines.join("\n"),
		elements,
		ordered: kept,
		displayWidth,
		displayHeight,
		activeWindow,
		stabilityHash,
	};
}

/** Query Hyprland active window + primary monitor geometry (authoritative on Wayland/Hyprland). */
export async function getHyprlandActiveWindow(): Promise<ActiveWindowSnapshot | undefined> {
	try {
		const [winRes, monRes] = await Promise.all([
			execFileAsync("hyprctl", ["activewindow", "-j"], { timeout: 1500 }),
			execFileAsync("hyprctl", ["monitors", "-j"], { timeout: 1500 }),
		]);
		const win = JSON.parse(winRes.stdout || "{}") as {
			address?: string;
			title?: string;
			class?: string;
			at?: [number, number];
			size?: [number, number];
		};
		const mons = JSON.parse(monRes.stdout || "[]") as Array<{
			width?: number;
			height?: number;
			focused?: boolean;
		}>;
		const mon = mons.find(m => m.focused) ?? mons[0];
		const displayWidth = mon?.width && mon.width > 0 ? mon.width : 1920;
		const displayHeight = mon?.height && mon.height > 0 ? mon.height : 1080;
		if (!win.address) {
			return {
				address: "",
				title: "desktop",
				class: "desktop",
				atX: 0,
				atY: 0,
				width: displayWidth,
				height: displayHeight,
				displayWidth,
				displayHeight,
			};
		}
		return {
			address: win.address,
			title: win.title ?? "",
			class: win.class ?? "",
			atX: win.at?.[0] ?? 0,
			atY: win.at?.[1] ?? 0,
			width: win.size?.[0] ?? displayWidth,
			height: win.size?.[1] ?? displayHeight,
			displayWidth,
			displayHeight,
		};
	} catch {
		return undefined;
	}
}

const ATSPI_COLLECT_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
except Exception:
    print("[]")
    sys.exit(0)

win_x = int(sys.argv[1]) if len(sys.argv) > 1 else 0
win_y = int(sys.argv[2]) if len(sys.argv) > 2 else 0
disp_w = int(sys.argv[3]) if len(sys.argv) > 3 else 1920
disp_h = int(sys.argv[4]) if len(sys.argv) > 4 else 1080

INTERACTIVE_ROLES = {
    'push button', 'toggle button', 'menu item', 'check menu item', 'radio menu item',
    'link', 'page tab', 'text', 'entry', 'password text', 'combo box', 'check box',
    'radio button', 'spin button', 'slider', 'list item', 'tree item', 'icon',
    'menu', 'tool bar', 'button', 'document web'
}
EDITABLE_ROLES = {'text', 'entry', 'password text', 'combo box', 'spin button'}

out = []
desktop = Atspi.get_desktop(0)
if not desktop:
    print("[]")
    sys.exit(0)

def walk(node, depth=0):
    if depth > 14 or len(out) >= 120 or not node:
        return
    try:
        states = node.get_state_set()
        if states and (not states.contains(Atspi.StateType.VISIBLE) or not states.contains(Atspi.StateType.SHOWING)):
            return
        role = (node.get_role_name() or '').lower()
        name = (node.get_name() or '').strip()
        is_interactive = role in INTERACTIVE_ROLES or (states and (states.contains(Atspi.StateType.FOCUSABLE) or states.contains(Atspi.StateType.EDITABLE)))
        if is_interactive and (name or role in EDITABLE_ROLES):
            comp = node.get_component_iface()
            if comp:
                ext = comp.get_extents(Atspi.CoordType.SCREEN)
                x, y, w, h = ext.x, ext.y, ext.width, ext.height
                if w > 4 and h > 4:
                    # Wayland AT-SPI fallback: if coords look window-relative near (0,0) while window is offset
                    if x == 0 and y == 0 and (win_x > 0 or win_y > 0):
                        wext = comp.get_extents(Atspi.CoordType.WINDOW)
                        if wext.width > 4 and wext.height > 4:
                            x, y, w, h = wext.x + win_x, wext.y + win_y, wext.width, wext.height
                    if x < disp_w and y < disp_h and x + w > 0 and y + h > 0:
                        out.append({
                            'role': role.replace(' ', '_'),
                            'label': name[:80],
                            'box': {'left': x, 'top': y, 'right': x + w, 'bottom': y + h},
                            'clickable': True,
                            'editable': role in EDITABLE_ROLES or bool(states and states.contains(Atspi.StateType.EDITABLE)),
                            'focused': bool(states and states.contains(Atspi.StateType.FOCUSED)),
                            'source': 'atspi'
                        })
        n_children = min(node.get_child_count(), 60)
        for i in range(n_children):
            walk(node.get_child_at_index(i), depth + 1)
    except Exception:
        return

try:
    for i in range(desktop.get_child_count()):
        app = desktop.get_child_at_index(i)
        if not app:
            continue
        for j in range(app.get_child_count()):
            win = app.get_child_at_index(j)
            if not win:
                continue
            st = win.get_state_set()
            if st and st.contains(Atspi.StateType.ACTIVE):
                walk(win, 0)
                if out:
                    break
        if out:
            break
except Exception:
    pass

print(json.dumps(out))
`;

/** Collect visible interactive AT-SPI2 elements from the active Linux window. */
async function collectAtspiElements(activeWindow?: ActiveWindowSnapshot): Promise<RawUiElement[]> {
	try {
		const args = [
			"-c",
			ATSPI_COLLECT_SCRIPT,
			String(activeWindow?.atX ?? 0),
			String(activeWindow?.atY ?? 0),
			String(activeWindow?.displayWidth ?? 1920),
			String(activeWindow?.displayHeight ?? 1080),
		];
		const { stdout } = await execFileAsync("python3", args, { timeout: 1500 });
		const parsed = JSON.parse(stdout.trim() || "[]");
		return Array.isArray(parsed) ? (parsed as RawUiElement[]) : [];
	} catch {
		return [];
	}
}

/** Group TSV OCR words on the same line into clickable phrase boxes (fallback for canvas/non-AT-SPI apps). */
async function collectOcrElements(
	imageBuffer: Buffer,
	displayWidth: number,
	displayHeight: number,
): Promise<RawUiElement[]> {
	try {
		// Downscale large screenshots to <= 1280x720 before tesseract so OCR finishes in ~500-900ms instead of timing out
		const dims = probePngDimensions(imageBuffer);
		let ocrBuf = imageBuffer;
		let ocrW = dims?.[0] ?? displayWidth;
		let ocrH = dims?.[1] ?? displayHeight;
		if (ocrW > 1280 || ocrH > 720) {
			ocrBuf = await encodeJpegBuffer(imageBuffer, 1280, 720, 82);
			const aspect = ocrW / Math.max(1, ocrH);
			ocrW = 1280;
			ocrH = Math.round(1280 / aspect);
			if (ocrH > 720) {
				ocrH = 720;
				ocrW = Math.round(720 * aspect);
			}
		}

		const scaleX = displayWidth / Math.max(1, ocrW);
		const scaleY = displayHeight / Math.max(1, ocrH);

		const res = await runTessTsvBuffer(ocrBuf, { timeoutMs: 6000, psm: "11" });
		if (res.code !== 0 || !res.stdout) return [];
		const words = parseTsvWordBoxes(res.stdout).filter(w => w.confidence >= 0.45 && w.text.trim().length > 0);
		if (words.length === 0) return [];

		// Group adjacent words on the same lineKey into clickable phrases (gap <= 18px in OCR space)
		const phrases: RawUiElement[] = [];
		let cur: { text: string; left: number; top: number; right: number; bottom: number; lineKey?: string } | null = null;

		const pushCur = () => {
			if (!cur) return;
			phrases.push({
				role: "text",
				label: cur.text,
				box: {
					left: Math.round(cur.left * scaleX),
					top: Math.round(cur.top * scaleY),
					right: Math.round(cur.right * scaleX),
					bottom: Math.round(cur.bottom * scaleY),
				},
				clickable: true,
				source: "ocr",
			});
		};

		for (const w of words) {
			const wRight = w.x + w.w;
			const wBottom = w.y + w.h;
			if (cur && cur.lineKey === w.lineKey && w.x - cur.right <= 18 && cur.text.length + w.text.length < 44) {
				cur.text += ` ${w.text}`;
				cur.left = Math.min(cur.left, w.x);
				cur.top = Math.min(cur.top, w.y);
				cur.right = Math.max(cur.right, wRight);
				cur.bottom = Math.max(cur.bottom, wBottom);
			} else {
				pushCur();
				cur = { text: w.text, left: w.x, top: w.y, right: wRight, bottom: wBottom, lineKey: w.lineKey };
			}
		}
		pushCur();
		return phrases;
	} catch {
		return [];
	}
}

/**
 * Collect interactive UI elements on Linux (Hyprland + AT-SPI2 + OCR fallback) and compress them
 * into a numbered Set-of-Mark screen representation.
 */
export async function scanLinuxSomScreen(rawScreenshotBuffer: Buffer): Promise<CompressedSomScreen> {
	const activeWindow = await getHyprlandActiveWindow();
	const displayWidth = activeWindow?.displayWidth ?? 1920;
	const displayHeight = activeWindow?.displayHeight ?? 1080;

	const atspi = await collectAtspiElements(activeWindow);
	// If AT-SPI returned few elements (e.g. Chromium/Brave without accessibility flag or canvas app), merge OCR
	const ocr = atspi.length < 10 ? await collectOcrElements(rawScreenshotBuffer, displayWidth, displayHeight) : [];
	return compressUiElements([...atspi, ...ocr], displayWidth, displayHeight, activeWindow);
}

const PIL_PAINT_SCRIPT = `
import io, json, sys
from PIL import Image, ImageDraw, ImageFont

spec = json.loads(sys.argv[1])
max_w = int(spec['maxW'])
max_h = int(spec['maxH'])
quality = int(spec['quality'])
disp_w = float(spec['dispW'])
disp_h = float(spec['dispH'])
tags = spec['tags']

raw = sys.stdin.buffer.read()
img = Image.open(io.BytesIO(raw)).convert('RGB')
img.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)
w, h = img.size

sx = w / disp_w if disp_w > 0 else 1.0
sy = h / disp_h if disp_h > 0 else 1.0

draw = ImageDraw.Draw(img)
font_size = max(11, min(20, int(max(w, h) / 72)))
font = None
for fp in (
    '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/noto/NotoSans-Bold.ttf',
):
    try:
        font = ImageFont.truetype(fp, font_size)
        break
    except Exception:
        pass
if font is None:
    font = ImageFont.load_default()

PALETTE = [
    (220, 38, 38),
    (37, 99, 235),
    (22, 163, 74),
    (217, 119, 6),
    (147, 51, 234),
    (13, 148, 136),
]

for t in tags:
    idx = int(t['index'])
    color = PALETTE[(idx - 1) % len(PALETTE)]
    bx = t['box']
    tg = t['tag']
    draw.rectangle([bx['left'], bx['top'], bx['right'], bx['bottom']], outline=color, width=2)
    draw.rectangle([tg['left'], tg['top'], tg['right'], tg['bottom']], fill=color, outline=(255, 255, 255), width=1)
    pad = int(t.get('pad', 2))
    draw.text((tg['left'] + pad, tg['top'] + max(0, pad - 1)), str(idx), fill=(255, 255, 255), font=font)

out = io.BytesIO()
img.save(out, format='JPEG', quality=quality, optimize=True)
sys.stdout.buffer.write(out.getvalue())
`;

/**
 * Paint numbered Set-of-Mark corner badges onto an in-memory PNG/JPEG screenshot and return a JPEG Buffer.
 */
export async function paintSetOfMarkJpeg(
	imageBuffer: Buffer,
	screen: CompressedSomScreen,
	maxWidth = 1280,
	maxHeight = 720,
	quality = 72,
): Promise<Buffer> {
	// Compute scaled image dimensions matching Pillow thumbnail aspect ratio
	const aspect = screen.displayWidth / Math.max(1, screen.displayHeight);
	let imgW = maxWidth;
	let imgH = Math.round(maxWidth / aspect);
	if (imgH > maxHeight) {
		imgH = maxHeight;
		imgW = Math.round(maxHeight * aspect);
	}
	const tags = placeMarks(screen.ordered, screen.displayWidth, screen.displayHeight, imgW, imgH);
	const spec = JSON.stringify({
		maxW: maxWidth,
		maxH: maxHeight,
		quality,
		dispW: screen.displayWidth,
		dispH: screen.displayHeight,
		tags,
	});

	try {
		return await new Promise<Buffer>((resolve, reject) => {
			const proc = spawn("python3", ["-c", PIL_PAINT_SCRIPT, spec], {
				stdio: ["pipe", "pipe", "pipe"],
			});
			const chunks: Buffer[] = [];
			let stderr = "";
			let settled = false;

			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					try {
						proc.kill("SIGKILL");
					} catch {}
					reject(new Error("paintSetOfMarkJpeg timed out"));
				}
			}, 4000);

			proc.stdout.on("data", (d: Buffer) => chunks.push(d));
			proc.stderr.on("data", (d: Buffer) => {
				stderr += d.toString();
			});
			proc.on("error", err => {
				if (!settled) {
					settled = true;
					clearTimeout(timer);
					reject(err);
				}
			});
			proc.on("close", code => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (code !== 0) {
					reject(new Error(`paintSetOfMarkJpeg failed (${code}): ${stderr.slice(0, 200)}`));
					return;
				}
				resolve(Buffer.concat(chunks));
			});
			proc.stdin.on("error", () => {});
			proc.stdin.end(imageBuffer);
		});
	} catch {
		// Graceful fallback if Pillow is unavailable in isolated/sandboxed environments
		return encodeJpegBuffer(imageBuffer, maxWidth, maxHeight, quality);
	}
}
