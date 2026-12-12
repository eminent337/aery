/**
 * Browser WebMCP Guest Bridge (modeled after Antigravity v2.40.0 guestWebMcpController).
 *
 * Allows Aery to discover and invoke structured tools exposed by websites via
 * Chrome CDP `WebMCP.*` or page-level `navigator.modelContext` / `window.__webmcp__`
 * while enforcing strict origin security, IdP/payment blocklists across all
 * frames, payload size/depth caps, and control-char sanitization.
 */

export const MAX_WEBMCP_PAYLOAD_BYTES = 64 * 1024;
export const MAX_WEBMCP_DEPTH = 32;
export const MAX_WEBMCP_NAME_LEN = 128;
export const MAX_WEBMCP_DESC_LEN = 1024;

/** Identity provider hosts where WebMCP invocation is strictly blocked. */
export const PROTECTED_IDP_HOSTS: readonly string[] = [
	"accounts.google.com",
	"login.microsoftonline.com",
	"login.live.com",
	"appleid.apple.com",
	"auth0.com",
	"okta.com",
	"oktapreview.com",
	"duosecurity.com",
	"onelogin.com",
	"login.yahoo.com",
	"id.atlassian.com",
	"signin.aws.amazon.com",
	"accounts.firefox.com",
	"sso.godaddy.com",
];

/** Payment and checkout hosts where WebMCP invocation is strictly blocked. */
export const PROTECTED_PAYMENT_HOSTS: readonly string[] = [
	"stripe.com",
	"checkout.stripe.com",
	"js.stripe.com",
	"paypal.com",
	"braintreegateway.com",
	"braintreepayments.com",
	"adyen.com",
	"squareup.com",
	"squareupsandbox.com",
	"checkout.com",
	"klarna.com",
	"affirm.com",
	"afterpay.com",
	"pay.google.com",
	"pay.amazon.com",
	"shop.app",
	"shopifypay.com",
	"2checkout.com",
	"worldpay.com",
	"cybersource.com",
	"authorize.net",
	"razorpay.com",
	"paddle.com",
	"paystack.com",
	"flutterwave.com",
	"mollie.com",
];

export interface WebMcpToolDef {
	name: string;
	description: string;
	inputSchema?: Record<string, unknown>;
	readOnlyHint?: boolean;
}

export interface WebMcpCdpSessionLike {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	send(method: any, params?: any): Promise<any>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	on?(event: any, listener: (payload: any) => void): unknown;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	off?(event: any, listener: (payload: any) => void): unknown;
	detach?: () => Promise<void>;
}

export interface WebMcpFrameLike {
	url(): string;
}

export interface WebMcpPageLike {
	url(): string;
	frames?(): WebMcpFrameLike[];
	createCDPSession?(): Promise<WebMcpCdpSessionLike>;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	evaluate(fn: (...args: any[]) => any, ...args: any[]): Promise<any>;
}

export interface WebMcpListResult {
	origin: string;
	source: "cdp" | "page" | "none";
	tools: WebMcpToolDef[];
}

export interface WebMcpCallResult {
	origin: string;
	toolName: string;
	source: "cdp" | "page";
	result: unknown;
}

function normalizeHost(rawHost: string): string {
	const lower = rawHost.trim().toLowerCase();
	if (lower.startsWith("[") && lower.endsWith("]")) {
		return lower.slice(1, -1);
	}
	return lower;
}

function hostMatchesList(host: string, list: readonly string[]): string | undefined {
	for (const entry of list) {
		if (host === entry) return entry;
	}
	for (const entry of list) {
		if (host.endsWith(`.${entry}`)) return entry;
	}
	return undefined;
}

/** Allow https:, or http: strictly on loopback hosts (localhost, 127.0.0.1, ::1). */
export function isSecureWebMcpUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === "https:") return true;
		if (parsed.protocol === "http:") {
			const host = normalizeHost(parsed.hostname);
			return host === "localhost" || host === "127.0.0.1" || host === "::1";
		}
		return false;
	} catch {
		return false;
	}
}

