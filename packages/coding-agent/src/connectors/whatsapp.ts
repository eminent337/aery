/**
 * WhatsApp Linked-Device Connector Bridge.
 *
 * Mirrors Aery's Telegram/Slack connectors (`src/connectors/telegram.ts`) and
 * integrates directly with `UnifiedThreadBridge` so WhatsApp messages from
 * allowlisted JIDs flow into the owner's unified thread.
 */

import type { UnifiedThreadBridge } from "./unified-thread";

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
	sendMessage(jid: string, text: string): Promise<void>;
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
		return this.#allowed.size === 0 || this.#allowed.has(jid.trim().toLowerCase());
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
		const reply = await this.#onPrompt(text, msg.jid);
		await this.#transport.sendMessage(msg.jid, reply);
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
