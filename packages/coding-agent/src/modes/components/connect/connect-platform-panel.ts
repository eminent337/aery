/**
 * Detailed Platform Configuration & Multi-Bot Management Panel.
 * Supports adding tokens, connecting individual/all bots, switching active bots,
 * reloading/disconnecting specific bots, and removing tokens with confirmation.
 */

import * as path from "node:path";
import { Container, Input, type SelectItem, SelectList, Spacer, Text } from "@aryee337/aery-tui";
import { getAgentDir } from "@aryee337/aery-utils";
import { GmailCredentialStore } from "../../../connectors/gmail.js";
import {
	clearLinkedInAuth,
	getLinkedInAuthStatus,
	getLinkedInProfileDir,
	runLinkedInLogin,
} from "../../../connectors/linkedin-browser.js";
import {
	clearWhatsAppAuth,
	getWhatsAppAuthStatus,
	isLiveWhatsAppListenerRunning,
	runWhatsAppPromptSubprocess,
	setWhatsAppAutoListen,
	startLiveWhatsAppListener,
	startWhatsAppQrPairingSession,
	stopLiveWhatsAppListener,
} from "../../../connectors/whatsapp.js";
import { getSelectListTheme, theme } from "../../../modes/theme/theme.js";
import { handleGmailCommand } from "../../../slash-commands/helpers/nod-commands.js";
import { DynamicBorder } from "../dynamic-border.js";
import { type ConnectStateManager, getBotDisplayName } from "./state.js";
import type { PlatformConfig } from "./types.js";

export class ConnectPlatformPanel extends Container {
	#selectList: SelectList | null = null;
	#activeList: SelectList | null = null;
	#input: Input | null = null;
	#inputPrompt: Text | null = null;
	#maskedBuffer: string | null = null;
	#activeSubmenu: Container | null = null;
	#statusText: Text | null = null;

	constructor(
		private readonly platform: PlatformConfig,
		private readonly stateManager: ConnectStateManager,
		private readonly onDone: (statusMsg?: string) => void,
		private readonly onRequestRender?: () => void,
	) {
		super();
		this.#buildMenu();
	}

	#buildMenu(): void {
		this.clear();
		this.#activeSubmenu = null;
		this.#activeList = null;
		this.#input = null;
		this.#inputPrompt = null;
		this.#maskedBuffer = null;

		if (this.platform.id === "whatsapp") {
			this.#buildWhatsAppMenu();
			return;
		}
		if (this.platform.id === "gmail") {
			this.#buildGmailMenu();
			return;
		}
		if (this.platform.id === "linkedin") {
			this.#buildLinkedInMenu();
			return;
		}

		this.addChild(new DynamicBorder());

		// Header
		const connectedCount = this.platform.bots.filter(b => b.status === "connected").length;
		const totalTokens = this.platform.botTokens.length;
		const statusIcon =
			connectedCount > 0
				? theme.fg("success", `● ${connectedCount} Active Bot${connectedCount === 1 ? "" : "s"}`)
				: theme.fg("muted", "○ Disconnected");

		this.addChild(
			new Text(
				`${this.platform.icon} ${theme.bold(this.platform.name)}  ${theme.fg("dim", `[${this.platform.mode}]`)}  ${statusIcon}`,
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));

