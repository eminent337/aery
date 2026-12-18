/**
 * LinkedIn Persistent Browser Connector (Chromium Profile).
 *
 * Lets the user sign into `https://www.linkedin.com/login` once in a visible
 * Chromium window (`~/.aery/agent/linkedin-browser-profile/`) and lets Aery
 * read profiles, search jobs, read inbox messages, send messages, and publish
 * posts (gated by 1-click TUI approval) without storing passwords in plaintext.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { postmortem } from "@aryee337/aery-utils";
import type { Browser, Page } from "puppeteer-core";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";

const warmLinkedInSessions = new Map<
	string,
	{ browser: Browser; page: Page; idleTimer?: ReturnType<typeof setTimeout> }
>();
const linkedinProfileLocks = new Map<string, Promise<void>>();
const cachedLinkedInProfileBase = new Map<string, string>();
const LINKEDIN_WARM_IDLE_MS = 120_000;
let linkedinCleanupRegistered = false;

export async function closeAllWarmLinkedIn(): Promise<void> {
	for (const [key, sess] of warmLinkedInSessions) {
		if (sess.idleTimer) clearTimeout(sess.idleTimer);
		warmLinkedInSessions.delete(key);
		await sess.browser.close().catch(() => {});
	}
}

export function clearStaleLinkedInLock(profileDir: string): number | null {
	const lockPath = path.join(profileDir, "SingletonLock");
	try {
		const target = fs.readlinkSync(lockPath);
		const pidStr = target.split("-").pop();
		const pid = pidStr ? Number(pidStr) : NaN;
		if (Number.isInteger(pid) && pid > 0) {
			try {
				process.kill(pid, 0);
				return pid;
			} catch {
				fs.rmSync(lockPath, { force: true });
				return null;
			}
		}
	} catch {
		// No SingletonLock
	}
	return null;
}

function ensureLinkedInCleanupHook(): void {
	if (linkedinCleanupRegistered) return;
	linkedinCleanupRegistered = true;
	postmortem.register("linkedin-warm-browsers", () => closeAllWarmLinkedIn());
}

export const LINKEDIN_LOGIN_URL = "https://www.linkedin.com/login";
export const LINKEDIN_FEED_URL = "https://www.linkedin.com/feed/";

export interface LinkedInAuthStatus {
	linked: boolean;
	name?: string;
	linkedAt?: string;
}

export interface LinkedInJobListing {
	title: string;
	company: string;
	location: string;
	url: string;
	meta?: string;
}

export interface LinkedInMessageThread {
	sender: string;
	snippet: string;
	time?: string;
}

export function getLinkedInProfileDir(agentDir: string): string {
	return path.join(agentDir, "linkedin-browser-profile");
}

function getLinkedMarkerPath(profileDir: string): string {
	return path.join(profileDir, ".linked.json");
}

export function getLinkedInAuthStatus(profileDir: string): LinkedInAuthStatus {
	const jsonMarker = getLinkedMarkerPath(profileDir);
	if (fs.existsSync(jsonMarker)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(jsonMarker, "utf8")) as { name?: string; linkedAt?: string };
			return { linked: true, name: parsed.name, linkedAt: parsed.linkedAt };
		} catch {
			return { linked: true };
		}
	}
	if (fs.existsSync(path.join(profileDir, ".linked"))) {
		return { linked: true };
	}
	return { linked: false };
}

export function clearLinkedInAuth(profileDir: string): boolean {
	cachedLinkedInProfileBase.delete(profileDir);
	const warm = warmLinkedInSessions.get(profileDir);
	if (warm) {
		if (warm.idleTimer) clearTimeout(warm.idleTimer);
		warmLinkedInSessions.delete(profileDir);
		void warm.browser.close().catch(() => {});
	}
	if (!fs.existsSync(profileDir)) return false;
	fs.rmSync(profileDir, { recursive: true, force: true });
	return true;
}

async function launchLinkedInChromium(options: { profileDir: string; headless: boolean }): Promise<Browser> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const lockDeadline = Date.now() + 1_500;
	let activePid = clearStaleLinkedInLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		await new Promise(r => setTimeout(r, 150));
		activePid = clearStaleLinkedInLock(options.profileDir);
	}
	if (activePid !== null) {
		throw new Error(
			`LinkedIn browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}). Close the other Aery session or wait for it to finish.`,
		);
	}
	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	return puppeteer.launch({
		executablePath,
		headless: options.headless,
		userDataDir: options.profileDir,
		protocolTimeout: 60_000,
		ignoreDefaultArgs: ["--enable-automation"],
		defaultViewport: options.headless ? { width: 1280, height: 860 } : null,
		args: [
			"--disable-blink-features=AutomationControlled",
			"--disable-popup-blocking",
			"--no-first-run",
			"--no-default-browser-check",
			"--window-size=1280,860",
			"--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		],
	});
}

async function hasLinkedInSession(page: Page): Promise<boolean> {
	const url = page.url();
	if (/linkedin\.com\/(feed|mynetwork|jobs|messaging|in\/|notifications)/i.test(url)) {
		return true;
	}
	const cookies = await page.cookies("https://www.linkedin.com").catch(() => []);
	return cookies.some(c => c.name === "li_at" && Boolean(c.value));
}

async function assertLinkedInReady(page: Page): Promise<void> {
	const url = page.url();
	if (/linkedin\.com\/(login|uas\/login|signup)/i.test(url)) {
		throw new Error(
			"LinkedIn session expired or not signed in. Re-link via /settings -> Connect -> LinkedIn or linkedin(action='connect').",
		);
	}
	if (/linkedin\.com\/checkpoint\/(challenge|lg\/)/i.test(url)) {
		throw new Error(
			"LinkedIn security verification / CAPTCHA checkpoint triggered. Open /settings -> Connect -> LinkedIn to complete verification manually.",
		);
	}
}

/**
 * Open a visible Chromium window to `https://www.linkedin.com/login` so the user
 * can sign in once (including Google SSO / 2FA / verification).
 */
export async function runLinkedInLogin(options: {
	profileDir: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<LinkedInAuthStatus> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	const warm = warmLinkedInSessions.get(options.profileDir);
	if (warm) {
		if (warm.idleTimer) clearTimeout(warm.idleTimer);
		warmLinkedInSessions.delete(options.profileDir);
		await warm.browser.close().catch(() => {});
	}
	cachedLinkedInProfileBase.delete(options.profileDir);
	const browser = await launchLinkedInChromium({ profileDir: options.profileDir, headless: false });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		await page.goto(LINKEDIN_LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		options.onOpened?.(LINKEDIN_LOGIN_URL);

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (!browser.connected) {
				throw new Error("Browser window was closed before LinkedIn sign-in finished.");
			}
			if (await hasLinkedInSession(page)) {
				await new Promise(r => setTimeout(r, 2_000));
				const name = await page
					.evaluate(() => {
						const el =
							document.querySelector(".feed-identity-module__actor-meta a") ??
							document.querySelector(".profile-rail-card__actor-link");
						return (el as HTMLElement | null)?.innerText?.trim() || undefined;
					})
					.catch(() => undefined);
				const status: LinkedInAuthStatus = {
					linked: true,
					...(name ? { name } : {}),
					linkedAt: new Date().toISOString(),
				};
				fs.writeFileSync(getLinkedMarkerPath(options.profileDir), JSON.stringify(status, null, 2), { mode: 0o600 });
				return status;
			}
			await new Promise(r => setTimeout(r, 1_500));
		}
		throw new Error(`LinkedIn login timed out after ${Math.round(timeoutMs / 1000)}s.`);
	} finally {
		await browser.close().catch(() => {});
	}
}

async function withLinkedInPage<T>(profileDir: string, fn: (page: Page) => Promise<T>): Promise<T> {
	if (!getLinkedInAuthStatus(profileDir).linked) {
		throw new Error("LinkedIn is not connected yet. Connect via /settings -> Connect -> LinkedIn or linkedin(action='connect').");
	}
	ensureLinkedInCleanupHook();
	const prev = linkedinProfileLocks.get(profileDir) ?? Promise.resolve();
	let releaseLock!: () => void;
	const nextLock = new Promise<void>(resolve => {
		releaseLock = resolve;
	});
	linkedinProfileLocks.set(profileDir, nextLock);
	await prev;

	try {
		let sess = warmLinkedInSessions.get(profileDir);
		if (sess?.idleTimer) {
			clearTimeout(sess.idleTimer);
			sess.idleTimer = undefined;
		}
		if (!sess || !sess.browser.connected || sess.page.isClosed()) {
			if (sess) {
				warmLinkedInSessions.delete(profileDir);
				await sess.browser.close().catch(() => {});
			}
			const browser = await launchLinkedInChromium({ profileDir, headless: true });
			const pages = await browser.pages();
			const page = pages[0] ?? (await browser.newPage());
			sess = { browser, page };
			warmLinkedInSessions.set(profileDir, sess);
			ProjectorBridge.getInstance().registerPage("linkedin", "LinkedIn", page);
			browser.on("disconnected", () => {
				if (warmLinkedInSessions.get(profileDir) === sess) {
					if (sess?.idleTimer) clearTimeout(sess.idleTimer);
					warmLinkedInSessions.delete(profileDir);
				}
				ProjectorBridge.getInstance().unregisterPage("linkedin");
			});
		}
		const currentSess = sess;
		try {
			return await fn(currentSess.page);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/ProtocolError|timed out|Target closed|Session closed|Execution context was destroyed/i.test(msg)) {
				if (warmLinkedInSessions.get(profileDir) === currentSess) {
					warmLinkedInSessions.delete(profileDir);
					await currentSess.browser.close().catch(() => {});
				}
			}
			throw err;
		} finally {
			if (warmLinkedInSessions.get(profileDir) === currentSess) {
				if (currentSess.idleTimer) clearTimeout(currentSess.idleTimer);
				currentSess.idleTimer = setTimeout(() => {
					if (warmLinkedInSessions.get(profileDir) === currentSess) {
						warmLinkedInSessions.delete(profileDir);
						void currentSess.browser.close().catch(() => {});
					}
				}, LINKEDIN_WARM_IDLE_MS);
				currentSess.idleTimer.unref?.();
			}
		}
	} finally {
		releaseLock();
	}
}

export async function readLinkedInProfile(options: {
	profileDir: string;
	profileUrl?: string;
}): Promise<{ url: string; name: string; headline: string; location: string; text: string }> {
	const targetUrl = options.profileUrl?.trim() || "https://www.linkedin.com/in/me/";
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await page.waitForSelector("main h1, h1, main h2", { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 800));
		await assertLinkedInReady(page);
		return page.evaluate(() => {
			const name = ((document.querySelector("main h1, h1, main h2") as HTMLElement | null)?.innerText ?? "").trim();
			const headline = ((document.querySelector(".text-body-medium") as HTMLElement | null)?.innerText ?? "").trim();
			const location = (
				(document.querySelector(".text-body-small.inline.t-black--light") as HTMLElement | null)?.innerText ?? ""
			).trim();
			const main = document.querySelector("main") as HTMLElement | null;
			const text = (main?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 6000);
			return { url: window.location.href, name, headline, location, text };
		});
	});
}

