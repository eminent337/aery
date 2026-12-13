/**
 * Zero-LLM Vault Tool.
 *
 * Exposes safe metadata listing (`list`/`status`), browser login capture
 * (`request_login`), masked in-terminal secret capture (`request_secret`), and
 * Zero-LLM secret-injected command execution (`run_with_secrets`) with automatic
 * stdout/stderr redaction. Raw passwords, API keys, TOTP codes, and card numbers
 * NEVER enter the LLM context or chat transcripts.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils/dirs";
import * as z from "zod/v4";
import { ZeroLlmVault } from "../security/vault";
import { requestVaultLoginViaLocalForm } from "../security/vault-prompt";

const VaultParamsSchema = z.object({
	action: z
		.enum(["list", "status", "request_login", "request_secret", "run_with_secrets"])
		.describe(
			"Vault action: list saved metadata, check status, request_login (browser form for site logins), request_secret (masked terminal popup for API keys/tokens), or run_with_secrets (execute shell command with encrypted secrets injected as env vars and auto-redacted output)",
		),
	kind: z.enum(["login", "card", "secret"]).optional().describe("Optional filter by entry kind"),
	origin: z.string().optional().describe("Site origin (e.g. https://github.com) for filtering or request_login"),
	label: z.string().optional().describe("Human-readable label for request_login or request_secret (e.g. 'Stripe API Key')"),
	env_var: z
		.string()
		.optional()
		.describe("Environment variable name for request_secret (e.g. 'STRIPE_API_KEY', 'GITHUB_TOKEN', 'DATABASE_URL')"),
	secrets: z
		.array(z.string())
		.optional()
		.describe("List of secret env_var names or entry_ids to inject for action='run_with_secrets'"),
	command: z
		.string()
		.optional()
		.describe("Shell command to execute for action='run_with_secrets' (reference secrets as $ENV_VAR)"),
	username_hint: z.string().optional().describe("Optional pre-filled username/email hint for request_login"),
	reason: z.string().optional().describe("Short explanation shown to the user explaining why the secret/login is needed"),
	timeout_seconds: z
		.number()
		.int()
		.min(5)
		.max(600)
		.optional()
		.describe("Timeout in seconds for request_login (default 180) or run_with_secrets (default 60)"),
});

/**
 * Strip bracketed-paste escape sequences (`\x1b[200~` / `\x1b[201~`) and
 * normalize pasted text for masked terminal input.
 */
function stripBracketedPaste(data: string): string {
	return data.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "");
}

async function promptMaskedSecretInTerminal(
	context: AgentToolContext,
	options: { envVar: string; label: string; reason?: string },
): Promise<string | undefined> {
	const ui = context.ui;
	if (!ui) return undefined;

	// Prefer a true masked (`••••`) overlay modal via ui.custom when available
	if (typeof ui.custom === "function") {
		return ui.custom<string | undefined>(
			(tui, uiTheme, _kb, done) => {
				let buffer = "";
				let showError = "";

				return {
					render(width: number): string[] {
						const innerW = Math.max(40, Math.min(width - 4, 72));
						const border = uiTheme.fg("border", "─".repeat(innerW));
						const masked =
							buffer.length > 0
								? `${uiTheme.fg("accent", "•".repeat(Math.min(buffer.length, 44)))} ${uiTheme.fg("dim", `(${buffer.length} chars)`)}`
								: uiTheme.fg("dim", "Paste or type secret here (masked - never shown to AI)...");
						const lines: string[] = [
							border,
							`  ${uiTheme.bold(`🔐 Zero-LLM Vault Secret: ${options.label}`)}`,
							`  ${uiTheme.fg("muted", `Env Var:`)} ${uiTheme.fg("accent", options.envVar)}`,
						];
						if (options.reason?.trim()) {
							lines.push(`  ${uiTheme.fg("muted", `Reason: ${options.reason.trim()}`)}`);
						}
						lines.push("");
						lines.push(`  ❯ ${masked}`);
						if (showError) {
							lines.push(`  ${uiTheme.fg("error", showError)}`);
						}
						lines.push("");
						lines.push(
							`  ${uiTheme.fg("dim", "Enter: encrypt & save to Vault · Backspace: delete · Esc: cancel")}`,
						);
						lines.push(border);
						return lines;
					},
					handleInput(data: string): void {
						if (data === "\x1b" || data === "\x03") {
							done(undefined);
							return;
						}
						if (data === "\r" || data === "\n") {
							if (!buffer.trim()) {
								showError = "Secret cannot be empty. Paste/type a value or press Esc to cancel.";
								tui.requestRender();
								return;
							}
							done(buffer.trim());
							return;
						}
						if (data === "\x7f" || data === "\b") {
							if (buffer.length > 0) {
								buffer = buffer.slice(0, -1);
								showError = "";
								tui.requestRender();
							}
							return;
						}
						const clean = stripBracketedPaste(data).replace(/[\r\n]/g, "");
						// Ignore other ANSI escape sequences (arrows, function keys)
						if (!clean || clean.startsWith("\x1b")) return;
						buffer += clean;
						showError = "";
						tui.requestRender();
					},
					invalidate(): void {},
				};
			},
			{ overlay: true },
		);
	}

	if (typeof ui.input === "function") {
		return ui.input(
			`🔐 Enter secret for ${options.envVar} (${options.label})${options.reason ? ` - ${options.reason}` : ""}`,
			"Paste secret value (stored encrypted in Vault)",
		);
	}
	return undefined;
}

