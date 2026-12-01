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
	listWhatsAppChats,
	normalizeWhatsAppJid,
	readWhatsAppMessages,
	sendWhatsAppFile,
	sendWhatsAppMessage,
} from "../connectors/whatsapp";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const whatsappSchema = z.object({
	action: z.enum(["status", "list_chats", "read_messages", "send_self", "send", "send_file"] as const),
	chat: z
		.string()
		.optional()
		.describe("Chat/group name (e.g. 'MM20 Alumni'), phone number, or JID for action='read_messages'"),
	to: z.string().optional().describe("Recipient phone number (e.g. +233559550641) or JID; defaults to self for send_file"),
	text: z.string().optional().describe("Message text for send/send_self, or optional caption for send_file"),
	file_path: z.string().optional().describe("Absolute or workspace-relative file path for action='send_file'"),
	query: z.string().optional().describe("Optional name/phone filter for action='list_chats'"),
	limit: z.number().int().min(1).max(100).optional().describe("Max chats/messages to return (default 25/20)"),
	refresh: z.boolean().optional().describe("Force fresh sync of WhatsApp groups/chats or messages"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external send"),
});

export type WhatsAppToolParams = z.infer<typeof whatsappSchema>;

export class WhatsAppTool implements AgentTool<typeof whatsappSchema> {
	readonly name = "whatsapp";
	readonly label = "WhatsApp";
	readonly loadMode = "essential";
	readonly summary = "Check WhatsApp status, list chats/groups, read chat messages, and send messages or files";
	readonly description =
		"Interact with the user's linked WhatsApp account (status, list_chats, read_messages, send_self, send, send_file). " +
		"Use list_chats to find contacts/groups, read_messages to read recent messages from any chat or group, send_self to notify the user, and send/send_file to message or attach files (images, PDFs, docs, audio, video). External recipients require TrustGate confirmation.";
	readonly parameters = whatsappSchema;
	readonly strict = true;

	readonly #authDir: string;
	readonly #cwd: string;

	constructor(session?: ToolSession, authDir?: string) {
		this.#cwd = session?.cwd ?? process.cwd();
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

		if (params.action === "list_chats") {
			const chats = await listWhatsAppChats({
				authDir: this.#authDir,
				query: params.query,
				limit: params.limit,
				refresh: params.refresh,
			});
			if (chats.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text("No WhatsApp chats found matching that query.")
					.done();
			}
			const formatted = chats
				.map(
					c =>
						`- ${c.name} [${c.jid}]${c.isGroup ? " (group)" : ""}${c.unreadCount ? ` (${c.unreadCount} unread)` : ""}`,
				)
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: chats.length, chats })
				.text(wrapUntrustedData("whatsapp:chats", formatted))
				.done();
		}

		if (params.action === "read_messages") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'read_messages'.");
			}
			const res = await readWhatsAppMessages({
				authDir: this.#authDir,
				chat: targetChat,
				limit: params.limit,
				refresh: params.refresh,
			});
			if (res.messages.length === 0) {
				return toolResult<Record<string, unknown>>({ jid: res.jid, chatName: res.chatName, count: 0 })
					.text(
						`No cached messages yet for ${res.chatName} (${res.jid}). Keep the Live WhatsApp Listener running to capture new messages, or re-pair if you need initial history sync.`,
					)
					.done();
			}
			const formatted = res.messages
				.map(m => {
					const ts = new Date(m.timestamp).toISOString().replace("T", " ").slice(0, 16);
					const who = m.fromMe ? "You" : m.sender;
					return `[${ts}] ${who}: ${m.text}`;
				})
				.join("\n");
			return toolResult<Record<string, unknown>>({
				jid: res.jid,
				chatName: res.chatName,
				count: res.messages.length,
			})
				.text(wrapUntrustedData(`whatsapp:messages:${res.chatName}`, formatted))
				.done();
		}

		if (params.action === "send_file") {
			if (!params.file_path?.trim()) {
				throw new ToolError("Missing required 'file_path' parameter for action 'send_file'.");
			}
			const resolvedPath = path.isAbsolute(params.file_path.trim())
				? params.file_path.trim()
				: path.resolve(this.#cwd, params.file_path.trim());
			const targetRaw = params.to?.trim() || selfJid;
			if (!targetRaw) {
				throw new ToolError("Could not resolve recipient JID.");
			}
			const targetJid = normalizeWhatsAppJid(targetRaw);
			const isSelf = Boolean(selfJid && targetJid === selfJid);
			if (!isSelf) {
				const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
				const gate = new TrustGate({ rules });
				const decision = gate.evaluate(
					{
						action: "whatsapp:send",
						args: { to: targetJid, file: path.basename(resolvedPath) },
						confirmToken: params.confirm_token,
					},
					"confirm",
				);
				if (decision.status !== "allowed") {
					throw new ToolError(
						`WhatsApp file send to external contact ${targetJid} blocked by TrustGate (${decision.reason}). Confirm first or allow whatsapp:send in /settings -> Vault -> Policies.`,
					);
				}
			}
			const sent = await sendWhatsAppFile({
				authDir: this.#authDir,
				to: targetJid,
				filePath: resolvedPath,
				caption: params.text?.trim() || undefined,
			});
			return toolResult<Record<string, unknown>>({ sent: true, ...sent })
				.text(`Sent ${sent.mediaType} "${sent.fileName}" via WhatsApp to ${sent.jid}.`)
				.done();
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
