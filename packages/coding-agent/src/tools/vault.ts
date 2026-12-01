/**
 * Zero-LLM Vault Tool.
 *
 * Exposes safe metadata listing (`list`) and origin-bound credential injection
 * (`sign_in`) to the agent. Raw passwords, TOTP codes, and card numbers are
 * NEVER returned in tool output.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils/dirs";
import * as z from "zod/v4";
import { ZeroLlmVault } from "../security/vault";
import { requestVaultLoginViaLocalForm } from "../security/vault-prompt";

const VaultParamsSchema = z.object({
	action: z
		.enum(["list", "status", "request_login"])
		.describe("Vault action: list saved metadata, check vault status, or open a secure local form for the user to enter credentials"),
	kind: z.enum(["login", "card"]).optional().describe("Optional filter by entry kind"),
	origin: z.string().optional().describe("Site origin (e.g. https://github.com) for filtering or request_login"),
	label: z.string().optional().describe("Human-readable label for request_login (e.g. 'GitHub')"),
	username_hint: z.string().optional().describe("Optional pre-filled username/email hint for request_login"),
	reason: z.string().optional().describe("Short explanation shown to the user explaining why the login is needed"),
	timeout_seconds: z.number().int().min(10).max(600).optional().describe("Timeout in seconds for request_login (default 180)"),
});

export class VaultTool implements AgentTool<typeof VaultParamsSchema> {
	readonly name = "vault";
	readonly label = "Zero-LLM Vault";
	readonly description =
		"Inspect saved login/card metadata (`list`/`status`) or automatically pop up a secure local Vault form (`request_login`) whenever a website or account needs credentials. Always prefer calling `request_login` directly over asking the user to paste passwords in chat or run `/vault` manually. Never exposes raw passwords or TOTP secrets to the model.";
	readonly parameters = VaultParamsSchema;

	readonly #dbPath: string;
	readonly #openBrowser: boolean;
	readonly #onPromptUrl?: (url: string) => void;

	constructor(dbPath?: string, options?: { openBrowser?: boolean; onPromptUrl?: (url: string) => void }) {
		this.#dbPath = dbPath ?? path.join(getAgentDir(), "vault.db");
		this.#openBrowser = options?.openBrowser ?? true;
		this.#onPromptUrl = options?.onPromptUrl;
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof VaultParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: (partial: AgentToolResult<Record<string, unknown>>) => void,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const vault = new ZeroLlmVault(this.#dbPath);
		try {
			if (params.action === "status") {
				const entries = vault.listMetadata();
				const logins = entries.filter(e => e.kind === "login").length;
				const cards = entries.filter(e => e.kind === "card").length;
				return {
					content: [
						{
							type: "text",
							text: `Zero-LLM Vault ready (${logins} logins, ${cards} cards stored; secrets are AES-256-GCM encrypted and never exposed to the model).`,
						},
					],
					details: { logins, cards },
				};
			}

			if (params.action === "request_login") {
				if (!params.origin?.trim()) {
					throw new Error("Action 'request_login' requires 'origin' (e.g. https://github.com).");
				}
				const label = params.label?.trim() || new URL(params.origin).hostname;
				const meta = await requestVaultLoginViaLocalForm(vault, {
					label,
					origin: params.origin.trim(),
					usernameHint: params.username_hint,
					reason: params.reason,
					timeoutMs: (params.timeout_seconds ?? 180) * 1000,
					openBrowser: this.#openBrowser,
					signal,
					onUrl: url => {
						this.#onPromptUrl?.(url);
						onUpdate?.({
							content: [
								{
									type: "text",
									text: `🔐 Opened encrypted Vault login form for ${label}: ${url}\nEnter your credentials in the browser window (or click the link above).`,
								},
							],
							details: { url, label, origin: params.origin.trim() },
						});
					},
				});
				return {
					content: [
						{
							type: "text",
							text: `User saved encrypted login "${meta.label}" (${meta.origin}) [entry_id=${meta.id}] (user=${meta.kind === "login" ? meta.username : ""}, totp=${meta.kind === "login" && meta.hasTotp ? "yes" : "no"}). You can now call browser action="vault_fill" with entry_id="${meta.id}".`,
						},
					],
					details: { entry: meta },
				};
			}

			const entries = vault.listMetadata({ kind: params.kind, origin: params.origin });
			if (entries.length === 0) {
				return {
					content: [{ type: "text", text: "No matching entries found in Zero-LLM Vault." }],
					details: { count: 0 },
				};
			}
			const lines = entries.map(entry =>
				entry.kind === "login"
					? `- [${entry.id}] login "${entry.label}" (${entry.origin}) user=${entry.username} totp=${entry.hasTotp ? "yes" : "no"}`
					: `- [${entry.id}] card "${entry.label}" (${entry.cardholder}, ending ${entry.last4}, exp ${entry.expiryMonth}/${entry.expiryYear})`,
			);
			return {
				content: [{ type: "text", text: `Zero-LLM Vault entries (metadata only):\n${lines.join("\n")}` }],
				details: { count: entries.length, entries },
			};
		} finally {
			vault.close();
		}
	}
}
