/**
 * Ephemeral Zero-Egress Worker Bootstrap for Bounded Browser Scripts.
 *
 * Strips and shadows network/runtime globals (`fetch`, `WebSocket`, `Bun`,
 * `process`, `require`, etc.) before compiling user code into an isolated
 * `AsyncFunction` that can communicate ONLY via the provided `browser` proxy
 * and `sleep(ms)` over postMessage RPC.
 */

const hostPostMessage = globalThis.postMessage.bind(globalThis);

const STRIPPED_GLOBALS = [
	"fetch",
	"WebSocket",
	"XMLHttpRequest",
	"EventSource",
	"importScripts",
	"Bun",
	"process",
	"require",
	"Worker",
	"SharedWorker",
	"BroadcastChannel",
	"caches",
	"indexedDB",
	"Deno",
] as const;

for (const key of STRIPPED_GLOBALS) {
	try {
		delete (globalThis as Record<string, unknown>)[key];
	} catch {
		// Ignore non-deletable properties
	}
	try {
		Object.defineProperty(globalThis, key, {
			value: undefined,
			writable: false,
			configurable: false,
		});
	} catch {
		// Some runtime globals are non-configurable; parameter shadowing below still blocks access
	}
}

const RPC_METHODS = [
	"url",
	"title",
	"observe",
	"text",
	"exists",
	"attribute",
	"waitFor",
	"extract",
	"webmcpListTools",
	"goto",
	"click",
	"clickElement",
	"fill",
	"type",
	"press",
	"select",
	"scroll",
	"webmcpCallTool",
	"screenshot",
] as const;

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
	...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

let nextRpcId = 1;
const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

function invokeRpc(method: string, args: unknown[]): Promise<unknown> {
	const id = nextRpcId++;
	return new Promise((resolve, reject) => {
		pendingRpc.set(id, { resolve, reject });
		hostPostMessage({ type: "rpc", id, method, args });
	});
}

function buildBrowserProxy(): Readonly<Record<string, (...args: unknown[]) => Promise<unknown>>> {
	const proxy: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
	for (const method of RPC_METHODS) {
		proxy[method] = (...args: unknown[]) => invokeRpc(method, args);
	}
	return Object.freeze(proxy);
}

function buildSafeLogs(): { logs: string[]; consoleProxy: Readonly<Record<string, (...args: unknown[]) => void>> } {
	const logs: string[] = [];
	let totalBytes = 0;
	const append = (level: string, args: unknown[]) => {
		if (logs.length >= 64 || totalBytes >= 8192) return;
		const line = args
			.map(item => {
				if (typeof item === "string") return item;
				try {
					return JSON.stringify(item);
				} catch {
					return String(item);
				}
			})
			.join(" ");
		const entry = (level === "log" ? line : `[${level}] ${line}`).slice(0, 512);
		logs.push(entry);
		totalBytes += entry.length;
	};
	const consoleProxy = Object.freeze({
		log: (...args: unknown[]) => append("log", args),
		info: (...args: unknown[]) => append("info", args),
		warn: (...args: unknown[]) => append("warn", args),
		error: (...args: unknown[]) => append("error", args),
	});
	return { logs, consoleProxy };
}

function cloneResultSafe(value: unknown): unknown {
	if (value === undefined) return undefined;
	try {
		return JSON.parse(JSON.stringify(value)) as unknown;
	} catch {
		return String(value);
	}
}

(globalThis as unknown as { onmessage: (event: MessageEvent<Record<string, unknown>>) => Promise<void> }).onmessage = async (
	event: MessageEvent<Record<string, unknown>>,
) => {
	const msg = event.data;
	if (!msg || typeof msg !== "object") return;

	if (msg.type === "rpc_reply") {
		const id = Number(msg.id);
		const entry = pendingRpc.get(id);
		if (!entry) return;
		pendingRpc.delete(id);
		if (msg.ok) {
			entry.resolve(msg.value);
		} else {
			const err = new Error(String(msg.message || "RPC error")) as Error & { code?: string };
			if (typeof msg.code === "string") err.code = msg.code;
			entry.reject(err);
		}
		return;
	}

	if (msg.type === "exec") {
		const code = typeof msg.code === "string" ? msg.code : "";
		const browserProxy = buildBrowserProxy();
		const sleepFn = (ms: number) => invokeRpc("sleep", [ms]);
		const { logs, consoleProxy } = buildSafeLogs();

		try {
			if (/\bimport\s*\(/.test(code)) {
				throw Object.assign(new Error("Dynamic import() is forbidden in bounded script mode."), {
					code: "POLICY_DENIED",
				});
			}

			const fn = new AsyncFunction(
				"browser",
				"sleep",
				"console",
				"fetch",
				"WebSocket",
				"XMLHttpRequest",
				"EventSource",
				"importScripts",
				"Bun",
				"process",
				"require",
				"Worker",
				"SharedWorker",
				"BroadcastChannel",
				"globalThis",
				"self",
				"window",
				"global",
				"Deno",
				"Buffer",
				`"use strict";\n${code}`,
			);

			const rawResult = await fn(browserProxy, sleepFn, consoleProxy);
			hostPostMessage({ type: "done", value: cloneResultSafe(rawResult), logs });
		} catch (err) {
			const errObj = err as { code?: unknown; message?: unknown } | undefined;
			hostPostMessage({
				type: "error",
				code: typeof errObj?.code === "string" ? errObj.code : "SCRIPT_ERROR",
				message: err instanceof Error ? err.message : String(err),
				logs,
			});
		}
	}
};