export async function searchLinkedInJobs(options: {
	profileDir: string;
	query: string;
	location?: string;
	limit?: number;
}): Promise<LinkedInJobListing[]> {
	const maxCount = Math.min(Math.max(options.limit ?? 15, 1), 30);
	const params = new URLSearchParams({ keywords: options.query.trim() });
	if (options.location?.trim()) params.set("location", options.location.trim());
	const url = `https://www.linkedin.com/jobs/search/?${params.toString()}`;

	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await new Promise(r => setTimeout(r, 3_000));
		await assertLinkedInReady(page);

		return page.evaluate((limit: number) => {
			const cards = Array.from(
				document.querySelectorAll("li.jobs-search-results__list-item, div.job-card-container, ul.jobs-search__results-list li"),
			);
			const results: LinkedInJobListing[] = [];
			for (const card of cards) {
				if (results.length >= limit) break;
				const linkEl = card.querySelector("a.job-card-list__title, a[href*='/jobs/view/']") as HTMLAnchorElement | null;
				const title = (linkEl?.innerText ?? (card.querySelector("h3") as HTMLElement | null)?.innerText ?? "").trim();
				const company = (
					(card.querySelector(".job-card-container__primary-description, .artdeco-entity-lockup__subtitle, h4") as HTMLElement | null)
						?.innerText ?? ""
				).trim();
				const location = (
					(card.querySelector(".job-card-container__metadata-wrapper, .job-search-card__location") as HTMLElement | null)
						?.innerText ?? ""
				)
					.replace(/\n+/g, " ")
					.trim();
				const href = linkEl?.href?.split("?")[0] ?? "";
				if (!title) continue;
				results.push({ title, company, location, url: href });
			}
			return results;
		}, maxCount);
	});
}

export async function readLinkedInMessages(options: {
	profileDir: string;
	limit?: number;
}): Promise<{ threads: LinkedInMessageThread[]; activeThreadText: string }> {
	const maxCount = Math.min(Math.max(options.limit ?? 15, 1), 30);
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto("https://www.linkedin.com/messaging/", { waitUntil: "domcontentloaded", timeout: 45_000 });
		await new Promise(r => setTimeout(r, 3_000));
		await assertLinkedInReady(page);

		return page.evaluate((limit: number) => {
			const items = Array.from(document.querySelectorAll("li.msg-conversation-listitem"));
			const threads: LinkedInMessageThread[] = [];
			for (const item of items.slice(0, limit)) {
				const sender = (
					(item.querySelector(".msg-conversation-listitem__participant-names") as HTMLElement | null)?.innerText ?? ""
				).trim();
				const snippet = (
					(item.querySelector(".msg-conversation-card__message-snippet") as HTMLElement | null)?.innerText ?? ""
				)
					.replace(/\s+/g, " ")
					.trim();
				const time = (
					(item.querySelector(".msg-conversation-card__time-stamp") as HTMLElement | null)?.innerText ?? ""
				).trim();
				if (sender || snippet) threads.push({ sender, snippet, time });
			}
			const activePane = document.querySelector(".msg-s-message-list-container, .msg-thread") as HTMLElement | null;
			const activeThreadText = (activePane?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 4000);
			return { threads, activeThreadText };
		}, maxCount);
	});
}

export async function sendLinkedInMessage(options: {
	profileDir: string;
	recipient: string;
	text: string;
}): Promise<{ recipient: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const isProfileUrl = /^https?:\/\/(www\.)?linkedin\.com\/in\//i.test(options.recipient.trim());
		if (isProfileUrl) {
			await page.goto(options.recipient.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
			await new Promise(r => setTimeout(r, 2_500));
			await assertLinkedInReady(page);
			const msgBtn = await page.$('button[aria-label*="Message"], a[href*="/messaging/compose"]');
			if (!msgBtn) {
				throw new Error(`Could not find Message button on ${options.recipient}.`);
			}
			await msgBtn.click();
			await new Promise(r => setTimeout(r, 1_500));
		} else {
			await page.goto("https://www.linkedin.com/messaging/", { waitUntil: "domcontentloaded", timeout: 45_000 });
			await new Promise(r => setTimeout(r, 2_500));
			await assertLinkedInReady(page);
			const searchInput = await page.$('input[aria-label*="Search messages"], input[name="searchTerm"]');
			if (!searchInput) {
				throw new Error("Could not find LinkedIn message search input.");
			}
			await searchInput.click();
			await searchInput.type(options.recipient.trim(), { delay: 20 });
			await page.keyboard.press("Enter");
			await new Promise(r => setTimeout(r, 2_000));
			const firstThread = await page.$("li.msg-conversation-listitem");
			if (!firstThread) {
				throw new Error(`No existing LinkedIn conversation found matching "${options.recipient}". Provide their profile URL (https://www.linkedin.com/in/...) instead.`);
			}
			await firstThread.click();
			await new Promise(r => setTimeout(r, 1_200));
		}

		const box = await page.$('div.msg-form__contenteditable[contenteditable="true"], div[role="textbox"][aria-label*="Write a message"]');
		if (!box) {
			throw new Error("Could not find LinkedIn message compose box.");
		}
		await box.click();
		await box.type(options.text, { delay: 10 });
		await new Promise(r => setTimeout(r, 400));

		const sendBtn = await page.$('button.msg-form__send-button, button[type="submit"].msg-form__send-btn');
		if (sendBtn) {
			await sendBtn.click();
		} else {
			await page.keyboard.press("Enter");
		}
		await new Promise(r => setTimeout(r, 1_500));
		return { recipient: options.recipient };
	});
}

export const LINKEDIN_SUPPORTED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
export const LINKEDIN_MAX_POST_IMAGES = 20;
export const LINKEDIN_SUPPORTED_VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".m4v", ".avi", ".mkv"]);
export const LINKEDIN_MAX_VIDEO_BYTES = 5 * 1024 * 1024 * 1024;

function validateLocalMediaFile(
	abs: string,
	kindLabel: string,
	allowedExts: Set<string>,
	maxBytes?: number,
): fs.Stats {
	if (!fs.existsSync(abs)) {
		throw new Error(`LinkedIn ${kindLabel} file does not exist: ${abs}`);
	}
	const stat = fs.statSync(abs);
	if (!stat.isFile()) {
		throw new Error(`LinkedIn ${kindLabel} path is not a file: ${abs}`);
	}
	if (stat.size <= 0) {
		throw new Error(`LinkedIn ${kindLabel} file is empty (0 bytes): ${abs}`);
	}
	if (maxBytes !== undefined && stat.size > maxBytes) {
		throw new Error(
			`LinkedIn ${kindLabel} file exceeds ${Math.round(maxBytes / (1024 * 1024 * 1024))} GB limit: ${abs}`,
		);
	}
	const ext = path.extname(abs).toLowerCase();
	if (!allowedExts.has(ext)) {
		throw new Error(
			`Unsupported LinkedIn ${kindLabel} format "${ext || "(none)"}" for ${abs}. Supported formats: ${Array.from(allowedExts).join(", ")}.`,
		);
	}
	return stat;
}

/**
 * Validate, deduplicate, and resolve image paths for LinkedIn post attachments.
 */
export function validateLinkedInImagePaths(paths: string[], cwd?: string): string[] {
	const baseDir = cwd ?? process.cwd();
	const resolved: string[] = [];
	const seen = new Set<string>();

	for (const entry of paths) {
		const raw = entry.trim();
		if (!raw) continue;
		const abs = path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
		if (!seen.has(abs)) {
			seen.add(abs);
			resolved.push(abs);
		}
	}

	if (resolved.length > LINKEDIN_MAX_POST_IMAGES) {
		throw new Error(
			`LinkedIn posts support at most ${LINKEDIN_MAX_POST_IMAGES} images per post (got ${resolved.length}).`,
		);
	}

	for (const abs of resolved) {
		validateLocalMediaFile(abs, "image", LINKEDIN_SUPPORTED_IMAGE_EXTENSIONS);
	}

	return resolved;
}

/**
 * Validate and resolve a local video file path for a LinkedIn post attachment.
 */
export function validateLinkedInVideoPath(
	videoPath: string | undefined,
	cwd?: string,
): { path: string; sizeBytes: number } | undefined {
	const raw = videoPath?.trim();
	if (!raw) return undefined;
	const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd ?? process.cwd(), raw);
	const stat = validateLocalMediaFile(abs, "video", LINKEDIN_SUPPORTED_VIDEO_EXTENSIONS, LINKEDIN_MAX_VIDEO_BYTES);
	return { path: abs, sizeBytes: stat.size };
}

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const LINKEDIN_MEDIA_BTN_SELECTORS = [
	'dialog[open] button[aria-label="Media"]',
	'button[aria-label="Media"]',
	'button[aria-label*="Add media" i]',
	'button[aria-label*="Add a photo" i]',
	'button[aria-label*="Add image" i]',
	'button[aria-label*="Add a video" i]',
	'dialog[open] [role="button"][aria-label*="media" i]',
] as const;

const LINKEDIN_FILE_INPUT_SELECTORS = [
	'dialog[open] input[type="file"]',
	'input[type="file"][accept*="image" i]',
	'input[type="file"][accept*="video" i]',
	'input[type="file"][id*="media" i]',
	'input[type="file"]',
] as const;

const LINKEDIN_DIALOG_SELECTOR =
	'div[role="dialog"]:not(.vjs-modal-dialog):not(.vjs-hidden), .share-box-modal, .artdeco-modal';
const LINKEDIN_EDITOR_SELECTOR =
	'div.ql-editor[contenteditable="true"], div.tiptap.ProseMirror[contenteditable="true"], div[role="textbox"][aria-label*="Text editor"], div[role="textbox"][contenteditable="true"], div[role="textbox"]';
const LINKEDIN_IMAGE_PREVIEW_SELECTOR =
	'img[src^="blob:"], img[src^="data:image/"], .share-creation-state__media-preview img, .image-sharing-detour-container img, .share-creation-state__preview img, .update-components-image img, [data-test-media-preview], .media-editor-image';
const LINKEDIN_VIDEO_PREVIEW_SELECTOR =
	'video:not(.vjs-tech)[src^="blob:"], video:not(.vjs-tech) source[src^="blob:"], video:not(.vjs-tech)[src^="data:"], .share-creation-state__video-preview video:not(.vjs-tech), [data-test-video-preview]';

async function findFirstElement(page: Page, selectors: readonly string[]) {
	for (const sel of selectors) {
		const el = await page.$(sel);
		if (el) return el;
	}
	return null;
}

async function applyLinkedInAltTextsBestEffort(page: Page, altTexts: string[]): Promise<void> {
	const cleaned = altTexts.map(t => t.trim()).filter(Boolean);
	if (cleaned.length === 0) return;
	try {
		for (const alt of cleaned) {
			const clickedAlt = await page.evaluate((dialogSel: string) => {
				const root = document.querySelector(dialogSel) ?? document;
				const btns = Array.from(root.querySelectorAll("button"));
				const altBtn = btns.find(btn => {
					const label = (btn.getAttribute("aria-label") ?? "").trim();
					const text = (btn.textContent ?? "").trim();
					return /\balt\b|alternative text/i.test(label) || /^alt$/i.test(text);
				});
				if (!altBtn) return false;
				(altBtn as HTMLElement).click();
				return true;
			}, LINKEDIN_DIALOG_SELECTOR);
			if (!clickedAlt) break;
			await sleepMs(300);
			const filled = await fillModalField(page, ['textarea[id*="alt" i]', "textarea", 'input[type="text"]'], alt, [
				"Alt text",
			]);
			if (filled) {
				await page.evaluate((dialogSel: string) => {
					const root = document.querySelector(dialogSel) ?? document;
					const btns = Array.from(root.querySelectorAll("button"));
					const saveBtn = btns.find(btn => /^(save|add|done)$/i.test((btn.textContent ?? "").trim()));
					if (saveBtn) (saveBtn as HTMLElement).click();
				}, LINKEDIN_DIALOG_SELECTOR);
				await sleepMs(300);
			}
			break;
		}
	} catch {
		// Best-effort only: LinkedIn's ALT modal selectors can vary across A/B builds.
	}
}

