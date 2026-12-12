import { describe, expect, it } from "bun:test";
import { assertPublicUrl, createSsrfSafeFetch, SsrfBlockedError } from "../../src/security/ssrf-guard";
import { assertSafeBrowserUrl } from "../../src/tools/browser/url-guard";
import { openPath, validateOpenTarget } from "../../src/utils/open";

describe("openPath URL and path validation", () => {
	it("accepts clean http/https URLs and safe local file paths", () => {
		expect(validateOpenTarget("https://colab.research.google.com/drive/123?authuser=0&foo=bar")).toEqual({
			kind: "url",
			value: "https://colab.research.google.com/drive/123?authuser=0&foo=bar",
		});
		expect(validateOpenTarget("/tmp/report 2026.html")).toEqual({
			kind: "path",
			value: "/tmp/report 2026.html",
		});
		expect(validateOpenTarget("-flag-named-file.txt")).toEqual({
			kind: "path",
			value: "./-flag-named-file.txt",
		});
	});

	it("rejects dangerous URL schemes, embedded credentials, metacharacters, and control/bidi chars", () => {
		expect(() => validateOpenTarget("javascript:alert(1)")).toThrow();
		expect(() => validateOpenTarget("file:///etc/passwd")).toThrow();
		expect(() => validateOpenTarget("ms-msdt:/id")).toThrow();
		expect(() => validateOpenTarget("https://user:secret@example.com/")).toThrow();
		expect(() => validateOpenTarget("https://example.com/?q=$(whoami)")).toThrow();
		expect(() => validateOpenTarget("https://example.com/\u202Eevil")).toThrow();
		expect(() => validateOpenTarget("/tmp/bad\x00file")).toThrow();
	});

	it("openPath never throws even on blocked targets", () => {
		expect(() => openPath("javascript:alert(1)")).not.toThrow();
		expect(() => openPath("https://user:pass@evil.com")).not.toThrow();
	});
});

describe("SSRF guard hardening", () => {
	it("blocks embedded credentials, control/bidi chars, percent-encoded hosts, and backslash authority evasion", async () => {
		const publicLookup = async () => [{ address: "93.184.216.34" }];
		await expect(assertPublicUrl("https://user:pass@example.com/", { lookupFn: publicLookup })).rejects.toThrow(
			SsrfBlockedError,
		);
		await expect(assertPublicUrl("https://example.com/\x07bell", { lookupFn: publicLookup })).rejects.toThrow(
			SsrfBlockedError,
		);
		await expect(assertPublicUrl("https://127%2e0%2e0%2e1/", { lookupFn: publicLookup })).rejects.toThrow(
			SsrfBlockedError,
		);
		await expect(assertPublicUrl("https://attacker.com\\@127.0.0.1/", { lookupFn: publicLookup })).rejects.toThrow(
			SsrfBlockedError,
		);
	});

	it("validates every redirect hop in createSsrfSafeFetch and blocks redirect to private IP", async () => {
		const seenUrls: string[] = [];
		const fakeFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			if (url === "https://public.example.com/start") {
				return new Response(null, {
					status: 302,
					headers: { location: "http://169.254.169.254/latest/meta-data/" },
				});
			}
			return new Response("ok", { status: 200 });
		}) as typeof fetch;

		const safeFetch = createSsrfSafeFetch(fakeFetch, {
			lookupFn: async host => (host === "public.example.com" ? [{ address: "93.184.216.34" }] : [{ address: "127.0.0.1" }]),
		});

		await expect(safeFetch("https://public.example.com/start")).rejects.toThrow(SsrfBlockedError);
		expect(seenUrls).toEqual(["https://public.example.com/start"]);
	});

	it("follows safe public redirects in createSsrfSafeFetch", async () => {
		const seenUrls: string[] = [];
		const fakeFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			if (url === "https://a.example.com/go") {
				return new Response(null, { status: 302, headers: { location: "https://b.example.com/final" } });
			}
			return new Response("done", { status: 200 });
		}) as typeof fetch;

		const safeFetch = createSsrfSafeFetch(fakeFetch, {
			lookupFn: async () => [{ address: "93.184.216.34" }],
		});

		const res = await safeFetch("https://a.example.com/go");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("done");
		expect(seenUrls).toEqual(["https://a.example.com/go", "https://b.example.com/final"]);
	});
});

describe("Browser URL guard", () => {
	it("permits http, https (including localhost for dev/Browsercast), and about:blank", () => {
		expect(() => assertSafeBrowserUrl("https://colab.research.google.com")).not.toThrow();
		expect(() => assertSafeBrowserUrl("http://127.0.0.1:3000/projector")).not.toThrow();
		expect(() => assertSafeBrowserUrl("about:blank")).not.toThrow();
	});

	it("rejects file:, javascript:, data:, chrome:, embedded credentials, and bidi chars", () => {
		expect(() => assertSafeBrowserUrl("file:///etc/shadow")).toThrow();
		expect(() => assertSafeBrowserUrl("javascript:alert(1)")).toThrow();
		expect(() => assertSafeBrowserUrl("data:text/html,<script>alert(1)</script>")).toThrow();
		expect(() => assertSafeBrowserUrl("chrome://settings")).toThrow();
		expect(() => assertSafeBrowserUrl("https://admin:pw@localhost:3000")).toThrow();
		expect(() => assertSafeBrowserUrl("https://example.com/\u202E")).toThrow();
	});
});