/** Check whether a URL belongs to a protected IdP or payment/checkout host. */
export function isProtectedWebMcpUrl(rawUrl: string): {
	protected: boolean;
	category?: "idp" | "payment";
	matchedHost?: string;
} {
	try {
		const parsed = new URL(rawUrl);
		const host = normalizeHost(parsed.hostname);
		if (!host) return { protected: false };
		const idpMatch = hostMatchesList(host, PROTECTED_IDP_HOSTS);
		if (idpMatch) {
			return { protected: true, category: "idp", matchedHost: idpMatch };
		}
		const paymentMatch = hostMatchesList(host, PROTECTED_PAYMENT_HOSTS);
		if (paymentMatch) {
			return { protected: true, category: "payment", matchedHost: paymentMatch };
		}
		return { protected: false };
	} catch {
		return { protected: false };
	}
}

/** Validate the main frame URL (first entry) and all frame URLs against WebMCP security rules. */
export function assertWebMcpAllowedUrls(urls: string[]): void {
	if (!urls.length || !urls[0]) {
		throw new Error("WebMCP requires an active page URL.");
	}
	const mainUrl = urls[0];
	if (!isSecureWebMcpUrl(mainUrl)) {
		throw new Error(
			`WebMCP blocked: origin is not HTTPS or loopback (${mainUrl}).`,
		);
	}
	for (const frameUrl of urls) {
		if (!frameUrl || frameUrl === "about:blank") continue;
		const status = isProtectedWebMcpUrl(frameUrl);
		if (status.protected) {
			throw new Error(
				`WebMCP blocked: protected ${status.category} host detected (${status.matchedHost ?? frameUrl}).`,
			);
		}
	}
}

