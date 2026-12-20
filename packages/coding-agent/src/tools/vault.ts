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
import { storeOneTimeOtp } from "../security/vault-browser";
import { requestVaultLoginViaLocalForm } from "../security/vault-prompt";

const VaultLoginFieldSchema = z.enum(["username", "email", "password", "totp"]);

const VaultParamsSchema = z.object({
	action: z
		.enum(["list", "status", "request_login", "request_secret", "request_otp", "run_with_secrets"])
		.describe(
			"Vault action: list saved metadata, check status, request_login (masked in-terminal login modal saved encrypted to Vault; falls back to browser form when headless), request_secret (masked terminal popup for API keys/tokens saved encrypted to Vault), request_otp (masked in-terminal prompt for a temporary one-time 2FA/SMS/email verification code - NOT saved to Vault, returns otp:... entry_id for browser vault_fill), or run_with_secrets (execute shell command with encrypted secrets injected as env vars and auto-redacted output)",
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
	fields: z
		.array(VaultLoginFieldSchema)
		.optional()
		.describe(
			"Optional list of login fields to request in the terminal modal for request_login (e.g. ['email', 'password'], ['username', 'password'], or ['email', 'password', 'totp']). Defaults to ['username', 'password', 'totp'].",
		),
	mode: z
		.enum(["terminal", "browser"])
		.optional()
		.describe(
			"Input UI mode for request_login: 'terminal' (default in interactive TUI - masked in-terminal overlay, no external browser) or 'browser' (localhost HTML form for password-manager autofill)",
		),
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
	options: { envVar: string; label: string; reason?: string; ephemeral?: boolean },
): Promise<string | undefined> {
	const ui = context.ui;
	if (!ui) return undefined;

	// Prefer a true masked (`••••`) overlay modal via ui.custom when available
	if (typeof ui.custom === "function") {
		return ui.custom<string | undefined>(
			(tui, uiTheme, _kb, done) => {
				let buffer = "";
				let showError = "";
				let hideSecret = !options.ephemeral;

				return {
					render(width: number): string[] {
						const innerW = Math.max(40, Math.min(width - 4, 72));
						const border = uiTheme.fg("border", "─".repeat(innerW));
						const display =
							buffer.length > 0
								? hideSecret
									? `${uiTheme.fg("accent", "•".repeat(Math.min(buffer.length, 44)))} ${uiTheme.fg("dim", `(${buffer.length} chars)`)}`
									: `${uiTheme.fg("accent", buffer)} ${uiTheme.fg("dim", `(${buffer.length} chars)`)}`
								: uiTheme.fg(
										"dim",
										options.ephemeral
											? "Enter one-time verification code (NOT saved to Vault)..."
											: "Paste or type secret here (never shown to AI)...",
									);
						const lines: string[] = [
							border,
							`  ${uiTheme.bold(
								options.ephemeral
									? `🔐 One-Time Verification Code: ${options.label}`
									: `🔐 Zero-LLM Vault Secret: ${options.label}`,
							)}`,
							`  ${uiTheme.fg("muted", options.ephemeral ? "Mode:" : "Env Var:")} ${uiTheme.fg(
								"accent",
								options.ephemeral ? "One-time (in-memory only, auto-deleted after use)" : options.envVar,
							)}`,
						];
						if (options.reason?.trim()) {
							lines.push(`  ${uiTheme.fg("muted", `Reason: ${options.reason.trim()}`)}`);
						}
						lines.push("");
						lines.push(`  ❯ ${display}`);
						if (showError) {
							lines.push(`  ${uiTheme.fg("error", showError)}`);
						}
						lines.push("");
						lines.push(
							`  ${uiTheme.fg(
								"dim",
								options.ephemeral
									? `Enter: fill once & discard · Ctrl+R: ${hideSecret ? "show" : "hide"} · Esc: cancel`
									: `Enter: encrypt & save · Ctrl+R: ${hideSecret ? "show" : "hide"} · Esc: cancel`,
							)}`,
						);
						lines.push(border);
						return lines;
					},
					handleInput(data: string): void {
						if (data === "\x1b" || data === "\x03") {
							done(undefined);
							return;
						}
						// Ctrl+R toggles visibility
						if (data === "\x12") {
							hideSecret = !hideSecret;
							tui.requestRender();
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

interface TerminalLoginPromptResult {
	username: string;
	password: string;
	totpSecret?: string;
}

type VaultLoginField = z.infer<typeof VaultLoginFieldSchema>;

async function promptLoginInTerminal(
	context: AgentToolContext,
	options: {
		label: string;
		origin: string;
		usernameHint?: string;
		reason?: string;
		fields?: VaultLoginField[];
	},
): Promise<TerminalLoginPromptResult | undefined> {
	const ui = context.ui;
	if (!ui || typeof ui.custom !== "function") return undefined;

	const requestedFields: VaultLoginField[] =
		options.fields && options.fields.length > 0 ? Array.from(new Set(options.fields)) : ["username", "password", "totp"];

	type FieldSpec = {
		key: "username" | "password" | "totp";
		label: string;
		masked: boolean;
		required: boolean;
		placeholder: string;
	};

	const specs: FieldSpec[] = [];
	const seenKeys = new Set<string>();
	for (const f of requestedFields) {
		if (f === "email" && !seenKeys.has("username")) {
			seenKeys.add("username");
			specs.push({
				key: "username",
				label: "Email",
				masked: false,
				required: true,
				placeholder: "you@example.com",
			});
		} else if (f === "username" && !seenKeys.has("username")) {
			seenKeys.add("username");
			specs.push({
				key: "username",
				label: "Username / Email",
				masked: false,
				required: true,
				placeholder: "username or email",
			});
		} else if (f === "password" && !seenKeys.has("password")) {
			seenKeys.add("password");
			specs.push({
				key: "password",
				label: "Password",
				masked: true,
				required: true,
				placeholder: "type password (Ctrl+R to hide - never shown to AI)",
			});
		} else if (f === "totp" && !seenKeys.has("totp")) {
			seenKeys.add("totp");
			specs.push({
				key: "totp",
				label: "2FA / TOTP Secret (optional)",
				masked: true,
				required: false,
				placeholder: "optional base32 secret (Enter to skip)",
			});
		}
	}
	if (specs.length === 0) {
		specs.push(
			{ key: "username", label: "Username / Email", masked: false, required: true, placeholder: "username or email" },
			{ key: "password", label: "Password", masked: true, required: true, placeholder: "masked - never shown to AI" },
		);
	}

	return ui.custom<TerminalLoginPromptResult | undefined>(
		(tui, uiTheme, _kb, done) => {
			const values: Record<"username" | "password" | "totp", string> = {
				username: options.usernameHint?.trim() ?? "",
				password: "",
				totp: "",
			};
			let activeIndex = 0;
			let showError = "";
			let hideSecrets = false;

			const submit = () => {
				for (let i = 0; i < specs.length; i++) {
					const sp = specs[i]!;
					if (sp.required && !values[sp.key].trim()) {
						activeIndex = i;
						showError = `${sp.label} is required.`;
						tui.requestRender();
						return;
					}
				}
				const totpClean = values.totp.replace(/\s+/g, "").trim();
				done({
					username: values.username.trim(),
					password: values.password,
					...(totpClean ? { totpSecret: totpClean } : {}),
				});
			};

			return {
				render(width: number): string[] {
					const innerW = Math.max(44, Math.min(width - 4, 74));
					const border = uiTheme.fg("border", "─".repeat(innerW));
					const lines: string[] = [
						border,
						`  ${uiTheme.bold(`🔐 Zero-LLM Vault Login: ${options.label}`)}`,
						`  ${uiTheme.fg("muted", "Origin:")} ${uiTheme.fg("accent", options.origin)}`,
					];
					if (options.reason?.trim()) {
						lines.push(`  ${uiTheme.fg("muted", `Reason: ${options.reason.trim()}`)}`);
					}
					lines.push("");

					for (let i = 0; i < specs.length; i++) {
						const sp = specs[i]!;
						const isActive = i === activeIndex;
						const val = values[sp.key];
						const cursor = isActive ? uiTheme.fg("accent", "❯") : " ";
						const fieldLabel = isActive ? uiTheme.bold(sp.label) : uiTheme.fg("muted", sp.label);
						let displayVal: string;
						if (val.length > 0) {
							displayVal =
								sp.masked && hideSecrets
									? `${uiTheme.fg("accent", "•".repeat(Math.min(val.length, 40)))} ${uiTheme.fg("dim", `(${val.length} chars)`)}`
									: isActive
										? uiTheme.fg("accent", val)
										: val;
						} else {
							displayVal = uiTheme.fg("dim", sp.placeholder);
						}
						lines.push(`  ${cursor} ${fieldLabel}: ${displayVal}`);
					}

					if (showError) {
						lines.push("");
						lines.push(`  ${uiTheme.fg("error", showError)}`);
					}
					lines.push("");
					lines.push(
						`  ${uiTheme.fg("dim", `Tab / Enter: next (Enter on last: save) · Shift+Tab: prev · Ctrl+R: ${hideSecrets ? "show" : "hide"} · Esc: cancel`)}`,
					);
					lines.push(border);
					return lines;
				},
				handleInput(data: string): void {
					if (data === "\x1b" || data === "\x03") {
						done(undefined);
						return;
					}
					// Ctrl+R toggles password/TOTP masking
					if (data === "\x12") {
						hideSecrets = !hideSecrets;
						tui.requestRender();
						return;
					}
					// Shift+Tab or Up arrow -> previous field
					if (data === "\x1b[Z" || data === "\x1b[A") {
						activeIndex = (activeIndex - 1 + specs.length) % specs.length;
						showError = "";
						tui.requestRender();
						return;
					}
					// Tab or Down arrow -> next field
					if (data === "\t" || data === "\x1b[B") {
						activeIndex = (activeIndex + 1) % specs.length;
						showError = "";
						tui.requestRender();
						return;
					}
					// Enter -> advance to next field, or submit on last field
					if (data === "\r" || data === "\n") {
						const currentSpec = specs[activeIndex]!;
						if (currentSpec.required && !values[currentSpec.key].trim()) {
							showError = `${currentSpec.label} cannot be empty.`;
							tui.requestRender();
							return;
						}
						if (activeIndex < specs.length - 1) {
							activeIndex += 1;
							showError = "";
							tui.requestRender();
						} else {
							submit();
						}
						return;
					}
					// Backspace
					if (data === "\x7f" || data === "\b") {
						const key = specs[activeIndex]!.key;
						if (values[key].length > 0) {
							values[key] = values[key].slice(0, -1);
							showError = "";
							tui.requestRender();
						}
						return;
					}
					const clean = stripBracketedPaste(data).replace(/[\r\n]/g, "");
					if (!clean || clean.startsWith("\x1b")) return;
					const key = specs[activeIndex]!.key;
					values[key] += clean;
					showError = "";
					tui.requestRender();
				},
				invalidate(): void {},
			};
		},
		{ overlay: true },
	);
}

export class VaultTool implements AgentTool<typeof VaultParamsSchema> {
	readonly name = "vault";
	readonly label = "Zero-LLM Vault";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Store, retrieve, and manage encrypted user vault secrets and credentials";
	readonly description =
		"Zero-LLM encrypted Vault for website logins, API keys, tokens, and secrets. " +
		"Whenever a tool, skill, or CLI needs a missing API key or token (e.g. GEMINI_API_KEY, OPENAI_API_KEY, GROQ_API_KEY, STRIPE_API_KEY), check `vault(action='list', kind='secret')` first, proactively prompt with `request_secret` (opens a masked `••••` terminal modal without exposing the secret to the AI), then execute with `run_with_secrets` (injects env vars in-memory and auto-redacts output — never write plaintext `.env` files). " +
		"Use `request_login` for username/email + password login forms — it opens a masked in-terminal modal directly in Aery (passing `fields` like ['email','password'] to match what the page asks for) and saves encrypted to Vault, paired with `browser(action='vault_fill')`. " +
		"If a login page offers multiple auth options (e.g. password + Continue with Google/SSO/Magic Link), ask the user which method they want first; use `browser(action='human_login')` for SSO/OAuth/Passkeys and `list`/`status` to inspect metadata.";
	readonly parameters = VaultParamsSchema;

	readonly #dbPath: string;
	readonly #openBrowser: boolean;
	readonly #onPromptUrl?: (url: string) => void;
	readonly #onSecretPrompt?: (req: { envVar: string; label: string; reason?: string }) => Promise<string | undefined>;
	readonly #onLoginPrompt?: (req: {
		label: string;
		origin: string;
		usernameHint?: string;
		reason?: string;
		fields?: VaultLoginField[];
	}) => Promise<TerminalLoginPromptResult | undefined>;
	readonly #cwd: string;

	constructor(
		dbPath?: string,
		options?: {
			openBrowser?: boolean;
			onPromptUrl?: (url: string) => void;
			onSecretPrompt?: (req: { envVar: string; label: string; reason?: string }) => Promise<string | undefined>;
			onLoginPrompt?: (req: {
				label: string;
				origin: string;
				usernameHint?: string;
				reason?: string;
				fields?: VaultLoginField[];
			}) => Promise<TerminalLoginPromptResult | undefined>;
			cwd?: string;
		},
	) {
		this.#dbPath = dbPath ?? path.join(getAgentDir(), "vault.db");
		this.#openBrowser = options?.openBrowser ?? true;
		this.#onPromptUrl = options?.onPromptUrl;
		this.#onSecretPrompt = options?.onSecretPrompt;
		this.#onLoginPrompt = options?.onLoginPrompt;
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

			if (params.action === "request_otp") {
				if (!params.origin?.trim()) {
					throw new Error("Action 'request_otp' requires 'origin' (e.g. https://github.com).");
				}
				const origin = params.origin.trim();
				const label = params.label?.trim() || new URL(origin).hostname;
				let otpValue: string | undefined;
				if (this.#onSecretPrompt) {
					otpValue = await this.#onSecretPrompt({ envVar: "ONE_TIME_OTP", label, reason: params.reason });
				} else if (context?.hasUI && context.ui) {
					otpValue = await promptMaskedSecretInTerminal(context, {
						envVar: "ONE_TIME_OTP",
						label,
						reason: params.reason ?? "Enter the one-time verification code sent to your email or phone",
						ephemeral: true,
					});
				} else {
					throw new Error(
						`Action 'request_otp' requires an interactive terminal UI so the user can enter the one-time verification code securely.`,
					);
				}

				if (!otpValue?.trim()) {
					throw new Error(`User cancelled verification code entry for ${label}.`);
				}
				const otpMeta = storeOneTimeOtp({ code: otpValue.trim(), origin, label });
				return {
					content: [
						{
							type: "text",
							text: `User entered one-time verification code for "${otpMeta.label}" (${otpMeta.origin}) [entry_id=${otpMeta.id}] (in-memory only, NOT saved to Vault, auto-deleted after one use). Raw code was never exposed to the model. Immediately call browser action="vault_fill" with entry_id="${otpMeta.id}".`,
						},
					],
					details: { entry: otpMeta, ephemeral: true },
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
				const origin = params.origin.trim();
				const label = params.label?.trim() || new URL(origin).hostname;
				const useTerminal =
					params.mode !== "browser" &&
					(Boolean(this.#onLoginPrompt) || Boolean(context?.hasUI && context.ui && typeof context.ui.custom === "function"));

				if (useTerminal) {
					const entered = this.#onLoginPrompt
						? await this.#onLoginPrompt({
								label,
								origin,
								usernameHint: params.username_hint,
								reason: params.reason,
								fields: params.fields,
							})
						: await promptLoginInTerminal(context!, {
								label,
								origin,
								usernameHint: params.username_hint,
								reason: params.reason,
								fields: params.fields,
							});
					if (!entered) {
						throw new Error(`User cancelled login entry for ${label}.`);
					}
					const meta = vault.addLogin({
						label,
						origin,
						username: entered.username,
						password: entered.password,
						totpSecret: entered.totpSecret,
					});
					return {
						content: [
							{
								type: "text",
								text: `User saved encrypted login "${meta.label}" (${meta.origin}) via terminal Vault modal [entry_id=${meta.id}] (user=${meta.kind === "login" ? meta.username : ""}, totp=${meta.kind === "login" && meta.hasTotp ? "yes" : "no"}). Raw password was never exposed to the model. You can now call browser action="vault_fill" with entry_id="${meta.id}".`,
							},
						],
						details: { entry: meta, mode: "terminal" },
					};
				}

				const meta = await requestVaultLoginViaLocalForm(vault, {
					label,
					origin,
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
							details: { url, label, origin },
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
					details: { entry: meta, mode: "browser" },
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
