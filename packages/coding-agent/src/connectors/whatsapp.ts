/**
 * WhatsApp Linked-Device Connector Bridge.
 *
 * Mirrors Aery's Telegram/Slack connectors (`src/connectors/telegram.ts`) and
 * integrates directly with `UnifiedThreadBridge` so WhatsApp messages from
 * allowlisted JIDs flow into the owner's unified thread.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@aryee337/aery-utils";
import type { UnifiedThreadBridge } from "./unified-thread";

/**
 * Render a scannable terminal QR code if `qrcode` is installed; otherwise
 * return the raw payload string so the user can still inspect/render it.
 */
export async function renderTerminalQr(payload: string): Promise<string> {
	try {
		const qrMod = (await import("qrcode")) as {
			toString?: (text: string, opts: { type: "terminal"; small?: boolean }) => Promise<string>;
			default?: { toString?: (text: string, opts: { type: "terminal"; small?: boolean }) => Promise<string> };
		};
		const toStringFn = qrMod.toString ?? qrMod.default?.toString;
		if (toStringFn) {
			return await toStringFn(payload, { type: "terminal", small: true });
		}
	} catch {
		// `qrcode` optional package not installed; fall back to plain payload.
	}
	return `[QR payload - install 'qrcode' package for terminal rendering]\n${payload}`;
}

export async function renderQrSvg(payload: string): Promise<string> {
	const qrMod = (await import("qrcode")) as {
		toString?: (text: string, opts: { type: "svg"; margin?: number; width?: number }) => Promise<string>;
		default?: {
			toString?: (text: string, opts: { type: "svg"; margin?: number; width?: number }) => Promise<string>;
		};
	};
	const toStringFn = qrMod.toString ?? qrMod.default?.toString;
	if (!toStringFn) {
		throw new Error("qrcode package does not expose toString");
	}
	return toStringFn(payload, { type: "svg", margin: 2, width: 320 });
}

export interface WhatsAppBrowserQrHandle {
	url: string;
	waitForLinked: Promise<{ linked: boolean; reason: string }>;
	stop: () => Promise<void>;
}

/**
 * Start a live WhatsApp Baileys pairing session backed by a local high-contrast
 * SVG QR page (`127.0.0.1:<ephemeral-port>/whatsapp-qr`) that auto-refreshes
 * when WhatsApp rotates QR codes and resolves as soon as the phone links.
 */
export async function startWhatsAppQrPairingSession(options: {
	authDir: string;
	timeoutMs?: number;
	openBrowser?: boolean;
	moduleLoader?: () => Promise<unknown>;
}): Promise<WhatsAppBrowserQrHandle> {
	const adapter = new BaileysWhatsAppAdapter({
		authDir: options.authDir,
		moduleLoader: options.moduleLoader,
	});
	const timeoutMs = options.timeoutMs ?? 120_000;
	let latestQrSvg = "<p>Connecting to WhatsApp servers...</p>";
	let linked = false;
	let done = false;

	let resolveLinked!: (res: { linked: boolean; reason: string }) => void;
	const waitForLinked = new Promise<{ linked: boolean; reason: string }>(resolve => {
		resolveLinked = resolve;
	});

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/status") {
				return new Response(JSON.stringify({ linked, done }), {
					headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
				});
			}
			const html = linked
				? `<!doctype html><html><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="background:#1e293b;padding:32px;border-radius:14px;text-align:center"><h1 style="color:#4ade80">WhatsApp Linked!</h1><p>Aery is now paired with your WhatsApp account. You may close this tab.</p></div></body></html>`
				: `<!doctype html><html><head><meta http-equiv="refresh" content="5" /><title>Aery WhatsApp QR Pairing</title></head><body style="font-family:system-ui;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="background:#1e293b;padding:32px;border-radius:14px;text-align:center;max-width:400px"><h1 style="margin:0 0 8px">Link WhatsApp to Aery</h1><p style="color:#94a3b8;font-size:14px;margin:0 0 20px">Open WhatsApp -> <b>Linked Devices</b> -> <b>Link a Device</b> and scan this QR code.</p><div style="background:#fff;padding:16px;border-radius:12px;display:inline-block">${latestQrSvg}</div><p style="color:#64748b;font-size:12px;margin-top:16px">Auto-refreshes every 5s until linked.</p></div></body></html>`;
			return new Response(html, {
				headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
			});
		},
	});

	const pageUrl = `http://127.0.0.1:${server.port}/whatsapp-qr`;

	const finish = (isLinked: boolean, reason: string) => {
		if (done) return;
		done = true;
		linked = isLinked;
		clearTimeout(timer);
		resolveLinked({ linked: isLinked, reason });
		setTimeout(() => {
			void server.stop();
		}, 3000);
	};

	const timer = setTimeout(() => {
		void adapter.disconnect().catch(() => {});
		finish(false, `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for QR scan.`);
	}, timeoutMs);

	// Wait for the first QR payload (or immediate open if already linked) before opening the browser
	let gotQr = false;
	await new Promise<void>((resolveFirstQr, rejectFirstQr) => {
		const firstTimer = setTimeout(() => rejectFirstQr(new Error("Timed out waiting for WhatsApp QR.")), 20_000);
		void adapter
			.connect({
				onQr: payload => {
					gotQr = true;
					void renderQrSvg(payload).then(svg => {
						latestQrSvg = svg;
						clearTimeout(firstTimer);
						resolveFirstQr();
					});
				},
				onConnectionChange: state => {
					if (state === "open") {
						clearTimeout(firstTimer);
						resolveFirstQr();
						// Give Baileys 4s after "open" to finish initial device sync & creds.update.
						setTimeout(() => {
							finish(true, "WhatsApp linked successfully!");
						}, 4_000);
					}
				},
				onMessage: () => {},
			})
			.catch(err => {
				clearTimeout(firstTimer);
				rejectFirstQr(err);
			});
	});

	if (options.openBrowser !== false && gotQr) {
		const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
		const openerArgs = process.platform === "win32" ? ["/c", "start", "", pageUrl] : [pageUrl];
		try {
			Bun.spawn([opener, ...openerArgs], { stdout: "ignore", stderr: "ignore" });
		} catch {
			// Headless host; user can open pageUrl manually.
		}
	}

	return {
		url: pageUrl,
		waitForLinked,
		stop: async () => {
			clearTimeout(timer);
			await adapter.disconnect().catch(() => {});
			void server.stop();
		},
	};
}

export interface WhatsAppIncomingMessage {
	jid: string;
	senderName?: string;
	text: string;
	timestamp?: number;
}

export interface WhatsAppTransportAdapter {
	connect(callbacks: {
		onQr: (qrPayload: string) => void;
		onMessage: (msg: WhatsAppIncomingMessage) => Promise<void> | void;
	}): Promise<void>;
	sendMessage(jid: string, text: string): Promise<string | void>;
	disconnect(): Promise<void>;
}

export interface WhatsAppConnectorOptions {
	allowedJids: string[];
	transport: WhatsAppTransportAdapter;
	bridge?: UnifiedThreadBridge;
	onQr?: (qr: string) => void;
	onPrompt: (text: string, jid: string) => Promise<string>;
}

export class WhatsAppConnector {
	readonly #allowed: Set<string>;
	readonly #transport: WhatsAppTransportAdapter;
	readonly #bridge?: UnifiedThreadBridge;
	readonly #onQr?: (qr: string) => void;
	readonly #onPrompt: (text: string, jid: string) => Promise<string>;
	#connected = false;

	constructor(options: WhatsAppConnectorOptions) {
		this.#allowed = new Set(options.allowedJids.map(j => j.trim().toLowerCase()));
		this.#transport = options.transport;
		this.#bridge = options.bridge;
		this.#onQr = options.onQr;
		this.#onPrompt = options.onPrompt;
	}

	isAllowed(jid: string): boolean {
		const normalized = jid.trim().toLowerCase().replace(/:\d+@/, "@");
		return this.#allowed.size === 0 || this.#allowed.has(normalized);
	}

	async start(): Promise<void> {
		if (this.#connected) return;
		await this.#transport.connect({
			onQr: qr => this.#onQr?.(qr),
			onMessage: async msg => {
				await this.handleIncoming(msg);
			},
		});
		this.#connected = true;
	}

	async handleIncoming(msg: WhatsAppIncomingMessage): Promise<{ handled: boolean; reply?: string }> {
		if (!this.isAllowed(msg.jid)) {
			return { handled: false };
		}
		const text = msg.text.trim();
		if (!text) return { handled: false };

		if (this.#bridge) {
			await this.#bridge.publish({ channel: "telegram", role: "owner", content: `[WhatsApp] ${text}` });
		}
		let reply: string;
		try {
			logger.debug("WhatsApp incoming prompt", { jid: msg.jid, textLen: text.length });
			reply = await this.#onPrompt(text, msg.jid);
		} catch (err) {
			logger.warn("WhatsApp prompt failed", { jid: msg.jid, error: err instanceof Error ? err.message : String(err) });
			reply = `${AERY_WHATSAPP_REPLY_PREFIX}Error: ${err instanceof Error ? err.message : String(err)}`;
		}
		await this.#transport.sendMessage(msg.jid, reply);
		logger.debug("WhatsApp reply sent", { jid: msg.jid, replyLen: reply.length });
		if (this.#bridge) {
			await this.#bridge.publish({ channel: "telegram", role: "assistant", content: reply });
		}
		return { handled: true, reply };
	}

	async stop(): Promise<void> {
		if (!this.#connected) return;
		this.#connected = false;
		await this.#transport.disconnect();
	}
}

