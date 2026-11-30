/**
 * Slash command helpers for /account, /vault, /trust, and /watch.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDbPath, getAgentDir } from "@aryee337/aery-utils/dirs";
import { ProactivityObserver } from "../../cron/proactivity-observer";
import { buildRedactedBugReport, formatBugReportMarkdown } from "../../debug/bug-report";
import {
	buildGmailOAuthUrl,
	GmailClient,
	GmailCredentialStore,
	runGmailLocalhostOAuthLogin,
} from "../../connectors/gmail";
import {
	BaileysWhatsAppAdapter,
	clearWhatsAppAuth,
	getWhatsAppAuthStatus,
	renderTerminalQr,
} from "../../connectors/whatsapp";
import { TrustRulesStore } from "../../security/trust-rules-store";
import { ZeroLlmVault } from "../../security/vault";
import { requestVaultLoginViaLocalForm } from "../../security/vault-prompt";
import { UsageLedger } from "../../session/usage-ledger";

export function handleAccountCommand(argsText: string, dbPath = getAgentDbPath()): string {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "list").toLowerCase();

	if (!fs.existsSync(dbPath)) {
		return "No credential database found yet. Use /login to authenticate a provider.";
	}

	const isMutating = sub === "remove" || sub === "rm" || sub === "delete";
	const db = new Database(dbPath, isMutating ? undefined : { readonly: true });
	try {
		if (sub === "remove" || sub === "rm" || sub === "delete") {
			const id = Number(parts[1]);
			if (!Number.isInteger(id) || id <= 0) {
				return "Usage: /account remove <credential-id> (run /account list to see IDs)";
			}
			const res = db
				.query(
					"UPDATE auth_credentials SET disabled_cause = 'removed via /account' WHERE id = ? AND disabled_cause IS NULL",
				)
				.run(id);
			return res.changes > 0
				? `Removed account #${id}. Restart or run /model to refresh provider catalogs.`
				: `No active account found with ID #${id}.`;
		}

		const providerFilter = sub === "list" ? parts[1] : parts[0];
		const rows = (
			providerFilter
				? db
						.query(
							"SELECT id, provider, credential_type, identity_key FROM auth_credentials WHERE disabled_cause IS NULL AND provider = ? ORDER BY provider, id",
						)
						.all(providerFilter)
				: db
						.query(
							"SELECT id, provider, credential_type, identity_key FROM auth_credentials WHERE disabled_cause IS NULL ORDER BY provider, id",
						)
						.all()
		) as Array<{ id: number; provider: string; credential_type: string; identity_key: string | null }>;

		if (rows.length === 0) {
			return providerFilter
				? `No active stored accounts for provider "${providerFilter}".`
				: "No active stored accounts. Use /login to sign in.";
		}

		const lines = rows.map(
			r => `- #${r.id}  ${r.provider} (${r.credential_type})  ${r.identity_key ?? "unnamed"}`,
		);
		return `Active accounts (${rows.length}):\n${lines.join("\n")}\n\nTip: /account remove <id> removes one account without wiping the others.`;
	} finally {
		db.close();
	}
}

export function handleVaultCommand(argsText: string, vaultPath = path.join(getAgentDir(), "vault.db")): string {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "status").toLowerCase();
	const vault = new ZeroLlmVault(vaultPath);
	try {
		if (sub === "status") {
			const all = vault.listMetadata();
			const logins = all.filter(e => e.kind === "login").length;
			const cards = all.filter(e => e.kind === "card").length;
			return `Zero-LLM Vault: ${logins} logins, ${cards} cards stored (AES-256-GCM encrypted).`;
		}
		if (sub === "list") {
			const all = vault.listMetadata();
			if (all.length === 0) return "Zero-LLM Vault is empty. Use /vault add-login <label> <origin> <username> <password> [totpSecret]";
			return all
				.map(e =>
					e.kind === "login"
						? `- [${e.id}] login "${e.label}" (${e.origin}) user=${e.username} totp=${e.hasTotp ? "yes" : "no"}`
						: `- [${e.id}] card "${e.label}" (${e.cardholder}, ending ${e.last4})`,
				)
				.join("\n");
		}
		if (sub === "add-login") {
			const [, label, origin, username, password, totpSecret] = parts;
			if (!label || !origin || !username || !password) {
				return "Usage: /vault add-login <label> <origin> <username> <password> [totpSecret]";
			}
			const entry = vault.addLogin({ label, origin, username, password, totpSecret });
			return `Saved login "${entry.label}" (${entry.origin}) [id=${entry.id}] in Zero-LLM Vault.`;
		}
		if (sub === "remove" || sub === "rm") {
			const id = parts[1];
			if (!id) return "Usage: /vault remove <id>";
			return vault.remove(id) ? `Removed vault entry "${id}".` : `Vault entry "${id}" not found.`;
		}
		return "Usage: /vault [status | list | open <origin> [label] | add-login <label> <origin> <user> <pass> [totp] | remove <id>]";
	} finally {
		vault.close();
	}
}

export async function handleVaultOpenCommand(
	argsText: string,
	vaultPath = path.join(getAgentDir(), "vault.db"),
	options?: { openBrowser?: boolean; onUrl?: (url: string) => void; timeoutMs?: number },
): Promise<string> {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const origin = parts[1];
	const label = parts.slice(2).join(" ") || (origin ? new URL(origin).hostname : "");
	if (!origin) {
		return "Usage: /vault open <https://site.com> [label]";
	}
	const vault = new ZeroLlmVault(vaultPath);
	try {
		const meta = await requestVaultLoginViaLocalForm(vault, {
			label,
			origin,
			openBrowser: options?.openBrowser ?? true,
			onUrl: options?.onUrl,
			timeoutMs: options?.timeoutMs,
		});
		return `Saved encrypted login "${meta.label}" (${meta.origin}) [id=${meta.id}] via secure local Vault form.`;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	} finally {
		vault.close();
	}
}

export function handleTrustCommand(
	argsText: string,
	rulesPath = path.join(getAgentDir(), "trust-rules.json"),
): string {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "list").toLowerCase();
	const store = new TrustRulesStore(rulesPath);

	if (sub === "list") {
		const rules = store.list();
		if (rules.length === 0) {
			return "No standing trust rules configured. Use /trust add <allow|ask|forbid> <actionRegex> <description>";
		}
		return rules.map(r => `- [${r.id}] ${r.effect.toUpperCase()} /${r.pattern}/i - ${r.description}`).join("\n");
	}
	if (sub === "add") {
		const effect = parts[1]?.toLowerCase();
		const pattern = parts[2];
		const description = parts.slice(3).join(" ");
		if ((effect !== "allow" && effect !== "ask" && effect !== "forbid") || !pattern) {
			return "Usage: /trust add <allow|ask|forbid> <actionRegex> <description>";
		}
		const created = store.add({ effect, pattern, description });
		return `Added standing rule [${created.id}]: ${created.effect.toUpperCase()} /${created.pattern}/i (${created.description})`;
	}
	if (sub === "remove" || sub === "rm") {
		const id = parts[1];
		if (!id) return "Usage: /trust remove <rule-id>";
		return store.remove(id) ? `Removed trust rule "${id}".` : `Trust rule "${id}" not found.`;
	}
	return "Usage: /trust [list | add <allow|ask|forbid> <pattern> <description> | remove <id>]";
}

export function handleWatchCommand(
	argsText: string,
	dbPath = path.join(getAgentDir(), "observer.db"),
): string {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "list").toLowerCase();
	const observer = new ProactivityObserver(dbPath);
	try {
		if (sub === "list") {
			const sources = observer.listSources();
			if (sources.length === 0) return "No watched sources. Use /watch add <id> <name>";
			return sources
				.map(s => `- [${s.id}] ${s.name} (checks=${s.checkCount}, changes=${s.changeCount})`)
				.join("\n");
		}
		if (sub === "add") {
			const id = parts[1];
			const name = parts.slice(2).join(" ") || id;
			if (!id) return "Usage: /watch add <id> <name>";
			const created = observer.registerSource(id, name);
			return `Registered change-only watch "${created.id}" (${created.name}).`;
		}
		if (sub === "remove" || sub === "rm") {
			const id = parts[1];
			if (!id) return "Usage: /watch remove <id>";
			return observer.removeSource(id) ? `Removed watch "${id}".` : `Watch "${id}" not found.`;
		}
		return "Usage: /watch [list | add <id> <name> | remove <id>]";
	} finally {
		observer.close();
	}
}

export function handleBudgetCommand(
	argsText: string,
	dbPath = path.join(getAgentDir(), "usage-ledger.db"),
): string {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "report").toLowerCase();
	const ledger = new UsageLedger(dbPath);
	try {
		if (sub === "set") {
			const val = Number(parts[1]);
			if (!Number.isFinite(val) || val < 0) {
				return "Usage: /budget set <monthly-usd-limit>";
			}
			ledger.setMonthlyLimitUsd(val);
			return `Monthly API spending cap set to $${val.toFixed(2)}.`;
		}
		if (sub === "clear" || sub === "unset") {
			ledger.setMonthlyLimitUsd(null);
			return "Cleared monthly API spending cap.";
		}
		return ledger.exportMarkdownReport();
	} finally {
		ledger.close();
	}
}

export function handleBugReportCommand(argsText: string, logDir = path.join(path.dirname(getAgentDir()), "logs")): string {
	const notes = argsText.trim() || undefined;
	let recentLogLines: string[] = [];
	try {
		if (fs.existsSync(logDir)) {
			const files = fs
				.readdirSync(logDir)
				.filter(f => f.endsWith(".log"))
				.sort();
			const latest = files.at(-1);
			if (latest) {
				recentLogLines = fs.readFileSync(path.join(logDir, latest), "utf8").split("\n").slice(-200);
			}
		}
	} catch {
		// Best effort log read
	}
	const report = buildRedactedBugReport({ recentLogLines, extraNotes: notes });
	return formatBugReportMarkdown(report);
}

export async function handleGmailCommand(
	argsText: string,
	authFilePath = path.join(getAgentDir(), "gmail-auth.json"),
): Promise<string> {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "status").toLowerCase();
	const store = new GmailCredentialStore(authFilePath);

	if (sub === "auth-url") {
		const clientId = parts[1] || process.env.AERY_GMAIL_CLIENT_ID;
		if (!clientId) {
			return "Usage: /gmail auth-url <google_oauth_client_id> [redirect_uri]";
		}
		const redirectUri = parts[2];
		return `Open this URL to authorize Gmail:\n${buildGmailOAuthUrl({ clientId, redirectUri })}`;
	}

	if (sub === "connect-imap") {
		const email = parts[1];
		const appPassword = parts.slice(2).join("");
		if (!email || !appPassword) {
			return "Usage: /gmail connect-imap <email@gmail.com> <16_char_app_password>\nCreate an App Password at https://myaccount.google.com/apppasswords";
		}
		store.save({ imapEmail: email, imapAppPassword: appPassword, email });
		return `Saved Gmail App Password (IMAP/SMTP) for ${email} to ${authFilePath} (0600). Run /gmail status to verify.`;
	}

	if (sub === "login") {
		const clientId = parts[1] || process.env.AERY_GMAIL_CLIENT_ID;
		const clientSecret = parts[2] || process.env.AERY_GMAIL_CLIENT_SECRET;
		if (!clientId || !clientSecret) {
			return "Usage: /gmail login <client_id> <client_secret> (or set AERY_GMAIL_CLIENT_ID & AERY_GMAIL_CLIENT_SECRET)";
		}
		let shownUrl = "";
		await runGmailLocalhostOAuthLogin({
			clientId,
			clientSecret,
			store,
			onAuthUrl: url => {
				shownUrl = url;
				const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
				const openerArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];
				try {
					Bun.spawn([opener, ...openerArgs], { stdout: "ignore", stderr: "ignore" });
				} catch {
					// Headless host; user can open URL manually.
				}
			},
		});
		return `Gmail OAuth login complete via ${shownUrl ? "localhost callback" : "OAuth"}. Run /gmail status to verify.`;
	}

	if (sub === "connect") {
		const token = parts[1];
		if (!token) {
			return "Usage: /gmail connect-imap <email> <app_password> | /gmail connect <access_token> | /gmail login <client_id> <client_secret>";
		}
		store.save({ accessToken: token });
		return `Saved Gmail access token to ${authFilePath} (0600). Run /gmail status to verify.`;
	}

	if (sub === "connect-oauth") {
		const [, clientId, clientSecret, refreshToken] = parts;
		if (!clientId || !clientSecret || !refreshToken) {
			return "Usage: /gmail connect-oauth <client_id> <client_secret> <refresh_token>";
		}
		store.save({ clientId, clientSecret, refreshToken });
		return `Saved Gmail OAuth refresh credentials to ${authFilePath} (0600). Run /gmail status to verify.`;
	}

	if (sub === "disconnect") {
		const removed = store.clear();
		return removed ? "Disconnected Gmail and removed stored credentials." : "No stored Gmail credentials found.";
	}

	if (sub === "inbox" || sub === "search") {
		const query = parts.slice(1).join(" ") || "in:inbox";
		const client = new GmailClient(store);
		const messages = await client.searchMessages({ query, maxResults: 10 });
		if (messages.length === 0) return `No Gmail messages found for: ${query}`;
		return messages.map(m => `- [${m.id}] ${m.from} | ${m.subject} (${m.date})`).join("\n");
	}

	const creds = store.load();
	if (!creds) {
		return [
			"Gmail is not connected.",
			"Options to connect:",
			"1. (Easiest - no Google Cloud setup) /gmail connect-imap <email> <app_password>",
			"2. /gmail login <client_id> <client_secret> (auto-opens browser + localhost callback)",
			"3. /gmail connect <access_token> (quick bearer token)",
			"4. Set AERY_GMAIL_EMAIL + AERY_GMAIL_APP_PASSWORD (or AERY_GMAIL_ACCESS_TOKEN)",
		].join("\n");
	}
	try {
		const client = new GmailClient(store);
		const profile = await client.getProfile();
		return `Gmail connected: ${profile.emailAddress} (${profile.messagesTotal} messages, ${profile.threadsTotal} threads)`;
	} catch (err) {
		return `Gmail credentials found, but verification failed: ${err instanceof Error ? err.message : String(err)}`;
	}
}

let activeWhatsAppPairingAdapter: BaileysWhatsAppAdapter | null = null;

export async function handleWhatsAppCommand(
	argsText: string,
	authDir = path.join(getAgentDir(), "whatsapp-auth"),
	options?: { moduleLoader?: () => Promise<unknown>; qrTimeoutMs?: number; keepAliveAfterQr?: boolean },
): Promise<string> {
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "status").toLowerCase();

	if (sub === "disconnect") {
		if (activeWhatsAppPairingAdapter) {
			await activeWhatsAppPairingAdapter.disconnect().catch(() => {});
			activeWhatsAppPairingAdapter = null;
		}
		const removed = clearWhatsAppAuth(authDir);
		return removed ? "Disconnected WhatsApp and cleared linked-device auth state." : "WhatsApp is not linked.";
	}

	if (sub === "login" || sub === "qr") {
		if (activeWhatsAppPairingAdapter) {
			await activeWhatsAppPairingAdapter.disconnect().catch(() => {});
			activeWhatsAppPairingAdapter = null;
		}
		const adapter = new BaileysWhatsAppAdapter({ authDir, moduleLoader: options?.moduleLoader });
		try {
			const qrPayload = await new Promise<string>((resolve, reject) => {
				const timer = setTimeout(() => {
					reject(new Error("Timed out waiting for WhatsApp QR payload."));
				}, options?.qrTimeoutMs ?? 15_000);
				void adapter
					.connect({
						onQr: payload => {
							clearTimeout(timer);
							resolve(payload);
						},
						onMessage: () => {},
					})
					.catch(err => {
						clearTimeout(timer);
						reject(err);
					});
			});
			const qrRendered = await renderTerminalQr(qrPayload);
			if (options?.keepAliveAfterQr === false) {
				await adapter.disconnect().catch(() => {});
			} else {
				// Keep the WebSocket alive so scanning the QR code on the phone completes pairing.
				activeWhatsAppPairingAdapter = adapter;
			}
			return `Scan this QR code in WhatsApp (Linked Devices -> Link a Device):\n\n${qrRendered}`;
		} catch (err) {
			await adapter.disconnect().catch(() => {});
			return err instanceof Error ? err.message : String(err);
		}
	}

	const status = getWhatsAppAuthStatus(authDir);
	if (status.linked) {
		return `WhatsApp linked (auth state at ${status.authDir}). Use /whatsapp disconnect to unlink.`;
	}
	return "WhatsApp is not linked. Run /whatsapp login to display a QR code (requires @whiskeysockets/baileys + qrcode).";
}
