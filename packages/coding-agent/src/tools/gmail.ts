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
		"list_drafts",
		"edit_draft",
		"delete_draft",
		"send",
		"schedule_send",
		"list_scheduled",
		"cancel_scheduled",
		"edit_scheduled",
		"reply",
		"forward",
		"archive",
		"mark_read",
		"mark_unread",
		"star",
		"unstar",
		"trash",
		"label",
		"labels",
	] as const),
	account: z
		.string()
		.optional()
		.describe("Optional Gmail account email (or partial match, e.g. 'work') to target or switch to"),
	query: z.string().optional().describe("Gmail search query, e.g. 'is:unread from:boss@example.com'"),
	max_results: z.number().int().min(1).max(50).optional().describe("Max messages to return (default 10)"),
	message_id: z.string().optional().describe("Gmail message ID for read, reply, forward, archive, star, trash, or label"),
	to: z.string().optional().describe("Recipient email address for draft, send, schedule_send, or forward"),
	cc: z.string().optional().describe("CC recipients"),
	bcc: z.string().optional().describe("BCC recipients"),
	subject: z.string().optional().describe("Email subject for draft, send, or schedule_send"),
	body: z.string().optional().describe("Plain-text email body for draft, send, schedule_send, reply, or forward"),
	attachments: z.array(z.string()).optional().describe("Local file paths to attach to draft, send, schedule_send, reply, or forward"),
	send_at: z
		.string()
		.optional()
		.describe("Future date/time for native Gmail schedule_send, e.g. '2026-12-02 09:00' or 'Dec 2, 2026 9:00 AM'"),
	reply_all: z.boolean().optional().describe("For action='reply', reply to all recipients instead of sender only"),
	draft_only: z.boolean().optional().describe("For action='reply' or 'forward', save as a Gmail draft instead of sending"),
	in_reply_to: z.string().optional().describe("Message-ID header when replying"),
	thread_id: z.string().optional().describe("Gmail thread ID when replying"),
	add_labels: z.array(z.string()).optional().describe("Label IDs to add"),
	remove_labels: z.array(z.string()).optional().describe("Label IDs to remove"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for outbound send/schedule/reply/forward"),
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
	readonly loadMode = "essential";
	readonly summary = "Full Gmail control: search, read, draft, list/edit/delete drafts, send, schedule_send, list/edit/cancel scheduled, reply, forward, attachments, archive, star, trash, and multi-account switching";
	readonly description =
		"Full Gmail control (status, accounts, switch_account, connect_browser, search, read, draft, list_drafts, edit_draft, delete_draft, send, schedule_send, list_scheduled, cancel_scheduled, edit_scheduled, reply, forward, archive, mark_read, mark_unread, star, unstar, trash, label, labels) with local file attachments. " +
		"Inbound email content is wrapped in an untrusted-data envelope; direct outbound sends/replies/forwards require approval, whereas draft / list_drafts / edit_draft / delete_draft / schedule_send / cancel_scheduled / edit_scheduled run without approval.";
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
					attachments: params.attachments,
					inReplyTo: params.in_reply_to,
					threadId: params.thread_id,
				});
				return toolResult<GmailToolDetails>({ action: "draft", messageId: draft.messageId })
					.text(
						`Created Gmail draft ${draft.id} to ${params.to} (subject: "${params.subject}"${params.attachments?.length ? `, ${params.attachments.length} attachment(s)` : ""}).`,
					)
					.done();
			}

			case "list_drafts": {
				const drafts = await client.listDrafts(params.max_results ?? 15);
				if (drafts.length === 0) {
					return toolResult<GmailToolDetails>({ action: "list_drafts", count: 0 })
						.text("No Gmail drafts found.")
						.done();
				}
				const formatted = drafts
					.map(m => `- [${m.id}] ${m.subject || "(no subject)"} | To: ${m.to || m.from} | ${m.date} | ${m.snippet}`)
					.join("\n");
				return toolResult<GmailToolDetails>({ action: "list_drafts", count: drafts.length })
					.text(wrapUntrustedData("gmail:drafts", formatted))
					.done();
			}

			case "delete_draft": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Action 'delete_draft' requires 'message_id' (from list_drafts or draft).");
				}
				const res = await client.deleteDraft(params.message_id);
				return toolResult<GmailToolDetails>({ action: "delete_draft", messageId: res.id })
					.text(`Deleted Gmail draft ${res.id}.`)
					.done();
			}

			case "edit_draft": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Action 'edit_draft' requires 'message_id' (from list_drafts).");
				}
				if (params.to === undefined && params.subject === undefined && params.body === undefined) {
					throw new ToolError("Action 'edit_draft' requires at least one of 'to', 'subject', or 'body'.");
				}
				const res = await client.editDraft({
					messageId: params.message_id,
					to: params.to,
					subject: params.subject,
					body: params.body,
				});
				return toolResult<GmailToolDetails>({ action: "edit_draft", messageId: res.id })
					.text(`Updated Gmail draft ${res.id}.`)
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
					if (_ctx?.hasUI && _ctx.ui) {
						const ALLOW = `✓ Send email to ${params.to}`;
						const choice = await _ctx.ui.select(
							`Allow Aery to send Gmail to ${params.to}?\nSubject: "${params.subject}"`,
							[ALLOW, "✖ Cancel"],
							{ signal: _signal },
						);
						if (choice !== ALLOW) {
							throw new ToolError(`User cancelled Gmail send to ${params.to}.`);
						}
					} else {
						throw new ToolError(
							`Gmail send blocked by TrustGate (${decision.reason}). Ask the user to confirm sending to ${params.to}, or create a draft first using action="draft".`,
						);
					}
				}
				const sent = await client.sendMessage({
					to: params.to,
					cc: params.cc,
					bcc: params.bcc,
					subject: params.subject,
					body: params.body,
					attachments: params.attachments,
					inReplyTo: params.in_reply_to,
					threadId: params.thread_id,
				});
				return toolResult<GmailToolDetails>({ action: "send", messageId: sent.id })
					.text(`Sent Gmail message ${sent.id} (thread ${sent.threadId}) to ${params.to}.`)
					.done();
			}

			case "schedule_send": {
				if (!params.to || !params.subject || !params.body || !params.send_at) {
					throw new ToolError("Action 'schedule_send' requires 'to', 'subject', 'body', and 'send_at'.");
				}
				const scheduled = await client.scheduleSend({
					to: params.to,
					cc: params.cc,
					bcc: params.bcc,
					subject: params.subject,
					body: params.body,
					attachments: params.attachments,
					sendAt: params.send_at,
				});
				return toolResult<GmailToolDetails>({ action: "schedule_send", messageId: scheduled.id })
					.text(`Scheduled Gmail message ${scheduled.id} to ${params.to} for ${scheduled.scheduledFor}.`)
					.done();
			}

			case "list_scheduled": {
				const messages =
					client instanceof GmailBrowserClient
						? await client.listScheduled(params.max_results ?? 15)
						: await client.searchMessages({ query: "in:scheduled", maxResults: params.max_results ?? 15 });
				if (messages.length === 0) {
					return toolResult<GmailToolDetails>({ action: "list_scheduled", count: 0 })
						.text("No scheduled Gmail messages found.")
						.done();
				}
				const formatted = messages
					.map(m => `- [${m.id}] ${m.subject || "(no subject)"} | From/To: ${m.from || m.to} | ${m.date} | ${m.snippet}`)
					.join("\n");
				return toolResult<GmailToolDetails>({ action: "list_scheduled", count: messages.length })
					.text(wrapUntrustedData("gmail:scheduled", formatted))
					.done();
			}

			case "cancel_scheduled": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Action 'cancel_scheduled' requires 'message_id' (from list_scheduled).");
				}
				if (!(client instanceof GmailBrowserClient)) {
					throw new ToolError("Action 'cancel_scheduled' requires a connected Gmail Browser session.");
				}
				const res = await client.cancelScheduled(params.message_id);
				return toolResult<GmailToolDetails>({ action: "cancel_scheduled", messageId: res.id })
					.text(`Cancelled scheduled send for ${res.id} and converted it back to an editable draft.`)
					.done();
			}

			case "edit_scheduled": {
				if (!params.message_id?.trim()) {
					throw new ToolError("Action 'edit_scheduled' requires 'message_id' (from list_scheduled).");
				}
				if (!(client instanceof GmailBrowserClient)) {
					throw new ToolError("Action 'edit_scheduled' requires a connected Gmail Browser session.");
				}
				const res = await client.editScheduled({
					messageId: params.message_id,
					to: params.to,
					cc: params.cc,
					bcc: params.bcc,
					subject: params.subject,
					body: params.body,
					attachments: params.attachments,
					sendAt: params.send_at,
				});
				return toolResult<GmailToolDetails>({ action: "edit_scheduled", messageId: res.id })
					.text(
						res.mode === "scheduled"
							? `Updated and rescheduled Gmail message ${res.id} for ${res.scheduledFor}.`
							: `Cancelled schedule and updated Gmail draft ${res.id}.`,
					)
					.done();
			}

			case "reply": {
				if (!params.message_id?.trim() || !params.body) {
					throw new ToolError("Action 'reply' requires 'message_id' and 'body'.");
				}
				if (!params.draft_only) {
					const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
					const gate = new TrustGate({ rules });
					const decision = gate.evaluate(
						{
							action: "gmail:reply",
							args: { message_id: params.message_id },
							confirmToken: params.confirm_token,
						},
						"confirm",
					);
					if (decision.status !== "allowed") {
						if (_ctx?.hasUI && _ctx.ui) {
							const ALLOW = `✓ Send reply on thread ${params.message_id}`;
							const choice = await _ctx.ui.select(
								`Allow Aery to send Gmail reply on thread ${params.message_id}?`,
								[ALLOW, "✖ Cancel"],
								{ signal: _signal },
							);
							if (choice !== ALLOW) {
								throw new ToolError(`User cancelled Gmail reply on thread ${params.message_id}.`);
							}
						} else {
							throw new ToolError(
								`Gmail reply blocked by TrustGate (${decision.reason}). Ask the user to confirm replying, or pass draft_only=true to save a draft reply.`,
							);
						}
					}
				}
				const res = await client.replyMessage({
					messageId: params.message_id.trim(),
					body: params.body,
					replyAll: params.reply_all,
					attachments: params.attachments,
					draftOnly: params.draft_only,
				});
				return toolResult<GmailToolDetails>({ action: "reply", messageId: res.id })
					.text(
						res.mode === "draft"
							? `Saved inline Gmail reply draft (${res.id}) on thread ${params.message_id}.`
							: `Sent inline Gmail reply (${res.id}) on thread ${params.message_id}.`,
					)
					.done();
			}

			case "forward": {
				if (!params.message_id?.trim() || !params.to) {
					throw new ToolError("Action 'forward' requires 'message_id' and 'to'.");
				}
				if (!params.draft_only) {
					const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
					const gate = new TrustGate({ rules });
					const decision = gate.evaluate(
						{
							action: "gmail:forward",
							args: { message_id: params.message_id, to: params.to },
							confirmToken: params.confirm_token,
						},
						"confirm",
					);
					if (decision.status !== "allowed") {
						if (_ctx?.hasUI && _ctx.ui) {
							const ALLOW = `✓ Forward email to ${params.to}`;
							const choice = await _ctx.ui.select(
								`Allow Aery to forward Gmail message ${params.message_id} to ${params.to}?`,
								[ALLOW, "✖ Cancel"],
								{ signal: _signal },
							);
							if (choice !== ALLOW) {
								throw new ToolError(`User cancelled Gmail forward to ${params.to}.`);
							}
						} else {
							throw new ToolError(
								`Gmail forward blocked by TrustGate (${decision.reason}). Ask the user to confirm forwarding to ${params.to}, or pass draft_only=true to save a draft.`,
							);
						}
					}
				}
				const res = await client.forwardMessage({
					messageId: params.message_id.trim(),
					to: params.to,
					body: params.body,
					attachments: params.attachments,
					draftOnly: params.draft_only,
				});
				return toolResult<GmailToolDetails>({ action: "forward", messageId: res.id })
					.text(
						res.mode === "draft"
							? `Saved Gmail forward draft (${res.id}) to ${params.to}.`
							: `Forwarded Gmail message ${params.message_id} to ${params.to} (${res.id}).`,
					)
					.done();
			}

			case "archive":
			case "mark_read":
			case "mark_unread":
			case "star":
			case "unstar":
			case "trash": {
				if (!params.message_id?.trim()) {
					throw new ToolError(`Missing required 'message_id' for action '${params.action}'.`);
				}
				await client.manageMessage(params.message_id.trim(), params.action);
				return toolResult<GmailToolDetails>({ action: params.action, messageId: params.message_id.trim() })
					.text(`Applied '${params.action}' to Gmail message ${params.message_id.trim()}.`)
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
