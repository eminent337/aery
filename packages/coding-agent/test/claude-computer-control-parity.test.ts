import { describe, expect, it } from "bun:test";
import {
	getPasteChordForWindow,
	shouldUseFastClipboardType,
	tryClipboardFastType,
} from "../src/desktop/fast-type";
import { parseXdgPortalIntrospection } from "../src/desktop/xdg-portal";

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
});
