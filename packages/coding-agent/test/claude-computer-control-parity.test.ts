import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
	getPasteChordForWindow,
	shouldUseFastClipboardType,
	tryClipboardFastType,
} from "../src/desktop/fast-type";
import { probeWaylandLibei } from "../src/desktop/libei-cursor";
import { detectUiRegionsFromPng } from "../src/desktop/local-icon-detector";
import { DesktopMacroRecorder } from "../src/desktop/macro-recorder";
import { parseXdgPortalIntrospection, XdgPortalRemoteSession } from "../src/desktop/xdg-portal";

function makeSyntheticPngWithButton(width: number, height: number, btn: { x: number; y: number; w: number; h: number }): Buffer {
	const stride = width * 4 + 1;
	const raw = Buffer.alloc(stride * height, 0);
	for (let y = 0; y < height; y++) {
		raw[y * stride] = 0; // filter None
		for (let x = 0; x < width; x++) {
			const off = y * stride + 1 + x * 4;
			const inBorder =
				x >= btn.x &&
				x < btn.x + btn.w &&
				y >= btn.y &&
				y < btn.y + btn.h &&
				(x < btn.x + 3 || x >= btn.x + btn.w - 3 || y < btn.y + 3 || y >= btn.y + btn.h - 3);
			const lum = inBorder ? 240 : 20;
			raw[off] = lum;
			raw[off + 1] = lum;
			raw[off + 2] = lum;
			raw[off + 3] = 255;
		}
	}
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	const idat = zlib.deflateSync(raw);

	const chunk = (type: string, data: Buffer) => {
		const out = Buffer.alloc(12 + data.length);
		out.writeUInt32BE(data.length, 0);
		out.write(type, 4, 4, "ascii");
		data.copy(out, 8);
		out.writeUInt32BE(0, 8 + data.length); // CRC unused by decoder
		return out;
	};
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", idat),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const tmpDirs: string[] = [];
afterEach(async () => {
	for (const d of tmpDirs.splice(0)) {
		await fs.rm(d, { recursive: true, force: true }).catch(() => {});
	}
});

describe("Claude Computer Control parity: fast_type & XDG Portal", () => {
	it("selects fast clipboard typing for long, multiline, or Unicode text and keeps short ASCII direct", () => {
		expect(shouldUseFastClipboardType("hello")).toBe(false);
		expect(shouldUseFastClipboardType("npm test")).toBe(false);
		expect(shouldUseFastClipboardType("This is a longer paragraph that exceeds twenty-four chars")).toBe(true);
		expect(shouldUseFastClipboardType("line1\nline2")).toBe(true);
		expect(shouldUseFastClipboardType("café résumé 🚀")).toBe(true);
	});

	it("uses ctrl+shift+v for terminals and ctrl+v for GUI apps", () => {
		expect(getPasteChordForWindow("kitty")).toBe("ctrl+shift+v");
		expect(getPasteChordForWindow("Alacritty")).toBe("ctrl+shift+v");
		expect(getPasteChordForWindow("brave-browser")).toBe("ctrl+v");
		expect(getPasteChordForWindow(undefined)).toBe("ctrl+v");
	});

	it("tryClipboardFastType skips short ASCII cleanly without invoking clipboard", async () => {
		let called = false;
		const res = await tryClipboardFastType({
			text: "hi",
			windowClass: "kitty",
			isWayland: true,
			sendChord: async () => {
				called = true;
				return true;
			},
		});
		expect(res.usedFast).toBe(false);
		expect(res.reason).toBe("short_ascii");
		expect(called).toBe(false);
	});

	it("parses XDG Desktop Portal introspection XML for ScreenCast, RemoteDesktop, and Clipboard", () => {
		const xml = `
      <node>
        <interface name="org.freedesktop.portal.ScreenCast"/>
        <interface name="org.freedesktop.portal.RemoteDesktop"/>
        <interface name="org.freedesktop.portal.Clipboard"/>
      </node>
    `;
		expect(parseXdgPortalIntrospection(xml)).toEqual({
			screenCast: true,
			remoteDesktop: true,
			clipboard: true,
		});
		expect(parseXdgPortalIntrospection('<interface name="org.freedesktop.portal.ScreenCast"/>')).toEqual({
			screenCast: true,
			remoteDesktop: false,
			clipboard: false,
		});
	});

	it("detectUiRegionsFromPng detects unlabeled button/icon bounding boxes on CPU", () => {
		const png = makeSyntheticPngWithButton(128, 64, { x: 24, y: 16, w: 32, h: 20 });
		const boxes = detectUiRegionsFromPng(png);
		expect(boxes.length).toBeGreaterThanOrEqual(1);
		const cx = boxes[0].x + boxes[0].w / 2;
		const cy = boxes[0].y + boxes[0].h / 2;
		expect(cx).toBeGreaterThanOrEqual(24);
		expect(cx).toBeLessThanOrEqual(56);
		expect(cy).toBeGreaterThanOrEqual(16);
		expect(cy).toBeLessThanOrEqual(36);
	});

	it("DesktopMacroRecorder records, strips capture_id, saves, lists, and loads macros", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aery-macros-"));
		tmpDirs.push(dir);
		const rec = new DesktopMacroRecorder(dir);

		expect(rec.start("Login Flow")).toEqual({ ok: true, name: "Login_Flow" });
		rec.recordIfActive("click", { action: "click", x: 120, y: 240, capture_id: "cap_stale" });
		rec.recordIfActive("verify_state", { action: "verify_state", expect: [{ window: { focused: true } }] });

		const saved = await rec.stopAndSave();
		expect(saved.ok).toBe(true);
		if (saved.ok) {
			expect(saved.macro.steps).toHaveLength(2);
			expect(saved.macro.steps[0].params.capture_id).toBeUndefined();
		}

		const list = await rec.listMacros();
		expect(list).toHaveLength(1);
		expect(list[0].name).toBe("Login_Flow");

		const loaded = await rec.loadMacro("Login_Flow");
		expect(loaded?.steps).toHaveLength(2);
	});

	it("XdgPortalRemoteSession and probeWaylandLibei report status cleanly", async () => {
		const sess = new XdgPortalRemoteSession();
		expect(sess.state.active).toBe(false);
		const libei = await probeWaylandLibei();
		expect(typeof libei.supported).toBe("boolean");
	});
});
