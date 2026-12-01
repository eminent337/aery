/**
 * Built-in Gmail Tool.
 *
 * Connects Aery to Gmail via Gmail REST API v1 with:
 * - Untrusted-content envelope wrapping on all inbound email reads/searches
 *   to defend against prompt injection hidden in emails.
 * - TrustGate confirmation binding on outbound `send` actions.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import { GmailClient, GmailCredentialStore } from "../connectors/gmail";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const gmailSchema = z.object({
	action: z.enum([
		"status",
		"accounts",
		"switch_account",
		"connect_browser",
		"search",
		"read",
		"draft",
		"send",
		"label",
		"labels",
	] as const),
	account: z
		.string()
		.optional()
		.describe("Optional Gmail account email (or partial match, e.g. 'work') to target or switch to"),
	query: z.string().optional().describe("Gmail search query, e.g. 'is:unread from:boss@example.com'"),
	max_results: z.number().int().min(1).max(50).optional().describe("Max messages to return (default 10)"),
	message_id: z.string().optional().describe("Gmail message ID for read or label"),
	to: z.string().optional().describe("Recipient email address for draft/send"),
	cc: z.string().optional().describe("CC recipients"),
	bcc: z.string().optional().describe("BCC recipients"),
	subject: z.string().optional().describe("Email subject for draft/send"),
	body: z.string().optional().describe("Plain-text email body for draft/send"),
	in_reply_to: z.string().optional().describe("Message-ID header when replying"),
	thread_id: z.string().optional().describe("Gmail thread ID when replying"),
	add_labels: z.array(z.string()).optional().describe("Label IDs to add"),
	remove_labels: z.array(z.string()).optional().describe("Label IDs to remove"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for send"),
});

export type GmailToolParams = z.infer<typeof gmailSchema>;

export interface GmailToolDetails {
	action: GmailToolParams["action"];
	count?: number;
	messageId?: string;
}

export class GmailTool implements AgentTool<typeof gmailSchema, GmailToolDetails> {
	readonly name = "gmail";
	readonly label = "Gmail";
	readonly loadMode = "discoverable";
	readonly summary = "Read, search, draft, send, and label Gmail messages";
	readonly description =
		"Interact with Gmail (status, search, read, draft, send, label, labels). " +
		"Inbound email content is wrapped in an untrusted-data envelope; outbound sends require TrustGate confirmation.";
	readonly parameters = gmailSchema;
	readonly strict = true;

	constructor(private readonly _session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: GmailToolParams,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<GmailToolDetails>,
		_ctx?: AgentToolContext,
	): Promise<AgentToolResult<GmailToolDetails>> {
		const store = new GmailCredentialStore(path.join(getAgentDir(), "gmail-auth.json"));
		const client = new GmailClient(store, fetch, params.account);

		switch (params.action) {
			case "accounts": {
				const accounts = store.listAccounts();
				if (accounts.length === 0) {
					return toolResult<GmailToolDetails>({ action: "accounts", count: 0 })
						.text("No Gmail accounts connected. Open /settings -> Connect -> Gmail to add one.")
						.done();
				}
				const lines = accounts.map(a => `${a.active ? "● [active]" : "○         "} ${a.email} (${a.mode})`);
				return toolResult<GmailToolDetails>({ action: "accounts", count: accounts.length })
					.text(lines.join("\n"))
					.done();
			}

			case "switch_account": {
				if (!params.account) {
					throw new ToolError("Provide `account` (email or partial match) to switch active Gmail account.");
				}
				const active = store.setActiveAccount(params.account);
				return toolResult<GmailToolDetails>({ action: "switch_account" })
					.text(`Switched active Gmail account to ${active}.`)
					.done();
			}

			case "connect_browser": {
				const { runGmailBrowserAccountLogin } = await import("../connectors/gmail-browser");
				const profilesRoot = path.join(getAgentDir(), "gmail-browser-profiles");
				const res = await runGmailBrowserAccountLogin({ profilesRoot });
				store.saveAccount(res.email, {
					browserProfileDir: res.profileDir,
					browserEmail: res.email,
					email: res.email,
				});
				return toolResult<GmailToolDetails>({ action: "connect_browser" })
					.text(`Gmail connected via browser session (${res.email}) and set as the active account.`)
					.done();
			}

			case "status": {
				const creds = store.load(params.account);
				if (!creds) {
					return toolResult<GmailToolDetails>({ action: "status" })
						.text(
							"Gmail is not connected. Open /settings -> Connect -> Gmail to sign in with Gmail Browser, App Password, or OAuth.",
						)
						.done();
				}
				try {
					const profile = await client.getProfile();
					const accounts = store.listAccounts();
					const others = accounts.length > 1 ? ` | Connected accounts: ${accounts.map(a => (a.active ? `*${a.email}` : a.email)).join(", ")}` : "";
					return toolResult<GmailToolDetails>({ action: "status", count: accounts.length })
						.text(
							`Gmail connected: ${profile.emailAddress} (${profile.messagesTotal} messages, ${profile.threadsTotal} threads)${others}`,
						)
						.done();
				} catch (err) {
					return toolResult<GmailToolDetails>({ action: "status" })
						.text(`Gmail credentials stored, but profile check failed: ${err instanceof Error ? err.message : String(err)}`)
						.done();
				}
			}

			case "labels": {
				const labels = await client.listLabels();
				const lines = labels.map(l => `- ${l.id}: ${l.name}`);
				return toolResult<GmailToolDetails>({ action: "labels", count: labels.length })
					.text(lines.length > 0 ? lines.join("\n") : "No labels found.")
					.done();
			}

			case "search": {
				const messages = await client.searchMessages({
					query: params.query,
					maxResults: params.max_results ?? 10,
				});
				if (messages.length === 0) {
					return toolResult<GmailToolDetails>({ action: "search", count: 0 })
						.text("No Gmail messages matched the query.")
						.done();
				}
				const formatted = messages
					.map(
						m =>
							`ID: ${m.id}\nThread: ${m.threadId}\nFrom: ${m.from}\nSubject: ${m.subject}\nDate: ${m.date}\nLabels: ${m.labelIds.join(", ")}\nSnippet: ${m.snippet}`,
					)
					.join("\n---\n");
				const wrapped = wrapUntrustedData("gmail:search", formatted);
				return toolResult<GmailToolDetails>({ action: "search", count: messages.length }).text(wrapped).done();
			}

			case "read": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Missing required 'message_id' for action 'read'.");
				}
				const msg = await client.readMessage(params.message_id.trim());
				const body = [
					`ID: ${msg.id}`,
					`Thread: ${msg.threadId}`,
					`From: ${msg.from}`,
					`To: ${msg.to}`,
					`Subject: ${msg.subject}`,
					`Date: ${msg.date}`,
					`Labels: ${msg.labelIds.join(", ")}`,
					msg.attachments.length > 0 ? `Attachments: ${msg.attachments.join(", ")}` : undefined,
					"",
					msg.body,
				]
					.filter((line): line is string => line !== undefined)
					.join("\n");
				const wrapped = wrapUntrustedData(`gmail:message:${msg.id}`, body);
				return toolResult<GmailToolDetails>({ action: "read", messageId: msg.id }).text(wrapped).done();
			}

			case "draft": {
				if (!params.to || !params.subject || !params.body) {
					throw new ToolError("Action 'draft' requires 'to', 'subject', and 'body'.");
				}
				const draft = await client.createDraft({
					to: params.to,
					cc: params.cc,
					bcc: params.bcc,
					subject: params.subject,
					body: params.body,
					inReplyTo: params.in_reply_to,
					threadId: params.thread_id,
				});
				return toolResult<GmailToolDetails>({ action: "draft", messageId: draft.messageId })
					.text(`Created Gmail draft ${draft.id} to ${params.to} (subject: "${params.subject}").`)
					.done();
			}

			case "send": {
				if (!params.to || !params.subject || !params.body) {
					throw new ToolError("Action 'send' requires 'to', 'subject', and 'body'.");
				}
				const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
				const gate = new TrustGate({ rules });
				const decision = gate.evaluate(
					{
						action: "gmail:send",
						args: { to: params.to, subject: params.subject },
						confirmToken: params.confirm_token,
					},
					"confirm",
				);
				if (decision.status !== "allowed") {
					throw new ToolError(
						`Gmail send blocked by TrustGate (${decision.reason}). Ask the user to confirm sending to ${params.to}, or create a draft first using action="draft".`,
					);
				}
				const sent = await client.sendMessage({
					to: params.to,
					cc: params.cc,
					bcc: params.bcc,
					subject: params.subject,
					body: params.body,
					inReplyTo: params.in_reply_to,
					threadId: params.thread_id,
				});
				return toolResult<GmailToolDetails>({ action: "send", messageId: sent.id })
					.text(`Sent Gmail message ${sent.id} (thread ${sent.threadId}) to ${params.to}.`)
					.done();
			}

			case "label": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Missing required 'message_id' for action 'label'.");
				}
				const updated = await client.modifyLabels(params.message_id.trim(), {
					addLabelIds: params.add_labels,
					removeLabelIds: params.remove_labels,
				});
				return toolResult<GmailToolDetails>({ action: "label", messageId: updated.id })
					.text(`Updated labels on ${updated.id}: ${updated.labelIds.join(", ") || "(none)"}`)
					.done();
			}
		}
	}
}
