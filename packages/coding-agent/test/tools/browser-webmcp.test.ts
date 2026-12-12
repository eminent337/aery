import { describe, expect, test } from "bun:test";
import {
	assertWebMcpAllowedUrls,
	callPageWebMcpTool,
	isProtectedWebMcpUrl,
	isSecureWebMcpUrl,
	listPageWebMcpTools,
	MAX_WEBMCP_DEPTH,
	MAX_WEBMCP_PAYLOAD_BYTES,
	sanitizeWebMcpText,
	validateWebMcpPayload,
	type WebMcpPageLike,
} from "../../src/tools/browser/webmcp";

describe("browser webmcp guest bridge", () => {
	test("isSecureWebMcpUrl enforces HTTPS or loopback HTTP only", () => {
		expect(isSecureWebMcpUrl("https://example.com/app")).toBe(true);
		expect(isSecureWebMcpUrl("http://localhost:3000/test")).toBe(true);
		expect(isSecureWebMcpUrl("http://127.0.0.1:8080/")).toBe(true);
		expect(isSecureWebMcpUrl("http://[::1]:5173/")).toBe(true);

		expect(isSecureWebMcpUrl("http://example.com/login")).toBe(false);
		expect(isSecureWebMcpUrl("file:///etc/passwd")).toBe(false);
		expect(isSecureWebMcpUrl("javascript:alert(1)")).toBe(false);
		expect(isSecureWebMcpUrl("data:text/html,<h1>hi</h1>")).toBe(false);
		expect(isSecureWebMcpUrl("not-a-url")).toBe(false);
	});

	test("isProtectedWebMcpUrl and assertWebMcpAllowedUrls block IdP & payment hosts across all frames", () => {
		expect(isProtectedWebMcpUrl("https://accounts.google.com/o/oauth2/auth")).toEqual({
			protected: true,
			category: "idp",
			matchedHost: "accounts.google.com",
		});
		expect(isProtectedWebMcpUrl("https://dev-123.okta.com/login")).toEqual({
			protected: true,
			category: "idp",
			matchedHost: "okta.com",
		});
		expect(isProtectedWebMcpUrl("https://checkout.stripe.com/c/pay/123")).toEqual({
			protected: true,
			category: "payment",
			matchedHost: "checkout.stripe.com",
		});
		expect(isProtectedWebMcpUrl("https://www.paypal.com/checkoutnow")).toEqual({
			protected: true,
			category: "payment",
			matchedHost: "paypal.com",
		});
		expect(isProtectedWebMcpUrl("https://api.paystack.com/charge")).toEqual({
			protected: true,
			category: "payment",
			matchedHost: "paystack.com",
		});
		expect(isProtectedWebMcpUrl("https://docs.example.com/guide")).toEqual({
			protected: false,
		});

		expect(() => assertWebMcpAllowedUrls(["http://insecure.example.com"])).toThrow(/not HTTPS or loopback/i);
		expect(() => assertWebMcpAllowedUrls(["https://checkout.stripe.com/session"])).toThrow(/protected payment host/i);
		// Main frame benign, iframe is payment/IdP -> still blocked!
		expect(() =>
			assertWebMcpAllowedUrls([
				"https://shop.example.com/cart",
				"https://js.stripe.com/v3/controller.html",
			]),
		).toThrow(/protected payment host/i);
		expect(() =>
			assertWebMcpAllowedUrls([
				"https://portal.example.com/dashboard",
				"https://login.microsoftonline.com/common/oauth2",
			]),
		).toThrow(/protected idp host/i);
	});

	test("sanitizeWebMcpText strips control and bidi chars and enforces max length", () => {
		const dirty = "hello\x00\x07 \u202Eworld\n\t   foo";
		expect(sanitizeWebMcpText(dirty, 64)).toBe("hello world foo");
		expect(sanitizeWebMcpText("a".repeat(200), 128).length).toBe(128);
	});

	test("validateWebMcpPayload rejects oversize, over-deep, and circular payloads", () => {
		expect(validateWebMcpPayload({ ok: true, items: [1, 2, 3] }).bytes).toBeGreaterThan(0);

		const big = { blob: "x".repeat(MAX_WEBMCP_PAYLOAD_BYTES + 10) };
		expect(() => validateWebMcpPayload(big)).toThrow(/exceeds maximum/i);

		let deep: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i <= MAX_WEBMCP_DEPTH + 1; i++) {
			deep = { child: deep };
		}
		expect(() => validateWebMcpPayload(deep)).toThrow(/nesting depth/i);

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => validateWebMcpPayload(cyclic)).toThrow(/circular/i);
	});

	test("listPageWebMcpTools and callPageWebMcpTool support CDP happy path", async () => {
		let detached = false;
		const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const page: WebMcpPageLike = {
			url: () => "https://app.example.com/workspace",
			frames: () => [{ url: () => "https://app.example.com/workspace" }],
			createCDPSession: async () => ({
				send: async (method, params) => {
					calls.push({ method, params });
					if (method === "WebMCP.listTools") {
						return {
							tools: [
								{
									name: "search_docs\u202E",
									description: "Search\x00 project docs",
									inputSchema: { type: "object" },
									annotations: { readOnlyHint: true },
								},
							],
						};
					}
					if (method === "WebMCP.invokeTool") {
						return { hits: [{ id: "d1", title: "Spec" }] };
					}
					return null;
				},
				detach: async () => {
					detached = true;
				},
			}),
			evaluate: async () => {
				throw new Error("Should not hit fallback when CDP succeeds");
			},
		};

		const listed = await listPageWebMcpTools(page);
		expect(listed.source).toBe("cdp");
		expect(listed.origin).toBe("https://app.example.com");
		expect(listed.tools).toEqual([
			{
				name: "search_docs",
				description: "Search project docs",
				inputSchema: { type: "object" },
				readOnlyHint: true,
			},
		]);
		expect(detached).toBe(true);

		const called = await callPageWebMcpTool(page, "search_docs", { q: "spec" });
		expect(called.source).toBe("cdp");
		expect(called.toolName).toBe("search_docs");
		expect(called.result).toEqual({ hits: [{ id: "d1", title: "Spec" }] });
		expect(calls.some(c => c.method === "WebMCP.invokeTool")).toBe(true);
	});

	test("falls back to navigator.modelContext when CDP WebMCP domain is unavailable", async () => {
		const page: WebMcpPageLike = {
			url: () => "http://localhost:3000/demo",
			frames: () => [{ url: () => "http://localhost:3000/demo" }],
			createCDPSession: async () => ({
				send: async () => {
					throw new Error("'WebMCP.listTools' wasn't found");
				},
				detach: async () => undefined,
			}),
			evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
				const prevNav = (globalThis as { navigator?: unknown }).navigator;
				Object.defineProperty(globalThis, "navigator", {
					configurable: true,
					writable: true,
					value: {
						modelContext: {
							listTools: async () => [
								{ name: "create_note", description: "Create a note", readOnlyHint: false },
							],
							callTool: async (name: string, toolArgs: Record<string, unknown>) => ({
								created: true,
								name,
								toolArgs,
							}),
						},
					},
				});
				try {
					return await fn(...args);
				} finally {
					Object.defineProperty(globalThis, "navigator", {
						configurable: true,
						writable: true,
						value: prevNav,
					});
				}
			},
		};

		const listed = await listPageWebMcpTools(page);
		expect(listed.source).toBe("page");
		expect(listed.tools).toHaveLength(1);
		expect(listed.tools[0].name).toBe("create_note");

		const called = await callPageWebMcpTool(page, "create_note", { text: "hello" });
		expect(called.source).toBe("page");
		expect(called.result).toEqual({
			created: true,
			name: "create_note",
			toolArgs: { text: "hello" },
		});
	});

	test("supports Chromium 145+ native WebMCP.enable / toolsAdded / Page.getFrameTree / toolResponded flow", async () => {
		const listeners = new Map<string, Array<(payload: unknown) => void>>();
		const cdpCalls: Array<{ method: string; params?: unknown }> = [];
		const emit = (ev: string, payload: unknown) => {
			for (const cb of listeners.get(ev) ?? []) cb(payload);
		};

		const page: WebMcpPageLike = {
			url: () => "https://modern.example.com/app",
			frames: () => [{ url: () => "https://modern.example.com/app" }],
			createCDPSession: async () => ({
				on: (ev: string, cb: (payload: unknown) => void) => {
					const list = listeners.get(ev) ?? [];
					list.push(cb);
					listeners.set(ev, list);
				},
				off: (ev: string, cb: (payload: unknown) => void) => {
					const list = listeners.get(ev) ?? [];
					listeners.set(
						ev,
						list.filter(item => item !== cb),
					);
				},
				send: async (method: string, params?: unknown) => {
					cdpCalls.push({ method, params });
					if (method === "WebMCP.enable") {
						queueMicrotask(() => {
							emit("WebMCP.toolsAdded", {
								tools: [{ name: "sum_items", description: "Sum items" }],
							});
						});
						return {};
					}
					if (method === "Page.getFrameTree") {
						return { frameTree: { frame: { id: "FRAME-145" } } };
					}
					if (method === "WebMCP.invokeTool") {
						queueMicrotask(() => {
							emit("WebMCP.toolResponded", {
								callId: "call-145",
								output: { total: 99 },
							});
						});
						return { callId: "call-145" };
					}
					throw new Error(`'${method}' wasn't found`);
				},
				detach: async () => undefined,
			}),
			evaluate: async () => {
				throw new Error("Should not hit page fallback when Chromium 145+ CDP succeeds");
			},
		};

		const listed = await listPageWebMcpTools(page);
		expect(listed.source).toBe("cdp");
		expect(listed.tools.map(t => t.name)).toEqual(["sum_items"]);

		const called = await callPageWebMcpTool(page, "sum_items", { values: [40, 59] });
		expect(called.source).toBe("cdp");
		expect(called.result).toEqual({ total: 99 });
		expect(cdpCalls.some(c => c.method === "WebMCP.invokeTool" && (c.params as { frameId?: string })?.frameId === "FRAME-145")).toBe(true);
	});

	test("falls back cleanly from Chromium 145+ WebMCP 'Tool not found' error to page controller", async () => {
		const page: WebMcpPageLike = {
			url: () => "http://127.0.0.1:4123/app",
			frames: () => [{ url: () => "http://127.0.0.1:4123/app" }],
			createCDPSession: async () => ({
				on: () => undefined,
				off: () => undefined,
				send: async (method: string) => {
					if (method === "WebMCP.enable") return {};
					if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "MAIN" } } };
					if (method === "WebMCP.invokeTool") {
						throw new Error("Protocol error (WebMCP.invokeTool): Tool not found");
					}
					throw new Error(`'${method}' wasn't found`);
				},
				detach: async () => undefined,
			}),
			evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => {
				const prevWin = (globalThis as { __webmcp__?: unknown }).__webmcp__;
				(globalThis as { __webmcp__?: unknown }).__webmcp__ = {
					callTool: async (name: string, a: Record<string, unknown>) => ({ via: "window.__webmcp__", name, a }),
				};
				try {
					return await fn(...args);
				} finally {
					(globalThis as { __webmcp__?: unknown }).__webmcp__ = prevWin;
				}
			},
		};

		const res = await callPageWebMcpTool(page, "custom_js_tool", { x: 1 });
		expect(res.source).toBe("page");
		expect(res.result).toEqual({ via: "window.__webmcp__", name: "custom_js_tool", a: { x: 1 } });
	});
});