/** Strip ASCII control characters and Unicode bidi overrides, then truncate cleanly. */
export function sanitizeWebMcpText(raw: string, maxLen: number): string {
	// Strip ASCII C0/DEL control chars and Unicode bidirectional override chars
	const cleaned = raw
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
		.replace(/[\u202A-\u202E\u2066-\u2069]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.slice(0, maxLen);
}

/** Enforce maximum JSON payload byte size (64KB), nesting depth (32), and acyclicity. */
export function validateWebMcpPayload(
	value: unknown,
	opts?: { maxBytes?: number; maxDepth?: number },
): { bytes: number; depth: number } {
	const maxBytes = opts?.maxBytes ?? MAX_WEBMCP_PAYLOAD_BYTES;
	const maxDepth = opts?.maxDepth ?? MAX_WEBMCP_DEPTH;
	const seen = new WeakSet<object>();
	let maxObservedDepth = 0;

	const walk = (node: unknown, depth: number): void => {
		if (depth > maxDepth) {
			throw new Error(`WebMCP payload exceeds maximum nesting depth (${maxDepth}).`);
		}
		if (depth > maxObservedDepth) maxObservedDepth = depth;
		if (node === null || typeof node !== "object") return;
		if (seen.has(node)) {
			throw new Error("WebMCP payload contains circular references.");
		}
		seen.add(node);
		try {
			if (Array.isArray(node)) {
				for (const item of node) {
					walk(item, depth + 1);
				}
			} else {
				for (const val of Object.values(node as Record<string, unknown>)) {
					walk(val, depth + 1);
				}
			}
		} finally {
			seen.delete(node);
		}
	};

	walk(value, 0);

	const encoded = value === undefined ? "null" : JSON.stringify(value);
	if (encoded === undefined) {
		throw new Error("WebMCP payload is not JSON-serializable.");
	}
	const bytes = Buffer.byteLength(encoded, "utf8");
	if (bytes > maxBytes) {
		throw new Error(
			`WebMCP payload size (${bytes} bytes) exceeds maximum (${maxBytes} bytes).`,
		);
	}
	return { bytes, depth: maxObservedDepth };
}

function collectFrameUrls(page: WebMcpPageLike): string[] {
	const mainUrl = typeof page.url === "function" ? page.url() : String(page.url ?? "");
	const childUrls = (page.frames?.() ?? [])
		.map(f => {
			if (!f) return "";
			const maybeUrl = (f as { url?: unknown }).url;
			if (typeof maybeUrl === "function") return String((maybeUrl as () => unknown).call(f) ?? "");
			return typeof maybeUrl === "string" ? maybeUrl : "";
		})
		.filter((u): u is string => typeof u === "string" && u.length > 0 && u !== mainUrl);
	return [mainUrl, ...childUrls];
}

function sanitizeToolList(rawTools: unknown): WebMcpToolDef[] {
	if (!Array.isArray(rawTools)) return [];
	const out: WebMcpToolDef[] = [];
	const seenNames = new Set<string>();
	for (const entry of rawTools) {
		if (!entry || typeof entry !== "object") continue;
		const rec = entry as Record<string, unknown>;
		const rawName = typeof rec.name === "string" ? rec.name : "";
		const name = sanitizeWebMcpText(rawName, MAX_WEBMCP_NAME_LEN);
		if (!name || seenNames.has(name)) continue;
		seenNames.add(name);
		const rawDesc = typeof rec.description === "string" ? rec.description : "";
		const description = sanitizeWebMcpText(rawDesc, MAX_WEBMCP_DESC_LEN);
		const inputSchema =
			rec.inputSchema && typeof rec.inputSchema === "object" && !Array.isArray(rec.inputSchema)
				? (rec.inputSchema as Record<string, unknown>)
				: undefined;
		const readOnlyHint =
			typeof rec.readOnlyHint === "boolean"
				? rec.readOnlyHint
				: rec.annotations &&
					  typeof rec.annotations === "object" &&
					  typeof (rec.annotations as Record<string, unknown>).readOnlyHint === "boolean"
					? Boolean((rec.annotations as Record<string, unknown>).readOnlyHint)
					: undefined;
		out.push({
			name,
			description,
			...(inputSchema ? { inputSchema } : {}),
			...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
		});
	}
	return out;
}

function isUnsupportedCdpError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return /wasn't found|not found|unsupported|unknown method|not supported|not implemented|domain is not enabled|invalid parameters/i.test(
		msg,
	);
}