export interface BaileysAdapterOptions {
	authDir: string;
	moduleLoader?: () => Promise<unknown>;
	/** Automatically reconnect with exponential backoff on disconnect or laptop wake. */
	autoReconnect?: boolean;
	reconnectBaseDelayMs?: number;
	reconnectMaxDelayMs?: number;
	/** Wall-clock drift check interval to detect laptop sleep/wake cycles. Set 0 to disable. */
	wakeCheckIntervalMs?: number;
}

const WHATSAPP_LOGGED_OUT_STATUS = 401;

const LIBSIGNAL_NOISE_PATTERNS = [
	"Closing session:",
	"Closing open session",
	"Opening session:",
	"Removing old closed session:",
	"Decrypted message with closed session",
	"Failed to decrypt message with any known session",
	"Session error:",
	"Bad MAC",
];

let libsignalNoiseSuppressed = false;

/**
 * `libsignal` (used internally by Baileys) writes ratchet debug/MAC noise
 * directly to `console.log` / `console.error`, bypassing Baileys' silent logger
 * and corrupting the interactive TUI. Filter only those exact libsignal lines.
 */
export function suppressLibsignalConsoleNoise(): void {
	if (libsignalNoiseSuppressed) return;
	libsignalNoiseSuppressed = true;
	const isNoise = (args: unknown[]): boolean => {
		const first = typeof args[0] === "string" ? args[0] : "";
		if (!first) return false;
		return LIBSIGNAL_NOISE_PATTERNS.some(p => first.includes(p));
	};
	for (const method of ["log", "info", "warn", "error"] as const) {
		const orig = console[method].bind(console);
		console[method] = (...args: unknown[]) => {
			if (isNoise(args)) return;
			orig(...args);
		};
	}
}

/**
 * Concrete WhatsApp Linked-Device adapter backed by `@whiskeysockets/baileys`.
 * Persists multi-file auth state under `authDir` so scanning the QR once keeps
 * Aery linked across restarts.
 */
