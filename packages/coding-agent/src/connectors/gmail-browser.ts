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

/**
 * Format a schedule date/time to match Gmail's active locale inputs in the
 * Schedule Send date/time picker (US "Dec 21, 2026" / "1:30 PM" vs. UK/24h
 * "21 Dec 2026" / "13:30", including narrow no-break space `\u202f` before AM/PM).
 */
export function formatGmailScheduleInputs(
	sendAt: string,
	existingDateVal: string,
	existingTimeVal: string,
): { finalDateStr: string; finalTimeStr: string; iso: string } {
	const { dateStr, timeStr, iso } = formatGmailScheduleParts(sendAt);
	const parsedDate = new Date(sendAt.trim());
	const useDayFirst = /^\d{1,2}\s+[A-Za-z]/.test(existingDateVal.trim());
	const finalDateStr = useDayFirst
		? `${parsedDate.getDate()} ${MONTHS_SHORT[parsedDate.getMonth()]} ${parsedDate.getFullYear()}`
		: dateStr;
	const normalizedTime = existingTimeVal.replace(/[\u00a0\u202f]/g, " ").trim();
	const use24Hour = Boolean(normalizedTime) && !/[ap]m/i.test(normalizedTime);
	const finalTimeStr = use24Hour
		? `${String(parsedDate.getHours()).padStart(2, "0")}:${String(parsedDate.getMinutes()).padStart(2, "0")}`
		: timeStr;
	return { finalDateStr, finalTimeStr, iso };
}

/**
 * Normalize a Gmail button label/tooltip/text by stripping Unicode directional
 * marks, collapsing whitespace, and removing trailing keyboard-shortcut hints
 * in parentheses (e.g. `"Discard draft \u202a(Ctrl-Shift-D)\u202c"` -> `"Discard draft"`).
 */
export function normalizeGmailButtonText(raw: string | null | undefined): string {
	if (!raw) return "";
	return raw
		.replace(/[\u200e\u200f\u202a-\u202e]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\s*\([^)]*\)\s*$/, "")
		.trim();
}

/**
 * Return true if any of `ariaLabel`, `tooltip`, or `text` normalized via
 * `normalizeGmailButtonText` matches any target label (case-insensitive).
 */
export function matchGmailToolbarButton(
	meta: { ariaLabel?: string | null; tooltip?: string | null; text?: string | null },
	targets: string[],
): boolean {
	const loweredTargets = targets.map(t => t.toLowerCase());
	const candidates = [meta.ariaLabel, meta.tooltip, meta.text].map(v => normalizeGmailButtonText(v).toLowerCase());
	return candidates.some(c => c.length > 0 && loweredTargets.includes(c));
}