/** Discover WebMCP tools registered on the active page via Chromium 145+ CDP `WebMCP.enable` (`toolsAdded`), legacy `WebMCP.listTools`, or `navigator.modelContext`. */
export async function listPageWebMcpTools(page: WebMcpPageLike): Promise<WebMcpListResult> {
	const urls = collectFrameUrls(page);
	assertWebMcpAllowedUrls(urls);
	const origin = new URL(urls[0]).origin;

	if (typeof page.createCDPSession === "function") {
		let cdp: WebMcpCdpSessionLike | undefined;
		try {
			cdp = await page.createCDPSession();
			const collectedCdpTools: unknown[] = [];
			const onToolsAdded = (payload: { tools?: unknown } | undefined) => {
				if (Array.isArray(payload?.tools)) {
					collectedCdpTools.push(...payload.tools);
				}
			};

			let enableSucceeded = false;
			if (typeof cdp.on === "function") {
				cdp.on("WebMCP.toolsAdded", onToolsAdded);
			}
			try {
				const enableRes = await cdp.send("WebMCP.enable");
				if (enableRes !== undefined && enableRes !== null) {
					enableSucceeded = true;
				}
				if (enableSucceeded && typeof cdp.on === "function") {
					await new Promise(resolve => setTimeout(resolve, 120));
				}
			} catch (enableErr) {
				if (!isUnsupportedCdpError(enableErr)) {
					throw enableErr;
				}
			} finally {
				if (typeof cdp.off === "function") {
					cdp.off("WebMCP.toolsAdded", onToolsAdded);
				}
			}

			if (collectedCdpTools.length > 0) {
				const tools = sanitizeToolList(collectedCdpTools);
				validateWebMcpPayload(tools);
				return { origin, source: "cdp", tools };
			}

			try {
				const res = (await cdp.send("WebMCP.listTools")) as Record<string, unknown> | undefined;
				const tools = sanitizeToolList(res?.tools ?? res);
				if (tools.length > 0) {
					validateWebMcpPayload(tools);
					return { origin, source: "cdp", tools };
				}
			} catch (listErr) {
				if (!isUnsupportedCdpError(listErr)) {
					throw listErr;
				}
			}
		} catch (err) {
			if (!isUnsupportedCdpError(err)) {
				throw err;
			}
		} finally {
			if (cdp?.detach) {
				await cdp.detach().catch(() => undefined);
			}
		}
	}

	const rawPageTools = await page.evaluate(async () => {
		const nav = (globalThis as unknown as { navigator?: Record<string, unknown> }).navigator;
		const win = globalThis as unknown as Record<string, unknown>;
		const mc = (nav?.modelContext ?? win.__webmcp__) as
			| {
					getTools?: () => unknown;
					listTools?: () => unknown;
					tools?: unknown;
			  }
			| undefined;
		if (!mc) return { found: false, tools: [] };
		if (typeof mc.listTools === "function") {
			const res = await mc.listTools();
			return { found: true, tools: Array.isArray(res) ? res : (res as { tools?: unknown })?.tools ?? [] };
		}
		if (typeof mc.getTools === "function") {
			const res = await mc.getTools();
			return { found: true, tools: Array.isArray(res) ? res : (res as { tools?: unknown })?.tools ?? [] };
		}
		if (Array.isArray(mc.tools)) {
			return { found: true, tools: mc.tools };
		}
		return { found: false, tools: [] };
	});

	const found = Boolean((rawPageTools as { found?: boolean })?.found);
	const tools = sanitizeToolList((rawPageTools as { tools?: unknown })?.tools);
	validateWebMcpPayload(tools);
	return {
		origin,
		source: found || tools.length ? "page" : "none",
		tools,
	};
}

