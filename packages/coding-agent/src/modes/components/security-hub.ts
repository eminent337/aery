/**
 * Enterprise Vault, Accounts & Security Control Center for `/settings` (`🔐 Vault`).
 *
 * Organized into 4 clean sub-tabs (switched with `←` / `→`):
 * - `🔑 Credentials`: Zero-LLM Vault encrypted logins, browser form, metadata list, removal.
 * - `👤 Accounts`: Provider account inspection, single-account removal, Dual-Model Orchestrator.
 * - `🛡️ Policies`: TrustGate standing rules (view/add/remove) & Proactivity change-only watches.
 * - `📊 Controls`: Monthly USD spending cap, usage ledger report, and redacted bug reports.
 *
 * Every multi-field flow uses a guided step-by-step wizard with completed-step
 * breadcrumbs and masked (`••••••••`) input for all secrets and passwords.
 */

import * as path from "node:path";
import {
	Container,
	Input,
	matchesKey,
	type SelectItem,
	SelectList,
	Spacer,
	TabBar,
	Text,
} from "@aryee337/aery-tui";
import { getAgentDir } from "@aryee337/aery-utils";
import { OrchestratorRouter } from "../../config/orchestrator-router";
import { ProactivityObserver } from "../../cron/proactivity-observer";
import { TrustRulesStore } from "../../security/trust-rules-store";
import { ZeroLlmVault } from "../../security/vault";
import { UsageLedger } from "../../session/usage-ledger";
import {
	handleAccountCommand,
	handleBudgetCommand,
	handleBugReportCommand,
	handleTrustCommand,
	handleVaultCommand,
	handleVaultOpenCommand,
	handleWatchCommand,
} from "../../slash-commands/helpers/nod-commands";
import { getTabBarTheme } from "../shared";
import { getSelectListTheme, theme } from "../theme/theme";
import { handleInputOrEscape } from "./plugin-settings";

export type VaultSectionId = "credentials" | "accounts" | "policies" | "controls";

