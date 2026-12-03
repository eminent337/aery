import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ToolAbortError } from "@aryee337/aery/tools/tool-errors";
import { convertBufferWithMarkit, convertFileWithMarkit } from "@aryee337/aery/utils/markit";

describe("markit subprocess isolation & timeout", () => {
	const prevTimeout = process.env.AERY_MARKIT_TIMEOUT_MS;

	afterEach(() => {
		if (prevTimeout === undefined) {
			delete process.env.AERY_MARKIT_TIMEOUT_MS;
		} else {
			process.env.AERY_MARKIT_TIMEOUT_MS = prevTimeout;
		}
	});

	it("converts valid markdown/html buffer via subprocess", async () => {
		const res = await convertBufferWithMarkit(Buffer.from("<h1>Hello Markit</h1><p>Test body</p>"), ".html");
		expect(res.ok).toBe(true);
		expect(res.content).toContain("Hello Markit");
	});

	it("aborts immediately via AbortSignal without blocking the event loop", async () => {
		const tmpPdf = path.join(os.tmpdir(), `aery-abort-${Date.now()}.pdf`);
		fs.writeFileSync(tmpPdf, "%PDF-1.4\n%broken");
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 80);
		try {
			await expect(convertFileWithMarkit(tmpPdf, ac.signal)).rejects.toBeInstanceOf(ToolAbortError);
		} finally {
			fs.rmSync(tmpPdf, { force: true });
		}
	});
});
