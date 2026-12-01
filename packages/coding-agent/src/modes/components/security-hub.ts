/**
 * Enterprise Security, Vault & Integrations Panel for `/settings` (`🔐 Vault`).
 *
 * Features:
 * - Live status dashboard strip (Gmail, WhatsApp, Zero-LLM Vault, TrustGate, Budget).
 * - Multi-step guided input wizards (Step 1 -> Step 2 -> ...) with completed-step
 *   breadcrumbs so users never have to type space-separated arguments on one line.
 * - Masked password / secret fields (`••••••••`) for App Passwords, OAuth Secrets,
 *   Vault Passwords, and 2FA TOTP secrets.
 */

import * as path from "node:path";
import {
	Container,
	Input,
	matchesKey,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
} from "@aryee337/aery-tui";
import { getAgentDir } from "@aryee337/aery-utils";
import { OrchestratorRouter } from "../../config/orchestrator-router";
import { GmailCredentialStore } from "../../connectors/gmail";
import { getWhatsAppAuthStatus, startWhatsAppQrPairingSession } from "../../connectors/whatsapp";
import { ProactivityObserver } from "../../cron/proactivity-observer";
import { TrustRulesStore } from "../../security/trust-rules-store";
import { ZeroLlmVault } from "../../security/vault";
import { UsageLedger } from "../../session/usage-ledger";
import {
	handleAccountCommand,
	handleBudgetCommand,
	handleBugReportCommand,
	handleGmailCommand,
	handleTrustCommand,
	handleVaultCommand,
	handleVaultOpenCommand,
	handleWatchCommand,
	handleWhatsAppCommand,
} from "../../slash-commands/helpers/nod-commands";
import { getSelectListTheme, theme } from "../theme/theme";
import { handleInputOrEscape } from "./plugin-settings";

type HubActionId =
	| "gmail_imap"
	| "gmail_oauth"
	| "gmail_inbox"
	| "gmail_disconnect"
	| "whatsapp_qr"
	| "whatsapp_disconnect"
	| "vault_quick_add"
	| "vault_open"
	| "vault_list"
	| "accounts_list"
	| "accounts_remove"
	| "trust_list"
	| "trust_add"
	| "watch_list"
	| "watch_add"
	| "budget_set"
	| "budget_report"
	| "orchestrator_set"
	| "bugreport";

export interface WizardStep {
	key: string;
	label: string;
	hint: string;
	masked?: boolean;
	optional?: boolean;
	defaultValue?: string;
	validate?: (value: string) => string | null;
}

export interface WizardSpec {
	title: string;
	subtitle: string;
	steps: WizardStep[];
	onComplete: (values: Record<string, string>) => Promise<string> | string;
}

/**
 * Masked wrapper around `@aryee337/aery-tui` Input that renders bullets (`•`)
 * instead of raw characters when `masked` is true, while preserving full
 * editing (backspace, paste, cursor) and returning the real secret on submit.
 */
class MaskedSecretInput extends Container {
	readonly #masked: boolean;
	readonly #inner: Input;
	#secretValue = "";
	onSubmit?: (value: string) => void;

