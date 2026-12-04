/**
 * Built-in LinkedIn Tool.
 *
 * Allows Aery to:
 * - `status`: check whether LinkedIn is connected via persistent Chromium profile.
 * - `connect`: open a visible Chromium window to `linkedin.com/login` so the user signs in once.
 * - `disconnect`: unlink LinkedIn and clear `~/.aery/agent/linkedin-browser-profile/` (also available in `/settings -> Connect -> LinkedIn`).
 * - `read_profile`: read the user's own LinkedIn profile (`me`) or a specified profile URL.
 * - `search_jobs`: search LinkedIn Jobs by keyword and optional location.
 * - `read_messages`: read recent LinkedIn inbox threads and active conversation messages.
 * - `send_message`: send a LinkedIn message (gated by 1-click TUI approval / TrustGate).
 * - `create_post`: publish a LinkedIn feed post (gated by 1-click TUI approval / TrustGate).
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import {
	clearLinkedInAuth,
	createLinkedInPost,
	getLinkedInAuthStatus,
	getLinkedInProfileDir,
	readLinkedInMessages,
	readLinkedInProfile,
	runLinkedInLogin,
	searchLinkedInJobs,
	sendLinkedInMessage,
} from "../connectors/linkedin-browser";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const linkedinSchema = z.object({
	action: z.enum([
		"status",
		"connect",
		"disconnect",
		"read_profile",
		"search_jobs",
		"read_messages",
		"send_message",
		"create_post",
	] as const),
	profile_url: z.string().optional().describe("LinkedIn profile URL for action='read_profile' (defaults to your own profile)"),
	query: z.string().optional().describe("Job search keywords for action='search_jobs'"),
	location: z.string().optional().describe("Optional location filter for action='search_jobs'"),
	recipient: z.string().optional().describe("Recipient name or profile URL for action='send_message'"),
	text: z.string().optional().describe("Message or post body for send_message / create_post"),
	limit: z.number().int().min(1).max(30).optional().describe("Max job results or message threads (default 15)"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external write actions"),
});

export type LinkedInToolParams = z.infer<typeof linkedinSchema>;

export class LinkedInTool implements AgentTool<typeof linkedinSchema> {
	readonly name = "linkedin";
	readonly label = "LinkedIn";
	readonly loadMode = "essential";
	readonly summary = "Connect LinkedIn, read profile/messages, search jobs, and send messages or posts with approval";
	readonly description =
		"Interact with the user's connected LinkedIn account (status, connect, disconnect, read_profile, search_jobs, read_messages, send_message, create_post). " +
		"External writes (send_message, create_post) require 1-click user approval. The user can also connect/disconnect anytime in /settings -> Connect -> LinkedIn.";
	readonly parameters = linkedinSchema;
	readonly strict = true;

	readonly #profileDir: string;

	constructor(_session?: ToolSession, profileDir?: string) {
		this.#profileDir = profileDir ?? getLinkedInProfileDir(getAgentDir());
	}

	async #confirmExternalWrite(
		actionName: string,
		promptTitle: string,
		confirmToken: string | undefined,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<void> {
		if (context?.hasUI && context.ui) {
			const APPROVE = `✓ Approve ${actionName}`;
			const CANCEL = "✖ Cancel";
			const choice = await context.ui.select(promptTitle, [APPROVE, CANCEL], { signal });
			if (choice !== APPROVE) {
				throw new ToolError(`User cancelled LinkedIn ${actionName}.`);
			}
			return;
		}
		const gate = new TrustGate(new TrustRulesStore());
		const decision = gate.evaluate({
			toolName: "linkedin",
			action: actionName,
			target: "linkedin.com",
			confirmToken,
		});
		if (decision.decision === "deny") {
			throw new ToolError(decision.reason);
		}
		if (decision.decision === "confirm") {
			throw new ToolError(
				`${decision.reason} Re-run with confirm_token="${decision.confirmToken}" after explicit user approval.`,
			);
		}
	}

	async execute(
		_toolCallId: string,
		params: LinkedInToolParams,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = getLinkedInAuthStatus(this.#profileDir);

		if (params.action === "status") {
			if (!status.linked) {
				return toolResult<Record<string, unknown>>({ linked: false })
					.text("LinkedIn is not connected. Run linkedin(action='connect') or open /settings -> Connect -> LinkedIn.")
					.done();
			}
			return toolResult<Record<string, unknown>>({ linked: true, name: status.name, linkedAt: status.linkedAt })
				.text(`LinkedIn connected${status.name ? ` (${status.name})` : ""}. Disconnect anytime in /settings -> Connect -> LinkedIn.`)
				.done();
		}

		if (params.action === "connect") {
			const res = await runLinkedInLogin({ profileDir: this.#profileDir });
			return toolResult<Record<string, unknown>>({ linked: true, name: res.name })
				.text(`LinkedIn connected${res.name ? ` as ${res.name}` : ""}!`)
				.done();
		}

		if (params.action === "disconnect") {
			const removed = clearLinkedInAuth(this.#profileDir);
			return toolResult<Record<string, unknown>>({ linked: false, removed })
				.text(removed ? "LinkedIn disconnected and session cleared." : "LinkedIn was already disconnected.")
				.done();
		}

		if (!status.linked) {
			throw new ToolError("LinkedIn is not connected. Connect via /settings -> Connect -> LinkedIn or linkedin(action='connect').");
		}

		if (params.action === "read_profile") {
			const profile = await readLinkedInProfile({
				profileDir: this.#profileDir,
				profileUrl: params.profile_url,
			});
			const summary = [
				`Name: ${profile.name || "(unknown)"}`,
				profile.headline ? `Headline: ${profile.headline}` : "",
				profile.location ? `Location: ${profile.location}` : "",
				`URL: ${profile.url}`,
				"",
				profile.text,
			]
				.filter(Boolean)
				.join("\n");
			return toolResult<Record<string, unknown>>({ url: profile.url, name: profile.name })
				.text(wrapUntrustedData(`linkedin:profile:${profile.url}`, summary))
				.done();
		}

		if (params.action === "search_jobs") {
			if (!params.query?.trim()) {
				throw new ToolError("Missing required 'query' for action 'search_jobs'.");
			}
			const jobs = await searchLinkedInJobs({
				profileDir: this.#profileDir,
				query: params.query,
				location: params.location,
				limit: params.limit,
			});
			if (jobs.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text(`No LinkedIn jobs found for "${params.query}".`)
					.done();
			}
			const formatted = jobs
				.map((j, i) => `${i + 1}. ${j.title}${j.company ? ` — ${j.company}` : ""}${j.location ? ` (${j.location})` : ""}\n   ${j.url}`)
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: jobs.length })
				.text(wrapUntrustedData(`linkedin:jobs:${params.query}`, formatted))
				.done();
		}

		if (params.action === "read_messages") {
			const inbox = await readLinkedInMessages({
				profileDir: this.#profileDir,
				limit: params.limit,
			});
			const threadLines = inbox.threads.map(
				t => `- ${t.sender}${t.time ? ` (${t.time})` : ""}: ${t.snippet}`,
			);
			const combined = [
				"Recent Threads:",
				...(threadLines.length > 0 ? threadLines : ["(none visible)"]),
				"",
				"Active Conversation:",
				inbox.activeThreadText || "(none selected)",
			].join("\n");
			return toolResult<Record<string, unknown>>({ threadCount: inbox.threads.length })
				.text(wrapUntrustedData("linkedin:messages", combined))
				.done();
		}

		if (params.action === "send_message") {
			if (!params.recipient?.trim() || !params.text?.trim()) {
				throw new ToolError("Action 'send_message' requires both 'recipient' and 'text'.");
			}
			await this.#confirmExternalWrite(
				"send_message",
				`Send LinkedIn message to "${params.recipient.trim()}"?\n"${params.text.trim().slice(0, 140)}"`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await sendLinkedInMessage({
				profileDir: this.#profileDir,
				recipient: params.recipient,
				text: params.text,
			});
			return toolResult<Record<string, unknown>>({ sent: true, recipient: res.recipient })
				.text(`Sent LinkedIn message to ${res.recipient}.`)
				.done();
		}

		if (params.action === "create_post") {
			if (!params.text?.trim()) {
				throw new ToolError("Action 'create_post' requires 'text'.");
			}
			await this.#confirmExternalWrite(
				"create_post",
				`Publish this LinkedIn post?\n"${params.text.trim().slice(0, 160)}"`,
				params.confirm_token,
				context,
				signal,
			);
			await createLinkedInPost({
				profileDir: this.#profileDir,
				text: params.text,
			});
			return toolResult<Record<string, unknown>>({ posted: true })
				.text("Published LinkedIn post.")
				.done();
		}

		throw new ToolError(`Unsupported LinkedIn action: ${(params as LinkedInToolParams).action}`);
	}
}