function stripGmailIdPrefix(id: string): string {
	return id.trim().replace(/^#?(?:msg|thread)-[a-z]:/i, "");
}

/**
 * Return true if a Gmail `#drafts` row's `data-*` attribute map matches `targetId`
 * (comparing both raw trimmed values and values with `#msg-x:` / `#thread-x:` stripped).
 */
export function matchesDraftRowId(attrs: Record<string, string | null | undefined>, targetId: string): boolean {
	const rawTarget = targetId.trim();
	if (!rawTarget) return false;
	const strippedTarget = stripGmailIdPrefix(rawTarget);
	const keys = [
		"data-legacy-last-message-id",
		"data-legacy-standalone-draft-id",
		"data-legacy-thread-id",
		"data-message-id",
		"data-standalone-draft-id",
		"data-thread-id",
	];
	for (const key of keys) {
		const val = attrs[key]?.trim();
		if (!val) continue;
		if (val === rawTarget || val === strippedTarget) return true;
		if (stripGmailIdPrefix(val) === strippedTarget) return true;
	}
	return false;
}

export interface GmailThreadMessageCard {
	id: string;
	from: string;
	to: string;
	date: string;
	body: string;
	attachments: string[];
}

/**
 * Pick the primary message card in a Gmail thread view: prefer an exact match
 * against `requestedId` (raw or `#msg-x:`-stripped), otherwise fall back to the
 * **last** expanded card (never the first collapsed message).
 */
export function selectPrimaryThreadMessage(
	cards: GmailThreadMessageCard[],
	requestedId: string,
): GmailThreadMessageCard | null {
	if (cards.length === 0) return null;
	const rawTarget = requestedId.trim();
	const strippedTarget = stripGmailIdPrefix(rawTarget);
	if (rawTarget) {
		const match = cards.find(card => {
			const cid = card.id.trim();
			if (!cid) return false;
			return cid === rawTarget || cid === strippedTarget || stripGmailIdPrefix(cid) === strippedTarget;
		});
		if (match) return match;
	}
	return cards[cards.length - 1] ?? null;
}

/**
 * Format message bodies from a Gmail thread view. Single-card threads return
 * the plain body; multi-card threads include per-message `From` / `To` / `Date`
 * attribution headers so senders are never conflated.
 */
export function formatThreadBody(cards: GmailThreadMessageCard[]): string {
	if (cards.length === 0) return "";
	if (cards.length === 1) return cards[0]!.body;
	return cards
		.map((card, idx) => {
			const idPart = card.id ? ` [${card.id}]` : "";
			return `--- Message ${idx + 1}${idPart} | From: ${card.from} | To: ${card.to} | Date: ${card.date} ---\n${card.body}`;
		})
		.join("\n\n");
}

/**
 * Extract the lowercased email address from a header string such as
 * `"Name <addr@example.com>"` or `"addr@example.com"`.
 */
export function extractEmailAddress(raw: string | null | undefined): string {
	if (!raw) return "";
	const match = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
	return match ? match[0].toLowerCase() : "";
}

/**
 * Return true if `selfEmail` is present, `recipients` is non-empty, and every
 * recipient's extracted email address equals `selfEmail`.
 */
export function isOnlySelfRecipients(recipients: string[], selfEmail?: string): boolean {
	const selfAddr = extractEmailAddress(selfEmail);
	if (!selfAddr) return false;
	const parsed = recipients.map(r => extractEmailAddress(r)).filter(Boolean);
	if (parsed.length === 0) return false;
	return parsed.every(addr => addr === selfAddr);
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
				} else if (url.includes("/#all/") && current.includes("/#all/") && url !== current) {
					const prevSig = await this.#captureLoadedThreadSignature(page);
					await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
					await this.#waitForThreadTransition(page, url, prevSig);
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

	async #captureLoadedThreadSignature(page: Page): Promise<string> {
		return page
			.evaluate(() => {
				const subj = (document.querySelector("h2.hP")?.textContent ?? "").trim();
				const ids = Array.from(document.querySelectorAll("div.adn[data-legacy-message-id], div[data-message-id]"))
					.map(el => el.getAttribute("data-legacy-message-id") ?? el.getAttribute("data-message-id") ?? "")
					.filter(Boolean);
				if (!subj && ids.length === 0) return "";
				return `${subj}::${ids.join(",")}`;
			})
			.catch(() => "");
	}

	async #waitForThreadTransition(page: Page, targetUrl: string, prevSig: string): Promise<void> {
		const rawId = decodeURIComponent(targetUrl.split("/#all/")[1]?.split(/[?#]/)[0] ?? "").trim();
		const strippedId = stripGmailIdPrefix(rawId);
		const deadline = Date.now() + 4_000;
		while (Date.now() < deadline) {
			const st = await page
				.evaluate(
					(expectedId: string, expectedStripped: string) => {
						if (location.hash.startsWith("#drafts")) return { isDrafts: true, sig: "", matched: false };
						const subj = (document.querySelector("h2.hP")?.textContent ?? "").trim();
						const ids = Array.from(document.querySelectorAll("div.adn[data-legacy-message-id], div[data-message-id]"))
							.map(el => el.getAttribute("data-legacy-message-id") ?? el.getAttribute("data-message-id") ?? "")
							.filter(Boolean);
						const sig = subj || ids.length > 0 ? `${subj}::${ids.join(",")}` : "";
						const matched =
							Boolean(expectedId) &&
							ids.some(id => {
								const stripped = id.replace(/^#?(?:msg|thread)-[a-z]:/i, "");
								return id === expectedId || id === expectedStripped || stripped === expectedStripped;
							});
						return { isDrafts: false, sig, matched };
					},
					rawId,
					strippedId,
				)
				.catch(() => ({ isDrafts: false, sig: "", matched: false }));
			if (st.isDrafts || st.matched || (st.sig && st.sig !== prevSig)) return;
			await new Promise(r => setTimeout(r, 150));
		}
		// Still showing the previous thread's DOM; force a clean full load of the target thread.
		await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => {});
		await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
	}

	async getMessage(messageId: string): Promise<GmailMessageDetail> {
		const cleanId = messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			const waitDeadline = Date.now() + 15_000;
			while (Date.now() < waitDeadline) {
				const ready = await page
					.evaluate(() => {
						const hasVisibleCard = Array.from(
							document.querySelectorAll("div.adn[data-legacy-message-id], div[data-message-id]"),
						).some(el => {
							const r = el.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						});
						return hasVisibleCard || Boolean(document.querySelector("h2.hP, .a3s"));
					})
					.catch(() => false);
				if (ready) break;
				await new Promise(r => setTimeout(r, 200));
			}
			await new Promise(r => setTimeout(r, 500));
			const detail = await page.evaluate(() => {
				const formatAddr = (email: string, name: string, skipMe: boolean): string => {
					const e = email.trim();
					const n = name.trim();
					if (!e) return n;
					if (!n || n.toLowerCase() === e.toLowerCase() || (skipMe && n.toLowerCase() === "me")) return e;
					return `${n} <${e}>`;
				};
				const subject = (document.querySelector("h2.hP")?.textContent ?? "").trim();
				const rawCards = Array.from(
					document.querySelectorAll("div.adn[data-legacy-message-id], div[data-message-id]"),
				).filter(el => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				});
				const seen = new Set<Element>();
				const cardEls = rawCards.filter(el => {
					if (seen.has(el)) return false;
					// Skip nested wrappers whose ancestor is already in the card list
					for (const prev of seen) {
						if (prev.contains(el)) return false;
					}
					seen.add(el);
					return true;
				});

				const cards = cardEls.map(el => {
					const id = el.getAttribute("data-legacy-message-id") ?? el.getAttribute("data-message-id") ?? "";
					const gD = el.querySelector(".gD[email]") ?? el.querySelector("span.gD");
					const from = formatAddr(gD?.getAttribute("email") ?? "", gD?.textContent ?? "", false);
					const toSeen = new Set<string>();
					const toList: string[] = [];
					for (const g2 of Array.from(el.querySelectorAll(".g2[email]"))) {
						const addr = (g2.getAttribute("email") ?? "").trim();
						if (!addr || toSeen.has(addr.toLowerCase())) continue;
						toSeen.add(addr.toLowerCase());
						toList.push(formatAddr(addr, g2.textContent ?? "", true));
					}
					const date = (
						el.querySelector(".g3")?.getAttribute("title") ??
						el.querySelector(".g3")?.textContent ??
						""
					).trim();
					const body = Array.from(el.querySelectorAll(".a3s.aiL, .a3s"))
						.map(n => (n as HTMLElement).innerText?.trim() ?? n.textContent?.trim() ?? "")
						.filter(Boolean)
						.join("\n\n");
					const attachments = Array.from(el.querySelectorAll(".aQH span.aV3"))
						.map(n => (n.textContent ?? "").trim())
						.filter(Boolean);
					return { id, from, to: toList.join(", "), date, body, attachments };
				});

				if (cards.length > 0) {
					return { subject, cards };
				}

				// Fallback if Gmail did not mount div.adn cards: pick the LAST visible sender/date (never the first collapsed one).
				const visibleGDs = Array.from(document.querySelectorAll(".gD[email], span.gD")).filter(el => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				});
				const lastGD = visibleGDs[visibleGDs.length - 1];
				const from = formatAddr(lastGD?.getAttribute("email") ?? "", lastGD?.textContent ?? "", false);
				const g2Nodes = Array.from(document.querySelectorAll(".g2[email]"));
				const lastTo = g2Nodes.length > 0
					? Array.from(new Set(g2Nodes.map(n => (n.getAttribute("email") ?? "").trim()).filter(Boolean))).join(", ")
					: "";
				const visibleDates = Array.from(document.querySelectorAll(".g3")).filter(el => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				});
				const lastDate = visibleDates[visibleDates.length - 1];
				const date = (lastDate?.getAttribute("title") ?? lastDate?.textContent ?? "").trim();
				const body = Array.from(document.querySelectorAll(".a3s.aiL, .a3s"))
					.filter(n => {
						const r = n.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					})
					.map(n => (n as HTMLElement).innerText?.trim() ?? n.textContent?.trim() ?? "")
					.filter(Boolean)
					.join("\n\n");
				const attachments = Array.from(document.querySelectorAll(".aQH span.aV3"))
					.map(n => (n.textContent ?? "").trim())
					.filter(Boolean);
				return {
					subject,
					cards: [{ id: "", from, to: lastTo, date, body, attachments }],
				};
			});

			const primary = selectPrimaryThreadMessage(detail.cards, cleanId);
			const attachments = Array.from(new Set(detail.cards.flatMap(c => c.attachments)));
			const body = formatThreadBody(detail.cards);
			return {
				id: cleanId,
				threadId: cleanId,
				from: primary?.from ?? "",
				to: primary?.to || this.#knownEmail || "",
				subject: detail.subject,
				date: primary?.date ?? "",
				snippet: body.slice(0, 180),
				labelIds: ["INBOX"],
				body,
				attachments,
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
		formatGmailScheduleParts(sendAt);

		// 1. Click visible "More send options" dropdown on the TOPMOST/newest compose dialog
		const moreBox = await this.#pollBox(
			page,
			() => {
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
			},
			10_000,
		);
		if (!moreBox) {
			throw new Error("Could not find Gmail 'More send options' dropdown for Schedule Send.");
		}
		await page.mouse.click(moreBox.x, moreBox.y);

		// 2. Poll & click visible "Schedule send" menu item
		const schedBox = await this.#pollBox(
			page,
			() => {
				const items = Array.from(document.querySelectorAll('div[selector="scheduledSend"], div[role="menuitem"]')).filter(
					el => /schedule send/i.test(el.textContent ?? "") && el.getBoundingClientRect().width > 0,
				);
				const vis = items[items.length - 1];
				if (!vis) return null;
				vis.scrollIntoView({ block: "center", inline: "nearest" });
				const r = vis.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			},
			10_000,
		);
		if (!schedBox) {
			throw new Error("Could not find 'Schedule send' menu item in Gmail.");
		}
		await page.mouse.click(schedBox.x, schedBox.y);

		// 3. Poll & click "Pick date & time" / "Select date and time" (supports en-US and en-GB locales)
		const pickBox = await this.#pollBox(
			page,
			() => {
				const nodes = Array.from(document.querySelectorAll('button, div[role="button"], div[role="menuitem"], div'));
				const pick = nodes.find(
					el =>
						/^(pick|select|choose)\s+date\s*(&|and)\s*time$/i.test((el.textContent ?? "").trim()) &&
						el.children.length <= 2 &&
						el.getBoundingClientRect().width > 0,
				);
				if (!pick) return null;
				pick.scrollIntoView({ block: "center", inline: "nearest" });
				const r = pick.getBoundingClientRect();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
			},
			10_000,
		);
		if (!pickBox) {
			throw new Error("Could not find 'Pick date & time' / 'Select date and time' button in Gmail Schedule Send modal.");
		}
		await page.mouse.click(pickBox.x, pickBox.y);

		// 4. Strictly poll the Schedule Send date/time modal (NEVER fall back to `document`)
		const inputInfo = await this.#pollBox(
			page,
			() => {
				const isCompose = (el: Element) => {
					const txt = el.textContent ?? "";
					return /^\s*Compose:/i.test(txt) || Boolean(el.querySelector('input[name="subjectbox"]'));
				};
				const allDialogs = Array.from(document.querySelectorAll('div[aria-modal="true"], div[role="dialog"]')).filter(d => {
					const r = d.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && !isCompose(d);
				});
				// Prefer aria-modal dialogs with explicit Date/Time inputs, then matching modal text
				const modal =
					allDialogs.find(
						d =>
							d.querySelector('input[aria-label="Date" i]') && d.querySelector('input[aria-label="Time" i]'),
					) ??
					allDialogs.find(
						d =>
							d.getAttribute("aria-modal") === "true" &&
							d.querySelectorAll('input[type="text"], input:not([type])').length >= 2 &&
							/pick date|select date|choose date|schedule send/i.test(d.textContent ?? ""),
					);
				if (!modal) return null;

				const explicitDate = modal.querySelector('input[aria-label="Date" i]') as HTMLInputElement | null;
				const explicitTime = modal.querySelector('input[aria-label="Time" i]') as HTMLInputElement | null;
				let dateInput: HTMLInputElement | undefined =
					explicitDate && explicitDate.getBoundingClientRect().width > 0 ? explicitDate : undefined;
				let timeInput: HTMLInputElement | undefined =
					explicitTime && explicitTime.getBoundingClientRect().width > 0 ? explicitTime : undefined;
				if (!dateInput || !timeInput) {
					const textInputs = Array.from(modal.querySelectorAll('input[type="text"], input:not([type])')).filter(
						el => el.getBoundingClientRect().width > 0,
					) as HTMLInputElement[];
					if (textInputs.length < 2) return null;
					dateInput = dateInput ?? textInputs[0];
					timeInput = timeInput ?? textInputs[1];
				}
				if (!dateInput || !timeInput) return null;
				dateInput.scrollIntoView({ block: "center", inline: "nearest" });
				timeInput.scrollIntoView({ block: "center", inline: "nearest" });
				const dr = dateInput.getBoundingClientRect();
				const tr = timeInput.getBoundingClientRect();
				return [
					{ x: dr.x + dr.width / 2, y: dr.y + dr.height / 2, value: dateInput.value },
					{ x: tr.x + tr.width / 2, y: tr.y + tr.height / 2, value: timeInput.value },
				];
			},
			10_000,
		);
		if (!inputInfo || inputInfo.length < 2) {
			throw new Error("Could not locate date/time inputs in Gmail Schedule Send dialog.");
		}
		const { finalDateStr, finalTimeStr, iso } = formatGmailScheduleInputs(
			sendAt,
			inputInfo[0]!.value ?? "",
			inputInfo[1]!.value ?? "",
		);

		await page.mouse.click(inputInfo[0]!.x, inputInfo[0]!.y, { count: 3 });
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await page.keyboard.type(finalDateStr, { delay: 15 });

		await page.mouse.click(inputInfo[1]!.x, inputInfo[1]!.y, { count: 3 });
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await page.keyboard.type(finalTimeStr, { delay: 15 });
		await page.keyboard.press("Tab");
		await new Promise(r => setTimeout(r, 450));

		// 5. Poll confirm "Schedule send" button inside the active modal, check enabled/error state, and verify closure
		const readConfirmState = () => {
			const isCompose = (el: Element) => {
				const txt = el.textContent ?? "";
				return /^\s*Compose:/i.test(txt) || Boolean(el.querySelector('input[name="subjectbox"]'));
			};
			const allDialogs = Array.from(document.querySelectorAll('div[aria-modal="true"], div[role="dialog"]')).filter(d => {
				const r = d.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && !isCompose(d);
			});
			const prioritized = [
				...allDialogs.filter(
					d =>
						d.getAttribute("aria-modal") === "true" &&
						Boolean(d.querySelector('input[aria-label="Date" i], input[aria-label="Time" i]')),
				),
				...allDialogs.filter(d => d.getAttribute("aria-modal") === "true"),
				...allDialogs,
			];
			for (const modal of prioritized) {
				const btns = Array.from(modal.querySelectorAll('button, div[role="button"]')).filter(el => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				});
				const confirmBtn = btns.find(el => {
					const text = (el.textContent ?? "").trim();
					const label = (el.getAttribute("aria-label") ?? "").trim();
					const name = el.getAttribute("name") ?? "";
					return /^schedule send$/i.test(text) || /^schedule send$/i.test(label) || name === "datetimepicker_dialog_confirm";
				});
				if (!confirmBtn) continue;
				confirmBtn.scrollIntoView({ block: "center", inline: "nearest" });
				const r = confirmBtn.getBoundingClientRect();
				const disabled =
					(confirmBtn instanceof HTMLButtonElement && confirmBtn.disabled) ||
					confirmBtn.getAttribute("aria-disabled") === "true";
				const alertEl = modal.querySelector('[role="alert"], .error, .Zy');
				const alertText = (alertEl?.textContent ?? "").trim();
				return { x: r.x + r.width / 2, y: r.y + r.height / 2, disabled, errorText: alertText };
			}
			return null;
		};

		const confirmBox = await this.#pollBox(page, readConfirmState, 10_000);
		if (!confirmBox) {
			throw new Error("Could not click confirm 'Schedule send' button.");
		}
		let activeConfirm = confirmBox;
		if (activeConfirm.disabled) {
			const enabledDeadline = Date.now() + 2_000;
			while (Date.now() < enabledDeadline && activeConfirm.disabled) {
				await new Promise(r => setTimeout(r, 150));
				const next = await page.evaluate(readConfirmState).catch(() => null);
				if (next) activeConfirm = next;
			}
			if (activeConfirm.disabled) {
				const detail = activeConfirm.errorText ? ` (${activeConfirm.errorText})` : "";
				throw new Error(`Gmail confirm 'Schedule send' button is disabled for "${finalDateStr} ${finalTimeStr}"${detail}.`);
			}
		}

		await page.mouse.click(activeConfirm.x, activeConfirm.y);

		// Verify modal closed or confirmation toast appeared; retry once with direct DOM click if still open
		const verifyDeadline = Date.now() + 5_000;
		const startedAt = Date.now();
		let didDomRetry = false;
		while (Date.now() < verifyDeadline) {
			const status = await page
				.evaluate(() => {
					const hasToast = Array.from(document.querySelectorAll('div[role="alert"], span.bAq')).some(el =>
						/message scheduled|send scheduled|scheduled for/i.test(el.textContent ?? ""),
					);
					const modalOpen = Array.from(document.querySelectorAll('div[aria-modal="true"]')).some(d => {
						const r = d.getBoundingClientRect();
						return (
							r.width > 0 &&
							r.height > 0 &&
							Boolean(d.querySelector('input[aria-label="Date" i], input[aria-label="Time" i]'))
						);
					});
					const modalErr = Array.from(document.querySelectorAll('div[aria-modal="true"] [role="alert"]'))
						.map(el => (el.textContent ?? "").trim())
						.filter(Boolean)
						.join(" ");
					return { hasToast, modalOpen, modalErr };
				})
				.catch(() => ({ hasToast: false, modalOpen: true, modalErr: "" }));

			if (status.hasToast || !status.modalOpen) {
				await new Promise(r => setTimeout(r, 500));
				return { scheduledFor: `${finalDateStr} ${finalTimeStr} (${iso})` };
			}
			if (status.modalErr && Date.now() - startedAt > 800) {
				throw new Error(`Gmail rejected scheduled send for "${finalDateStr} ${finalTimeStr}": ${status.modalErr}`);
			}
			if (!didDomRetry && Date.now() - startedAt > 1_200) {
				didDomRetry = true;
				await page
					.evaluate(() => {
						const modals = Array.from(document.querySelectorAll('div[aria-modal="true"]')).filter(d => {
							const r = d.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						});
						for (const m of modals) {
							const btn = Array.from(m.querySelectorAll('button, div[role="button"]')).find(el => {
								const text = (el.textContent ?? "").trim();
								const name = el.getAttribute("name") ?? "";
								return /^schedule send$/i.test(text) || name === "datetimepicker_dialog_confirm";
							});
							if (btn instanceof HTMLElement) {
								btn.click();
								return true;
							}
						}
						return false;
					})
					.catch(() => false);
			}
			await new Promise(r => setTimeout(r, 200));
		}
		throw new Error(
			`Gmail Schedule Send dialog stayed open after clicking confirm 'Schedule send' for "${finalDateStr} ${finalTimeStr}".`,
		);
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

	async #waitForDraftsList(page: Page, timeoutMs = 18_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const state = await page
				.evaluate(() => {
					const mains = Array.from(document.querySelectorAll('div[role="main"]'));
					const activeMain = mains.find(m => (m as HTMLElement).offsetParent !== null) ?? mains[0];
					const rowCount = activeMain ? activeMain.querySelectorAll("tr.zA").length : 0;
					const emptyCell = activeMain?.querySelector("td.TC")?.textContent?.trim() ?? "";
					return { rowCount, hasEmptyState: emptyCell.length > 0 };
				})
				.catch(() => ({ rowCount: 0, hasEmptyState: false }));
			if (state.rowCount > 0 || state.hasEmptyState) return;
			await new Promise(r => setTimeout(r, 400));
		}
	}

	async #findDraftRowState(
		page: Page,
		cleanId: string,
	): Promise<{ found: boolean; checked: boolean; cbX: number; cbY: number; otherChecked: Array<{ x: number; y: number }> }> {
		return page.evaluate((targetId: string) => {
			const rawTarget = targetId.trim();
			const strippedTarget = rawTarget.replace(/^#?(?:msg|thread)-[a-z]:/i, "");
			const idKeys = [
				"data-legacy-last-message-id",
				"data-legacy-standalone-draft-id",
				"data-legacy-thread-id",
				"data-message-id",
				"data-standalone-draft-id",
				"data-thread-id",
			];
			const rowMatches = (tr: Element): boolean => {
				const nodes = [
					tr,
					...Array.from(
						tr.querySelectorAll(
							"[data-legacy-thread-id],[data-thread-id],[data-legacy-last-message-id],[data-message-id],[data-standalone-draft-id],[data-legacy-standalone-draft-id]",
						),
					),
				];
				for (const node of nodes) {
					for (const key of idKeys) {
						const val = node.getAttribute(key)?.trim();
						if (!val) continue;
						const strippedVal = val.replace(/^#?(?:msg|thread)-[a-z]:/i, "");
						if (val === rawTarget || val === strippedTarget || strippedVal === strippedTarget) {
							return true;
						}
					}
				}
				return false;
			};

			const mains = Array.from(document.querySelectorAll('div[role="main"]'));
			const activeMain = mains.find(m => (m as HTMLElement).offsetParent !== null) ?? mains[0];
			if (!activeMain) return { found: false, checked: false, cbX: 0, cbY: 0, otherChecked: [] };

			const rows = Array.from(activeMain.querySelectorAll("tr.zA"));
			let targetRow: Element | null = null;
			const otherChecked: Array<{ x: number; y: number }> = [];
			for (const tr of rows) {
				if (!targetRow && rowMatches(tr)) {
					targetRow = tr;
					continue;
				}
				const otherCb = tr.querySelector('div[role="checkbox"][aria-checked="true"]');
				if (otherCb) {
					const r = otherCb.getBoundingClientRect();
					if (r.width > 0 && r.height > 0) {
						otherChecked.push({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
					}
				}
			}
			if (!targetRow) return { found: false, checked: false, cbX: 0, cbY: 0, otherChecked };
			targetRow.scrollIntoView({ block: "center" });
			const cb = targetRow.querySelector('div[role="checkbox"]');
			if (!cb) return { found: true, checked: false, cbX: 0, cbY: 0, otherChecked };
			const r = cb.getBoundingClientRect();
			return {
				found: true,
				checked: cb.getAttribute("aria-checked") === "true",
				cbX: r.x + r.width / 2,
				cbY: r.y + r.height / 2,
				otherChecked,
			};
		}, cleanId);
	}

	async #findVisibleToolbarButton(
		page: Page,
		targets: string[],
		timeoutMs = 5_000,
	): Promise<{ x: number; y: number; label: string } | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const found = await page
				.evaluate((targetLabels: string[]) => {
					const norm = (raw: string | null | undefined): string => {
						if (!raw) return "";
						return raw
							.replace(/[\u200e\u200f\u202a-\u202e]/g, "")
							.replace(/\s+/g, " ")
							.trim()
							.replace(/\s*\([^)]*\)\s*$/, "")
							.trim()
							.toLowerCase();
					};
					const lowered = targetLabels.map(t => t.toLowerCase());
					const btns = Array.from(document.querySelectorAll('div[role="button"], button'));
					for (const el of btns) {
						if (el.closest('div[role="dialog"], div[role="alertdialog"]')) continue;
						const r = el.getBoundingClientRect();
						if (r.width <= 0 || r.height <= 0) continue;
						const aria = norm(el.getAttribute("aria-label"));
						const tip = norm(el.getAttribute("data-tooltip"));
						const txt = norm(el.textContent);
						const matched = [aria, tip, txt].find(c => c.length > 0 && lowered.includes(c));
						if (matched) {
							(el as HTMLElement).scrollIntoView({ block: "center" });
							const r2 = el.getBoundingClientRect();
							if (r2.width > 0 && r2.height > 0) {
								return { x: r2.x + r2.width / 2, y: r2.y + r2.height / 2, label: matched };
							}
						}
					}
					return null;
				}, targets)
				.catch(() => null);
			if (found) return found;
			await new Promise(r => setTimeout(r, 120));
		}
		return null;
	}

	async #clickDiscardConfirmIfPresent(page: Page): Promise<void> {
		await new Promise(r => setTimeout(r, 400));
		const confirmBox = await page
			.evaluate(() => {
				const dialogs = Array.from(document.querySelectorAll('div[role="alertdialog"], div[role="dialog"]')).filter(
					d => !d.querySelector('input[name="subjectbox"]'),
				);
				for (const dlg of dialogs) {
					const btns = Array.from(dlg.querySelectorAll('button, div[role="button"]'));
					for (const btn of btns) {
						const r = btn.getBoundingClientRect();
						if (r.width <= 0 || r.height <= 0) continue;
						const label = (btn.textContent ?? btn.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim().toLowerCase();
						if (label === "ok" || label === "discard" || label === "confirm") {
							return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
						}
					}
				}
				return null;
			})
			.catch(() => null);
		if (confirmBox) {
			await page.mouse.click(confirmBox.x, confirmBox.y);
		}
	}

	async #reloadDraftsPage(page: Page): Promise<void> {
		try {
			await page.reload({ waitUntil: "domcontentloaded", timeout: 25_000 });
		} catch {
			// Gmail's SPA/service worker can occasionally stall page.reload(); force a clean server load.
			await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => {});
			await page.goto("https://mail.google.com/mail/u/0/#drafts", { waitUntil: "domcontentloaded", timeout: 30_000 });
		}
		await this.#waitForDraftsList(page);
	}

	async #deleteDraftOnPage(page: Page, cleanId: string): Promise<{ id: string; deleted: boolean }> {
		if (!page.url().includes("#drafts")) {
			await page.goto("https://mail.google.com/mail/u/0/#drafts", { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await this.#closeStaleComposeDialogs(page);
		await this.#waitForDraftsList(page);

		let state = await this.#findDraftRowState(page, cleanId);
		if (!state.found) {
			await this.#reloadDraftsPage(page);
			state = await this.#findDraftRowState(page, cleanId);
		}
		if (!state.found) {
			throw new Error(`Gmail draft "${cleanId}" was not found in #drafts.`);
		}

		// Safety guard: uncheck any other selected draft rows so no unintended draft is discarded.
		for (const other of state.otherChecked) {
			await page.mouse.click(other.x, other.y);
			await new Promise(r => setTimeout(r, 150));
		}

		const ensureChecked = async (): Promise<void> => {
			let cur = await this.#findDraftRowState(page, cleanId);
			if (!cur.found) return;
			if (cur.cbX <= 0 && cur.cbY <= 0) {
				throw new Error(`Could not locate checkbox for Gmail draft "${cleanId}".`);
			}
			if (!cur.checked) {
				await page.mouse.click(cur.cbX, cur.cbY);
			}
			const checkDeadline = Date.now() + 3_000;
			let retried = false;
			while (Date.now() < checkDeadline) {
				await new Promise(r => setTimeout(r, 150));
				cur = await this.#findDraftRowState(page, cleanId);
				if (!cur.found || cur.checked) return;
				if (!retried && cur.cbX > 0 && cur.cbY > 0) {
					retried = true;
					await page.mouse.click(cur.cbX, cur.cbY);
				}
			}
			throw new Error(`Failed to select checkbox for Gmail draft "${cleanId}".`);
		};

		const waitForRowGone = async (timeoutMs: number): Promise<boolean> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const cur = await this.#findDraftRowState(page, cleanId).catch(() => ({ found: true }));
				if (!cur.found) return true;
				await new Promise(r => setTimeout(r, 250));
			}
			return false;
		};

		await ensureChecked();
		const discardBtn = await this.#findVisibleToolbarButton(page, ["Discard drafts", "Discard draft"], 5_000);
		if (!discardBtn) {
			throw new Error(`Could not find visible 'Discard drafts' toolbar button for draft "${cleanId}".`);
		}
		await page.mouse.click(discardBtn.x, discardBtn.y);
		await this.#clickDiscardConfirmIfPresent(page);

		let gone = await waitForRowGone(6_000);
		if (!gone) {
			await ensureChecked();
			const retryBtn = await this.#findVisibleToolbarButton(page, ["Discard drafts", "Discard draft"], 5_000);
			if (retryBtn) {
				await page.mouse.click(retryBtn.x, retryBtn.y);
				await this.#clickDiscardConfirmIfPresent(page);
				gone = await waitForRowGone(4_000);
			}
		}

		// Allow Gmail's discard RPC to commit, then reload #drafts fresh to verify server-side deletion.
		await new Promise(r => setTimeout(r, 800));
		await this.#reloadDraftsPage(page);
		const afterReload = await this.#findDraftRowState(page, cleanId);
		if (afterReload.found) {
			throw new Error(`Gmail draft "${cleanId}" still exists on the server after clicking 'Discard drafts'.`);
		}
		return { id: cleanId, deleted: true };
	}

	async deleteDraft(messageId: string): Promise<{ id: string; deleted: boolean }> {
		const cleanId = messageId.trim();
		return this.#withGmailPage("https://mail.google.com/mail/u/0/#drafts", async page => {
			return this.#deleteDraftOnPage(page, cleanId);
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
		to?: string;
		replyAll?: boolean;
		attachments?: string[];
		draftOnly?: boolean;
	}): Promise<{ id: string; mode: "sent" | "draft"; to: string }> {
		const cleanId = options.messageId.trim();
		const url = `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleanId)}`;
		return this.#withGmailPage(url, async page => {
			await page.waitForSelector("div.adn[data-legacy-message-id], h2.hP, .a3s", { timeout: 15_000 }).catch(() => {});
			await new Promise(r => setTimeout(r, 500));

			const replyBtnBox = await page.evaluate(
				(targetId: string, replyAll: boolean) => {
					const rawTarget = targetId.trim();
					const strippedTarget = rawTarget.replace(/^#?(?:msg|thread)-[a-z]:/i, "");
					const targetRe = replyAll ? /^reply all$/i : /^reply$/i;
					const findLastVisibleReply = (root: ParentNode): HTMLElement | null => {
						const candidates = Array.from(
							root.querySelectorAll('span[role="link"], div[role="button"], button'),
						).filter(el => {
							const r = el.getBoundingClientRect();
							if (r.width <= 0 || r.height <= 0) return false;
							const text = (el.textContent ?? "").trim();
							const label = (el.getAttribute("aria-label") ?? el.getAttribute("data-tooltip") ?? "").trim();
							return targetRe.test(text) || targetRe.test(label);
						});
						const last = candidates[candidates.length - 1];
						return last instanceof HTMLElement ? last : null;
					};

					const cards = Array.from(
						document.querySelectorAll("div.adn[data-legacy-message-id], div[data-message-id]"),
					).filter(el => {
						const r = el.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					});
					let btn: HTMLElement | null = null;
					if (rawTarget) {
						const matchingCard = cards.find(el => {
							const lid = el.getAttribute("data-legacy-message-id") ?? "";
							const mid = el.getAttribute("data-message-id") ?? "";
							const sMid = mid.replace(/^#?(?:msg|thread)-[a-z]:/i, "");
							return lid === rawTarget || lid === strippedTarget || mid === rawTarget || sMid === strippedTarget;
						});
						if (matchingCard) btn = findLastVisibleReply(matchingCard);
					}
					if (!btn && cards.length > 0) {
						btn = findLastVisibleReply(cards[cards.length - 1]!);
					}
					if (!btn) {
						btn = findLastVisibleReply(document);
					}
					if (!btn) return null;
					btn.scrollIntoView({ block: "center" });
					const r = btn.getBoundingClientRect();
					return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
				},
				cleanId,
				Boolean(options.replyAll),
			);
			if (replyBtnBox) {
				await page.mouse.click(replyBtnBox.x, replyBtnBox.y);
			} else {
				await page.keyboard.press(options.replyAll ? "a" : "r");
			}

			await page.waitForSelector('div[role="textbox"][aria-label="Message Body"]', { timeout: 12_000 });
			await new Promise(r => setTimeout(r, 350));

			const readInlineRecipients = async (): Promise<string[]> =>
				page.evaluate(() => {
					const bodyBox = document.querySelector('div[role="textbox"][aria-label="Message Body"]');
					const container =
						bodyBox?.closest('div.M9, form, div[role="region"], table.aoP') ?? document;
					const seen = new Set<string>();
					const out: string[] = [];
					const add = (raw: string | null | undefined) => {
						if (!raw) return;
						const m = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
						if (!m) return;
						const addr = m[0].toLowerCase();
						if (!seen.has(addr)) {
							seen.add(addr);
							out.push(addr);
						}
					};
					for (const el of Array.from(
						container.querySelectorAll(
							'.aoD.hl [email], .aoD.hl [data-hovercard-id], [name="to"] [data-hovercard-id], [name="to"] [email], div[data-hovercard-id*="@"]',
						),
					)) {
						add(el.getAttribute("data-hovercard-id") ?? el.getAttribute("email"));
					}
					if (out.length === 0) {
						for (const el of Array.from(container.querySelectorAll(".aoD.hl span[email], span[email]"))) {
							add(el.getAttribute("email"));
						}
					}
					return out;
				});

			let resolvedRecipients = await readInlineRecipients();
			const explicitTo = options.to?.trim();
			if (explicitTo) {
				const wantAddr = extractEmailAddress(explicitTo);
				const summaryBox = await page.evaluate(() => {
					const bodyBox = document.querySelector('div[role="textbox"][aria-label="Message Body"]');
					const container =
						bodyBox?.closest('div.M9, form, div[role="region"], table.aoP') ?? document;
					const input = container.querySelector('input[aria-label="To recipients"], input[peoplekit-id]');
					if (input && (input as HTMLElement).getBoundingClientRect().width > 0) return null;
					const bar = container.querySelector(
						'.aoD.hl, [aria-label*="Recipients" i], [data-tooltip*="Edit recipients" i]',
					);
					if (!(bar instanceof HTMLElement)) return null;
					const r = bar.getBoundingClientRect();
					return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
				});
				if (summaryBox) {
					await page.mouse.click(summaryBox.x, summaryBox.y);
					await new Promise(r => setTimeout(r, 250));
				}

				// Remove any existing recipient chips that do not match the requested explicit `to`.
				for (let attempt = 0; attempt < 8; attempt++) {
					const removeBox = await page.evaluate((keepEmail: string) => {
						const bodyBox = document.querySelector('div[role="textbox"][aria-label="Message Body"]');
						const container =
							bodyBox?.closest('div.M9, form, div[role="region"], table.aoP') ?? document;
						const chips = Array.from(container.querySelectorAll('div[data-hovercard-id*="@"]'));
						for (const chip of chips) {
							const addr = (chip.getAttribute("data-hovercard-id") ?? "").toLowerCase();
							if (keepEmail && addr === keepEmail) continue;
							const rm = chip.querySelector(
								'div[role="button"][aria-label^="Remove" i], button[aria-label^="Remove" i], [data-tooltip^="Remove" i], .afX',
							);
							if (rm instanceof HTMLElement) {
								const r = rm.getBoundingClientRect();
								if (r.width > 0 && r.height > 0) {
									return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
								}
							}
						}
						return null;
					}, wantAddr);
					if (!removeBox) break;
					await page.mouse.click(removeBox.x, removeBox.y);
					await new Promise(r => setTimeout(r, 150));
				}

				const toInputBox = await page.evaluate(() => {
					const bodyBox = document.querySelector('div[role="textbox"][aria-label="Message Body"]');
					const container =
						bodyBox?.closest('div.M9, form, div[role="region"], table.aoP') ?? document;
					const input = container.querySelector('input[aria-label="To recipients"], input[peoplekit-id]');
					if (!(input instanceof HTMLElement)) return null;
					const r = input.getBoundingClientRect();
					return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
				});
				if (!toInputBox) {
					throw new Error(`Could not locate 'To' recipient input in Gmail inline reply editor to set "${explicitTo}".`);
				}
				await page.mouse.click(toInputBox.x, toInputBox.y);
				await page.keyboard.type(explicitTo, { delay: 10 });
				await page.keyboard.press("Enter");
				await new Promise(r => setTimeout(r, 250));
				resolvedRecipients = await readInlineRecipients();
				if (wantAddr && !resolvedRecipients.includes(wantAddr)) {
					resolvedRecipients = [wantAddr];
				}
			} else if (isOnlySelfRecipients(resolvedRecipients, this.#knownEmail)) {
				// Self-reply safety guard: discard unsent inline reply box cleanly before throwing.
				const discardBox = await page.evaluate(() => {
					const bodyBox = document.querySelector('div[role="textbox"][aria-label="Message Body"]');
					const container =
						bodyBox?.closest('div.M9, form, div[role="region"], table.aoP') ?? document;
					const btn = container.querySelector(
						'div[role="button"][aria-label*="Discard draft" i], button[aria-label*="Discard draft" i], div[role="button"][data-tooltip*="Discard draft" i]',
					);
					if (!(btn instanceof HTMLElement)) return null;
					const r = btn.getBoundingClientRect();
					return r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
				});
				if (discardBox) {
					await page.mouse.click(discardBox.x, discardBox.y);
					await new Promise(r => setTimeout(r, 300));
				}
				throw new Error(
					`Gmail inline reply is addressed only to your own account (${this.#knownEmail}). Pass 'to' explicitly to reply to the intended recipient.`,
				);
			}

			const bodyBox = await page.$('div[role="textbox"][aria-label="Message Body"]');
			if (!bodyBox) throw new Error("Could not open inline reply editor in Gmail.");
			await bodyBox.click();
			await bodyBox.type(options.body, { delay: 5 });

			if (options.attachments?.length) {
				await this.#uploadAttachments(page, options.attachments);
			}
			const resolvedTo = explicitTo || resolvedRecipients.join(", ");
			if (options.draftOnly) {
				await new Promise(r => setTimeout(r, 2_500));
				return { id: `browser-reply-draft-${Date.now()}`, mode: "draft", to: resolvedTo };
			}
			await this.#clickSendButton(page);
			return { id: `browser-reply-sent-${Date.now()}`, mode: "sent", to: resolvedTo };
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
			const waitDeadline = Date.now() + 10_000;
			let hasThreadView = false;
			while (Date.now() < waitDeadline) {
				const st = await page
					.evaluate(() => ({
						hash: location.hash,
						hasThread: Boolean(document.querySelector("h2.hP, .a3s")),
					}))
					.catch(() => ({ hash: "", hasThread: false }));
				if (st.hasThread) {
					hasThreadView = true;
					break;
				}
				if (st.hash.startsWith("#drafts")) {
					break;
				}
				await new Promise(r => setTimeout(r, 250));
			}
			await new Promise(r => setTimeout(r, 400));

			if (action === "star" || action === "unstar") {
				const wantStar = action === "star";
				const starInfo = await page
					.evaluate(() => {
						const starBtn = Array.from(
							document.querySelectorAll('span[aria-label*="starred" i], div[aria-label*="star" i]'),
						).find(el => {
							const r = el.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						});
						if (!(starBtn instanceof HTMLElement)) return null;
						const label = (starBtn.getAttribute("aria-label") ?? "").toLowerCase();
						const isStarred = label.includes("starred") && !label.includes("not starred");
						const r = starBtn.getBoundingClientRect();
						return { x: r.x + r.width / 2, y: r.y + r.height / 2, isStarred };
					})
					.catch(() => null);
				if (!starInfo) {
					throw new Error(`Could not find visible star button for Gmail message "${cleanId}".`);
				}
				if (wantStar !== starInfo.isStarred) {
					await page.mouse.click(starInfo.x, starInfo.y);
				}
				await new Promise(r => setTimeout(r, 1_000));
				return;
			}

			if (action === "trash") {
				const onDrafts = page.url().includes("#drafts");
				if (onDrafts) {
					await this.#deleteDraftOnPage(page, cleanId);
					return;
				}
				const deleteBtn = await this.#findVisibleToolbarButton(page, ["Delete", "Delete forever"], hasThreadView ? 3_500 : 1_500);
				if (!deleteBtn) {
					if (!hasThreadView) {
						await this.#deleteDraftOnPage(page, cleanId);
						return;
					}
					throw new Error(`Could not find visible 'Delete' toolbar button for Gmail message "${cleanId}".`);
				}
				await page.mouse.click(deleteBtn.x, deleteBtn.y);
				const verifyDeadline = Date.now() + 5_000;
				while (Date.now() < verifyDeadline) {
					const verified = await page
						.evaluate((id: string) => {
							if (!location.hash.includes(id)) return true;
							const alerts = Array.from(document.querySelectorAll('div[role="alert"], .vh'));
							return alerts.some(el => /trash|bin|deleted|discarded/i.test(el.textContent ?? ""));
						}, cleanId)
						.catch(() => false);
					if (verified) return;
					await new Promise(r => setTimeout(r, 200));
				}
				return;
			}

			const tooltipMap: Record<string, string[]> = {
				archive: ["Archive"],
				mark_read: ["Mark as read"],
				mark_unread: ["Mark as unread"],
			};
			const targets = tooltipMap[action] ?? [];
			const btn = await this.#findVisibleToolbarButton(page, targets, 5_000);
			if (!btn) {
				throw new Error(`Could not find visible '${targets.join("/")}' toolbar button for Gmail message "${cleanId}".`);
			}
			await page.mouse.click(btn.x, btn.y);
			await new Promise(r => setTimeout(r, 1_200));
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

	async #pollVisibleComposeBox(
		page: Page,
		selectors: string[],
		timeoutMs = 10_000,
	): Promise<{ x: number; y: number } | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const res = await page
				.evaluate((sels: string[]) => {
					const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(d => {
						const r = d.getBoundingClientRect();
						return r.width > 0 && r.height > 0 && Boolean(d.querySelector('input[name="subjectbox"]'));
					});
					const scope: ParentNode = dialogs[dialogs.length - 1] ?? document;
					for (const sel of sels) {
						const matches = Array.from(scope.querySelectorAll(sel)).filter(el => {
							const r = el.getBoundingClientRect();
							return r.width > 0 && r.height > 0;
						});
						const target = matches[matches.length - 1];
						if (target) {
							target.scrollIntoView({ block: "center", inline: "nearest" });
							const r = target.getBoundingClientRect();
							return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
						}
					}
					return null;
				}, selectors)
				.catch(() => null);
			if (res) return res;
			await new Promise(r => setTimeout(r, 80));
		}
		return null;
	}

	async #uploadAttachments(page: Page, filePaths: string[]): Promise<void> {
		const resolved = filePaths.map(p => path.resolve(p));
		for (const fp of resolved) {
			if (!fs.existsSync(fp)) {
				throw new Error(`Attachment file not found: ${fp}`);
			}
		}
		const beforeCount = await page
			.evaluate(() => {
				const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(d => {
					const r = d.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && Boolean(d.querySelector('input[name="subjectbox"]'));
				});
				const scope: ParentNode = dialogs[dialogs.length - 1] ?? document;
				return scope.querySelectorAll('[aria-label*="Remove attachment" i], div.vq').length;
			})
			.catch(() => 0);

		const fileInputHandle = await page.evaluateHandle(() => {
			const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(d => {
				const r = d.getBoundingClientRect();
				return r.width > 0 && r.height > 0 && Boolean(d.querySelector('input[name="subjectbox"]'));
			});
			const scope: ParentNode = dialogs[dialogs.length - 1] ?? document;
			const scopedInputs = Array.from(scope.querySelectorAll('input[type="file"][name="Filedata"], input[type="file"]'));
			if (scopedInputs.length > 0) return scopedInputs[scopedInputs.length - 1];
			const allInputs = Array.from(document.querySelectorAll('input[type="file"][name="Filedata"], input[type="file"]'));
			return allInputs[allInputs.length - 1] ?? null;
		});
		const fileInput = fileInputHandle.asElement() as import("puppeteer-core").ElementHandle<HTMLInputElement> | null;
		if (!fileInput) {
			await fileInputHandle.dispose().catch(() => {});
			throw new Error("Could not locate Gmail file attachment input.");
		}
		try {
			await fileInput.uploadFile(...resolved);
		} finally {
			await fileInputHandle.dispose().catch(() => {});
		}
		// Give Gmail time to mount progress bars before polling for completion
		await new Promise(r => setTimeout(r, 600));
		const deadline = Date.now() + 30_000;
		const expectedChips = beforeCount + resolved.length;
		while (Date.now() < deadline) {
			const state = await page
				.evaluate(() => {
					const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(d => {
						const r = d.getBoundingClientRect();
						return r.width > 0 && r.height > 0 && Boolean(d.querySelector('input[name="subjectbox"]'));
					});
					const scope: ParentNode = dialogs[dialogs.length - 1] ?? document;
					const uploading = scope.querySelectorAll('div[role="progressbar"]').length > 0;
					const chips = scope.querySelectorAll('[aria-label*="Remove attachment" i], div.vq').length;
					return { uploading, chips };
				})
				.catch(() => ({ uploading: false, chips: expectedChips }));
			if (!state.uploading && state.chips >= expectedChips) break;
			await new Promise(r => setTimeout(r, 400));
		}
		await new Promise(r => setTimeout(r, 500));
	}

	async #fillComposeDialog(
		page: Page,
		options: { to: string; subject: string; body: string; cc?: string; bcc?: string; attachments?: string[] },
	): Promise<void> {
		// Wait for a visible compose dialog and click fields by coordinates so hidden 0x0 nodes never throw
		const subjectBox = await this.#pollVisibleComposeBox(page, ['input[name="subjectbox"]'], 15_000);
		if (!subjectBox) {
			throw new Error("Could not locate visible Gmail compose dialog.");
		}
		const toBox = await this.#pollVisibleComposeBox(
			page,
			['input[aria-label="To recipients"]', "input[peoplekit-id]", 'textarea[name="to"]'],
			8_000,
		);
		if (!toBox) {
			throw new Error("Could not locate Gmail compose 'To' input.");
		}
		await page.mouse.click(toBox.x, toBox.y);
		await page.keyboard.type(options.to, { delay: 15 });
		await page.keyboard.press("Enter");

		if (options.cc?.trim()) {
			const ccToggle = await this.#pollVisibleComposeBox(
				page,
				['span[aria-label*="Add Cc" i]', 'span[data-tooltip*="Add Cc" i]'],
				2_000,
			);
			if (ccToggle) await page.mouse.click(ccToggle.x, ccToggle.y);
			const ccBox = await this.#pollVisibleComposeBox(
				page,
				['input[aria-label="CC recipients"]', 'textarea[name="cc"]'],
				3_000,
			);
			if (ccBox) {
				await page.mouse.click(ccBox.x, ccBox.y);
				await page.keyboard.type(options.cc, { delay: 15 });
				await page.keyboard.press("Enter");
			}
		}

		if (options.bcc?.trim()) {
			const bccToggle = await this.#pollVisibleComposeBox(
				page,
				['span[aria-label*="Add Bcc" i]', 'span[data-tooltip*="Add Bcc" i]'],
				2_000,
			);
			if (bccToggle) await page.mouse.click(bccToggle.x, bccToggle.y);
			const bccBox = await this.#pollVisibleComposeBox(
				page,
				['input[aria-label="BCC recipients"]', 'textarea[name="bcc"]'],
				3_000,
			);
			if (bccBox) {
				await page.mouse.click(bccBox.x, bccBox.y);
				await page.keyboard.type(options.bcc, { delay: 15 });
				await page.keyboard.press("Enter");
			}
		}

		const freshSubjectBox = await this.#pollVisibleComposeBox(page, ['input[name="subjectbox"]'], 4_000);
		if (freshSubjectBox) {
			await page.mouse.click(freshSubjectBox.x, freshSubjectBox.y);
			const inserted = await page.evaluate((text: string) => document.execCommand("insertText", false, text), options.subject);
			if (!inserted) await page.keyboard.type(options.subject);
		}

		const bodyBox = await this.#pollVisibleComposeBox(
			page,
			['div[role="textbox"][aria-label="Message Body"]', 'div[aria-label="Message Body"]'],
			5_000,
		);
		if (bodyBox) {
			await page.mouse.click(bodyBox.x, bodyBox.y);
			const inserted = await page.evaluate((text: string) => document.execCommand("insertText", false, text), options.body);
			if (!inserted) await page.keyboard.type(options.body);
		}

		if (options.attachments?.length) {
			await this.#uploadAttachments(page, options.attachments);
		}
	}
}
