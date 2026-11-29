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

const VaultParamsSchema = z.object({
	action: z.enum(["list", "status"]).describe("Vault action: list saved metadata or check vault status"),
	kind: z.enum(["login", "card"]).optional().describe("Optional filter by entry kind"),
	origin: z.string().optional().describe("Optional origin filter (e.g. https://example.com)"),
});

export class VaultTool implements AgentTool<typeof VaultParamsSchema> {
	readonly name = "vault";
	readonly label = "Zero-LLM Vault";
	readonly description =
		"Inspect saved login/card metadata in Aery's Zero-LLM Vault. Never exposes raw passwords, TOTP secrets, or full card numbers to the model.";
	readonly parameters = VaultParamsSchema;

	readonly #dbPath: string;

	constructor(dbPath?: string) {
		this.#dbPath = dbPath ?? path.join(getAgentDir(), "vault.db");
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof VaultParamsSchema>,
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
