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
import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import {
	allowReadableWhatsAppChat,
	deleteWhatsAppMessage,
	editWhatsAppMessage,
	extractWhatsAppPhoneDigits,
	getSelfWhatsAppJid,
	getWhatsAppAuthStatus,
	isLiveWhatsAppListenerRunning,
	isWhatsAppJid,
	isWhatsAppUsername,
	listWhatsAppChats,
	loadReadableWhatsAppChats,
	normalizeWhatsAppJid,
	readWhatsAppMessages,
	resolveWhatsAppChatTarget,
	revokeReadableWhatsAppChat,
	runWhatsAppPromptSubprocess,
	sendWhatsAppFile,
	sendWhatsAppMessage,
	setWhatsAppAutoListen,
	startLiveWhatsAppListener,
	stopLiveWhatsAppListener,
	upsertWhatsAppChatCache,
	type WhatsAppChatSummary,
} from "../connectors/whatsapp";
import {
	getWhatsAppWebProfileDir,
	isWhatsAppWebLinked,
	listWhatsAppWebChats,
	readWhatsAppWebMessages,
	runWhatsAppWebLogin,
	sendWhatsAppWebMessage,
} from "../connectors/whatsapp-web";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const whatsappSchema = z.object({
	action: z.enum([
		"status",
		"start_listener",
		"stop_listener",
		"connect_web",
		"list_chats",
		"read_messages",
		"allow_read",
		"revoke_read",
		"send_self",
		"send",
		"send_file",
		"edit_message",
		"delete_message",
	] as const),
	chat: z
		.string()
		.optional()
		.describe("Chat/group name (e.g. 'MM20 Alumni'), @username (e.g. '@alice'), phone number, or JID for read_messages, allow_read, or revoke_read"),
	to: z.string().optional().describe("Recipient phone number (e.g. +233559550641), @username (e.g. '@alice'), or JID; defaults to self for send_file, edit_message, or delete_message"),
	message_id: z.string().optional().describe("Sent message ID for action='edit_message' or 'delete_message'"),
	text: z.string().optional().describe("Message text for send/send_self/edit_message, or optional caption for send_file"),
	file_path: z.string().optional().describe("Absolute or workspace-relative file path for action='send_file'"),
	query: z.string().optional().describe("Optional name, phone number, or @username filter for action='list_chats'"),
	limit: z.number().int().min(1).max(100).optional().describe("Max chats/messages to return (default 25/20)"),
	refresh: z.boolean().optional().describe("Force fresh sync of WhatsApp groups/chats or messages"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external send"),
});

export type WhatsAppToolParams = z.infer<typeof whatsappSchema>;

export interface WhatsAppToolDeps {
	listWhatsAppChats: typeof listWhatsAppChats;
	listWhatsAppWebChats: typeof listWhatsAppWebChats;
	readWhatsAppMessages: typeof readWhatsAppMessages;
	readWhatsAppWebMessages: typeof readWhatsAppWebMessages;
	sendWhatsAppWebMessage: typeof sendWhatsAppWebMessage;
	resolveWhatsAppChatTarget: typeof resolveWhatsAppChatTarget;
	upsertWhatsAppChatCache: typeof upsertWhatsAppChatCache;
}

function buildApprovalKeys(...values: Array<string | undefined>): Set<string> {
	const keys = new Set<string>();
	for (const val of values) {
		if (!val) continue;
		const trimmed = val.trim().toLowerCase();
		if (trimmed) keys.add(trimmed);
		if (isWhatsAppUsername(trimmed)) {
			keys.add(trimmed.slice(1));
		}
		const digits = extractWhatsAppPhoneDigits(val);
		if (digits.length >= 7) {
			keys.add(digits);
			const local = digits.replace(/^0+/, "");
			if (local.length >= 7) keys.add(local);
		}
	}
	return keys;
}

export class WhatsAppTool implements AgentTool<typeof whatsappSchema> {
	readonly name = "whatsapp";
	readonly label = "WhatsApp";
	readonly loadMode = "essential";
	readonly summary = "Check WhatsApp status, list chats/groups, read approved chats, and send messages or files";
	readonly description =
		"Interact with the user's linked WhatsApp account (status, list_chats, read_messages, allow_read, revoke_read, send_self, send, send_file, edit_message, delete_message). " +
		"To read a chat, call action='read_messages' directly - it automatically shows the user a 1-click Allow / Allow for this session popup and returns the messages in one step (do NOT call allow_read beforehand). External sends require TrustGate confirmation.";
	readonly parameters = whatsappSchema;
	readonly strict = true;

	readonly #authDir: string;
	readonly #cwd: string;
	readonly #sessionApprovedChats = new Set<string>();
	readonly #deps: WhatsAppToolDeps;

	constructor(session?: ToolSession, authDir?: string, deps?: Partial<WhatsAppToolDeps>) {
		this.#cwd = session?.cwd ?? process.cwd();
		this.#authDir = authDir ?? path.join(getAgentDir(), "whatsapp-auth");
		this.#deps = {
			listWhatsAppChats,
			listWhatsAppWebChats,
			readWhatsAppMessages,
			readWhatsAppWebMessages,
			sendWhatsAppWebMessage,
			resolveWhatsAppChatTarget,
			upsertWhatsAppChatCache,
			...deps,
		};
	}

	async execute(
		_toolCallId: string,
		params: WhatsAppToolParams,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = getWhatsAppAuthStatus(this.#authDir);
		const selfJid = getSelfWhatsAppJid(this.#authDir);
		const listening = isLiveWhatsAppListenerRunning();
		const webProfileDir = getWhatsAppWebProfileDir(this.#authDir);
		const webLinked = isWhatsAppWebLinked(webProfileDir);

		if (params.action === "connect_web") {
			const res = await runWhatsAppWebLogin({ profileDir: webProfileDir });
			return toolResult<Record<string, unknown>>({ webLinked: true, profileDir: res.profileDir })
				.text("WhatsApp Web history reader linked! You can now read previous history for any approved chat on demand.")
				.done();
		}

		if (params.action === "status") {
			if (!status.linked && !webLinked) {
				return toolResult<Record<string, unknown>>({ linked: false, listening: false, webLinked: false })
					.text("WhatsApp is not linked. Open /settings -> Connect -> WhatsApp to pair via QR code.")
					.done();
			}
			return toolResult<Record<string, unknown>>({ linked: status.linked, selfJid, listening, webLinked })
				.text(
					`WhatsApp linked (${selfJid ?? "WhatsApp Web"}). Live chat listener: ${listening ? "running" : "idle"}. On-demand Web history reader: ${webLinked ? "linked" : "not linked"}.`,
				)
				.done();
		}

		if (!status.linked && !webLinked) {
			throw new ToolError("WhatsApp is not linked. Pair via /settings -> Connect -> WhatsApp first.");
		}

		if (params.action === "start_listener") {
			const res = await startLiveWhatsAppListener({
				authDir: this.#authDir,
				onPrompt: text => runWhatsAppPromptSubprocess(text),
			});
			setWhatsAppAutoListen(this.#authDir, true);
			return toolResult<Record<string, unknown>>({ listening: true, selfJid: res.selfJid })
				.text(
					`Live WhatsApp listener started (${res.selfJid ?? "self"}). Send a message in "Message Yourself" on WhatsApp to prompt Aery (auto-starts on future launches too).`,
				)
				.done();
		}

		if (params.action === "stop_listener") {
			await stopLiveWhatsAppListener();
			setWhatsAppAutoListen(this.#authDir, false);
			return toolResult<Record<string, unknown>>({ listening: false })
				.text("Live WhatsApp listener stopped and auto-start disabled.")
				.done();
		}

		if (params.action === "list_chats") {
			const chats: WhatsAppChatSummary[] = [];
			const seenNames = new Set<string>();
			const seenPhones = new Set<string>();
			const addUniqueChat = (chat: WhatsAppChatSummary) => {
				const nameKey = chat.name.trim().toLowerCase();
				const digits =
					extractWhatsAppPhoneDigits(chat.phone || "") ||
					extractWhatsAppPhoneDigits(chat.jid) ||
					extractWhatsAppPhoneDigits(chat.name);
				const localPhone = digits.length >= 7 ? digits.replace(/^0+/, "") : "";
				if (nameKey && seenNames.has(nameKey)) return;
				if (localPhone && seenPhones.has(localPhone)) return;
				if (nameKey) seenNames.add(nameKey);
				if (localPhone) seenPhones.add(localPhone);
				chats.push(chat);
			};

			if (webLinked) {
				const webChats = await this.#deps
					.listWhatsAppWebChats({
						profileDir: webProfileDir,
						query: params.query,
						limit: params.limit,
					})
					.catch(() => [] as WhatsAppChatSummary[]);
				if (webChats.length > 0) {
					this.#deps.upsertWhatsAppChatCache(this.#authDir, webChats);
					for (const wc of webChats) addUniqueChat(wc);
				}
			}

			try {
				const baileysChats = await this.#deps.listWhatsAppChats({
					authDir: this.#authDir,
					query: params.query,
					limit: params.limit,
					refresh: params.refresh,
				});
				for (const bc of baileysChats) addUniqueChat(bc);
			} catch (err) {
				if (!webLinked && chats.length === 0) throw err;
			}

			if (chats.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text("No WhatsApp chats found matching that query.")
					.done();
			}
			const maxChats = Math.min(Math.max(params.limit ?? 25, 1), 100);
			const sliced = chats.slice(0, maxChats);
			const formatted = sliced
				.map(
					c =>
						`- ${c.name} [${c.jid}]${c.isGroup ? " (group)" : ""}${c.unreadCount ? ` (${c.unreadCount} unread)` : ""}`,
				)
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: sliced.length, chats: sliced })
				.text(wrapUntrustedData("whatsapp:chats", formatted))
				.done();
		}

		if (params.action === "allow_read") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'allow_read'.");
			}
			const resolved =
				this.#deps.resolveWhatsAppChatTarget(this.#authDir, targetChat) ??
				(webLinked ? { jid: targetChat, chatName: targetChat } : null);
			if (!resolved) {
				throw new ToolError(`WhatsApp chat "${targetChat}" not found. Run list_chats first.`);
			}
			if (context?.hasUI && context.ui) {
				const ALLOW_SESSION = `✓ Allow for this session`;
				const ALLOW_ALWAYS = `✓ Always allow "${resolved.chatName}"`;
				const DENY = "✖ Deny";
				const choice = await context.ui.select(
					`Allow Aery to read WhatsApp chat "${resolved.chatName}"?`,
					[ALLOW_SESSION, ALLOW_ALWAYS, DENY],
					{ signal },
				);
				if (choice === ALLOW_SESSION) {
					for (const key of buildApprovalKeys(resolved.jid, resolved.chatName, targetChat)) {
						this.#sessionApprovedChats.add(key);
					}
					return toolResult<Record<string, unknown>>({
						jid: resolved.jid,
						chatName: resolved.chatName,
						scope: "session",
					})
						.text(
							`Read access enabled for ${resolved.chatName} (${resolved.jid}) for this session only. Next, call whatsapp(action="read_messages", chat="${resolved.chatName}") to read the messages.`,
						)
						.done();
				}
				if (choice !== ALLOW_ALWAYS) {
					throw new ToolError(`User denied enabling read access for WhatsApp chat "${resolved.chatName}".`);
				}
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
			const resolved =
				this.#deps.resolveWhatsAppChatTarget(this.#authDir, targetChat) ??
				(webLinked ? { jid: targetChat, chatName: targetChat } : null);
			if (!resolved) {
				throw new ToolError(`WhatsApp chat "${targetChat}" not found.`);
			}
			const allowed = revokeReadableWhatsAppChat(this.#authDir, resolved.jid);
			for (const key of buildApprovalKeys(resolved.jid, resolved.chatName, targetChat)) {
				this.#sessionApprovedChats.delete(key);
			}
			return toolResult<Record<string, unknown>>({ jid: resolved.jid, chatName: resolved.chatName, allowed })
				.text(`Read access revoked and cached messages purged for ${resolved.chatName} (${resolved.jid}).`)
				.done();
		}

		if (params.action === "read_messages") {
			const targetChat = params.chat?.trim() || params.to?.trim() || params.query?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'read_messages'.");
			}
			const resolved = this.#deps.resolveWhatsAppChatTarget(this.#authDir, targetChat);
			const chatLabel = resolved?.chatName ?? targetChat;
			const chatKey = resolved?.jid ?? targetChat;
			const approvalKeys = buildApprovalKeys(chatKey, chatLabel, targetChat);
			const readable = loadReadableWhatsAppChats(this.#authDir);
			const readableKeys = buildApprovalKeys(...readable);
			const isSelf = Boolean(selfJid && resolved?.jid === selfJid);
			const sessionAllowed = [...approvalKeys].some(k => this.#sessionApprovedChats.has(k));
			const diskAllowed = [...approvalKeys].some(k => readableKeys.has(k));
			const alreadyApproved = isSelf || sessionAllowed || diskAllowed;

			if (!alreadyApproved) {
				if (context?.hasUI && context.ui) {
					const ALLOW_ONCE = "✓ Allow";
					const ALLOW_SESSION = "✓ Allow for this session";
					const DENY = "✖ Deny";
					const choice = await context.ui.select(
						`Allow Aery to read WhatsApp chat "${chatLabel}"?`,
						[ALLOW_ONCE, ALLOW_SESSION, DENY],
						{ signal },
					);
					if (choice === ALLOW_SESSION) {
						for (const key of approvalKeys) {
							this.#sessionApprovedChats.add(key);
						}
					} else if (choice !== ALLOW_ONCE) {
						throw new ToolError(`User denied reading WhatsApp chat "${chatLabel}".`);
					}
				} else {
					throw new ToolError(
						`Privacy guard: "${chatLabel}" (${chatKey}) is not on your approved readable WhatsApp chats list. Ask the user for permission, then call whatsapp(action="allow_read", chat="${chatLabel}").`,
					);
				}
			}

			// Prefer on-demand WhatsApp Web reader when linked so full previous history is readable without caching other chats
			if (webLinked) {
				const webRes = await this.#deps.readWhatsAppWebMessages({
					profileDir: webProfileDir,
					chat: chatLabel,
					limit: params.limit,
				});
				if (webRes.messages.length === 0) {
					const reason = webRes.syncingOlderMessages
						? `WhatsApp Web opened "${webRes.chatName}", but WhatsApp is still "Syncing older messages" from your phone. Keep WhatsApp open on your phone for a moment (or open whatsapp(action="connect_web") briefly) so older history finishes syncing, then try again.`
						: `No readable text messages found in ${webRes.chatName} on WhatsApp Web.`;
					return toolResult<Record<string, unknown>>({
						chatName: webRes.chatName,
						count: 0,
						source: "web",
						syncingOlderMessages: Boolean(webRes.syncingOlderMessages),
					})
						.text(reason)
						.done();
				}
				const formatted = webRes.messages.map(m => `${m.fromMe ? "You" : m.sender}: ${m.text}`).join("\n");
				return toolResult<Record<string, unknown>>({
					chatName: webRes.chatName,
					count: webRes.messages.length,
					source: "web",
				})
					.text(wrapUntrustedData(`whatsapp:messages:${webRes.chatName}`, formatted))
					.done();
			}

			const res = await this.#deps.readWhatsAppMessages({
				authDir: this.#authDir,
				chat: targetChat,
				limit: params.limit,
				refresh: params.refresh,
			});
			if (res.messages.length === 0) {
				return toolResult<Record<string, unknown>>({ jid: res.jid, chatName: res.chatName, count: 0 })
					.text(
						`No messages captured yet for ${res.chatName} (${res.jid}). Link WhatsApp Web (action="connect_web") to read full previous history on demand, or keep the Live WhatsApp Listener running for new messages.`,
					)
					.done();
			}
			const formatted = res.messages
				.map(m => {
					const ts = new Date(m.timestamp).toISOString().replace("T", " ").slice(0, 16);
					const who = m.fromMe ? "You" : m.sender;
					const idTag = m.id ? ` [id=${m.id}]` : "";
					return `[${ts}]${idTag} ${who}: ${m.text}`;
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
					if (context?.hasUI && context.ui) {
						const ALLOW = `✓ Send "${path.basename(resolvedPath)}" to ${targetJid}`;
						const choice = await context.ui.select(
							`Allow Aery to send file "${path.basename(resolvedPath)}" on WhatsApp to ${targetJid}?`,
							[ALLOW, "✖ Cancel"],
							{ signal },
						);
						if (choice !== ALLOW) {
							throw new ToolError(`User cancelled WhatsApp file send to ${targetJid}.`);
						}
					} else {
						throw new ToolError(
							`WhatsApp file send to external contact ${targetJid} blocked by TrustGate (${decision.reason}). Confirm first or allow whatsapp:send in /settings -> Vault -> Policies.`,
						);
					}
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

		if (params.action === "edit_message" || params.action === "delete_message") {
			if (!params.message_id?.trim()) {
				throw new ToolError(`Action '${params.action}' requires 'message_id'.`);
			}
			const targetJid = params.to?.trim() ? normalizeWhatsAppJid(params.to) : selfJid;
			if (!targetJid) {
				throw new ToolError(`Action '${params.action}' requires 'to' (phone number or JID).`);
			}
			if (params.action === "edit_message" && !params.text?.trim()) {
				throw new ToolError("Action 'edit_message' requires 'text' with the updated message.");
			}
			const isSelf = Boolean(selfJid && targetJid === selfJid);
			if (!isSelf) {
				const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
				const gate = new TrustGate({ rules });
				const decision = gate.evaluate(
					{ action: "whatsapp:send", args: { to: targetJid }, confirmToken: params.confirm_token },
					"confirm",
				);
				if (decision.status !== "allowed") {
					if (context?.hasUI && context.ui) {
						const label = params.action === "edit_message" ? "edit WhatsApp message in" : "delete WhatsApp message in";
						const ALLOW = `✓ ${label} ${targetJid}`;
						const choice = await context.ui.select(`Allow Aery to ${label} ${targetJid}?`, [ALLOW, "✖ Cancel"], { signal });
						if (choice !== ALLOW) {
							throw new ToolError(`User cancelled WhatsApp ${params.action} for ${targetJid}.`);
						}
					} else {
						throw new ToolError(`WhatsApp ${params.action} for ${targetJid} blocked by TrustGate (${decision.reason}).`);
					}
				}
			}
			if (params.action === "edit_message") {
				const res = await editWhatsAppMessage({
					authDir: this.#authDir,
					to: targetJid,
					messageId: params.message_id,
					text: params.text!.trim(),
				});
				return toolResult<Record<string, unknown>>({ edited: true, jid: res.jid, messageId: res.messageId })
					.text(`Edited WhatsApp message ${res.messageId} in ${res.jid}.`)
					.done();
			}
			const res = await deleteWhatsAppMessage({
				authDir: this.#authDir,
				to: targetJid,
				messageId: params.message_id,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, jid: res.jid, messageId: res.messageId })
				.text(`Deleted WhatsApp message ${res.messageId} in ${res.jid}.`)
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
			return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid, messageId: sent.messageId })
				.text(`Sent WhatsApp message${sent.messageId ? ` [id=${sent.messageId}]` : ""} to yourself (${sent.jid}).`)
				.done();
		}

		// action === "send" (external recipient)
		if (!params.to?.trim()) {
			throw new ToolError("Missing required 'to' parameter (phone number, @username, or JID) for action 'send'.");
		}
		const rawRecipient = params.to.trim();
		const isHandle = isWhatsAppUsername(rawRecipient);
		let resolvedHandleJid: string | null = null;
		if (isHandle) {
			const resolved = this.#deps.resolveWhatsAppChatTarget(this.#authDir, rawRecipient);
			if (resolved && isWhatsAppJid(resolved.jid)) {
				resolvedHandleJid = resolved.jid;
			}
		}
		const targetKey = resolvedHandleJid ?? (isHandle ? rawRecipient.toLowerCase() : normalizeWhatsAppJid(rawRecipient));
		const isSelf = Boolean(selfJid && targetKey === selfJid);
		if (!isSelf) {
			const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
			const gate = new TrustGate({ rules });
			const decision = gate.evaluate(
				{
					action: "whatsapp:send",
					args: { to: targetKey },
					confirmToken: params.confirm_token,
				},
				"confirm",
			);
			if (decision.status !== "allowed") {
				if (context?.hasUI && context.ui) {
					const ALLOW = `✓ Send WhatsApp message to ${targetKey}`;
					const choice = await context.ui.select(
						`Allow Aery to send WhatsApp message to ${targetKey}?\n"${messageText.slice(0, 120)}"`,
						[ALLOW, "✖ Cancel"],
						{ signal },
					);
					if (choice !== ALLOW) {
						throw new ToolError(`User cancelled WhatsApp send to ${targetKey}.`);
					}
				} else {
					throw new ToolError(
						`WhatsApp send to external contact ${targetKey} blocked by TrustGate (${decision.reason}). Ask the user to confirm first or add an allow rule for whatsapp:send in /settings -> Vault -> Policies.`,
					);
				}
			}
		}

		if (isHandle && !resolvedHandleJid) {
			if (!webLinked) {
				throw new ToolError(
					`Sending to WhatsApp @username (${rawRecipient}) requires WhatsApp Web. Run whatsapp(action="connect_web") or link in /settings -> Connect -> WhatsApp first.`,
				);
			}
			const webSent = await this.#deps.sendWhatsAppWebMessage({
				profileDir: webProfileDir,
				chat: rawRecipient,
				text: messageText,
			});
			return toolResult<Record<string, unknown>>({
				sent: true,
				jid: targetKey,
				chatName: webSent.chatName,
				source: "web",
			})
				.text(`Sent WhatsApp message via WhatsApp Web to ${webSent.chatName} (${rawRecipient}).`)
				.done();
		}

		const sent = await sendWhatsAppMessage({
			authDir: this.#authDir,
			to: targetKey,
			text: messageText,
		});
		return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid, messageId: sent.messageId })
			.text(`Sent WhatsApp message${sent.messageId ? ` [id=${sent.messageId}]` : ""} to ${sent.jid}.`)
			.done();
	}
}