/**
 * Attach local media (images or a video) inside an already-open LinkedIn post composer
 * and verify that LinkedIn rendered a media preview before returning.
 */
export async function attachMediaToLinkedInComposer(
	page: Page,
	options: {
		kind: "image" | "video";
		paths: string[];
		altTexts?: string[];
		timeouts?: { inputPollMs?: number; uploadTimeoutMs?: number; previewTimeoutMs?: number };
	},
): Promise<{ attachedCount: number; kind: "image" | "video" }> {
	const { kind, paths, altTexts, timeouts } = options;
	if (paths.length === 0) {
		return { attachedCount: 0, kind };
	}

	const previewSelector = kind === "video" ? LINKEDIN_VIDEO_PREVIEW_SELECTOR : LINKEDIN_IMAGE_PREVIEW_SELECTOR;
	const defaultUploadTimeout = kind === "video" ? 90_000 : 20_000;
	const defaultPreviewTimeout = kind === "video" ? 20_000 : 8_000;

	let uploadTriggered = false;
	const mediaBtn = await findFirstElement(page, LINKEDIN_MEDIA_BTN_SELECTORS);

	const chooserPromise = page.waitForFileChooser({ timeout: 3_500 }).catch(() => null);
	if (mediaBtn) {
		await mediaBtn.click();
		uploadTriggered = true;
	} else {
		const clickedViaDom = await page.evaluate((dialogSel: string) => {
			const dialogs = Array.from(document.querySelectorAll(dialogSel));
			const root =
				dialogs.find(d =>
					Boolean(
						d.querySelector(
							'[role="textbox"], div.ql-editor, div.tiptap.ProseMirror, button[aria-label="Media"], button[aria-label*="Add media" i], button[aria-label*="Add a video" i]',
						),
					),
				) ?? document;
			const buttons = Array.from(root.querySelectorAll('button, [role="button"]'));
			const match = buttons.find(btn => {
				const rect = btn.getBoundingClientRect();
				if (rect.width <= 0 && rect.height <= 0) return false;
				const aria = (btn.getAttribute("aria-label") ?? "").trim();
				const txt = (btn.textContent ?? "").trim();
				return (
					/^(media|photo|image|video)$/i.test(aria) ||
					/^(media|photo|image|video)$/i.test(txt) ||
					/add\s*(a\s*)?(media|photo|image|video)/i.test(`${aria} ${txt}`)
				);
			});
			if (!match) return false;
			(match as HTMLElement).click();
			return true;
		}, LINKEDIN_DIALOG_SELECTOR);
		if (clickedViaDom) {
			uploadTriggered = true;
		}
	}

	const chooser = uploadTriggered ? await chooserPromise : null;
	if (chooser) {
		await chooser.accept(paths);
	} else {
		// Path B: LinkedIn opened an intermediate media modal with a file input or "Upload from computer" button.
		let uploadedViaInput = false;
		const inputDeadline = Date.now() + (timeouts?.inputPollMs ?? 4_000);
		while (Date.now() <= inputDeadline) {
			const fileInput = await findFirstElement(page, LINKEDIN_FILE_INPUT_SELECTORS);
			if (fileInput) {
				await (fileInput as unknown as { uploadFile: (...filePaths: string[]) => Promise<void> }).uploadFile(
					...paths,
				);
				uploadedViaInput = true;
				break;
			}
			if (Date.now() >= inputDeadline) break;
			await sleepMs(200);
		}

		if (!uploadedViaInput) {
			const detourChooserPromise = page.waitForFileChooser({ timeout: 5_000 }).catch(() => null);
			const clickedUploadTrigger = await page.evaluate((dialogSel: string) => {
				const root = document.querySelector(dialogSel) ?? document;
				const candidates = Array.from(root.querySelectorAll("button, label, a"));
				const trigger = candidates.find(el => {
					const rect = el.getBoundingClientRect();
					if (rect.width <= 0 && rect.height <= 0) return false;
					const text = `${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`;
					return /upload from computer|select (?:images|video|files) to share|choose files/i.test(text);
				});
				if (!trigger) return false;
				(trigger as HTMLElement).click();
				return true;
			}, LINKEDIN_DIALOG_SELECTOR);

			if (clickedUploadTrigger) {
				const detourChooser = await detourChooserPromise;
				if (detourChooser) {
					await detourChooser.accept(paths);
					uploadedViaInput = true;
				}
			}

			if (!uploadedViaInput) {
				throw new Error("Could not locate LinkedIn media upload button or file input in post composer.");
			}
		}
	}

	// Wait for upload processing: either a Next/Done editor step or preview + Post button.
	let editorState: "next" | "ready" | "waiting" = "waiting";
	const uploadDeadline = Date.now() + (timeouts?.uploadTimeoutMs ?? defaultUploadTimeout);
	while (Date.now() <= uploadDeadline) {
		editorState = await page.evaluate(
			(dialogSel: string, previewSel: string) => {
				const dialogs = Array.from(document.querySelectorAll(dialogSel));
				const root =
					dialogs.find(d =>
						Boolean(
							d.querySelector(
								`${previewSel}, button.share-actions__primary-action, [role="textbox"], div.tiptap.ProseMirror`,
							) || Array.from(d.querySelectorAll("button")).some(b => /^(next|done|post)$/i.test((b.textContent ?? "").trim())),
						),
					) ?? document;
				const buttons = Array.from(root.querySelectorAll("button"));
				const isEnabled = (btn: HTMLButtonElement) =>
					!btn.disabled && btn.getAttribute("aria-disabled") !== "true";
				const nextBtn = buttons.find(btn => {
					const text = (btn.textContent ?? "").trim();
					return /^(next|done)$/i.test(text) && !/^post$/i.test(text) && !btn.className.includes("vjs-") && isEnabled(btn);
				});
				if (nextBtn) return "next";

				const previews = root.querySelectorAll(previewSel).length;
				const postBtn =
					(root.querySelector("button.share-actions__primary-action") as HTMLButtonElement | null) ??
					buttons.find(btn => /^post$/i.test((btn.textContent ?? "").trim()));
				if (previews > 0 && postBtn) return "ready";
				return "waiting";
			},
			LINKEDIN_DIALOG_SELECTOR,
			previewSelector,
		);
		if (editorState !== "waiting" || Date.now() >= uploadDeadline) break;
		await sleepMs(300);
	}

	if (kind === "image" && altTexts && altTexts.length > 0) {
		await applyLinkedInAltTextsBestEffort(page, altTexts);
	}

	if (editorState === "next") {
		await page.evaluate((dialogSel: string) => {
			const dialogs = Array.from(document.querySelectorAll(dialogSel));
			const root =
				dialogs.find(d =>
					Array.from(d.querySelectorAll("button")).some(b => /^(next|done)$/i.test((b.textContent ?? "").trim())),
				) ?? document;
			const buttons = Array.from(root.querySelectorAll("button"));
			const nextBtn = buttons.find(btn => {
				const text = (btn.textContent ?? "").trim();
				return (
					/^(next|done)$/i.test(text) &&
					!/^post$/i.test(text) &&
					!btn.className.includes("vjs-") &&
					!btn.disabled &&
					btn.getAttribute("aria-disabled") !== "true"
				);
			});
			if (nextBtn) (nextBtn as HTMLElement).click();
		}, LINKEDIN_DIALOG_SELECTOR);

		const editorDeadline = Date.now() + 10_000;
		while (Date.now() <= editorDeadline) {
			const editorVisible = await page.evaluate((editorSel: string) => {
				const el = document.querySelector(editorSel);
				if (!el) return false;
				const rect = el.getBoundingClientRect();
				return rect.width > 0 && rect.height > 0;
			}, LINKEDIN_EDITOR_SELECTOR);
			if (editorVisible || Date.now() >= editorDeadline) break;
			await sleepMs(200);
		}
	}

	// Fail-closed preview verification inside the composer before ever submitting.
	let previewCount = 0;
	const previewDeadline = Date.now() + (timeouts?.previewTimeoutMs ?? defaultPreviewTimeout);
	while (Date.now() <= previewDeadline) {
		previewCount = await page.evaluate(
			(dialogSel: string, previewSel: string) => {
				const dialogs = Array.from(document.querySelectorAll(dialogSel));
				const composerDialog = dialogs.find(d => Boolean(d.querySelector(previewSel)));
				const target = composerDialog ?? document;
				return target.querySelectorAll(previewSel).length;
			},
			LINKEDIN_DIALOG_SELECTOR,
			previewSelector,
		);
		if (previewCount > 0 || Date.now() >= previewDeadline) break;
		await sleepMs(200);
	}

	if (previewCount === 0) {
		throw new Error(
			`LinkedIn ${kind} upload did not produce a preview in the post composer; aborting instead of publishing text-only.`,
		);
	}

	return { attachedCount: Math.max(previewCount, paths.length), kind };
}

/**
 * Attach one or more local images inside an already-open LinkedIn post composer
 * dialog and verify that LinkedIn rendered a media preview before returning.
 */
export async function attachImagesToLinkedInComposer(
	page: Page,
	imagePaths: string[],
	altTexts?: string[],
	timeouts?: { inputPollMs?: number; uploadTimeoutMs?: number; previewTimeoutMs?: number },
): Promise<{ attachedCount: number }> {
	const res = await attachMediaToLinkedInComposer(page, {
		kind: "image",
		paths: imagePaths,
		altTexts,
		timeouts,
	});
	return { attachedCount: res.attachedCount };
}

