import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MediaStateManager } from "@aryee337/aery/modes/components/studio/media-state";
import { AeryMediaStudioOverlay } from "@aryee337/aery/modes/components/studio/media-studio-overlay";
import { initTheme } from "@aryee337/aery/modes/theme/theme";
import { ImageProtocol, TERMINAL, visibleWidth } from "@aryee337/aery-tui";

/** Strip ANSI colors so assertions don't depend on terminal styling. */
function plain(rendered: string[]): string {
	return rendered.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}

beforeAll(async () => {
	await initTheme();
});

describe("AeryMediaStudioOverlay", () => {
	it("fills the terminal height exactly like /hub (not a bottom panel)", () => {
		const studio = new AeryMediaStudioOverlay();
		const lines = studio.render(120);

		const termHeight = process.stdout.rows || 40;
		expect(lines.length).toBe(termHeight);

		const output = plain(lines);
		expect(output).toContain("✦ Aery Media Studio");
		expect(output).toContain("[● Image]");
		expect(output).toContain("(  Video )");
		expect(output).toContain("model: auto (best free)");
		expect(output).toContain("[enter] render");
		studio.dispose();
	});

	it("toggles Image/Video mode with Tab", () => {
		const studio = new AeryMediaStudioOverlay();
		studio.handleInput("\t");
		const output = plain(studio.render(120));
		expect(output).toContain("(  Image )");
		expect(output).toContain("[● Video]");
		studio.dispose();
	});

	it("closes on Escape when picker is not open", () => {
		const studio = new AeryMediaStudioOverlay();
		let closed = 0;
		studio.onClose = () => {
			closed++;
		};
		studio.handleInput("\x1b");
		expect(closed).toBe(1);
		studio.dispose();
	});

	it("cancels the model picker on Escape without closing studio", () => {
		const studio = new AeryMediaStudioOverlay();
		let closed = 0;
		studio.onClose = () => {
			closed++;
		};

		// Open picker with alt+m
		studio.handleInput("\x1bm");
		// Press Escape to cancel picker
		studio.handleInput("\x1b");

		// Studio should still be open!
		expect(closed).toBe(0);

		// Pressing Escape again closes studio
		studio.handleInput("\x1b");
		expect(closed).toBe(1);
		studio.dispose();
	});

	it("never overflows line width on narrow terminals (60 cols)", () => {
		const studio = new AeryMediaStudioOverlay();
		const lines = studio.render(60);
		for (const line of lines) {
			if (TERMINAL.isImageLine(line)) continue;
			expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		}
		studio.dispose();
	});

	it("emits Kitty image lines unwrapped without box borders so graphics placement is never corrupted", () => {
		const tmpPng = path.join(os.tmpdir(), `aery-studio-test-${Date.now()}.png`);
		const onePixelPng = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"base64",
		);
		fs.writeFileSync(tmpPng, onePixelPng);

		const mutableTerm = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
		const prevProtocol = mutableTerm.imageProtocol;
		mutableTerm.imageProtocol = ImageProtocol.Kitty;
		const snapSpy = spyOn(MediaStateManager.instance(), "getSnapshot").mockReturnValue({
			jobs: [],
			gallery: [
				{
					id: "test-img-1",
					kind: "image",
					path: tmpPng,
					prompt: "test kitty preview",
					provider: "test",
					model: "test-model",
					createdAt: Date.now(),
				},
			],
			selectedIndex: 0,
		});

		try {
			const studio = new AeryMediaStudioOverlay();
			const lines = studio.render(100);
			const imageLines = lines.filter(l => TERMINAL.isImageLine(l));
			expect(imageLines.length).toBeGreaterThan(0);
			for (const imgLine of imageLines) {
				expect(imgLine.startsWith("│")).toBe(false);
				expect(imgLine.endsWith("│")).toBe(false);
				expect(imgLine).toContain("a=d,d=I,i=");
				expect(imgLine).toContain("p=1");
			}
			studio.dispose();
		} finally {
			snapSpy.mockRestore();
			mutableTerm.imageProtocol = prevProtocol;
			try {
				fs.unlinkSync(tmpPng);
			} catch {
				// ignore
			}
		}
	});
});