type VaultActionId =
	| "vault_quick_add"
	| "vault_open"
	| "vault_list"
	| "vault_remove"
	| "accounts_list"
	| "accounts_remove"
	| "orchestrator_set"
	| "trust_list"
	| "trust_add"
	| "trust_remove"
	| "watch_list"
	| "watch_add"
	| "budget_set"
	| "budget_report"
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
 * instead of raw characters when `masked` is true.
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
			this.#secretValue = "";
			this.#inner.setValue("");
			return;
		}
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
	#sectionTabBar!: TabBar;
	#activeSection: VaultSectionId = "credentials";
	#selectList!: SelectList;
	#activeInput: MaskedSecretInput | null = null;
	#activeWizard: WizardSpec | null = null;
	#wizardStepIndex = 0;
	#wizardValues: Record<string, string> = {};
	#wizardError = "";
	#statusMessage = "↑/↓: select · Enter: open · ←/→: switch section · Tab: next settings tab · Esc: close";
	#statusTone: "dim" | "success" | "error" = "dim";
	readonly #agentDir: string;

	onClose?: () => void;
	onRequestRender?: () => void;

	constructor(agentDir = getAgentDir()) {
		super();
		this.#agentDir = agentDir;
		this.#rebuildMainView();
	}

	getActiveSection(): VaultSectionId {
		return this.#activeSection;
	}

	setActiveSection(section: VaultSectionId): void {
		this.#activeSection = section;
		this.#rebuildMainView();
	}

	#getStatuses(): {
		vaultLogins: number;
		vaultCards: number;
		trustCount: number;
		watchCount: number;
		budgetLabel: string;
		orchestratorLabel: string;
	} {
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

		let orchestratorLabel = "Off";
		try {
			const orch = new OrchestratorRouter(path.join(this.#agentDir, "orchestrator.json"));
			const cfg = orch.getConfig();
			if (cfg) {
				orchestratorLabel = orch.isSingleAgentCollapsed()
					? cfg.planner.model
					: `${cfg.planner.model} -> ${cfg.executor.model}`;
			}
		} catch {
			// Best effort
		}

		return { vaultLogins, vaultCards, trustCount, watchCount, budgetLabel, orchestratorLabel };
	}

	getMenuItems(section: VaultSectionId = this.#activeSection): SelectItem[] {
		const s = this.#getStatuses();
		switch (section) {
			case "credentials":
				return [
					{
						value: "vault_quick_add",
						label: `➕ Add Login (5-Step Masked Wizard)   [${s.vaultLogins} logins, ${s.vaultCards} cards]`,
						description: "Guided setup: Label -> Site URL -> Username -> Masked Password -> Optional 2FA",
					},
					{
						value: "vault_open",
						label: "🌐 Open Encrypted Browser Form",
						description: "Pop up a one-shot local browser form to enter credentials safely",
					},
					{
						value: "vault_list",
						label: "📋 View Saved Logins (Metadata Only)",
						description: "Inspect stored login IDs, labels, and origins (passwords are never displayed)",
					},
					{
						value: "vault_remove",
						label: "🗑 Remove Saved Login by ID",
						description: "Delete a single vault entry permanently by its ID",
					},
				];

			case "accounts":
				return [
					{
						value: "accounts_list",
						label: "📋 View Active Provider Accounts",
						description: "Inspect all stored OAuth & API-key provider accounts with numeric IDs",
					},
					{
						value: "accounts_remove",
						label: "🗑 Remove Single Account by ID",
						description: "Delete one account ID without logging out your sibling accounts",
					},
					{
						value: "orchestrator_set",
						label: `⚡ Dual-Model Orchestrator            [${s.orchestratorLabel}]`,
						description: "Assign separate Planner and Executor models (e.g. Neon -> Hydrogen)",
					},
				];

			case "policies":
				return [
					{
						value: "trust_list",
						label: `📋 View TrustGate Standing Rules      [${s.trustCount} rule(s)]`,
						description: "Inspect persistent allow / ask / forbid action policies",
					},
					{
						value: "trust_add",
						label: "➕ Add TrustGate Rule (3-Step Wizard)",
						description: "Guided policy wizard: Decision -> Action Pattern -> Description",
					},
					{
						value: "trust_remove",
						label: "🗑 Remove TrustGate Rule by ID",
						description: "Delete a standing policy rule by its ID",
					},
					{
						value: "watch_list",
						label: `👁 View Proactivity Watches           [${s.watchCount} watch(es)]`,
						description: "List change-only monitored URLs and sources",
					},
					{
						value: "watch_add",
						label: "➕ Add Proactivity Watch (2-Step Wizard)",
						description: "Register a change-only watch: Watch ID -> Name or URL",
					},
				];

			case "controls":
				return [
					{
						value: "budget_set",
						label: `💵 Monthly API Spending Cap           [${s.budgetLabel}]`,
						description: "Set a monthly USD spending limit to prevent runaway loops",
					},
					{
						value: "budget_report",
						label: "📈 Monthly Usage Ledger Report",
						description: "Per-provider and per-model token & USD cost breakdown",
					},
					{
						value: "bugreport",
						label: "🩺 Generate Redacted Bug Report",
						description: "Build a shareable diagnostic bundle with keys, emails, and paths stripped",
					},
				];
		}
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
			`${dot(s.vaultLogins > 0)} Logins: ${s.vaultLogins}`,
			`${dot(s.trustCount > 0)} Rules: ${s.trustCount}`,
			`${dot(s.watchCount > 0)} Watches: ${s.watchCount}`,
			`Budget: ${s.budgetLabel}`,
		].join("   ");

		this.addChild(new Text(theme.bold(theme.fg("accent", "🔐 Vault, Accounts & Security Controls")), 0, 0));
		this.addChild(new Text(theme.fg("muted", summaryStrip), 0, 0));
		this.addChild(new Spacer(1));

		const sectionTabs = [
			{ id: "credentials", label: `🔑 Credentials (${s.vaultLogins})` },
			{ id: "accounts", label: "👤 Accounts" },
			{ id: "policies", label: `🛡️ Policies (${s.trustCount + s.watchCount})` },
			{ id: "controls", label: "📊 Controls" },
		];
		this.#sectionTabBar = new TabBar("", sectionTabs, getTabBarTheme());
		this.#sectionTabBar.showHint = false;
		const sectionOrder: VaultSectionId[] = ["credentials", "accounts", "policies", "controls"];
		this.#sectionTabBar.setActiveIndex(sectionOrder.indexOf(this.#activeSection));
		this.#sectionTabBar.onTabChange = () => {
			const next = this.#sectionTabBar.getActiveTab().id as VaultSectionId;
			if (next !== this.#activeSection) {
				this.#activeSection = next;
				this.#rebuildMainView();
			}
		};
		this.addChild(this.#sectionTabBar);
		this.addChild(new Spacer(1));

		const items = this.getMenuItems(this.#activeSection);
		this.#selectList = new SelectList(items, Math.min(items.length, 6), getSelectListTheme());
		this.#selectList.onSelect = item => {
			void this.#handleAction(item.value as VaultActionId);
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
		this.onRequestRender?.();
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

		this.addChild(
			new Text(`${theme.bold(theme.fg("accent", spec.title))}   ${theme.fg("dim", `[${progress}]`)}`, 0, 0),
		);
		this.addChild(new Text(theme.fg("muted", spec.subtitle), 0, 0));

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
		const maskTag = step.masked
			? theme.fg("dim", "  (masked)")
			: step.optional
				? theme.fg("dim", "  (optional)")
				: "";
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

	async #handleAction(action: VaultActionId): Promise<void> {
		const vaultPath = path.join(this.#agentDir, "vault.db");
		const trustPath = path.join(this.#agentDir, "trust-rules.json");
		const watchPath = path.join(this.#agentDir, "proactivity.db");
		const ledgerPath = path.join(this.#agentDir, "usage-ledger.db");
		const orchPath = path.join(this.#agentDir, "orchestrator.json");

		switch (action) {
			case "vault_quick_add":
				this.#startWizard({
					title: "Add Encrypted Login to Zero-LLM Vault",
					subtitle: "Encrypted with AES-256-GCM locally. Passwords are never exposed to the AI model.",
					steps: [
						{ key: "label", label: "Account Label", hint: "e.g. GitHub, AWS Console, Work Portal" },
						{
							key: "origin",
							label: "Website URL / Origin",
							hint: "Full site URL (e.g. https://github.com)",
							validate: v => (/^https?:\/\//i.test(v) ? null : "URL must start with https:// or http://"),
						},
						{ key: "username", label: "Username or Email", hint: "The login identifier for this account" },
						{ key: "password", label: "Password", hint: "Stored encrypted locally", masked: true },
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
							return `Saved encrypted login "${entry.label}" (${entry.origin}) [id=${entry.id}].`;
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

			case "vault_remove":
				this.#startWizard({
					title: "Remove Saved Vault Entry",
					subtitle: "Permanently deletes one encrypted login/card entry from vault.db.",
					steps: [
						{ key: "id", label: "Vault Entry ID", hint: "Copy the [id] shown in 'View Saved Logins'" },
					],
					onComplete: vals => handleVaultCommand(`remove ${vals.id}`, vaultPath),
				});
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
							hint: "Numeric ID from 'View Active Provider Accounts' (e.g. 229)",
							validate: v => (/^\d+$/.test(v) ? null : "Please enter a numeric account ID."),
						},
					],
					onComplete: vals => handleAccountCommand(`remove ${vals.id}`),
				});
				return;

			case "orchestrator_set":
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
						{ key: "pattern", label: "Action Pattern", hint: "e.g. gmail:send, bash:git*, or *" },
						{ key: "description", label: "Rule Description", hint: "Short reason for this rule" },
					],
					onComplete: vals =>
						handleTrustCommand(`add ${vals.decision.toLowerCase()} ${vals.pattern} ${vals.description}`, trustPath),
				});
				return;

			case "trust_remove":
				this.#startWizard({
					title: "Remove TrustGate Standing Rule",
					subtitle: "Delete a saved TrustGate rule by its ID.",
					steps: [
						{ key: "id", label: "Rule ID", hint: "ID shown in 'View TrustGate Standing Rules'" },
					],
					onComplete: vals => handleTrustCommand(`remove ${vals.id}`, trustPath),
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
						{ key: "id", label: "Watch ID", hint: "Short slug without spaces (e.g. status-page)" },
						{ key: "name", label: "Display Name or URL", hint: "e.g. https://status.example.com" },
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
							validate: v =>
								Number.isFinite(Number(v)) && Number(v) >= 0 ? null : "Enter a valid non-negative number.",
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

			case "bugreport":
				this.#setOutput(handleBugReportCommand(""), "dim");
				return;
		}
	}

	isPromptActive(): boolean {
		return this.#activeInput !== null;
	}

	canStepHorizontal(direction: "left" | "right"): boolean {
		if (this.#activeInput) return true;
		const order: VaultSectionId[] = ["credentials", "accounts", "policies", "controls"];
		const idx = order.indexOf(this.#activeSection);
		return direction === "left" ? idx > 0 : idx < order.length - 1;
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
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			this.#sectionTabBar.handleInput(data);
			return;
		}
		if (matchesKey(data, "escape")) {
			this.onClose?.();
			return;
		}
		this.#selectList.handleInput(data);
	}
}