		if (this.#statusText) {
			this.addChild(this.#statusText);
			this.addChild(new Spacer(1));
		}

		// Options
		const options: SelectItem[] = [
			{
				value: "add-bot-token",
				label: "➕ Add Bot Token",
				description: "Append a new bot token to your bot pool",
			},
		];

		if (totalTokens > 0) {
			options.push({
				value: "connect-bot-menu",
				label: "▶ Connect Bot...",
				description: "Select which bot token to connect",
			});

			if (totalTokens > 1) {
				options.push({
					value: "connect-all-bots",
					label: "▶▶ Connect All Active Tokens",
					description: `Connect all ${totalTokens} configured bots at once`,
				});
			}

			if (connectedCount > 0) {
				options.push({
					value: "connected-bots-menu",
					label: `● Connected Bots (${connectedCount} active)`,
					description: "Switch to a connected bot to reload or disconnect",
				});
			}

			options.push({
				value: "delete-bot-menu",
				label: "🗑 Delete Bot Token...",
				description: "Select a bot token to completely remove from storage",
			});
		}

		if (this.platform.id === "slack") {
			options.push({
				value: "edit-app-token",
				label: "✎ Set Slack App Token",
				description: "Slack App-Level Token (xapp-...) with connections:write scope",
			});
		}

		options.push({
			value: "edit-passcode",
			label: "🔐 Set Security Passcode",
			description: "Require password on chat start and after 10m inactivity",
		});

		options.push({
			value: "back",
			label: "← Back to Connect Hub",
			description: "Return to platform list",
		});

		this.#selectList = new SelectList(options, Math.min(options.length, 8), getSelectListTheme());
		this.#selectList.onSelect = async item => {
			if (item.value === "back") {
				this.onDone();
				return;
			}
			if (item.value === "add-bot-token") {
				this.#promptInput("add-bot-token");
				return;
			}
			if (item.value === "connect-bot-menu") {
				this.#openConnectBotMenu();
				return;
			}
			if (item.value === "connect-all-bots") {
				await this.#handleConnectAll();
				return;
			}
			if (item.value === "connected-bots-menu") {
				this.#openConnectedBotsMenu();
				return;
			}
			if (item.value === "delete-bot-menu") {
				this.#openDeleteBotMenu();
				return;
			}
			if (item.value === "edit-app-token") {
				this.#promptInput("app-token");
				return;
			}
			if (item.value === "edit-passcode") {
				this.#promptInput("passcode");
				return;
			}
		};

		this.#selectList.onCancel = () => this.onDone();
		this.addChild(this.#selectList);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		this.onRequestRender?.();
	}

	#openConnectBotMenu(): void {
		const submenu = new Container();
		submenu.addChild(new Text(theme.bold("  Select Bot Token to Connect:"), 0, 0));
		submenu.addChild(new Spacer(1));

		const items: SelectItem[] = this.platform.bots.map(bot => {
			const isConn = bot.status === "connected";
			const statusLabel = isConn ? theme.fg("success", "● Active") : theme.fg("muted", "○ Disconnected");
			return {
				value: bot.token,
				label: `  ${bot.name}  ${statusLabel}`,
				description: isConn ? "Already running" : "Click to establish live connection",
			};
		});

		items.push({ value: "back", label: "← Back", description: "Return to menu" });

