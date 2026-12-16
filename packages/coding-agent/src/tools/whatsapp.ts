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
	checkWhatsAppNumbers,
	deleteWhatsAppMessage,
	editWhatsAppMessage,
	extractWhatsAppPhoneDigits,
	getSelfWhatsAppJid,
	getWhatsAppAuthStatus,
	getWhatsAppGroupInfo,
	isLiveWhatsAppListenerRunning,
	isWhatsAppJid,
	isWhatsAppUsername,
	listWhatsAppChats,
	loadReadableWhatsAppChats,
	normalizeWhatsAppJid,
	reactWhatsAppMessage,
	readWhatsAppMessages,
	resolveWhatsAppChatTarget,
	revokeReadableWhatsAppChat,
	runWhatsAppPromptSubprocess,
	searchCachedWhatsAppMessages,
	sendWhatsAppFile,
	sendWhatsAppMessage,
	sendWhatsAppPoll,
	setWhatsAppAutoListen,
	startLiveWhatsAppListener,
	stopLiveWhatsAppListener,
	upsertWhatsAppChatCache,
	type WhatsAppChatSummary,
} from "../connectors/whatsapp";
import {
	downloadWhatsAppWebDocument,
	filterWhatsAppMessages,
	getWhatsAppWebProfileDir,
	isWhatsAppWebLinked,
	listWhatsAppWebChats,
	markWhatsAppWebChatRead,
	readWhatsAppWebMessages,
	runWhatsAppWebLogin,
	searchWhatsAppWebMessages,
	sendWhatsAppWebFile,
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
		"list_unread",
		"read_messages",
		"search_messages",
		"allow_read",
		"revoke_read",
		"send_self",
		"send",
		"send_file",
		"edit_message",
		"delete_message",
		"react",
		"send_poll",
		"group_info",
		"check_number",
		"mark_read",
		"download_document",
	] as const),
	chat: z
		.string()
		.optional()
		.describe(
			"Chat/group name (e.g. 'MM20 Alumni'), @username (e.g. '@alice'), phone number, or JID for read_messages, search_messages, group_info, mark_read, allow_read, or revoke_read",
		),
	to: z
		.string()
		.optional()
		.describe(
			"Recipient name (e.g. 'Mom'), group name, phone number (e.g. +233559550641), @username (e.g. '@alice'), or JID; defaults to self for send_file, edit_message, or delete_message",
		),
	message_id: z.string().optional().describe("Target message ID for action='edit_message', 'delete_message', or 'react'"),
	text: z
		.string()
		.optional()
		.describe("Message text for send/send_self/edit_message, poll question for send_poll, or optional caption for send_file"),
	emoji: z.string().optional().describe("Reaction emoji for action='react' (pass '' empty string to remove reaction)"),
	from_me: z.boolean().optional().describe("For action='react': true if reacting to your own sent message"),
	poll_options: z.array(z.string()).optional().describe("2 to 12 choice strings for action='send_poll'"),
	selectable_count: z.number().int().min(1).max(12).optional().describe("Max selectable choices for action='send_poll' (default 1)"),
	numbers: z.array(z.string()).optional().describe("Phone numbers to check registration for action='check_number'"),
	file_path: z.string().optional().describe("Absolute or workspace-relative file path for action='send_file'"),
	filename: z
		.string()
		.optional()
		.describe("Optional document filename or substring for action='download_document' (defaults to latest document in chat)"),
	query: z
		.string()
		.optional()
		.describe(
			"Search text for action='search_messages', keyword filter inside action='read_messages', or name/phone/@username filter for action='list_chats'",
		),
	date: z
		.string()
		.optional()
		.describe(
			"Optional date filter for action='read_messages' (e.g. 'today', 'yesterday', 'Thursday', '2026-12-10', '12/10/2026', '10 Dec')",
		),
	sender: z
		.string()
		.optional()
		.describe("Optional sender filter for action='read_messages' (e.g. 'Daddy' or 'You')"),
	media_only: z
		.boolean()
		.optional()
		.describe("If true for action='read_messages', return only messages with images, videos, documents, voice notes, or stickers"),
	unread_only: z.boolean().optional().describe("Filter action='list_chats' to unread chats only"),
	limit: z.number().int().min(1).max(100).optional().describe("Max chats/messages/matches to return (default 25/20)"),
	refresh: z.boolean().optional().describe("Force fresh sync of WhatsApp groups/chats or messages"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external send/mutation"),
});

