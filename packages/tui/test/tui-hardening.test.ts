import { describe, expect, test } from "bun:test";
import { type Component, Container, sanitizeRenderedLines, TUI } from "../src/tui";
import { VirtualTerminal } from "./virtual-terminal";

describe("TUI fold-up and corruption hardening", () => {
	test("sanitizeRenderedLines splits embedded newlines and strips cursor-hijacking CSI escapes while keeping SGR colors", () => {
		const raw = [
			"\x1b[32mHello\x1b[0m\nSecond line\r\nThird\rline",
			"Before\x1b[2J\x1b[5A\x1b[1;1HAfter",
			"\x1b]8;;https://example.com\x07Click\x1b]8;;\x07",
		];
		const clean = sanitizeRenderedLines(raw);
		expect(clean).toEqual([
			"\x1b[32mHello\x1b[0m",
			"Second line",
			"Thirdline",
			"BeforeAfter",
			"\x1b]8;;https://example.com\x07Click\x1b]8;;\x07",
		]);
	});

	test("Container.render isolates a crashing child component instead of breaking the whole frame", () => {
		const container = new Container();
		const healthyBefore: Component = { render: () => ["Header OK"], invalidate() {} };
		const crashingChild: Component = {
			render: () => {
				throw new Error("boom during resize");
			},
			invalidate() {},
		};
		const healthyAfter: Component = { render: () => ["Footer OK"], invalidate() {} };

		container.addChild(healthyBefore);
		container.addChild(crashingChild);
		container.addChild(healthyAfter);

		const lines = container.render(80);
		expect(lines[0]).toBe("Header OK");
		expect(lines[1]).toContain("[TUI render error: boom during resize]");
		expect(lines[2]).toBe("Footer OK");
	});

	test("TUI renders embedded-newline component output without row-count drift and handles narrow resize safely", async () => {
		const term = new VirtualTerminal(60, 12);
		const tui = new TUI(term);
		tui.addChild({
			render: () => ["Row A\nRow B\nRow C", "Row D"],
			invalidate() {},
		});
		tui.start();
		tui.requestRender(true);
		await term.flush();
		const viewport = term.getViewport().join("\n");
		expect(viewport).toContain("Row A");
		expect(viewport).toContain("Row B");
		expect(viewport).toContain("Row C");
		expect(viewport).toContain("Row D");
		// Narrow compositor split resize must not throw
		expect(() => {
			term.resize(1, 1);
			tui.requestRender(true);
		}).not.toThrow();
		await term.flush();
		tui.stop();
	});

	test("shrinking content near the bottom row never scrolls or floats the UI upward", async () => {
		const term = new VirtualTerminal(60, 10);
		const tui = new TUI(term);
		let rows = Array.from({ length: 10 }, (_, i) => `row-${i}`);
		tui.addChild({
			render: () => rows,
			invalidate: () => {},
		});

		tui.start();
		await Bun.sleep(25);
		await term.flush();

		// Shrink from 10 rows (bottom row) down to 7 rows with a changed header line
		// (hits #emitDiff shrink path, which previously emitted \r\n at row 9 and floated).
		rows = ["row-0-updated", "row-1", "row-2", "row-3", "row-4", "row-5", "row-6"];
		tui.requestRender();
		await Bun.sleep(30);
		await term.flush();

		const screen = term.getViewport().map(l => l.trimEnd());
		expect(screen[0]).toBe("row-0-updated");
		expect(screen[6]).toBe("row-6");
		expect(screen[7]).toBe("");
		expect(screen[8]).toBe("");
		expect(screen[9]).toBe("");
		tui.stop();
	});

	test("sanitizeRenderedLines expands literal tabs so terminal tab-stops never cause wrap drift", () => {
		const out = sanitizeRenderedLines(["col1\tcol2\tcol3"]);
		expect(out).toEqual(["col1  col2  col3"]);
	});
});