export async function createLinkedInPost(options: {
	profileDir: string;
	text?: string;
	images?: string[];
	videoPath?: string;
	altTexts?: string[];
	cwd?: string;
}): Promise<{ posted: boolean; imageCount: number; hasVideo: boolean }> {
	const resolvedImages = validateLinkedInImagePaths(options.images ?? [], options.cwd);
	const resolvedVideo = validateLinkedInVideoPath(options.videoPath, options.cwd);
	if (resolvedVideo && resolvedImages.length > 0) {
		throw new Error(
			"LinkedIn posts cannot mix images and video in the same post. Provide either images/image_path or video_path.",
		);
	}
	const trimmedText = options.text?.trim() ?? "";
	if (!trimmedText && resolvedImages.length === 0 && !resolvedVideo) {
		throw new Error("LinkedIn post requires text, images, or a video.");
	}

	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(LINKEDIN_FEED_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await sleepMs(2_500);
		await assertLinkedInReady(page);

		// Poll up to 8s for 'Start a post' (LinkedIn may hydrate feed asynchronously).
		let startBtn = await findFirstElement(page, [
			'button.share-box-feed-entry__trigger',
			'button[aria-label*="Start a post"]',
			'[role="button"][aria-label*="Start a post"]',
		]);
		if (!startBtn) {
			const startDeadline = Date.now() + 8_000;
			while (Date.now() <= startDeadline) {
				startBtn = await findFirstElement(page, [
					'button.share-box-feed-entry__trigger',
					'button[aria-label*="Start a post"]',
					'[role="button"][aria-label*="Start a post"]',
				]);
				if (startBtn || Date.now() >= startDeadline) break;
				await sleepMs(300);
			}
		}
		if (!startBtn) {
			const clickedStartFallback = await page.evaluate(() => {
				const els = Array.from(document.querySelectorAll('button, [role="button"]'));
				const match = els.find(el => {
					const r = el.getBoundingClientRect();
					if (r.width <= 0 || r.height <= 0) return false;
					const txt = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
					return /^start a post$/i.test(txt);
				});
				if (!match) return false;
				(match as HTMLElement).click();
				return true;
			});
			if (!clickedStartFallback) {
				throw new Error("Could not find 'Start a post' button on LinkedIn feed.");
			}
		} else {
			await startBtn.click();
		}

		// Wait up to 12s for the post composer media button or text editor to hydrate.
		const composerDeadline = Date.now() + 12_000;
		while (Date.now() <= composerDeadline) {
			const ready = await page.evaluate((editorSel: string) => {
				return Boolean(
					document.querySelector('button[aria-label="Media"], button[aria-label*="Add media" i]') ||
						document.querySelector(editorSel),
				);
			}, LINKEDIN_EDITOR_SELECTOR);
			if (ready || Date.now() >= composerDeadline) break;
			await sleepMs(250);
		}

		if (resolvedVideo) {
			await attachMediaToLinkedInComposer(page, { kind: "video", paths: [resolvedVideo.path] });
		} else if (resolvedImages.length > 0) {
			await attachMediaToLinkedInComposer(page, {
				kind: "image",
				paths: resolvedImages,
				altTexts: options.altTexts,
			});
		}

		if (trimmedText) {
			const editor = await findFirstElement(page, [
				'dialog[open] div[role="textbox"]',
				'div.ql-editor[contenteditable="true"]',
				'div[role="textbox"][aria-label*="Text editor"]',
				'div[role="textbox"][contenteditable="true"]',
				'div.tiptap.ProseMirror[contenteditable="true"]',
			]);
			if (!editor) {
				throw new Error("Could not find LinkedIn post editor.");
			}
			await editor.click();
			await editor.type(options.text ?? trimmedText, { delay: 10 });
			await sleepMs(400);
		}

		// Wait for the 'Post' button to become present and enabled (longer for video upload/processing).
		let postReady = false;
		const postBtnDeadline = Date.now() + (resolvedVideo ? 60_000 : 15_000);
		while (Date.now() <= postBtnDeadline) {
			postReady = await page.evaluate((dialogSel: string) => {
				const dialogs = Array.from(document.querySelectorAll(dialogSel));
				const root =
					dialogs.find(d =>
						Boolean(
							d.querySelector("button.share-actions__primary-action") ||
								Array.from(d.querySelectorAll("button")).some(b => /^post$/i.test((b.textContent ?? "").trim())),
						),
					) ?? document;
				const primary = root.querySelector("button.share-actions__primary-action") as HTMLButtonElement | null;
				const postBtn =
					primary ??
					(Array.from(root.querySelectorAll("button")).find(btn => /^post$/i.test((btn.textContent ?? "").trim())) as
						| HTMLButtonElement
						| undefined) ??
					null;
				if (!postBtn) return false;
				return !postBtn.disabled && postBtn.getAttribute("aria-disabled") !== "true";
			}, LINKEDIN_DIALOG_SELECTOR);
			if (postReady || Date.now() >= postBtnDeadline) break;
			await sleepMs(250);
		}
		if (!postReady) {
			throw new Error("Could not find enabled LinkedIn 'Post' submit button.");
		}

		const primaryPostBtn = await page.$("button.share-actions__primary-action");
		if (primaryPostBtn) {
			await primaryPostBtn.click();
		} else {
			await page.evaluate((dialogSel: string) => {
				const dialogs = Array.from(document.querySelectorAll(dialogSel));
				const root =
					dialogs.find(d =>
						Array.from(d.querySelectorAll("button")).some(b => /^post$/i.test((b.textContent ?? "").trim())),
					) ?? document;
				const postBtn = Array.from(root.querySelectorAll("button")).find(btn =>
					/^post$/i.test((btn.textContent ?? "").trim()),
				);
				if (postBtn) (postBtn as HTMLElement).click();
			}, LINKEDIN_DIALOG_SELECTOR);
		}

		// Wait for the composer route/dialog to close so media upload completes cleanly.
		const closeDeadline = Date.now() + (resolvedVideo ? 30_000 : 10_000);
		while (Date.now() <= closeDeadline) {
			const composerOpen = await page.evaluate(
				(dialogSel: string, editorSel: string) =>
					window.location.href.includes("/sharing/compose") ||
					Boolean(document.querySelector(dialogSel)?.querySelector(editorSel)) ||
					Boolean(document.querySelector('button[aria-label="Media"]')),
				LINKEDIN_DIALOG_SELECTOR,
				LINKEDIN_EDITOR_SELECTOR,
			);
			if (!composerOpen) break;
			if (Date.now() >= closeDeadline) break;
			await sleepMs(300);
		}
		await sleepMs(1_500);
		return { posted: true, imageCount: resolvedImages.length, hasVideo: Boolean(resolvedVideo) };
	});
}

async function resolveLinkedInProfileBase(page: Page, profileDir?: string): Promise<string> {
	const cached = profileDir ? cachedLinkedInProfileBase.get(profileDir) : undefined;
	if (cached) return cached;
	await page.goto("https://www.linkedin.com/in/me/", { waitUntil: "domcontentloaded", timeout: 45_000 });
	const deadline = Date.now() + 15_000;
	let resolved = page.url().split("?")[0].replace(/\/?$/, "/");
	while (Date.now() < deadline && (!/\/in\/[^/]+\/$/.test(resolved) || resolved.endsWith("/in/me/"))) {
		await new Promise(r => setTimeout(r, 250));
		resolved = page.url().split("?")[0].replace(/\/?$/, "/");
	}
	await assertLinkedInReady(page);
	if (profileDir && /\/in\/[^/]+\/$/.test(resolved) && !resolved.endsWith("/in/me/")) {
		cachedLinkedInProfileBase.set(profileDir, resolved);
	}
	return resolved;
}

async function fillModalField(page: Page, selectors: string[], value: string, labelNames: string[] = []): Promise<boolean> {
	return page.evaluate(
		(sels: string[], val: string, labels: string[]) => {
			const isVisible = (el: Element) => {
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			};
			let target: HTMLInputElement | HTMLTextAreaElement | null = null;
			for (const sel of sels) {
				const all = Array.from(document.querySelectorAll(sel));
				const vis = all.find(isVisible) ?? all[0];
				if (vis instanceof HTMLInputElement || vis instanceof HTMLTextAreaElement) {
					target = vis;
					break;
				}
			}
			if (!target && labels.length > 0) {
				const labelEls = Array.from(document.querySelectorAll("label, p, span, h2, h3"));
				for (const name of labels) {
					const re = new RegExp(`^${name}\\*?\\s*$`, "i");
					const lbl = labelEls.find(el => re.test((el.textContent ?? "").trim()));
					if (!lbl) continue;
					if (lbl instanceof HTMLLabelElement && lbl.htmlFor) {
						const byFor = document.getElementById(lbl.htmlFor);
						if (byFor instanceof HTMLInputElement || byFor instanceof HTMLTextAreaElement) {
							target = byFor;
							break;
						}
					}
					let cur: HTMLElement | null = lbl.parentElement;
					for (let depth = 0; depth < 3 && cur; depth += 1) {
						const candidates = Array.from(
							cur.querySelectorAll("input:not([type='hidden']):not([type='radio']):not([type='checkbox']), textarea"),
						).filter(el => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) as Array<
							HTMLInputElement | HTMLTextAreaElement
						>;
						if (candidates.length === 1) {
							target = candidates[0];
							break;
						}
						if (candidates.length > 1) {
							const afterLabel = candidates.find(
								el => (lbl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
							);
							if (afterLabel) {
								target = afterLabel;
								break;
							}
						}
						cur = cur.parentElement;
					}
					if (target) break;
				}
			}
			if (!target) return false;
			target.focus();
			const proto = target instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
			const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
			if (setter) setter.call(target, val);
			else target.value = val;
			target.dispatchEvent(new Event("input", { bubbles: true }));
			target.dispatchEvent(new Event("change", { bubbles: true }));
			return true;
		},
		selectors,
		value,
		labelNames,
	);
}

async function clickModalSaveButton(page: Page): Promise<boolean> {
	return page.evaluate(() => {
		const isVisible = (el: Element) => {
			const r = el.getBoundingClientRect();
			return r.width > 0 && r.height > 0;
		};
		const candidates = Array.from(document.querySelectorAll("button"));
		const saveBtn = candidates.find(el => isVisible(el) && /^save$/i.test((el.textContent ?? "").trim()));
		if (!(saveBtn instanceof HTMLElement)) return false;
		saveBtn.scrollIntoView({ block: "center" });
		saveBtn.click();
		return true;
	});
}

async function waitAndFillModalField(
	page: Page,
	selectors: string[],
	value: string,
	labelNames: string[] = [],
	timeoutMs = 25_000,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const ok = await fillModalField(page, selectors, value, labelNames);
		if (ok) return true;
		await new Promise(r => setTimeout(r, 250));
	}
	return false;
}

async function fillTipTapOrTextbox(page: Page, selectors: string[], value: string, timeoutMs = 25_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const targetInfo = await page.evaluate((sels: string[]) => {
			for (const sel of sels) {
				const els = Array.from(document.querySelectorAll(sel));
				const vis =
					els.find(el => {
						const r = el.getBoundingClientRect();
						return r.width > 0 && r.height > 0;
					}) ?? els[0];
				if (vis instanceof HTMLElement) {
					vis.scrollIntoView({ block: "center" });
					const r = vis.getBoundingClientRect();
					vis.focus();
					return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(24, r.height / 2), hasBox: r.width > 0 && r.height > 0 };
				}
			}
			return null;
		}, selectors);
		if (targetInfo) {
			if (targetInfo.hasBox) {
				await page.mouse.click(targetInfo.x, targetInfo.y);
				await new Promise(r => setTimeout(r, 200));
			}
			await page.keyboard.down("Control");
			await page.keyboard.press("a");
			await page.keyboard.up("Control");
			await page.keyboard.press("Backspace");
			await page.evaluate((text: string) => {
				document.execCommand("insertText", false, text);
			}, value);
			return true;
		}
		await new Promise(r => setTimeout(r, 250));
	}
	return false;
}

export async function updateLinkedInHeadline(options: {
	profileDir: string;
	headline: string;
}): Promise<{ updated: boolean; headline: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/intro/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const filled = await waitAndFillModalField(
			page,
			[
				'input[id*="headline" i]',
				'input[name*="headline" i]',
				'textarea[id*="headline" i]',
				'textarea[name*="headline" i]',
			],
			options.headline.trim(),
			["Headline"],
		);
		await assertLinkedInReady(page);
		if (!filled) {
			throw new Error("Could not find LinkedIn Headline input on /edit/intro/.");
		}
		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) {
			throw new Error("Could not find 'Save' button on LinkedIn Intro page.");
		}
		await new Promise(r => setTimeout(r, 1_800));
		return { updated: true, headline: options.headline.trim() };
	});
}

