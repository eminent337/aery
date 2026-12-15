/**
 * Persistent Chromium Browser-Session Gmail Client.
 *
 * Lets the user sign in to `https://mail.google.com` once in a normal Chromium
 * window (no Google Cloud Console, no OAuth client setup, no App Passwords).
 * Cookies persist under `~/.aery/agent/gmail-browser-profile/` so Aery can
 * search, read, draft, and send emails via the saved session.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { postmortem } from "@aryee337/aery-utils";
import type { Browser, Page } from "puppeteer-core";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";
import { clearStaleColabLock, parseDevToolsActivePort } from "./colab-browser";
import type { GmailLabel, GmailMessageDetail, GmailMessageSummary, GmailProfile } from "./gmail";

export const GMAIL_INBOX_URL = "https://mail.google.com/mail/u/0/#inbox";

export function sanitizeGmailProfileKey(email: string): string {
	return email
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "_")
		.slice(0, 80);
}

/**
 * Run a fresh Chromium sign-in into a dedicated per-account profile folder
 * under `profilesRoot` so multiple Gmail accounts can coexist cleanly without
 * overwriting each other's cookies.
 */
export async function runGmailBrowserAccountLogin(options: {
	profilesRoot: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<GmailBrowserLoginResult> {
	fs.mkdirSync(options.profilesRoot, { recursive: true, mode: 0o700 });
	const pendingDir = path.join(options.profilesRoot, `pending-${Date.now()}`);
	const res = await runGmailBrowserLogin({
		profileDir: pendingDir,
		timeoutMs: options.timeoutMs,
		onOpened: options.onOpened,
	});
	const targetDir = path.join(options.profilesRoot, sanitizeGmailProfileKey(res.email));
	if (targetDir !== pendingDir) {
		try {
			if (fs.existsSync(targetDir)) {
				fs.rmSync(targetDir, { recursive: true, force: true });
			}
			fs.renameSync(pendingDir, targetDir);
			return { email: res.email, profileDir: targetDir };
		} catch {
			// If rename fails (e.g. lock file still releasing), keep pendingDir safely.
		}
	}
	return res;
}

export function buildGmailSearchUrl(query?: string): string {
	const q = query?.trim();
	if (!q) return GMAIL_INBOX_URL;
	if (/^in:scheduled$/i.test(q)) return "https://mail.google.com/mail/u/0/#scheduled";
	if (/^in:drafts$/i.test(q)) return "https://mail.google.com/mail/u/0/#drafts";
	return `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(q)}`;
}

export function extractGmailEmailFromMeta(title: string, accountLabel?: string): string | null {
	const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
	const fromLabel = accountLabel?.match(emailRe)?.[0];
	if (fromLabel) return fromLabel.toLowerCase();
	const fromTitle = title.match(emailRe)?.[0];
	if (fromTitle) return fromTitle.toLowerCase();
	return null;
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Parse an ISO-8601 or natural date/time string into Gmail's native Schedule Send
 * dialog format (e.g. dateStr: "Dec 2, 2026", timeStr: "9:00 AM").
 */
export function formatGmailScheduleParts(sendAt: string): { dateStr: string; timeStr: string; iso: string } {
	const parsed = new Date(sendAt.trim());
	if (Number.isNaN(parsed.getTime())) {
		throw new Error(`Invalid schedule date/time "${sendAt}". Use e.g. "2026-12-02 09:00" or "Dec 2, 2026 9:00 AM".`);
	}
	const month = MONTHS_SHORT[parsed.getMonth()];
	const day = parsed.getDate();
	const year = parsed.getFullYear();
	let hours = parsed.getHours();
	const minutes = String(parsed.getMinutes()).padStart(2, "0");
	const ampm = hours >= 12 ? "PM" : "AM";
	hours = hours % 12;
	if (hours === 0) hours = 12;
	return {
		dateStr: `${month} ${day}, ${year}`,
		timeStr: `${hours}:${minutes} ${ampm}`,
		iso: parsed.toISOString(),
	};
}

async function tryAttachExistingGmailBrowser(profileDir: string): Promise<Browser | null> {
	const portFile = path.join(profileDir, "DevToolsActivePort");
	if (!fs.existsSync(portFile)) return null;
	const raw = fs.readFileSync(portFile, "utf8");
	const browserWSEndpoint = parseDevToolsActivePort(raw);
	if (!browserWSEndpoint) return null;
	try {
		const puppeteer = await loadPuppeteer();
		return await puppeteer.connect({
			browserWSEndpoint,
			defaultViewport: { width: 1280, height: 840 },
			protocolTimeout: 60_000,
		});
	} catch {
		return null;
	}
}

async function launchGmailChromium(options: {
	profileDir: string;
	headless: boolean;
	allowAttach?: boolean;
}): Promise<{ browser: Browser; attachedExternal: boolean }> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const lockDeadline = Date.now() + 2_000;
	let activePid = clearStaleColabLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		if (options.allowAttach !== false) {
			const attached = await tryAttachExistingGmailBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		await new Promise(r => setTimeout(r, 150));
		activePid = clearStaleColabLock(options.profileDir);
	}
	if (activePid !== null) {
		if (options.allowAttach !== false) {
			const attached = await tryAttachExistingGmailBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		throw new Error(
			`Gmail browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}) and CDP attach was unavailable.`,
		);
	}

	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	const args = [
		"--disable-blink-features=AutomationControlled",
		"--no-first-run",
		"--no-default-browser-check",
		"--window-size=1280,840",
	];
	try {
		const browser = await puppeteer.launch({
			executablePath,
			headless: options.headless,
			userDataDir: options.profileDir,
			ignoreDefaultArgs: ["--enable-automation"],
			defaultViewport: options.headless ? { width: 1280, height: 840 } : null,
			args,
		});
		return { browser, attachedExternal: false };
	} catch (err) {
		// Handle millisecond launch race with another Aery terminal on the same profile
		if (options.allowAttach !== false && /already running/i.test(String(err))) {
			await new Promise(r => setTimeout(r, 350));
			const attached = await tryAttachExistingGmailBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		throw err;
	}
}

async function detectSignedInEmail(page: Page): Promise<string | null> {
	const meta = await page.evaluate(() => {
		const title = document.title || "";
		const acctBtn =
			document.querySelector('a[aria-label*="Google Account"]') ??
			document.querySelector('a[aria-label*="@"]') ??
			document.querySelector('button[aria-label*="@"]');
		const accountLabel = acctBtn?.getAttribute("aria-label") ?? "";
		const hasInboxDom =
			Boolean(document.querySelector('div[role="main"]')) ||
			Boolean(document.querySelector('tr.zA')) ||
			Boolean(document.querySelector('div[gh="cm"]'));
		return { title, accountLabel, url: window.location.href, hasInboxDom };
	});
	if (!meta.url.startsWith("https://mail.google.com/mail/")) return null;
	if (!meta.hasInboxDom) return null;
	return extractGmailEmailFromMeta(meta.title, meta.accountLabel) ?? "gmail-user";
}

export interface GmailBrowserLoginResult {
	email: string;
	profileDir: string;
}

/**
 * Open a visible Chromium window to `https://mail.google.com` using a
 * persistent profile directory and wait until the user signs in and reaches
 * their Gmail inbox.
 */
export async function runGmailBrowserLogin(options: {
	profileDir: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<GmailBrowserLoginResult> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	const { browser } = await launchGmailChromium({ profileDir: options.profileDir, headless: false, allowAttach: false });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		await page.goto(GMAIL_INBOX_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		options.onOpened?.(GMAIL_INBOX_URL);

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (!browser.connected) {
				// User may have signed in and closed the window manually; verify saved cookies once.
				try {
					const verified = await new GmailBrowserClient({ profileDir: options.profileDir }).getProfile();
					if (verified.emailAddress) {
						return { email: verified.emailAddress, profileDir: options.profileDir };
					}
				} catch {
					// Not signed in
				}
				throw new Error("Browser window was closed before Gmail sign-in completed.");
			}
			try {
				const email = await detectSignedInEmail(page);
				if (email) {
					// Brief pause so Google finishes flushing session cookies to disk.
					await new Promise(r => setTimeout(r, 1_500));
					return { email, profileDir: options.profileDir };
				}
			} catch {
				// Page may be mid-navigation during Google redirects.
			}
			await new Promise(r => setTimeout(r, 1_500));
		}
		throw new Error(`Gmail browser login timed out after ${Math.round(timeoutMs / 1000)}s.`);
	} finally {
		await browser.close().catch(() => {});
	}
}

const GMAIL_WARM_IDLE_MS = 5 * 60 * 1000;

export class GmailBrowserClient {
	static readonly #warmSessions = new Map<
		string,
		{ browser: Browser; page: Page; attachedExternal: boolean; pageId: string; idleTimer?: ReturnType<typeof setTimeout> }
	>();
	static readonly #profileLocks = new Map<string, Promise<void>>();
	static #cleanupRegistered = false;

	static async #releaseWarmSession(sess: {
		browser: Browser;
		page: Page;
		attachedExternal: boolean;
		pageId: string;
		idleTimer?: ReturnType<typeof setTimeout>;
	}): Promise<void> {
		if (sess.idleTimer) clearTimeout(sess.idleTimer);
		ProjectorBridge.getInstance().unregisterPage(sess.pageId);
		if (sess.attachedExternal) {
			await sess.page.close().catch(() => {});
			await sess.browser.disconnect().catch(() => {});
		} else {
			await sess.browser.close().catch(() => {});
		}
	}

	static async closeWarm(profileDir: string): Promise<void> {
		const sess = GmailBrowserClient.#warmSessions.get(profileDir);
		if (!sess) return;
		GmailBrowserClient.#warmSessions.delete(profileDir);
		await GmailBrowserClient.#releaseWarmSession(sess);
	}

	static #scheduleIdleClose(profileDir: string): void {
		const sess = GmailBrowserClient.#warmSessions.get(profileDir);
		if (!sess) return;
		if (sess.idleTimer) clearTimeout(sess.idleTimer);
		sess.idleTimer = setTimeout(() => {
			void GmailBrowserClient.closeWarm(profileDir);
		}, GMAIL_WARM_IDLE_MS);
		sess.idleTimer.unref?.();
	}

	static async closeAllWarm(): Promise<void> {
		for (const [key, sess] of GmailBrowserClient.#warmSessions) {
			GmailBrowserClient.#warmSessions.delete(key);
			await GmailBrowserClient.#releaseWarmSession(sess);
		}
	}

	static #ensureCleanupHook(): void {
		if (GmailBrowserClient.#cleanupRegistered) return;
		GmailBrowserClient.#cleanupRegistered = true;
		postmortem.register("gmail-warm-browsers", () => GmailBrowserClient.closeAllWarm());
	}

	readonly #profileDir: string;
	readonly #knownEmail?: string;

	constructor(options: { profileDir: string; email?: string }) {
		this.#profileDir = options.profileDir;
		this.#knownEmail = options.email;
		GmailBrowserClient.#ensureCleanupHook();
	}

	async #pollBox<T>(page: Page, evalFn: () => T | null, timeoutMs = 6_000): Promise<T | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const res = await page.evaluate(evalFn).catch(() => null);
			if (res) return res;
			await new Promise(r => setTimeout(r, 80));
		}
		return null;
	}

	async #acquireWarmPage(): Promise<Page> {
		const existing = GmailBrowserClient.#warmSessions.get(this.#profileDir);
		if (existing && existing.browser.connected && !existing.page.isClosed()) {
			if (existing.idleTimer) {
				clearTimeout(existing.idleTimer);
				existing.idleTimer = undefined;
			}
			return existing.page;
		}
		if (existing) {
			GmailBrowserClient.#warmSessions.delete(this.#profileDir);
			await GmailBrowserClient.#releaseWarmSession(existing);
		}
		const { browser, attachedExternal } = await launchGmailChromium({
			profileDir: this.#profileDir,
			headless: true,
			allowAttach: true,
		});
		// When attaching to another terminal's Chromium, open a dedicated tab so two Aery
		// terminals never fight over the same Gmail page!
		const page = attachedExternal ? await browser.newPage() : ((await browser.pages())[0] ?? (await browser.newPage()));
		const emailLabel = this.#knownEmail ?? path.basename(this.#profileDir);
		const pageId = `gmail:${emailLabel}`;
		GmailBrowserClient.#warmSessions.set(this.#profileDir, { browser, page, attachedExternal, pageId });
		ProjectorBridge.getInstance().registerPage(pageId, `Gmail (${emailLabel})`, page, async () => {
			await GmailBrowserClient.closeWarm(this.#profileDir);
		});
		browser.on("disconnected", () => {
			const cur = GmailBrowserClient.#warmSessions.get(this.#profileDir);
			if (cur?.browser === browser) {
				if (cur.idleTimer) clearTimeout(cur.idleTimer);
				GmailBrowserClient.#warmSessions.delete(this.#profileDir);
			}
			ProjectorBridge.getInstance().unregisterPage(pageId);
		});
		return page;
	}

	/**
	 * Safely "Save & close" any leftover floating Compose popups on the warm Gmail tab
	 * so they never block buttons underneath (e.g. Schedule send / Cancel send) or hijack
	 * compose selectors on subsequent actions. Never discards drafts.
	 */
	async #closeStaleComposeDialogs(page: Page): Promise<void> {
		const closedCount = await page
			.evaluate(() => {
				const closeBtns = Array.from(
					document.querySelectorAll(
						'img[aria-label*="Save & close" i], button[aria-label*="Save & close" i], div[role="button"][aria-label*="Save & close" i], img[data-tooltip*="Save & close" i], [aria-label*="Save and close" i]',
					),
				).filter(el => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				});
				let count = 0;
				for (const btn of closeBtns) {
					if (btn instanceof HTMLElement) {
						btn.click();
						count += 1;
					}
				}
				return count;
			})
			.catch(() => 0);
		if (closedCount > 0) {
			await new Promise(r => setTimeout(r, 450));
		}
	}

	async #withGmailPage<T>(url: string, fn: (page: Page) => Promise<T>): Promise<T> {
		const prev = GmailBrowserClient.#profileLocks.get(this.#profileDir) ?? Promise.resolve();
		let releaseLock!: () => void;
		const nextLock = new Promise<void>(resolve => {
			releaseLock = resolve;
		});
		GmailBrowserClient.#profileLocks.set(this.#profileDir, nextLock);
		await prev;

		try {
			const page = await this.#acquireWarmPage();
			const current = page.url();
			const alreadyOnGmail = current.startsWith("https://mail.google.com/mail/");
			if (alreadyOnGmail && url.startsWith("https://mail.google.com/mail/")) {
				// Always save & close any leftover floating compose popups on the warm tab first
				// so they never cover buttons or hijack selectors on the next action.
				await this.#closeStaleComposeDialogs(page);
				// Fast SPA navigation when Gmail is already loaded in the warm tab
				const targetUrl = new URL(url);
				if (targetUrl.search === "?compose=new") {
					await page.evaluate(() => {
						const cm = document.querySelector('div[gh="cm"]');
						if (cm instanceof HTMLElement) cm.click();
					});
					const composeReady = await page
						.waitForSelector('input[name="subjectbox"]', { timeout: 3_500 })
						.then(() => true)
						.catch(() => false);
					if (!composeReady) {
						await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
					}
				} else {
					await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
				}
			} else {
				await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
			}

			// Wait for Gmail UI or redirect to Google Accounts sign-in
			const deadline = Date.now() + 25_000;
			while (Date.now() < deadline) {
				const currentUrl = page.url();
				if (currentUrl.includes("accounts.google.com")) {
					throw new Error(
						"Gmail browser session expired. Please sign in again via /settings -> Connect -> Gmail.",
					);
				}
				const ready = await page
					.evaluate(
						() =>
							Boolean(document.querySelector('div[role="main"]')) ||
							Boolean(document.querySelector("tr.zA")) ||
							Boolean(document.querySelector('div[gh="cm"]')),
					)
					.catch(() => false);
				if (ready) break;
				await new Promise(r => setTimeout(r, 200));
			}
			await new Promise(r => setTimeout(r, alreadyOnGmail ? 350 : 1_000));
			return await fn(page);
		} catch (err) {
			// If browser crashed/disconnected, drop warm entry so next call starts fresh
			const sess = GmailBrowserClient.#warmSessions.get(this.#profileDir);
			if (sess && (!sess.browser.connected || sess.page.isClosed())) {
				GmailBrowserClient.#warmSessions.delete(this.#profileDir);
			}
			throw err;
		} finally {
			GmailBrowserClient.#scheduleIdleClose(this.#profileDir);
			releaseLock();
		}
	}

	async getProfile(): Promise<GmailProfile> {
		return this.#withGmailPage(GMAIL_INBOX_URL, async page => {
			const email = (await detectSignedInEmail(page)) ?? this.#knownEmail ?? "gmail-user";
			const count = await page
				.evaluate(() => document.querySelectorAll("tr.zA").length)
				.catch(() => 0);
			return {
				emailAddress: email,
				messagesTotal: count,
				threadsTotal: count,
			};
		});
	}

	async listLabels(): Promise<GmailLabel[]> {
		return [
			{ id: "INBOX", name: "INBOX", type: "system" },
			{ id: "SENT", name: "SENT", type: "system" },
			{ id: "DRAFT", name: "DRAFT", type: "system" },
			{ id: "STARRED", name: "STARRED", type: "system" },
			{ id: "TRASH", name: "TRASH", type: "system" },
		];
	}

	async searchMessages(options: { query?: string; maxResults?: number } = {}): Promise<GmailMessageSummary[]> {
		const maxResults = Math.min(Math.max(options.maxResults ?? 10, 1), 50);
		const url = buildGmailSearchUrl(options.query);
		return this.#withGmailPage(url, async page => {
			// Gmail's SPA loads search results asynchronously after div[role="main"] mounts.
			// Poll until either message rows (tr.zA) appear or Gmail's empty-state cell (td.TC) renders.
			const waitDeadline = Date.now() + 18_000;
			while (Date.now() < waitDeadline) {
				const state = await page
					.evaluate(() => {
						const mains = Array.from(document.querySelectorAll('div[role="main"]'));
						const activeMain = mains.find(m => (m as HTMLElement).offsetParent !== null) ?? mains[0];
						const rowCount = activeMain ? activeMain.querySelectorAll("tr.zA").length : 0;
						const emptyCell = activeMain?.querySelector("td.TC")?.textContent?.trim() ?? "";
						return { rowCount, hasEmptyState: emptyCell.length > 0 };
					})
					.catch(() => ({ rowCount: 0, hasEmptyState: false }));
				if (state.rowCount > 0 || state.hasEmptyState) break;
				await new Promise(r => setTimeout(r, 400));
			}
			const rows = await page.evaluate((limit: number) => {
				const mains = Array.from(document.querySelectorAll('div[role="main"]'));
				const activeMain = mains.find(m => (m as HTMLElement).offsetParent !== null) ?? mains[0];
				const trs = Array.from((activeMain ?? document).querySelectorAll("tr.zA")).slice(0, limit);
				return trs.map((tr, idx) => {
					const senderEl =
						tr.querySelector("span[email]") ??
						tr.querySelector(".yX .yW span") ??
						tr.querySelector(".yX .yW");
					const senderEmail = senderEl?.getAttribute("email") ?? "";
					const senderName = (senderEl?.textContent ?? "").trim();
					const from = senderEmail ? (senderName ? `${senderName} <${senderEmail}>` : senderEmail) : senderName;
					const subject = (tr.querySelector(".bog")?.textContent ?? "").trim();
					const snippetRaw = (tr.querySelector(".y2")?.textContent ?? "").trim();
					const snippet = snippetRaw.replace(/^\s*-\s*/, "");
					const date = (
						tr.querySelector(".xW span")?.getAttribute("title") ??
						tr.querySelector(".xW")?.textContent ??
						""
					).trim();
					const unread = tr.classList.contains("zE");
					const threadEl = tr.querySelector("[data-legacy-thread-id]") ?? tr.querySelector("[data-thread-id]");
					const msgEl = tr.querySelector("[data-legacy-last-message-id]") ?? tr.querySelector("[data-message-id]");
					const threadId =
						threadEl?.getAttribute("data-legacy-thread-id") ??
						threadEl?.getAttribute("data-thread-id")?.replace(/^#?thread-[a-z]:/, "") ??
						`row-${idx}`;
					const id =
						msgEl?.getAttribute("data-legacy-last-message-id") ??
						msgEl?.getAttribute("data-message-id") ??
						threadId;
					return {
						id,
						threadId,
						from,
						to: "",
						subject,
						date,
						snippet,
						labelIds: unread ? ["INBOX", "UNREAD"] : ["INBOX"],
					};
				});
			}, maxResults);
			return rows;
		});
	}

	async getMessage(messageId: string): Promise<GmailMessageDetail> {
		const cleanId = messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 500));
			const detail = await page.evaluate(() => {
				const subject = (document.querySelector("h2.hP")?.textContent ?? "").trim();
				const senderEl = document.querySelector(".gD[email]") ?? document.querySelector("span.gD");
				const senderEmail = senderEl?.getAttribute("email") ?? "";
				const senderName = (senderEl?.textContent ?? "").trim();
				const from = senderEmail ? (senderName ? `${senderName} <${senderEmail}>` : senderEmail) : senderName;
				const date = (document.querySelector(".g3")?.getAttribute("title") ?? document.querySelector(".g3")?.textContent ?? "").trim();
				const bodyNodes = Array.from(document.querySelectorAll(".a3s.aiL, .a3s"));
				const body = bodyNodes
					.map(n => (n as HTMLElement).innerText?.trim() ?? n.textContent?.trim() ?? "")
					.filter(Boolean)
					.join("\n\n");
				const attachmentNodes = Array.from(document.querySelectorAll(".aQH span.aV3"));
				const attachments = attachmentNodes.map(n => (n.textContent ?? "").trim()).filter(Boolean);
				return { subject, from, date, body, attachments };
			});
			return {
				id: cleanId,
				threadId: cleanId,
				from: detail.from,
				to: this.#knownEmail ?? "",
				subject: detail.subject,
				date: detail.date,
				snippet: detail.body.slice(0, 180),
				labelIds: ["INBOX"],
				body: detail.body,
				attachments: detail.attachments,
			};
		});
	}

	async createDraft(options: {
		to: string;
		subject: string;
		body: string;
		cc?: string;
		bcc?: string;
		attachments?: string[];
	}): Promise<{ id: string; messageId: string }> {
		return this.#withGmailPage(`${GMAIL_INBOX_URL}?compose=new`, async page => {
			await this.#fillComposeDialog(page, options);
			// Wait for Gmail auto-save draft
			await new Promise(r => setTimeout(r, 2_500));
			return { id: `browser-draft-${Date.now()}`, messageId: `browser-draft-${Date.now()}` };
		});
	}

	async sendMessage(options: {
		to: string;
		subject: string;
		body: string;
		cc?: string;
		bcc?: string;
		attachments?: string[];
	}): Promise<{ id: string; threadId: string }> {
		return this.#withGmailPage(`${GMAIL_INBOX_URL}?compose=new`, async page => {
			await this.#fillComposeDialog(page, options);
			await this.#clickSendButton(page);
			return { id: `browser-sent-${Date.now()}`, threadId: `browser-sent-${Date.now()}` };
		});
	}

	async #scheduleComposeOnPage(page: Page, sendAt: string): Promise<{ scheduledFor: string }> {
		const { dateStr, timeStr, iso } = formatGmailScheduleParts(sendAt);

		// 1. Click visible "More send options" dropdown on the TOPMOST/newest compose dialog
		const moreBox = await this.#pollBox(page, () => {
			const btns = Array.from(
				document.querySelectorAll('div[aria-label="More send options"], div[data-tooltip="More send options"]'),
			).filter(b => {
				const r = b.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			});
			const vis = btns[btns.length - 1];
			if (!vis) return null;
			vis.scrollIntoView({ block: "center", inline: "nearest" });
			const r = vis.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		if (!moreBox) {
			throw new Error("Could not find Gmail 'More send options' dropdown for Schedule Send.");
		}
		await page.mouse.click(moreBox.x, moreBox.y);

		// 2. Poll & click visible "Schedule send" menu item
		const schedBox = await this.#pollBox(page, () => {
			const items = Array.from(document.querySelectorAll('div[selector="scheduledSend"], div[role="menuitem"]')).filter(
				el => /schedule send/i.test(el.textContent ?? "") && el.getBoundingClientRect().width > 0,
			);
			const vis = items[items.length - 1];
			if (!vis) return null;
			vis.scrollIntoView({ block: "center", inline: "nearest" });
			const r = vis.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		if (!schedBox) {
			throw new Error("Could not find 'Schedule send' menu item in Gmail.");
		}
		await page.mouse.click(schedBox.x, schedBox.y);

		// 3. Poll & click "Pick date & time" / "Select date and time" (supports en-US and en-GB locales)
		const pickBox = await this.#pollBox(page, () => {
			const nodes = Array.from(document.querySelectorAll('button, div[role="button"], div[role="menuitem"], div'));
			const pick = nodes.find(
				el =>
					/^(pick|select|choose)\s+date\s*(&|and)\s*time$/i.test((el.textContent ?? "").trim()) &&
					el.children.length <= 2 &&
					el.getBoundingClientRect().width > 0,
			);
			if (!pick) return null;
			const r = pick.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		if (!pickBox) {
			throw new Error("Could not find 'Pick date & time' / 'Select date and time' button in Gmail Schedule Send modal.");
		}
		await page.mouse.click(pickBox.x, pickBox.y);
		await new Promise(r => setTimeout(r, 450));

		// 4. Poll & fill Date and Time inputs inside the active Schedule Send dialog (auto-match Gmail locale format)
		const inputInfo = await this.#pollBox(page, () => {
			const dialogs = Array.from(document.querySelectorAll('div[role="dialog"], div[aria-modal="true"]')).filter(
				d => d.getBoundingClientRect().width > 0 && !/^\s*Compose:/i.test((d as HTMLElement).innerText ?? ""),
			);
			const modal = dialogs[dialogs.length - 1] ?? document;
			const inputs = Array.from(modal.querySelectorAll('input[type="text"], input:not([type])')).filter(
				el => el.getBoundingClientRect().width > 0,
			) as HTMLInputElement[];
			if (inputs.length < 2) return null;
			return inputs.slice(0, 2).map(el => {
				const r = el.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2, value: el.value };
			});
		});
		if (!inputInfo || inputInfo.length < 2) {
			throw new Error("Could not locate date/time inputs in Gmail Schedule Send dialog.");
		}
		const parsedDate = new Date(sendAt.trim());
		const existingDateVal = inputInfo[0]!.value ?? "";
		const existingTimeVal = inputInfo[1]!.value ?? "";
		const useDayFirst = /^\d{1,2}\s+[A-Za-z]/.test(existingDateVal);
		const finalDateStr = useDayFirst
			? `${parsedDate.getDate()} ${MONTHS_SHORT[parsedDate.getMonth()]} ${parsedDate.getFullYear()}`
			: dateStr;
		const use24Hour = Boolean(existingTimeVal) && !/[ap]m/i.test(existingTimeVal);
		const finalTimeStr = use24Hour
			? `${String(parsedDate.getHours()).padStart(2, "0")}:${String(parsedDate.getMinutes()).padStart(2, "0")}`
			: timeStr;

		await page.mouse.click(inputInfo[0]!.x, inputInfo[0]!.y, { count: 3 });
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.type(finalDateStr, { delay: 15 });

		await page.mouse.click(inputInfo[1]!.x, inputInfo[1]!.y, { count: 3 });
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.type(finalTimeStr, { delay: 15 });
		await page.keyboard.press("Tab");
		await new Promise(r => setTimeout(r, 350));

		// 5. Poll & click confirm "Schedule send" button inside the modal
		const confirmBox = await this.#pollBox(page, () => {
			const dialogs = Array.from(document.querySelectorAll('div[role="dialog"], div[aria-modal="true"]')).filter(
				d => d.getBoundingClientRect().width > 0 && !/^\s*Compose:/i.test((d as HTMLElement).innerText ?? ""),
			);
			const modal = dialogs[dialogs.length - 1] ?? document;
			const btns = Array.from(modal.querySelectorAll('button, div[role="button"]'));
			const confirmBtn = btns.find(
				el => /^schedule send$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (!confirmBtn) return null;
			const r = confirmBtn.getBoundingClientRect();
			return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
		});
		if (!confirmBox) {
			throw new Error("Could not click confirm 'Schedule send' button.");
		}
		await page.mouse.click(confirmBox.x, confirmBox.y);
		await new Promise(r => setTimeout(r, 2_000));
		return { scheduledFor: `${finalDateStr} ${finalTimeStr} (${iso})` };
	}

	async scheduleSend(options: {
		to: string;
		subject: string;
		body: string;
		sendAt: string;
		cc?: string;
		bcc?: string;
		attachments?: string[];
	}): Promise<{ id: string; scheduledFor: string }> {
		formatGmailScheduleParts(options.sendAt);
		return this.#withGmailPage(`${GMAIL_INBOX_URL}?compose=new`, async page => {
			await this.#fillComposeDialog(page, options);
			const { scheduledFor } = await this.#scheduleComposeOnPage(page, options.sendAt);
			return { id: `browser-scheduled-${Date.now()}`, scheduledFor };
		});
	}

	async listScheduled(maxResults = 15): Promise<GmailMessageSummary[]> {
		return this.searchMessages({ query: "in:scheduled", maxResults });
	}

	async listDrafts(maxResults = 15): Promise<GmailMessageSummary[]> {
		return this.searchMessages({ query: "in:drafts", maxResults });
	}

	async deleteDraft(messageId: string): Promise<{ id: string; deleted: boolean }> {
		const cleanId = messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#drafts/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			const discardBox = await this.#pollBox(
				page,
				() => {
					const nodes = Array.from(
						document.querySelectorAll(
							'div[role="button"][aria-label*="Discard draft" i], button[aria-label*="Discard draft" i], div[role="button"][data-tooltip*="Discard draft" i]',
						),
					);
					const btn = nodes.find(el => {
						const r = el.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					});
					if (!btn) return null;
					const r = btn.getBoundingClientRect();
					return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
				},
				8_000,
			);
			if (!discardBox) {
				throw new Error(`Could not find 'Discard draft' button for draft ${cleanId}.`);
			}
			await page.mouse.click(discardBox.x, discardBox.y);
			await new Promise(r => setTimeout(r, 1_500));
			return { id: cleanId, deleted: true };
		});
	}

	async editDraft(options: {
		messageId: string;
		to?: string;
		subject?: string;
		body?: string;
	}): Promise<{ id: string; updated: boolean }> {
		const cleanId = options.messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#drafts/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector('div[aria-label="Message Body"]', { timeout: 15_000 });
			await new Promise(r => setTimeout(r, 600));
			if (options.to !== undefined) {
				const toInput = await page.$('input[aria-label="To recipients"], input[peoplekit-id]');
				if (toInput) {
					await toInput.click({ count: 3 });
					await page.keyboard.press("Backspace");
					await page.evaluate((text: string) => {
						document.execCommand("insertText", false, text);
					}, options.to);
					await page.keyboard.press("Enter");
				}
			}
			if (options.subject !== undefined) {
				const subjInput = await page.$('input[name="subjectbox"]');
				if (subjInput) {
					await subjInput.click({ count: 3 });
					await page.keyboard.press("Backspace");
					await page.evaluate((text: string) => {
						document.execCommand("insertText", false, text);
					}, options.subject);
				}
			}
			if (options.body !== undefined) {
				const bodyBox = await page.$('div[aria-label="Message Body"]');
				if (!bodyBox) throw new Error(`Could not find draft Message Body for ${cleanId}.`);
				await bodyBox.click();
				await page.keyboard.down("Control");
				await page.keyboard.press("a");
				await page.keyboard.up("Control");
				await page.keyboard.press("Backspace");
				await page.evaluate((text: string) => {
					document.execCommand("insertText", false, text);
				}, options.body);
			}
			await new Promise(r => setTimeout(r, 1_800));
			return { id: cleanId, updated: true };
		});
	}

	async cancelScheduled(messageId: string): Promise<{ id: string; convertedToDraft: boolean }> {
		const cleanId = messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#scheduled/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 800));
			const cancelBox = await page.evaluate(() => {
				const nodes = Array.from(document.querySelectorAll('button, div[role="button"], span[role="button"]'));
				const btn = nodes.find(
					el => /^cancel send$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
				);
				if (!btn) return null;
				const r = btn.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			});
			if (!cancelBox) {
				throw new Error(`Could not find 'Cancel send' button for scheduled email ${cleanId}.`);
			}
			await page.mouse.click(cancelBox.x, cancelBox.y);
			await new Promise(r => setTimeout(r, 2_000));
			return { id: cleanId, convertedToDraft: true };
		});
	}

	async editScheduled(options: {
		messageId: string;
		to?: string;
		cc?: string;
		bcc?: string;
		subject?: string;
		body?: string;
		attachments?: string[];
		sendAt?: string;
	}): Promise<{ id: string; scheduledFor?: string; mode: "scheduled" | "draft" }> {
		if (options.sendAt) formatGmailScheduleParts(options.sendAt);
		const cleanId = options.messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#scheduled/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 800));
			const cancelBox = await page.evaluate(() => {
				const nodes = Array.from(document.querySelectorAll('button, div[role="button"], span[role="button"]'));
				const btn = nodes.find(
					el => /^cancel send$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
				);
				if (!btn) return null;
				const r = btn.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			});
			if (!cancelBox) {
				throw new Error(`Could not find 'Cancel send' button for scheduled email ${cleanId}.`);
			}
			await page.mouse.click(cancelBox.x, cancelBox.y);
			await page.waitForSelector('div[aria-label="Message Body"]', { timeout: 15_000 });
			await new Promise(r => setTimeout(r, 800));

			if (options.subject !== undefined) {
				const subjInput = await page.$('input[name="subjectbox"]');
				if (subjInput) {
					await subjInput.click({ count: 3 });
					await page.keyboard.down("Control");
					await page.keyboard.press("a");
					await page.keyboard.up("Control");
					await subjInput.type(options.subject, { delay: 10 });
				}
			}
			if (options.body !== undefined) {
				const bodyBox = await page.$('div[aria-label="Message Body"]');
				if (bodyBox) {
					await bodyBox.click();
					await page.keyboard.down("Control");
					await page.keyboard.press("a");
					await page.keyboard.up("Control");
					await bodyBox.type(options.body, { delay: 5 });
				}
			}
			if (options.attachments && options.attachments.length > 0) {
				const fileInput = await page.$('input[type="file"]');
				if (fileInput) {
					await fileInput.uploadFile(...options.attachments);
					await new Promise(r => setTimeout(r, 1_500));
				}
			}
			if (options.sendAt) {
				const { scheduledFor } = await this.#scheduleComposeOnPage(page, options.sendAt);
				return { id: cleanId, scheduledFor, mode: "scheduled" };
			}
			await new Promise(r => setTimeout(r, 1_500));
			return { id: cleanId, mode: "draft" };
		});
	}

	async replyMessage(options: {
		messageId: string;
		body: string;
		replyAll?: boolean;
		attachments?: string[];
		draftOnly?: boolean;
	}): Promise<{ id: string; mode: "sent" | "draft" }> {
		const cleanId = options.messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 500));

			const clickedReply = await page.evaluate((replyAll: boolean) => {
				const targetRe = replyAll ? /^reply all$/i : /^reply$/i;
				const candidates = Array.from(
					document.querySelectorAll('span[role="link"], div[role="button"], button'),
				);
				const btn = candidates.find(el => {
					const text = (el.textContent ?? "").trim();
					const label = el.getAttribute("aria-label") ?? el.getAttribute("data-tooltip") ?? "";
					return targetRe.test(text) || targetRe.test(label);
				});
				if (btn instanceof HTMLElement) {
					btn.click();
					return true;
				}
				return false;
			}, Boolean(options.replyAll));
			if (!clickedReply) {
				await page.keyboard.press(options.replyAll ? "a" : "r");
			}

			await page.waitForSelector('div[role="textbox"][aria-label="Message Body"]', { timeout: 12_000 });
			const bodyBox = await page.$('div[role="textbox"][aria-label="Message Body"]');
			if (!bodyBox) throw new Error("Could not open inline reply editor in Gmail.");
			await bodyBox.click();
			await bodyBox.type(options.body, { delay: 5 });

			if (options.attachments?.length) {
				await this.#uploadAttachments(page, options.attachments);
			}
			if (options.draftOnly) {
				await new Promise(r => setTimeout(r, 2_500));
				return { id: `browser-reply-draft-${Date.now()}`, mode: "draft" };
			}
			await this.#clickSendButton(page);
			return { id: `browser-reply-sent-${Date.now()}`, mode: "sent" };
		});
	}

	async forwardMessage(options: {
		messageId: string;
		to: string;
		body?: string;
		attachments?: string[];
		draftOnly?: boolean;
	}): Promise<{ id: string; mode: "sent" | "draft" }> {
		const cleanId = options.messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 500));

			const clickedForward = await page.evaluate(() => {
				const candidates = Array.from(
					document.querySelectorAll('span[role="link"], div[role="button"], button'),
				);
				const btn = candidates.find(el => {
					const text = (el.textContent ?? "").trim();
					const label = el.getAttribute("aria-label") ?? el.getAttribute("data-tooltip") ?? "";
					return /^forward$/i.test(text) || /^forward$/i.test(label);
				});
				if (btn instanceof HTMLElement) {
					btn.click();
					return true;
				}
				return false;
			});
			if (!clickedForward) {
				await page.keyboard.press("f");
			}

			await page.waitForSelector('div[role="textbox"][aria-label="Message Body"]', { timeout: 12_000 });
			const toInput =
				(await page.$('input[aria-label="To recipients"]')) ??
				(await page.$('input[peoplekit-id]')) ??
				(await page.$('textarea[name="to"]'));
			if (!toInput) throw new Error("Could not locate 'To' field in Gmail Forward editor.");
			await toInput.click();
			await toInput.type(options.to, { delay: 15 });
			await page.keyboard.press("Enter");

			if (options.body?.trim()) {
				const bodyBox = await page.$('div[role="textbox"][aria-label="Message Body"]');
				if (bodyBox) {
					await bodyBox.click();
					await page.keyboard.type(`${options.body}\n\n`, { delay: 5 });
				}
			}
			if (options.attachments?.length) {
				await this.#uploadAttachments(page, options.attachments);
			}
			if (options.draftOnly) {
				await new Promise(r => setTimeout(r, 2_500));
				return { id: `browser-fwd-draft-${Date.now()}`, mode: "draft" };
			}
			await this.#clickSendButton(page);
			return { id: `browser-fwd-sent-${Date.now()}`, mode: "sent" };
		});
	}

	async manageMessage(
		messageId: string,
		action: "archive" | "mark_read" | "mark_unread" | "star" | "unstar" | "trash",
	): Promise<void> {
		const cleanId = messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		await this.#withGmailPage(url, async page => {
			await page.waitForSelector("h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 400));

			if (action === "star" || action === "unstar") {
				await page.evaluate((wantStar: boolean) => {
					const starBtn = document.querySelector('span[aria-label*="starred" i], div[aria-label*="star" i]');
					if (!(starBtn instanceof HTMLElement)) return;
					const label = (starBtn.getAttribute("aria-label") ?? "").toLowerCase();
					const isStarred = label.includes("starred") && !label.includes("not starred");
					if (wantStar !== isStarred) starBtn.click();
				}, action === "star");
				await new Promise(r => setTimeout(r, 1_000));
				return;
			}

			const tooltipMap: Record<string, string[]> = {
				archive: ["Archive"],
				mark_read: ["Mark as read"],
				mark_unread: ["Mark as unread"],
				trash: ["Delete"],
			};
			const targets = tooltipMap[action] ?? [];
			await page.evaluate((labels: string[]) => {
				const btns = Array.from(document.querySelectorAll('div[role="button"], button'));
				const btn = btns.find(el => {
					const tip = el.getAttribute("data-tooltip") ?? el.getAttribute("aria-label") ?? "";
					return labels.some(l => tip.toLowerCase() === l.toLowerCase()) && (el as HTMLElement).offsetParent !== null;
				});
				if (btn instanceof HTMLElement) btn.click();
			}, targets);
			await new Promise(r => setTimeout(r, 1_500));
		});
	}

	async modifyLabels(messageId: string, addLabels?: string[], removeLabels?: string[]): Promise<void> {
		const adds = (addLabels ?? []).map(l => l.toUpperCase());
		const removes = (removeLabels ?? []).map(l => l.toUpperCase());
		if (removes.includes("INBOX")) await this.manageMessage(messageId, "archive");
		if (removes.includes("UNREAD")) await this.manageMessage(messageId, "mark_read");
		if (adds.includes("UNREAD")) await this.manageMessage(messageId, "mark_unread");
		if (adds.includes("STARRED")) await this.manageMessage(messageId, "star");
		if (removes.includes("STARRED")) await this.manageMessage(messageId, "unstar");
		if (adds.includes("TRASH")) await this.manageMessage(messageId, "trash");
	}

	async #clickSendButton(page: Page): Promise<void> {
		const clicked = await page.evaluate(() => {
			const btn =
				document.querySelector('div[role="button"][data-tooltip^="Send"]') ??
				document.querySelector('div[role="button"][aria-label^="Send"]');
			if (btn instanceof HTMLElement) {
				btn.click();
				return true;
			}
			return false;
		});
		if (!clicked) {
			await page.keyboard.down("Control");
			await page.keyboard.press("Enter");
			await page.keyboard.up("Control");
		}
		await new Promise(r => setTimeout(r, 3_000));
	}

	async #uploadAttachments(page: Page, filePaths: string[]): Promise<void> {
		const resolved = filePaths.map(p => path.resolve(p));
		for (const fp of resolved) {
			if (!fs.existsSync(fp)) {
				throw new Error(`Attachment file not found: ${fp}`);
			}
		}
		const fileInput =
			(await page.$('input[type="file"][name="Filedata"]')) ?? (await page.$('input[type="file"]'));
		if (!fileInput) {
			throw new Error("Could not locate Gmail file attachment input.");
		}
		await fileInput.uploadFile(...resolved);
		// Wait for Gmail attachment upload progress bars to finish
		const deadline = Date.now() + 25_000;
		while (Date.now() < deadline) {
			const uploading = await page
				.evaluate(() => document.querySelectorAll('div[role="progressbar"]').length > 0)
				.catch(() => false);
			if (!uploading) break;
			await new Promise(r => setTimeout(r, 400));
		}
		await new Promise(r => setTimeout(r, 1_000));
	}

	async #fillComposeDialog(
		page: Page,
		options: { to: string; subject: string; body: string; cc?: string; bcc?: string; attachments?: string[] },
	): Promise<void> {
		// Wait for compose dialog inputs
		await page.waitForSelector('input[name="subjectbox"]', { timeout: 15_000 });
		const toInput =
			(await page.$('input[aria-label="To recipients"]')) ??
			(await page.$('input[peoplekit-id]')) ??
			(await page.$('textarea[name="to"]'));
		if (!toInput) {
			throw new Error("Could not locate Gmail compose 'To' input.");
		}
		await toInput.click();
		await toInput.type(options.to, { delay: 15 });
		await page.keyboard.press("Enter");

		if (options.cc?.trim()) {
			await page.evaluate(() => {
				const btn = document.querySelector('span[aria-label*="Add Cc" i], span[data-tooltip*="Add Cc" i]');
				if (btn instanceof HTMLElement) btn.click();
			});
			await new Promise(r => setTimeout(r, 300));
			const ccInput = (await page.$('input[aria-label="CC recipients"]')) ?? (await page.$('textarea[name="cc"]'));
			if (ccInput) {
				await ccInput.click();
				await ccInput.type(options.cc, { delay: 15 });
				await page.keyboard.press("Enter");
			}
		}

		if (options.bcc?.trim()) {
			await page.evaluate(() => {
				const btn = document.querySelector('span[aria-label*="Add Bcc" i], span[data-tooltip*="Add Bcc" i]');
				if (btn instanceof HTMLElement) btn.click();
			});
			await new Promise(r => setTimeout(r, 300));
			const bccInput =
				(await page.$('input[aria-label="BCC recipients"]')) ?? (await page.$('textarea[name="bcc"]'));
			if (bccInput) {
				await bccInput.click();
				await bccInput.type(options.bcc, { delay: 15 });
				await page.keyboard.press("Enter");
			}
		}

		const subjectInput = await page.$('input[name="subjectbox"]');
		if (subjectInput) {
			await subjectInput.click();
			const inserted = await page.evaluate((text: string) => document.execCommand("insertText", false, text), options.subject);
			if (!inserted) await subjectInput.type(options.subject);
		}

		const bodyBox =
			(await page.$('div[role="textbox"][aria-label="Message Body"]')) ??
			(await page.$('div[aria-label="Message Body"]'));
		if (bodyBox) {
			await bodyBox.click();
			const inserted = await page.evaluate((text: string) => document.execCommand("insertText", false, text), options.body);
			if (!inserted) await bodyBox.type(options.body);
		}

		if (options.attachments?.length) {
			await this.#uploadAttachments(page, options.attachments);
		}
	}
}
