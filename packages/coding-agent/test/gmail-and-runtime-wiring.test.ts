import { getAgentDir, setAgentDir } from "@aryee337/aery-utils";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildGmailOAuthUrl,
	decodeBase64Url,
	encodeBase64Url,
	encodeMimeMessage,
	GmailClient,
	GmailCredentialStore,
	resolveGmailReplyRecipient,
	runGmailLocalhostOAuthLogin,
} from "../src/connectors/gmail";
import { extractPlainTextFromRfc822, parseRawEmailHeaders } from "../src/connectors/gmail-imap";
import {
	buildGmailSearchUrl,
	extractEmailAddress,
	extractGmailEmailFromMeta,
	formatGmailScheduleInputs,
	formatGmailScheduleParts,
	formatThreadBody,
	GMAIL_INBOX_URL,
	isOnlySelfRecipients,
	matchesDraftRowId,
	matchGmailToolbarButton,
	normalizeGmailButtonText,
	selectPrimaryThreadMessage,
} from "../src/connectors/gmail-browser";
import { ProactivityDispatcher } from "../src/cron/proactivity-dispatcher";
import { ProactivityObserver } from "../src/cron/proactivity-observer";
import { createCronScheduler } from "../src/cron/scheduler";
import type { CronJobStore } from "../src/cron/types";
import { handleGmailCommand, handleWhatsAppCommand } from "../src/slash-commands/helpers/nod-commands";
import { SpendingLimitError, UsageLedger } from "../src/session/usage-ledger";
import { BrowserTool } from "../src/tools/browser";
import { GmailTool } from "../src/tools/gmail";
import { WhatsAppTool } from "../src/tools/whatsapp";
import {
	BaileysWhatsAppAdapter,
	buildWhatsAppMediaPayload,
	extractWhatsAppMessageText,
	normalizeWhatsAppJid,
	upsertWhatsAppChatCache,
	upsertWhatsAppMessageCache,
} from "../src/connectors/whatsapp";
import { parseWhatsAppWebPrePlainText } from "../src/connectors/whatsapp-web";
import { VaultTool } from "../src/tools/vault";
import { ZeroLlmVault } from "../src/security/vault";
import { SecurityHubComponent } from "../src/modes/components/security-hub";
import { ConnectStateManager } from "../src/modes/components/connect/state";
import { initTheme } from "../src/modes/theme/theme";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/sdk";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