export async function updateLinkedInAbout(options: {
	profileDir: string;
	about: string;
}): Promise<{ updated: boolean; length: number }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/summary/new/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		let filled = await fillTipTapOrTextbox(
			page,
			[
				'div.ProseMirror[contenteditable="true"][aria-label*="About" i]',
				'div[role="textbox"][aria-label*="About" i]',
				'div.ProseMirror[contenteditable="true"]',
				'div[role="textbox"][contenteditable="true"]',
			],
			options.about.trim(),
			25_000,
		);
		await assertLinkedInReady(page);
		if (!filled) {
			filled = await fillModalField(
				page,
				['textarea[id*="summary" i]', 'textarea[name*="summary" i]', 'div[role="dialog"] textarea', "textarea"],
				options.about.trim(),
				["About", "Summary"],
			);
		}
		if (!filled) {
			// LinkedIn SPA occasionally skips hydrating TipTap on first soft transition; reload once cleanly.
			await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
			const el = await page
				.waitForSelector('div.ProseMirror[contenteditable="true"], div[role="textbox"][contenteditable="true"]', {
					timeout: 15_000,
				})
				.catch(() => null);
			if (el) {
				await el.click();
				await new Promise(r => setTimeout(r, 200));
				await page.keyboard.down("Control");
				await page.keyboard.press("a");
				await page.keyboard.up("Control");
				await page.keyboard.press("Backspace");
				await page.evaluate((text: string) => {
					document.execCommand("insertText", false, text);
				}, options.about.trim());
				filled = true;
			}
		}
		if (!filled) {
			const diag = await page.evaluate(() => ({
				url: location.href,
				pm: document.querySelectorAll("div.ProseMirror").length,
				tb: document.querySelectorAll('[role="textbox"]').length,
			}));
			throw new Error(`Could not find LinkedIn About editor on ${diag.url} (ProseMirror=${diag.pm}, textbox=${diag.tb}).`);
		}
		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) {
			throw new Error("Could not find 'Save' button on LinkedIn About page.");
		}
		await new Promise(r => setTimeout(r, 1_800));
		return { updated: true, length: options.about.trim().length };
	});
}

export async function addLinkedInSkill(options: {
	profileDir: string;
	skill: string;
}): Promise<{ added: boolean; skill: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}skills/edit/forms/new/`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		const skillSelector =
			'input[aria-label*="Skill" i], input[placeholder*="Skill" i], input[id*="skill" i], div[role="dialog"] input[type="text"]';
		await page.waitForSelector(skillSelector, { timeout: 25_000 }).catch(() => {});
		await assertLinkedInReady(page);

		const input = await page.$(skillSelector);
		if (input) {
			await input.click();
			await input.type(options.skill.trim(), { delay: 30 });
		} else {
			const skillFilled = await waitAndFillModalField(
				page,
				[skillSelector],
				options.skill.trim(),
				["Skill"],
				6_000,
			);
			if (!skillFilled) {
				throw new Error("Could not find LinkedIn Skill input on /skills/edit/forms/new/.");
			}
		}
		await new Promise(r => setTimeout(r, 900));
		const option = await page.$('[role="option"], .basic-typeahead__selectable');
		if (option) {
			await option.click();
			await new Promise(r => setTimeout(r, 400));
		}
		const saved = await clickModalSaveButton(page);
		if (!saved) {
			throw new Error("Could not find 'Save' button on LinkedIn Add Skill form.");
		}
		await new Promise(r => setTimeout(r, 1_800));
		return { added: true, skill: options.skill.trim() };
	});
}

const LINKEDIN_MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
] as const;

export function buildDateCandidateValues(kind: "month" | "year", value: number): string[] {
	if (kind === "month") {
		const monthName = LINKEDIN_MONTH_NAMES[value - 1];
		if (!monthName) {
			throw new Error(`Invalid LinkedIn month value: ${value}. Expected 1-12.`);
		}
		return [String(value), monthName, monthName.slice(0, 3)];
	}
	return [String(value)];
}

async function setExperienceDates(
	page: Page,
	cfg: { startMonth?: number; startYear?: number; endMonth?: number; endYear?: number },
): Promise<void> {
	if (!cfg.startMonth && !cfg.startYear && !cfg.endMonth && !cfg.endYear) return;

	// Wait up to 15s for the modal's date <select> controls (not the footer language select) to hydrate.
	const hydrateDeadline = Date.now() + 15_000;
	while (Date.now() < hydrateDeadline) {
		const ready = await page.evaluate(() => {
			const selects = Array.from(document.querySelectorAll("select"));
			if (
				selects.some(
					s =>
						s.getBoundingClientRect().width > 0 &&
						Array.from(s.options).some(o => /^january$/i.test((o.textContent ?? "").trim())),
				)
			) {
				return true;
			}
			const labels = Array.from(document.querySelectorAll("label, button, legend, span"));
			return labels.some(el => {
				const txt = (el.textContent ?? "").replace(/\s+/g, " ").trim();
				return /^(start month|start year|end month|end year)\*?$/i.test(txt) || /currently\s+work/i.test(txt);
			});
		});
		if (ready) break;
		await new Promise(r => setTimeout(r, 250));
	}

	// If an end date is requested, uncheck "I currently work here" first so End Month/Year mount.
	if (cfg.endYear || cfg.endMonth) {
		const unchecked = await page.evaluate(() => {
			const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"]')).filter(
				(el): el is HTMLInputElement => el instanceof HTMLInputElement,
			);
			let cb: HTMLInputElement | null =
				checkboxes.find(el => {
					const aria = (el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
					return /currently\s+work(ing)?/i.test(aria);
				}) ??
				checkboxes.find(el => /current/i.test(el.id) || /current/i.test(el.name)) ??
				null;
			if (!cb) {
				const labels = Array.from(document.querySelectorAll("label"));
				for (const lbl of labels) {
					const txt = (lbl.textContent ?? "").replace(/\s+/g, " ").trim();
					if (/currently\s+work(ing)?/i.test(txt)) {
						const byFor = lbl.htmlFor ? document.getElementById(lbl.htmlFor) : null;
						const candidate =
							byFor ??
							lbl.querySelector('input[type="checkbox"]') ??
							lbl.parentElement?.querySelector('input[type="checkbox"]');
						if (candidate instanceof HTMLInputElement) {
							cb = candidate;
							break;
						}
					}
				}
			}
			if (cb && cb.checked) {
				cb.scrollIntoView({ block: "center" });
				cb.click();
				return true;
			}
			return false;
		});
		if (unchecked) {
			await new Promise(r => setTimeout(r, 600));
		}
	}

	type DateFieldSpec = {
		fieldName: string;
		kind: "month" | "year";
		occurrence: 0 | 1;
		selectors: string[];
		labels: string[];
		candidates: string[];
	};

	const specs: DateFieldSpec[] = [];
	if (cfg.startMonth !== undefined) {
		specs.push({
			fieldName: "start_month",
			kind: "month",
			occurrence: 0,
			selectors: ['select[id*="start" i][name*="month" i]', 'select[name*="startDate.month" i]'],
			labels: ["start month"],
			candidates: buildDateCandidateValues("month", cfg.startMonth),
		});
	}
	if (cfg.startYear !== undefined) {
		specs.push({
			fieldName: "start_year",
			kind: "year",
			occurrence: 0,
			selectors: ['select[id*="start" i][name*="year" i]', 'select[name*="startDate.year" i]'],
			labels: ["start year"],
			candidates: buildDateCandidateValues("year", cfg.startYear),
		});
	}
	if (cfg.endMonth !== undefined) {
		specs.push({
			fieldName: "end_month",
			kind: "month",
			occurrence: 1,
			selectors: ['select[id*="end" i][name*="month" i]', 'select[name*="endDate.month" i]'],
			labels: ["end month"],
			candidates: buildDateCandidateValues("month", cfg.endMonth),
		});
	}
	if (cfg.endYear !== undefined) {
		specs.push({
			fieldName: "end_year",
			kind: "year",
			occurrence: 1,
			selectors: ['select[id*="end" i][name*="year" i]', 'select[name*="endDate.year" i]'],
			labels: ["end year"],
			candidates: buildDateCandidateValues("year", cfg.endYear),
		});
	}

	const failed: string[] = [];
	for (const spec of specs) {
		const outcome = await page.evaluate((s: DateFieldSpec): "applied" | "opened_combobox" | "not_found" => {
			const norm = (str: string) => str.replace(/[*:\s]+/g, " ").trim().toLowerCase();
			const isVisible = (el: Element | null): el is HTMLElement => {
				if (!(el instanceof HTMLElement)) return false;
				const r = el.getBoundingClientRect();
				return r.width > 0 && r.height > 0;
			};
			const lowerCandidates = s.candidates.map(c => norm(c));

			const applyNativeSelect = (sel: HTMLSelectElement): boolean => {
				const opts = Array.from(sel.options);
				const match = opts.find(opt => {
					const val = norm(opt.value);
					const txt = norm(opt.textContent ?? "");
					return lowerCandidates.includes(val) || lowerCandidates.includes(txt);
				});
				if (!match) return false;
				sel.scrollIntoView({ block: "center" });
				const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
				if (setter) {
					setter.call(sel, match.value);
				} else {
					sel.value = match.value;
				}
				sel.dispatchEvent(new Event("input", { bubbles: true }));
				sel.dispatchEvent(new Event("change", { bubbles: true }));
				return sel.value === match.value;
			};

			const openCombobox = (el: HTMLElement): "opened_combobox" => {
				el.scrollIntoView({ block: "center" });
				el.click();
				return "opened_combobox";
			};

			// 1. Direct CSS selectors
			for (const css of s.selectors) {
				const el = document.querySelector(css);
				if (el instanceof HTMLSelectElement && isVisible(el)) {
					if (applyNativeSelect(el)) return "applied";
				}
			}

			// 2. aria-label on select or combobox button
			const ariaControls = Array.from(
				document.querySelectorAll('select, button[role="combobox"], [role="combobox"], button[aria-haspopup="listbox"]'),
			).filter(isVisible);
			for (const ctrl of ariaControls) {
				const aria = norm(ctrl.getAttribute("aria-label") ?? "");
				if (aria && s.labels.some(l => aria === l || aria.includes(l))) {
					if (ctrl instanceof HTMLSelectElement) {
						if (applyNativeSelect(ctrl)) return "applied";
					} else {
						return openCombobox(ctrl);
					}
				}
			}

			// 3. Label text lookup (handles randomized React IDs like _r_5_)
			const labelEls = Array.from(document.querySelectorAll("label, legend, span, p, div"));
			for (const lbl of labelEls) {
				if (!isVisible(lbl)) continue;
				const txt = norm(lbl.textContent ?? "");
				if (!txt || txt.length > 40) continue;
				if (!s.labels.some(l => txt === l)) continue;

				if (lbl instanceof HTMLLabelElement && lbl.htmlFor) {
					const target = document.getElementById(lbl.htmlFor);
					if (target instanceof HTMLSelectElement && isVisible(target)) {
						if (applyNativeSelect(target)) return "applied";
					} else if (target && isVisible(target)) {
						return openCombobox(target);
					}
				}

				let parent: HTMLElement | null = lbl.parentElement;
				for (let depth = 0; depth < 3 && parent; depth++) {
					const controls = Array.from(
						parent.querySelectorAll('select, button[role="combobox"], [role="combobox"], button[aria-haspopup="listbox"]'),
					).filter(isVisible);
					if (controls.length === 1) {
						const ctrl = controls[0];
						if (ctrl instanceof HTMLSelectElement) {
							if (applyNativeSelect(ctrl)) return "applied";
						} else {
							return openCombobox(ctrl);
						}
					}
					parent = parent.parentElement;
				}

				const following = ariaControls.find(
					ctrl => Boolean(lbl.compareDocumentPosition(ctrl) & Node.DOCUMENT_POSITION_FOLLOWING),
				);
				if (following) {
					if (following instanceof HTMLSelectElement) {
						if (applyNativeSelect(following)) return "applied";
					} else {
						return openCombobox(following);
					}
				}
			}

			// 4. Option-signature fallback on visible <select> elements
			const visibleSelects = Array.from(document.querySelectorAll("select")).filter(
				(el): el is HTMLSelectElement => el instanceof HTMLSelectElement && isVisible(el),
			);
			const matchingSelects = visibleSelects.filter(sel => {
				const texts = Array.from(sel.options).map(o => norm(o.textContent ?? ""));
				if (s.kind === "month") {
					return texts.includes("january") && texts.includes("december");
				}
				const yearCount = texts.filter(t => /^(19|20)\d{2}$/.test(t)).length;
				return yearCount >= 5 || (yearCount >= 1 && texts[0] === "year");
			});
			const indexed = matchingSelects[s.occurrence];
			if (indexed && applyNativeSelect(indexed)) {
				return "applied";
			}

			return "not_found";
		}, spec);

		if (outcome === "applied") {
			await new Promise(r => setTimeout(r, 150));
			continue;
		}
		if (outcome === "opened_combobox") {
			await new Promise(r => setTimeout(r, 350));
			const selected = await page.evaluate((candidates: string[]) => {
				const norm = (str: string) => str.replace(/[*:\s]+/g, " ").trim().toLowerCase();
				const lowerCandidates = candidates.map(c => norm(c));
				const opts = Array.from(document.querySelectorAll('[role="option"], [role="menuitem"], [role="listbox"] li'));
				const match = opts.find(el => {
					if (!(el instanceof HTMLElement)) return false;
					const r = el.getBoundingClientRect();
					if (r.width <= 0 || r.height <= 0) return false;
					const txt = norm(el.textContent ?? "");
					return lowerCandidates.includes(txt);
				});
				if (match instanceof HTMLElement) {
					match.scrollIntoView({ block: "center" });
					match.click();
					return true;
				}
				return false;
			}, spec.candidates);
			await new Promise(r => setTimeout(r, 250));
			if (selected) continue;
		}
		failed.push(spec.fieldName);
	}

	if (failed.length > 0) {
		throw new Error(`Could not set LinkedIn experience date field(s): ${failed.join(", ")}.`);
	}
}

async function waitForExperienceModalClose(page: Page, timeoutMs = 12_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const closed = await page
			.evaluate(() => {
				if (!/\/edit\/forms\//i.test(location.pathname)) return true;
				const btns = Array.from(document.querySelectorAll("button"));
				const hasSave = btns.some(b => /^save$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0);
				return !hasSave;
			})
			.catch(() => true);
		if (closed) {
			await new Promise(r => setTimeout(r, 800));
			return;
		}
		await new Promise(r => setTimeout(r, 250));
	}
}

export async function addLinkedInExperience(options: {
	profileDir: string;
	title: string;
	company: string;
	startYear: number;
	startMonth?: number;
	endYear?: number;
	endMonth?: number;
	location?: string;
	description?: string;
}): Promise<{ added: boolean; title: string; company: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/position/new/`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		const titleOk = await waitAndFillModalField(
			page,
			['input[id*="title" i]', 'input[name*="title" i]', 'input[placeholder*="Senior Product Manager" i]', 'input[placeholder*="Retail Sales" i]'],
			options.title.trim(),
			["Title", "Job title"],
		);
		await assertLinkedInReady(page);
		if (!titleOk) throw new Error("Could not find Job Title input on LinkedIn Add Experience form.");

		const companyOk = await waitAndFillModalField(
			page,
			['input[id*="company" i]', 'input[placeholder*="Microsoft" i]'],
			options.company.trim(),
			["Company name", "Company or organization", "Organization"],
			6_000,
		);
		if (!companyOk) throw new Error("Could not find Company input on LinkedIn Add Experience form.");
		await new Promise(r => setTimeout(r, 900));
		const companyOption = await page.$('[role="option"], .basic-typeahead__selectable');
		if (companyOption) {
			await companyOption.click();
			await new Promise(r => setTimeout(r, 400));
		}

		if (options.location?.trim()) {
			await fillModalField(page, ['input[id*="location" i]', 'input[name*="location" i]'], options.location.trim(), ["Location"]);
		}

		await setExperienceDates(page, {
			startMonth: options.startMonth ?? 1,
			startYear: options.startYear,
			endMonth: options.endMonth,
			endYear: options.endYear,
		});

		// Turn off "Notify network" by default so adding an experience does not broadcast to connections.
		await page.evaluate(() => {
			const cbs = Array.from(document.querySelectorAll('input[type="checkbox"]')).filter(
				(el): el is HTMLInputElement => el instanceof HTMLInputElement,
			);
			const notifyCb = cbs.find(el => /notify your network/i.test(el.getAttribute("aria-label") ?? ""));
			if (notifyCb && notifyCb.checked) {
				notifyCb.scrollIntoView({ block: "center" });
				notifyCb.click();
			}
		});

		if (options.description?.trim()) {
			const tipOk = await fillTipTapOrTextbox(
				page,
				[
					'div.ProseMirror[contenteditable="true"][aria-label*="Highlights" i]',
					'div[role="textbox"][aria-label*="Highlights" i]',
					'div.ProseMirror[contenteditable="true"]',
				],
				options.description.trim(),
				3_000,
			);
			if (!tipOk) {
				await fillModalField(
					page,
					['textarea[id*="description" i]', 'textarea[name*="description" i]', "textarea"],
					options.description.trim(),
					["Description", "Highlights"],
				);
			}
		}

		await new Promise(r => setTimeout(r, 400));
		const saved = await clickModalSaveButton(page);
		if (!saved) {
			throw new Error("Could not find 'Save' button on LinkedIn Add Experience form.");
		}
		await waitForExperienceModalClose(page);
		return { added: true, title: options.title.trim(), company: options.company.trim() };
	});
}