export class VaultTool implements AgentTool<typeof VaultParamsSchema> {
	readonly name = "vault";
	readonly label = "Zero-LLM Vault";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Store, retrieve, and manage encrypted user vault secrets and credentials";
	readonly description =
		"Zero-LLM encrypted Vault for website logins, API keys, tokens, and secrets. " +
		"Use `request_secret` to pop up a masked terminal prompt where the user pastes an API key/token without exposing it to the AI, then `run_with_secrets` to execute commands with those secrets injected as env vars and auto-redacted from output. " +
		"Use `request_login` for username/password login forms (paired with browser `vault_fill`), `browser(action='human_login')` for 'Continue with Google' / Gmail SSO / OAuth sites, and `list`/`status` to inspect metadata.";
	readonly parameters = VaultParamsSchema;

	readonly #dbPath: string;
	readonly #openBrowser: boolean;
	readonly #onPromptUrl?: (url: string) => void;
	readonly #onSecretPrompt?: (req: { envVar: string; label: string; reason?: string }) => Promise<string | undefined>;
	readonly #cwd: string;

	constructor(
		dbPath?: string,
		options?: {
			openBrowser?: boolean;
			onPromptUrl?: (url: string) => void;
			onSecretPrompt?: (req: { envVar: string; label: string; reason?: string }) => Promise<string | undefined>;
			cwd?: string;
		},
	) {
		this.#dbPath = dbPath ?? path.join(getAgentDir(), "vault.db");
		this.#openBrowser = options?.openBrowser ?? true;
		this.#onPromptUrl = options?.onPromptUrl;
		this.#onSecretPrompt = options?.onSecretPrompt;
		this.#cwd = options?.cwd ?? process.cwd();
	}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof VaultParamsSchema>,
		signal?: AbortSignal,
		onUpdate?: (partial: AgentToolResult<Record<string, unknown>>) => void,
		context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const vault = new ZeroLlmVault(this.#dbPath);
		try {
			if (params.action === "status") {
				const entries = vault.listMetadata();
				const logins = entries.filter(e => e.kind === "login").length;
				const cards = entries.filter(e => e.kind === "card").length;
				const secrets = entries.filter(e => e.kind === "secret").length;
				return {
					content: [
						{
							type: "text",
							text: `Zero-LLM Vault ready (${logins} logins, ${secrets} secrets/API keys, ${cards} cards stored; all AES-256-GCM encrypted and never exposed to the model).`,
						},
					],
					details: { logins, secrets, cards },
				};
			}

			if (params.action === "request_secret") {
				const rawEnv = params.env_var?.trim() || params.label?.trim();
				if (!rawEnv) {
					throw new Error("Action 'request_secret' requires 'env_var' (e.g. STRIPE_API_KEY).");
				}
				const envVar = rawEnv
					.toUpperCase()
					.replace(/[^A-Z0-9_]+/g, "_")
					.replace(/^_+/, "");
				const label = params.label?.trim() || envVar;

				let secretValue: string | undefined;
				if (this.#onSecretPrompt) {
					secretValue = await this.#onSecretPrompt({ envVar, label, reason: params.reason });
				} else if (context?.hasUI && context.ui) {
					secretValue = await promptMaskedSecretInTerminal(context, { envVar, label, reason: params.reason });
				} else {
					throw new Error(
						`Action 'request_secret' requires an interactive terminal UI so the user can enter ${envVar} securely without exposing it in chat.`,
					);
				}

				if (!secretValue?.trim()) {
					throw new Error(`User cancelled secret entry for ${envVar}.`);
				}
				const meta = vault.addSecret({
					label,
					envVar,
					value: secretValue.trim(),
					scope: params.origin?.trim(),
				});
				return {
					content: [
						{
							type: "text",
							text: `User saved encrypted secret "${meta.label}" [entry_id=${meta.id}, env_var=${meta.envVar}]. Raw value was never exposed to the model. Use vault(action="run_with_secrets", secrets=["${meta.envVar}"], command="...") to execute commands with $${meta.envVar} injected.`,
						},
					],
					details: { entry: meta },
				};
			}

			if (params.action === "run_with_secrets") {
				if (!params.secrets || params.secrets.length === 0) {
					throw new Error("Action 'run_with_secrets' requires 'secrets' (array of env_var names or entry_ids).");
				}
				if (!params.command?.trim()) {
					throw new Error("Action 'run_with_secrets' requires 'command' to execute.");
				}
				const timeoutMs = (params.timeout_seconds ?? 60) * 1000;
				const { envVars, result } = await vault.useSecrets(params.secrets, async (secretEnv, redact) => {
					const proc = Bun.spawn(["bash", "-c", params.command!], {
						cwd: this.#cwd,
						env: { ...process.env, ...secretEnv },
						stdout: "pipe",
						stderr: "pipe",
					});
					const timer = setTimeout(() => {
						try {
							proc.kill();
						} catch {
							// Ignore kill errors
						}
					}, timeoutMs);
					const onAbort = () => {
						try {
							proc.kill();
						} catch {
							// Ignore
						}
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					try {
						const [stdout, stderr, exitCode] = await Promise.all([
							new Response(proc.stdout).text(),
							new Response(proc.stderr).text(),
							proc.exited,
						]);
						return {
							exitCode,
							stdout: redact(stdout),
							stderr: redact(stderr),
						};
					} finally {
						clearTimeout(timer);
						signal?.removeEventListener("abort", onAbort);
					}
				});

				const outputParts: string[] = [
					`Command exited with code ${result.exitCode} (injected secrets: ${envVars.join(", ")}; raw values auto-redacted).`,
				];
				if (result.stdout.trim()) outputParts.push(`stdout:\n${result.stdout.trim()}`);
				if (result.stderr.trim()) outputParts.push(`stderr:\n${result.stderr.trim()}`);
				return {
					content: [{ type: "text", text: outputParts.join("\n\n") }],
					details: { exitCode: result.exitCode, envVars },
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
							details: { url, label, origin: (params.origin ?? "").trim() },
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
			const lines = entries.map(entry => {
				if (entry.kind === "secret") {
					return `- [${entry.id}] secret "${entry.label}" env_var=${entry.envVar}${entry.origin ? ` scope=${entry.origin}` : ""}`;
				}
				if (entry.kind === "login") {
					return `- [${entry.id}] login "${entry.label}" (${entry.origin}) user=${entry.username} totp=${entry.hasTotp ? "yes" : "no"}`;
				}
				return `- [${entry.id}] card "${entry.label}" (${entry.cardholder}, ending ${entry.last4}, exp ${entry.expiryMonth}/${entry.expiryYear})`;
			});
			return {
				content: [{ type: "text", text: `Zero-LLM Vault entries (metadata only):\n${lines.join("\n")}` }],
				details: { count: entries.length, entries },
			};
		} finally {
			vault.close();
		}
	}
}
