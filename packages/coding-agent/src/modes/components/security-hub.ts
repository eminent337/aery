/**
 * Unified Security & Integrations Hub tab for `/settings`.
 *
 * Mirrors `ConnectHub` and `PluginSettingsComponent` inside `SettingsSelectorComponent`,
 * giving users a single interactive TUI menu to configure Gmail (IMAP App Password /
 * OAuth), WhatsApp QR pairing, Zero-LLM Vault, Provider Accounts, TrustGate rules,
 * Proactivity Watches, Monthly Spending Caps, and Redacted Bug Reports without
 * needing to remember slash command syntax.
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
import { GmailCredentialStore } from "../../connectors/gmail";
import { getWhatsAppAuthStatus } from "../../connectors/whatsapp";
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
	| "bugreport";

interface PromptSpec {
	title: string;
	hint: string;
	onSubmit: (value: string) => Promise<string> | string;
}

export class SecurityHubComponent extends Container {
	#selectList!: SelectList;
	#outputText: Text;
	#activeInput: Input | null = null;
	#activePrompt: PromptSpec | null = null;
	#promptContainer: Container | null = null;
	#statusMessage = "Select an item and press Enter. Press Esc to close.";
	readonly #agentDir: string;

	onClose?: () => void;

	constructor(agentDir = getAgentDir()) {
		super();
		this.#agentDir = agentDir;
		this.#outputText = new Text("", 0, 0);
		this.#rebuildMainView();
	}

	#getStatuses(): {
		gmail: string;
		whatsapp: string;
		vault: string;
		trust: string;
		watches: string;
		budget: string;
	} {
		let gmail = "Not connected";
		try {
			const creds = new GmailCredentialStore(path.join(this.#agentDir, "gmail-auth.json")).load();
			if (creds?.imapEmail) gmail = `IMAP (${creds.imapEmail})`;
			else if (creds?.refreshToken || creds?.accessToken) gmail = "OAuth connected";
		} catch {
			// Best effort status
		}

		let whatsapp = "Not linked";
		try {
			const wa = getWhatsAppAuthStatus(path.join(this.#agentDir, "whatsapp-auth"));
			if (wa.linked) whatsapp = "Linked";
		} catch {
			// Best effort status
		}

		let vault = "0 logins, 0 cards";
		try {
			const v = new ZeroLlmVault(path.join(this.#agentDir, "vault.db"));
			const all = v.listMetadata();
			v.close();
			const logins = all.filter(e => e.kind === "login").length;
			const cards = all.filter(e => e.kind === "card").length;
			vault = `${logins} logins, ${cards} cards`;
		} catch {
			// Best effort status
		}

		let trust = "0 standing rules";
		try {
			const rules = new TrustRulesStore(path.join(this.#agentDir, "trust-rules.json")).list();
			trust = `${rules.length} standing rule(s)`;
		} catch {
			// Best effort status
		}

		let watches = "0 watched sources";
		try {
			const obs = new ProactivityObserver(path.join(this.#agentDir, "proactivity.db"));
			const list = obs.listSources();
			obs.close();
			watches = `${list.length} watch(es)`;
		} catch {
			// Best effort status
		}

		let budget = "$0.00 / No cap";
		try {
			const ledger = new UsageLedger(path.join(this.#agentDir, "usage-ledger.db"));
			const summary = ledger.getMonthlySummary();
			ledger.close();
			const capStr = summary.monthlyLimitUsd !== null ? `$${summary.monthlyLimitUsd.toFixed(2)}` : "No cap";
			budget = `$${summary.totalCostUsd.toFixed(2)} / ${capStr}`;
		} catch {
			// Best effort status
		}

		return { gmail, whatsapp, vault, trust, watches, budget };
	}

	getMenuItems(): SelectItem[] {
		const s = this.#getStatuses();
		return [
			{
				value: "gmail_imap",
				label: `Gmail (App Password IMAP/SMTP)  [${s.gmail}]`,
				description: "Easiest permanent Gmail setup: enter email + 16-char Google App Password",
			},
			{
				value: "gmail_oauth",
				label: "Gmail (OAuth Browser Login)",
				description: "Auto-open Google OAuth in browser with localhost callback (client_id + client_secret)",
			},
			{
				value: "gmail_inbox",
				label: "Gmail: Check Status & Recent Inbox",
				description: "Verify live Gmail connection and list recent inbox messages",
			},
			{
				value: "gmail_disconnect",
				label: "Gmail: Disconnect",
				description: "Remove stored Gmail credentials from this machine",
			},
			{
				value: "whatsapp_qr",
				label: `WhatsApp QR Code Pairing  [${s.whatsapp}]`,
				description: "Render a live scannable WhatsApp Linked-Device QR code right here",
			},
			{
				value: "whatsapp_disconnect",
				label: "WhatsApp: Unlink Device",
				description: "Disconnect WhatsApp and clear linked-device auth state",
			},
			{
				value: "vault_open",
				label: `Zero-LLM Vault: Open Secure Login Form  [${s.vault}]`,
				description: "Open the encrypted local Vault form in your browser for a site",
			},
			{
				value: "vault_list",
				label: "Zero-LLM Vault: List Saved Entries (Metadata Only)",
				description: "Show saved login/card IDs and origins without exposing passwords",
			},
			{
				value: "accounts_list",
				label: "Provider Accounts: List Active Accounts",
				description: "View all stored provider accounts and IDs (/account list)",
			},
			{
				value: "accounts_remove",
				label: "Provider Accounts: Remove Single Account by ID",
				description: "Remove one account ID without logging out sibling accounts",
			},
			{
				value: "trust_list",
				label: `TrustGate Rules: View Standing Rules  [${s.trust}]`,
				description: "List persistent allow/ask/forbid rules enforced by TrustGate",
			},
			{
				value: "trust_add",
				label: "TrustGate Rules: Add Standing Rule",
				description: "Add a standing rule: <allow|ask|forbid> <pattern> <description>",
			},
			{
				value: "watch_list",
				label: `Proactivity Watches: List Watched Sources  [${s.watches}]`,
				description: "Show change-only monitored URLs/sources",
			},
			{
				value: "watch_add",
				label: "Proactivity Watches: Add Watched Source",
				description: "Register a change-only watch: <id> <name>",
			},
			{
				value: "budget_set",
				label: `Monthly Spending Cap  [${s.budget}]`,
				description: "Set a monthly USD API spending limit (or leave empty to clear)",
			},
			{
				value: "budget_report",
				label: "Monthly Usage Ledger Report",
				description: "Show per-provider/model token and USD spend breakdown",
			},
			{
				value: "bugreport",
				label: "Generate Redacted Diagnostic Bug Report",
				description: "Build a shareable diagnostic bundle with keys, emails, and paths stripped",
			},
		];
	}

	#rebuildMainView(): void {
		this.clear();
		this.#activeInput = null;
		this.#activePrompt = null;
		this.#promptContainer = null;

		this.addChild(new Text(theme.bold(theme.fg("accent", "Security, Vault & Integrations Hub")), 0, 0));
		this.addChild(new Text(theme.fg("muted", "Manage Gmail, WhatsApp QR, Zero-LLM Vault, Accounts, TrustGate, Watches & Budget"), 0, 0));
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
		this.#outputText = new Text(theme.fg("dim", this.#statusMessage), 0, 0);
		this.addChild(this.#outputText);
	}

	#setOutput(message: string): void {
		this.#statusMessage = message;
		this.#rebuildMainView();
	}

	#openPrompt(spec: PromptSpec): void {
		this.clear();
		this.#activePrompt = spec;
		const box = new Container();
		box.addChild(new Text(theme.bold(theme.fg("accent", spec.title)), 0, 0));
		box.addChild(new Spacer(1));
		box.addChild(new Text(theme.fg("muted", spec.hint), 0, 0));
		box.addChild(new Spacer(1));

		const input = new Input();
		input.onSubmit = async value => {
			try {
				const out = await spec.onSubmit(value.trim());
				this.#setOutput(out);
			} catch (err) {
				this.#setOutput(`Error: ${err instanceof Error ? err.message : String(err)}`);
			}
		};
		this.#activeInput = input;
		box.addChild(input);
		box.addChild(new Spacer(1));
		box.addChild(new Text(theme.fg("dim", "  Enter to submit · Esc to go back"), 0, 0));
		this.#promptContainer = box;
		this.addChild(box);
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
				this.#openPrompt({
					title: "Connect Gmail (App Password IMAP/SMTP)",
					hint: "Enter: <yourname@gmail.com> <16_char_app_password>  (create at myaccount.google.com/apppasswords)",
					onSubmit: val => handleGmailCommand(`connect-imap ${val}`, gmailPath),
				});
				return;

			case "gmail_oauth":
				this.#openPrompt({
					title: "Connect Gmail (OAuth Browser Login)",
					hint: "Enter: <google_client_id> <google_client_secret>  (browser opens automatically)",
					onSubmit: val => handleGmailCommand(`login ${val}`, gmailPath),
				});
				return;

			case "gmail_inbox": {
				const status = await handleGmailCommand("status", gmailPath);
				if (status.includes("Gmail connected")) {
					const inbox = await handleGmailCommand("inbox", gmailPath);
					this.#setOutput(`${status}\n\n${inbox}`);
				} else {
					this.#setOutput(status);
				}
				return;
			}

			case "gmail_disconnect":
				this.#setOutput(await handleGmailCommand("disconnect", gmailPath));
				return;

			case "whatsapp_qr":
				this.#setOutput(await handleWhatsAppCommand("login", waDir));
				return;

			case "whatsapp_disconnect":
				this.#setOutput(await handleWhatsAppCommand("disconnect", waDir));
				return;

			case "vault_open":
				this.#openPrompt({
					title: "Open Encrypted Local Vault Form",
					hint: "Enter site origin & optional label, e.g.: https://github.com GitHub",
					onSubmit: val => handleVaultOpenCommand(`open ${val}`, vaultPath),
				});
				return;

			case "vault_list":
				this.#setOutput(handleVaultCommand("list", vaultPath));
				return;

			case "accounts_list":
				this.#setOutput(handleAccountCommand("list"));
				return;

			case "accounts_remove":
				this.#openPrompt({
					title: "Remove Single Provider Account",
					hint: "Enter account numeric ID from 'List Active Accounts' (e.g. 229)",
					onSubmit: val => handleAccountCommand(`remove ${val}`),
				});
				return;

			case "trust_list":
				this.#setOutput(handleTrustCommand("list", trustPath));
				return;

			case "trust_add":
				this.#openPrompt({
					title: "Add TrustGate Standing Rule",
					hint: "Enter: <allow|ask|forbid> <action_pattern> <description>  (e.g. allow gmail:send Send emails)",
					onSubmit: val => handleTrustCommand(`add ${val}`, trustPath),
				});
				return;

			case "watch_list":
				this.#setOutput(handleWatchCommand("list", watchPath));
				return;

			case "watch_add":
				this.#openPrompt({
					title: "Add Proactivity Watch Source",
					hint: "Enter: <id> <name>  (e.g. status-page Production Status)",
					onSubmit: val => handleWatchCommand(`add ${val}`, watchPath),
				});
				return;

			case "budget_set":
				this.#openPrompt({
					title: "Set Monthly API Spending Cap (USD)",
					hint: "Enter dollar amount (e.g. 25), or leave empty to clear cap",
					onSubmit: val =>
						val ? handleBudgetCommand(`set ${val}`, ledgerPath) : handleBudgetCommand("clear", ledgerPath),
				});
				return;

			case "budget_report":
				this.#setOutput(handleBudgetCommand("report", ledgerPath));
				return;

			case "bugreport":
				this.#setOutput(handleBugReportCommand(""));
				return;
		}
	}

	isPromptActive(): boolean {
		return this.#activeInput !== null;
	}

	handleInput(data: string): void {
		if (this.#activeInput) {
			handleInputOrEscape(data, this.#activeInput, () => {
				this.#rebuildMainView();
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