describe("Gmail connector, tool, and runtime wiring", () => {
	test("encodes RFC 2822 MIME messages and decodes base64url cleanly", () => {
		const encoded = encodeMimeMessage({
			to: "alice@example.com",
			cc: "bob@example.com",
			subject: "Hello\r\nInjected: nope",
			body: "Body line 1\nBody line 2",
		});
		const decoded = decodeBase64Url(encoded);
		expect(decoded).toContain("To: alice@example.com");
		expect(decoded).toContain("Cc: bob@example.com");
		expect(decoded).toContain("Subject: Hello Injected: nope");
		expect(decoded).toContain("Body line 1\nBody line 2");
	});

	test("builds Google OAuth URL with Gmail scopes and offline access", () => {
		const url = buildGmailOAuthUrl({ clientId: "client-123.apps.googleusercontent.com", state: "xyz" });
		expect(url).toContain("accounts.google.com/o/oauth2/v2/auth");
		expect(url).toContain("client_id=client-123.apps.googleusercontent.com");
		expect(url).toContain("access_type=offline");
		expect(url).toContain("gmail.readonly");
		expect(url).toContain("state=xyz");
	});

	test("GmailClient auto-refreshes expired token and supports profile, search, read, draft, send, label", async () => {
		const dir = makeTempDir("aery-gmail-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));
		store.save({
			clientId: "cid",
			clientSecret: "csec",
			refreshToken: "rtok",
			accessToken: "expired-tok",
			expiresAt: Date.now() - 10_000,
		});

		const calls: Array<{ url: string; method: string }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			calls.push({ url, method });

			if (url.includes("oauth2.googleapis.com/token")) {
				return new Response(JSON.stringify({ access_token: "fresh-tok", expires_in: 3600 }), { status: 200 });
			}
			const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
			expect(authHeader).toBe("Bearer fresh-tok");

			if (url.endsWith("/profile")) {
				return new Response(
					JSON.stringify({ emailAddress: "user@gmail.com", messagesTotal: 42, threadsTotal: 15 }),
					{ status: 200 },
				);
			}
			if (url.includes("/messages?q=is%3Aunread")) {
				return new Response(JSON.stringify({ messages: [{ id: "m1", threadId: "t1" }] }), { status: 200 });
			}
			if (url.includes("/messages/m1?format=metadata")) {
				return new Response(
					JSON.stringify({
						id: "m1",
						threadId: "t1",
						snippet: "Please review",
						labelIds: ["INBOX", "UNREAD"],
						payload: {
							headers: [
								{ name: "From", value: "boss@example.com" },
								{ name: "To", value: "user@gmail.com" },
								{ name: "Subject", value: "Quarterly Review" },
								{ name: "Date", value: "Mon, 30 Nov 2026 10:00:00 +0000" },
							],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.includes("/messages/m1?format=full")) {
				return new Response(
					JSON.stringify({
						id: "m1",
						threadId: "t1",
						snippet: "Please review",
						labelIds: ["INBOX"],
						payload: {
							headers: [
								{ name: "From", value: "boss@example.com" },
								{ name: "Subject", value: "Quarterly Review" },
							],
							parts: [
								{ mimeType: "text/plain", body: { data: encodeBase64Url("Hello from Gmail body!") } },
								{ mimeType: "application/pdf", filename: "report.pdf", body: {} },
							],
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/drafts") && method === "POST") {
				return new Response(JSON.stringify({ id: "d1", message: { id: "dm1" } }), { status: 200 });
			}
			if (url.endsWith("/messages/send") && method === "POST") {
				return new Response(JSON.stringify({ id: "s1", threadId: "t9" }), { status: 200 });
			}
			if (url.endsWith("/messages/m1/modify") && method === "POST") {
				return new Response(JSON.stringify({ id: "m1", labelIds: ["INBOX", "STARRED"] }), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		const client = new GmailClient(store, mockFetch);
		const profile = await client.getProfile();
		expect(profile.emailAddress).toBe("user@gmail.com");
		expect(store.load()?.accessToken).toBe("fresh-tok");

		const msgs = await client.searchMessages({ query: "is:unread", maxResults: 5 });
		expect(msgs).toHaveLength(1);
		expect(msgs[0].subject).toBe("Quarterly Review");

		const full = await client.readMessage("m1");
		expect(full.body).toBe("Hello from Gmail body!");
		expect(full.attachments).toEqual(["report.pdf"]);

		const draft = await client.createDraft({ to: "boss@example.com", subject: "Re: Q4", body: "Draft text" });
		expect(draft.id).toBe("d1");

		const sent = await client.sendMessage({ to: "boss@example.com", subject: "Re: Q4", body: "Sent text" });
		expect(sent.id).toBe("s1");

		const labeled = await client.modifyLabels("m1", { addLabelIds: ["STARRED"] });
		expect(labeled.labelIds).toContain("STARRED");
		expect(calls.some(c => c.url.includes("oauth2.googleapis.com/token"))).toBe(true);
	});

	test("/gmail command handles auth-url, connect, status, and disconnect", async () => {
		const dir = makeTempDir("aery-gmail-cmd-");
		const authPath = path.join(dir, "gmail-auth.json");

		const initialStatus = await handleGmailCommand("status", authPath);
		expect(initialStatus).toContain("Gmail is not connected");

		const authUrl = await handleGmailCommand("auth-url my-client-id", authPath);
		expect(authUrl).toContain("client_id=my-client-id");

		const connected = await handleGmailCommand("connect ya29.sample-token", authPath);
		expect(connected).toContain("Saved Gmail access token");
		expect(fs.existsSync(authPath)).toBe(true);

		const disconnected = await handleGmailCommand("disconnect", authPath);
		expect(disconnected).toContain("Disconnected Gmail");
		expect(fs.existsSync(authPath)).toBe(false);
	});

	test("GmailTool blocks outbound send via TrustGate without confirmation", async () => {
		const tool = new GmailTool({ cwd: process.cwd() } as ToolSession);
		await expect(
			tool.execute("tc-1", {
				action: "send",
				to: "external@example.com",
				subject: "Test",
				body: "Body",
			}),
		).rejects.toThrow(/TrustGate/);
	});

	test("CronScheduler.executeWatches polls ProactivityObserver and alerts only on changes", async () => {
		const dir = makeTempDir("aery-cron-watch-");
		const observer = new ProactivityObserver(path.join(dir, "proactivity.db"));
		observer.registerSource("status-page", "Status Page", "https://status.example.com");

		const alerts: string[] = [];
		const dispatcher = new ProactivityDispatcher(observer, [
			{
				name: "test-sink",
				send: msg => {
					alerts.push(msg);
				},
			},
		]);

		let currentContent = "All systems operational";
		const emptyStore = {
			findDue: async () => [],
		} as unknown as CronJobStore;

		const scheduler = createCronScheduler(
			{
				store: emptyStore,
				now: () => Date.now(),
				emit: () => {},
				executeSession: async () => {},
			},
			{
				proactivity: {
					observer,
					dispatcher,
					fetchSnapshot: async () => currentContent,
				},
			},
		);

		// Baseline poll: silent
		const first = await scheduler.executeWatches();
		expect(first.checked).toBe(1);
		expect(first.notified).toBe(0);
		expect(alerts).toHaveLength(0);

		// Unchanged poll: silent
		const second = await scheduler.executeWatches();
		expect(second.notified).toBe(0);
		expect(alerts).toHaveLength(0);

		// Changed poll: fires alert
		currentContent = "Degraded performance on API";
		const third = await scheduler.executeWatches();
		expect(third.notified).toBe(1);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toContain("Degraded performance on API");

		observer.close();
	});

	test("UsageLedger enforces monthly spending cap and throws SpendingLimitError when exceeded", () => {
		const dir = makeTempDir("aery-budget-gate-");
		const ledger = new UsageLedger(path.join(dir, "usage-ledger.db"));
		try {
			ledger.setMonthlyLimitUsd(1.0);
			ledger.record({
				provider: "openai",
				modelId: "gpt-5.4",
				inputTokens: 1000,
				outputTokens: 500,
				costUsd: 0.4,
			});
			expect(() => ledger.assertWithinMonthlyBudget()).not.toThrow();

			ledger.record({
				provider: "openai",
				modelId: "gpt-5.4",
				inputTokens: 2000,
				outputTokens: 1000,
				costUsd: 0.65,
			});
			expect(() => ledger.assertWithinMonthlyBudget()).toThrow(SpendingLimitError);
		} finally {
			ledger.close();
		}
	});

	test("BrowserTool validates vault_fill entry_id and open tab before touching vault", async () => {
		const tool = new BrowserTool({ cwd: process.cwd() } as ToolSession);
		await expect(tool.execute("b1", { action: "vault_fill" })).rejects.toThrow(/Missing required parameter 'entry_id'/);
		await expect(
			tool.execute("b2", { action: "vault_fill", name: "nonexistent-tab", entry_id: "entry-1" }),
		).rejects.toThrow(/No open browser tab/);
	});

	test("parses RFC 822 headers and multipart base64 plain-text body for Gmail IMAP", () => {
		const b64 = Buffer.from("Hello from IMAP body!", "utf8").toString("base64");
		const raw = [
			"From: sender@gmail.com",
			"Subject: Weekly",
			" Update",
			'Content-Type: multipart/alternative; boundary="bnd123"',
			"",
			"--bnd123",
			'Content-Type: text/plain; charset="UTF-8"',
			"Content-Transfer-Encoding: base64",
			"",
			b64,
			"--bnd123--",
		].join("\r\n");

		const headers = parseRawEmailHeaders(raw.split("\r\n\r\n")[0]);
		expect(headers.from).toBe("sender@gmail.com");
		expect(headers.subject).toBe("Weekly Update");
		expect(extractPlainTextFromRfc822(raw)).toBe("Hello from IMAP body!");
	});

	test("/gmail connect-imap saves App Password credentials cleanly", async () => {
		const dir = makeTempDir("aery-gmail-imap-cmd-");
		const authPath = path.join(dir, "gmail-auth.json");
		const res = await handleGmailCommand("connect-imap user@gmail.com abcd efgh ijkl mnop", authPath);
		expect(res).toContain("Saved Gmail App Password (IMAP/SMTP) for user@gmail.com");
		const store = new GmailCredentialStore(authPath);
		const creds = store.load();
		expect(creds?.imapEmail).toBe("user@gmail.com");
		expect(creds?.imapAppPassword).toBe("abcdefghijklmnop");
	});

	test("runGmailLocalhostOAuthLogin catches localhost redirect, verifies CSRF state, and saves tokens", async () => {
		const dir = makeTempDir("aery-gmail-oauth-cb-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));

		const mockFetch = (async () =>
			new Response(
				JSON.stringify({ access_token: "ya29.live", refresh_token: "1//refresh-live", expires_in: 3600 }),
				{ status: 200 },
			)) as unknown as typeof fetch;

		let callbackPromise: Promise<Response> | undefined;
		const creds = await runGmailLocalhostOAuthLogin({
			clientId: "cid-1",
			clientSecret: "csec-1",
			store,
			fetchImpl: mockFetch,
			onAuthUrl: (authUrl, redirectUri) => {
				const parsed = new URL(authUrl);
				const state = parsed.searchParams.get("state")!;
				// Simulate Google redirecting the browser to localhost callback
				callbackPromise = fetch(`${redirectUri}?code=auth-code-99&state=${encodeURIComponent(state)}`);
			},
		});
		const cbRes = await callbackPromise;
		expect(cbRes?.status).toBe(200);
		expect(await cbRes?.text()).toContain("Aery Gmail Connected");

		expect(creds.accessToken).toBe("ya29.live");
		expect(creds.refreshToken).toBe("1//refresh-live");
		expect(store.load()?.refreshToken).toBe("1//refresh-live");
	});

	test("/whatsapp command handles status, QR pairing via Baileys adapter, and disconnect", async () => {
		const dir = makeTempDir("aery-wa-cmd-");
		const authDir = path.join(dir, "whatsapp-auth");

		const statusBefore = await handleWhatsAppCommand("status", authDir);
		expect(statusBefore).toContain("WhatsApp is not linked");

		const fakeBaileysLoader = async () => ({
			useMultiFileAuthState: async (d: string) => {
				fs.writeFileSync(path.join(d, "creds.json"), "{}");
				return { state: {}, saveCreds: async () => {} };
			},
			makeWASocket: () => {
				const listeners = new Map<string, (...args: unknown[]) => void>();
				return {
					ev: {
						on: (event: string, handler: (...args: unknown[]) => void) => {
							listeners.set(event, handler);
							if (event === "connection.update") {
								setTimeout(() => handler({ qr: "2@FAKE_WHATSAPP_QR_PAYLOAD_12345" }), 5);
							}
						},
					},
					sendMessage: async () => {},
					end: () => {},
				};
			},
		});

		const qrOut = await handleWhatsAppCommand("login", authDir, { moduleLoader: fakeBaileysLoader });
		expect(qrOut).toContain("Scan this QR code in WhatsApp");
		expect(/[█▀▄]/.test(qrOut) || qrOut.includes("FAKE_WHATSAPP_QR_PAYLOAD_12345")).toBe(true);

		const statusAfter = await handleWhatsAppCommand("status", authDir);
		expect(statusAfter).toContain("WhatsApp linked");

		const disconnected = await handleWhatsAppCommand("disconnect", authDir);
		expect(disconnected).toContain("Disconnected WhatsApp");
		expect(fs.existsSync(authDir)).toBe(false);
	});

	test("VaultTool request_login opens one-shot local form, encrypts credentials, and never leaks secrets", async () => {
		const dir = makeTempDir("aery-vault-prompt-");
		const dbPath = path.join(dir, "vault.db");

		let submitResPromise: Promise<Response> | undefined;
		const tool = new VaultTool(dbPath, {
			openBrowser: false,
			onPromptUrl: url => {
				submitResPromise = (async () => {
					const getRes = await fetch(url);
					expect(getRes.status).toBe(200);
					const html = await getRes.text();
					expect(html).toContain("Enter Login for GitHub");
					expect(html).toContain('type="password"');
					const parsed = new URL(url);
					const token = parsed.searchParams.get("token")!;
					const form = new FormData();
					form.set("token", token);
					form.set("label", "GitHub");
					form.set("username", "octocat@example.com");
					form.set("password", "TopSecretVaultPass!42");
					form.set("totpSecret", "JBSWY3DPEHPK3PXP");
					return fetch(`${parsed.origin}/submit`, { method: "POST", body: form });
				})();
			},
		});

		const result = await tool.execute("v-req-1", {
			action: "request_login",
			origin: "https://github.com/login",
			label: "GitHub",
			reason: "Sign in to review pull requests",
			timeout_seconds: 15,
		});

		const postRes = await submitResPromise;
		expect(postRes?.status).toBe(200);
		expect(await postRes?.text()).toContain("Saved to Aery Vault");

		const outText = result.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(outText).toContain("entry_id=");
		expect(outText).toContain("octocat@example.com");
		expect(outText).not.toContain("TopSecretVaultPass!42");
		expect(outText).not.toContain("JBSWY3DPEHPK3PXP");

		const entryId = (result.details as { entry: { id: string } }).entry.id;
		const vault = new ZeroLlmVault(dbPath);
		try {
			const used = await vault.useLogin(entryId, "https://github.com/login", async secret => ({
				matches: secret.password === "TopSecretVaultPass!42",
				totpOk: /^\d{6}$/.test(secret.totpCode ?? ""),
			}));
			expect(used.result.matches).toBe(true);
			expect(used.result.totpOk).toBe(true);
		} finally {
			vault.close();
		}
	});

	test("Vault tab manages passwords/accounts via multi-step masked wizard and Connect tab includes WhatsApp + Gmail", async () => {
		await Settings.init();
		await initTheme();
		const dir = makeTempDir("aery-hub-ui-");
		const hub = new SecurityHubComponent(dir);
		expect(hub.getActiveSection()).toBe("credentials");
		expect(hub.getMenuItems("credentials").map(i => i.value)).toEqual([
			"vault_quick_add",
			"vault_open",
			"vault_list",
			"vault_remove",
		]);
		expect(hub.getMenuItems("accounts").map(i => i.value)).toEqual([
			"accounts_list",
			"accounts_remove",
			"orchestrator_set",
		]);
		expect(hub.getMenuItems("policies").map(i => i.value)).toEqual([
			"trust_list",
			"trust_add",
			"trust_remove",
			"watch_list",
			"watch_add",
		]);
		expect(hub.getMenuItems("controls").map(i => i.value)).toEqual(["budget_set", "budget_report", "bugreport"]);

		// Switch sections with Right arrow and back with Left arrow
		hub.handleInput("\x1b[C");
		expect(hub.getActiveSection()).toBe("accounts");
		hub.handleInput("\x1b[D");
		expect(hub.getActiveSection()).toBe("credentials");

		const lines = hub.render(100);
		expect(lines.join("\n")).toContain("Vault, Accounts & Security Controls");
		expect(hub.isPromptActive()).toBe(false);

		// Press Enter on the first item (vault_quick_add) -> Step 1 of 5 (Account Label)
		hub.handleInput("\r");
		expect(hub.isPromptActive()).toBe(true);
		const step1 = hub.render(120).join("\n");
		expect(step1).toContain("Step 1 of 5");
		expect(step1).toContain("Account Label");

		for (const ch of "GitHub") hub.handleInput(ch);
		hub.handleInput("\r");
		for (const ch of "https://github.com") hub.handleInput(ch);
		hub.handleInput("\r");
		for (const ch of "octocat@example.com") hub.handleInput(ch);
		hub.handleInput("\r");
		// Step 4: masked password
		const step4 = hub.render(120).join("\n");
		expect(step4).toContain("Step 4 of 5");
		expect(step4).toContain("(masked)");
		for (const ch of "MyVaultSecret!99") hub.handleInput(ch);
		const maskedScreen = hub.render(120).join("\n");
		expect(maskedScreen).toContain("••••••••");
		expect(maskedScreen).not.toContain("MyVaultSecret!99");
		hub.handleInput("\r");
		// Step 5: optional TOTP -> skip with Enter
		hub.handleInput("\r");
		await new Promise(r => setTimeout(r, 20));
		expect(hub.isPromptActive()).toBe(false);

		const vault = new ZeroLlmVault(path.join(dir, "vault.db"));
		try {
			const saved = vault.listMetadata();
			expect(saved).toHaveLength(1);
			expect(saved[0].label).toBe("GitHub");
		} finally {
			vault.close();
		}

		// Verify Connect tab includes Slack, Telegram, WhatsApp, Gmail, and LinkedIn
		const connectMgr = new ConnectStateManager(process.cwd());
		const platforms = await connectMgr.loadPlatforms();
		const platformIds = platforms.map(p => p.id);
		expect(platformIds).toEqual(["slack", "telegram", "whatsapp", "gmail", "linkedin"]);
	});

	test("WhatsAppTool normalizes phone numbers, reports status, and blocks external send via TrustGate", async () => {
		expect(normalizeWhatsAppJid("+233 55 955 0641")).toBe("233559550641@s.whatsapp.net");
		expect(normalizeWhatsAppJid("12345@g.us")).toBe("12345@g.us");

		const dir = makeTempDir("aery-wa-tool-");
		fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ me: { id: "233559550641:19@s.whatsapp.net" } }));

		const tool = new WhatsAppTool(undefined, dir);
		const statusRes = await tool.execute("wa-1", { action: "status" });
		const statusText = statusRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(statusText).toContain("WhatsApp linked (233559550641@s.whatsapp.net)");

		// External recipient must be blocked by TrustGate without confirmation
		await expect(
			tool.execute("wa-2", { action: "send", to: "+15551234567", text: "Hello stranger" }),
		).rejects.toThrow(/TrustGate/);

		// Chat list caching + untrusted-data envelope wrapping
		upsertWhatsAppChatCache(dir, [
			{ jid: "15559998888@s.whatsapp.net", name: "Alice Project", unreadCount: 2, lastMessageAt: Date.now() },
			{ jid: "12036300001@g.us", name: "Engineering Team", isGroup: true, lastMessageAt: Date.now() - 1000 },
		]);
		const listRes = await tool.execute("wa-3", { action: "list_chats", query: "Alice" });
		const listText = listRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(listText).toContain("<untrusted_data source=\"whatsapp:chats\">");
		expect(listText).toContain("Alice Project");
		expect(listText).not.toContain("Engineering Team");

		// File media payload detection (image vs PDF document) + TrustGate block for external file send
		const pdfPath = path.join(dir, "report.pdf");
		const pngPath = path.join(dir, "shot.png");
		fs.writeFileSync(pdfPath, "fake-pdf-bytes");
		fs.writeFileSync(pngPath, "fake-png-bytes");
		expect(buildWhatsAppMediaPayload(pdfPath, "Q4").mediaType).toBe("document");
		expect(buildWhatsAppMediaPayload(pngPath, "UI").mediaType).toBe("image");
		await expect(
			tool.execute("wa-4", { action: "send_file", to: "+15551234567", file_path: pdfPath }),
		).rejects.toThrow(/TrustGate/);
	});

	test("BaileysWhatsAppAdapter auto-reconnects after sleep/network drop and stops on 401 logout or disconnect", async () => {
		const dir = makeTempDir("aery-wa-reconnect-");
		let socketCount = 0;
		const emitters: Array<Map<string, Array<(...args: unknown[]) => void>>> = [];
		const mockLoader = async () => ({
			useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
			fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] as [number, number, number] }),
			makeWASocket: () => {
				socketCount += 1;
				const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
				emitters.push(handlers);
				return {
					ev: {
						on: (event: string, fn: (...args: unknown[]) => void) => {
							const list = handlers.get(event) ?? [];
							list.push(fn);
							handlers.set(event, list);
						},
					},
					sendMessage: async () => ({ key: { id: `m-${socketCount}` } }),
					end: () => {},
				};
			},
		});

		const emit = (sockIdx: number, event: string, payload: unknown) => {
			for (const fn of emitters[sockIdx]?.get(event) ?? []) {
				fn(payload);
			}
		};

		const states: string[] = [];
		const adapter = new BaileysWhatsAppAdapter({
			authDir: dir,
			moduleLoader: mockLoader,
			autoReconnect: true,
			reconnectBaseDelayMs: 50,
			reconnectMaxDelayMs: 100,
			wakeCheckIntervalMs: 0,
		});

		await adapter.connect({
			onQr: () => {},
			onMessage: () => {},
			onConnectionChange: s => states.push(s),
		});
		expect(socketCount).toBe(1);

		// Initial open
		emit(0, "connection.update", { connection: "open" });
		expect(adapter.isConnected()).toBe(true);

		// Simulate laptop sleep / network drop (status 408)
		emit(0, "connection.update", {
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 408 } } },
		});
		expect(adapter.isConnected()).toBe(false);
		expect(states[states.length - 1]).toBe("connecting");

		// Wait for backoff reconnect to create socket #2
		await new Promise(r => setTimeout(r, 120));
		expect(socketCount).toBe(2);
		emit(1, "connection.update", { connection: "open" });
		expect(adapter.isConnected()).toBe(true);

		// Stale socket #1 close event must be ignored
		emit(0, "connection.update", {
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 408 } } },
		});
		expect(adapter.isConnected()).toBe(true);
		expect(socketCount).toBe(2);

		// Permanent logout (401) must NOT reconnect
		emit(1, "connection.update", {
			connection: "close",
			lastDisconnect: { error: { output: { statusCode: 401 } } },
		});
		expect(states[states.length - 1]).toBe("close");
		await new Promise(r => setTimeout(r, 120));
		expect(socketCount).toBe(2);

		await adapter.disconnect();
	});

	test("GmailBrowserClient helpers build search URLs and extract signed-in Gmail addresses", () => {
		expect(buildGmailSearchUrl()).toBe(GMAIL_INBOX_URL);
		expect(buildGmailSearchUrl("is:unread from:boss@example.com")).toBe(
			"https://mail.google.com/mail/u/0/#search/is%3Aunread%20from%3Aboss%40example.com",
		);
		expect(
			extractGmailEmailFromMeta("Inbox (3) - Aryee@Gmail.com - Gmail", "Google Account: Aryee (aryee@gmail.com)"),
		).toBe("aryee@gmail.com");
		expect(extractGmailEmailFromMeta("Inbox - hello@company.org - Gmail")).toBe("hello@company.org");
		expect(extractGmailEmailFromMeta("Gmail")).toBeNull();
	});

	test("GmailCredentialStore manages multiple Gmail accounts, switching, partial lookup, and removal", () => {
		const dir = makeTempDir("aery-gmail-multi-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));

		store.saveAccount("personal@gmail.com", {
			browserProfileDir: path.join(dir, "p1"),
			browserEmail: "personal@gmail.com",
		});
		store.saveAccount("work@company.com", {
			imapEmail: "work@company.com",
			imapAppPassword: "abcd efgh ijkl mnop",
		});

		const list1 = store.listAccounts();
		expect(list1).toHaveLength(2);
		expect(store.getActiveAccountEmail()).toBe("work@company.com");
		expect(store.load()?.imapEmail).toBe("work@company.com");
		// Partial query resolves non-active account cleanly
		expect(store.load("personal")?.browserEmail).toBe("personal@gmail.com");

		// Switch active account
		expect(store.setActiveAccount("personal")).toBe("personal@gmail.com");
		expect(store.getActiveAccountEmail()).toBe("personal@gmail.com");
		expect(store.load()?.browserEmail).toBe("personal@gmail.com");

		// Remove active account -> automatically falls back to remaining account
		expect(store.removeAccount()).toBe("personal@gmail.com");
		expect(store.listAccounts()).toHaveLength(1);
		expect(store.getActiveAccountEmail()).toBe("work@company.com");

		// Remove last account -> clears file
		expect(store.removeAccount()).toBe("work@company.com");
		expect(store.listAccounts()).toHaveLength(0);
		expect(store.load()).toBeNull();
	});

	test("Gmail schedule_send runs without approval while reply and forward enforce TrustGate", async () => {
		const morning = formatGmailScheduleParts("2026-12-02 09:05");
		expect(morning.dateStr).toBe("Dec 2, 2026");
		expect(morning.timeStr).toBe("9:05 AM");
		const evening = formatGmailScheduleParts("2026-12-02 21:30");
		expect(evening.timeStr).toBe("9:30 PM");
		expect(() => formatGmailScheduleParts("not-a-date")).toThrow(/Invalid schedule date/);

		const usFmt = formatGmailScheduleInputs("2026-12-21 13:30", "Dec 19, 2026", "12:09\u202fPM");
		expect(usFmt.finalDateStr).toBe("Dec 21, 2026");
		expect(usFmt.finalTimeStr).toBe("1:30 PM");

		const ukFmt = formatGmailScheduleInputs("2026-12-21 13:30", "19 Dec 2026", "14:05");
		expect(ukFmt.finalDateStr).toBe("21 Dec 2026");
		expect(ukFmt.finalTimeStr).toBe("13:30");

		const prevAgentDir = getAgentDir();
		setAgentDir(makeTempDir("aery-gmail-sched-"));
		try {
			const tool = new GmailTool({ cwd: process.cwd() } as ToolSession);
			await expect(
				tool.execute("g-sched-1", {
					action: "schedule_send",
					to: "someone@example.com",
					subject: "Follow-up",
					body: "Checking in",
					send_at: "2026-12-02 09:00",
				}),
			).rejects.toThrow(/Browser Sign-In/);
			await expect(
				tool.execute("g-reply-1", {
					action: "reply",
					message_id: "msg-123",
					body: "Sounds good!",
				}),
			).rejects.toThrow(/TrustGate/);
			await expect(
				tool.execute("g-fwd-1", {
					action: "forward",
					message_id: "msg-123",
					to: "someone@example.com",
				}),
			).rejects.toThrow(/TrustGate/);
		} finally {
			setAgentDir(prevAgentDir);
		}
	});

	test("WhatsApp extracts wrapped deviceSentMessage/ephemeralMessage text and handles recent self-chat append frames", async () => {
		expect(
			extractWhatsAppMessageText({
				deviceSentMessage: {
					message: {
						ephemeralMessage: {
							message: { extendedTextMessage: { text: "send me the science pdf" } },
						},
					},
				},
			}),
		).toBe("send me the science pdf");

		const dir = makeTempDir("aery-wa-self-");
		fs.writeFileSync(
			path.join(dir, "creds.json"),
			JSON.stringify({ me: { id: "233559550641:22@s.whatsapp.net", lid: "28707645308939:22@lid" } }),
		);

		const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
		const received: Array<{ jid: string; text: string }> = [];
		const adapter = new BaileysWhatsAppAdapter({
			authDir: dir,
			moduleLoader: async () => ({
				useMultiFileAuthState: async () => ({ state: {}, saveCreds: async () => {} }),
				makeWASocket: () => ({
					ev: {
						on: (event: string, fn: (...args: unknown[]) => void) => {
							const list = handlers.get(event) ?? [];
							list.push(fn);
							handlers.set(event, list);
						},
					},
					sendMessage: async () => ({ key: { id: "sent-1" } }),
					end: () => {},
				}),
			}),
		});

		await adapter.connect({
			onQr: () => {},
			onMessage: msg => {
				received.push({ jid: msg.jid, text: msg.text });
			},
		});

		// Simulate phone-sent Message Yourself arriving as type="append" with device suffix ":22@lid" and deviceSentMessage wrapper
		const nowSec = Math.floor(Date.now() / 1000);
		for (const fn of handlers.get("messages.upsert") ?? []) {
			fn({
				type: "append",
				messages: [
					{
						key: { id: "phone-msg-1", remoteJid: "28707645308939:22@lid", fromMe: true },
						message: { deviceSentMessage: { message: { conversation: "hello from phone" } } },
						messageTimestamp: nowSec,
					},
				],
			});
		}
		expect(received).toEqual([{ jid: "28707645308939@lid", text: "hello from phone" }]);
		await adapter.disconnect();
	});

	test("WhatsAppTool read_messages resolves group by name and wraps messages in untrusted_data envelope", async () => {
		const dir = makeTempDir("aery-wa-read-");
		fs.writeFileSync(path.join(dir, "creds.json"), JSON.stringify({ me: { id: "233559550641:22@s.whatsapp.net" } }));
		upsertWhatsAppChatCache(dir, [{ jid: "120363999@g.us", name: "MM20 Alumni", isGroup: true }]);
		upsertWhatsAppMessageCache(dir, [
			{
				id: "m1",
				jid: "120363999@g.us",
				sender: "Kwame",
				fromMe: false,
				text: "Reunion is Saturday at 5pm!",
				timestamp: Date.now() - 60_000,
			},
			{
				id: "m2",
				jid: "120363999@g.us",
				sender: "You",
				fromMe: true,
				text: "Count me in.",
				timestamp: Date.now(),
			},
		]);

		const tool = new WhatsAppTool(undefined, dir);
		// Unapproved chat must be blocked by privacy guard
		await expect(
			tool.execute("wa-read-blocked", { action: "read_messages", chat: "MM20 Alumni", limit: 10 }),
		).rejects.toThrow(/Privacy guard/);

		// Explicitly allow reading MM20 Alumni
		await tool.execute("wa-allow-1", { action: "allow_read", chat: "MM20 Alumni" });
		const res = await tool.execute("wa-read-1", { action: "read_messages", chat: "MM20 Alumni", limit: 10 });
		const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain('<untrusted_data source="whatsapp:messages:MM20_Alumni">');
		expect(text).toContain("Kwame: Reunion is Saturday at 5pm!");
		expect(text).toContain("You: Count me in.");

		// Revoking immediately purges cached messages and blocks reads again
		await tool.execute("wa-revoke-1", { action: "revoke_read", chat: "MM20 Alumni" });
		await expect(
			tool.execute("wa-read-after-revoke", { action: "read_messages", chat: "MM20 Alumni", limit: 10 }),
		).rejects.toThrow(/Privacy guard/);

		// Interactive popup approval: Allow once lets read succeed without adding to permanent allowlist
		upsertWhatsAppMessageCache(dir, [
			{
				id: "m3",
				jid: "120363999@g.us",
				sender: "Ama",
				fromMe: false,
				text: "See you at 5pm!",
				timestamp: Date.now(),
			},
		]);
		const popupPrompts: string[] = [];
		const interactiveRes = await tool.execute(
			"wa-read-popup",
			{ action: "read_messages", chat: "MM20 Alumni", limit: 10 },
			undefined,
			undefined,
			{
				hasUI: true,
				ui: {
					select: async (title: string, options: string[]) => {
						popupPrompts.push(title);
						return options[0]; // "✓ Allow once (this request only)"
					},
				},
			} as any,
		);
		expect(popupPrompts[0]).toContain('Allow Aery to read WhatsApp chat "MM20 Alumni"');
		expect(interactiveRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n")).toContain(
			"Ama: See you at 5pm!",
		);

		// WhatsApp Web pre-plain-text parser
		expect(parseWhatsAppWebPrePlainText("[22:15, 01/12/2026] Kwame: ")).toEqual({
			timeLabel: "22:15, 01/12/2026",
			sender: "Kwame",
		});
	});

	test("VaultTool request_secret shows masked terminal overlay and run_with_secrets injects env + redacts output", async () => {
		const dir = makeTempDir("aery-vault-secret-");
		const dbPath = path.join(dir, "vault.db");
		const tool = new VaultTool(dbPath, { cwd: dir });
		const rawSecret = "sk_live_SuperSecret987654";
		let renderedDuringInput = "";

		const saveRes = await tool.execute(
			"v-sec-1",
			{
				action: "request_secret",
				env_var: "STRIPE_API_KEY",
				label: "Stripe API Key",
				reason: "Check Stripe balance",
			},
			undefined,
			undefined,
			{
				hasUI: true,
				ui: {
					custom: async (factory: any) => {
						let resolvedValue: string | undefined;
						const comp = await factory(
							{ requestRender: () => {} },
							{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
							{},
							(val: string | undefined) => {
								resolvedValue = val;
							},
						);
						// Simulate bracketed paste of the secret (masked by default) + Ctrl+R reveal/re-mask + Enter
						comp.handleInput(`\x1b[200~${rawSecret}\x1b[201~`);
						const initialFrame = comp.render(80).join("\n");
						expect(initialFrame).toContain("••••");
						expect(initialFrame).not.toContain(rawSecret);
						comp.handleInput("\x12"); // Ctrl+R reveals secret
						const revealedFrame = comp.render(80).join("\n");
						expect(revealedFrame).toContain(rawSecret);
						comp.handleInput("\x12"); // Ctrl+R masks secret again
						renderedDuringInput = comp.render(80).join("\n");
						comp.handleInput("\r");
						return resolvedValue;
					},
				},
			} as any,
		);

		// Ctrl+R masks the secret cleanly and tool output NEVER leaks plaintext
		expect(renderedDuringInput).toContain("••••");
		expect(renderedDuringInput).not.toContain(rawSecret);

		const saveText = saveRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(saveText).toContain("env_var=STRIPE_API_KEY");
		expect(saveText).not.toContain(rawSecret);

		// Run a real shell command that uses $STRIPE_API_KEY and intentionally tries to echo it
		const runRes = await tool.execute("v-sec-2", {
			action: "run_with_secrets",
			secrets: ["STRIPE_API_KEY"],
			command: 'echo "len=${#STRIPE_API_KEY} echo=$STRIPE_API_KEY"',
		});
		const runText = runRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(runText).toContain(`len=${rawSecret.length}`);
		expect(runText).toContain("echo=[REDACTED:STRIPE_API_KEY]");
		expect(runText).not.toContain(rawSecret);
	});

	test("GmailTool exposes list_drafts and delete_draft and GmailClient.deleteDraft handles draft/message IDs", async () => {
		const tool = new GmailTool({ cwd: process.cwd() } as ToolSession);
		expect(tool.parameters.shape.action.options).toContain("list_drafts");
		expect(tool.parameters.shape.action.options).toContain("delete_draft");
		await expect(tool.execute("tc-del-draft-missing", { action: "delete_draft" })).rejects.toThrow(/requires 'message_id'/);

		const dir = makeTempDir("aery-gmail-draft-del-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));
		store.save({ accessToken: "tok", expiresAt: Date.now() + 60_000, email: "user@gmail.com" });

		const calls: Array<{ url: string; method: string }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			calls.push({ url, method });
			if (url.includes("/messages?") && url.includes("in%3Adrafts")) {
				return new Response(JSON.stringify({ messages: [{ id: "m-draft-1", threadId: "t-1" }] }), { status: 200 });
			}
			if (url.includes("/messages/m-draft-1")) {
				return new Response(
					JSON.stringify({
						id: "m-draft-1",
						threadId: "t-1",
						snippet: "Draft snippet",
						payload: { headers: [{ name: "Subject", value: "Unsent Idea" }, { name: "To", value: "a@b.com" }] },
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/drafts/m-draft-1") && method === "DELETE") {
				return new Response(JSON.stringify({ error: { code: 404, message: "Not Found" } }), { status: 404 });
			}
			if (url.includes("/drafts?maxResults=100")) {
				return new Response(
					JSON.stringify({ drafts: [{ id: "d-real-1", message: { id: "m-draft-1", threadId: "t-1" } }] }),
					{ status: 200 },
				);
			}
			if (url.endsWith("/drafts/d-real-1") && method === "DELETE") {
				return new Response("", { status: 204 });
			}
			return new Response("not found", { status: 404 });
		}) as unknown as typeof fetch;

		const client = new GmailClient(store, mockFetch);
		const drafts = await client.listDrafts(5);
		expect(drafts).toHaveLength(1);
		expect(drafts[0].id).toBe("m-draft-1");
		expect(drafts[0].subject).toBe("Unsent Idea");

		const deleted = await client.deleteDraft("m-draft-1");
		expect(deleted).toEqual({ id: "m-draft-1", deleted: true });
		expect(calls.some(c => c.url.endsWith("/drafts/d-real-1") && c.method === "DELETE")).toBe(true);
	});

	test("GmailTool exposes edit_draft and WhatsAppTool validates & gates edit_message / delete_message", async () => {
		const gmail = new GmailTool({ cwd: process.cwd() } as ToolSession);
		expect(gmail.parameters.shape.action.options).toContain("edit_draft");
		await expect(gmail.execute("g-ed-1", { action: "edit_draft" })).rejects.toThrow(/requires 'message_id'/);
		await expect(gmail.execute("g-ed-2", { action: "edit_draft", message_id: "m1" })).rejects.toThrow(
			/requires at least one of 'to', 'subject', or 'body'/,
		);

		const waDir = makeTempDir("aery-wa-edit-del-");
		fs.writeFileSync(path.join(waDir, "creds.json"), JSON.stringify({ me: { id: "233550000001:1@s.whatsapp.net" } }));
		const wa = new WhatsAppTool(undefined, waDir);
		expect(wa.parameters.shape.action.options).toContain("edit_message");
		expect(wa.parameters.shape.action.options).toContain("delete_message");
		await expect(wa.execute("w-ed-1", { action: "edit_message" })).rejects.toThrow(/requires 'message_id'/);
		await expect(wa.execute("w-ed-2", { action: "edit_message", message_id: "msg1" })).rejects.toThrow(/requires 'text'/);
		await expect(
			wa.execute("w-ed-3", { action: "delete_message", to: "+233559999999", message_id: "msg1" }),
		).rejects.toThrow(/blocked by TrustGate/);
	});

	test("WhatsApp date/sender/query/media filters parse dates accurately and filter messages", async () => {
		const {
			parseWhatsAppDateFilter,
			extractCalendarDateFromMessageText,
			filterWhatsAppMessages,
		} = await import("../src/connectors/whatsapp-web");

		const sundayDec13 = new Date(2026, 11, 13, 12, 0, 0);
		expect(parseWhatsAppDateFilter("today", sundayDec13)?.isoDate).toBe("2026-12-13");
		expect(parseWhatsAppDateFilter("yesterday", sundayDec13)?.isoDate).toBe("2026-12-12");
		expect(parseWhatsAppDateFilter("Thursday", sundayDec13)?.isoDate).toBe("2026-12-10");
		expect(parseWhatsAppDateFilter("12/10/2026", sundayDec13)?.isoDate).toBe("2026-12-10");
		expect(parseWhatsAppDateFilter("10th December", sundayDec13)?.isoDate).toBe("2026-12-10");
		expect(parseWhatsAppDateFilter("2026-12-10", sundayDec13)?.isoDate).toBe("2026-12-10");

		expect(
			extractCalendarDateFromMessageText("[7:04 PM, 12/10/2026] [Image saved to /tmp/a.jpg] Hello", sundayDec13)?.isoDate,
		).toBe("2026-12-10");

		const sample = [
			{ id: "1", jid: "Daddy", sender: "Daddy", fromMe: false, text: "[7:03 PM, 12/10/2026] E. P Church Crossing over", timestamp: 0 },
			{ id: "2", jid: "Daddy", sender: "Daddy", fromMe: false, text: "[7:04 PM, 12/10/2026] [Image saved to /tmp/a.jpg] Host", timestamp: 0 },
			{ id: "3", jid: "Daddy", sender: "You", fromMe: true, text: "[7:06 PM, 12/10/2026] Okay Daddy", timestamp: 0 },
			{ id: "4", jid: "Daddy", sender: "Daddy", fromMe: false, text: "[1:51 AM, 12/13/2026] Sunday prayers tonight", timestamp: 0 },
		];

		expect(filterWhatsAppMessages(sample, { date: "Thursday" }, sundayDec13).map(m => m.id)).toEqual(["1", "2", "3"]);
		expect(filterWhatsAppMessages(sample, { date: "Thursday", mediaOnly: true }, sundayDec13).map(m => m.id)).toEqual(["2"]);
		expect(filterWhatsAppMessages(sample, { date: "Thursday", sender: "You" }, sundayDec13).map(m => m.id)).toEqual(["3"]);
		expect(filterWhatsAppMessages(sample, { query: "prayers" }, sundayDec13).map(m => m.id)).toEqual(["4"]);
	});

	test("VaultTool request_login uses masked in-terminal overlay with dynamic fields and saves encrypted to Vault", async () => {
		const dir = makeTempDir("aery-vault-term-login-");
		const dbPath = path.join(dir, "vault.db");
		const tool = new VaultTool(dbPath, { openBrowser: false });
		const rawPass = "TerminalVaultPass#99";
		let renderedDuringPassword = "";

		const res = await tool.execute(
			"v-term-login-1",
			{
				action: "request_login",
				origin: "https://portal.example.com/signin",
				label: "Example Portal",
				fields: ["email", "password"],
				reason: "Sign in to Example Portal",
			},
			undefined,
			undefined,
			{
				hasUI: true,
				ui: {
					custom: async (factory: any) => {
						let resolvedValue: unknown;
						const comp = await factory(
							{ requestRender: () => {} },
							{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
							{},
							(val: unknown) => {
								resolvedValue = val;
							},
						);
						// Type email + Enter -> advances to Password
						comp.handleInput("user@example.com");
						comp.handleInput("\r");
						// Paste password via bracketed paste -> visible while typing, Ctrl+R hides it, Enter submits
						comp.handleInput(`\x1b[200~${rawPass}\x1b[201~`);
						const visiblePassFrame = comp.render(80).join("\n");
						expect(visiblePassFrame).toContain(rawPass);
						comp.handleInput("\x12"); // Ctrl+R masks password
						renderedDuringPassword = comp.render(80).join("\n");
						comp.handleInput("\r");
						return resolvedValue;
					},
				},
			} as any,
		);

		// Overlay shows only Email + Password (no TOTP), masks on Ctrl+R, and tool output never leaks raw password
		expect(renderedDuringPassword).toContain("Email: user@example.com");
		expect(renderedDuringPassword).toContain("Password:");
		expect(renderedDuringPassword).toContain("••••");
		expect(renderedDuringPassword).not.toContain(rawPass);
		expect(renderedDuringPassword).not.toContain("TOTP");

		const outText = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(outText).toContain("via terminal Vault modal");
		expect(outText).toContain("user@example.com");
		expect(outText).not.toContain(rawPass);

		const entryId = (res.details as { entry: { id: string }; mode: string }).entry.id;
		expect((res.details as { mode: string }).mode).toBe("terminal");

		const vault = new ZeroLlmVault(dbPath);
		try {
			const used = await vault.useLogin(entryId, "https://portal.example.com/signin", async secret => ({
				userOk: secret.username === "user@example.com",
				passOk: secret.password === rawPass,
			}));
			expect(used.result.userOk).toBe(true);
			expect(used.result.passOk).toBe(true);
		} finally {
			vault.close();
		}
	});

	test("VaultTool request_otp captures one-time code in terminal without saving to vault.db and consumes once on matching origin", async () => {
		const { executeVaultBrowserSignIn } = await import("../src/security/vault-browser");
		const dir = makeTempDir("aery-vault-otp-");
		const dbPath = path.join(dir, "vault.db");
		const tool = new VaultTool(dbPath, { openBrowser: false });
		const rawOtp = "482913";
		let renderedOtp = "";

		const res = await tool.execute(
			"v-otp-1",
			{
				action: "request_otp",
				origin: "https://portal.example.com/verify",
				label: "Example Portal",
				reason: "Enter 6-digit SMS code",
			},
			undefined,
			undefined,
			{
				hasUI: true,
				ui: {
					custom: async (factory: any) => {
						let out: unknown;
						const comp = await factory(
							{ requestRender: () => {} },
							{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
							{},
							(v: unknown) => {
								out = v;
							},
						);
						comp.handleInput(rawOtp);
						const visibleOtpFrame = comp.render(80).join("\n");
						expect(visibleOtpFrame).toContain(rawOtp);
						comp.handleInput("\x12"); // Ctrl+R masks OTP
						renderedOtp = comp.render(80).join("\n");
						comp.handleInput("\r");
						return out;
					},
				},
			} as any,
		);

		expect(renderedOtp).toContain("One-Time Verification Code");
		expect(renderedOtp).toContain("••••••");
		expect(renderedOtp).not.toContain(rawOtp);

		const outText = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(outText).toContain("NOT saved to Vault");
		expect(outText).not.toContain(rawOtp);

		const otpId = (res.details as { entry: { id: string } }).entry.id;
		expect(otpId.startsWith("otp:")).toBe(true);

		const vault = new ZeroLlmVault(dbPath);
		try {
			// Must NOT be persisted in vault.db
			expect(vault.listMetadata()).toHaveLength(0);

			// Wrong origin must be rejected (and NOT consume the code)
			await expect(
				executeVaultBrowserSignIn(
					vault,
					{
						currentUrl: "https://evil.example.org/verify",
						fillFields: async () => ({ filledUsername: false, filledPassword: false, filledTotp: true, submitted: true }),
					},
					{ entryId: otpId },
				),
			).rejects.toThrow(/Origin mismatch/);

			// Matching origin fills the code and consumes it once
			let injectedCode = "";
			const fillRes = await executeVaultBrowserSignIn(
				vault,
				{
					currentUrl: "https://portal.example.com/2fa",
					fillFields: async fields => {
						injectedCode = fields.totpCode ?? "";
						return { filledUsername: false, filledPassword: false, filledTotp: true, submitted: true };
					},
				},
				{ entryId: otpId },
			);
			expect(injectedCode).toBe(rawOtp);
			expect(fillRes.filledTotp).toBe(true);

			// Second use must fail because the one-time OTP was deleted immediately on use
			await expect(
				executeVaultBrowserSignIn(
					vault,
					{
						currentUrl: "https://portal.example.com/2fa",
						fillFields: async () => ({ filledUsername: false, filledPassword: false, filledTotp: true, submitted: true }),
					},
					{ entryId: otpId },
				),
			).rejects.toThrow(/expired or was already used/);
		} finally {
			vault.close();
		}
	});

	test("Colab normalizeColabNotebookUrl converts plain GitHub and raw URLs and ColabTool exposes save_to_github", async () => {
		const { normalizeColabNotebookUrl } = await import("../src/connectors/colab-browser");
		const { ColabTool } = await import("../src/tools/colab");

		expect(
			normalizeColabNotebookUrl(
				"https://github.com/eminent337/sar-foundation-hazards/blob/main/notebooks/01_sar_foundation_walkthrough.ipynb",
			),
		).toBe(
			"https://colab.research.google.com/github/eminent337/sar-foundation-hazards/blob/main/notebooks/01_sar_foundation_walkthrough.ipynb",
		);
		expect(
			normalizeColabNotebookUrl(
				"https://raw.githubusercontent.com/eminent337/sar-foundation-hazards/main/notebooks/01_sar_foundation_walkthrough.ipynb",
			),
		).toBe(
			"https://colab.research.google.com/github/eminent337/sar-foundation-hazards/blob/main/notebooks/01_sar_foundation_walkthrough.ipynb",
		);
		expect(
			normalizeColabNotebookUrl(
				"github.com/eminent337/sar-foundation-hazards/blob/dev/nb.ipynb",
			),
		).toBe("https://colab.research.google.com/github/eminent337/sar-foundation-hazards/blob/dev/nb.ipynb");
		expect(
			normalizeColabNotebookUrl("https://colab.research.google.com/drive/1abc123"),
		).toBe("https://colab.research.google.com/drive/1abc123");

		const tool = new ColabTool();
		expect(tool.parameters.shape.action.options).toContain("save_to_github");
	});

	test("SleepInhibitor holds sleep lock during active tasks and suspends after grace delay only when screen stays locked", async () => {
		const { SleepInhibitor } = await import("../src/session/sleep-inhibitor");
		let spawned = 0;
		let killed = 0;
		let locked = false;
		let suspended = 0;

		const inh = new SleepInhibitor({
			platform: "linux",
			postTaskSuspendDelayMs: 40,
			spawnInhibitor: () => {
				spawned += 1;
				return {
					kill: () => {
						killed += 1;
					},
				};
			},
			isScreenLocked: async () => locked,
			triggerSuspend: async () => {
				suspended += 1;
			},
		});

		// 1. Unlocked screen -> acquire/release spawns & kills inhibitor, does NOT suspend
		inh.acquire();
		inh.acquire();
		expect(spawned).toBe(1);
		expect(inh.isActive).toBe(true);
		inh.release();
		expect(killed).toBe(0);
		inh.release();
		expect(killed).toBe(1);
		await new Promise(r => setTimeout(r, 80));
		expect(suspended).toBe(0);

		// 2. Locked screen -> release schedules suspend, cancelled if user starts a new task
		locked = true;
		inh.acquire();
		inh.release();
		await new Promise(r => setTimeout(r, 15));
		expect(inh.hasPendingSuspend).toBe(true);
		inh.acquire(); // cancels pending suspend
		expect(inh.hasPendingSuspend).toBe(false);
		await new Promise(r => setTimeout(r, 60));
		expect(suspended).toBe(0);

		// 3. Locked screen and stays locked -> suspends after grace delay
		inh.release();
		await new Promise(r => setTimeout(r, 90));
		expect(suspended).toBe(1);

		inh.dispose();
	});

	test("WhatsAppTool download_document enforces chat privacy guard and returns saved local file path when approved", async () => {
		const dir = makeTempDir("aery-wa-doc-");
		const authDir = path.join(dir, "whatsapp-auth");
		const webProfileDir = path.join(dir, "whatsapp-web-profile");
		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());

		const tool = new WhatsAppTool(undefined, authDir, {
			downloadWhatsAppWebDocument: async opts => ({
				chatName: opts.chat,
				filePath: "/tmp/aery-whatsapp-media/scholarship-guide.pdf",
				filename: opts.filename || "scholarship-guide.pdf",
				bytes: 42_100,
			}),
		});

		expect(tool.parameters.shape.action.options).toContain("download_document");

		// Unapproved headless call must be blocked by privacy guard
		await expect(
			tool.execute("wa-doc-1", { action: "download_document", chat: "Study Abroad Group 6" }),
		).rejects.toThrow(/Privacy guard/);

		// Approved interactive call downloads and returns local path for read / read_doc
		const res = await tool.execute(
			"wa-doc-2",
			{ action: "download_document", chat: "Study Abroad Group 6", filename: "scholarship-guide.pdf" },
			undefined,
			undefined,
			{ hasUI: true, ui: { select: async () => "✓ Allow" } } as any,
		);
		const text = res.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(text).toContain("scholarship-guide.pdf");
		expect(text).toContain("/tmp/aery-whatsapp-media/scholarship-guide.pdf");
		expect(text).toContain("read_doc");
	});

	test("matchesDraftRowId matches legacy and prefixed Gmail draft row attributes accurately", () => {
		const attrs = {
			"data-thread-id": "#thread-a:r1234634991251769392",
			"data-legacy-thread-id": "1a28e05702e3e963",
			"data-legacy-last-message-id": "1a28e05726b371f9",
			"data-standalone-draft-id": "#msg-a:r3888524201182616241",
			"data-legacy-standalone-draft-id": "1a28e05726b371f9",
		};
		expect(matchesDraftRowId(attrs, "1a28e05726b371f9")).toBe(true);
		expect(matchesDraftRowId(attrs, "1a28e05702e3e963")).toBe(true);
		expect(matchesDraftRowId(attrs, "r3888524201182616241")).toBe(true);
		expect(matchesDraftRowId(attrs, "#msg-a:r3888524201182616241")).toBe(true);
		expect(matchesDraftRowId(attrs, "#thread-a:r1234634991251769392")).toBe(true);
		expect(matchesDraftRowId(attrs, "1a28e2083d9366f6")).toBe(false);
		expect(matchesDraftRowId(attrs, "")).toBe(false);
	});

	test("normalizeGmailButtonText and matchGmailToolbarButton handle shortcut suffixes and text-only buttons", () => {
		expect(normalizeGmailButtonText("Discard draft \u202a(Ctrl-Shift-D)\u202c")).toBe("Discard draft");
		expect(normalizeGmailButtonText("Delete (#)")).toBe("Delete");
		expect(normalizeGmailButtonText("  Discard   drafts  ")).toBe("Discard drafts");
		expect(
			matchGmailToolbarButton(
				{ ariaLabel: null, tooltip: null, text: "Discard drafts" },
				["Discard drafts", "Discard draft"],
			),
		).toBe(true);
		expect(
			matchGmailToolbarButton(
				{ ariaLabel: "Discard draft \u202a(Ctrl-Shift-D)\u202c", tooltip: null, text: "" },
				["Discard drafts", "Discard draft"],
			),
		).toBe(true);
		expect(
			matchGmailToolbarButton(
				{ ariaLabel: "Mark as read", tooltip: "Mark as read", text: "" },
				["Discard drafts", "Discard draft"],
			),
		).toBe(false);
	});

	test("OAuth GmailClient.manageMessage trash deletes matching drafts and calls /trash for normal messages", async () => {
		const dir = makeTempDir("aery-gmail-trash-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));
		store.save({
			clientId: "cid",
			clientSecret: "csec",
			refreshToken: "rtok",
			accessToken: "fresh-tok",
			expiresAt: Date.now() + 3_600_000,
		});

		const calls: Array<{ url: string; method: string }> = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			const method = init?.method ?? "GET";
			calls.push({ url, method });

			if (url.includes("/drafts?maxResults=100") && method === "GET") {
				return new Response(
					JSON.stringify({
						drafts: [{ id: "r-draft-99", message: { id: "msg-draft-99", threadId: "thr-draft-99" } }],
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/drafts/r-draft-99") && method === "DELETE") {
				return new Response(null, { status: 204 });
			}
			if (url.endsWith("/messages/normal-msg-42/trash") && method === "POST") {
				return new Response(JSON.stringify({ id: "normal-msg-42", labelIds: ["TRASH"] }), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		const client = new GmailClient(store, mockFetch);

		await client.manageMessage("msg-draft-99", "trash");
		expect(calls.some(c => c.method === "DELETE" && c.url.endsWith("/drafts/r-draft-99"))).toBe(true);
		expect(calls.some(c => c.url.includes("/messages/msg-draft-99/trash"))).toBe(false);

		calls.length = 0;
		await client.manageMessage("normal-msg-42", "trash");
		expect(calls.some(c => c.method === "POST" && c.url.endsWith("/messages/normal-msg-42/trash"))).toBe(true);
		expect(calls.some(c => c.method === "DELETE")).toBe(false);
	});

	test("selectPrimaryThreadMessage selects exact card ID or last expanded card (never first collapsed)", () => {
		const cards = [
			{
				id: "1a28000000000001",
				from: "Peter Aryee <paryee.geospatial@gmail.com>",
				to: "lchasmer@uwo.ca",
				date: "Dec 16, 2026",
				body: "Original inquiry",
				attachments: [],
			},
			{
				id: "#msg-f:1884835874106928228",
				from: "Laura Chasmer <lchasmer@uwo.ca>",
				to: "paryee.geospatial@gmail.com",
				date: "Dec 17, 2026",
				body: "Thanks for your email",
				attachments: [],
			},
		];
		expect(selectPrimaryThreadMessage(cards, "1884835874106928228")?.from).toBe("Laura Chasmer <lchasmer@uwo.ca>");
		expect(selectPrimaryThreadMessage(cards, "#msg-f:1884835874106928228")?.from).toBe("Laura Chasmer <lchasmer@uwo.ca>");
		expect(selectPrimaryThreadMessage(cards, "nonexistent-id")?.from).toBe("Laura Chasmer <lchasmer@uwo.ca>");
		expect(selectPrimaryThreadMessage(cards, "1a28000000000001")?.from).toBe("Peter Aryee <paryee.geospatial@gmail.com>");
		expect(selectPrimaryThreadMessage([], "1a28000000000001")).toBeNull();
	});

	test("formatThreadBody keeps single message plain and attributes multi-message threads", () => {
		const single = [
			{
				id: "m1",
				from: "Laura Chasmer <lchasmer@uwo.ca>",
				to: "paryee.geospatial@gmail.com",
				date: "Dec 17, 2026",
				body: "Hi Peter",
				attachments: [],
			},
		];
		expect(formatThreadBody(single)).toBe("Hi Peter");

		const multi = [
			...single,
			{
				id: "m2",
				from: "Peter Aryee <paryee.geospatial@gmail.com>",
				to: "lchasmer@uwo.ca",
				date: "Dec 18, 2026",
				body: "Thank you!",
				attachments: [],
			},
		];
		const formatted = formatThreadBody(multi);
		expect(formatted).toContain("Message 1 [m1] | From: Laura Chasmer <lchasmer@uwo.ca> | To: paryee.geospatial@gmail.com");
		expect(formatted).toContain("Message 2 [m2] | From: Peter Aryee <paryee.geospatial@gmail.com> | To: lchasmer@uwo.ca");
		expect(formatted).toContain("Hi Peter");
		expect(formatted).toContain("Thank you!");
	});

	test("isOnlySelfRecipients and resolveGmailReplyRecipient prevent emailing yourself", () => {
		expect(extractEmailAddress("Laura Chasmer <lchasmer@uwo.ca>")).toBe("lchasmer@uwo.ca");
		expect(isOnlySelfRecipients(["paryee.geospatial@gmail.com"], "paryee.geospatial@gmail.com")).toBe(true);
		expect(isOnlySelfRecipients(["Peter <paryee.geospatial@gmail.com>"], "paryee.geospatial@gmail.com")).toBe(true);
		expect(
			isOnlySelfRecipients(["paryee.geospatial@gmail.com", "lchasmer@uwo.ca"], "paryee.geospatial@gmail.com"),
		).toBe(false);
		expect(isOnlySelfRecipients([], "paryee.geospatial@gmail.com")).toBe(false);

		expect(
			resolveGmailReplyRecipient({
				messageFrom: "Laura Chasmer <lchasmer@uwo.ca>",
				messageTo: "paryee.geospatial@gmail.com",
				selfEmail: "paryee.geospatial@gmail.com",
			}),
		).toBe("Laura Chasmer <lchasmer@uwo.ca>");
		expect(
			resolveGmailReplyRecipient({
				messageFrom: "Peter Aryee <paryee.geospatial@gmail.com>",
				messageTo: "paryee.geospatial@gmail.com, murray.richardson@carleton.ca",
				selfEmail: "paryee.geospatial@gmail.com",
			}),
		).toBe("murray.richardson@carleton.ca");
		expect(
			resolveGmailReplyRecipient({
				explicitTo: "lchasmer@uwo.ca",
				messageFrom: "Peter Aryee <paryee.geospatial@gmail.com>",
				messageTo: "paryee.geospatial@gmail.com",
				selfEmail: "paryee.geospatial@gmail.com",
			}),
		).toBe("lchasmer@uwo.ca");
		expect(() =>
			resolveGmailReplyRecipient({
				messageFrom: "Peter Aryee <paryee.geospatial@gmail.com>",
				messageTo: "paryee.geospatial@gmail.com",
				selfEmail: "paryee.geospatial@gmail.com",
			}),
		).toThrow(/own account/i);
	});

	test("OAuth GmailClient.replyMessage uses orig.to or explicit to when orig.from is self", async () => {
		const dir = makeTempDir("aery-gmail-reply-");
		const store = new GmailCredentialStore(path.join(dir, "gmail-auth.json"));
		store.save({
			clientId: "cid",
			clientSecret: "csec",
			refreshToken: "rtok",
			accessToken: "fresh-tok",
			expiresAt: Date.now() + 3_600_000,
			email: "paryee.geospatial@gmail.com",
		});

		const sentBodies: string[] = [];
		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/messages/self-msg-1?format=full")) {
				return new Response(
					JSON.stringify({
						id: "self-msg-1",
						threadId: "thr-1",
						payload: {
							headers: [
								{ name: "From", value: "Peter Aryee <paryee.geospatial@gmail.com>" },
								{ name: "To", value: "Murray Richardson <murray.richardson@carleton.ca>" },
								{ name: "Subject", value: "MSc Inquiry" },
							],
							body: { data: encodeBase64Url("Sent inquiry") },
						},
					}),
					{ status: 200 },
				);
			}
			if (url.endsWith("/messages/send") && init?.method === "POST") {
				const parsed = JSON.parse(String(init.body)) as { raw: string };
				sentBodies.push(decodeBase64Url(parsed.raw));
				return new Response(JSON.stringify({ id: "sent-reply-1", threadId: "thr-1" }), { status: 200 });
			}
			return new Response("Not Found", { status: 404 });
		}) as unknown as typeof fetch;

		const client = new GmailClient(store, mockFetch);

		const res1 = await client.replyMessage({ messageId: "self-msg-1", body: "Thank you!" });
		expect(res1.to).toBe("Murray Richardson <murray.richardson@carleton.ca>");
		expect(sentBodies[0]).toContain("To: Murray Richardson <murray.richardson@carleton.ca>");
		expect(sentBodies[0]).toContain("Subject: Re: MSc Inquiry");

		const res2 = await client.replyMessage({
			messageId: "self-msg-1",
			body: "Thank you override!",
			to: "lchasmer@uwo.ca",
		});
		expect(res2.to).toBe("lchasmer@uwo.ca");
		expect(sentBodies[1]).toContain("To: lchasmer@uwo.ca");
	});
});
