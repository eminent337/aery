/**
 * Built-in WhatsApp Tool.
 *
 * Allows Aery to:
 * - `status`: check linked WhatsApp account, self JID, and live listener state.
 * - `send_self`: send a message directly to the owner's own WhatsApp (`Message Yourself`).
 * - `send`: send a WhatsApp message to any phone number or JID, gated by `TrustGate`
 *   (`whatsapp:send`) so Aery cannot message external contacts without confirmation.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import {
	getSelfWhatsAppJid,
	getWhatsAppAuthStatus,
	isLiveWhatsAppListenerRunning,
	normalizeWhatsAppJid,
	sendWhatsAppMessage,
} from "../connectors/whatsapp";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const whatsappSchema = z.object({
	action: z.enum(["status", "send_self", "send"] as const),
	to: z.string().optional().describe("Recipient phone number (e.g. +233559550641) or JID for action='send'"),
	text: z.string().optional().describe("Message text to send"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external send"),
});

export type WhatsAppToolParams = z.infer<typeof whatsappSchema>;

export class WhatsAppTool implements AgentTool<typeof whatsappSchema> {
	readonly name = "whatsapp";
	readonly label = "WhatsApp";
	readonly loadMode = "discoverable";
	readonly summary = "Check WhatsApp status or send messages to yourself or confirmed contacts";
	readonly description =
		"Interact with the user's linked WhatsApp account (status, send_self, send). " +
		"Use send_self to notify the user on their own WhatsApp; external sends require TrustGate confirmation.";
	readonly parameters = whatsappSchema;
	readonly strict = true;

	readonly #authDir: string;

	constructor(_session?: ToolSession, authDir?: string) {
		this.#authDir = authDir ?? path.join(getAgentDir(), "whatsapp-auth");
	}

	async execute(_toolCallId: string, params: WhatsAppToolParams): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = getWhatsAppAuthStatus(this.#authDir);
		const selfJid = getSelfWhatsAppJid(this.#authDir);
		const listening = isLiveWhatsAppListenerRunning();

		if (params.action === "status") {
			if (!status.linked) {
				return toolResult<Record<string, unknown>>({ linked: false, listening: false })
					.text("WhatsApp is not linked. Open /settings -> Connect -> WhatsApp to pair via QR code.")
					.done();
			}
			return toolResult<Record<string, unknown>>({ linked: true, selfJid, listening })
				.text(
					`WhatsApp linked (${selfJid ?? "unknown JID"}). Live chat listener: ${listening ? "running" : "idle"}.`,
				)
				.done();
		}

		if (!status.linked) {
			throw new ToolError("WhatsApp is not linked. Pair via /settings -> Connect -> WhatsApp first.");
		}
		const messageText = params.text?.trim();
		if (!messageText) {
			throw new ToolError("Missing required 'text' parameter.");
		}

		if (params.action === "send_self") {
			if (!selfJid) {
				throw new ToolError("Could not resolve your WhatsApp JID from saved credentials.");
			}
			const sent = await sendWhatsAppMessage({
				authDir: this.#authDir,
				to: selfJid,
				text: messageText,
			});
			return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid })
				.text(`Sent WhatsApp message to yourself (${sent.jid}).`)
				.done();
		}

		// action === "send" (external recipient)
		if (!params.to?.trim()) {
			throw new ToolError("Missing required 'to' parameter (phone number or JID) for action 'send'.");
		}
		const targetJid = normalizeWhatsAppJid(params.to);
		const isSelf = Boolean(selfJid && targetJid === selfJid);
		if (!isSelf) {
			const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
			const gate = new TrustGate({ rules });
			const decision = gate.evaluate(
				{
					action: "whatsapp:send",
					args: { to: targetJid },
					confirmToken: params.confirm_token,
				},
				"confirm",
			);
			if (decision.status !== "allowed") {
				throw new ToolError(
					`WhatsApp send to external contact ${targetJid} blocked by TrustGate (${decision.reason}). Ask the user to confirm first or add an allow rule for whatsapp:send in /settings -> Vault -> Policies.`,
				);
			}
		}

		const sent = await sendWhatsAppMessage({
			authDir: this.#authDir,
			to: targetJid,
			text: messageText,
		});
		return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid })
			.text(`Sent WhatsApp message to ${sent.jid}.`)
			.done();
	}
}