export interface LinkedInExperienceSummary {
	id: string;
	editUrl: string;
	summary: string;
}

export async function listLinkedInExperience(options: {
	profileDir: string;
}): Promise<LinkedInExperienceSummary[]> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const targetUrl = `${base}details/experience/`;
		if (page.url().split("?")[0].replace(/\/?$/, "/") === targetUrl) {
			await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
		} else {
			await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await page.waitForSelector('main a[href*="/edit/forms/"]', { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 800));
		await assertLinkedInReady(page);
		return page.evaluate(() => {
			const links = Array.from(document.querySelectorAll('main a[href*="/edit/forms/"]')) as HTMLAnchorElement[];
			const seen = new Set<string>();
			const out: LinkedInExperienceSummary[] = [];
			for (const a of links) {
				const href = a.href.split("?")[0];
				if (!href || seen.has(href) || /\/new\/?$/.test(href)) continue;
				seen.add(href);
				const idMatch = href.match(/\/edit\/forms\/([^/]+)\/?$/);
				const id = idMatch?.[1] ?? href;
				const row = a.closest("li") ?? a.parentElement?.parentElement;
				const aria = (a.getAttribute("aria-label") ?? "").trim();
				const summary = ((row as HTMLElement | null)?.innerText ?? aria).replace(/\s+/g, " ").trim().slice(0, 220);
				out.push({ id, editUrl: href, summary: summary || aria || id });
			}
			return out;
		});
	});
}

function resolveExperienceEditUrl(base: string, experienceIdOrUrl: string): string {
	const raw = experienceIdOrUrl.trim();
	if (/^https?:\/\//i.test(raw)) return raw;
	return `${base}details/experience/edit/forms/${encodeURIComponent(raw)}/`;
}

export async function editLinkedInExperience(options: {
	profileDir: string;
	experienceIdOrUrl: string;
	title?: string;
	company?: string;
	startYear?: number;
	startMonth?: number;
	endYear?: number;
	endMonth?: number;
	location?: string;
	description?: string;
}): Promise<{ updated: boolean; editUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const editUrl = resolveExperienceEditUrl(base, options.experienceIdOrUrl);
		await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await page.waitForSelector("button", { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 1_500));
		await assertLinkedInReady(page);

		if (options.title?.trim()) {
			const ok = await waitAndFillModalField(
				page,
				['input[id*="title" i]', 'input[name*="title" i]', 'input[placeholder*="Senior Product Manager" i]'],
				options.title.trim(),
				["Title", "Job title"],
			);
			if (!ok) throw new Error(`Could not find Job Title input on ${editUrl}.`);
		}

		if (options.company?.trim()) {
			const ok = await waitAndFillModalField(
				page,
				['input[id*="company" i]', 'input[placeholder*="Microsoft" i]'],
				options.company.trim(),
				["Company name", "Company or organization", "Organization"],
				8_000,
			);
			if (!ok) throw new Error(`Could not find Company input on ${editUrl}.`);
			await new Promise(r => setTimeout(r, 900));
			const companyOption = await page.$('[role="option"], .basic-typeahead__selectable');
			if (companyOption) {
				await companyOption.click();
				await new Promise(r => setTimeout(r, 400));
			}
		}

		if (options.location?.trim()) {
			await waitAndFillModalField(page, ['input[id*="location" i]', 'input[name*="location" i]'], options.location.trim(), ["Location"], 5_000);
		}

		if (options.startYear || options.startMonth || options.endYear || options.endMonth) {
			await setExperienceDates(page, {
				startMonth: options.startMonth,
				startYear: options.startYear,
				endMonth: options.endMonth,
				endYear: options.endYear,
			});
		}

		if (options.description?.trim()) {
			const tipOk = await fillTipTapOrTextbox(
				page,
				[
					'div.ProseMirror[contenteditable="true"][aria-label*="Highlights" i]',
					'div[role="textbox"][aria-label*="Highlights" i]',
					'div.ProseMirror[contenteditable="true"]',
				],
				options.description.trim(),
				8_000,
			);
			if (!tipOk) {
				await fillModalField(
					page,
					['textarea[id*="description" i]', 'textarea[name*="description" i]', "textarea"],
					options.description.trim(),
					["Description", "Highlights"],
				);
			}
		}

		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) throw new Error(`Could not find 'Save' button on ${editUrl}.`);
		await waitForExperienceModalClose(page);
		return { updated: true, editUrl };
	});
}

async function clickDeleteConfirmButton(page: Page, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const done = await page
			.evaluate(() => {
				if (!/\/edit\/forms\//i.test(location.pathname)) return true;
				const isVisible = (el: Element): el is HTMLElement =>
					el instanceof HTMLElement && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
				const alertBtns = Array.from(document.querySelectorAll('[role="alertdialog"] button')).filter(isVisible);
				const alertConfirm = alertBtns.find(b => /^delete$/i.test((b.textContent ?? "").trim()));
				if (alertConfirm) {
					alertConfirm.scrollIntoView({ block: "center" });
					alertConfirm.click();
					return true;
				}
				const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(isVisible);
				if (dialogs.length >= 2) {
					const topDialog = dialogs[dialogs.length - 1];
					const topConfirm = Array.from(topDialog.querySelectorAll("button"))
						.filter(isVisible)
						.find(b => /^delete$/i.test((b.textContent ?? "").trim()));
					if (topConfirm) {
						topConfirm.scrollIntoView({ block: "center" });
						topConfirm.click();
						return true;
					}
				}
				const allDelBtns = Array.from(document.querySelectorAll("button"))
					.filter(isVisible)
					.filter(b =>
						/^delete(\s+(experience|skill|education|publication|project|certification|license(\s+or\s+certification)?))?$/i.test(
							(b.textContent ?? "").trim(),
						),
					);
				if (allDelBtns.length >= 2) {
					const confirmBtn = allDelBtns[allDelBtns.length - 1];
					confirmBtn.scrollIntoView({ block: "center" });
					confirmBtn.click();
					return true;
				}
				return false;
			})
			.catch(() => true);
		if (done) return;
		await new Promise(r => setTimeout(r, 200));
	}
}

