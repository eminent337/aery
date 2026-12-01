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
import type { Browser, Page } from "puppeteer-core";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";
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

async function launchGmailChromium(options: { profileDir: string; headless: boolean }): Promise<Browser> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	const args = [
		"--disable-blink-features=AutomationControlled",
		"--no-first-run",
		"--no-default-browser-check",
		"--window-size=1280,840",
	];
	return puppeteer.launch({
		executablePath,
		headless: options.headless,
		userDataDir: options.profileDir,
		ignoreDefaultArgs: ["--enable-automation"],
		defaultViewport: options.headless ? { width: 1280, height: 840 } : null,
		args,
	});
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
	const browser = await launchGmailChromium({ profileDir: options.profileDir, headless: false });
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

export class GmailBrowserClient {
	readonly #profileDir: string;
	readonly #knownEmail?: string;

	constructor(options: { profileDir: string; email?: string }) {
		this.#profileDir = options.profileDir;
		this.#knownEmail = options.email;
	}

	async #withGmailPage<T>(url: string, fn: (page: Page) => Promise<T>): Promise<T> {
		const browser = await launchGmailChromium({ profileDir: this.#profileDir, headless: true });
		try {
			const pages = await browser.pages();
			const page = pages[0] ?? (await browser.newPage());
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });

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
				await new Promise(r => setTimeout(r, 500));
			}
			// Give Gmail SPA a short beat to render dynamic rows
			await new Promise(r => setTimeout(r, 1_500));
			return await fn(page);
		} finally {
			await browser.close().catch(() => {});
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

	async createDraft(options: { to: string; subject: string; body: string }): Promise<{ id: string; messageId: string }> {
		return this.#withGmailPage(`${GMAIL_INBOX_URL}?compose=new`, async page => {
			await this.#fillComposeDialog(page, options);
			// Wait for Gmail auto-save draft
			await new Promise(r => setTimeout(r, 2_500));
			return { id: `browser-draft-${Date.now()}`, messageId: `browser-draft-${Date.now()}` };
		});
	}

	async sendMessage(options: { to: string; subject: string; body: string }): Promise<{ id: string; threadId: string }> {
		return this.#withGmailPage(`${GMAIL_INBOX_URL}?compose=new`, async page => {
			await this.#fillComposeDialog(page, options);
			// Click Gmail Send button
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
			return { id: `browser-sent-${Date.now()}`, threadId: `browser-sent-${Date.now()}` };
		});
	}

	async #fillComposeDialog(page: Page, options: { to: string; subject: string; body: string }): Promise<void> {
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

		const subjectInput = await page.$('input[name="subjectbox"]');
		if (subjectInput) {
			await subjectInput.click();
			await subjectInput.type(options.subject, { delay: 10 });
		}

		const bodyBox =
			(await page.$('div[role="textbox"][aria-label="Message Body"]')) ??
			(await page.$('div[aria-label="Message Body"]'));
		if (bodyBox) {
			await bodyBox.click();
			await bodyBox.type(options.body, { delay: 5 });
		}
	}
}
