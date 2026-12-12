import { describe, expect, test } from "bun:test";
import {
	runBoundedBrowserScript,
	SCRIPT_LIMITS,
	ScriptError,
} from "../../src/tools/browser/script-jail";

describe("browser zero-egress bounded script mode", () => {
	test("strips and shadows network/node/bun globals inside worker (zero egress)", async () => {
		const outcome = await runBoundedBrowserScript({
			code: `
        return {
          fetchType: typeof fetch,
          wsType: typeof WebSocket,
          xhrType: typeof XMLHttpRequest,
          bunType: typeof Bun,
          procType: typeof process,
          reqType: typeof require,
          globalType: typeof globalThis,
          bufType: typeof Buffer,
          browserUrl: await browser.url(),
        };
      `,
			executor: async method => {
				if (method === "url") return "https://example.com/";
				return null;
			},
		});

		expect(outcome.result).toEqual({
			fetchType: "undefined",
			wsType: "undefined",
			xhrType: "undefined",
			bunType: "undefined",
			procType: "undefined",
			reqType: "undefined",
			globalType: "undefined",
			bufType: "undefined",
			browserUrl: "https://example.com/",
		});
		expect(outcome.stats.readOps).toBe(1);
		expect(outcome.stats.mutatingOps).toBe(0);
	});

	test("blocks dynamic import() before spawning worker", async () => {
		await expect(
			runBoundedBrowserScript({
				code: `const fs = await import("node:fs"); return fs.readdirSync("/");`,
				executor: async () => null,
			}),
		).rejects.toThrow(/Dynamic import\(\) is forbidden/i);
	});

	test("executes multi-step workflow and caps action ledger at 24 entries", async () => {
		let clicks = 0;
		const outcome = await runBoundedBrowserScript({
			limits: { minInputGapMs: 0 },
			code: `
        for (let i = 0; i < 30; i++) {
          await browser.text("#item-" + i);
        }
        await browser.click("#submit");
        await sleep(5);
        console.log("done");
        return { ok: true };
      `,
			executor: async (method, args) => {
				if (method === "text") return `val:${String(args[0])}`;
				if (method === "click") {
					clicks += 1;
					return true;
				}
				return null;
			},
		});

		expect(outcome.result).toEqual({ ok: true });
		expect(clicks).toBe(1);
		expect(outcome.logs).toEqual(["done"]);
		expect(outcome.stats.readOps).toBe(30);
		expect(outcome.stats.mutatingOps).toBe(1);
		expect(outcome.ledger.length).toBe(SCRIPT_LIMITS.ledgerSize);
		expect(outcome.ledger[outcome.ledger.length - 1]?.method).toBe("sleep");
	});

	test("allows catching transient UI errors in try/catch and aborts after maxConsecutiveErrors", async () => {
		const recovered = await runBoundedBrowserScript({
			limits: { minInputGapMs: 0, maxConsecutiveErrors: 3 },
			code: `
        let missed = false;
        try {
          await browser.click("#missing");
        } catch (err) {
          missed = err.code === "ELEMENT_NOT_FOUND";
        }
        const ok = await browser.text("#ready");
        return { missed, ok };
      `,
			executor: async (method, args) => {
				if (method === "click" && args[0] === "#missing") {
					throw Object.assign(new Error("Element not found"), { code: "ELEMENT_NOT_FOUND" });
				}
				if (method === "text" && args[0] === "#ready") {
					return "ready";
				}
				return null;
			},
		});

		expect(recovered.result).toEqual({ missed: true, ok: "ready" });
		expect(recovered.stats.consecutiveErrors).toBe(0);

		let caughtErr: unknown;
		try {
			await runBoundedBrowserScript({
				limits: { minInputGapMs: 0, maxConsecutiveErrors: 3 },
				code: `
          for (let i = 0; i < 10; i++) {
            try { await browser.click("#nope"); } catch {}
          }
          return "unreachable";
        `,
				executor: async () => {
					throw Object.assign(new Error("Element not found"), { code: "ELEMENT_NOT_FOUND" });
				},
			});
		} catch (err) {
			caughtErr = err;
		}
		expect(caughtErr).toBeInstanceOf(ScriptError);
		expect((caughtErr as ScriptError).code).toBe("BUDGET_EXCEEDED");
	});

	test("enforces mutating, read, and screenshot budgets fatally", async () => {
		await expect(
			runBoundedBrowserScript({
				limits: { minInputGapMs: 0, maxMutatingOps: 2 },
				code: `
          await browser.click("#a");
          await browser.click("#b");
          await browser.click("#c");
        `,
				executor: async () => true,
			}),
		).rejects.toThrow(/Mutating operation budget exceeded/i);

		await expect(
			runBoundedBrowserScript({
				limits: { maxScreenshots: 1 },
				code: `
          await browser.screenshot();
          await browser.screenshot();
        `,
				executor: async () => ({ path: "/tmp/s.png" }),
			}),
		).rejects.toThrow(/Screenshot budget exceeded/i);
	});

	test("terminates runaway infinite-loop scripts at hard wall-clock timeout", async () => {
		const start = Date.now();
		let caught: unknown;
		try {
			await runBoundedBrowserScript({
				timeoutMs: 600,
				code: `while (true) {}`,
				executor: async () => null,
			});
		} catch (err) {
			caught = err;
		}
		const elapsed = Date.now() - start;
		expect(caught).toBeInstanceOf(ScriptError);
		expect((caught as ScriptError).code).toBe("TIMEOUT");
		expect(elapsed).toBeLessThan(3500);
	});
});