		const list = new SelectList(items, Math.min(items.length, 7), getSelectListTheme());
		this.#activeList = list;
		list.onSelect = async item => {
			if (item.value === "back") {
				this.#buildMenu();
				return;
			}
			this.#statusText = new Text(theme.fg("accent", `  Connecting ${getBotDisplayName(item.value)}...`), 0, 0);
			this.#buildMenu();
			const res = await this.stateManager.connectBot(this.platform.id, item.value, msg => {
				this.#statusText = new Text(theme.fg("dim", `  ${msg}`), 0, 0);
				this.onRequestRender?.();
			});
			this.#statusText = new Text(
				res.ok ? theme.fg("success", `  ✓ ${res.message}`) : theme.fg("error", `  ✕ ${res.message}`),
				0,
				0,
			);
			await this.#reloadState();
		};
		list.onCancel = () => this.#buildMenu();

		submenu.addChild(list);
		this.#swapContent(submenu);
	}

	#openConnectedBotsMenu(): void {
		const connectedBots = this.platform.bots.filter(b => b.status === "connected");
		const submenu = new Container();
		submenu.addChild(new Text(theme.bold(`  Connected Bots (${connectedBots.length} Active):`), 0, 0));
		submenu.addChild(new Spacer(1));

		const items: SelectItem[] = connectedBots.map(bot => ({
			value: bot.token,
			label: `  ● ${theme.bold(bot.name || "Bot")}`,
			description: "Select to reload or disconnect this bot",
		}));
		items.push({
			value: "disconnect-all",
			label: "■ Disconnect All Active Bots",
			description: "Shut down all connections",
		});
		items.push({ value: "back", label: "← Back", description: "Return to menu" });

		const list = new SelectList(items, Math.min(items.length, 7), getSelectListTheme());
		this.#activeList = list;
		list.onSelect = async item => {
			if (item.value === "back") {
				this.#buildMenu();
				return;
			}
			if (item.value === "disconnect-all") {
				await this.stateManager.disconnectAll(this.platform.id);
				this.#statusText = new Text(theme.fg("success", "  ✓ All bots disconnected."), 0, 0);
				await this.#reloadState();
				return;
			}
			this.#openBotActionMenu(item.value);
		};
		list.onCancel = () => this.#buildMenu();

		submenu.addChild(list);
		this.#swapContent(submenu);
	}

	#openBotActionMenu(token: string): void {
		const botName = getBotDisplayName(token);
		const submenu = new Container();
		submenu.addChild(new Text(theme.bold(`  Manage Bot: ${botName}`), 0, 0));
		submenu.addChild(new Spacer(1));

		const items: SelectItem[] = [
			{
				value: "reload",
				label: "↻ Reload Bot",
				description: "Restart this bot connector process",
			},
			{
				value: "disconnect",
				label: "■ Disconnect Bot",
				description: "Stop polling and disconnect this bot",
			},
			{
				value: "back",
				label: "← Back to Connected Bots",
				description: "Return to connected bot list",
			},
		];

		const list = new SelectList(items, 3, getSelectListTheme());
		this.#activeList = list;
		list.onSelect = async item => {
			if (item.value === "back") {
				this.#openConnectedBotsMenu();
				return;
			}
			if (item.value === "reload") {
				this.#statusText = new Text(theme.fg("accent", `  Reloading ${botName}...`), 0, 0);
				this.#buildMenu();
				const res = await this.stateManager.reloadBot(this.platform.id, token, msg => {
					this.#statusText = new Text(theme.fg("dim", `  ${msg}`), 0, 0);
					this.onRequestRender?.();
				});
				this.#statusText = new Text(
					res.ok ? theme.fg("success", `  ✓ ${res.message}`) : theme.fg("error", `  ✕ ${res.message}`),
					0,
					0,
				);
				await this.#reloadState();
				return;
			}
			if (item.value === "disconnect") {
				await this.stateManager.disconnectBot(this.platform.id, token);
				this.#statusText = new Text(theme.fg("success", `  ✓ ${botName} disconnected.`), 0, 0);
				await this.#reloadState();
				return;
			}
		};
		list.onCancel = () => this.#openConnectedBotsMenu();

		submenu.addChild(list);
		this.#swapContent(submenu);
	}

	#openDeleteBotMenu(): void {
		const submenu = new Container();
		submenu.addChild(new Text(theme.bold(theme.fg("error", "  Select Bot Token to Delete:")), 0, 0));
		submenu.addChild(new Spacer(1));

		const items: SelectItem[] = this.platform.botTokens.map(token => ({
			value: token,
			label: `  🗑 ${getBotDisplayName(token)}`,
			description: "Click to confirm removal",
		}));
		items.push({ value: "back", label: "← Back", description: "Return to menu" });

		const list = new SelectList(items, Math.min(items.length, 7), getSelectListTheme());
		this.#activeList = list;
		list.onSelect = item => {
			if (item.value === "back") {
				this.#buildMenu();
				return;
			}
			this.#confirmDelete(item.value);
		};
		list.onCancel = () => this.#buildMenu();

		submenu.addChild(list);
		this.#swapContent(submenu);
	}

	#confirmDelete(token: string): void {
		const botName = getBotDisplayName(token);
		const submenu = new Container();
		submenu.addChild(new Text(theme.bold(theme.fg("error", `  Confirm Delete: Remove ${botName}?`)), 0, 0));
		submenu.addChild(
			new Text(theme.fg("muted", "  This will disconnect the bot and delete its token from settings."), 0, 0),
		);
		submenu.addChild(new Spacer(1));

		const items: SelectItem[] = [
			{ value: "yes", label: "✓ Yes, Delete Token", description: "Permanently delete this token" },
			{ value: "no", label: "✕ No, Cancel", description: "Keep token and return" },
		];

		const list = new SelectList(items, 2, getSelectListTheme());
		this.#activeList = list;
		list.onSelect = async item => {
			if (item.value === "yes") {
				this.stateManager.removeBotToken(this.platform.id, token);
				this.#statusText = new Text(theme.fg("success", `  ✓ ${botName} removed.`), 0, 0);
				await this.#reloadState();
			} else {
				this.#openDeleteBotMenu();
			}
		};
		list.onCancel = () => this.#openDeleteBotMenu();

		submenu.addChild(list);
		this.#swapContent(submenu);
	}

	async #handleConnectAll(): Promise<void> {
		this.#statusText = new Text(theme.fg("accent", "  Connecting all bots..."), 0, 0);
		this.#buildMenu();
		const res = await this.stateManager.connectAll(this.platform.id, msg => {
			this.#statusText = new Text(theme.fg("dim", `  ${msg}`), 0, 0);
			this.onRequestRender?.();
		});
		this.#statusText = new Text(
			res.ok ? theme.fg("success", `  ✓ ${res.message}`) : theme.fg("error", `  ✕ ${res.message}`),
			0,
			0,
		);
		await this.#reloadState();
	}

	async #reloadState(): Promise<void> {
		const updated = await this.stateManager.loadPlatforms();
		const found = updated.find(p => p.id === this.platform.id);
		if (found) {
			Object.assign(this.platform, found);
		}
		this.#buildMenu();
	}

	#swapContent(child: Container): void {
		this.clear();
		this.#activeSubmenu = child;
		this.addChild(new DynamicBorder());
		this.addChild(child);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder());
		this.onRequestRender?.();
	}

	#promptInput(mode: "add-bot-token" | "app-token" | "passcode"): void {
		this.clear();
		this.#activeSubmenu = null;
		this.#activeList = null;
		this.addChild(new DynamicBorder());

		const title =
			mode === "add-bot-token"
				? "Add New Bot Token"
				: mode === "app-token"
					? "Set Slack App Token"
					: "Set Security Passcode";

		this.#inputPrompt = new Text(theme.bold(`  ${title} (masked):`), 0, 0);
		this.addChild(this.#inputPrompt);
		this.addChild(new Spacer(1));

		this.#maskedBuffer = "";
		this.#input = new Input();
		this.#input.onSubmit = async val => {
			const trimmed = (this.#maskedBuffer ?? val).trim();
			this.#maskedBuffer = null;
			if (mode === "add-bot-token" && trimmed) {
				this.stateManager.addBotToken(this.platform.id, trimmed);
				this.#statusText = new Text(theme.fg("success", `  ✓ Added ${getBotDisplayName(trimmed)}.`), 0, 0);
			} else if (mode === "app-token") {
				this.stateManager.setSlackAppToken(trimmed || undefined);
				this.#statusText = new Text(
					trimmed
						? theme.fg("success", "  ✓ Slack App Token saved.")
						: theme.fg("muted", "  ○ Slack App Token cleared."),
					0,
					0,
				);
			} else if (mode === "passcode") {
				this.stateManager.setPasscode(trimmed || undefined);
				this.#statusText = new Text(
					trimmed
						? theme.fg("success", "  ✓ Security Passcode updated.")
						: theme.fg("muted", "  ○ Passcode cleared."),
					0,
					0,
				);
			}
			await this.#reloadState();
		};

		this.addChild(this.#input);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  Enter to submit · Esc to cancel"), 0, 0));
		this.addChild(new DynamicBorder());
		this.onRequestRender?.();
	}

	#buildWhatsAppMenu(): void {
		const waDir = path.join(getAgentDir(), "whatsapp-auth");
		const linked = getWhatsAppAuthStatus(waDir).linked;
		const listening = isLiveWhatsAppListenerRunning();
		this.platform.status = linked ? "connected" : "disconnected";

		this.addChild(new DynamicBorder());
		const statusIcon = listening
			? theme.fg("success", "● Live Listening")
			: linked
				? theme.fg("success", "● Linked (Idle)")
				: theme.fg("muted", "○ Disconnected");
		this.addChild(
			new Text(
				`${this.platform.icon} ${theme.bold(this.platform.name)}  ${theme.fg("dim", `[${this.platform.mode}]`)}  ${statusIcon}`,
				0,
				0,
			),
		);
		this.addChild(new Spacer(1));
		if (this.#statusText) {
			this.addChild(this.#statusText);
			this.addChild(new Spacer(1));
		}

		const options: SelectItem[] = [
			...(linked && !listening
				? [
						{
							value: "wa-start-listener",
							label: "▶ Start Live WhatsApp Chat Listener",
							description: "Chat with Aery directly from WhatsApp (Message Yourself)",
						},
					]
				: []),
			...(listening
				? [
						{
							value: "wa-stop-listener",
							label: "■ Stop Live WhatsApp Listener",
							description: "Pause incoming WhatsApp message handling (stays paired)",
						},
					]
				: []),
			{
				value: "wa-qr",
				label: linked ? "↻ Re-Pair via QR Code" : "▶ Pair / Connect via QR Code",
				description: "Opens crisp auto-refreshing SVG QR code in your browser",
			},
			{
				value: "wa-web",
				label: "🌐 Link WhatsApp Web (On-Demand Chat History)",
				description: "Sign in to web.whatsapp.com once to read past messages in approved chats on demand",
			},
			...(linked
				? [
						{
							value: "wa-disconnect",
							label: "✖ Unlink / Disconnect Device",
							description: "Stop listener, clear ~/.aery/agent/whatsapp-auth, and unlink device",
						},
					]
				: []),
			{
				value: "back",
				label: "← Back to Connect Hub",
				description: "Return to platform list",
			},
		];

		this.#selectList = new SelectList(options, options.length, getSelectListTheme());
		this.#selectList.onSelect = async item => {
			if (item.value === "back") {
				this.onDone();
				return;
			}
			if (item.value === "wa-web") {
				this.#statusText = new Text(
					theme.fg("accent", "  ⏳ Opening Chromium to web.whatsapp.com... Scan QR to link on-demand history."),
					0,
					0,
				);
				this.#buildMenu();
				this.onRequestRender?.();
				try {
					const { getWhatsAppWebProfileDir, runWhatsAppWebLogin } = await import("../../../connectors/whatsapp-web.js");
					await runWhatsAppWebLogin({ profileDir: getWhatsAppWebProfileDir(waDir) });
					this.#statusText = new Text(
						theme.fg("success", "  ✓ WhatsApp Web linked! Aery can now read past history for approved chats on demand."),
						0,
						0,
					);
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✖ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
				}
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "wa-start-listener") {
				this.#statusText = new Text(theme.fg("accent", "  ⏳ Starting live WhatsApp listener..."), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
				try {
					const { selfJid } = await startLiveWhatsAppListener({
						authDir: waDir,
						onPrompt: text => runWhatsAppPromptSubprocess(text),
					});
					setWhatsAppAutoListen(waDir, true);
					this.#statusText = new Text(
						theme.fg("success", `  ✓ Live listener active for ${selfJid ?? "your account"}. Message Yourself on WhatsApp to chat with Aery!`),
						0,
						0,
					);
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✖ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
				}
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "wa-stop-listener") {
				await stopLiveWhatsAppListener();
				setWhatsAppAutoListen(waDir, false);
				this.#statusText = new Text(theme.fg("success", "  ✓ Live WhatsApp listener stopped."), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "wa-disconnect") {
				await stopLiveWhatsAppListener();
				setWhatsAppAutoListen(waDir, false);
				clearWhatsAppAuth(waDir);
				this.#statusText = new Text(theme.fg("success", "  ✓ WhatsApp unlinked."), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "wa-qr") {
				this.#statusText = new Text(theme.fg("accent", "  ⏳ Connecting to WhatsApp servers..."), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
				try {
					const session = await startWhatsAppQrPairingSession({ authDir: waDir });
					this.#statusText = new Text(
						theme.fg("success", `  ✓ Opened QR page: ${session.url} (Scan in WhatsApp -> Linked Devices)`),
						0,
						0,
					);
					this.#buildMenu();
					this.onRequestRender?.();
					void session.waitForLinked.then(res => {
						this.#statusText = new Text(
							res.linked ? theme.fg("success", `  ✓ ${res.reason}`) : theme.fg("error", `  ✖ ${res.reason}`),
							0,
							0,
						);
						this.#buildMenu();
						this.onRequestRender?.();
					});
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✖ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
					this.#buildMenu();
					this.onRequestRender?.();
				}
			}
		};
		this.#selectList.onCancel = () => this.onDone();
		this.addChild(this.#selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  ↑/↓: navigate · Enter: select · Esc: back"), 0, 0));
		this.addChild(new DynamicBorder());
	}

	#syncGmailPlatformSummary(store: GmailCredentialStore): void {
		const accounts = store.listAccounts();
		const active = accounts.find(a => a.active) ?? accounts[0];
		if (!active) {
			this.platform.status = "disconnected";
			this.platform.mode = "Browser / IMAP / OAuth";
			return;
		}
		this.platform.status = "connected";
		const extra = accounts.length > 1 ? ` (+${accounts.length - 1} more)` : "";
		const modeLabel = active.mode === "browser" ? "Browser" : active.mode === "imap" ? "IMAP" : "OAuth";
		this.platform.mode = `${modeLabel}: ${active.email}${extra}`;
	}

	#showGmailAccountSwitcher(store: GmailCredentialStore): void {
		const accounts = store.listAccounts();
		if (accounts.length === 0) {
			this.#statusText = new Text(theme.fg("muted", "  No Gmail accounts connected yet."), 0, 0);
			this.#buildMenu();
			this.onRequestRender?.();
			return;
		}
		this.clear();
		this.addChild(new DynamicBorder());
		this.addChild(new Text(`📧 ${theme.bold("Switch Active Gmail Account")}`, 0, 0));
		this.addChild(new Spacer(1));

		const items: SelectItem[] = [
			...accounts.map(a => ({
				value: a.email,
				label: `${a.active ? "● " : "○ "}${a.email}`,
				description: `${a.mode.toUpperCase()}${a.active ? " (currently active)" : " - press Enter to switch"}`,
			})),
			{
				value: "__back__",
				label: "← Back to Gmail Menu",
				description: "Cancel switching",
			},
		];
		const list = new SelectList(items, items.length, getSelectListTheme());
		list.onSelect = item => {
			if (item.value !== "__back__") {
				const active = store.setActiveAccount(item.value);
				this.#syncGmailPlatformSummary(store);
				this.#statusText = new Text(theme.fg("success", `  ✓ Switched active Gmail account to ${active}`), 0, 0);
			}
			this.#activeList = null;
			this.#buildMenu();
			this.onRequestRender?.();
		};
		list.onCancel = () => {
			this.#activeList = null;
			this.#buildMenu();
			this.onRequestRender?.();
		};
		this.#activeList = list;
		this.addChild(list);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  ↑/↓: select account · Enter: switch · Esc: back"), 0, 0));
		this.addChild(new DynamicBorder());
		this.onRequestRender?.();
	}

	#buildGmailMenu(): void {
		const gmailPath = path.join(getAgentDir(), "gmail-auth.json");
		const store = new GmailCredentialStore(gmailPath);
		const accounts = store.listAccounts();
		this.#syncGmailPlatformSummary(store);
		const connected = accounts.length > 0;

		this.addChild(new DynamicBorder());
		const statusIcon = connected ? theme.fg("success", "● Connected") : theme.fg("muted", "○ Disconnected");
		this.addChild(
			new Text(
				`${this.platform.icon} ${theme.bold(this.platform.name)}  ${theme.fg("dim", `[${this.platform.mode}]`)}  ${statusIcon}`,
				0,
				0,
			),
		);
		if (accounts.length > 0) {
			for (const acc of accounts) {
				const marker = acc.active ? theme.fg("success", "● active") : theme.fg("dim", "○ saved ");
				this.addChild(new Text(`  ${marker}  ${acc.email} ${theme.fg("dim", `[${acc.mode}]`)}`, 0, 0));
			}
		}
		this.addChild(new Spacer(1));
		if (this.#statusText) {
			this.addChild(this.#statusText);
			this.addChild(new Spacer(1));
		}

		const options: SelectItem[] = [
			{
				value: "gmail-browser",
				label: connected ? "▶ Add Another Gmail Account (Browser Sign-In)" : "▶ Sign in with Gmail Browser (Recommended)",
				description: "Opens mail.google.com in an isolated Chromium profile - no API keys needed",
			},
			...(accounts.length > 0
				? [
						{
							value: "gmail-switch",
							label: `⇄ Switch Active Gmail Account (${accounts.length} connected)`,
							description: "Choose which Gmail account Aery uses by default",
						},
					]
				: []),
			{
				value: "gmail-imap",
				label: "🔑 Add Gmail via App Password (2-Step Wizard)",
				description: "Step 1: Gmail address -> Step 2: Masked 16-char Google App Password",
			},
			{
				value: "gmail-oauth",
				label: "🌐 Add Gmail via OAuth Browser Login (2-Step Wizard)",
				description: "Step 1: Client ID -> Step 2: Masked Client Secret -> Browser login",
			},
			{
				value: "gmail-inbox",
				label: "📬 Verify Active Account & Recent Inbox",
				description: "Test the active Gmail account live and list recent inbox messages",
			},
			{
				value: "gmail-disconnect",
				label: accounts.length > 1 ? "✖ Remove Active Gmail Account" : "✖ Disconnect Gmail",
				description:
					accounts.length > 1
						? "Remove only the active Gmail account and keep the others"
						: "Remove stored Gmail credentials from this machine",
			},
			{
				value: "back",
				label: "← Back to Connect Hub",
				description: "Return to platform list",
			},
		];

		this.#selectList = new SelectList(options, options.length, getSelectListTheme());
		this.#selectList.onSelect = async item => {
			if (item.value === "back") {
				this.onDone();
				return;
			}
			if (item.value === "gmail-switch") {
				this.#showGmailAccountSwitcher(store);
				return;
			}
			if (item.value === "gmail-browser") {
				this.#statusText = new Text(
					theme.fg("accent", "  ⏳ Opening Chromium to mail.google.com... Sign in to the Gmail account you want to add."),
					0,
					0,
				);
				this.#buildMenu();
				this.onRequestRender?.();
				try {
					const { runGmailBrowserAccountLogin } = await import("../../../connectors/gmail-browser.js");
					const profilesRoot = path.join(getAgentDir(), "gmail-browser-profiles");
					const res = await runGmailBrowserAccountLogin({ profilesRoot });
					store.saveAccount(res.email, {
						browserProfileDir: res.profileDir,
						browserEmail: res.email,
						email: res.email,
					});
					this.#syncGmailPlatformSummary(store);
					this.#statusText = new Text(theme.fg("success", `  ✓ Added & switched to Gmail (${res.email})`), 0, 0);
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✗ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
				}
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "gmail-imap") {
				this.#promptTwoStep(
					"Connect Gmail (App Password)",
					"Step 1 of 2: Enter Gmail Address (e.g. yourname@gmail.com)",
					"Step 2 of 2: Enter 16-Char Google App Password (masked)",
					async (email, appPass) => {
						const msg = await handleGmailCommand(`connect-imap ${email} ${appPass}`, gmailPath);
						this.#syncGmailPlatformSummary(store);
						return msg;
					},
				);
				return;
			}
			if (item.value === "gmail-oauth") {
				this.#promptTwoStep(
					"Connect Gmail (OAuth Browser Login)",
					"Step 1 of 2: Enter Google OAuth Client ID",
					"Step 2 of 2: Enter Google OAuth Client Secret (masked)",
					async (clientId, clientSecret) => {
						const msg = await handleGmailCommand(`login ${clientId} ${clientSecret}`, gmailPath);
						this.#syncGmailPlatformSummary(store);
						return msg;
					},
				);
				return;
			}
			if (item.value === "gmail-inbox") {
				const status = await handleGmailCommand("status", gmailPath);
				const out = status.includes("Gmail connected")
					? `${status}\n${await handleGmailCommand("inbox", gmailPath)}`
					: status;
				this.#statusText = new Text(theme.fg("accent", `  ${out}`), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "gmail-disconnect") {
				const removed = store.removeAccount();
				this.#syncGmailPlatformSummary(store);
				const msg = removed ? `Removed Gmail account ${removed}.` : "No Gmail account connected.";
				this.#statusText = new Text(theme.fg("success", `  ✓ ${msg}`), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
			}
		};
		this.#selectList.onCancel = () => this.onDone();
		this.addChild(this.#selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  ↑/↓: navigate · Enter: select · Esc: back"), 0, 0));
		this.addChild(new DynamicBorder());
	}

	#buildLinkedInMenu(): void {
		const profileDir = getLinkedInProfileDir(getAgentDir());
		const status = getLinkedInAuthStatus(profileDir);
		this.platform.status = status.linked ? "connected" : "disconnected";
		this.platform.mode = status.name ? `Browser: ${status.name}` : "Browser Session";

		this.addChild(new DynamicBorder());
		const statusBadge = status.linked
			? theme.fg("success", `● Connected${status.name ? ` (${status.name})` : ""}`)
			: theme.fg("muted", "○ Disconnected");
		this.addChild(new Text(`💼 ${theme.bold("LinkedIn")}  ${statusBadge}`, 0, 0));
		this.addChild(new Spacer(1));

		if (this.#statusText) {
			this.addChild(this.#statusText);
			this.addChild(new Spacer(1));
		}

		const options: SelectItem[] = [
			{
				value: "linkedin-connect",
				label: status.linked ? "🔄 Re-authenticate LinkedIn in Browser" : "🔗 Connect / Sign In to LinkedIn",
				description: "Opens Chromium to linkedin.com/login (supports Google SSO & 2FA)",
			},
			...(status.linked
				? [
						{
							value: "linkedin-disconnect",
							label: "🔌 Disconnect & Clear LinkedIn Session",
							description: "Unlinks LinkedIn and deletes ~/.aery/agent/linkedin-browser-profile",
						},
					]
				: []),
		];

		this.#selectList = new SelectList(options, Math.min(options.length + 2, 10), getSelectListTheme());
		this.#selectList.onSelect = async item => {
			if (item.value === "linkedin-connect") {
				this.#statusText = new Text(
					theme.fg("accent", "  ⏳ Opening Chromium to linkedin.com/login... Sign in and wait for your feed."),
					0,
					0,
				);
				this.#buildMenu();
				this.onRequestRender?.();
				try {
					const res = await runLinkedInLogin({ profileDir });
					this.#statusText = new Text(
						theme.fg("success", `  ✓ LinkedIn connected${res.name ? ` as ${res.name}` : ""}!`),
						0,
						0,
					);
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✖ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
				}
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (item.value === "linkedin-disconnect") {
				clearLinkedInAuth(profileDir);
				this.#statusText = new Text(theme.fg("success", "  ✓ LinkedIn disconnected and session cleared."), 0, 0);
				this.#buildMenu();
				this.onRequestRender?.();
			}
		};
		this.#selectList.onCancel = () => this.onDone();
		this.addChild(this.#selectList);
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("dim", "  ↑/↓: navigate · Enter: select · Esc: back"), 0, 0));
		this.addChild(new DynamicBorder());
	}

	#promptTwoStep(
		title: string,
		step1Label: string,
		step2Label: string,
		onComplete: (val1: string, val2: string) => Promise<string>,
	): void {
		const renderStep = (step: 1 | 2, firstValue = "") => {
			this.clear();
			this.#selectList = null;
			this.#activeList = null;
			this.#maskedBuffer = step === 2 ? "" : null;

			this.addChild(new DynamicBorder());
			this.addChild(new Text(`  ${theme.bold(theme.fg("accent", title))}`, 0, 0));
			if (step === 2) {
				this.addChild(new Text(theme.fg("success", `  ✓ Step 1: ${firstValue}`), 0, 0));
			}
			this.addChild(new Spacer(1));
			this.addChild(new Text(`  ${theme.fg("muted", step === 1 ? step1Label : step2Label)}`, 0, 0));
			this.addChild(new Spacer(1));

			this.#input = new Input();
			this.#input.onSubmit = async val => {
				const actual = step === 2 ? (this.#maskedBuffer ?? "") : val.trim();
				if (!actual) {
					this.#buildMenu();
					this.onRequestRender?.();
					return;
				}
				if (step === 1) {
					renderStep(2, actual);
					return;
				}
				try {
					const msg = await onComplete(firstValue, actual);
					this.#statusText = new Text(theme.fg("success", `  ✓ ${msg}`), 0, 0);
				} catch (err) {
					this.#statusText = new Text(
						theme.fg("error", `  ✖ ${err instanceof Error ? err.message : String(err)}`),
						0,
						0,
					);
				}
				this.#buildMenu();
				this.onRequestRender?.();
			};
			this.addChild(this.#input);
			this.addChild(new Spacer(1));
			this.addChild(new Text(theme.fg("dim", "  Enter: Next/Save · Esc: Cancel"), 0, 0));
			this.addChild(new DynamicBorder());
			this.onRequestRender?.();
		};
		renderStep(1);
	}

	handleInput(data: string): void {
		if (this.#input) {
			if (data === "\x1b" || data === "\x1b\x1b") {
				this.#buildMenu();
				this.onRequestRender?.();
				return;
			}
			if (this.#maskedBuffer !== null) {
				if (data === "\r" || data === "\n") {
					this.#input.onSubmit?.(this.#maskedBuffer);
					return;
				}
				if (data === "\x7f" || data === "\b") {
					this.#maskedBuffer = this.#maskedBuffer.slice(0, -1);
					this.#input.setValue("•".repeat(this.#maskedBuffer.length));
					this.onRequestRender?.();
					return;
				}
				if (!data.startsWith("\x1b")) {
					const printable = data.replace(/[\x00-\x1f\x7f]/g, "");
					if (printable.length > 0) {
						this.#maskedBuffer += printable;
						this.#input.setValue("•".repeat(this.#maskedBuffer.length));
						this.onRequestRender?.();
					}
				}
				return;
			}
			this.#input.handleInput(data);
			this.onRequestRender?.();
			return;
		}
		if (this.#activeList) {
			this.#activeList.handleInput(data);
			this.onRequestRender?.();
			return;
		}
		if (this.#selectList) {
			this.#selectList.handleInput(data);
			this.onRequestRender?.();
		}
	}
}