export class BaileysWhatsAppAdapter implements WhatsAppTransportAdapter {
	readonly #authDir: string;
	readonly #moduleLoader?: () => Promise<unknown>;
	readonly #autoReconnect: boolean;
	readonly #reconnectBaseDelayMs: number;
	readonly #reconnectMaxDelayMs: number;
	readonly #wakeCheckIntervalMs: number;
	#sock: {
		sendMessage?: (jid: string, content: Record<string, unknown>) => Promise<unknown>;
		groupFetchAllParticipating?: () => Promise<Record<string, { id: string; subject?: string }>>;
		groupMetadata?: (jid: string) => Promise<{
			id: string;
			subject?: string;
			desc?: string;
			owner?: string;
			creation?: number;
			participants?: Array<{ id: string; admin?: string | null }>;
		}>;
		onWhatsApp?: (...jids: string[]) => Promise<Array<{ exists?: boolean; jid?: string }>>;
		end?: (err?: Error) => void;
	} | null = null;
	#callbacks: {
		onQr: (qrPayload: string) => void;
		onMessage: (msg: WhatsAppIncomingMessage) => Promise<void> | void;
		onConnectionChange?: (state: "open" | "close" | "connecting") => void;
	} | null = null;
	#connectionState: "open" | "close" | "connecting" = "close";
	#disposed = false;
	#reconnectAttempt = 0;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#wakeTimer: ReturnType<typeof setInterval> | null = null;
	#lastWakeTick = 0;

	constructor(options: BaileysAdapterOptions) {
		this.#authDir = options.authDir;
		this.#moduleLoader = options.moduleLoader;
		this.#autoReconnect = options.autoReconnect ?? false;
		this.#reconnectBaseDelayMs = Math.max(50, options.reconnectBaseDelayMs ?? 2_000);
		this.#reconnectMaxDelayMs = Math.max(this.#reconnectBaseDelayMs, options.reconnectMaxDelayMs ?? 30_000);
		this.#wakeCheckIntervalMs = options.wakeCheckIntervalMs ?? 15_000;
	}

	isConnected(): boolean {
		return this.#connectionState === "open" && this.#sock !== null;
	}

	#clearReconnectTimer(): void {
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
	}

	#clearWakeTimer(): void {
		if (this.#wakeTimer) {
			clearInterval(this.#wakeTimer);
			this.#wakeTimer = null;
		}
	}

	#startWakeMonitor(): void {
		if (!this.#autoReconnect || this.#wakeCheckIntervalMs <= 0 || this.#wakeTimer) return;
		this.#lastWakeTick = Date.now();
		this.#wakeTimer = setInterval(() => {
			if (this.#disposed) {
				this.#clearWakeTimer();
				return;
			}
			const now = Date.now();
			const elapsed = now - this.#lastWakeTick;
			this.#lastWakeTick = now;
			// A large wall-clock jump indicates the machine just woke from sleep/hibernate.
			if (elapsed > this.#wakeCheckIntervalMs * 2.5 && this.#callbacks) {
				this.#connectionState = "connecting";
				this.#reconnectAttempt = 0;
				this.#clearReconnectTimer();
				try {
					this.#sock?.end?.();
				} catch {
					// Ignore socket teardown errors after sleep.
				}
				this.#sock = null;
				this.#scheduleReconnect(1_000);
			}
		}, this.#wakeCheckIntervalMs);
		if (typeof this.#wakeTimer === "object" && "unref" in this.#wakeTimer) {
			this.#wakeTimer.unref();
		}
	}

	#scheduleReconnect(overrideDelayMs?: number): void {
		if (this.#disposed || !this.#autoReconnect || !this.#callbacks) return;
		if (this.#reconnectTimer) return;
		const delay =
			overrideDelayMs ??
			Math.min(this.#reconnectBaseDelayMs * 2 ** this.#reconnectAttempt, this.#reconnectMaxDelayMs);
		this.#reconnectAttempt = Math.min(this.#reconnectAttempt + 1, 10);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (this.#disposed || !this.#callbacks) return;
			void this.connect(this.#callbacks).catch(() => {
				// Network may still be coming up after laptop wake; keep backing off.
				this.#scheduleReconnect();
			});
		}, delay);
		if (typeof this.#reconnectTimer === "object" && "unref" in this.#reconnectTimer) {
			this.#reconnectTimer.unref();
		}
	}

	async connect(callbacks: {
		onQr: (qrPayload: string) => void;
		onMessage: (msg: WhatsAppIncomingMessage) => Promise<void> | void;
		onConnectionChange?: (state: "open" | "close" | "connecting") => void;
	}): Promise<void> {
		this.#disposed = false;
		this.#callbacks = callbacks;
		this.#clearReconnectTimer();
		this.#connectionState = "connecting";
		suppressLibsignalConsoleNoise();
		let mod: Record<string, unknown>;
		try {
			const loader =
				this.#moduleLoader ?? (async () => import(/* @vite-ignore */ ("@whiskeysockets/baileys" as string)));
			mod = (await loader()) as Record<string, unknown>;
		} catch {
			throw new Error(
				"WhatsApp QR pairing requires '@whiskeysockets/baileys'. Install it with: bun add @whiskeysockets/baileys qrcode",
			);
		}

		const makeWASocket = (mod.default ?? mod.makeWASocket) as (opts: Record<string, unknown>) => {
			ev: { on: (event: string, handler: (...args: unknown[]) => void) => void };
			sendMessage: (jid: string, content: Record<string, unknown>) => Promise<unknown>;
			groupFetchAllParticipating?: () => Promise<Record<string, { id: string; subject?: string }>>;
			groupMetadata?: (jid: string) => Promise<{
				id: string;
				subject?: string;
				desc?: string;
				owner?: string;
				creation?: number;
				participants?: Array<{ id: string; admin?: string | null }>;
			}>;
			onWhatsApp?: (...jids: string[]) => Promise<Array<{ exists?: boolean; jid?: string }>>;
			end?: (err?: Error) => void;
		};
		const useMultiFileAuthState = mod.useMultiFileAuthState as (dir: string) => Promise<{
			state: unknown;
			saveCreds: () => Promise<void>;
		}>;
		const fetchLatestBaileysVersion = mod.fetchLatestBaileysVersion as
			| (() => Promise<{ version: [number, number, number] }>)
			| undefined;

		let version: [number, number, number] | undefined;
		if (fetchLatestBaileysVersion) {
			try {
				const latest = await fetchLatestBaileysVersion();
				version = latest.version;
			} catch {
				// Fall back to Baileys bundled default version if offline.
			}
		}

		const noop = () => {};
		const silentLogger: Record<string, unknown> = {
			level: "silent",
			trace: noop,
			debug: noop,
			info: noop,
			warn: noop,
			error: noop,
			fatal: noop,
			child: () => silentLogger,
		};

		fs.mkdirSync(this.#authDir, { recursive: true, mode: 0o700 });
		const { state, saveCreds } = await useMultiFileAuthState(this.#authDir);
		const sock = makeWASocket({
			auth: state,
			...(version ? { version } : {}),
			printQRInTerminal: false,
			logger: silentLogger,
			browser: ["Aery", "Desktop", "1.0.0"],
		});
		this.#sock = sock;

		sock.ev.on("creds.update", () => {
			void saveCreds();
		});
		sock.ev.on("messaging-history.set", (data: unknown) => {
			const payload = data as {
				chats?: Array<{
					id?: string;
					name?: string;
					lidJid?: string;
					pnJid?: string;
					phoneNumber?: string;
					unreadCount?: number;
					conversationTimestamp?: number | { low?: number; toNumber?: () => number };
				}>;
				contacts?: Array<{
					id?: string;
					lid?: string;
					name?: string;
					notify?: string;
					pnJid?: string;
					phoneNumber?: string;
				}>;
				messages?: Array<{
					key?: { id?: string; remoteJid?: string; remoteJidAlt?: string; participant?: string; fromMe?: boolean };
					pushName?: string;
					message?: Record<string, unknown>;
					messageTimestamp?: number | { low?: number; toNumber?: () => number };
				}>;
			};
			const lidToPn = new Map<string, { jid: string; phone: string }>();
			const linkLidPn = (lidRaw?: string, pnRaw?: string) => {
				if (!lidRaw) return;
				const lidNorm = normalizeJidNoDevice(lidRaw);
				if (!lidNorm.endsWith("@lid")) return;
				const pnInfo = phoneDigitsToPnJid(pnRaw);
				if (pnInfo) lidToPn.set(lidNorm, pnInfo);
			};
			for (const ct of payload?.contacts ?? []) {
				linkLidPn(ct.lid ?? ct.id, ct.pnJid ?? ct.phoneNumber ?? (ct.id?.endsWith("@s.whatsapp.net") ? ct.id : undefined));
			}
			for (const c of payload?.chats ?? []) {
				linkLidPn(c.lidJid ?? c.id, c.pnJid ?? c.phoneNumber);
			}

			const updates: WhatsAppChatSummary[] = [];
			for (const c of payload?.chats ?? []) {
				if (!c.id) continue;
				const rawId = normalizeJidNoDevice(c.id);
				const pnInfo = rawId.endsWith("@lid")
					? (phoneDigitsToPnJid(c.pnJid) ?? phoneDigitsToPnJid(c.phoneNumber) ?? lidToPn.get(rawId))
					: phoneDigitsToPnJid(rawId);
				const jid = rawId.endsWith("@lid") && pnInfo ? pnInfo.jid : rawId;
				const altJid = rawId.endsWith("@lid") && pnInfo
					? rawId
					: c.lidJid
						? normalizeJidNoDevice(c.lidJid)
						: undefined;
				const lastMessageAt = toUnixTimestampMs(c.conversationTimestamp);
				updates.push({
					jid,
					...(altJid ? { altJid } : {}),
					...(pnInfo ? { phone: pnInfo.phone } : {}),
					name: c.name || pnInfo?.phone || jid.split("@")[0] || jid,
					hasChat: true,
					unreadCount: typeof c.unreadCount === "number" ? c.unreadCount : undefined,
					...(lastMessageAt ? { lastMessageAt } : {}),
				});
			}
			for (const ct of payload?.contacts ?? []) {
				if (!ct.id) continue;
				const rawId = normalizeJidNoDevice(ct.id);
				const pnInfo = rawId.endsWith("@lid")
					? (phoneDigitsToPnJid(ct.pnJid) ?? phoneDigitsToPnJid(ct.phoneNumber) ?? lidToPn.get(rawId))
					: (phoneDigitsToPnJid(rawId) ?? phoneDigitsToPnJid(ct.pnJid) ?? phoneDigitsToPnJid(ct.phoneNumber));
				const jid = rawId.endsWith("@lid") && pnInfo ? pnInfo.jid : rawId;
				const altJid = rawId.endsWith("@lid") && pnInfo
					? rawId
					: ct.lid
						? normalizeJidNoDevice(ct.lid)
						: undefined;
				const displayName = ct.name || ct.notify || pnInfo?.phone;
				if (!displayName) continue;
				updates.push({
					jid,
					...(altJid ? { altJid } : {}),
					...(pnInfo ? { phone: pnInfo.phone } : {}),
					name: displayName,
					hasChat: false,
				});
			}
			if (updates.length > 0) upsertWhatsAppChatCache(this.#authDir, updates);

			const readableSet = new Set(loadReadableWhatsAppChats(this.#authDir));
			if (readableSet.size > 0) {
				const msgUpdates: WhatsAppCachedMessage[] = [];
				for (const m of payload?.messages ?? []) {
					const rawJid = m.key?.remoteJid;
					if (!rawJid) continue;
					const normalized = normalizeJidNoDevice(rawJid);
					const alt = m.key?.remoteJidAlt ? normalizeJidNoDevice(m.key.remoteJidAlt) : undefined;
					const mappedPn = normalized.endsWith("@lid") ? lidToPn.get(normalized)?.jid : undefined;
					const targetReadable =
						readableSet.has(normalized)
							? normalized
							: alt && readableSet.has(alt)
								? alt
								: mappedPn && readableSet.has(mappedPn)
									? mappedPn
									: null;
					if (!targetReadable) continue;
					const text = extractWhatsAppMessageText(m.message);
					if (!text.trim()) continue;
					const timestampMs = toUnixTimestampMs(m.messageTimestamp) ?? Date.now();
					msgUpdates.push({
						id: m.key?.id ?? `${targetReadable}-${Math.floor(timestampMs / 1000)}`,
						jid: targetReadable,
						sender:
							m.pushName ||
							m.key?.participant?.split("@")[0] ||
							(m.key?.fromMe ? "You" : targetReadable.split("@")[0] || targetReadable),
						fromMe: Boolean(m.key?.fromMe),
						text: text.trim(),
						timestamp: timestampMs,
					});
				}
				if (msgUpdates.length > 0) upsertWhatsAppMessageCache(this.#authDir, msgUpdates);
			}
		});
		sock.ev.on("chats.upsert", (chats: unknown) => {
			if (!Array.isArray(chats)) return;
			const updates: WhatsAppChatSummary[] = [];
			for (const c of chats as Array<{
				id?: string;
				name?: string;
				lidJid?: string;
				pnJid?: string;
				phoneNumber?: string;
				unreadCount?: number;
				conversationTimestamp?: number | { low?: number; toNumber?: () => number };
			}>) {
				if (!c.id) continue;
				const rawId = normalizeJidNoDevice(c.id);
				const pnInfo = rawId.endsWith("@lid")
					? (phoneDigitsToPnJid(c.pnJid) ?? phoneDigitsToPnJid(c.phoneNumber))
					: phoneDigitsToPnJid(rawId);
				const jid = rawId.endsWith("@lid") && pnInfo ? pnInfo.jid : rawId;
				const altJid = rawId.endsWith("@lid") && pnInfo
					? rawId
					: c.lidJid
						? normalizeJidNoDevice(c.lidJid)
						: undefined;
				const lastMessageAt = toUnixTimestampMs(c.conversationTimestamp);
				updates.push({
					jid,
					...(altJid ? { altJid } : {}),
					...(pnInfo ? { phone: pnInfo.phone } : {}),
					name: c.name || pnInfo?.phone || jid.split("@")[0] || jid,
					hasChat: true,
					unreadCount: typeof c.unreadCount === "number" ? c.unreadCount : undefined,
					...(lastMessageAt ? { lastMessageAt } : {}),
				});
			}
			if (updates.length > 0) upsertWhatsAppChatCache(this.#authDir, updates);
		});
		sock.ev.on("contacts.upsert", (contacts: unknown) => {
			if (!Array.isArray(contacts)) return;
			const updates: WhatsAppChatSummary[] = [];
			for (const ct of contacts as Array<{
				id?: string;
				lid?: string;
				name?: string;
				notify?: string;
				pnJid?: string;
				phoneNumber?: string;
			}>) {
				if (!ct.id) continue;
				const rawId = normalizeJidNoDevice(ct.id);
				const pnInfo = rawId.endsWith("@lid")
					? (phoneDigitsToPnJid(ct.pnJid) ?? phoneDigitsToPnJid(ct.phoneNumber))
					: (phoneDigitsToPnJid(rawId) ?? phoneDigitsToPnJid(ct.pnJid) ?? phoneDigitsToPnJid(ct.phoneNumber));
				const jid = rawId.endsWith("@lid") && pnInfo ? pnInfo.jid : rawId;
				const altJid = rawId.endsWith("@lid") && pnInfo
					? rawId
					: ct.lid
						? normalizeJidNoDevice(ct.lid)
						: undefined;
				const name = ct.name || ct.notify || pnInfo?.phone;
				if (name) {
					updates.push({
						jid,
						...(altJid ? { altJid } : {}),
						...(pnInfo ? { phone: pnInfo.phone } : {}),
						name,
						hasChat: false,
					});
				}
			}
			if (updates.length > 0) upsertWhatsAppChatCache(this.#authDir, updates);
		});
		sock.ev.on("connection.update", (update: unknown) => {
			if (this.#sock !== sock) return;
			const u = update as {
				qr?: string;
				connection?: "open" | "close" | "connecting";
				lastDisconnect?: { error?: { output?: { statusCode?: number } } };
			};
			if (u?.qr) {
				callbacks.onQr(u.qr);
			}
			if (u?.connection) {
				this.#connectionState = u.connection;
				if (u.connection === "open") {
					this.#reconnectAttempt = 0;
					this.#clearReconnectTimer();
					this.#startWakeMonitor();
					callbacks.onConnectionChange?.("open");
					return;
				}
				if (u.connection === "close") {
					const statusCode = u.lastDisconnect?.error?.output?.statusCode;
					if (statusCode === 515 && !this.#disposed) {
						// WhatsApp requires a single stream restart right after QR scan completes.
						void this.connect(callbacks).catch(() => {
							this.#scheduleReconnect();
						});
						return;
					}
					if (this.#autoReconnect && !this.#disposed && statusCode !== WHATSAPP_LOGGED_OUT_STATUS) {
						callbacks.onConnectionChange?.("connecting");
						this.#scheduleReconnect();
						return;
					}
					callbacks.onConnectionChange?.("close");
					return;
				}
				callbacks.onConnectionChange?.(u.connection);
			}
		});
		sock.ev.on("messages.upsert", (upsert: unknown) => {
			if (this.#sock !== sock) return;
			const payload = upsert as {
				type?: string;
				messages?: Array<{
					key?: { id?: string; remoteJid?: string; remoteJidAlt?: string; fromMe?: boolean };
					pushName?: string;
					message?: Record<string, unknown>;
					messageTimestamp?: number | { low?: number; toNumber?: () => number };
				}>;
			};
			const isNotify = !payload?.type || payload.type === "notify";
			const isAppend = payload?.type === "append";
			if (!isNotify && !isAppend) return;
			const selfJids = new Set(getSelfWhatsAppJids(this.#authDir));
			const now = Date.now();
			for (const m of payload?.messages ?? []) {
				const rawJid = m.key?.remoteJid;
				if (!rawJid) continue;
				const normalizedJid = normalizeJidNoDevice(rawJid);
				const altJid = m.key?.remoteJidAlt ? normalizeJidNoDevice(m.key.remoteJidAlt) : undefined;
				const timestampMs = toUnixTimestampMs(m.messageTimestamp) ?? now;
				const pnInfo =
					phoneDigitsToPnJid(normalizedJid) ?? (altJid ? phoneDigitsToPnJid(altJid) : null);
				const cacheJid = normalizedJid.endsWith("@lid") && pnInfo ? pnInfo.jid : normalizedJid;
				const cacheAltJid = normalizedJid.endsWith("@lid") && pnInfo ? normalizedJid : altJid;

				upsertWhatsAppChatCache(this.#authDir, [
					{
						jid: cacheJid,
						...(cacheAltJid ? { altJid: cacheAltJid } : {}),
						...(pnInfo ? { phone: pnInfo.phone } : {}),
						name: m.pushName || pnInfo?.phone || cacheJid.split("@")[0] || cacheJid,
						hasChat: true,
						lastMessageAt: timestampMs,
					},
				]);
				const readableSet = new Set(loadReadableWhatsAppChats(this.#authDir));
				const targetReadable =
					readableSet.has(normalizedJid)
						? normalizedJid
						: altJid && readableSet.has(altJid)
							? altJid
							: readableSet.has(cacheJid)
								? cacheJid
								: null;
				if (targetReadable) {
					const extractedForCache = extractWhatsAppMessageText(m.message);
					if (extractedForCache.trim()) {
						upsertWhatsAppMessageCache(this.#authDir, [
							{
								id: m.key?.id ?? `${targetReadable}-${timestampMs}`,
								jid: targetReadable,
								sender:
									m.pushName ||
									(m.key as { participant?: string } | undefined)?.participant?.split("@")[0] ||
									(m.key?.fromMe ? "You" : targetReadable.split("@")[0] || targetReadable),
								fromMe: Boolean(m.key?.fromMe),
								text: extractedForCache.trim(),
								timestamp: timestampMs,
							},
						]);
					}
				}
				const msgId = m.key?.id;
				if (msgId && (this.#sentMessageIds.has(msgId) || this.#processedMessageIds.has(msgId))) continue;
				const isSelfChat = selfJids.has(normalizedJid) || (altJid ? selfJids.has(altJid) : false);
				// In Baileys v7, phone-sent Message Yourself frames can arrive as type="append" with fromMe=true.
				// Accept recent (<90s) self-chat append frames while ignoring old history syncs.
				if (isAppend && (!isSelfChat || now - timestampMs > 90_000)) continue;
				if (m.key?.fromMe && !isSelfChat) continue;
				const text = extractWhatsAppMessageText(m.message);
				if (!text.trim()) continue;
				if (text.startsWith(AERY_WHATSAPP_REPLY_PREFIX)) continue;
				if (msgId) {
					this.#processedMessageIds.add(msgId);
					if (this.#processedMessageIds.size > 300) {
						const first = this.#processedMessageIds.values().next().value;
						if (first) this.#processedMessageIds.delete(first);
					}
				}
				void callbacks.onMessage({
					jid: normalizedJid,
					senderName: m.pushName,
					text,
					timestamp: timestampMs,
				});
			}
		});
	}

	readonly #sentMessageIds = new Set<string>();
	readonly #processedMessageIds = new Set<string>();

	async sendMessage(jid: string, text: string): Promise<string> {
		return this.sendRawContent(jid, { text });
	}

	async sendRawContent(jid: string, content: Record<string, unknown>): Promise<string> {
		if (!this.#sock?.sendMessage) {
			throw new Error("WhatsApp socket is not connected.");
		}
		const sent = (await this.#sock.sendMessage(jid, content)) as { key?: { id?: string } } | undefined;
		const id = sent?.key?.id ?? "";
		if (id) {
			this.#sentMessageIds.add(id);
			if (this.#sentMessageIds.size > 200) {
				const first = this.#sentMessageIds.values().next().value;
				if (first) this.#sentMessageIds.delete(first);
			}
		}
		return id;
	}

	async fetchGroups(): Promise<WhatsAppChatSummary[]> {
		if (!this.#sock?.groupFetchAllParticipating) return [];
		try {
			const groups = await this.#sock.groupFetchAllParticipating();
			const result = Object.values(groups).map(g => ({
				jid: g.id,
				name: g.subject || g.id,
				isGroup: true,
				hasChat: true,
			}));
			if (result.length > 0) upsertWhatsAppChatCache(this.#authDir, result);
			return result;
		} catch {
			return [];
		}
	}

	async getGroupMetadata(jid: string): Promise<{
		id: string;
		subject?: string;
		desc?: string;
		owner?: string;
		creation?: number;
		participants?: Array<{ id: string; admin?: string | null }>;
	}> {
		if (!this.#sock?.groupMetadata) {
			throw new Error("WhatsApp socket does not support group metadata queries.");
		}
		return this.#sock.groupMetadata(jid);
	}

	async checkNumbersOnWhatsApp(inputs: string[]): Promise<Array<{ exists?: boolean; jid?: string }>> {
		if (!this.#sock?.onWhatsApp) {
			throw new Error("WhatsApp socket does not support number verification.");
		}
		const clean = inputs.map(n => n.replace(/[^\d]/g, "")).filter(Boolean);
		if (clean.length === 0) return [];
		return this.#sock.onWhatsApp(...clean);
	}

	async disconnect(): Promise<void> {
		this.#disposed = true;
		this.#connectionState = "close";
		this.#clearReconnectTimer();
		this.#clearWakeTimer();
		this.#sock?.end?.();
		this.#sock = null;
	}
}

export const AERY_WHATSAPP_REPLY_PREFIX = "[Aery] ";

/**
 * Recursively unwrap WhatsApp message wrappers (`ephemeralMessage`,
 * `deviceSentMessage`, `viewOnceMessage`, `documentWithCaptionMessage`) so
 * phone-sent `Message Yourself` prompts are always extracted cleanly.
 */
export function extractWhatsAppMessageText(message: unknown, depth = 0): string {
	if (!message || typeof message !== "object" || depth > 5) return "";
	const msg = message as Record<string, unknown>;
	if (typeof msg.conversation === "string" && msg.conversation.trim()) {
		return msg.conversation;
	}
	const ext = msg.extendedTextMessage as { text?: unknown } | undefined;
	if (ext && typeof ext.text === "string" && ext.text.trim()) {
		return ext.text;
	}
	for (const wrapperKey of [
		"deviceSentMessage",
		"ephemeralMessage",
		"viewOnceMessage",
		"viewOnceMessageV2",
		"viewOnceMessageV2Extension",
		"documentWithCaptionMessage",
	]) {
		const wrapped = msg[wrapperKey] as { message?: unknown } | undefined;
		if (wrapped?.message) {
			const inner = extractWhatsAppMessageText(wrapped.message, depth + 1);
			if (inner) return inner;
		}
	}
	for (const mediaKey of ["imageMessage", "videoMessage", "documentMessage"]) {
		const media = msg[mediaKey] as { caption?: unknown } | undefined;
		if (media && typeof media.caption === "string" && media.caption.trim()) {
			return media.caption;
		}
	}
	return "";
}

export function isWhatsAppUsername(input: string): boolean {
	return /^@[a-z0-9._]{3,35}$/i.test(input.trim());
}

export function isWhatsAppJid(input: string): boolean {
	return /^[^@\s]+@(s\.whatsapp\.net|g\.us|lid|c\.us|broadcast|newsletter|bot)$/i.test(input.trim());
}

export function normalizeWhatsAppJid(recipient: string): string {
	const trimmed = recipient.trim();
	if (isWhatsAppUsername(trimmed)) {
		throw new Error(
			`WhatsApp @username recipient (${trimmed}) requires WhatsApp Web (whatsapp action='connect_web') or a resolved JID.`,
		);
	}
	if (isWhatsAppJid(trimmed) || /^[^@\s]+@[^@\s]+$/.test(trimmed)) {
		return trimmed;
	}
	const digits = trimmed.replace(/[^\d]/g, "");
	if (!digits) {
		throw new Error(`Invalid WhatsApp recipient: ${recipient}`);
	}
	return `${digits}@s.whatsapp.net`;
}

export function getSelfWhatsAppJids(authDir: string): string[] {
	const credsFile = path.join(authDir, "creds.json");
	if (!fs.existsSync(credsFile)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(credsFile, "utf8")) as { me?: { id?: string; lid?: string } };
		const jids: string[] = [];
		if (parsed.me?.id) jids.push(parsed.me.id.replace(/:\d+@/, "@"));
		if (parsed.me?.lid) jids.push(parsed.me.lid.replace(/:\d+@/, "@"));
		return jids;
	} catch {
		return [];
	}
}

export function getSelfWhatsAppJid(authDir: string): string | null {
	return getSelfWhatsAppJids(authDir)[0] ?? null;
}

let activeLiveWhatsAppAdapter: BaileysWhatsAppAdapter | null = null;
let activeLiveWhatsAppRunning = false;

const WHATSAPP_AUTO_LISTEN_MARKER = ".auto-listen";

export function isWhatsAppAutoListenEnabled(authDir: string): boolean {
	return fs.existsSync(path.join(authDir, WHATSAPP_AUTO_LISTEN_MARKER));
}

export function setWhatsAppAutoListen(authDir: string, enabled: boolean): void {
	const marker = path.join(authDir, WHATSAPP_AUTO_LISTEN_MARKER);
	try {
		if (enabled) {
			fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(marker, new Date().toISOString(), { mode: 0o600 });
		} else {
			fs.rmSync(marker, { force: true });
		}
	} catch {
		// Best-effort persistence
	}
}

/** Execute a headless `aery -p` turn for an incoming WhatsApp prompt. */
export async function runWhatsAppPromptSubprocess(text: string): Promise<string> {
	const cliEntry = process.argv[1];
	const cmd = cliEntry ? [process.execPath, cliEntry, "-p", text, "--no-session"] : ["aery", "-p", text, "--no-session"];
	const proc = Bun.spawn(cmd, {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	await proc.exited;
	return out.trim() || err.trim() || "Done.";
}

/**
 * Non-blocking auto-start for the live WhatsApp listener on Aery startup when
 * WhatsApp is linked and auto-listen was enabled.
 */
export function maybeAutoStartWhatsAppListener(authDir: string): void {
	if (activeLiveWhatsAppRunning || !getWhatsAppAuthStatus(authDir).linked || !isWhatsAppAutoListenEnabled(authDir)) {
		return;
	}
	void startLiveWhatsAppListener({
		authDir,
		onPrompt: text => runWhatsAppPromptSubprocess(text),
	}).catch(() => {
		// Keep startup silent if WhatsApp is offline or session expired.
	});
}

export function isLiveWhatsAppListenerRunning(): boolean {
	return activeLiveWhatsAppRunning && activeLiveWhatsAppAdapter !== null;
}

export async function stopLiveWhatsAppListener(): Promise<boolean> {
	if (!activeLiveWhatsAppAdapter) {
		activeLiveWhatsAppRunning = false;
		return false;
	}
	const adapter = activeLiveWhatsAppAdapter;
	activeLiveWhatsAppAdapter = null;
	activeLiveWhatsAppRunning = false;
	await adapter.disconnect().catch(() => {});
	return true;
}

/**
 * Start a live always-on WhatsApp listener using the saved `~/.aery/agent/whatsapp-auth/`
 * credentials. By default allowlists your own JID (`Message Yourself`) so strangers
 * cannot prompt your agent.
 */
export async function startLiveWhatsAppListener(options: {
	authDir: string;
	allowedJids?: string[];
	onPrompt: (text: string, jid: string) => Promise<string>;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ selfJid: string | null }> {
	if (!getWhatsAppAuthStatus(options.authDir).linked) {
		throw new Error("WhatsApp is not linked yet. Pair via /settings -> Connect -> WhatsApp first.");
	}
	await stopLiveWhatsAppListener();
	const selfJids = getSelfWhatsAppJids(options.authDir);
	const selfJid = selfJids[0] ?? null;
	const allowed =
		options.allowedJids && options.allowedJids.length > 0
			? options.allowedJids.map(normalizeWhatsAppJid)
			: selfJids;

	const adapter = new BaileysWhatsAppAdapter({
		authDir: options.authDir,
		moduleLoader: options.moduleLoader,
		autoReconnect: true,
	});
	const connector = new WhatsAppConnector({
		allowedJids: allowed,
		transport: adapter,
		onPrompt: async (text, jid) => {
			const reply = await options.onPrompt(text, jid);
			return reply.startsWith(AERY_WHATSAPP_REPLY_PREFIX) ? reply : `${AERY_WHATSAPP_REPLY_PREFIX}${reply}`;
		},
	});

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(
			() => finish(() => reject(new Error("Timed out connecting WhatsApp live listener."))),
			20_000,
		);
		void adapter
			.connect({
				onQr: () => {
					finish(() => reject(new Error("WhatsApp session expired. Please re-pair via QR code.")));
				},
				onConnectionChange: state => {
					if (state === "open") {
						logger.debug("WhatsApp live listener connected", { selfJid });
						finish(resolve);
					} else if (state === "close" && activeLiveWhatsAppAdapter === adapter) {
						// Permanent logout (401) or manual disconnect.
						logger.warn("WhatsApp live listener closed permanently");
						activeLiveWhatsAppRunning = false;
					}
				},
				onMessage: async msg => {
					await connector.handleIncoming(msg);
				},
			})
			.catch(err => {
				finish(() => reject(err));
			});
	});

	activeLiveWhatsAppAdapter = adapter;
	activeLiveWhatsAppRunning = true;
	return { selfJid };
}

/**
 * Send a WhatsApp message using the active live listener socket if running, or
 * a clean one-shot connection if idle.
 */
async function withWhatsAppAdapter<T>(
	options: { authDir: string; moduleLoader?: () => Promise<unknown> },
	fn: (adapter: BaileysWhatsAppAdapter) => Promise<T>,
): Promise<T> {
	if (activeLiveWhatsAppRunning && activeLiveWhatsAppAdapter?.isConnected()) {
		return fn(activeLiveWhatsAppAdapter);
	}
	if (!getWhatsAppAuthStatus(options.authDir).linked) {
		throw new Error("WhatsApp is not linked. Pair in /settings -> Connect -> WhatsApp first.");
	}
	const adapter = new BaileysWhatsAppAdapter({ authDir: options.authDir, moduleLoader: options.moduleLoader });
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out connecting to WhatsApp.")), 20_000);
			void adapter
				.connect({
					onQr: () => {
						clearTimeout(timer);
						reject(new Error("WhatsApp session expired. Please re-pair via QR code."));
					},
					onConnectionChange: state => {
						if (state === "open") {
							clearTimeout(timer);
							resolve();
						}
					},
					onMessage: () => {},
				})
				.catch(err => {
					clearTimeout(timer);
					reject(err);
				});
		});
		const out = await fn(adapter);
		// Brief flush window so WhatsApp servers acknowledge the frame before closing.
		await new Promise(r => setTimeout(r, 1_500));
		return out;
	} finally {
		await adapter.disconnect().catch(() => {});
	}
}

export async function sendWhatsAppMessage(options: {
	authDir: string;
	to: string;
	text: string;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; messageId: string }> {
	const jid = normalizeWhatsAppJid(options.to);
	const messageId = await withWhatsAppAdapter(options, adapter => adapter.sendMessage(jid, options.text));
	return { jid, messageId };
}

export async function editWhatsAppMessage(options: {
	authDir: string;
	to: string;
	messageId: string;
	text: string;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; messageId: string; edited: boolean }> {
	const jid = normalizeWhatsAppJid(options.to);
	const cleanId = options.messageId.trim();
	await withWhatsAppAdapter(options, adapter =>
		adapter.sendRawContent(jid, {
			text: options.text,
			edit: { remoteJid: jid, fromMe: true, id: cleanId },
		}),
	);
	return { jid, messageId: cleanId, edited: true };
}

export async function deleteWhatsAppMessage(options: {
	authDir: string;
	to: string;
	messageId: string;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; messageId: string; deleted: boolean }> {
	const jid = normalizeWhatsAppJid(options.to);
	const cleanId = options.messageId.trim();
	await withWhatsAppAdapter(options, adapter =>
		adapter.sendRawContent(jid, {
			delete: { remoteJid: jid, fromMe: true, id: cleanId },
		}),
	);
	return { jid, messageId: cleanId, deleted: true };
}

export function getWhatsAppAuthStatus(authDir: string): { linked: boolean; authDir: string } {
	const credsFile = path.join(authDir, "creds.json");
	return { linked: fs.existsSync(credsFile), authDir };
}

export function clearWhatsAppAuth(authDir: string): boolean {
	if (!fs.existsSync(authDir)) return false;
	fs.rmSync(authDir, { recursive: true, force: true });
	return true;
}

export interface WhatsAppChatSummary {
	jid: string;
	name: string;
	altJid?: string;
	phone?: string;
	hasChat?: boolean;
	isGroup?: boolean;
	unreadCount?: number;
	lastMessageAt?: number;
}

function normalizeJidNoDevice(jid: string): string {
	return jid.trim().replace(/:\d+@/, "@");
}

/**
 * Extract digit sequence for phone-like WhatsApp inputs or `@s.whatsapp.net` / `@c.us` JIDs.
 * Returns `""` for group/LID/broadcast/newsletter JIDs or alphabetic queries.
 */
export function extractWhatsAppPhoneDigits(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) return "";
	const lower = trimmed.toLowerCase();
	if (lower.includes("@")) {
		if (!lower.endsWith("@s.whatsapp.net") && !lower.endsWith("@c.us")) {
			return "";
		}
		const user = trimmed.split("@")[0]?.replace(/:\d+$/, "") ?? "";
		return user.replace(/[^\d]/g, "");
	}
	if (/[a-z]/i.test(trimmed)) return "";
	return trimmed.replace(/[^\d]/g, "");
}

export function matchesPhoneDigits(haystackDigits: string, queryDigits: string): boolean {
	if (!haystackDigits || queryDigits.length < 7) return false;
	const localQuery = queryDigits.replace(/^0+/, "");
	const localHay = haystackDigits.replace(/^0+/, "");
	if (haystackDigits === queryDigits || (localQuery.length >= 7 && localHay === localQuery)) return true;
	if (haystackDigits.includes(queryDigits)) return true;
	if (localQuery.length >= 7 && haystackDigits.includes(localQuery)) return true;
	const suffixLen = Math.min(9, localQuery.length, localHay.length);
	return suffixLen >= 7 && localHay.slice(-suffixLen) === localQuery.slice(-suffixLen);
}

/**
 * Match a WhatsApp chat/contact against a search query (name, JID, alt JID, or phone number,
 * including space/dash/`+`/leading-zero local variants).
 */
export function matchesWhatsAppQuery(
	candidate: { name?: string; jid?: string; altJid?: string; phone?: string },
	query: string,
): boolean {
	const trimmed = query.trim();
	const lower = trimmed.toLowerCase();
	if (!lower) return true;
	const bareHandle = isWhatsAppUsername(trimmed) ? lower.slice(1) : "";
	const fields = [candidate.name, candidate.jid, candidate.altJid, candidate.phone];
	if (
		fields.some(f => {
			if (!f) return false;
			const fl = f.toLowerCase();
			return fl.includes(lower) || (bareHandle ? fl.includes(bareHandle) : false);
		})
	) {
		return true;
	}
	const qDigits = extractWhatsAppPhoneDigits(query);
	if (qDigits.length >= 7) {
		for (const f of fields) {
			if (!f) continue;
			const fDigits = extractWhatsAppPhoneDigits(f);
			if (matchesPhoneDigits(fDigits, qDigits)) return true;
		}
	}
	return false;
}

/** Convert Baileys numeric or protobuf `Long` timestamps to Unix milliseconds. */
export function toUnixTimestampMs(rawTs: unknown): number | undefined {
	let val = 0;
	if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
		val = rawTs;
	} else if (typeof rawTs === "object" && rawTs !== null) {
		const obj = rawTs as { low?: number; toNumber?: () => number };
		val = typeof obj.toNumber === "function" ? obj.toNumber() : (obj.low ?? 0);
	}
	if (!Number.isFinite(val) || val <= 0) return undefined;
	return val < 1e12 ? val * 1000 : val;
}

function phoneDigitsToPnJid(raw?: string): { jid: string; phone: string } | null {
	if (!raw) return null;
	const digits = raw.includes("@") ? extractWhatsAppPhoneDigits(raw) : raw.replace(/[^\d]/g, "");
	if (digits.length < 7) return null;
	return { jid: `${digits}@s.whatsapp.net`, phone: `+${digits}` };
}

function chatRankScore(c: WhatsAppChatSummary): number {
	if (c.hasChat === true || Boolean(c.lastMessageAt) || Boolean(c.unreadCount) || c.isGroup) return 1;
	if (c.hasChat === false) return -1;
	return 0;
}

function sortWhatsAppChatSummaries(chats: WhatsAppChatSummary[]): WhatsAppChatSummary[] {
	return [...chats].sort((a, b) => {
		const tsDiff = (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0);
		if (tsDiff !== 0) return tsDiff;
		const scoreDiff = chatRankScore(b) - chatRankScore(a);
		if (scoreDiff !== 0) return scoreDiff;
		return (b.unreadCount ?? 0) - (a.unreadCount ?? 0);
	});
}

function getChatCachePath(authDir: string): string {
	return path.join(authDir, "chats-cache.json");
}

export function loadWhatsAppChatCache(authDir: string): WhatsAppChatSummary[] {
	const file = getChatCachePath(authDir);
	if (!fs.existsSync(file)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as WhatsAppChatSummary[];
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function upsertWhatsAppChatCache(authDir: string, updates: WhatsAppChatSummary[]): void {
	try {
		fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
		const existing = loadWhatsAppChatCache(authDir);
		const map = new Map<string, WhatsAppChatSummary>();
		const altIndex = new Map<string, string>();
		const indexEntry = (entry: WhatsAppChatSummary) => {
			map.set(entry.jid, entry);
			if (entry.altJid) altIndex.set(entry.altJid, entry.jid);
		};
		for (const item of existing) {
			indexEntry(item);
		}
		for (const u of updates) {
			if (!u.jid || u.jid === "status@broadcast") continue;
			const uJid = normalizeJidNoDevice(u.jid);
			const uAlt = u.altJid ? normalizeJidNoDevice(u.altJid) : undefined;
			let targetJid = uJid;
			let prev = map.get(uJid);
			if (!prev && uAlt && map.has(uAlt)) {
				prev = map.get(uAlt);
				if (uJid.endsWith("@s.whatsapp.net") && uAlt.endsWith("@lid")) {
					map.delete(uAlt);
				} else {
					targetJid = uAlt;
				}
			} else if (!prev && altIndex.has(uJid)) {
				const canonKey = altIndex.get(uJid)!;
				prev = map.get(canonKey);
				targetJid = canonKey;
			}

			const prevUser = prev?.jid.split("@")[0] ?? "";
			const uUser = targetJid.split("@")[0] ?? "";
			const uHasRealName = Boolean(u.name && u.name !== uUser && !u.jid.endsWith("@lid"));
			const prevHasRealName = Boolean(prev?.name && prev.name !== prevUser && !prev.jid.endsWith("@lid"));
			const resolvedName = uHasRealName
				? u.name
				: prevHasRealName
					? prev!.name
					: u.phone || prev?.phone || u.name || prev?.name || targetJid;

			const hasChat =
				prev?.hasChat === true || u.hasChat === true ? true : (u.hasChat ?? prev?.hasChat);
			const mergedAlt =
				(uAlt && uAlt !== targetJid ? uAlt : undefined) ??
				(prev?.altJid && prev.altJid !== targetJid ? prev.altJid : undefined);
			const mergedPhone = u.phone ?? prev?.phone;
			const nextEntry: WhatsAppChatSummary = {
				jid: targetJid,
				name: resolvedName,
				...(mergedAlt ? { altJid: mergedAlt } : {}),
				...(mergedPhone ? { phone: mergedPhone } : {}),
				...(hasChat !== undefined ? { hasChat } : {}),
				isGroup: u.isGroup ?? prev?.isGroup ?? targetJid.endsWith("@g.us"),
				unreadCount: u.unreadCount ?? prev?.unreadCount,
				lastMessageAt: Math.max(u.lastMessageAt ?? 0, prev?.lastMessageAt ?? 0) || undefined,
			};
			indexEntry(nextEntry);
		}
		const sorted = sortWhatsAppChatSummaries([...map.values()]);
		fs.writeFileSync(getChatCachePath(authDir), JSON.stringify(sorted, null, 2), { mode: 0o600 });
	} catch {
		// Best-effort cache write
	}
}

const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".mp3": "audio/mpeg",
	".ogg": "audio/ogg",
	".m4a": "audio/mp4",
	".wav": "audio/wav",
	".pdf": "application/pdf",
	".txt": "text/plain",
	".md": "text/markdown",
	".csv": "text/csv",
	".json": "application/json",
	".zip": "application/zip",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function buildWhatsAppMediaPayload(
	filePath: string,
	caption?: string,
): { payload: Record<string, unknown>; mediaType: "image" | "video" | "audio" | "document"; fileName: string; mimetype: string } {
	if (!fs.existsSync(filePath)) {
		throw new Error(`File not found: ${filePath}`);
	}
	const buffer = fs.readFileSync(filePath);
	const fileName = path.basename(filePath);
	const ext = path.extname(fileName).toLowerCase();
	const mimetype = MIME_BY_EXT[ext] ?? "application/octet-stream";

	if (mimetype.startsWith("image/")) {
		return {
			mediaType: "image",
			fileName,
			mimetype,
			payload: { image: buffer, mimetype, ...(caption ? { caption } : {}) },
		};
	}
	if (mimetype.startsWith("video/")) {
		return {
			mediaType: "video",
			fileName,
			mimetype,
			payload: { video: buffer, mimetype, ...(caption ? { caption } : {}) },
		};
	}
	if (mimetype.startsWith("audio/")) {
		return {
			mediaType: "audio",
			fileName,
			mimetype,
			payload: { audio: buffer, mimetype },
		};
	}
	return {
		mediaType: "document",
		fileName,
		mimetype,
		payload: { document: buffer, mimetype, fileName, ...(caption ? { caption } : {}) },
	};
}

export async function sendWhatsAppFile(options: {
	authDir: string;
	to: string;
	filePath: string;
	caption?: string;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; fileName: string; mediaType: string }> {
	const jid = normalizeWhatsAppJid(options.to);
	const { payload, mediaType, fileName } = buildWhatsAppMediaPayload(options.filePath, options.caption);

	if (activeLiveWhatsAppRunning && activeLiveWhatsAppAdapter?.isConnected()) {
		await activeLiveWhatsAppAdapter.sendRawContent(jid, payload);
		return { jid, fileName, mediaType };
	}
	if (!getWhatsAppAuthStatus(options.authDir).linked) {
		throw new Error("WhatsApp is not linked. Pair in /settings -> Connect -> WhatsApp first.");
	}
	const adapter = new BaileysWhatsAppAdapter({ authDir: options.authDir, moduleLoader: options.moduleLoader });
	try {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Timed out connecting to WhatsApp.")), 20_000);
			void adapter
				.connect({
					onQr: () => {
						clearTimeout(timer);
						reject(new Error("WhatsApp session expired. Please re-pair via QR code."));
					},
					onConnectionChange: state => {
						if (state === "open") {
							clearTimeout(timer);
							resolve();
						}
					},
					onMessage: () => {},
				})
				.catch(err => {
					clearTimeout(timer);
					reject(err);
				});
		});
		await adapter.sendRawContent(jid, payload);
		await new Promise(r => setTimeout(r, 2_500));
		return { jid, fileName, mediaType };
	} finally {
		await adapter.disconnect().catch(() => {});
	}
}

export async function listWhatsAppChats(options: {
	authDir: string;
	query?: string;
	limit?: number;
	refresh?: boolean;
	moduleLoader?: () => Promise<unknown>;
}): Promise<WhatsAppChatSummary[]> {
	let chats = loadWhatsAppChatCache(options.authDir);
	if ((chats.length === 0 || options.refresh) && getWhatsAppAuthStatus(options.authDir).linked) {
		if (activeLiveWhatsAppRunning && activeLiveWhatsAppAdapter?.isConnected()) {
			await activeLiveWhatsAppAdapter.fetchGroups();
			chats = loadWhatsAppChatCache(options.authDir);
		} else {
			const adapter = new BaileysWhatsAppAdapter({ authDir: options.authDir, moduleLoader: options.moduleLoader });
			try {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("Timed out syncing WhatsApp chats.")), 25_000);
					void adapter
						.connect({
							onQr: () => {
								clearTimeout(timer);
								reject(new Error("WhatsApp session expired. Please re-pair via QR code."));
							},
							onConnectionChange: state => {
								if (state === "open") {
									clearTimeout(timer);
									resolve();
								}
							},
							onMessage: () => {},
						})
						.catch(err => {
							clearTimeout(timer);
							reject(err);
						});
				});
				await adapter.fetchGroups();
				// Wait briefly for initial history/contacts sync frames
				await new Promise(r => setTimeout(r, 3_000));
				chats = loadWhatsAppChatCache(options.authDir);
			} catch (err) {
				if (chats.length === 0) throw err;
			} finally {
				await adapter.disconnect().catch(() => {});
			}
		}
	}

	chats = sortWhatsAppChatSummaries(chats);
	const selfJid = getSelfWhatsAppJid(options.authDir);
	if (selfJid && !chats.some(c => c.jid === selfJid)) {
		chats = [{ jid: selfJid, name: "Message Yourself (You)", isGroup: false, hasChat: true }, ...chats];
	}

	const q = options.query?.trim();
	const filtered = q ? chats.filter(c => matchesWhatsAppQuery(c, q)) : chats;
	return filtered.slice(0, Math.min(Math.max(options.limit ?? 25, 1), 100));
}

export interface WhatsAppCachedMessage {
	id: string;
	jid: string;
	sender: string;
	fromMe: boolean;
	text: string;
	timestamp: number;
}

const MAX_CACHED_MESSAGES_PER_CHAT = 200;

/**
 * Privacy allowlist of WhatsApp chat/group JIDs the user explicitly permitted
 * Aery to read & cache (`~/.aery/agent/whatsapp-auth/readable-chats.json`).
 * Messages from all other chats are never cached to disk.
 */
export function loadReadableWhatsAppChats(authDir: string): string[] {
	const file = path.join(authDir, "readable-chats.json");
	if (!fs.existsSync(file)) return [];
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		return Array.isArray(parsed)
			? parsed.filter((x): x is string => typeof x === "string").map(j => j.replace(/:\d+@/, "@"))
			: [];
	} catch {
		return [];
	}
}

export function allowReadableWhatsAppChat(authDir: string, jid: string): string[] {
	const normalized = jid.replace(/:\d+@/, "@");
	const set = new Set(loadReadableWhatsAppChats(authDir));
	set.add(normalized);
	const list = Array.from(set);
	fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(authDir, "readable-chats.json"), JSON.stringify(list, null, 2), { mode: 0o600 });
	return list;
}

export function revokeReadableWhatsAppChat(authDir: string, jid: string): string[] {
	const normalized = jid.replace(/:\d+@/, "@");
	const list = loadReadableWhatsAppChats(authDir).filter(x => x !== normalized);
	fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(authDir, "readable-chats.json"), JSON.stringify(list, null, 2), { mode: 0o600 });
	// Also purge any cached messages for the revoked chat immediately
	const store = loadWhatsAppMessageCache(authDir);
	if (store[normalized]) {
		delete store[normalized];
		fs.writeFileSync(path.join(authDir, "messages-cache.json"), JSON.stringify(store, null, 2), { mode: 0o600 });
	}
	return list;
}

function pickReadableChatLabel(matched: WhatsAppChatSummary): string {
	const jidUser = matched.jid.split("@")[0] ?? "";
	const isOpaqueLid = matched.jid.endsWith("@lid") && (!matched.name || matched.name === jidUser);
	if (isOpaqueLid) {
		if (matched.phone) return matched.phone;
		if (matched.altJid) {
			const altDigits = extractWhatsAppPhoneDigits(matched.altJid);
			if (altDigits.length >= 7) return `+${altDigits}`;
		}
	}
	return matched.name;
}

function findMatchingWhatsAppChat(chats: WhatsAppChatSummary[], chatQuery: string): WhatsAppChatSummary | undefined {
	const query = chatQuery.trim();
	const lower = query.toLowerCase();
	const qDigits = extractWhatsAppPhoneDigits(query);
	return (
		chats.find(c => c.jid.toLowerCase() === lower || c.altJid?.toLowerCase() === lower) ??
		chats.find(c => c.name.toLowerCase() === lower) ??
		(qDigits.length >= 7
			? chats.find(c => {
					const qLocal = qDigits.replace(/^0+/, "");
					for (const f of [c.jid, c.altJid, c.phone, c.name]) {
						if (!f) continue;
						const fDigits = extractWhatsAppPhoneDigits(f);
						if (!fDigits) continue;
						if (fDigits === qDigits || (qLocal.length >= 7 && fDigits.replace(/^0+/, "") === qLocal)) {
							return true;
						}
					}
					return false;
				})
			: undefined) ??
		chats.find(c => matchesWhatsAppQuery(c, query))
	);
}

function formatUnresolvedChatLabel(query: string, jid: string): string {
	const trimmed = query.trim();
	const lower = trimmed.toLowerCase();
	if (lower.endsWith("@s.whatsapp.net") || lower.endsWith("@c.us")) {
		const digits = extractWhatsAppPhoneDigits(trimmed);
		if (digits) return `+${digits}`;
	}
	return trimmed || jid;
}

export function resolveWhatsAppChatTarget(
	authDir: string,
	chatQuery: string,
): { jid: string; chatName: string } | null {
	const query = chatQuery.trim();
	if (!query) return null;
	const chats = loadWhatsAppChatCache(authDir);
	const matched = findMatchingWhatsAppChat(chats, query);
	if (matched) {
		return { jid: normalizeJidNoDevice(matched.jid), chatName: pickReadableChatLabel(matched) };
	}
	if (isWhatsAppUsername(query)) {
		return { jid: query.toLowerCase(), chatName: query };
	}
	if (isWhatsAppJid(query) || /^[^@\s]+@[^@\s]+$/.test(query) || /^\+?\d[\d\s()-]{6,}$/.test(query)) {
		const jid = normalizeWhatsAppJid(query);
		return { jid, chatName: formatUnresolvedChatLabel(query, jid) };
	}
	return null;
}

export function loadWhatsAppMessageCache(authDir: string): Record<string, WhatsAppCachedMessage[]> {
	const cachePath = path.join(authDir, "messages-cache.json");
	if (!fs.existsSync(cachePath)) return {};
	try {
		const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, WhatsAppCachedMessage[]>;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

export function upsertWhatsAppMessageCache(authDir: string, incoming: WhatsAppCachedMessage[]): void {
	if (incoming.length === 0) return;
	const store = loadWhatsAppMessageCache(authDir);
	for (const msg of incoming) {
		if (!msg.jid || !msg.text) continue;
		const key = msg.jid.replace(/:\d+@/, "@");
		const existing = store[key] ?? [];
		const byId = new Map<string, WhatsAppCachedMessage>();
		for (const item of existing) byId.set(item.id, item);
		byId.set(msg.id, { ...msg, jid: key });
		const merged = Array.from(byId.values())
			.sort((a, b) => a.timestamp - b.timestamp)
			.slice(-MAX_CACHED_MESSAGES_PER_CHAT);
		store[key] = merged;
	}
	fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
	fs.writeFileSync(path.join(authDir, "messages-cache.json"), JSON.stringify(store, null, 2), { mode: 0o600 });
}

/**
 * Read cached/synced messages for a WhatsApp chat or group.
 * `chat` may be a JID (`120363...@g.us`), phone number, or partial chat/group
 * name (e.g. `"MM20 Alumni"`).
 */
export async function readWhatsAppMessages(options: {
	authDir: string;
	chat: string;
	limit?: number;
	refresh?: boolean;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; chatName: string; messages: WhatsAppCachedMessage[] }> {
	const query = options.chat.trim();
	if (!query) {
		throw new Error("Provide a chat name, group name, phone number, or JID.");
	}

	// Resolve chat JID from chat cache (or normalize directly if JID / phone)
	let chats = loadWhatsAppChatCache(options.authDir);
	if (chats.length === 0 && getWhatsAppAuthStatus(options.authDir).linked) {
		chats = await listWhatsAppChats({
			authDir: options.authDir,
			refresh: true,
			limit: 100,
			moduleLoader: options.moduleLoader,
		});
	}

	const matched = findMatchingWhatsAppChat(chats, query);

	let targetJid: string;
	let chatName: string;
	if (matched) {
		targetJid = normalizeJidNoDevice(matched.jid);
		chatName = pickReadableChatLabel(matched);
	} else if (isWhatsAppUsername(query)) {
		throw new Error(
			`WhatsApp username "${query}" is not in your synced chats yet. Link WhatsApp Web via whatsapp(action="connect_web") to search and open @username chats on demand.`,
		);
	} else if (isWhatsAppJid(query) || /^[^@\s]+@[^@\s]+$/.test(query) || /^\+?\d[\d\s()-]{6,}$/.test(query)) {
		targetJid = normalizeWhatsAppJid(query);
		chatName = formatUnresolvedChatLabel(query, targetJid);
	} else {
		const sample = chats
			.slice(0, 8)
			.map(c => c.name)
			.join(", ");
		throw new Error(
			`WhatsApp chat "${query}" not found in synced chats.${sample ? ` Known chats: ${sample}` : ""}`,
		);
	}

	let store = loadWhatsAppMessageCache(options.authDir);
	let msgs = store[targetJid] ?? [];

	// If no cached messages yet (or refresh requested), open a brief sync window to collect history frames
	if ((msgs.length === 0 || options.refresh) && getWhatsAppAuthStatus(options.authDir).linked) {
		if (!activeLiveWhatsAppRunning) {
			const adapter = new BaileysWhatsAppAdapter({ authDir: options.authDir, moduleLoader: options.moduleLoader });
			try {
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("Timed out syncing WhatsApp messages.")), 15_000);
					void adapter
						.connect({
							onQr: () => {
								clearTimeout(timer);
								reject(new Error("WhatsApp session expired. Please re-pair via QR code."));
							},
							onConnectionChange: state => {
								if (state === "open") {
									clearTimeout(timer);
									resolve();
								}
							},
							onMessage: () => {},
						})
						.catch(err => {
							clearTimeout(timer);
							reject(err);
						});
				});
				await new Promise(r => setTimeout(r, 3_500));
				store = loadWhatsAppMessageCache(options.authDir);
				msgs = store[targetJid] ?? [];
			} finally {
				await adapter.disconnect().catch(() => {});
			}
		}
	}

	const maxCount = Math.min(Math.max(options.limit ?? 20, 1), 100);
	return {
		jid: targetJid,
		chatName,
		messages: msgs.slice(-maxCount),
	};
}

export async function reactWhatsAppMessage(options: {
	authDir: string;
	to: string;
	messageId: string;
	emoji: string;
	fromMe?: boolean;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; messageId: string; emoji: string }> {
	const jid = normalizeWhatsAppJid(options.to);
	const cleanId = options.messageId.trim();
	if (!cleanId) {
		throw new Error("Missing message_id for WhatsApp reaction.");
	}
	await withWhatsAppAdapter(options, adapter =>
		adapter.sendRawContent(jid, {
			react: {
				text: options.emoji,
				key: { remoteJid: jid, id: cleanId, fromMe: Boolean(options.fromMe) },
			},
		}),
	);
	return { jid, messageId: cleanId, emoji: options.emoji };
}

export async function sendWhatsAppPoll(options: {
	authDir: string;
	to: string;
	question: string;
	options: string[];
	selectableCount?: number;
	moduleLoader?: () => Promise<unknown>;
}): Promise<{ jid: string; messageId: string; question: string; optionCount: number }> {
	const jid = normalizeWhatsAppJid(options.to);
	const question = options.question.trim();
	if (!question) {
		throw new Error("Missing poll question ('text').");
	}
	const cleanOptions = options.options.map(o => o.trim()).filter(Boolean);
	if (cleanOptions.length < 2 || cleanOptions.length > 12) {
		throw new Error("WhatsApp polls require between 2 and 12 non-empty 'poll_options'.");
	}
	const selectableCount = Math.min(Math.max(options.selectableCount ?? 1, 1), cleanOptions.length);
	const messageId = await withWhatsAppAdapter(options, adapter =>
		adapter.sendRawContent(jid, {
			poll: {
				name: question,
				values: cleanOptions,
				selectableCount,
			},
		}),
	);
	return { jid, messageId, question, optionCount: cleanOptions.length };
}

export interface WhatsAppGroupInfoResult {
	jid: string;
	subject: string;
	description: string;
	owner?: string;
	createdAt?: string;
	participantCount: number;
	admins: string[];
	participants: Array<{ jid: string; name: string; role: "superadmin" | "admin" | "member" }>;
}

export async function getWhatsAppGroupInfo(options: {
	authDir: string;
	chat: string;
	moduleLoader?: () => Promise<unknown>;
}): Promise<WhatsAppGroupInfoResult> {
	const resolved = resolveWhatsAppChatTarget(options.authDir, options.chat);
	const jid = resolved?.jid ?? normalizeWhatsAppJid(options.chat);
	if (!jid.endsWith("@g.us")) {
		throw new Error(`"${options.chat}" (${jid}) is not a WhatsApp group JID (@g.us).`);
	}
	const meta = await withWhatsAppAdapter(options, adapter => adapter.getGroupMetadata(jid));
	const cache = loadWhatsAppChatCache(options.authDir);
	const nameByJid = new Map<string, string>();
	for (const entry of cache) {
		if (entry.name) {
			nameByJid.set(normalizeJidNoDevice(entry.jid).toLowerCase(), entry.name);
		}
		if (entry.altJid && entry.name) {
			nameByJid.set(normalizeJidNoDevice(entry.altJid).toLowerCase(), entry.name);
		}
	}
	const participants = (meta.participants ?? []).map(p => {
		const pJid = normalizeJidNoDevice(p.id);
		const role: "superadmin" | "admin" | "member" =
			p.admin === "superadmin" ? "superadmin" : p.admin === "admin" ? "admin" : "member";
		const resolvedName = nameByJid.get(pJid.toLowerCase()) ?? pJid.split("@")[0] ?? pJid;
		return { jid: pJid, name: resolvedName, role };
	});
	const admins = participants.filter(p => p.role !== "member").map(p => `${p.name} (${p.jid})`);
	const creationMs = toUnixTimestampMs(meta.creation);
	return {
		jid,
		subject: meta.subject || resolved?.chatName || jid,
		description: meta.desc?.trim() ?? "",
		...(meta.owner ? { owner: normalizeJidNoDevice(meta.owner) } : {}),
		...(creationMs ? { createdAt: new Date(creationMs).toISOString() } : {}),
		participantCount: participants.length,
		admins,
		participants,
	};
}

export async function checkWhatsAppNumbers(options: {
	authDir: string;
	numbers: string[];
	moduleLoader?: () => Promise<unknown>;
}): Promise<Array<{ input: string; exists: boolean; jid?: string }>> {
	const cleanInputs = options.numbers.map(n => n.trim()).filter(Boolean);
	if (cleanInputs.length === 0) {
		throw new Error("Provide at least one phone number to check.");
	}
	const rawResults = await withWhatsAppAdapter(options, adapter => adapter.checkNumbersOnWhatsApp(cleanInputs));
	return cleanInputs.map((input, idx) => {
		const inputDigits = input.replace(/[^\d]/g, "");
		const hit =
			rawResults.find(r => r.jid && inputDigits && extractWhatsAppPhoneDigits(r.jid) === inputDigits) ??
			rawResults[idx];
		return {
			input,
			exists: Boolean(hit?.exists),
			...(hit?.jid ? { jid: normalizeJidNoDevice(hit.jid) } : {}),
		};
	});
}

export function searchCachedWhatsAppMessages(options: {
	authDir: string;
	query: string;
	chat?: string;
	limit?: number;
}): Array<{ jid: string; chatName: string; sender: string; fromMe: boolean; text: string; timestamp: number }> {
	const needle = options.query.trim().toLowerCase();
	if (!needle) {
		throw new Error("Missing search 'query'.");
	}
	const chats = loadWhatsAppChatCache(options.authDir);
	const nameMap = new Map(chats.map(c => [normalizeJidNoDevice(c.jid), c.name]));
	let filterJid: string | undefined;
	if (options.chat?.trim()) {
		const resolved = resolveWhatsAppChatTarget(options.authDir, options.chat.trim());
		filterJid = resolved?.jid;
	}
	const store = loadWhatsAppMessageCache(options.authDir);
	const hits: Array<{ jid: string; chatName: string; sender: string; fromMe: boolean; text: string; timestamp: number }> = [];
	for (const [jid, msgs] of Object.entries(store)) {
		if (filterJid && jid !== filterJid) continue;
		const chatName = nameMap.get(jid) ?? jid;
		for (const msg of msgs) {
			if (msg.text.toLowerCase().includes(needle) || msg.sender.toLowerCase().includes(needle)) {
				hits.push({
					jid,
					chatName,
					sender: msg.fromMe ? "You" : msg.sender,
					fromMe: msg.fromMe,
					text: msg.text,
					timestamp: msg.timestamp,
				});
			}
		}
	}
	hits.sort((a, b) => b.timestamp - a.timestamp);
	const max = Math.min(Math.max(options.limit ?? 25, 1), 100);
	return hits.slice(0, max);
}