export type WhatsAppToolParams = z.infer<typeof whatsappSchema>;

export interface WhatsAppToolDeps {
	listWhatsAppChats: typeof listWhatsAppChats;
	listWhatsAppWebChats: typeof listWhatsAppWebChats;
	readWhatsAppMessages: typeof readWhatsAppMessages;
	readWhatsAppWebMessages: typeof readWhatsAppWebMessages;
	searchCachedWhatsAppMessages: typeof searchCachedWhatsAppMessages;
	searchWhatsAppWebMessages: typeof searchWhatsAppWebMessages;
	sendWhatsAppMessage: typeof sendWhatsAppMessage;
	sendWhatsAppWebMessage: typeof sendWhatsAppWebMessage;
	sendWhatsAppFile: typeof sendWhatsAppFile;
	sendWhatsAppWebFile: typeof sendWhatsAppWebFile;
	editWhatsAppMessage: typeof editWhatsAppMessage;
	deleteWhatsAppMessage: typeof deleteWhatsAppMessage;
	reactWhatsAppMessage: typeof reactWhatsAppMessage;
	sendWhatsAppPoll: typeof sendWhatsAppPoll;
	getWhatsAppGroupInfo: typeof getWhatsAppGroupInfo;
	checkWhatsAppNumbers: typeof checkWhatsAppNumbers;
	markWhatsAppWebChatRead: typeof markWhatsAppWebChatRead;
	downloadWhatsAppWebDocument: typeof downloadWhatsAppWebDocument;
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
	readonly loadMode = "discoverable";
	readonly summary =
		"Full WhatsApp tool: list/unread chats, filtered read_messages (date/sender/query/media_only), native in-chat search_messages, send text/files/polls/reactions by contact, group, unsaved phone, or @username";
	readonly description =
		"Interact directly with the user's linked WhatsApp account (warm persistent WhatsApp Web session - no need to drop down to the browser tool). Supports saved contacts, groups, unsaved phone numbers, and global @username handles across: " +
		"status, list_chats (with unread_only), list_unread, read_messages (call read_messages directly with chat='<name/phone>' when the user asks to read a chat - do NOT call list_chats(query=...) first; pass date/sender/query/media_only filters such as date='Thursday' or media_only=true), search_messages (native in-chat search or global WhatsApp search), " +
		"download_document (download PDF/DOCX/XLSX/files from a chat to read with read/read_doc), allow_read, revoke_read, send_self, send, send_file, react, send_poll, edit_message, delete_message, group_info, check_number, and mark_read. " +
		"External sends/mutations require TrustGate confirmation or interactive popup approval.";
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
			searchCachedWhatsAppMessages,
			searchWhatsAppWebMessages,
			sendWhatsAppMessage,
			sendWhatsAppWebMessage,
			sendWhatsAppFile,
			sendWhatsAppWebFile,
			editWhatsAppMessage,
			deleteWhatsAppMessage,
			reactWhatsAppMessage,
			sendWhatsAppPoll,
			getWhatsAppGroupInfo,
			checkWhatsAppNumbers,
			markWhatsAppWebChatRead,
			downloadWhatsAppWebDocument,
			resolveWhatsAppChatTarget,
			upsertWhatsAppChatCache,
			...deps,
		};
	}

	#resolveMutationTarget(
		rawRecipient: string,
		webLinked: boolean,
	): { targetKey: string; label: string; jid: string | null; isHandle: boolean } {
		const trimmed = rawRecipient.trim();
		const isHandle = isWhatsAppUsername(trimmed);
		const resolved = this.#deps.resolveWhatsAppChatTarget(this.#authDir, trimmed);
		if (resolved && isWhatsAppJid(resolved.jid)) {
			return {
				targetKey: resolved.jid,
				label: resolved.chatName || resolved.jid,
				jid: resolved.jid,
				isHandle: false,
			};
		}
		if (isHandle) {
			return { targetKey: trimmed.toLowerCase(), label: trimmed, jid: null, isHandle: true };
		}
		if (isWhatsAppJid(trimmed) || /^[^@\s]+@[^@\s]+$/.test(trimmed) || /^\+?\d[\d\s()-]{6,}$/.test(trimmed)) {
			const jid = normalizeWhatsAppJid(trimmed);
			return { targetKey: jid, label: trimmed, jid, isHandle: false };
		}
		if (webLinked) {
			return { targetKey: trimmed, label: trimmed, jid: null, isHandle: false };
		}
		throw new ToolError(
			`WhatsApp recipient "${trimmed}" not found in synced chats. Provide a phone number, JID, @username, or run list_chats first.`,
		);
	}

	async #authorizeExternalMutation(options: {
		actionDesc: string;
		promptLabel: string;
		args: Record<string, unknown>;
		confirmToken?: string;
		context?: AgentToolContext;
		signal?: AbortSignal;
	}): Promise<void> {
		const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
		const gate = new TrustGate({ rules });
		const decision = gate.evaluate({
			action: "whatsapp:send",
			args: options.args,
			origin: "user",
			isReadOnly: false,
			confirmationId: options.confirmToken,
		});
		if (decision.allowed) return;
		if (options.context?.hasUI && options.context.ui) {
			const ALLOW = `✓ ${options.promptLabel}`;
			const choice = await options.context.ui.select(
				`Allow Aery to ${options.promptLabel}?`,
				[ALLOW, "✖ Cancel"],
				{ signal: options.signal },
			);
			if (choice !== ALLOW) {
				throw new ToolError(`User cancelled WhatsApp ${options.actionDesc}.`);
			}
			return;
		}
		throw new ToolError(
			`WhatsApp ${options.actionDesc} blocked by TrustGate (${decision.reason}). Ask the user to confirm first or add an allow rule for whatsapp:send in /settings -> Vault -> Policies.`,
		);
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

		if (params.action === "list_chats" || params.action === "list_unread") {
			const unreadOnly = params.action === "list_unread" || Boolean(params.unread_only);
			const chats: WhatsAppChatSummary[] = [];
			const seenNames = new Set<string>();
			const seenPhones = new Set<string>();
			const addUniqueChat = (chat: WhatsAppChatSummary) => {
				if (unreadOnly && (chat.unreadCount ?? 0) <= 0) return;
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
						limit: unreadOnly ? Math.max(params.limit ?? 25, 50) : params.limit,
						signal,
					})
					.catch(err => {
						if (signal?.aborted) throw err;
						return [] as WhatsAppChatSummary[];
					});
				if (webChats.length > 0) {
					this.#deps.upsertWhatsAppChatCache(this.#authDir, webChats);
					for (const wc of webChats) addUniqueChat(wc);
				}
			}

			try {
				const baileysChats = await this.#deps.listWhatsAppChats({
					authDir: this.#authDir,
					query: params.query,
					limit: unreadOnly ? Math.max(params.limit ?? 25, 100) : params.limit,
					refresh: params.refresh,
				});
				for (const bc of baileysChats) addUniqueChat(bc);
			} catch (err) {
				if (!webLinked && chats.length === 0) throw err;
			}

			if (chats.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0, unreadOnly })
					.text(unreadOnly ? "No unread WhatsApp chats found." : "No WhatsApp chats found matching that query.")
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
			return toolResult<Record<string, unknown>>({ count: sliced.length, unreadOnly, chats: sliced })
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

		if (params.action === "download_document") {
			const targetChat = params.chat?.trim() || params.to?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group/contact name, phone, or JID) for action 'download_document'.");
			}
			if (!webLinked) {
				throw new ToolError(
					"Downloading WhatsApp documents requires WhatsApp Web. Run whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp first.",
				);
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
						`Allow Aery to download a document from WhatsApp chat "${chatLabel}"?`,
						[ALLOW_ONCE, ALLOW_SESSION, DENY],
						{ signal },
					);
					if (choice === ALLOW_SESSION) {
						for (const key of approvalKeys) {
							this.#sessionApprovedChats.add(key);
						}
					} else if (choice !== ALLOW_ONCE) {
						throw new ToolError(`User denied downloading document from WhatsApp chat "${chatLabel}".`);
					}
				} else {
					throw new ToolError(
						`Privacy guard: "${chatLabel}" (${chatKey}) is not on your approved readable WhatsApp chats list. Ask the user for permission, then call whatsapp(action="allow_read", chat="${chatLabel}").`,
					);
				}
			}

			const dl = await this.#deps.downloadWhatsAppWebDocument({
				profileDir: webProfileDir,
				chat: chatLabel,
				filename: params.filename?.trim() || params.query?.trim() || undefined,
				signal,
			});
			return toolResult<Record<string, unknown>>({
				chatName: dl.chatName,
				filePath: dl.filePath,
				filename: dl.filename,
				bytes: dl.bytes,
			})
				.text(
					`Downloaded WhatsApp document "${dl.filename}" (${dl.bytes} bytes) from ${dl.chatName} to ${dl.filePath}. Use the read or read_doc tool on "${dl.filePath}" to inspect its contents.`,
				)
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
			const readFilterQuery = params.chat?.trim() || params.to?.trim() ? params.query?.trim() : undefined;
			const hasFilters = Boolean(params.date?.trim() || params.sender?.trim() || readFilterQuery || params.media_only);
			if (webLinked) {
				const webRes = await this.#deps.readWhatsAppWebMessages({
					profileDir: webProfileDir,
					chat: chatLabel,
					limit: params.limit,
					date: params.date?.trim() || undefined,
					sender: params.sender?.trim() || undefined,
					query: readFilterQuery || undefined,
					mediaOnly: params.media_only,
					signal,
				});
				if (webRes.messages.length === 0) {
					const reason = webRes.syncingOlderMessages
						? `WhatsApp Web opened "${webRes.chatName}", but WhatsApp is still "Syncing older messages" from your phone. Keep WhatsApp open on your phone for a moment (or open whatsapp(action="connect_web") briefly) so older history finishes syncing, then try again.`
						: hasFilters
							? `No messages matched your filters in ${webRes.chatName} on WhatsApp Web.`
							: `No readable text messages found in ${webRes.chatName} on WhatsApp Web.`;
					return toolResult<Record<string, unknown>>({
						chatName: webRes.chatName,
						count: 0,
						source: "web",
						filtered: hasFilters,
						syncingOlderMessages: Boolean(webRes.syncingOlderMessages),
					})
						.text(reason)
						.done();
				}
				const formatted = webRes.messages.map(m => `${m.fromMe ? "You" : m.sender}: ${m.text}`).join("\n");
				const syncNotice = webRes.syncingOlderMessages
					? `\n\n[Note: WhatsApp Web is still syncing older history from your phone for "${webRes.chatName}". Keep WhatsApp open on your phone for a moment and retry if older messages are missing.]`
					: "";
				return toolResult<Record<string, unknown>>({
					chatName: webRes.chatName,
					count: webRes.messages.length,
					source: "web",
					filtered: hasFilters,
					...(webRes.syncingOlderMessages ? { syncingOlderMessages: true } : {}),
				})
					.text(`${wrapUntrustedData(`whatsapp:messages:${webRes.chatName}`, formatted)}${syncNotice}`)
					.done();
			}

			const res = await this.#deps.readWhatsAppMessages({
				authDir: this.#authDir,
				chat: targetChat,
				limit: hasFilters ? Math.max((params.limit ?? 20) * 3, 60) : params.limit,
				refresh: params.refresh,
			});
			const filteredMessages = hasFilters
				? filterWhatsAppMessages(res.messages, {
						date: params.date,
						sender: params.sender,
						query: readFilterQuery,
						mediaOnly: params.media_only,
					}).slice(-(params.limit ?? 20))
				: res.messages;
			if (filteredMessages.length === 0) {
				return toolResult<Record<string, unknown>>({
					jid: res.jid,
					chatName: res.chatName,
					count: 0,
					filtered: hasFilters,
				})
					.text(
						hasFilters
							? `No cached messages matched your filters in ${res.chatName} (${res.jid}).`
							: `No messages captured yet for ${res.chatName} (${res.jid}). Link WhatsApp Web (action="connect_web") to read full previous history on demand, or keep the Live WhatsApp Listener running for new messages.`,
					)
					.done();
			}
			const formatted = filteredMessages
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
				count: filteredMessages.length,
				filtered: hasFilters,
			})
				.text(wrapUntrustedData(`whatsapp:messages:${res.chatName}`, formatted))
				.done();
		}

		if (params.action === "search_messages") {
			const searchQuery = params.query?.trim() || params.text?.trim();
			if (!searchQuery) {
				throw new ToolError("Missing required 'query' parameter for action 'search_messages'.");
			}
			const targetChat = params.chat?.trim() || params.to?.trim();
			if (targetChat) {
				const resolved = this.#deps.resolveWhatsAppChatTarget(this.#authDir, targetChat);
				const chatLabel = resolved?.chatName ?? targetChat;
				const chatKey = resolved?.jid ?? targetChat;
				const approvalKeys = buildApprovalKeys(chatKey, chatLabel, targetChat);
				const readableKeys = buildApprovalKeys(...loadReadableWhatsAppChats(this.#authDir));
				const isSelf = Boolean(selfJid && resolved?.jid === selfJid);
				const approved =
					isSelf ||
					[...approvalKeys].some(k => this.#sessionApprovedChats.has(k) || readableKeys.has(k));
				if (!approved) {
					if (context?.hasUI && context.ui) {
						const ALLOW_ONCE = "✓ Allow";
						const ALLOW_SESSION = "✓ Allow for this session";
						const DENY = "✖ Deny";
						const choice = await context.ui.select(
							`Allow Aery to search WhatsApp chat "${chatLabel}" for "${searchQuery}"?`,
							[ALLOW_ONCE, ALLOW_SESSION, DENY],
							{ signal },
						);
						if (choice === ALLOW_SESSION) {
							for (const key of approvalKeys) this.#sessionApprovedChats.add(key);
						} else if (choice !== ALLOW_ONCE) {
							throw new ToolError(`User denied searching WhatsApp chat "${chatLabel}".`);
						}
					} else {
						throw new ToolError(
							`Privacy guard: "${chatLabel}" (${chatKey}) is not on your approved readable WhatsApp chats list. Ask permission or call whatsapp(action="allow_read", chat="${chatLabel}") first.`,
						);
					}
				}
			} else if (context?.hasUI && context.ui) {
				const ALLOW = `✓ Search WhatsApp for "${searchQuery}"`;
				const choice = await context.ui.select(
					`Allow Aery to search across WhatsApp messages for "${searchQuery}"?`,
					[ALLOW, "✖ Cancel"],
					{ signal },
				);
				if (choice !== ALLOW) {
					throw new ToolError(`User cancelled searching WhatsApp messages.`);
				}
			} else {
				throw new ToolError(
					`Privacy guard: global search_messages requires interactive confirmation or specifying an approved 'chat'.`,
				);
			}

			if (webLinked) {
				const webSearch = await this.#deps.searchWhatsAppWebMessages({
					profileDir: webProfileDir,
					query: searchQuery,
					chat: targetChat,
					limit: params.limit,
					signal,
				});
				if (webSearch.matches.length === 0) {
					return toolResult<Record<string, unknown>>({
						count: 0,
						scope: webSearch.scope,
						...(webSearch.chatName ? { chatName: webSearch.chatName } : {}),
						source: "web",
					})
						.text(`No WhatsApp messages found matching "${searchQuery}".`)
						.done();
				}
				const formatted = webSearch.matches
					.map(m => `[${m.chatName}] ${m.sender}: ${m.text}`)
					.join("\n");
				return toolResult<Record<string, unknown>>({
					count: webSearch.matches.length,
					scope: webSearch.scope,
					...(webSearch.chatName ? { chatName: webSearch.chatName } : {}),
					source: "web",
				})
					.text(wrapUntrustedData(`whatsapp:search:${searchQuery}`, formatted))
					.done();
			}

			const cachedMatches = this.#deps.searchCachedWhatsAppMessages({
				authDir: this.#authDir,
				query: searchQuery,
				chat: targetChat,
				limit: params.limit,
			});
			if (cachedMatches.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0, source: "cache" })
					.text(`No cached WhatsApp messages found matching "${searchQuery}". Link WhatsApp Web (action="connect_web") to search full history.`)
					.done();
			}
			const formatted = cachedMatches
				.map(m => {
					const ts = new Date(m.timestamp).toISOString().replace("T", " ").slice(0, 16);
					return `[${ts}] [${m.chatName}] ${m.sender}: ${m.text}`;
				})
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: cachedMatches.length, source: "cache" })
				.text(wrapUntrustedData(`whatsapp:search:${searchQuery}`, formatted))
				.done();
		}

		if (params.action === "group_info") {
			const targetChat = params.chat?.trim() || params.to?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' (group name or @g.us JID) for action 'group_info'.");
			}
			const info = await this.#deps.getWhatsAppGroupInfo({
				authDir: this.#authDir,
				chat: targetChat,
			});
			const summaryLines = [
				`Group: ${info.subject} (${info.jid})`,
				`Participants: ${info.participantCount}`,
				...(info.createdAt ? [`Created: ${info.createdAt}`] : []),
				...(info.owner ? [`Owner: ${info.owner}`] : []),
				...(info.description ? [`Description:\n${info.description}`] : []),
				`Admins (${info.admins.length}): ${info.admins.join(", ") || "none"}`,
				"Members:",
				...info.participants.slice(0, 50).map(p => `- ${p.name} [${p.jid}] (${p.role})`),
			].join("\n");
			return toolResult<Record<string, unknown>>({ ...info })
				.text(wrapUntrustedData(`whatsapp:group:${info.subject}`, summaryLines))
				.done();
		}

		if (params.action === "check_number") {
			const inputs =
				params.numbers && params.numbers.length > 0
					? params.numbers
					: [params.to, params.chat, params.query].filter((v): v is string => Boolean(v?.trim()));
			if (inputs.length === 0) {
				throw new ToolError("Provide 'numbers' (or 'to'/'chat') for action 'check_number'.");
			}
			const checked = await this.#deps.checkWhatsAppNumbers({
				authDir: this.#authDir,
				numbers: inputs,
			});
			const formatted = checked
				.map(r => `- ${r.input}: ${r.exists ? `on WhatsApp (${r.jid ?? "registered"})` : "not registered"}`)
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: checked.length, results: checked })
				.text(formatted)
				.done();
		}

		if (params.action === "mark_read") {
			const targetChat = params.chat?.trim() || params.to?.trim();
			if (!targetChat) {
				throw new ToolError("Missing required 'chat' for action 'mark_read'.");
			}
			if (!webLinked) {
				throw new ToolError("Action 'mark_read' requires WhatsApp Web (whatsapp action='connect_web').");
			}
			const res = await this.#deps.markWhatsAppWebChatRead({
				profileDir: webProfileDir,
				chat: targetChat,
				signal,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Marked WhatsApp chat "${res.chatName}" as read.`)
				.done();
		}

		if (params.action === "send_file") {
			if (!params.file_path?.trim()) {
				throw new ToolError("Missing required 'file_path' parameter for action 'send_file'.");
			}
			const resolvedPath = path.isAbsolute(params.file_path.trim())
				? params.file_path.trim()
				: path.resolve(this.#cwd, params.file_path.trim());
			const targetRaw = params.to?.trim() || params.chat?.trim() || selfJid;
			if (!targetRaw) {
				throw new ToolError("Could not resolve recipient for action 'send_file'.");
			}
			const resolvedTarget = this.#resolveMutationTarget(targetRaw, webLinked);
			const isSelf = Boolean(selfJid && resolvedTarget.jid === selfJid);
			if (!isSelf) {
				await this.#authorizeExternalMutation({
					actionDesc: `file send to ${resolvedTarget.targetKey}`,
					promptLabel: `send "${path.basename(resolvedPath)}" to ${resolvedTarget.label}`,
					args: { to: resolvedTarget.targetKey, file: path.basename(resolvedPath) },
					confirmToken: params.confirm_token,
					context,
					signal,
				});
			}
			if (!resolvedTarget.jid || (!status.linked && webLinked)) {
				if (!webLinked) {
					throw new ToolError(
						`Sending file to "${resolvedTarget.label}" requires WhatsApp Web. Run whatsapp(action="connect_web") first.`,
					);
				}
				const webSent = await this.#deps.sendWhatsAppWebFile({
					profileDir: webProfileDir,
					chat: resolvedTarget.label,
					filePath: resolvedPath,
					caption: params.text?.trim() || undefined,
					signal,
				});
				return toolResult<Record<string, unknown>>({
					sent: true,
					jid: resolvedTarget.targetKey,
					chatName: webSent.chatName,
					fileName: webSent.fileName,
					source: "web",
				})
					.text(`Sent "${webSent.fileName}" via WhatsApp Web to ${webSent.chatName}.`)
					.done();
			}
			const sent = await this.#deps.sendWhatsAppFile({
				authDir: this.#authDir,
				to: resolvedTarget.jid,
				filePath: resolvedPath,
				caption: params.text?.trim() || undefined,
			});
			return toolResult<Record<string, unknown>>({ sent: true, ...sent })
				.text(`Sent ${sent.mediaType} "${sent.fileName}" via WhatsApp to ${sent.jid}.`)
				.done();
		}

		if (params.action === "edit_message" || params.action === "delete_message" || params.action === "react") {
			if (!params.message_id?.trim()) {
				throw new ToolError(`Action '${params.action}' requires 'message_id'.`);
			}
			if (params.action === "react" && params.emoji === undefined) {
				throw new ToolError("Action 'react' requires 'emoji' (use '' to remove a reaction).");
			}
			if (params.action === "edit_message" && !params.text?.trim()) {
				throw new ToolError("Action 'edit_message' requires 'text' with the updated message.");
			}
			const targetRaw = params.to?.trim() || params.chat?.trim() || selfJid;
			if (!targetRaw) {
				throw new ToolError(`Action '${params.action}' requires 'to' or 'chat'.`);
			}
			const resolvedTarget = this.#resolveMutationTarget(targetRaw, false);
			if (!resolvedTarget.jid) {
				throw new ToolError(`Action '${params.action}' requires a resolved WhatsApp JID or phone number.`);
			}
			const targetJid = resolvedTarget.jid;
			const isSelf = Boolean(selfJid && targetJid === selfJid);
			if (!isSelf) {
				const actionLabel =
					params.action === "edit_message"
						? `edit WhatsApp message in ${resolvedTarget.label}`
						: params.action === "delete_message"
							? `delete WhatsApp message in ${resolvedTarget.label}`
							: `react "${params.emoji}" in ${resolvedTarget.label}`;
				await this.#authorizeExternalMutation({
					actionDesc: `${params.action} for ${targetJid}`,
					promptLabel: actionLabel,
					args: { to: targetJid, messageId: params.message_id },
					confirmToken: params.confirm_token,
					context,
					signal,
				});
			}
			if (params.action === "edit_message") {
				const res = await this.#deps.editWhatsAppMessage({
					authDir: this.#authDir,
					to: targetJid,
					messageId: params.message_id,
					text: params.text!.trim(),
				});
				return toolResult<Record<string, unknown>>({ edited: true, jid: res.jid, messageId: res.messageId })
					.text(`Edited WhatsApp message ${res.messageId} in ${res.jid}.`)
					.done();
			}
			if (params.action === "react") {
				const res = await this.#deps.reactWhatsAppMessage({
					authDir: this.#authDir,
					to: targetJid,
					messageId: params.message_id,
					emoji: params.emoji!,
					fromMe: params.from_me,
				});
				return toolResult<Record<string, unknown>>({ reacted: true, ...res })
					.text(
						res.emoji
							? `Reacted ${res.emoji} to WhatsApp message ${res.messageId} in ${res.jid}.`
							: `Removed reaction from WhatsApp message ${res.messageId} in ${res.jid}.`,
					)
					.done();
			}
			const res = await this.#deps.deleteWhatsAppMessage({
				authDir: this.#authDir,
				to: targetJid,
				messageId: params.message_id,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, jid: res.jid, messageId: res.messageId })
				.text(`Deleted WhatsApp message ${res.messageId} in ${res.jid}.`)
				.done();
		}

		if (params.action === "send_poll") {
			const question = params.text?.trim();
			if (!question) {
				throw new ToolError("Action 'send_poll' requires 'text' with the poll question.");
			}
			if (!params.poll_options || params.poll_options.length < 2) {
				throw new ToolError("Action 'send_poll' requires 'poll_options' with 2 to 12 choices.");
			}
			const targetRaw = params.to?.trim() || params.chat?.trim();
			if (!targetRaw) {
				throw new ToolError("Action 'send_poll' requires 'to' or 'chat'.");
			}
			const resolvedTarget = this.#resolveMutationTarget(targetRaw, false);
			if (!resolvedTarget.jid) {
				throw new ToolError("Action 'send_poll' requires a resolved WhatsApp JID or phone number.");
			}
			const isSelf = Boolean(selfJid && resolvedTarget.jid === selfJid);
			if (!isSelf) {
				await this.#authorizeExternalMutation({
					actionDesc: `poll send to ${resolvedTarget.jid}`,
					promptLabel: `send poll "${question.slice(0, 60)}" to ${resolvedTarget.label}`,
					args: { to: resolvedTarget.jid, question },
					confirmToken: params.confirm_token,
					context,
					signal,
				});
			}
			const pollRes = await this.#deps.sendWhatsAppPoll({
				authDir: this.#authDir,
				to: resolvedTarget.jid,
				question,
				options: params.poll_options,
				selectableCount: params.selectable_count,
			});
			return toolResult<Record<string, unknown>>({ sent: true, ...pollRes })
				.text(`Sent WhatsApp poll "${pollRes.question}" (${pollRes.optionCount} options) to ${pollRes.jid}.`)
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
			const sent = await this.#deps.sendWhatsAppMessage({
				authDir: this.#authDir,
				to: selfJid,
				text: messageText,
			});
			return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid, messageId: sent.messageId })
				.text(`Sent WhatsApp message${sent.messageId ? ` [id=${sent.messageId}]` : ""} to yourself (${sent.jid}).`)
				.done();
		}

		// action === "send" (external recipient: contact/group name, unsaved phone, @username, or JID)
		const targetRaw = params.to?.trim() || params.chat?.trim();
		if (!targetRaw) {
			throw new ToolError("Missing required 'to' parameter (contact name, phone number, @username, or JID) for action 'send'.");
		}
		const resolvedTarget = this.#resolveMutationTarget(targetRaw, webLinked);
		const isSelf = Boolean(selfJid && resolvedTarget.jid === selfJid);
		if (!isSelf) {
			await this.#authorizeExternalMutation({
				actionDesc: `send to ${resolvedTarget.targetKey}`,
				promptLabel: `send WhatsApp message to ${resolvedTarget.targetKey} ("${messageText.slice(0, 80)}")`,
				args: { to: resolvedTarget.targetKey },
				confirmToken: params.confirm_token,
				context,
				signal,
			});
		}

		if (!resolvedTarget.jid || (!status.linked && webLinked)) {
			if (!webLinked) {
				throw new ToolError(
					`Sending to "${resolvedTarget.label}" requires WhatsApp Web. Run whatsapp(action="connect_web") or link in /settings -> Connect -> WhatsApp first.`,
				);
			}
			const webSent = await this.#deps.sendWhatsAppWebMessage({
				profileDir: webProfileDir,
				chat: resolvedTarget.label,
				text: messageText,
				signal,
			});
			return toolResult<Record<string, unknown>>({
				sent: true,
				jid: resolvedTarget.targetKey,
				chatName: webSent.chatName,
				source: "web",
			})
				.text(`Sent WhatsApp message via WhatsApp Web to ${webSent.chatName} (${resolvedTarget.label}).`)
				.done();
		}

		const sent = await this.#deps.sendWhatsAppMessage({
			authDir: this.#authDir,
			to: resolvedTarget.jid,
			text: messageText,
		});
		return toolResult<Record<string, unknown>>({ sent: true, jid: sent.jid, messageId: sent.messageId })
			.text(`Sent WhatsApp message${sent.messageId ? ` [id=${sent.messageId}]` : ""} to ${sent.jid}.`)
			.done();
	}
}