/** Invoke a named WebMCP tool on the active page with validated arguments and timeout enforcement. */
export async function callPageWebMcpTool(
	page: WebMcpPageLike,
	toolName: string,
	args: Record<string, unknown> = {},
	timeoutMs = 30_000,
): Promise<WebMcpCallResult> {
	const name = sanitizeWebMcpText(toolName, MAX_WEBMCP_NAME_LEN);
	if (!name) {
		throw new Error("WebMCP tool name must not be empty.");
	}
	validateWebMcpPayload(args);

	const urls = collectFrameUrls(page);
	assertWebMcpAllowedUrls(urls);
	const origin = new URL(urls[0]).origin;
	const clampedTimeout = Math.min(Math.max(timeoutMs, 500), 60_000);

	const withTimeout = async <T>(promise: Promise<T>): Promise<T> => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error(`WebMCP tool "${name}" timed out after ${clampedTimeout}ms`)),
						clampedTimeout,
					);
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	};

	if (typeof page.createCDPSession === "function") {
		let cdp: WebMcpCdpSessionLike | undefined;
		try {
			cdp = await page.createCDPSession();
			try {
				await cdp.send("WebMCP.enable");
			} catch (enableErr) {
				if (!isUnsupportedCdpError(enableErr)) {
					throw enableErr;
				}
			}

			let frameId: string | undefined;
			try {
				const tree = (await cdp.send("Page.getFrameTree")) as
					| { frameTree?: { frame?: { id?: unknown } } }
					| undefined;
				if (typeof tree?.frameTree?.frame?.id === "string" && tree.frameTree.frame.id) {
					frameId = tree.frameTree.frame.id;
				}
			} catch {
				// Optional on non-Chromium mock CDP sessions
			}

			const respondedEvents: Array<Record<string, unknown>> = [];
			let resolveWaiter: ((ev: Record<string, unknown>) => void) | undefined;
			let pendingCallId: string | undefined;
			const onToolResponded = (payload: Record<string, unknown>) => {
				if (!payload || typeof payload !== "object") return;
				if (pendingCallId && payload.callId === pendingCallId && resolveWaiter) {
					const fn = resolveWaiter;
					resolveWaiter = undefined;
					fn(payload);
					return;
				}
				respondedEvents.push(payload);
			};

			if (typeof cdp.on === "function") {
				cdp.on("WebMCP.toolResponded", onToolResponded);
			}
			try {
				const invokeParams = frameId
					? { frameId, toolName: name, input: args }
					: { name, arguments: args };
				const rawCdpResult = await withTimeout(cdp.send("WebMCP.invokeTool", invokeParams));

				let finalResult: unknown = rawCdpResult;
				if (
					rawCdpResult &&
					typeof rawCdpResult === "object" &&
					typeof (rawCdpResult as { callId?: unknown }).callId === "string" &&
					(rawCdpResult as { output?: unknown }).output === undefined &&
					(rawCdpResult as { result?: unknown }).result === undefined &&
					typeof cdp.on === "function"
				) {
					const callId = String((rawCdpResult as { callId: string }).callId);
					pendingCallId = callId;
					const buffered = respondedEvents.find(ev => ev.callId === callId);
					const ev =
						buffered ??
						(await withTimeout(
							new Promise<Record<string, unknown>>(resolve => {
								resolveWaiter = resolve;
							}),
						).catch(async err => {
							await cdp?.send("WebMCP.cancelInvocation", { callId }).catch(() => undefined);
							throw err;
						}));
					if (ev.errorText || ev.exception) {
						throw new Error(
							`WebMCP tool "${name}" failed: ${String(ev.errorText ?? JSON.stringify(ev.exception))}`,
						);
					}
					finalResult = ev.output ?? ev.result ?? ev;
				}

				validateWebMcpPayload(finalResult);
				return { origin, toolName: name, source: "cdp", result: finalResult };
			} finally {
				if (typeof cdp.off === "function") {
					cdp.off("WebMCP.toolResponded", onToolResponded);
				}
			}
		} catch (err) {
			if (!isUnsupportedCdpError(err)) {
				throw err;
			}
		} finally {
			if (cdp?.detach) {
				await cdp.detach().catch(() => undefined);
			}
		}
	}

	const pageResult = await withTimeout(
		page.evaluate(
			async (targetName: string, targetArgs: Record<string, unknown>) => {
				const nav = (globalThis as unknown as { navigator?: Record<string, unknown> }).navigator;
				const win = globalThis as unknown as Record<string, unknown>;
				const mc = (nav?.modelContext ?? win.__webmcp__) as
					| {
							callTool?: (n: string, a: Record<string, unknown>) => Promise<unknown> | unknown;
							invokeTool?: (opts: { name: string; input?: Record<string, unknown>; arguments?: Record<string, unknown> }) => Promise<unknown> | unknown;
							executeTool?: (n: string, a: Record<string, unknown>) => Promise<unknown> | unknown;
					  }
					| undefined;
				if (!mc) {
					throw new Error("Page does not expose navigator.modelContext or __webmcp__.");
				}
				if (typeof mc.callTool === "function") {
					return await mc.callTool(targetName, targetArgs);
				}
				if (typeof mc.executeTool === "function") {
					return await mc.executeTool(targetName, targetArgs);
				}
				if (typeof mc.invokeTool === "function") {
					return await mc.invokeTool({ name: targetName, input: targetArgs, arguments: targetArgs });
				}
				throw new Error("Page WebMCP controller does not implement callTool/invokeTool.");
			},
			name,
			args,
		),
	);

	validateWebMcpPayload(pageResult);
	return { origin, toolName: name, source: "page", result: pageResult };
}