	constructor(masked: boolean, initialValue = "") {
		super();
		this.#masked = masked;
		this.#inner = new Input();
		if (initialValue) {
			this.#secretValue = initialValue;
			this.#inner.setValue(masked ? "•".repeat(initialValue.length) : initialValue);
		}
		this.#inner.onSubmit = raw => {
			this.onSubmit?.(this.#masked ? this.#secretValue : raw);
		};
		this.addChild(this.#inner);
	}

	getValue(): string {
		return this.#masked ? this.#secretValue : this.#inner.getValue();
	}

	handleInput(data: string): void {
		if (!this.#masked) {
			this.#inner.handleInput(data);
			return;
		}
		if (data === "\r" || data === "\n") {
			this.onSubmit?.(this.#secretValue);
			return;
		}
		if (data === "\x7f" || data === "\b") {
			this.#secretValue = this.#secretValue.slice(0, -1);
			this.#inner.setValue("•".repeat(this.#secretValue.length));
			return;
		}
		if (data === "\x15") {
			// Ctrl+U clears line
			this.#secretValue = "";
			this.#inner.setValue("");
			return;
		}
		// Ignore escape sequences / control chars; accept printable UTF-8 (including pastes)
		if (!data.startsWith("\x1b")) {
			const printable = data.replace(/[\x00-\x1f\x7f]/g, "");
			if (printable.length > 0) {
				this.#secretValue += printable;
				this.#inner.setValue("•".repeat(this.#secretValue.length));
			}
		}
	}
}

export class SecurityHubComponent extends Container {
	#selectList!: SelectList;
	#activeInput: MaskedSecretInput | null = null;
	#activeWizard: WizardSpec | null = null;
	#wizardStepIndex = 0;
	#wizardValues: Record<string, string> = {};
	#wizardError = "";
	#statusMessage = "Use Up/Down + Enter to configure. Press Tab to switch tabs, Esc to close.";
	#statusTone: "dim" | "success" | "error" = "dim";
	readonly #agentDir: string;

	onClose?: () => void;

	constructor(agentDir = getAgentDir()) {
		super();
		this.#agentDir = agentDir;
		this.#rebuildMainView();
	}

	#getStatuses(): {
		gmailConnected: boolean;
		gmailLabel: string;
		whatsappLinked: boolean;
		whatsappLabel: string;
		vaultLogins: number;
		vaultCards: number;
		trustCount: number;
		watchCount: number;
		budgetLabel: string;
	} {
		let gmailConnected = false;
		let gmailLabel = "Not connected";
		try {
			const creds = new GmailCredentialStore(path.join(this.#agentDir, "gmail-auth.json")).load();
			if (creds?.imapEmail) {
				gmailConnected = true;
				gmailLabel = `IMAP: ${creds.imapEmail}`;
			} else if (creds?.refreshToken || creds?.accessToken) {
				gmailConnected = true;
				gmailLabel = "OAuth connected";
			}
		} catch {
			// Best effort
		}

		let whatsappLinked = false;
		let whatsappLabel = "Not linked";
		try {
			const wa = getWhatsAppAuthStatus(path.join(this.#agentDir, "whatsapp-auth"));
			if (wa.linked) {
				whatsappLinked = true;
				whatsappLabel = "Linked";
			}
		} catch {
			// Best effort
		}

		let vaultLogins = 0;
		let vaultCards = 0;
		try {
			const v = new ZeroLlmVault(path.join(this.#agentDir, "vault.db"));
			const all = v.listMetadata();
			v.close();
			vaultLogins = all.filter(e => e.kind === "login").length;
			vaultCards = all.filter(e => e.kind === "card").length;
		} catch {
			// Best effort
		}

		let trustCount = 0;
		try {
			trustCount = new TrustRulesStore(path.join(this.#agentDir, "trust-rules.json")).list().length;
		} catch {
			// Best effort
		}

		let watchCount = 0;
		try {
			const obs = new ProactivityObserver(path.join(this.#agentDir, "proactivity.db"));
			watchCount = obs.listSources().length;
			obs.close();
		} catch {
			// Best effort
		}

		let budgetLabel = "$0.00 / No cap";
		try {
			const ledger = new UsageLedger(path.join(this.#agentDir, "usage-ledger.db"));
			const summary = ledger.getMonthlySummary();
			ledger.close();
			const capStr = summary.monthlyLimitUsd !== null ? `$${summary.monthlyLimitUsd.toFixed(2)}` : "No cap";
			budgetLabel = `$${summary.totalCostUsd.toFixed(2)} / ${capStr}`;
		} catch {
			// Best effort
		}

		return {
			gmailConnected,
			gmailLabel,
			whatsappLinked,
			whatsappLabel,
			vaultLogins,
			vaultCards,
			trustCount,
			watchCount,
			budgetLabel,
		};
	}

	getMenuItems(): SelectItem[] {
		const s = this.#getStatuses();
		return [
			{
				value: "gmail_imap",
				label: `Gmail (App Password Wizard)       [${s.gmailConnected ? "●" : "○"} ${s.gmailLabel}]`,
				description: "Guided 2-step setup: enter email, then masked 16-char Google App Password",
			},
			{
				value: "gmail_oauth",
				label: "Gmail (OAuth Browser Login)",
				description: "Guided 2-step OAuth setup: Client ID -> masked Client Secret -> browser login",
			},
			{
				value: "gmail_inbox",
				label: "Gmail: Verify Connection & Inbox",
				description: "Test live Gmail connection and show recent inbox messages",
			},
			{
				value: "gmail_disconnect",
				label: "Gmail: Disconnect Account",
				description: "Remove stored Gmail credentials from this machine",
			},
			{
				value: "whatsapp_qr",
				label: `WhatsApp QR Code Pairing          [${s.whatsappLinked ? "●" : "○"} ${s.whatsappLabel}]`,
				description: "Display a live scannable QR code for WhatsApp Linked Devices",
			},
			{
				value: "whatsapp_disconnect",
				label: "WhatsApp: Unlink Device",
				description: "Disconnect WhatsApp and clear saved linked-device session",
			},
			{
				value: "vault_quick_add",
				label: `Zero-LLM Vault: Add Login Wizard  [${s.vaultLogins} logins, ${s.vaultCards} cards]`,
				description: "Step-by-step masked wizard (Label -> Origin -> Username -> Password -> 2FA)",
			},
			{
				value: "vault_open",
				label: "Zero-LLM Vault: Open Browser Form",
				description: "Pop up the one-shot encrypted browser form for any website",
			},
			{
				value: "vault_list",
				label: "Zero-LLM Vault: View Saved Logins",
				description: "List stored login/card metadata (passwords are never displayed)",
			},
			{
				value: "accounts_list",
				label: "Provider Accounts: List Active",
				description: "Inspect all stored provider accounts and IDs (/account list)",
			},
			{
				value: "accounts_remove",
				label: "Provider Accounts: Remove by ID",
				description: "Remove a single account ID without logging out sibling accounts",
			},
			{
				value: "trust_list",
				label: `TrustGate Rules: View Rules       [${s.trustCount} rule(s)]`,
				description: "Inspect active allow/ask/forbid standing policies",
			},
			{
				value: "trust_add",
				label: "TrustGate Rules: Add Rule Wizard",
				description: "Guided 3-step policy wizard: Decision -> Action Pattern -> Description",
			},
			{
				value: "watch_list",
				label: `Proactivity Watches: List         [${s.watchCount} watch(es)]`,
				description: "View change-only monitored URLs and sources",
			},
			{
				value: "watch_add",
				label: "Proactivity Watches: Add Watch",
				description: "Guided 2-step watch setup: Watch ID -> Name or URL",
			},
			{
				value: "budget_set",
				label: `Monthly Spending Cap              [${s.budgetLabel}]`,
				description: "Set a monthly USD API spending limit (leave empty to clear)",
			},
			{
				value: "budget_report",
				label: "Monthly Usage Ledger Report",
				description: "Per-provider and per-model token & USD cost breakdown",
			},
			{
				value: "orchestrator_set",
				label: "Orchestrator: Dual-Model Wizard (Planner -> Executor)",
				description: "Configure separate Planner & Executor models (e.g. Neon -> Hydrogen)",
			},
			{
				value: "bugreport",
				label: "Generate Redacted Bug Report",
				description: "Create a shareable diagnostic report with keys, emails, and paths stripped",
			},
		];
	}

	#rebuildMainView(): void {
		this.clear();
		this.#activeInput = null;
		this.#activeWizard = null;
		this.#wizardStepIndex = 0;
		this.#wizardValues = {};
		this.#wizardError = "";

		const s = this.#getStatuses();
		const dot = (ok: boolean) => (ok ? theme.fg("success", "●") : theme.fg("dim", "○"));
		const summaryStrip = [
			`${dot(s.gmailConnected)} Gmail: ${s.gmailLabel}`,
			`${dot(s.whatsappLinked)} WhatsApp: ${s.whatsappLabel}`,
			`${dot(s.vaultLogins > 0)} Vault: ${s.vaultLogins} logins`,
			`Budget: ${s.budgetLabel}`,
		].join("   ");

		this.addChild(new Text(theme.bold(theme.fg("accent", "Security, Vault & Integrations")), 0, 0));
		this.addChild(new Text(theme.fg("muted", summaryStrip), 0, 0));
		this.addChild(new Spacer(1));

		const items = this.getMenuItems();
		this.#selectList = new SelectList(items, Math.min(items.length, 11), getSelectListTheme());
		this.#selectList.onSelect = item => {
			void this.#handleAction(item.value as HubActionId);
		};
		this.#selectList.onCancel = () => {
			this.onClose?.();
		};
		this.addChild(this.#selectList);

		this.addChild(new Spacer(1));
		const statusRendered =
			this.#statusTone === "success"
				? theme.fg("success", `✔ ${this.#statusMessage}`)
				: this.#statusTone === "error"
					? theme.fg("error", `✖ ${this.#statusMessage}`)
					: theme.fg("dim", this.#statusMessage);
		this.addChild(new Text(statusRendered, 0, 0));
	}

	#setOutput(message: string, tone: "dim" | "success" | "error" = "success"): void {
		this.#statusMessage = message;
		this.#statusTone = tone;
		this.#rebuildMainView();
	}

	#startWizard(spec: WizardSpec): void {
		this.#activeWizard = spec;
		this.#wizardStepIndex = 0;
		this.#wizardValues = {};
		this.#wizardError = "";
		this.#renderWizardStep();
	}

	#renderWizardStep(): void {
		if (!this.#activeWizard) return;
		this.clear();

		const spec = this.#activeWizard;
		const total = spec.steps.length;
		const step = spec.steps[this.#wizardStepIndex]!;
		const progress = `Step ${this.#wizardStepIndex + 1} of ${total}`;

		this.addChild(new Text(`${theme.bold(theme.fg("accent", spec.title))}   ${theme.fg("dim", `[${progress}]`)}`, 0, 0));
		this.addChild(new Text(theme.fg("muted", spec.subtitle), 0, 0));

		// Completed step breadcrumbs
		if (this.#wizardStepIndex > 0) {
			this.addChild(new Spacer(1));
			for (let i = 0; i < this.#wizardStepIndex; i++) {
				const prev = spec.steps[i]!;
				const val = this.#wizardValues[prev.key] ?? "";
				const displayVal = prev.masked ? "•".repeat(Math.min(val.length, 16)) || "(empty)" : val || "(skipped)";
				this.addChild(new Text(theme.fg("success", `  ✔ ${prev.label}: `) + theme.fg("dim", displayVal), 0, 0));
			}
		}

		this.addChild(new Spacer(1));
		const maskTag = step.masked ? theme.fg("dim", "  (masked)") : step.optional ? theme.fg("dim", "  (optional)") : "";
		this.addChild(new Text(theme.bold(step.label) + maskTag, 0, 0));
		this.addChild(new Text(theme.fg("muted", step.hint), 0, 0));
		this.addChild(new Spacer(1));

		const initial = this.#wizardValues[step.key] ?? step.defaultValue ?? "";
		const input = new MaskedSecretInput(Boolean(step.masked), initial);
		input.onSubmit = async rawValue => {
			const val = step.masked ? rawValue : rawValue.trim();
			if (!step.optional && !val) {
				this.#wizardError = `${step.label} is required.`;
				this.#renderWizardStep();
				return;
			}
			if (step.validate && val) {
				const err = step.validate(val);
				if (err) {
					this.#wizardError = err;
					this.#renderWizardStep();
					return;
				}
			}
			this.#wizardError = "";
			this.#wizardValues[step.key] = val;

			if (this.#wizardStepIndex + 1 < spec.steps.length) {
				this.#wizardStepIndex += 1;
				this.#renderWizardStep();
				return;
			}

			try {
				const result = await spec.onComplete({ ...this.#wizardValues });
				this.#setOutput(result, "success");
			} catch (err) {
				this.#setOutput(err instanceof Error ? err.message : String(err), "error");
			}
		};
		this.#activeInput = input;
		this.addChild(input);

		if (this.#wizardError) {
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("error", `  ✖ ${this.#wizardError}`), 0, 0));
		}

		this.addChild(new Spacer(1));
		const navHint =
			this.#wizardStepIndex > 0
				? "  Enter: Next/Finish · Esc: Back to previous step"
				: "  Enter: Next · Esc: Cancel";
		this.addChild(new Text(theme.fg("dim", navHint), 0, 0));
	}

	async #handleAction(action: HubActionId): Promise<void> {
		const gmailPath = path.join(this.#agentDir, "gmail-auth.json");
		const waDir = path.join(this.#agentDir, "whatsapp-auth");
		const vaultPath = path.join(this.#agentDir, "vault.db");
		const trustPath = path.join(this.#agentDir, "trust-rules.json");
		const watchPath = path.join(this.#agentDir, "proactivity.db");
		const ledgerPath = path.join(this.#agentDir, "usage-ledger.db");

		switch (action) {
			case "gmail_imap":
				this.#startWizard({
					title: "Connect Gmail (App Password)",
					subtitle: "Permanent IMAP + SMTP connection. Generate an App Password at myaccount.google.com/apppasswords",
					steps: [
						{
							key: "email",
							label: "Gmail Address",
							hint: "Enter your full Gmail address (e.g. yourname@gmail.com)",
							validate: v => (v.includes("@") ? null : "Please enter a valid email address."),
						},
						{
							key: "password",
							label: "16-Character Google App Password",
							hint: "Paste or type your App Password (spaces are stripped automatically)",
							masked: true,
						},
					],
					onComplete: async vals =>
						handleGmailCommand(`connect-imap ${vals.email} ${vals.password}`, gmailPath),
				});
				return;

			case "gmail_oauth":
				this.#startWizard({
					title: "Connect Gmail (OAuth Browser Login)",
					subtitle: "Opens Google OAuth in your browser and captures the token via localhost callback.",
					steps: [
						{
							key: "clientId",
							label: "Google OAuth Client ID",
							hint: "Ends with .apps.googleusercontent.com",
						},
						{
							key: "clientSecret",
							label: "Google OAuth Client Secret",
							hint: "Your OAuth Client Secret from Google Cloud Console",
							masked: true,
						},
					],
					onComplete: async vals =>
						handleGmailCommand(`login ${vals.clientId} ${vals.clientSecret}`, gmailPath),
				});
				return;

			case "gmail_inbox": {
				const status = await handleGmailCommand("status", gmailPath);
				if (status.includes("Gmail connected")) {
					const inbox = await handleGmailCommand("inbox", gmailPath);
					this.#setOutput(`${status}\n\n${inbox}`, "success");
				} else {
					this.#setOutput(status, "dim");
				}
				return;
			}

			case "gmail_disconnect":
				this.#setOutput(await handleGmailCommand("disconnect", gmailPath), "success");
				return;

			case "whatsapp_qr": {
				try {
					const session = await startWhatsAppQrPairingSession({ authDir: waDir });
					this.#setOutput(
						`Opened crisp WhatsApp QR code in your browser (${session.url}). Scan with WhatsApp -> Linked Devices -> Link a Device.`,
						"success",
					);
					void session.waitForLinked.then(res => {
						this.#setOutput(res.reason, res.linked ? "success" : "error");
					});
				} catch (err) {
					this.#setOutput(err instanceof Error ? err.message : String(err), "error");
				}
				return;
			}

			case "whatsapp_disconnect":
				this.#setOutput(await handleWhatsAppCommand("disconnect", waDir), "success");
				return;

			case "vault_quick_add":
				this.#startWizard({
					title: "Add Encrypted Login to Zero-LLM Vault",
					subtitle: "Encrypted with AES-256-GCM locally. Aery can autofill this site without ever seeing your password.",
					steps: [
						{
							key: "label",
							label: "Account Label",
							hint: "Human-readable name (e.g. GitHub, AWS Console, Work Portal)",
						},
						{
							key: "origin",
							label: "Website URL / Origin",
							hint: "Full site URL (e.g. https://github.com)",
							validate: v => (/^https?:\/\//i.test(v) ? null : "URL must start with https:// or http://"),
						},
						{
							key: "username",
							label: "Username or Email",
							hint: "The login identifier for this account",
						},
						{
							key: "password",
							label: "Password",
							hint: "Stored encrypted; never shown to the AI model",
							masked: true,
						},
						{
							key: "totp",
							label: "2FA TOTP Secret",
							hint: "Optional Base32 authenticator key (press Enter to skip)",
							masked: true,
							optional: true,
						},
					],
					onComplete: vals => {
						const vault = new ZeroLlmVault(vaultPath);
						try {
							const entry = vault.addLogin({
								label: vals.label,
								origin: vals.origin,
								username: vals.username,
								password: vals.password,
								totpSecret: vals.totp || undefined,
							});
							return `Saved encrypted login "${entry.label}" (${entry.origin}) [id=${entry.id}] in Zero-LLM Vault.`;
						} finally {
							vault.close();
						}
					},
				});
				return;

			case "vault_open":
				this.#startWizard({
					title: "Open Encrypted Browser Vault Form",
					subtitle: "Opens a one-shot localhost form in your browser to enter credentials.",
					steps: [
						{
							key: "origin",
							label: "Website URL / Origin",
							hint: "e.g. https://github.com",
							validate: v => (/^https?:\/\//i.test(v) ? null : "URL must start with https:// or http://"),
						},
						{
							key: "label",
							label: "Label",
							hint: "Optional short name (press Enter to use hostname)",
							optional: true,
						},
					],
					onComplete: async vals =>
						handleVaultOpenCommand(`open ${vals.origin} ${vals.label}`.trim(), vaultPath),
				});
				return;

			case "vault_list":
				this.#setOutput(handleVaultCommand("list", vaultPath), "dim");
				return;

			case "accounts_list":
				this.#setOutput(handleAccountCommand("list"), "dim");
				return;

			case "accounts_remove":
				this.#startWizard({
					title: "Remove Single Provider Account",
					subtitle: "Deletes one stored account without logging out your other accounts.",
					steps: [
						{
							key: "id",
							label: "Account ID",
							hint: "Numeric ID from 'List Active' (e.g. 229)",
							validate: v => (/^\d+$/.test(v) ? null : "Please enter a numeric account ID."),
						},
					],
					onComplete: vals => handleAccountCommand(`remove ${vals.id}`),
				});
				return;

			case "trust_list":
				this.#setOutput(handleTrustCommand("list", trustPath), "dim");
				return;

			case "trust_add":
				this.#startWizard({
					title: "Add TrustGate Standing Rule",
					subtitle: "Control which actions Aery can perform automatically or must confirm first.",
					steps: [
						{
							key: "decision",
							label: "Policy Decision",
							hint: "Type one of: allow, ask, or forbid",
							validate: v =>
								["allow", "ask", "forbid"].includes(v.toLowerCase())
									? null
									: "Must be 'allow', 'ask', or 'forbid'.",
						},
						{
							key: "pattern",
							label: "Action Pattern",
							hint: "e.g. gmail:send, bash:git*, or *",
						},
						{
							key: "description",
							label: "Rule Description",
							hint: "Short human-readable reason for this rule",
						},
					],
					onComplete: vals =>
						handleTrustCommand(`add ${vals.decision.toLowerCase()} ${vals.pattern} ${vals.description}`, trustPath),
				});
				return;

			case "watch_list":
				this.#setOutput(handleWatchCommand("list", watchPath), "dim");
				return;

			case "watch_add":
				this.#startWizard({
					title: "Add Proactivity Change-Only Watch",
					subtitle: "Monitors a source on schedule and alerts you ONLY when its content changes.",
					steps: [
						{
							key: "id",
							label: "Watch ID",
							hint: "Short slug without spaces (e.g. status-page)",
						},
						{
							key: "name",
							label: "Display Name or URL",
							hint: "e.g. Production Status or https://status.example.com",
						},
					],
					onComplete: vals => handleWatchCommand(`add ${vals.id} ${vals.name}`, watchPath),
				});
				return;

			case "budget_set":
				this.#startWizard({
					title: "Monthly API Spending Cap",
					subtitle: "Blocks runaway loops once monthly USD spend hits your limit.",
					steps: [
						{
							key: "amount",
							label: "Monthly Cap (USD)",
							hint: "Enter dollar amount (e.g. 25), or press Enter empty to remove cap",
							optional: true,
							validate: v => (Number.isFinite(Number(v)) && Number(v) >= 0 ? null : "Enter a valid non-negative number."),
						},
					],
					onComplete: vals =>
						vals.amount
							? handleBudgetCommand(`set ${vals.amount}`, ledgerPath)
							: handleBudgetCommand("clear", ledgerPath),
				});
				return;

			case "budget_report":
				this.#setOutput(handleBudgetCommand("report", ledgerPath), "dim");
				return;

			case "orchestrator_set": {
				const orchPath = path.join(this.#agentDir, "orchestrator.json");
				this.#startWizard({
					title: "Configure Dual-Model Orchestrator",
					subtitle: "Assign separate Planner and Executor models (leave Planner empty to disable).",
					steps: [
						{
							key: "planner",
							label: "Planner Model",
							hint: "e.g. google-antigravity/gemini-4-neon-high (leave empty to turn off)",
							optional: true,
						},
						{
							key: "executor",
							label: "Executor Model",
							hint: "e.g. google-antigravity/gemini-4-hydrogen-medium (leave empty to match Planner)",
							optional: true,
						},
					],
					onComplete: vals => {
						const router = new OrchestratorRouter(orchPath);
						if (!vals.planner) {
							router.clear();
							return "Disabled dual-model Orchestrator.";
						}
						router.setConfig({
							plannerModel: vals.planner,
							executorModel: vals.executor || vals.planner,
						});
						return router.formatStatusLine();
					},
				});
				return;
			}

			case "bugreport":
				this.#setOutput(handleBugReportCommand(""), "dim");
				return;
		}
	}

	isPromptActive(): boolean {
		return this.#activeInput !== null;
	}

	handleInput(data: string): void {
		if (this.#activeInput && this.#activeWizard) {
			handleInputOrEscape(data, this.#activeInput, () => {
				if (this.#wizardStepIndex > 0) {
					this.#wizardStepIndex -= 1;
					this.#wizardError = "";
					this.#renderWizardStep();
				} else {
					this.#rebuildMainView();
				}
			});
			return;
		}
		if (matchesKey(data, "escape")) {
			this.onClose?.();
			return;
		}
		this.#selectList.handleInput(data);
	}
}