export async function deleteLinkedInExperience(options: {
	profileDir: string;
	experienceIdOrUrl: string;
}): Promise<{ deleted: boolean; editUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const editUrl = resolveExperienceEditUrl(base, options.experienceIdOrUrl);
		await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const deadline = Date.now() + 15_000;
		let clickedDelete = false;
		while (Date.now() < deadline && !clickedDelete) {
			clickedDelete = await page.evaluate(() => {
				const btns = Array.from(document.querySelectorAll("button"));
				const delBtn = btns.find(
					b => /^(delete experience|delete)$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
				);
				if (delBtn instanceof HTMLElement) {
					delBtn.scrollIntoView({ block: "center" });
					delBtn.click();
					return true;
				}
				return false;
			});
			if (!clickedDelete) await new Promise(r => setTimeout(r, 250));
		}
		await assertLinkedInReady(page);
		if (!clickedDelete) {
			throw new Error(`Could not find 'Delete experience' button on ${editUrl}.`);
		}
		await clickDeleteConfirmButton(page);
		await waitForExperienceModalClose(page);
		return { deleted: true, editUrl };
	});
}

export interface LinkedInSkillSummary {
	id: string;
	editUrl: string;
	name: string;
}

export async function listLinkedInSkills(options: {
	profileDir: string;
}): Promise<LinkedInSkillSummary[]> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const targetUrl = `${base}details/skills/`;
		if (page.url().split("?")[0].replace(/\/?$/, "/") === targetUrl) {
			await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
		} else {
			await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await page.waitForSelector('main a[href*="/details/skills/edit/forms/"]', { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 800));
		await assertLinkedInReady(page);
		return page.evaluate(() => {
			const links = Array.from(document.querySelectorAll('main a[href*="/details/skills/edit/forms/"]')) as HTMLAnchorElement[];
			const seen = new Set<string>();
			const out: LinkedInSkillSummary[] = [];
			for (const a of links) {
				const href = a.href.split("?")[0];
				if (!href || seen.has(href)) continue;
				seen.add(href);
				const idMatch = href.match(/\/edit\/forms\/([^/]+)\/?$/);
				const id = idMatch?.[1] ?? href;
				const aria = (a.getAttribute("aria-label") ?? "").replace(/^Edit\s+/i, "").replace(/\s+skill$/i, "").trim();
				out.push({ id, editUrl: href, name: aria || id });
			}
			return out;
		});
	});
}

export async function deleteLinkedInSkill(options: {
	profileDir: string;
	skillIdOrUrl: string;
}): Promise<{ deleted: boolean; editUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const raw = options.skillIdOrUrl.trim();
		const editUrl = /^https?:\/\//i.test(raw) ? raw : `${base}details/skills/edit/forms/${encodeURIComponent(raw)}/`;
		await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const deadline = Date.now() + 15_000;
		let clickedDelete = false;
		while (Date.now() < deadline && !clickedDelete) {
			clickedDelete = await page.evaluate(() => {
				const btns = Array.from(document.querySelectorAll("button"));
				const delBtn = btns.find(
					b => /^(delete skill|delete)$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
				);
				if (delBtn instanceof HTMLElement) {
					delBtn.scrollIntoView({ block: "center" });
					delBtn.click();
					return true;
				}
				return false;
			});
			if (!clickedDelete) await new Promise(r => setTimeout(r, 250));
		}
		await assertLinkedInReady(page);
		if (!clickedDelete) {
			throw new Error(`Could not find 'Delete skill' button on ${editUrl}.`);
		}
		await clickDeleteConfirmButton(page);
		await waitForExperienceModalClose(page);
		return { deleted: true, editUrl };
	});
}

export async function deleteLinkedInPost(options: {
	profileDir: string;
	postUrl: string;
}): Promise<{ deleted: boolean; postUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(options.postUrl.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		await page
			.waitForSelector('[data-view-name="feed-control-menu"], button[aria-label*="Open control menu" i]', { timeout: 15_000 })
			.catch(() => {});
		await assertLinkedInReady(page);
		const openedMenu = await page.evaluate(() => {
			const btn = document.querySelector(
				'[data-view-name="feed-control-menu"] button, [data-view-name="feed-control-menu"], button[aria-label*="Open control menu" i], button[aria-label*="More actions" i]',
			);
			if (btn instanceof HTMLElement && btn.getBoundingClientRect().width > 0) {
				btn.click();
				return true;
			}
			return false;
		});
		if (!openedMenu) {
			throw new Error(`Could not find post menu button on ${options.postUrl}`);
		}
		await new Promise(r => setTimeout(r, 700));
		const clickedDelete = await page.evaluate(() => {
			const items = Array.from(document.querySelectorAll('[role="menuitem"], li, button, div[role="button"], span'));
			const del = items.find(
				el => /^delete( post)?$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (del instanceof HTMLElement) {
				del.click();
				return true;
			}
			return false;
		});
		if (!clickedDelete) {
			throw new Error(`Could not find 'Delete post' option in menu on ${options.postUrl}`);
		}
		await new Promise(r => setTimeout(r, 700));
		await page.evaluate(() => {
			const btns = Array.from(document.querySelectorAll('div[role="dialog"] button, button'));
			const confirmBtn = btns.find(b => /^delete$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0);
			if (confirmBtn instanceof HTMLElement) confirmBtn.click();
		});
		await new Promise(r => setTimeout(r, 1_800));
		return { deleted: true, postUrl: options.postUrl.trim() };
	});
}

export interface LinkedInFeedPost {
	author: string;
	text: string;
	url: string;
}

export async function readLinkedInFeed(options: {
	profileDir: string;
	limit?: number;
}): Promise<LinkedInFeedPost[]> {
	const limit = Math.min(Math.max(options.limit ?? 10, 1), 25);
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(LINKEDIN_FEED_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await page.evaluate(() => window.scrollBy(0, 700)).catch(() => {});
		await page
			.waitForSelector(
				'[data-view-name="feed-full-update"], [data-view-name="feed-commentary"], div.feed-shared-update-v2, div[data-urn^="urn:li:activity"]',
				{ timeout: 20_000 },
			)
			.catch(() => {});
		await assertLinkedInReady(page);
		await new Promise(r => setTimeout(r, 800));
		return page.evaluate((maxItems: number) => {
			const cards = Array.from(
				document.querySelectorAll(
					'[data-view-name="feed-full-update"], div.feed-shared-update-v2, div[data-urn^="urn:li:activity"], main [role="article"]',
				),
			);
			const out: LinkedInFeedPost[] = [];
			for (const card of cards) {
				if (out.length >= maxItems) break;
				const commentary = card.querySelector('[data-view-name="feed-commentary"]') as HTMLElement | null;
				const rawText = commentary?.innerText ?? (card as HTMLElement).innerText ?? "";
				const text = rawText.replace(/\s+/g, " ").trim();
				if (text.length < 20) continue;
				const urn = card.getAttribute("data-urn") || card.closest("[data-urn]")?.getAttribute("data-urn") || "";
				const linkEl = card.querySelector('a[href*="/feed/update/"], a[href*="/posts/"]') as HTMLAnchorElement | null;
				const url = linkEl?.href || (urn ? `https://www.linkedin.com/feed/update/${urn}/` : "");
				const authorEl = card.querySelector(
					'[data-view-name="feed-actor"], span[dir="ltr"], a[href*="/in/"], a[href*="/company/"]',
				) as HTMLElement | null;
				const author = (authorEl?.innerText ?? "").split("\n")[0]?.trim() || "Unknown";
				out.push({ author, text: text.slice(0, 500), url });
			}
			return out;
		}, limit);
	});
}

export async function reactLinkedInPost(options: {
	profileDir: string;
	postUrl: string;
}): Promise<{ reacted: boolean; postUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(options.postUrl.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		await new Promise(r => setTimeout(r, 2_000));
		await assertLinkedInReady(page);
		const clicked = await page.evaluate(() => {
			const direct = document.querySelector('[data-view-name*="reaction" i] button, button[data-view-name*="reaction" i]');
			if (direct instanceof HTMLElement && direct.getBoundingClientRect().width > 0) {
				direct.scrollIntoView({ block: "center" });
				direct.click();
				return true;
			}
			const btns = Array.from(document.querySelectorAll("button"));
			const likeBtn = btns.find(b => {
				const aria = (b.getAttribute("aria-label") ?? "").trim();
				const txt = (b.textContent ?? "").trim();
				return (/\blike\b|\breact\b/i.test(aria) || /^like$/i.test(txt)) && b.getBoundingClientRect().width > 0;
			});
			if (!(likeBtn instanceof HTMLElement)) return false;
			likeBtn.scrollIntoView({ block: "center" });
			likeBtn.click();
			return true;
		});
		if (!clicked) {
			throw new Error(`Could not find Like button on LinkedIn post: ${options.postUrl}`);
		}
		await new Promise(r => setTimeout(r, 1_200));
		return { reacted: true, postUrl: options.postUrl.trim() };
	});
}

export async function commentLinkedInPost(options: {
	profileDir: string;
	postUrl: string;
	text: string;
}): Promise<{ commented: boolean; postUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(options.postUrl.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		await new Promise(r => setTimeout(r, 2_000));
		await assertLinkedInReady(page);

		await page.evaluate(() => {
			const direct = document.querySelector('[data-view-name="feed-comment-button"]');
			if (direct instanceof HTMLElement && direct.getBoundingClientRect().width > 0) {
				direct.click();
				return;
			}
			const btns = Array.from(document.querySelectorAll("button"));
			const commentBtn = btns.find(b => {
				const aria = (b.getAttribute("aria-label") ?? "").trim();
				const txt = (b.textContent ?? "").trim();
				return (/\bcomment\b/i.test(aria) || /^comment$/i.test(txt)) && b.getBoundingClientRect().width > 0;
			});
			if (commentBtn instanceof HTMLElement) commentBtn.click();
		});
		await new Promise(r => setTimeout(r, 900));

		const editor = await page.$('div.ql-editor[contenteditable="true"], div[role="textbox"][contenteditable="true"], textarea');
		if (!editor) {
			throw new Error(`Could not find comment input on LinkedIn post: ${options.postUrl}`);
		}
		await editor.click();
		await editor.type(options.text.trim(), { delay: 15 });
		await new Promise(r => setTimeout(r, 400));

		const submitted = await page.evaluate(() => {
			const btns = Array.from(document.querySelectorAll("button"));
			const submitBtn = btns.find(b => {
				const txt = (b.textContent ?? "").trim();
				return /^(comment|post)$/i.test(txt) && b.getBoundingClientRect().width > 0 && !b.disabled;
			});
			if (!(submitBtn instanceof HTMLElement)) return false;
			submitBtn.click();
			return true;
		});
		if (!submitted) {
			throw new Error("Could not find enabled Comment/Post submit button.");
		}
		await new Promise(r => setTimeout(r, 1_500));
		return { commented: true, postUrl: options.postUrl.trim() };
	});
}

