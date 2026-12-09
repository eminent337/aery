import { afterAll, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { BrowserTool } from "@aryee337/aery/tools/browser";
import { releaseAllTabs } from "@aryee337/aery/tools/browser/tab-supervisor";

function makeSession() {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		settings: {
			get: (key: string) => (key === "browser.headless" ? true : undefined),
		},
		getSessionFile: () => path.join(os.tmpdir(), "aery-browser-idx-test.jsonl"),
	} as any;
}

describe("BrowserTool index_elements & click_element", () => {
	afterAll(async () => {
		await releaseAllTabs({ kill: true }).catch(() => {});
	});

	it("indexes interactive DOM elements and clicks by 1-based index", async () => {
		const tool = new BrowserTool(makeSession());
		const html =
			'<html><body><button id="go" onclick="document.body.dataset.clicked=\'yes\'">Launch</button><input placeholder="Search"></body></html>';

		await tool.execute("b1", { action: "open", name: "idx-test", url: "about:blank" });
		await tool.execute("b1b", {
			action: "run",
			name: "idx-test",
			code: `await page.setContent(${JSON.stringify(html)});`,
		});
		const idxRes = await tool.execute("b2", { action: "index_elements", name: "idx-test" });
		const idxText = idxRes.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map(c => c.text)
			.join("\n");
		const parsed = JSON.parse(idxText) as {
			count: number;
			elements: Array<{ index: number; tag: string; text: string }>;
		};
		expect(parsed.count).toBeGreaterThanOrEqual(2);
		const btn = parsed.elements.find(e => e.tag === "button" && e.text.includes("Launch"));
		expect(btn).toBeDefined();

		const clickRes = await tool.execute("b3", { action: "click_element", name: "idx-test", index: btn!.index });
		const clickText = clickRes.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map(c => c.text)
			.join("\n");
		expect(JSON.parse(clickText).clicked).toBe(true);

		const verifyRes = await tool.execute("b4", {
			action: "run",
			name: "idx-test",
			code: "return await page.evaluate(() => document.body.dataset.clicked);",
		});
		const verifyText = verifyRes.content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map(c => c.text)
			.join("\n");
		expect(verifyText).toBe("yes");

		await tool.execute("b5", { action: "close", name: "idx-test" });
	}, 30_000);
});
