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
	allowReadableWhatsAppChat,
	getSelfWhatsAppJid,
	getWhatsAppAuthStatus,
	isLiveWhatsAppListenerRunning,
	listWhatsAppChats,
	loadReadableWhatsAppChats,
	normalizeWhatsAppJid,
	readWhatsAppMessages,
	resolveWhatsAppChatTarget,
	revokeReadableWhatsAppChat,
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
	action: z.enum([
		"status",
		"list_chats",
		"read_messages",
		"allow_read",
		"revoke_read",
		"send_self",
		"send",
		"send_file",
	] as const),
	chat: z
		.string()
		.optional()
		.describe("Chat/group name (e.g. 'MM20 Alumni'), phone number, or JID for read_messages, allow_read, or revoke_read"),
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
	readonly summary = "Check WhatsApp status, list chats/groups, read approved chats, and send messages or files";
	readonly description =
		"Interact with the user's linked WhatsApp account (status, list_chats, read_messages, allow_read, revoke_read, send_self, send, send_file). " +
		"Privacy: Aery never caches messages from chats unless the user explicitly approves them with allow_read (and revoke_read purges them). External sends require TrustGate confirmation.";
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

		if (params.action === "allow_read") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'allow_read'.");
			}
			const resolved = resolveWhatsAppChatTarget(this.#authDir, targetChat);
			if (!resolved) {
				throw new ToolError(`WhatsApp chat "${targetChat}" not found. Run list_chats first.`);
			}
			const allowed = allowReadableWhatsAppChat(this.#authDir, resolved.jid);
			return toolResult<Record<string, unknown>>({ jid: resolved.jid, chatName: resolved.chatName, allowed })
				.text(
					`Read access enabled for ${resolved.chatName} (${resolved.jid}). Only approved chats are captured; other chats remain private and uncached.`,
				)
				.done();
		}

		if (params.action === "revoke_read") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'revoke_read'.");
			}
			const resolved = resolveWhatsAppChatTarget(this.#authDir, targetChat);
			if (!resolved) {
				throw new ToolError(`WhatsApp chat "${targetChat}" not found.`);
			}
			const allowed = revokeReadableWhatsAppChat(this.#authDir, resolved.jid);
			return toolResult<Record<string, unknown>>({ jid: resolved.jid, chatName: resolved.chatName, allowed })
				.text(`Read access revoked and cached messages purged for ${resolved.chatName} (${resolved.jid}).`)
				.done();
		}

		if (params.action === "read_messages") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'read_messages'.");
			}
			const resolved = resolveWhatsAppChatTarget(this.#authDir, targetChat);
			const readable = new Set(loadReadableWhatsAppChats(this.#authDir));
			if (resolved && resolved.jid !== selfJid && !readable.has(resolved.jid)) {
				throw new ToolError(
					`Privacy guard: "${resolved.chatName}" (${resolved.jid}) is not on your approved readable WhatsApp chats list. Ask the user for permission, then call whatsapp(action="allow_read", chat="${resolved.chatName}").`,
				);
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
						`No messages captured yet for ${res.chatName} (${res.jid}). New messages arriving while the Live WhatsApp Listener is running will appear here.`,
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