export async function sendLinkedInConnection(options: {
	profileDir: string;
	profileUrl: string;
	note?: string;
}): Promise<{ sent: boolean; profileUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		await page.goto(options.profileUrl.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		await new Promise(r => setTimeout(r, 2_500));
		await assertLinkedInReady(page);

		let clickedConnect = await page.evaluate(() => {
			const btns = Array.from(document.querySelectorAll("main button, main a"));
			const btn = btns.find(el => /^connect$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0);
			if (btn instanceof HTMLElement) {
				btn.click();
				return true;
			}
			return false;
		});

		if (!clickedConnect) {
			await page.evaluate(() => {
				const moreBtn = Array.from(document.querySelectorAll("main button")).find(
					b => /^more$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
				);
				if (moreBtn instanceof HTMLElement) moreBtn.click();
			});
			await new Promise(r => setTimeout(r, 600));
			clickedConnect = await page.evaluate(() => {
				const items = Array.from(document.querySelectorAll('[role="menuitem"], div[role="button"], span'));
				const item = items.find(el => /^connect$/i.test((el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0);
				if (item instanceof HTMLElement) {
					item.click();
					return true;
				}
				return false;
			});
		}
		if (!clickedConnect) {
			throw new Error(`Could not find Connect button on profile: ${options.profileUrl}`);
		}
		await new Promise(r => setTimeout(r, 900));

		if (options.note?.trim()) {
			await page.evaluate(() => {
				const btn = Array.from(document.querySelectorAll("button")).find(
					b => /add a note/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
				);
				if (btn instanceof HTMLElement) btn.click();
			});
			await new Promise(r => setTimeout(r, 500));
			const noteBox = await page.$("textarea");
			if (noteBox) {
				await noteBox.click();
				await noteBox.type(options.note.trim().slice(0, 300), { delay: 10 });
				await new Promise(r => setTimeout(r, 400));
			}
		}

		const sent = await page.evaluate(() => {
			const btns = Array.from(document.querySelectorAll("button"));
			const sendBtn = btns.find(
				b => /^(send|send without a note)$/i.test((b.textContent ?? "").trim()) && b.getBoundingClientRect().width > 0,
			);
			if (!(sendBtn instanceof HTMLElement)) return false;
			sendBtn.click();
			return true;
		});
		if (!sent) {
			throw new Error("Could not find 'Send' button in LinkedIn Connect modal.");
		}
		await new Promise(r => setTimeout(r, 1_500));
		return { sent: true, profileUrl: options.profileUrl.trim() };
	});
}

export type LinkedInProfileSection = "education" | "publications" | "projects" | "certifications";

export interface LinkedInSectionItemSummary {
	id: string;
	editUrl: string;
	summary: string;
}

export async function addLinkedInEducation(options: {
	profileDir: string;
	school: string;
	degree?: string;
	fieldOfStudy?: string;
	startMonth?: number;
	startYear?: number;
	endMonth?: number;
	endYear?: number;
	grade?: string;
	activities?: string;
	description?: string;
}): Promise<{ added: boolean; school: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/education/new/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const schoolOk = await waitAndFillModalField(
			page,
			['input[placeholder*="Boston University" i]', 'input[aria-label*="School" i]'],
			options.school.trim(),
			["School"],
		);
		await assertLinkedInReady(page);
		if (!schoolOk) throw new Error("Could not find School input on LinkedIn Add Education form.");
		await new Promise(r => setTimeout(r, 900));
		await page.evaluate(() => {
			const opt = document.querySelector('[role="option"], .basic-typeahead__selectable');
			if (opt instanceof HTMLElement && opt.getBoundingClientRect().width > 0) opt.click();
		});
		await new Promise(r => setTimeout(r, 400));

		if (options.degree?.trim()) {
			await fillModalField(page, ['input[aria-label="Degree"]', 'input[placeholder*="Bachelor" i]'], options.degree.trim(), ["Degree"]);
		}
		if (options.fieldOfStudy?.trim()) {
			await fillModalField(
				page,
				['input[aria-label="Field of study"]', 'input[placeholder*="Business" i]'],
				options.fieldOfStudy.trim(),
				["Field of study"],
			);
		}
		if (options.startMonth || options.startYear || options.endMonth || options.endYear) {
			await setExperienceDates(page, {
				startMonth: options.startMonth,
				startYear: options.startYear,
				endMonth: options.endMonth,
				endYear: options.endYear,
			});
		}
		if (options.grade?.trim()) {
			await fillModalField(page, ['input[aria-label*="Grade" i]'], options.grade.trim(), ["Grade"]);
		}
		if (options.activities?.trim()) {
			await fillModalField(page, ['textarea[aria-label*="Activities" i]'], options.activities.trim(), [
				"Activities and societies",
			]);
		}
		if (options.description?.trim()) {
			await fillModalField(page, ['textarea[aria-label*="Description" i]'], options.description.trim(), ["Description"]);
		}

		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) throw new Error("Could not find 'Save' button on LinkedIn Add Education form.");
		await waitForExperienceModalClose(page);
		return { added: true, school: options.school.trim() };
	});
}

export async function addLinkedInPublication(options: {
	profileDir: string;
	title: string;
	publisher?: string;
	publicationDate?: string;
	url?: string;
	description?: string;
}): Promise<{ added: boolean; title: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/publication/new/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const titleOk = await waitAndFillModalField(
			page,
			['input[placeholder*="Giving and receiving feedback" i]'],
			options.title.trim(),
			["Title"],
		);
		await assertLinkedInReady(page);
		if (!titleOk) throw new Error("Could not find Title input on LinkedIn Add Publication form.");

		if (options.publisher?.trim()) {
			await fillModalField(
				page,
				['input[placeholder*="Harvard Business Review" i]'],
				options.publisher.trim(),
				["Publication/Publisher", "Publisher"],
			);
		}
		if (options.publicationDate?.trim()) {
			await fillModalField(page, ['input[placeholder="mm/dd/yyyy"]'], options.publicationDate.trim(), ["Publication date"]);
		}
		if (options.url?.trim()) {
			await fillModalField(page, [], options.url.trim(), ["Publication URL"]);
		}
		if (options.description?.trim()) {
			await fillModalField(page, ["textarea"], options.description.trim(), ["Description"]);
		}

		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) throw new Error("Could not find 'Save' button on LinkedIn Add Publication form.");
		await waitForExperienceModalClose(page);
		return { added: true, title: options.title.trim() };
	});
}

export async function addLinkedInProject(options: {
	profileDir: string;
	name: string;
	description?: string;
	startMonth?: number;
	startYear?: number;
	endMonth?: number;
	endYear?: number;
}): Promise<{ added: boolean; name: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/project/new/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const nameOk = await waitAndFillModalField(page, [], options.name.trim(), ["Project name"]);
		await assertLinkedInReady(page);
		if (!nameOk) throw new Error("Could not find Project name input on LinkedIn Add Project form.");

		if (options.description?.trim()) {
			await fillModalField(page, ['textarea[aria-label*="Description" i]', "textarea"], options.description.trim(), [
				"Description",
			]);
		}
		if (options.startMonth || options.startYear || options.endMonth || options.endYear) {
			await setExperienceDates(page, {
				startMonth: options.startMonth,
				startYear: options.startYear,
				endMonth: options.endMonth,
				endYear: options.endYear,
			});
		}

		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) throw new Error("Could not find 'Save' button on LinkedIn Add Project form.");
		await waitForExperienceModalClose(page);
		return { added: true, name: options.name.trim() };
	});
}

export async function addLinkedInCertification(options: {
	profileDir: string;
	name: string;
	organization: string;
	issueMonth?: number;
	issueYear?: number;
	expirationMonth?: number;
	expirationYear?: number;
	credentialId?: string;
	credentialUrl?: string;
}): Promise<{ added: boolean; name: string; organization: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		await page.goto(`${base}edit/forms/certification/new/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const nameOk = await waitAndFillModalField(
			page,
			['input[aria-label="Name*"]', 'input[placeholder*="Microsoft certified" i]'],
			options.name.trim(),
			["Name"],
		);
		await assertLinkedInReady(page);
		if (!nameOk) throw new Error("Could not find Name input on LinkedIn Add Certification form.");

		const orgOk = await waitAndFillModalField(
			page,
			['input[aria-label*="Issuing organization" i]', 'input[placeholder*="Ex: Microsoft" i]'],
			options.organization.trim(),
			["Issuing organization"],
			6_000,
		);
		if (!orgOk) throw new Error("Could not find Issuing organization input on LinkedIn Add Certification form.");
		await new Promise(r => setTimeout(r, 900));
		await page.evaluate(() => {
			const opt = document.querySelector('[role="option"], .basic-typeahead__selectable');
			if (opt instanceof HTMLElement && opt.getBoundingClientRect().width > 0) opt.click();
		});
		await new Promise(r => setTimeout(r, 400));

		if (options.issueMonth || options.issueYear || options.expirationMonth || options.expirationYear) {
			await setExperienceDates(page, {
				startMonth: options.issueMonth,
				startYear: options.issueYear,
				endMonth: options.expirationMonth,
				endYear: options.expirationYear,
			});
		}
		if (options.credentialId?.trim()) {
			await fillModalField(page, [], options.credentialId.trim(), ["Credential ID"]);
		}
		if (options.credentialUrl?.trim()) {
			await fillModalField(page, [], options.credentialUrl.trim(), ["Credential URL"]);
		}

		await new Promise(r => setTimeout(r, 300));
		const saved = await clickModalSaveButton(page);
		if (!saved) throw new Error("Could not find 'Save' button on LinkedIn Add Certification form.");
		await waitForExperienceModalClose(page);
		return { added: true, name: options.name.trim(), organization: options.organization.trim() };
	});
}

export async function listLinkedInSection(options: {
	profileDir: string;
	section: LinkedInProfileSection;
}): Promise<LinkedInSectionItemSummary[]> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const targetUrl = `${base}details/${options.section}/`;
		if (page.url().split("?")[0].replace(/\/?$/, "/") === targetUrl) {
			await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
		} else {
			await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await page.waitForSelector('main a[href*="/edit/forms/"]', { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 800));
		await assertLinkedInReady(page);
		return page.evaluate(() => {
			const links = Array.from(document.querySelectorAll('main a[href*="/edit/forms/"]')) as HTMLAnchorElement[];
			const seen = new Set<string>();
			const out: LinkedInSectionItemSummary[] = [];
			for (const a of links) {
				const href = a.href.split("?")[0];
				if (!href || seen.has(href) || /\/new\/?$/.test(href)) continue;
				seen.add(href);
				const idMatch = href.match(/\/edit\/forms\/([^/]+)\/?$/);
				const id = idMatch?.[1] ?? href;
				const row = a.closest("li") ?? a.parentElement?.parentElement;
				const aria = (a.getAttribute("aria-label") ?? "").trim();
				const summary = ((row as HTMLElement | null)?.innerText ?? aria).replace(/\s+/g, " ").trim().slice(0, 220);
				out.push({ id, editUrl: href, summary: summary || aria || id });
			}
			return out;
		});
	});
}

export async function deleteLinkedInSectionItem(options: {
	profileDir: string;
	section: LinkedInProfileSection;
	itemIdOrUrl: string;
}): Promise<{ deleted: boolean; editUrl: string }> {
	return withLinkedInPage(options.profileDir, async page => {
		const base = await resolveLinkedInProfileBase(page, options.profileDir);
		const raw = options.itemIdOrUrl.trim();
		const editUrl = /^https?:\/\//i.test(raw)
			? raw
			: `${base}details/${options.section}/edit/forms/${encodeURIComponent(raw)}/`;
		await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		const deadline = Date.now() + 15_000;
		let clickedDelete = false;
		while (Date.now() < deadline && !clickedDelete) {
			clickedDelete = await page.evaluate(() => {
				const btns = Array.from(document.querySelectorAll("button"));
				const delBtn = btns.find(
					b =>
						/^delete(\s+(education|publication|project|certification|license(\s+or\s+certification)?))?$/i.test(
							(b.textContent ?? "").trim(),
						) && b.getBoundingClientRect().width > 0,
				);
				if (delBtn instanceof HTMLElement) {
					delBtn.scrollIntoView({ block: "center" });
					delBtn.click();
					return true;
				}
				return false;
			});
			if (!clickedDelete) await new Promise(r => setTimeout(r, 250));
		}
		await assertLinkedInReady(page);
		if (!clickedDelete) {
			throw new Error(`Could not find Delete button on ${editUrl}.`);
		}
		await clickDeleteConfirmButton(page);
		await waitForExperienceModalClose(page);
		return { deleted: true, editUrl };
	});
}
