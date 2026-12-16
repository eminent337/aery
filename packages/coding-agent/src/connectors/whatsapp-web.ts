/**
 * On-Demand WhatsApp Web History Reader (Persistent Chromium Profile).
 *
 * Lets the user link `https://web.whatsapp.com` once in Chromium and lets Aery
 * open a single specific chat/group on demand to read its real previous message
 * history without ever caching or touching any other chats.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";
import { dropHeadlessTabsForProfile } from "../tools/browser/tab-supervisor";
import { parseDevToolsActivePort } from "./colab-browser";
import {
	extractWhatsAppPhoneDigits,
	isWhatsAppUsername,
	matchesPhoneDigits,
	type WhatsAppCachedMessage,
	type WhatsAppChatSummary,
} from "./whatsapp";

export const WHATSAPP_WEB_URL = "https://web.whatsapp.com/";

const WHATSAPP_WARM_IDLE_MS = 5 * 60 * 1000;
const whatsappProfileLocks = new Map<string, Promise<void>>();
const warmWhatsAppSessions = new Map<
	string,
	{ browser: Browser; page: Page; attachedExternal: boolean; idleTimer?: ReturnType<typeof setTimeout> }
>();

let exitHookRegistered = false;
function ensureWarmExitCleanup(): void {
	if (exitHookRegistered) return;
	exitHookRegistered = true;
	process.once("exit", () => {
		for (const session of warmWhatsAppSessions.values()) {
			if (session.idleTimer) clearTimeout(session.idleTimer);
			if (!session.attachedExternal) {
				try {
					session.browser.process()?.kill("SIGTERM");
				} catch {}
			}
		}
		warmWhatsAppSessions.clear();
	});
}

/**
 * Close and evict one (or all) warm headless WhatsApp Web sessions.
 */
export async function closeWarmWhatsAppWebSession(profileDir?: string): Promise<void> {
	const targets = profileDir ? [profileDir] : Array.from(warmWhatsAppSessions.keys());
	for (const dir of targets) {
		const session = warmWhatsAppSessions.get(dir);
		if (!session) continue;
		warmWhatsAppSessions.delete(dir);
		if (session.idleTimer) clearTimeout(session.idleTimer);
		ProjectorBridge.getInstance().unregisterPage("whatsapp");
		if (session.attachedExternal) {
			await session.browser.disconnect().catch(() => {});
		} else {
			await session.browser.close().catch(() => {});
		}
	}
}

function scheduleWarmSessionIdleClose(profileDir: string): void {
	const session = warmWhatsAppSessions.get(profileDir);
	if (!session) return;
	if (session.idleTimer) clearTimeout(session.idleTimer);
	session.idleTimer = setTimeout(() => {
		void closeWarmWhatsAppWebSession(profileDir);
	}, WHATSAPP_WARM_IDLE_MS);
	session.idleTimer.unref?.();
}

export interface ParsedCalendarDate {
	isoDate: string;
	year: number;
	month: number;
	day: number;
}

const WEEKDAY_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
const MONTH_MAP: Record<string, number> = {
	jan: 1,
	january: 1,
	feb: 2,
	february: 2,
	mar: 3,
	march: 3,
	apr: 4,
	april: 4,
	may: 5,
	jun: 6,
	june: 6,
	jul: 7,
	july: 7,
	aug: 8,
	august: 8,
	sep: 9,
	sept: 9,
	september: 9,
	oct: 10,
	october: 10,
	nov: 11,
	november: 11,
	dec: 12,
	december: 12,
};

function makeCalendarDate(year: number, month: number, day: number): ParsedCalendarDate | null {
	if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
	const isoDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
	return { isoDate, year, month, day };
}

function calendarDateFromJsDate(d: Date): ParsedCalendarDate {
	return {
		isoDate: `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`,
		year: d.getFullYear(),
		month: d.getMonth() + 1,
		day: d.getDate(),
	};
}

/**
 * Parse a user/agent date filter such as "today", "yesterday", "Thursday",
 * "2026-12-10", "12/10/2026", or "10 Dec" into a normalized calendar date.
 */
export function parseWhatsAppDateFilter(input: string, now = new Date()): ParsedCalendarDate | null {
	const raw = input.trim().toLowerCase();
	if (!raw) return null;

	const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	if (raw === "today") return calendarDateFromJsDate(base);
	if (raw === "yesterday") {
		base.setDate(base.getDate() - 1);
		return calendarDateFromJsDate(base);
	}

	const weekdayIdx = WEEKDAY_NAMES.indexOf(raw as (typeof WEEKDAY_NAMES)[number]);
	if (weekdayIdx >= 0) {
		const diff = (base.getDay() - weekdayIdx + 7) % 7;
		base.setDate(base.getDate() - diff);
		return calendarDateFromJsDate(base);
	}

	// ISO: YYYY-MM-DD
	const isoMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
	if (isoMatch) {
		return makeCalendarDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
	}

	// US/WhatsApp: M/D/YYYY or M/D/YY
	const slashMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/.exec(raw);
	if (slashMatch) {
		const y = Number(slashMatch[3]) < 100 ? 2000 + Number(slashMatch[3]) : Number(slashMatch[3]);
		return makeCalendarDate(y, Number(slashMatch[1]), Number(slashMatch[2]));
	}

	// "10 Dec", "10th December 2026"
	const dmyMatch = /^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:,?\s+(\d{4}))?$/.exec(raw);
	if (dmyMatch && MONTH_MAP[dmyMatch[2]!]) {
		const y = dmyMatch[3] ? Number(dmyMatch[3]) : now.getFullYear();
		return makeCalendarDate(y, MONTH_MAP[dmyMatch[2]!]!, Number(dmyMatch[1]));
	}

	// "Dec 10", "December 10th, 2026"
	const mdyMatch = /^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(raw);
	if (mdyMatch && MONTH_MAP[mdyMatch[1]!]) {
		const y = mdyMatch[3] ? Number(mdyMatch[3]) : now.getFullYear();
		return makeCalendarDate(y, MONTH_MAP[mdyMatch[1]!]!, Number(mdyMatch[2]));
	}

	return null;
}

/**
 * Extract a calendar date from a formatted WhatsApp message header such as
 * `[7:03 PM, 12/10/2026] ...` or `[Thursday] ...`.
 */
export function extractCalendarDateFromMessageText(text: string, now = new Date()): ParsedCalendarDate | null {
	const headerMatch = /^\[([^\]]+)\]/.exec(text.trim());
	if (!headerMatch?.[1]) return null;
	const header = headerMatch[1].trim();
	const slashInHeader = /(\d{1,2}\/\d{1,2}\/\d{2,4})/.exec(header);
	if (slashInHeader?.[1]) {
		return parseWhatsAppDateFilter(slashInHeader[1], now);
	}
	const isoInHeader = /(\d{4}-\d{1,2}-\d{1,2})/.exec(header);
	if (isoInHeader?.[1]) {
		return parseWhatsAppDateFilter(isoInHeader[1], now);
	}
	return parseWhatsAppDateFilter(header, now);
}

export interface WhatsAppMessageFilterOptions {
	date?: string;
	sender?: string;
	query?: string;
	mediaOnly?: boolean;
}

/**
 * Filter WhatsApp messages by calendar date, sender, text query, and/or media attachment presence.
 */
export function filterWhatsAppMessages(
	messages: WhatsAppCachedMessage[],
	filters: WhatsAppMessageFilterOptions,
	now = new Date(),
): WhatsAppCachedMessage[] {
	const targetDate = filters.date?.trim() ? parseWhatsAppDateFilter(filters.date.trim(), now) : null;
	const senderNeedle = filters.sender?.trim().toLowerCase() ?? "";
	const queryNeedle = filters.query?.trim().toLowerCase() ?? "";
	const mediaOnly = Boolean(filters.mediaOnly);

	if (!targetDate && !senderNeedle && !queryNeedle && !mediaOnly) {
		return messages;
	}

	// Precompute calendar dates for each message.
	// Note: scraped WhatsApp Web messages carry a synthetic `Date.now()` timestamp (`id` starts with `wa-web-`),
	// so never fall back to `m.timestamp` for `wa-web-*` rows without an explicit date header; instead inherit
	// the date from neighboring dated messages in chronological order (fixes captionless images like "12:05 AM").
	const resolvedDates: Array<ParsedCalendarDate | null> = messages.map(m => {
		const fromText = extractCalendarDateFromMessageText(m.text, now);
		if (fromText) return fromText;
		if (!m.id.startsWith("wa-web-") && Number.isFinite(m.timestamp) && m.timestamp > 0) {
			return calendarDateFromJsDate(new Date(m.timestamp));
		}
		return null;
	});
	if (targetDate) {
		// Backward-fill from nearest following dated message (e.g. a 12:05 AM image before 7:03 PM same day),
		// then forward-fill any trailing undated messages from the previous dated message.
		for (let i = resolvedDates.length - 2; i >= 0; i--) {
			if (!resolvedDates[i] && resolvedDates[i + 1]) {
				resolvedDates[i] = resolvedDates[i + 1]!;
			}
		}
		for (let i = 1; i < resolvedDates.length; i++) {
			if (!resolvedDates[i] && resolvedDates[i - 1]) {
				resolvedDates[i] = resolvedDates[i - 1]!;
			}
		}
	}

	return messages.filter((m, idx) => {
		if (targetDate) {
			const msgDate = resolvedDates[idx];
			if (!msgDate || msgDate.isoDate !== targetDate.isoDate) return false;
		}
		if (senderNeedle) {
			const who = (m.fromMe ? "you" : m.sender).toLowerCase();
			if (!who.includes(senderNeedle) && !m.sender.toLowerCase().includes(senderNeedle)) return false;
		}
		if (queryNeedle) {
			if (!m.text.toLowerCase().includes(queryNeedle) && !m.sender.toLowerCase().includes(queryNeedle)) {
				return false;
			}
		}
		if (mediaOnly) {
			if (!/\[(image|video|voice message|document|sticker)\b/i.test(m.text)) return false;
		}
		return true;
	});
}

async function withWhatsAppWebLock<T>(profileDir: string, fn: () => Promise<T>): Promise<T> {
	const prev = whatsappProfileLocks.get(profileDir) ?? Promise.resolve();
	let release!: () => void;
	const next = new Promise<void>(resolve => {
		release = resolve;
	});
	whatsappProfileLocks.set(profileDir, next);
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
}

export function getWhatsAppWebProfileDir(authDir: string): string {
	return path.join(path.dirname(authDir), "whatsapp-web-profile");
}

export function isWhatsAppWebLinked(profileDir: string): boolean {
	return fs.existsSync(path.join(profileDir, ".linked"));
}

/**
 * Parse WhatsApp Web's `data-pre-plain-text` attribute, e.g.
 * `"[22:15, 01/12/2026] Kwame: "` -> `{ sender: "Kwame", timeLabel: "22:15, 01/12/2026" }`.
 */
export function parseWhatsAppWebPrePlainText(raw: string): { sender: string; timeLabel: string } {
	const match = raw.match(/^\[([^\]]+)\]\s*(.+?):\s*$/);
	if (match) {
		return { timeLabel: match[1]!.trim(), sender: match[2]!.trim() };
	}
	return { timeLabel: "", sender: "" };
}

function clearStaleWhatsAppLock(profileDir: string): number | null {
	const lockPath = path.join(profileDir, "SingletonLock");
	try {
		const target = fs.readlinkSync(lockPath);
		const pid = Number(target.split("-").pop());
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

async function tryAttachExistingWhatsAppBrowser(profileDir: string): Promise<Browser | null> {
	const portFile = path.join(profileDir, "DevToolsActivePort");
	if (!fs.existsSync(portFile)) return null;
	const raw = fs.readFileSync(portFile, "utf8");
	const browserWSEndpoint = parseDevToolsActivePort(raw);
	if (!browserWSEndpoint) return null;
	try {
		const puppeteer = await loadPuppeteer();
		return await puppeteer.connect({
			browserWSEndpoint,
			defaultViewport: { width: 1280, height: 860 },
			protocolTimeout: 60_000,
		});
	} catch {
		return null;
	}
}

async function launchWhatsAppChromium(options: {
	profileDir: string;
	headless: boolean;
	allowAttach?: boolean;
}): Promise<{ browser: Browser; attachedExternal: boolean }> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	await dropHeadlessTabsForProfile(options.profileDir).catch(() => {});
	const lockDeadline = Date.now() + 2_000;
	let activePid = clearStaleWhatsAppLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		if (options.allowAttach !== false) {
			const attached = await tryAttachExistingWhatsAppBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		await new Promise(r => setTimeout(r, 150));
		activePid = clearStaleWhatsAppLock(options.profileDir);
	}
	if (activePid !== null) {
		if (options.allowAttach !== false) {
			const attached = await tryAttachExistingWhatsAppBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		throw new Error(
			`WhatsApp Web browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}) and CDP attach was unavailable.`,
		);
	}
	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	try {
		const browser = await puppeteer.launch({
			executablePath,
			headless: options.headless,
			userDataDir: options.profileDir,
			protocolTimeout: 60_000,
			ignoreDefaultArgs: ["--enable-automation"],
			defaultViewport: options.headless ? { width: 1280, height: 860 } : null,
			args: [
				"--disable-blink-features=AutomationControlled",
				"--no-first-run",
				"--no-default-browser-check",
				"--window-size=1280,860",
				"--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
			],
		});
		return { browser, attachedExternal: false };
	} catch (err) {
		if (options.allowAttach !== false && /already running/i.test(String(err))) {
			await new Promise(r => setTimeout(r, 350));
			const attached = await tryAttachExistingWhatsAppBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		throw err;
	}
}

async function isWhatsAppWebChatListReady(page: Page): Promise<boolean> {
	return page
		.evaluate(
			() =>
				Boolean(document.querySelector("#pane-side")) ||
				Boolean(document.querySelector('div[aria-label="Chat list"]')),
		)
		.catch(() => false);
}

/**
 * After `#pane-side` mounts from IndexedDB cache, WhatsApp Web still needs
 * several seconds to finish its WebSocket catch-up sync (rows show "Loading…").
 * Wait until "Loading…" previews clear or stabilize (up to `timeoutMs`).
 */
async function waitForWhatsAppWebSync(page: Page, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let initialLoading: number | null = null;
	let prevLoading = -1;
	let stableDrops = 0;
	while (Date.now() < deadline) {
		const loadingCount = await page
			.evaluate(() => {
				const rows = Array.from(
					document.querySelectorAll('#pane-side [role="listitem"], #pane-side [role="row"]'),
				).slice(0, 6);
				return rows.filter(r => /Loading/i.test((r as HTMLElement).innerText)).length;
			})
			.catch(() => 0);
		if (initialLoading === null) initialLoading = loadingCount;
		if (loadingCount === 0) {
			await new Promise(r => setTimeout(r, 1_200));
			return;
		}
		if (loadingCount < initialLoading) {
			if (loadingCount === prevLoading) {
				stableDrops++;
				if (stableDrops >= 2) return;
			} else {
				stableDrops = 0;
			}
		}
		prevLoading = loadingCount;
		await new Promise(r => setTimeout(r, 1_000));
	}
}

/**
 * Open a visible Chromium window to `https://web.whatsapp.com` so the user can
 * scan the QR code once. Saves `.linked` marker when the chat list loads.
 */
export async function runWhatsAppWebLogin(options: {
	profileDir: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<{ profileDir: string }> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	await closeWarmWhatsAppWebSession(options.profileDir);
	const { browser } = await launchWhatsAppChromium({
		profileDir: options.profileDir,
		headless: false,
		allowAttach: false,
	});
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		ProjectorBridge.getInstance().registerPage("whatsapp", "WhatsApp Web", page);
		await page.goto(WHATSAPP_WEB_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		options.onOpened?.(WHATSAPP_WEB_URL);

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (!browser.connected) {
				throw new Error("Browser window was closed before WhatsApp Web finished linking.");
			}
			if (await isWhatsAppWebChatListReady(page)) {
				await new Promise(r => setTimeout(r, 2_000));
				fs.writeFileSync(path.join(options.profileDir, ".linked"), new Date().toISOString(), { mode: 0o600 });
				return { profileDir: options.profileDir };
			}
			await new Promise(r => setTimeout(r, 1_500));
		}
		throw new Error(`WhatsApp Web login timed out after ${Math.round(timeoutMs / 1000)}s.`);
	} finally {
		await browser.close().catch(() => {});
	}
}

/**
 * Convert a user query or WhatsApp JID into the string WhatsApp Web's sidebar
 * search box expects (strips `@s.whatsapp.net` / `@c.us` and leading `0` on
 * local numbers so e.g. `0559550641` matches `+233 55 955 0641`).
 */
export function toWhatsAppWebSearchQuery(target: string): string {
	const trimmed = target.trim();
	if (!trimmed) return "";
	const lower = trimmed.toLowerCase();
	const stripped =
		lower.endsWith("@s.whatsapp.net") || lower.endsWith("@c.us")
			? (trimmed.split("@")[0]?.replace(/:\d+$/, "") ?? "")
			: trimmed;
	const digits = extractWhatsAppPhoneDigits(stripped);
	if (digits.length >= 7) {
		const local = digits.replace(/^0+/, "");
		return local.length >= 7 ? local : digits;
	}
	return stripped.trim();
}

/**
 * Match a rendered WhatsApp Web chat row title/subtitle against a query,
 * normalizing phone formatting (`+233 55 955 0641`, `0559550641`, `233559550641@s.whatsapp.net`)
 * and `@username` handles (`@Alice`, `alice`).
 */
export function matchesWhatsAppWebLabel(label: string, target: string): boolean {
	const l = label.trim();
	const t = target.trim();
	if (!t) return true;
	if (!l) return false;
	const lowerL = l.toLowerCase();
	const lowerT = t.toLowerCase();
	if (lowerL.includes(lowerT)) return true;
	if (isWhatsAppUsername(t) && lowerL.includes(lowerT.slice(1))) return true;
	const targetClean = toWhatsAppWebSearchQuery(t);
	if (targetClean && lowerL.includes(targetClean.toLowerCase())) return true;
	// Multi-token match (e.g. "study abroad 6" -> "Study Abroad Group 6"):
	// every word/number token must appear in the label, with word-boundary matching for short tokens/numbers.
	const tokens = lowerT.split(/[^a-z0-9]+/).filter(Boolean);
	if (tokens.length >= 2) {
		const allMatch = tokens.every(tok => {
			if (tok.length <= 2 || /^\d+$/.test(tok)) {
				const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
				return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(lowerL);
			}
			return lowerL.includes(tok);
		});
		if (allMatch) return true;
	}
	const qDigits = extractWhatsAppPhoneDigits(t);
	const lDigits = extractWhatsAppPhoneDigits(l);
	return matchesPhoneDigits(lDigits, qDigits);
}

export interface WhatsAppWebScrapedRow {
	title: string;
	subtitle?: string;
	unreadCount?: number;
	x?: number;
	y?: number;
	top?: number;
}

function extractUsernameToken(text?: string): string | undefined {
	if (!text) return undefined;
	const m = text.match(/@[a-z0-9._]{3,35}/i);
	return m ? m[0] : undefined;
}

/**
 * Deduplicate and filter scraped WhatsApp Web `#pane-side` / New Chat drawer rows into
 * `WhatsAppChatSummary` entries, preserving unsaved phone numbers (`@s.whatsapp.net`)
 * and `@username` handles cleanly.
 */
export function extractWhatsAppWebChatsFromRows(
	rows: WhatsAppWebScrapedRow[],
	query?: string,
	limit = 25,
): WhatsAppChatSummary[] {
	const q = query?.trim() ?? "";
	const seen = new Set<string>();
	const out: WhatsAppChatSummary[] = [];
	for (const row of rows) {
		const title = row.title.replace(/\s+/g, " ").trim();
		const subtitle = row.subtitle?.replace(/\s+/g, " ").trim();
		if (!title) continue;
		if (q && !matchesWhatsAppWebLabel(title, q) && !(subtitle && matchesWhatsAppWebLabel(subtitle, q))) {
			continue;
		}
		const digits = extractWhatsAppPhoneDigits(title);
		const handle = isWhatsAppUsername(title) ? title : extractUsernameToken(subtitle);
		const dedupeKey = digits.length >= 7 ? digits : handle ? handle.toLowerCase() : title.toLowerCase();
		if (seen.has(dedupeKey)) continue;
		seen.add(dedupeKey);
		const jid = digits.length >= 7 ? `${digits}@s.whatsapp.net` : handle ? handle.toLowerCase() : title;
		const displayName =
			handle && !title.toLowerCase().includes(handle.toLowerCase()) ? `${title} (${handle})` : title;
		out.push({
			jid,
			name: displayName,
			...(digits.length >= 7 ? { phone: `+${digits}` } : {}),
			isGroup: false,
			hasChat: true,
			...(row.unreadCount && row.unreadCount > 0 ? { unreadCount: row.unreadCount } : {}),
		});
		if (out.length >= limit) break;
	}
	return out;
}

export function pickBestWhatsAppWebRow<T extends WhatsAppWebScrapedRow>(rows: T[], target: string): T | null {
	const trimmed = target.trim();
	if (!trimmed) return null;
	const lower = trimmed.toLowerCase();
	const qDigits = extractWhatsAppPhoneDigits(trimmed);
	const qLocal = qDigits.replace(/^0+/, "");

	const exactTitle = rows.find(r => r.title.trim().toLowerCase() === lower);
	if (exactTitle) return exactTitle;

	if (isWhatsAppUsername(trimmed)) {
		const exactHandle = rows.find(r => {
			const h = isWhatsAppUsername(r.title) ? r.title : extractUsernameToken(r.subtitle);
			return Boolean(h && h.toLowerCase() === lower);
		});
		if (exactHandle) return exactHandle;
	}

	if (qDigits.length >= 7) {
		const exactDigits = rows.find(r => {
			const rDigits = extractWhatsAppPhoneDigits(r.title);
			return Boolean(rDigits && (rDigits === qDigits || (qLocal.length >= 7 && rDigits.replace(/^0+/, "") === qLocal)));
		});
		if (exactDigits) return exactDigits;
	}

	const labelMatch = rows.find(r => matchesWhatsAppWebLabel(r.title, trimmed));
	if (labelMatch) return labelMatch;

	return rows.find(r => Boolean(r.subtitle && matchesWhatsAppWebLabel(r.subtitle, trimmed))) ?? null;
}

/**
 * Self-contained DOM extractor executed inside `page.evaluate(...)` on WhatsApp Web
 * `#pane-side` or the New Chat drawer (`mode = "drawer"`).
 * Groups spans by chat row, ignoring section dividers, timestamps, icons, unread badges, and lower-band previews.
 */
export function scrapeVisibleWhatsAppRowsInBrowser(mode: string = "pane-side"): Array<{
	title: string;
	subtitle?: string;
	unreadCount?: number;
	x: number;
	y: number;
	top: number;
}> {
	const doc = document as any;
	const rowEls =
		mode === "drawer"
			? (Array.from(doc.querySelectorAll('[role="listitem"]')) as any[]).filter(el => !el.closest?.("#pane-side"))
			: (Array.from(doc.querySelectorAll('#pane-side [role="listitem"], #pane-side [role="row"]')) as any[]);
	const skipRe =
		/^(chats|messages|contacts|groups|groups in common|in a group with you|chats and messages|unread|favorites|archived|locked chats|pinned|muted|new chat|new group|new contact|new community|contacts on whatsapp|frequently contacted|other people( on whatsapp)?|people|looking for.*|no results.*|\d+\s+unread\s+messages?|\d{1,2}:\d{2}(\s*(am|pm))?|yesterday|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?|[a-z#])$|\bis also in this group$/i;
	const rowsWithRect = rowEls
		.map(el => ({ el, rect: el.getBoundingClientRect() }))
		.filter(item => item.rect.width > 120 && item.rect.height >= 24 && (mode !== "drawer" || item.rect.top > 90))
		.sort((a, b) => a.rect.top - b.rect.top);

	const out: Array<{
		title: string;
		subtitle?: string;
		unreadCount?: number;
		x: number;
		y: number;
		top: number;
	}> = [];
	const seenRowKeys = new Set<string>();

	for (const { el, rect } of rowsWithRect) {
		const rowText = (el.innerText ?? "").replace(/\s+/g, " ").trim();
		if (!rowText || skipRe.test(rowText)) continue;

		const rawSpans = Array.from(el.querySelectorAll("span")) as any[];
		const spanInfos: Array<{ text: string; hasTitleAttr: boolean; top: number; left: number }> = [];
		const seenTexts = new Set<string>();
		for (const sp of rawSpans) {
			if (sp.closest?.('[aria-hidden="true"], [data-icon], svg, [aria-label*="unread" i], [aria-label*="pinned" i], [aria-label*="muted" i]')) {
				continue;
			}
			// Skip search-highlight child spans (e.g. <span class="matched-text">) nested inside a full title/dir="auto" span
			if (sp.parentElement?.closest?.('span[title], span[dir="auto"]')) {
				continue;
			}
			const hasTitleAttr = Boolean(sp.getAttribute?.("title"));
			const hasDirAuto = sp.getAttribute?.("dir") === "auto";
			const isLeaf = !sp.querySelector?.("span");
			if (!hasTitleAttr && !hasDirAuto && !isLeaf) continue;
			const r = sp.getBoundingClientRect();
			if (r.width <= 4 || r.height <= 4) continue;
			const text = ((hasTitleAttr ? sp.getAttribute("title") : null) ?? sp.textContent ?? "")
				.replace(/\s+/g, " ")
				.trim();
			if (!text || text.length > 100 || /^(wds-ic-|ic-)/i.test(text)) continue;
			const key = `${Math.round(r.top / 4)}:${text}`;
			if (seenTexts.has(key)) continue;
			seenTexts.add(key);
			spanInfos.push({ text, hasTitleAttr, top: r.top, left: r.left });
		}

		spanInfos.sort((a, b) => {
			const bandA = Math.round(a.top / 6);
			const bandB = Math.round(b.top / 6);
			if (bandA !== bandB) return bandA - bandB;
			return a.left - b.left;
		});

		const filtered = spanInfos.filter(s => {
			if (skipRe.test(s.text)) return false;
			if (/^\d{1,5}$/.test(s.text) && s.left > rect.left + rect.width * 0.55) return false;
			return true;
		});
		if (filtered.length === 0) continue;

		const primary = filtered[0]!;
		let subtitle: string | undefined;
		for (let i = 1; i < filtered.length; i++) {
			const cand = filtered[i]!;
			const isHandle = /^@[a-z0-9._]{3,35}$/i.test(cand.text);
			const isPushName = Math.abs(cand.top - primary.top) <= 12 && cand.text.startsWith("~");
			if ((isHandle && cand.text.toLowerCase() !== primary.text.toLowerCase()) || isPushName) {
				subtitle = cand.text;
				break;
			}
		}

		let unreadCount: number | undefined;
		const unreadEl = el.querySelector?.('[aria-label*="unread" i]');
		if (unreadEl) {
			const m = (unreadEl.getAttribute?.("aria-label") ?? unreadEl.textContent ?? "").match(/\d+/);
			if (m) unreadCount = Number(m[0]);
		}

		const rowKey = `${primary.text.toLowerCase()}|${subtitle ?? ""}`;
		if (seenRowKeys.has(rowKey)) continue;
		seenRowKeys.add(rowKey);

		out.push({
			title: primary.text,
			...(subtitle ? { subtitle } : {}),
			...(unreadCount && Number.isFinite(unreadCount) ? { unreadCount } : {}),
			x: rect.x + Math.min(rect.width * 0.5, 160),
			y: rect.y + rect.height / 2,
			top: rect.top,
		});
	}
	return out;
}

async function typeIntoWhatsAppWebSearchBox(page: Page, queryText: string): Promise<boolean> {
	const searchBox =
		(await page.$('input[data-tab="3"]')) ??
		(await page.$('input[aria-label*="Search"]')) ??
		(await page.$('div[contenteditable="true"][data-tab="3"]')) ??
		(await page.$('div[aria-label="Search input textbox"]')) ??
		(await page.$('#side [role="textbox"]'));
	if (!searchBox) return false;
	await searchBox.click();
	await page.keyboard.down("Control");
	await page.keyboard.press("a");
	await page.keyboard.up("Control");
	await page.keyboard.press("Backspace");
	if (queryText) {
		await searchBox.type(queryText, { delay: 20 });
	}
	return true;
}

async function waitAndLoadWhatsAppWebReady(page: Page): Promise<void> {
	const startedAt = Date.now();
	const baseDeadline = startedAt + 35_000;
	const maxDeadline = startedAt + 80_000;
	let ready = false;
	let lastStatus = "loading";
	while (Date.now() < maxDeadline) {
		if (await isWhatsAppWebChatListReady(page)) {
			ready = true;
			break;
		}
		const state = await page
			.evaluate(() => {
				const doc = document as any;
				const hasQr =
					Boolean(doc.querySelector('canvas[aria-label*="Scan"]')) ||
					Boolean(doc.querySelector("[data-ref] canvas"));
				const useHereBtn = Array.from(doc.querySelectorAll('button, [role="button"]')).find((el: any) => {
					const r = el.getBoundingClientRect();
					return r.width > 0 && r.height > 0 && /^use here$/i.test(String(el.textContent ?? "").trim());
				}) as any;
				if (useHereBtn) {
					useHereBtn.click();
				}
				const bodyText = String(doc.body?.innerText ?? "");
				const isLoading =
					Boolean(useHereBtn) ||
					Boolean(doc.querySelector('progress, [role="progressbar"]')) ||
					/loading your chats|end-to-end encrypted|connecting|organizing/i.test(bodyText);
				const status = hasQr
					? "qr"
					: useHereBtn
						? "use_here"
						: /computer not connected|offline/i.test(bodyText)
							? "offline"
							: isLoading
								? "loading"
								: bodyText.trim().length > 0
									? "splash"
									: "blank";
				return { hasQr, isLoading, status };
			})
			.catch(() => ({ hasQr: false, isLoading: false, status: "eval_error" }));
		lastStatus = state.status;
		if (state.hasQr) {
			throw new Error("WhatsApp Web session expired. Re-link via whatsapp(action='connect_web').");
		}
		if (Date.now() >= baseDeadline && !state.isLoading) {
			break;
		}
		await new Promise(r => setTimeout(r, 600));
	}
	if (!ready) {
		throw new Error(`Timed out loading WhatsApp Web chat list (status: ${lastStatus}).`);
	}
	await waitForWhatsAppWebSync(page);
}

async function collectScrolledPaneSideRows(
	page: Page,
	maxRows: number,
	maxScrollSteps = 8,
): Promise<WhatsAppWebScrapedRow[]> {
	const seen = new Set<string>();
	const collected: WhatsAppWebScrapedRow[] = [];

	const addBatch = (batch: WhatsAppWebScrapedRow[]) => {
		for (const row of batch) {
			const key = `${row.title.toLowerCase()}|${row.subtitle ?? ""}`;
			if (seen.has(key)) continue;
			seen.add(key);
			collected.push(row);
		}
	};

	for (let step = 0; step <= maxScrollSteps; step++) {
		const batch = await page.evaluate(scrapeVisibleWhatsAppRowsInBrowser, "pane-side").catch(() => []);
		addBatch(batch);
		if (collected.length >= maxRows || step === maxScrollSteps) break;

		const scrolled = await page
			.evaluate(() => {
				const doc = document as any;
				const pane =
					doc.querySelector('#pane-side') ??
					doc.querySelector('div[aria-label="Chat list"]');
				if (!pane) return false;
				const prev = pane.scrollTop;
				const delta = Math.max(240, Math.round((pane.clientHeight || 500) * 0.8));
				pane.scrollTop = prev + delta;
				return pane.scrollTop > prev;
			})
			.catch(() => false);
		if (!scrolled) break;
		await new Promise(r => setTimeout(r, 450));
	}

	return collected;
}

/**
 * Search WhatsApp Web's `New chat` drawer (`Search name, number or @username`)
 * to discover contacts and global `@username` accounts not yet in your chat list.
 */
async function searchWhatsAppWebNewChatDrawer(
	page: Page,
	queryText: string,
	rawTarget: string,
): Promise<WhatsAppWebScrapedRow[]> {
	await typeIntoWhatsAppWebSearchBox(page, "").catch(() => {});
	const newChatBtn =
		(await page.$('button[aria-label*="New chat" i]')) ??
		(await page.$('[role="button"][aria-label*="New chat" i]')) ??
		(await page.$('[title*="New chat" i]'));
	if (!newChatBtn) return [];
	await newChatBtn.click();

	const inputSelector = 'input[aria-label*="@username" i], input[placeholder*="@username" i]';
	const drawerInput = await page.waitForSelector(inputSelector, { timeout: 6_000 }).catch(() => null);
	if (!drawerInput) return [];

	await drawerInput.click();
	await page.keyboard.down("Control");
	await page.keyboard.press("a");
	await page.keyboard.up("Control");
	await page.keyboard.press("Backspace");
	await drawerInput.type(queryText, { delay: 25 });

	const deadline = Date.now() + 6_000;
	let latestRows: WhatsAppWebScrapedRow[] = [];
	while (Date.now() < deadline) {
		const snap = await page
			.evaluate(() => {
				const doc = document as any;
				const noResults = Array.from(doc.querySelectorAll("span, div")).some((el: any) => {
					if (el.children.length > 0 || el.closest?.("#pane-side")) return false;
					const r = el.getBoundingClientRect();
					return r.x < 500 && r.y > 100 && /^no results found/i.test((el.textContent ?? "").trim());
				});
				return { noResults };
			})
			.catch(() => ({ noResults: false }));
		latestRows = await page.evaluate(scrapeVisibleWhatsAppRowsInBrowser, "drawer").catch(() => []);
		if (pickBestWhatsAppWebRow(latestRows, rawTarget)) {
			return latestRows;
		}
		if (snap.noResults) {
			return [];
		}
		await new Promise(r => setTimeout(r, 350));
	}
	return latestRows;
}

/**
 * Open `web.whatsapp.com` in headless Chromium and list chats/contacts from
 * `#pane-side` (plus `New chat` drawer global `@username` discovery when searching `@username`
 * or when `#pane-side` has no direct match).
 */
export async function listWhatsAppWebChats(options: {
	profileDir: string;
	query?: string;
	limit?: number;
	signal?: AbortSignal;
}): Promise<WhatsAppChatSummary[]> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		return [];
	}
	const maxCount = Math.min(Math.max(options.limit ?? 25, 1), 100);
	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const rawQuery = options.query?.trim() ?? "";
			const searchQuery = rawQuery ? toWhatsAppWebSearchQuery(rawQuery) : "";
			if (searchQuery) {
				if (await typeIntoWhatsAppWebSearchBox(page, searchQuery)) {
					await sleepAbortable(2_000, options.signal);
				}
			}

			let scraped = await collectScrolledPaneSideRows(page, maxCount, searchQuery ? 2 : 8);
			let chats = extractWhatsAppWebChatsFromRows(scraped, rawQuery, maxCount);
			// If WhatsApp Web's own search returned visible chat rows (e.g. matched by initials, nickname, or phone)
			// that didn't literally match the strict client-side label filter, return those visible chats to the AI!
			if (rawQuery && chats.length === 0 && scraped.length > 0) {
				chats = extractWhatsAppWebChatsFromRows(scraped, "", maxCount);
			}

			const qDigits = rawQuery ? extractWhatsAppPhoneDigits(rawQuery) : "";
			if (chats.length === 0 && qDigits.length >= 10) {
				const tail9 = qDigits.slice(-9);
				if (tail9 !== searchQuery && (await typeIntoWhatsAppWebSearchBox(page, tail9))) {
					await sleepAbortable(2_000, options.signal);
					scraped = await collectScrolledPaneSideRows(page, maxCount, 2);
					chats = extractWhatsAppWebChatsFromRows(scraped, rawQuery, maxCount);
				}
			}

			if (rawQuery && (isWhatsAppUsername(rawQuery) || chats.length === 0)) {
				const drawerRows = await searchWhatsAppWebNewChatDrawer(page, searchQuery || rawQuery, rawQuery);
				const drawerChats = extractWhatsAppWebChatsFromRows(drawerRows, rawQuery, maxCount);
				const seen = new Set(chats.map(c => c.jid.toLowerCase()));
				for (const dc of drawerChats) {
					if (!seen.has(dc.jid.toLowerCase())) {
						seen.add(dc.jid.toLowerCase());
						chats.push(dc);
					}
				}
			}

			return chats.slice(0, maxCount);
		},
		options.signal,
	);
}

async function openWhatsAppWebChatOnPage(page: Page, rawTarget: string): Promise<string> {
	// Fast path: if the requested chat is already open in `#main header`, skip searching `#pane-side`!
	const currentHeader = await page
		.evaluate(() => {
			const doc = document as any;
			const ignoreRe =
				/^(click here for contact info|tap here for contact info|business account|online|typing\.{0,3}|recording audio\.{0,3}|last seen\b.*|ic-[a-z-]+)$/i;
			const spans = Array.from(
				doc.querySelectorAll('#main header span[dir="auto"], #main header span[title]') as Iterable<any>,
			);
			for (const el of spans) {
				const raw = ((el?.getAttribute?.("title") ?? el?.textContent ?? "") as string).replace(/\s+/g, " ").trim();
				if (raw && !ignoreRe.test(raw)) return raw;
			}
			return "";
		})
		.catch(() => "");
	if (currentHeader) {
		const targetLower = rawTarget.trim().toLowerCase();
		const headerLower = currentHeader.toLowerCase();
		const targetDigits = extractWhatsAppPhoneDigits(rawTarget);
		const headerDigits = extractWhatsAppPhoneDigits(currentHeader);
		if (
			headerLower === targetLower ||
			(targetDigits.length >= 9 && headerDigits.length >= 9 && matchesPhoneDigits(headerDigits, targetDigits))
		) {
			return currentHeader;
		}
	}

	const primarySearch = toWhatsAppWebSearchQuery(rawTarget);
	if (!(await typeIntoWhatsAppWebSearchBox(page, primarySearch))) {
		throw new Error("Could not find WhatsApp Web search input.");
	}

	let lastVisibleCandidates: string[] = [];
	const recordCandidates = (rows: WhatsAppWebScrapedRow[]) => {
		const titles = Array.from(new Set(rows.map(r => r.title.trim()).filter(Boolean))).slice(0, 8);
		if (titles.length > 0) lastVisibleCandidates = titles;
	};

	const pollForMatchedRow = async (timeoutMs: number) => {
		const searchDeadline = Date.now() + timeoutMs;
		let lastRows: WhatsAppWebScrapedRow[] = [];
		while (Date.now() < searchDeadline) {
			const rows = await page.evaluate(scrapeVisibleWhatsAppRowsInBrowser, "pane-side").catch(() => []);
			lastRows = rows;
			recordCandidates(rows);
			const best = pickBestWhatsAppWebRow(rows, rawTarget);
			if (best) return best;
			await new Promise(r => setTimeout(r, 300));
		}
		// Fallback: WhatsApp Web's own server-side search matches phone numbers, pushnames, and contact fields
		// even when the displayed row title doesn't literally contain the query (e.g. searching a phone number
		// shows saved contact "Daddy"). If `#pane-side` shows a "Chats" section with a real chat row right under it,
		// click that top chat result instead of clearing and re-searching in a loop.
		if (lastRows.length > 0) {
			const topChatUnderChatsSection = await page
				.evaluate(() => {
					const doc = document as any;
					const pane = doc.querySelector("#pane-side");
					if (!pane) return null;
					const rows = Array.from(pane.querySelectorAll('[role="listitem"], [role="row"]')) as any[];
					let chatsHeaderTop: number | null = null;
					let messagesHeaderTop: number | null = null;
					for (const el of rows) {
						const txt = String(el.innerText ?? "").replace(/\s+/g, " ").trim().toLowerCase();
						const r = el.getBoundingClientRect?.();
						if (!r || r.width < 80) continue;
						if (txt === "chats" && chatsHeaderTop === null) chatsHeaderTop = r.top;
						if (txt === "messages" && messagesHeaderTop === null) messagesHeaderTop = r.top;
					}
					if (chatsHeaderTop === null) return null;
					return { chatsHeaderTop, messagesHeaderTop };
				})
				.catch(() => null);
			if (topChatUnderChatsSection) {
				const candidate = lastRows.find(
					r =>
						typeof r.top === "number" &&
						r.top > topChatUnderChatsSection.chatsHeaderTop + 10 &&
						(topChatUnderChatsSection.messagesHeaderTop === null || r.top < topChatUnderChatsSection.messagesHeaderTop - 4),
				);
				if (candidate) return candidate;
			}
		}
		return null;
	};

	let matchedRow: WhatsAppWebScrapedRow | null = await pollForMatchedRow(3_000);
	let matchedMode: "pane-side" | "drawer" = "pane-side";
	const qDigits = extractWhatsAppPhoneDigits(rawTarget);
	if (!matchedRow && qDigits.length >= 10) {
		const tail9 = qDigits.slice(-9);
		if (tail9 !== primarySearch && (await typeIntoWhatsAppWebSearchBox(page, tail9))) {
			matchedRow = await pollForMatchedRow(3_500);
		}
	}

	if (!matchedRow) {
		const drawerRows = await searchWhatsAppWebNewChatDrawer(page, primarySearch || rawTarget, rawTarget);
		recordCandidates(drawerRows);
		matchedRow = pickBestWhatsAppWebRow(drawerRows, rawTarget);
		if (matchedRow) matchedMode = "drawer";
	}

	let matchedName = matchedRow?.title || (qDigits ? `+${qDigits}` : rawTarget);

	if (matchedRow) {
		// Virtualized search rows in `#pane-side` can sit off-screen (e.g. y > viewport height).
		// Always scroll the matched row into the visible viewport before clicking, and recompute fresh coordinates.
		const scrollAndGetFreshPoint = async (title: string, mode: "pane-side" | "drawer", domClick: boolean) => {
			return page
				.evaluate(
					(targetTitle: string, searchMode: string, triggerDomClick: boolean) => {
						const doc = document as any;
						const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
						const want = norm(targetTitle);
						const rowEls =
							searchMode === "drawer"
								? (Array.from(doc.querySelectorAll('[role="listitem"]')) as any[]).filter(
										el => !el.closest?.("#pane-side"),
									)
								: (Array.from(doc.querySelectorAll('#pane-side [role="listitem"], #pane-side [role="row"]')) as any[]);
						let bestEl: any = null;
						for (const el of rowEls) {
							// Only check the row's PRIMARY title span (topmost non-icon title/dir="auto" span),
							// NOT lower-band message preview / group-sender spans (e.g. "Daddy: Photo" inside a group row).
							const spans = (Array.from(el.querySelectorAll?.('span[title], span[dir="auto"]') ?? []) as any[])
								.filter(sp => {
									if (sp.closest?.('[aria-hidden="true"], [data-icon], svg, [aria-label*="unread" i]')) return false;
									const r = sp.getBoundingClientRect?.();
									return r && r.width > 4 && r.height > 4;
								})
								.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
							const primarySpan = spans[0];
							const primaryText = primarySpan
								? norm(String(primarySpan.getAttribute?.("title") ?? primarySpan.textContent ?? ""))
								: "";
							if (primaryText === want) {
								bestEl = el;
								break;
							}
							if (!bestEl && primaryText && primaryText.includes(want)) {
								bestEl = el;
							}
						}
						if (!bestEl) return null;
						bestEl.scrollIntoView?.({ block: "center", inline: "nearest" });
						if (triggerDomClick) {
							const target = bestEl.querySelector?.('[role="gridcell"]') ?? bestEl;
							// WhatsApp Web React list rows often respond to mousedown + mouseup + click
							target.dispatchEvent?.(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
							target.dispatchEvent?.(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
							if (typeof target.click === "function") target.click();
						}
						const r = bestEl.getBoundingClientRect?.();
						if (!r || r.width <= 0 || r.height <= 0) return null;
						return {
							x: r.x + Math.min(r.width * 0.5, 160),
							y: r.y + r.height / 2,
							inView: r.top >= 0 && r.bottom <= (window.innerHeight || 860),
						};
					},
					title,
					mode,
					domClick,
				)
				.catch(() => null);
		};

		const readHeaderTitleNow = async () =>
			page
				.evaluate(() => {
					const doc = document as any;
					const ignoreRe =
						/^(click here for contact info|tap here for contact info|business account|online|typing\.{0,3}|recording audio\.{0,3}|last seen\b.*|ic-[a-z-]+)$/i;
					const spans = Array.from(
						doc.querySelectorAll('#main header span[dir="auto"], #main header span[title]') as Iterable<any>,
					);
					for (const el of spans) {
						const raw = ((el?.getAttribute?.("title") ?? el?.textContent ?? "") as string).replace(/\s+/g, " ").trim();
						if (raw && !ignoreRe.test(raw)) return raw;
					}
					return "";
				})
				.catch(() => "");

		const waitForChatSwitch = async (timeoutMs: number) => {
			const wantLower = matchedRow!.title.trim().toLowerCase();
			const prevLower = currentHeader.trim().toLowerCase();
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const h = (await readHeaderTitleNow()).trim().toLowerCase();
				if (h && (h === wantLower || h.includes(wantLower) || wantLower.includes(h) || (prevLower && h !== prevLower))) {
					return true;
				}
				await new Promise(r => setTimeout(r, 200));
			}
			return false;
		};

		const scrolled = await scrollAndGetFreshPoint(matchedRow.title, matchedMode, false);
		await new Promise(r => setTimeout(r, 150));
		const fresh = await scrollAndGetFreshPoint(matchedRow.title, matchedMode, false);
		const clickPoint = fresh ?? scrolled;
		if (clickPoint && clickPoint.inView) {
			await page.mouse.click(clickPoint.x, clickPoint.y);
		} else {
			await scrollAndGetFreshPoint(matchedRow.title, matchedMode, true);
		}

		// Verify `#main header` actually switched to the target chat; if not, retry with React mouse events + fresh click
		let switched = await waitForChatSwitch(3_000);
		if (!switched) {
			const retryPt = await scrollAndGetFreshPoint(matchedRow.title, matchedMode, true);
			await new Promise(r => setTimeout(r, 150));
			if (retryPt && retryPt.inView) {
				await page.mouse.click(retryPt.x, retryPt.y);
			}
			switched = await waitForChatSwitch(3_500);
		}
		if (!switched) {
			// Final fallback: clear search box focus with Enter on the highlighted row if still not opened
			await page.keyboard.press("Enter").catch(() => {});
			await waitForChatSwitch(2_000);
		}
	} else {
		const isIntlPhone =
			qDigits.length >= 10 &&
			(rawTarget.startsWith("+") ||
				rawTarget.toLowerCase().includes("@s.whatsapp.net") ||
				rawTarget.toLowerCase().includes("@c.us") ||
				(!rawTarget.startsWith("0") && qDigits.length >= 11));
		if (!isIntlPhone) {
			const visibleHint =
				lastVisibleCandidates.length > 0
					? ` Visible search results on screen: ${lastVisibleCandidates.map(t => `"${t}"`).join(", ")}. Ask the user which one to open or retry with the exact chat name.`
					: "";
			throw new Error(`Could not find WhatsApp chat "${rawTarget}" in WhatsApp Web.${visibleHint}`);
		}
		await page.goto(`${WHATSAPP_WEB_URL}send?phone=${encodeURIComponent(qDigits)}`, {
			waitUntil: "domcontentloaded",
			timeout: 45_000,
		});
		const openDeadline = Date.now() + 25_000;
		let mainReady = false;
		while (Date.now() < openDeadline) {
			const state = await page
				.evaluate(() => {
					const doc = document as any;
					if (doc.querySelector("#main header") || doc.querySelector('#main [role="row"]')) return "ready";
					if (doc.querySelector('canvas[aria-label*="Scan"]')) return "qr";
					const bodyText = (doc.body?.innerText ?? "").toLowerCase();
					if (bodyText.includes("phone number shared via url is invalid")) return "invalid";
					return "waiting";
				})
				.catch(() => "waiting");
			if (state === "ready") {
				mainReady = true;
				break;
			}
			if (state === "qr") {
				throw new Error("WhatsApp Web session expired. Re-link via whatsapp(action='connect_web').");
			}
			if (state === "invalid") {
				throw new Error(`WhatsApp could not open +${qDigits}: phone number is not registered on WhatsApp.`);
			}
			await new Promise(r => setTimeout(r, 500));
		}
		if (!mainReady) {
			throw new Error(`Could not find or open WhatsApp chat "${rawTarget}" in WhatsApp Web.`);
		}
	}

	await page.waitForSelector('#main header, #main [role="row"]', { timeout: 15_000 }).catch(() => {});
	await new Promise(r => setTimeout(r, 450));

	const headerTitle = await page
		.evaluate(() => {
			const doc = document as any;
			const ignoreRe =
				/^(click here for contact info|tap here for contact info|business account|online|typing\.{0,3}|recording audio\.{0,3}|last seen\b.*|ic-[a-z-]+)$/i;
			const spans = Array.from(
				doc.querySelectorAll('#main header span[dir="auto"], #main header span[title]') as Iterable<any>,
			);
			for (const el of spans) {
				const raw = ((el?.getAttribute?.("title") ?? el?.textContent ?? "") as string).replace(/\s+/g, " ").trim();
				if (raw && !ignoreRe.test(raw)) {
					return raw;
				}
			}
			return "";
		})
		.catch(() => "");
	if (headerTitle) {
		matchedName = headerTitle;
	}
	return matchedName;
}

/**
 * Open `web.whatsapp.com` in headless Chromium, search and open ONLY the
 * requested chat/group/`@username`, scrape its visible previous message history,
 * and close without caching any other chat.
 */
function throwIfWhatsAppAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new Error("WhatsApp Web operation aborted.");
	}
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new Error("WhatsApp Web operation aborted."));
	return new Promise<void>((resolve, reject) => {
		let onAbort: (() => void) | undefined;
		const timer = setTimeout(() => {
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		if (signal) {
			onAbort = () => {
				clearTimeout(timer);
				reject(new Error("WhatsApp Web operation aborted."));
			};
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

async function withWhatsAppWebPage<T>(
	profileDir: string,
	fn: (page: Page) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	throwIfWhatsAppAborted(signal);
	ensureWarmExitCleanup();
	return withWhatsAppWebLock(profileDir, async () => {
		throwIfWhatsAppAborted(signal);
		let session = warmWhatsAppSessions.get(profileDir);
		let reused = false;
		if (session) {
			if (session.idleTimer) {
				clearTimeout(session.idleTimer);
				session.idleTimer = undefined;
			}
			const alive =
				session.browser.connected &&
				!session.page.isClosed() &&
				(await isWhatsAppWebChatListReady(session.page).catch(() => false));
			if (alive) {
				reused = true;
			} else {
				await closeWarmWhatsAppWebSession(profileDir);
				session = undefined;
			}
		}

		if (!session) {
			const { browser, attachedExternal } = await launchWhatsAppChromium({
				profileDir,
				headless: true,
				allowAttach: true,
			});
			const pages = await browser.pages();
			const existingWaPage = attachedExternal
				? pages.find(p => !p.isClosed() && p.url().includes("web.whatsapp.com"))
				: undefined;
			const page = existingWaPage ?? pages[0] ?? (await browser.newPage());
			session = { browser, page, attachedExternal };
			warmWhatsAppSessions.set(profileDir, session);
			if (existingWaPage && (await isWhatsAppWebChatListReady(page).catch(() => false))) {
				reused = true;
			}
			ProjectorBridge.getInstance().registerPage("whatsapp", "WhatsApp Web", page, async () => {
				await closeWarmWhatsAppWebSession(profileDir);
			});
		}

		const activeSession = session;
		let abortedMidCall = false;
		let onAbort: (() => void) | undefined;
		if (signal) {
			onAbort = () => {
				abortedMidCall = true;
				void closeWarmWhatsAppWebSession(profileDir);
			};
			if (signal.aborted) {
				abortedMidCall = true;
				await closeWarmWhatsAppWebSession(profileDir);
				throw new Error("WhatsApp Web operation aborted.");
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}

		try {
			if (!reused) {
				throwIfWhatsAppAborted(signal);
				await activeSession.page.goto(WHATSAPP_WEB_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
				throwIfWhatsAppAborted(signal);
				await waitAndLoadWhatsAppWebReady(activeSession.page);
			}
			throwIfWhatsAppAborted(signal);
			return await fn(activeSession.page);
		} catch (err) {
			if (abortedMidCall || !activeSession.browser.connected || activeSession.page.isClosed()) {
				await closeWarmWhatsAppWebSession(profileDir);
			}
			throw err;
		} finally {
			if (signal && onAbort) signal.removeEventListener("abort", onAbort);
			if (!abortedMidCall && warmWhatsAppSessions.get(profileDir) === activeSession) {
				scheduleWarmSessionIdleClose(profileDir);
			}
		}
	});
}

async function scrollMainChatUpOneStep(page: Page): Promise<boolean> {
	return page
		.evaluate(() => {
			const doc = document as any;
			const main = doc.querySelector("#main");
			if (!main) return false;
			const scrollers = Array.from(main.querySelectorAll("div")).filter(
				(d: any) => d.scrollHeight > d.clientHeight + 40 && d.clientHeight > 150,
			) as any[];
			scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight);
			const scroller = scrollers[0];
			if (!scroller || scroller.scrollTop <= 0) {
				return false;
			}
			const prev = scroller.scrollTop;
			// Use a 45% viewport step (55% overlap) so WhatsApp Web's virtualized list never skips messages between scrapes.
			scroller.scrollTop = Math.max(0, prev - Math.max(240, Math.round(scroller.clientHeight * 0.45)));
			return scroller.scrollTop < prev;
		})
		.catch(() => false);
}

interface RawScrapedWhatsAppMessage {
	dedupKey: string;
	idx: number;
	fromMe: boolean;
	dayLabel: string;
	prePlain: string;
	quoteText?: string;
	text: string;
	mediaTag?: string;
	imageDataUrls: string[];
}

async function scrapeVisibleMainChatMessages(page: Page): Promise<RawScrapedWhatsAppMessage[]> {
	return page.evaluate(async () => {
		const doc = document as any;
		const main = doc.querySelector("#main");
		if (!main) return [];

		const rowCandidates = Array.from(main.querySelectorAll('[role="row"]') as Iterable<any>);
		const nodes =
			rowCandidates.length > 0
				? rowCandidates
				: (Array.from(main.querySelectorAll("div.message-in, div.message-out")) as any[]);

		const bannerSkipRe = /^(syncing older messages\.?|messages and calls are end-to-end encrypted.*)$/i;
		const dayDividerRe =
			/^(today|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}|[a-z]+\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[a-z]+\s+\d{4})$/i;

		const blobToDataUrl = async (src: string): Promise<string | null> => {
			try {
				if (src.startsWith("data:image/")) return src;
				if (!src.startsWith("blob:")) return null;
				const resp = await fetch(src);
				const blob = await resp.blob();
				return await new Promise<string | null>(resolve => {
					const reader = new (globalThis as any).FileReader();
					reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
					reader.onerror = () => resolve(null);
					reader.readAsDataURL(blob);
				});
			} catch {
				return null;
			}
		};

		const extracted: Array<{
			dedupKey: string;
			idx: number;
			fromMe: boolean;
			dayLabel: string;
			prePlain: string;
			quoteText?: string;
			text: string;
			mediaTag?: string;
			imageDataUrls: string[];
		}> = [];

		let currentDay = "";

		for (let idx = 0; idx < nodes.length; idx++) {
			const row = nodes[idx]!;
			const msgNode = row.querySelector?.("div.message-in, div.message-out") ?? row;
			const rawInner = String(msgNode.innerText ?? "").trim();

			const hasMessageSemantics = Boolean(
				msgNode.classList?.contains("message-in") ||
					msgNode.classList?.contains("message-out") ||
					msgNode.querySelector?.(
						'[data-pre-plain-text], span.selectable-text, img, video, audio, [aria-label*="Open picture" i], [data-icon*="document" i]',
					),
			);

			if (!hasMessageSemantics) {
				if (rawInner && dayDividerRe.test(rawInner)) {
					currentDay = rawInner;
				}
				continue;
			}

			if (bannerSkipRe.test(rawInner)) continue;

			const fromMe =
				msgNode.classList?.contains("message-out") ||
				Boolean(msgNode.querySelector?.('[data-icon="msg-dblcheck"], [data-icon="msg-check"]'));
			const metaEl = msgNode.querySelector?.("[data-pre-plain-text]");
			const prePlain = metaEl?.getAttribute?.("data-pre-plain-text") ?? "";
			const dataId =
				row.getAttribute?.("data-id") ??
				row.closest?.("[data-id]")?.getAttribute?.("data-id") ??
				row.querySelector?.("[data-id]")?.getAttribute?.("data-id") ??
				"";

			const quotedEl = msgNode.querySelector?.('[aria-label*="Quoted message" i], [data-testid="quoted-message"]');
			const quotedRaw = quotedEl ? String(quotedEl.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 140) : "";

			const textNodes = Array.from(msgNode.querySelectorAll?.("span.selectable-text") ?? []) as any[];
			const selectable = textNodes
				.map(n => n.innerText?.trim() ?? n.textContent?.trim() ?? "")
				.filter(Boolean)
				.join("\n");

			// Detect media attachments (including multi-image albums and captionless photos) BEFORE text skip
			const hasOpenPic = Boolean(msgNode.querySelector?.('[aria-label*="Open picture" i]'));
			const largeImgs = (Array.from(msgNode.querySelectorAll?.("img") ?? []) as any[]).filter(
				im =>
					(im.naturalWidth || im.width) >= 80 &&
					(im.naturalHeight || im.height) >= 80 &&
					(im.src?.startsWith("blob:") || im.src?.startsWith("data:image/")),
			);
			const uniqueImgSrcs = Array.from(new Set(largeImgs.map(im => String(im.src)))).slice(0, 6);
			const imageDataUrls: string[] = [];
			for (const src of uniqueImgSrcs) {
				const dataUrl = await blobToDataUrl(src);
				if (dataUrl) imageDataUrls.push(dataUrl);
			}

			const hasVoice = Boolean(
				msgNode.querySelector?.('[aria-label*="Voice message" i], [data-icon="audio-play"], audio'),
			);
			const hasVideo = Boolean(
				msgNode.querySelector?.('[aria-label*="Play video" i], [data-icon="media-play"], video'),
			);
			const hasDoc = Boolean(msgNode.querySelector?.('[data-icon*="document" i]'));
			const hasSticker = Boolean(msgNode.querySelector?.('[aria-label*="Sticker" i]'));

			let mediaTag: string | undefined;
			if (hasOpenPic || imageDataUrls.length > 0) {
				mediaTag = "[Image]";
			} else if (hasVoice) {
				mediaTag = "[Voice message]";
			} else if (hasVideo) {
				mediaTag = "[Video]";
			} else if (hasDoc) {
				const docTitleEl = msgNode.querySelector?.('a[title], span[title*="."]');
				const docTitle = docTitleEl?.getAttribute?.("title")?.trim();
				mediaTag = docTitle
					? `[Document: ${docTitle} - use whatsapp(action="download_document", filename="${docTitle}") to download & read]`
					: `[Document - use whatsapp(action="download_document") to download & read]`;
			} else if (hasSticker) {
				mediaTag = "[Sticker]";
			}

			const text = (selectable || rawInner).replace(/\n{3,}/g, "\n").trim();
			if (!text && !mediaTag && !quotedRaw) continue;
			const dedupKey =
				dataId || `${currentDay}|${prePlain}|${text.slice(0, 120)}|imgs:${imageDataUrls.length}|${mediaTag ?? ""}`;
			extracted.push({
				dedupKey,
				idx,
				fromMe,
				dayLabel: currentDay,
				prePlain,
				...(quotedRaw ? { quoteText: quotedRaw } : {}),
				text,
				mediaTag,
				imageDataUrls,
			});
		}
		return extracted;
	});
}

function materializeScrapedMessages(
	rawMessages: RawScrapedWhatsAppMessage[],
	matchedName: string,
	mediaDir: string,
): WhatsAppCachedMessage[] {
	return rawMessages.map(m => {
		const parsed = parseWhatsAppWebPrePlainText(m.prePlain);
		const savedPaths: string[] = [];
		for (let imgIdx = 0; imgIdx < m.imageDataUrls.length; imgIdx++) {
			const dataUrl = m.imageDataUrls[imgIdx]!;
			try {
				const match = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
				if (match) {
					fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
					const ext = match[1] === "jpeg" ? "jpg" : match[1]!.replace(/[^a-z0-9]/gi, "") || "jpg";
					const filePath = path.join(mediaDir, `wa-${Date.now()}-${m.idx}-${imgIdx}.${ext}`);
					fs.writeFileSync(filePath, Buffer.from(match[2]!, "base64"), { mode: 0o600 });
					savedPaths.push(filePath);
				}
			} catch {
				// Keep fallback [Image] tag
			}
		}

		const mediaPrefix =
			savedPaths.length > 0
				? savedPaths.map(p => `[Image saved to ${p} - use read tool to view/OCR it]`).join(" ")
				: (m.mediaTag ?? "");
		const quotePrefix = m.quoteText ? `[Replying to: "${m.quoteText}"]` : "";
		const combinedBody = [quotePrefix, mediaPrefix, m.text].filter(Boolean).join(" ").trim();
		const timeOrDay = parsed.timeLabel || m.dayLabel;
		return {
			id: `wa-web-${Date.now()}-${m.idx}`,
			jid: matchedName,
			sender: m.fromMe ? "You" : parsed.sender || matchedName,
			fromMe: m.fromMe,
			text: timeOrDay ? `[${timeOrDay}] ${combinedBody}` : combinedBody,
			timestamp: Date.now(),
		};
	});
}

/**
 * Expand any collapsed "Read more" buttons inside `#main` so long WhatsApp messages
 * are scraped in full without truncation.
 */
async function expandReadMoreInMainChat(page: Page): Promise<void> {
	const clicked = await page
		.evaluate(() => {
			const doc = document as any;
			const main = doc.querySelector("#main");
			if (!main) return 0;
			let count = 0;
			const candidates = Array.from(
				main.querySelectorAll('span.read-more-button, button, [role="button"], span, a') as Iterable<any>,
			);
			for (const el of candidates) {
				const txt = String(el.textContent ?? "").trim();
				if (!/^read more$/i.test(txt)) continue;
				const r = el.getBoundingClientRect?.();
				if (!r || r.width <= 0 || r.height <= 0) continue;
				if (typeof el.click === "function") {
					el.click();
					count += 1;
				}
			}
			return count;
		})
		.catch(() => 0);
	if (clicked > 0) {
		await new Promise(r => setTimeout(r, 180));
	}
}

async function waitForVisibleImagesToHydrate(
	page: Page,
	timeoutMs = 3_000,
	targetDateUs?: string,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let clickedAny = false;

	while (Date.now() < deadline) {
		const status = await page
			.evaluate((onlyDateUs: string) => {
				const doc = document as any;
				const main = doc.querySelector("#main");
				if (!main) return { pendingCount: 0, triggeredDownload: false };

				const rows = Array.from(main.querySelectorAll('[role="row"]') as Iterable<any>);
				let pendingCount = 0;
				let triggeredDownload = false;

				for (const row of rows) {
					if (onlyDateUs) {
						const meta = String(row.querySelector?.("[data-pre-plain-text]")?.getAttribute?.("data-pre-plain-text") ?? "");
						if (meta && !meta.includes(onlyDateUs)) continue;
					}
					const hasMediaOtherThanPhoto = Boolean(
						row.querySelector?.(
							'[aria-label*="Voice message" i], [data-icon="audio-play"], audio, [aria-label*="Play video" i], [data-icon="media-play"], video, [data-icon*="document" i]',
						),
					);
					if (hasMediaOtherThanPhoto) continue;

					const hasLargeBlobImg = (Array.from(row.querySelectorAll?.('img[src^="blob:"]') ?? []) as any[]).some(
						im => (im.naturalWidth || im.width) >= 80 && (im.naturalHeight || im.height) >= 80,
					);
					if (hasLargeBlobImg) continue;

					const dlTarget =
						row.querySelector?.('[data-icon*="download" i], [aria-label*="Download" i]') ??
						Array.from(row.querySelectorAll?.('button, [role="button"], span, div') ?? []).find((el: any) => {
							const txt = String(el.textContent ?? "").trim();
							const r = el.getBoundingClientRect?.();
							return r && r.width > 0 && r.height > 0 && /^\d+(?:\.\d+)?\s*(?:kB|MB)$/i.test(txt);
						});

					if (dlTarget && !row.getAttribute?.("data-aery-dl-clicked")) {
						row.setAttribute?.("data-aery-dl-clicked", "1");
						const clickable = dlTarget.closest?.('button, [role="button"]') ?? dlTarget;
						if (typeof clickable.click === "function") {
							clickable.click();
							triggeredDownload = true;
							pendingCount += 1;
							continue;
						}
					}

					if (
						row.querySelector?.('[aria-label*="Open picture" i]') ||
						row.getAttribute?.("data-aery-dl-clicked") === "1"
					) {
						pendingCount += 1;
					}
				}

				return { pendingCount, triggeredDownload };
			}, targetDateUs ?? "")
			.catch(() => ({ pendingCount: 0, triggeredDownload: false }));

		if (status.triggeredDownload) clickedAny = true;
		if (status.pendingCount === 0 && !clickedAny) return;
		if (status.pendingCount === 0 && clickedAny) return;
		await new Promise(r => setTimeout(r, 400));
	}
}

async function readMainChatHistoryIncremental(
	page: Page,
	matchedName: string,
	maxCount: number,
	signal?: AbortSignal,
	stopBeforeIsoDate?: string,
	options?: { skipImageHydration?: boolean },
): Promise<WhatsAppCachedMessage[]> {
	const mediaDir = path.join(os.tmpdir(), "aery-whatsapp-media");
	const seenKeys = new Set<string>();
	let collected: WhatsAppCachedMessage[] = [];
	const maxScrollSteps = stopBeforeIsoDate ? 12 : maxCount <= 15 ? 5 : 10;
	const targetDateUs = stopBeforeIsoDate
		? (() => {
				const [y, m, d] = stopBeforeIsoDate.split("-").map(Number);
				return `${m}/${d}/${y}`;
			})()
		: undefined;

	// Unread chats open at the "N UNREAD MESSAGES" divider (often near scrollTop = 0) instead of the bottom.
	// When reading latest messages (no date filter), jump to the bottom first so the newest messages mount.
	if (!stopBeforeIsoDate) {
		const jumpedToLatest = await page
			.evaluate(() => {
				const doc = document as any;
				const main = doc.querySelector("#main");
				if (!main) return false;
				const scrollers = Array.from(main.querySelectorAll("div")).filter(
					(d: any) => d.scrollHeight > d.clientHeight + 40 && d.clientHeight > 150,
				) as any[];
				scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight);
				const scroller = scrollers[0];
				if (!scroller) return false;
				const distFromBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
				if (distFromBottom > 200) {
					scroller.scrollTop = scroller.scrollHeight;
					return true;
				}
				return false;
			})
			.catch(() => false);
		if (jumpedToLatest) {
			await sleepAbortable(750, signal);
		}
	}

	let sawTargetDateStep = -1;
	for (let step = 0; step <= maxScrollSteps; step++) {
		throwIfWhatsAppAborted(signal);
		if (!options?.skipImageHydration) {
			await waitForVisibleImagesToHydrate(page, 3_000, targetDateUs);
		}
		throwIfWhatsAppAborted(signal);
		await expandReadMoreInMainChat(page);
		const rawBatch = await scrapeVisibleMainChatMessages(page);
		const unseen = rawBatch.filter(item => {
			if (seenKeys.has(item.dedupKey)) return false;
			seenKeys.add(item.dedupKey);
			return true;
		});
		if (unseen.length > 0) {
			const converted = materializeScrapedMessages(unseen, matchedName, mediaDir);
			collected = step === 0 ? converted : [...converted, ...collected];
		} else if (step === 0 && collected.length === 0) {
			// Recovery for large/unread groups where the current scroll offset landed on unhydrated placeholder rows:
			// jump to the bottom of the scroller once so the newest messages mount in the DOM.
			const jumpedBottom = await page
				.evaluate(() => {
					const doc = document as any;
					const main = doc.querySelector("#main");
					if (!main) return false;
					const scrollers = Array.from(main.querySelectorAll("div")).filter(
						(d: any) => d.scrollHeight > d.clientHeight + 40 && d.clientHeight > 150,
					) as any[];
					scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight);
					const scroller = scrollers[0];
					if (!scroller) return false;
					scroller.scrollTop = scroller.scrollHeight;
					return true;
				})
				.catch(() => false);
			if (jumpedBottom) {
				await sleepAbortable(900, signal);
				await expandReadMoreInMainChat(page);
				const bottomBatch = await scrapeVisibleMainChatMessages(page);
				const bottomUnseen = bottomBatch.filter(item => {
					if (seenKeys.has(item.dedupKey)) return false;
					seenKeys.add(item.dedupKey);
					return true;
				});
				if (bottomUnseen.length > 0) {
					collected = materializeScrapedMessages(bottomUnseen, matchedName, mediaDir);
				}
			}
		}
		if (stopBeforeIsoDate && collected.length > 0) {
			// Early-stop scrolling as soon as we pass the target date OR have already seen the target date
			// and checked at most 1 scroll above it (prevents over-scrolling through unrelated earlier dates).
			let oldestIso: string | undefined;
			let hasTargetDate = false;
			for (const msg of collected) {
				const parsed = extractCalendarDateFromMessageText(msg.text);
				if (!parsed) continue;
				if (parsed.isoDate === stopBeforeIsoDate) hasTargetDate = true;
				if (!oldestIso || parsed.isoDate < oldestIso) {
					oldestIso = parsed.isoDate;
				}
			}
			if (hasTargetDate && sawTargetDateStep < 0) {
				sawTargetDateStep = step;
			}
			if (oldestIso && oldestIso < stopBeforeIsoDate) {
				break;
			}
			if (sawTargetDateStep >= 0 && step >= sawTargetDateStep + 2) {
				break;
			}
		}
		if ((!stopBeforeIsoDate && collected.length >= maxCount) || step === maxScrollSteps) break;
		let oldestIsoForNudge: string | undefined;
		if (stopBeforeIsoDate) {
			for (const msg of collected) {
				const parsed = extractCalendarDateFromMessageText(msg.text);
				if (parsed && (!oldestIsoForNudge || parsed.isoDate < oldestIsoForNudge)) {
					oldestIsoForNudge = parsed.isoDate;
				}
			}
		}
		const needsOlderLazyPage = Boolean(
			stopBeforeIsoDate && (!oldestIsoForNudge || oldestIsoForNudge >= stopBeforeIsoDate),
		);
		let moved = await scrollMainChatUpOneStep(page);
		if (!moved && ((collected.length <= 3 && step === 0) || (needsOlderLazyPage && step <= 3))) {
			// Give WhatsApp Web's virtualized message list one upward wheel nudge + hydration beat
			await page
				.evaluate(() => {
					const doc = document as any;
					const main = doc.querySelector("#main");
					if (!main) return;
					const target =
						main.querySelector('[role="application"]') ??
						main.querySelector('[tabindex="-1"]') ??
						main;
					target.dispatchEvent(new WheelEvent("wheel", { deltaY: -800, bubbles: true }));
				})
				.catch(() => {});
			await sleepAbortable(1_800, signal);
			moved = await scrollMainChatUpOneStep(page);
			if (!moved) {
				// Even if scrollTop stayed 0, check once more if older rows hydrated into DOM
				await expandReadMoreInMainChat(page);
				const retryBatch = await scrapeVisibleMainChatMessages(page);
				const retryUnseen = retryBatch.filter(item => {
					if (seenKeys.has(item.dedupKey)) return false;
					seenKeys.add(item.dedupKey);
					return true;
				});
				if (retryUnseen.length > 0) {
					const converted = materializeScrapedMessages(retryUnseen, matchedName, mediaDir);
					collected = [...converted, ...collected];
				}
				break;
			}
		}
		if (!moved) break;
		await sleepAbortable(650, signal);
	}

	return stopBeforeIsoDate ? collected : collected.slice(-maxCount);
}

/**
 * Use WhatsApp Web's native in-chat search drawer (`#main header` Search icon)
 * to query messages inside the currently open chat without blind scrolling.
 * Returns `null` if the search drawer could not be opened.
 */
async function searchInsideMainChatDrawer(
	page: Page,
	chatName: string,
	query: string,
	maxCount: number,
	signal?: AbortSignal,
): Promise<WhatsAppCachedMessage[] | null> {
	throwIfWhatsAppAborted(signal);
	const opened = await page
		.evaluate(() => {
			const doc = document as any;
			const header = doc.querySelector("#main header");
			if (!header) return false;
			const btn =
				header.querySelector('button[aria-label*="Search" i]') ??
				header.querySelector('[role="button"][aria-label*="Search" i]') ??
				header.querySelector('[data-icon="search-alt"]')?.closest?.('button, [role="button"]') ??
				header.querySelector('[data-icon="search"]')?.closest?.('button, [role="button"]');
			if (!btn || typeof btn.click !== "function") return false;
			btn.click();
			return true;
		})
		.catch(() => false);
	if (!opened) return null;

	await sleepAbortable(500, signal);

	// Locate the search textbox inside the right-hand drawer (to the right of `#pane-side`)
	const inputCoords = await page
		.evaluate(() => {
			const doc = document as any;
			const candidates = Array.from(
				doc.querySelectorAll('input[type="text"], div[contenteditable="true"][role="textbox"], [role="textbox"]'),
			) as any[];
			let best: { x: number; y: number } | null = null;
			for (const el of candidates) {
				if (el.closest?.("#side") || el.closest?.("#main footer")) continue;
				const r = el.getBoundingClientRect?.();
				if (!r || r.width < 80 || r.height < 16) continue;
				// Right-side drawer sits on the right half of the viewport
				if (r.left > 420 && r.top < 260) {
					best = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
					break;
				}
			}
			return best;
		})
		.catch(() => null);

	if (!inputCoords) {
		await page.keyboard.press("Escape").catch(() => {});
		return null;
	}

	try {
		await page.mouse.click(inputCoords.x, inputCoords.y);
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await page.keyboard.type(query, { delay: 20 });
		await page.keyboard.press("Enter");

		const deadline = Date.now() + 2_200;
		let rows: Array<{ dateLabel: string; text: string }> = [];
		while (Date.now() < deadline) {
			throwIfWhatsAppAborted(signal);
			await sleepAbortable(450, signal);
			const snap = await page
				.evaluate((limit: number) => {
					const doc = document as any;
					const items = Array.from(doc.querySelectorAll('[role="listitem"], [role="row"]')) as any[];
					const found: Array<{ dateLabel: string; text: string }> = [];
					const seen = new Set<string>();
					for (const el of items) {
						if (el.closest?.("#side") || el.closest?.("#main")) continue;
						const r = el.getBoundingClientRect?.();
						if (!r || r.left < 420 || r.width < 120 || r.height < 36) continue;
						const raw = String(el.innerText ?? "").replace(/\s+/g, " ").trim();
						if (!raw || /^search for messages/i.test(raw) || /^no messages found/i.test(raw)) continue;
						if (seen.has(raw)) continue;
						seen.add(raw);
						const lines = String(el.innerText ?? "")
							.split("\n")
							.map((s: string) => s.trim())
							.filter(Boolean);
						const dateLabel = lines.length >= 2 ? lines[0]! : "";
						const body = lines.length >= 2 ? lines.slice(1).join(" ") : raw;
						found.push({ dateLabel, text: body });
						if (found.length >= limit) break;
					}
					const bodyText = String(doc.body?.innerText ?? "");
					const noResults = /no messages found/i.test(bodyText);
					return { found, noResults };
				}, maxCount)
				.catch(() => ({ found: [] as Array<{ dateLabel: string; text: string }>, noResults: false }));
			if (snap.found.length > 0) {
				rows = snap.found;
				break;
			}
			if (snap.noResults) break;
		}

		return rows.map((r, idx) => ({
			id: `wa-search-${Date.now()}-${idx}`,
			jid: chatName,
			sender: chatName,
			fromMe: false,
			text: r.dateLabel ? `[${r.dateLabel}] ${r.text}` : r.text,
			timestamp: Date.now(),
		}));
	} finally {
		// Close the in-chat search drawer so the warm session stays clean for the next call
		await page.keyboard.press("Escape").catch(() => {});
		await page
			.evaluate(() => {
				const doc = document as any;
				const closeBtns = Array.from(doc.querySelectorAll('button[aria-label="Close" i], [role="button"][aria-label="Close" i]')) as any[];
				for (const b of closeBtns) {
					const r = b.getBoundingClientRect?.();
					if (r && r.left > 420 && r.top < 140 && typeof b.click === "function") {
						b.click();
						break;
					}
				}
			})
			.catch(() => {});
	}
}

async function waitForMainChatMessagesSync(
	page: Page,
	timeoutMs = 25_000,
	signal?: AbortSignal,
): Promise<void> {
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	let clickedOlder = false;
	let prevCount = -1;
	let stableReads = 0;

	while (Date.now() < deadline) {
		throwIfWhatsAppAborted(signal);
		const state = await page
			.evaluate((allowClick: boolean) => {
				const doc = document as any;
				const main = doc.querySelector("#main");
				if (!main) return { count: 0, syncing: false, clicked: false };
				const msgCount =
					main.querySelectorAll("div.message-in, div.message-out, [data-pre-plain-text]").length || 0;
				const mainText = String(main.innerText ?? "");
				const syncing = /syncing older messages|loading messages|older messages from your phone|click here to get older messages/i.test(
					mainText,
				);
				let clicked = false;
				if (allowClick && msgCount <= 4) {
					const btn = Array.from(
						main.querySelectorAll("button, a, [role='button'], span, div") as Iterable<any>,
					).find((el: any) => {
						const txt = String(el.textContent ?? "").trim();
						if (!txt || txt.length > 140) return false;
						const r = el.getBoundingClientRect?.();
						return (
							r &&
							r.width > 0 &&
							r.height > 0 &&
							/(get older messages|load older messages|older messages from your phone|click to see progress)/i.test(
								txt,
							)
						);
					});
					if (btn) {
						const target = btn.closest?.("button, a, [role='button']") ?? btn;
						if (typeof target.click === "function") {
							target.click();
							clicked = true;
						}
					}
					// Only nudge the top lazy-loader when ALREADY near the top (scrollTop <= 200) and very sparse (<= 2).
					// Never slam scrollTop = 0 on long/unread group threads, which jumps away from rendered messages
					// into unhydrated virtualized placeholder rows!
					if (msgCount <= 2) {
						const scrollers = Array.from(main.querySelectorAll("div")).filter(
							(d: any) => d.scrollHeight > d.clientHeight + 20 && d.clientHeight > 120,
						) as any[];
						scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight);
						if (scrollers[0] && scrollers[0].scrollTop <= 200) {
							scrollers[0].scrollTop = 0;
							scrollers[0].dispatchEvent(new WheelEvent("wheel", { deltaY: -400, bubbles: true }));
						}
					}
				}
				return { count: msgCount, syncing, clicked };
			}, !clickedOlder)
			.catch(() => ({ count: 0, syncing: false, clicked: false }));

		if (state.clicked) clickedOlder = true;
		const elapsedMs = Date.now() - startedAt;
		if (state.count > 0) {
			// Fast path for warm already-loaded chats: if >= 6 messages are already rendered and not syncing, return immediately.
			if (prevCount === -1 && state.count >= 6 && !state.syncing) {
				return;
			}
			stableReads = state.count === prevCount ? stableReads + 1 : 0;
			prevCount = state.count;
			const isSparse = state.count <= 3;
			const stillWaitingOnSparseSync = isSparse && (state.syncing || clickedOlder);
			if (
				(state.count >= 8 && stableReads >= 1) ||
				(!isSparse && !state.syncing && stableReads >= 1) ||
				(isSparse && !stillWaitingOnSparseSync && elapsedMs >= 6_000 && stableReads >= 3) ||
				(stillWaitingOnSparseSync && elapsedMs >= Math.min(timeoutMs - 1_500, 15_000))
			) {
				return;
			}
		} else if (!state.syncing && elapsedMs >= 6_000) {
			return;
		}
		await sleepAbortable(700, signal);
	}
}

/**
 * Open `web.whatsapp.com` in headless Chromium, search and open ONLY the
 * requested chat/group/`@username`, scrape its visible previous message history
 * (scrolling up automatically when `limit > 15`), and close without caching any other chat.
 */
/**
 * Try WhatsApp Web's native in-chat Jump-to-Date calendar picker inside the
 * `#main header` search drawer so older dates can be reached without scrolling
 * through every intermediate day. Returns `true` if the jump succeeded.
 */
async function jumpToDateInMainChat(
	page: Page,
	target: ParsedCalendarDate,
	signal?: AbortSignal,
): Promise<boolean> {
	throwIfWhatsAppAborted(signal);
	// If target date is already visible in #main, no jump needed
	const alreadyVisible = await page
		.evaluate((iso: string) => {
			const doc = document as any;
			const main = doc.querySelector("#main");
			if (!main) return false;
			const metas = Array.from(main.querySelectorAll("[data-pre-plain-text]")) as any[];
			const [y, m, d] = iso.split("-").map(Number);
			const usDate = `${m}/${d}/${y}`;
			return metas.some(el => String(el.getAttribute?.("data-pre-plain-text") ?? "").includes(usDate));
		}, target.isoDate)
		.catch(() => false);
	if (alreadyVisible) return true;

	const openedSearch = await page
		.evaluate(() => {
			const doc = document as any;
			const header = doc.querySelector("#main header");
			if (!header) return false;
			const btn =
				header.querySelector('button[aria-label*="Search" i]') ??
				header.querySelector('[role="button"][aria-label*="Search" i]') ??
				header.querySelector('[data-icon="search-alt"]')?.closest?.('button, [role="button"]') ??
				header.querySelector('[data-icon="search"]')?.closest?.('button, [role="button"]');
			if (!btn || typeof btn.click !== "function") return false;
			btn.click();
			return true;
		})
		.catch(() => false);
	if (!openedSearch) return false;

	await sleepAbortable(450, signal);
	try {
		const clickedCal = await page
			.evaluate(() => {
				const doc = document as any;
				const candidates = Array.from(
					doc.querySelectorAll('button, [role="button"], [data-icon*="calendar" i], [data-icon*="date" i]'),
				) as any[];
				for (const el of candidates) {
					if (el.closest?.("#side") || el.closest?.("#main footer")) continue;
					const aria = String(el.getAttribute?.("aria-label") ?? el.getAttribute?.("title") ?? "").toLowerCase();
					const icon = String(el.getAttribute?.("data-icon") ?? "").toLowerCase();
					const r = el.getBoundingClientRect?.();
					if (!r || r.left < 420 || r.top > 260 || r.width < 12) continue;
					if (aria.includes("date") || aria.includes("calendar") || icon.includes("calendar") || icon.includes("date")) {
						const btn = el.closest?.('button, [role="button"]') ?? el;
						if (typeof btn.click === "function") {
							btn.click();
							return true;
						}
					}
				}
				return false;
			})
			.catch(() => false);
		if (!clickedCal) return false;

		await sleepAbortable(450, signal);
		const picked = await page
			.evaluate((dayNum: number) => {
				const doc = document as any;
				const dayBtns = Array.from(doc.querySelectorAll('button, [role="gridcell"], [role="button"]')) as any[];
				for (const el of dayBtns) {
					const r = el.getBoundingClientRect?.();
					if (!r || r.left < 300 || r.width < 16 || r.width > 64 || r.height < 16 || r.height > 64) continue;
					if (String(el.textContent ?? "").trim() === String(dayNum) && !el.disabled && el.getAttribute?.("aria-disabled") !== "true") {
						if (typeof el.click === "function") {
							el.click();
							return true;
						}
					}
				}
				return false;
			}, target.day)
			.catch(() => false);

		if (picked) {
			await sleepAbortable(900, signal);
		}
		return picked;
	} finally {
		await page.keyboard.press("Escape").catch(() => {});
		await page
			.evaluate(() => {
				const doc = document as any;
				const closeBtns = Array.from(doc.querySelectorAll('button[aria-label="Close" i], [role="button"][aria-label="Close" i]')) as any[];
				for (const b of closeBtns) {
					const r = b.getBoundingClientRect?.();
					if (r && r.left > 420 && r.top < 140 && typeof b.click === "function") {
						b.click();
						break;
					}
				}
			})
			.catch(() => {});
	}
}

export async function readWhatsAppWebMessages(options: {
	profileDir: string;
	chat: string;
	limit?: number;
	date?: string;
	sender?: string;
	query?: string;
	mediaOnly?: boolean;
	signal?: AbortSignal;
}): Promise<{ chatName: string; messages: WhatsAppCachedMessage[]; syncingOlderMessages?: boolean }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web history reader is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	const maxCount = Math.min(Math.max(options.limit ?? 20, 1), 100);
	const parsedDate = options.date?.trim() ? parseWhatsAppDateFilter(options.date.trim()) : null;
	const hasFilters = Boolean(parsedDate || options.sender?.trim() || options.query?.trim() || options.mediaOnly);

	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const matchedName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
			await waitForMainChatMessagesSync(page, 25_000, options.signal);

			// Fast native in-chat search when filtering strictly by keyword query (no image OCR/media_only/date)
			if (options.query?.trim() && !parsedDate && !options.mediaOnly && !options.sender?.trim()) {
				const nativeHits = await searchInsideMainChatDrawer(
					page,
					matchedName,
					options.query.trim(),
					maxCount,
					options.signal,
				);
				if (nativeHits && nativeHits.length > 0) {
					return { chatName: matchedName, messages: nativeHits.slice(-maxCount) };
				}
			}

			if (parsedDate) {
				await jumpToDateInMainChat(page, parsedDate, options.signal).catch(() => false);
			}

			const scanDepth = hasFilters ? Math.max(maxCount * 3, 60) : maxCount;
			const skipImageHydration = Boolean(options.query?.trim() && !options.mediaOnly);
			const rawMessages = await readMainChatHistoryIncremental(
				page,
				matchedName,
				scanDepth,
				options.signal,
				parsedDate?.isoDate,
				{ skipImageHydration },
			);
			const messages = hasFilters
				? filterWhatsAppMessages(rawMessages, {
						date: options.date,
						sender: options.sender,
						query: options.query,
						mediaOnly: options.mediaOnly,
					}).slice(-maxCount)
				: rawMessages.slice(-maxCount);

			const syncingOlderMessages =
				rawMessages.length <= 2 &&
				(await page
					.evaluate(() =>
						/syncing older messages|older messages from your phone/i.test(
							String((document as any).querySelector("#main")?.innerText ?? ""),
						),
					)
					.catch(() => false));

			return { chatName: matchedName, messages, ...(syncingOlderMessages ? { syncingOlderMessages: true } : {}) };
		},
		options.signal,
	);
}

/**
 * Search WhatsApp messages either inside a specific `chat` (opening it and scanning
 * history up to depth) or globally via WhatsApp Web's `#side` search results.
 */
export async function searchWhatsAppWebMessages(options: {
	profileDir: string;
	query: string;
	chat?: string;
	limit?: number;
	signal?: AbortSignal;
}): Promise<{
	scope: "chat" | "global";
	chatName?: string;
	matches: Array<{ chatName: string; sender: string; text: string }>;
}> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	const needle = options.query.trim();
	if (!needle) {
		throw new Error("Missing search 'query'.");
	}
	const maxCount = Math.min(Math.max(options.limit ?? 20, 1), 100);
	const lowerNeedle = needle.toLowerCase();

	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			if (options.chat?.trim()) {
				const chatName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
				// Try WhatsApp Web's native in-chat search drawer first to avoid blind scrolling
				const nativeMatches = await searchInsideMainChatDrawer(page, chatName, needle, maxCount, options.signal);
				if (nativeMatches && nativeMatches.length > 0) {
					return {
						scope: "chat",
						chatName,
						matches: nativeMatches.slice(-maxCount).map(m => ({
							chatName,
							sender: m.fromMe ? "You" : m.sender,
							text: m.text,
						})),
					};
				}
				const scanLimit = Math.min(Math.max(maxCount * 4, 80), 150);
				await waitForMainChatMessagesSync(page, 25_000, options.signal);
				const all = await readMainChatHistoryIncremental(page, chatName, scanLimit, options.signal);
				const matches = all
					.filter(m => m.text.toLowerCase().includes(lowerNeedle) || m.sender.toLowerCase().includes(lowerNeedle))
					.slice(-maxCount)
					.map(m => ({
						chatName,
						sender: m.fromMe ? "You" : m.sender,
						text: m.text,
					}));
				return { scope: "chat", chatName, matches };
			}

			if (!(await typeIntoWhatsAppWebSearchBox(page, needle))) {
				throw new Error("Could not find WhatsApp Web search input.");
			}
			await sleepAbortable(3_500, options.signal);

		const globalRows = await page
			.evaluate((limit: number) => {
				const doc = document as any;
				const rowEls = Array.from(doc.querySelectorAll('#pane-side [role="listitem"], #pane-side [role="row"]')) as any[];
				const skipRe = /^(chats|messages|contacts|groups|unread|favorites|archived)$/i;
				const results: Array<{ chatName: string; snippet: string }> = [];
				for (const el of rowEls) {
					const r = el.getBoundingClientRect();
					if (r.width <= 120 || r.height < 42) continue;
					const spans = Array.from(el.querySelectorAll("span")) as any[];
					const leafTexts: Array<{ text: string; top: number; left: number }> = [];
					const seen = new Set<string>();
					for (const sp of spans) {
						if (sp.closest?.('[aria-hidden="true"], [data-icon], svg, [aria-label*="unread" i]')) continue;
						const hasTitle = Boolean(sp.getAttribute?.("title"));
						if (!hasTitle && sp.querySelector?.("span")) continue;
						const sr = sp.getBoundingClientRect();
						if (sr.width <= 4 || sr.height <= 4) continue;
						const t = ((hasTitle ? sp.getAttribute("title") : null) ?? sp.textContent ?? "").replace(/\s+/g, " ").trim();
						if (!t || /^(wds-ic-|ic-)/i.test(t) || skipRe.test(t)) continue;
						const key = `${Math.round(sr.top / 4)}:${t}`;
						if (seen.has(key)) continue;
						seen.add(key);
						leafTexts.push({ text: t, top: sr.top, left: sr.left });
					}
					leafTexts.sort((a, b) => Math.round(a.top / 6) - Math.round(b.top / 6) || a.left - b.left);
					if (leafTexts.length === 0) continue;
					const chatName = leafTexts[0]!.text;
					const snippet = leafTexts.slice(1).map(s => s.text).join(" | ").trim();
					if (!snippet) continue;
					results.push({ chatName, snippet });
					if (results.length >= limit) break;
				}
				return results;
			}, maxCount)
			.catch(() => [] as Array<{ chatName: string; snippet: string }>);

		return {
			scope: "global",
			matches: globalRows.map(r => ({
				chatName: r.chatName,
				sender: r.chatName,
				text: r.snippet,
			})),
		};
		},
		options.signal,
	);
}

/**
 * Send a WhatsApp text message via WhatsApp Web (supports `@username` handles
 * as well as chat names or unsaved phone numbers).
 */
export async function sendWhatsAppWebMessage(options: {
	profileDir: string;
	chat: string;
	text: string;
	signal?: AbortSignal;
}): Promise<{ chatName: string; sent: boolean }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	const messageText = options.text.trim();
	if (!messageText) {
		throw new Error("Missing message text to send via WhatsApp Web.");
	}
	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const chatName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
			const composer =
				(await page.$('#main footer [contenteditable="true"][role="textbox"]')) ??
				(await page.$('#main [contenteditable="true"][data-tab="10"]')) ??
				(await page.$('#main footer div[contenteditable="true"]'));
			if (!composer) {
				throw new Error(`Could not find message composer box for WhatsApp chat "${chatName}".`);
			}
			await composer.click();
			const lines = messageText.split(/\r?\n/);
			for (let i = 0; i < lines.length; i++) {
				if (lines[i]) {
					await page.keyboard.type(lines[i]!, { delay: 10 });
				}
				if (i < lines.length - 1) {
					await page.keyboard.down("Shift");
					await page.keyboard.press("Enter");
					await page.keyboard.up("Shift");
				}
			}
			await page.keyboard.press("Enter");
			await sleepAbortable(1_500, options.signal);
			return { chatName, sent: true };
		},
		options.signal,
	);
}

/**
 * Send an image, video, audio, or document file via WhatsApp Web (supports
 * `@username`, chat names, and unsaved phone numbers).
 */
export async function sendWhatsAppWebFile(options: {
	profileDir: string;
	chat: string;
	filePath: string;
	caption?: string;
	signal?: AbortSignal;
}): Promise<{ chatName: string; fileName: string; sent: boolean }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	if (!fs.existsSync(options.filePath)) {
		throw new Error(`File not found: ${options.filePath}`);
	}
	const fileName = path.basename(options.filePath);
	const isMedia = /\.(png|jpe?g|webp|gif|mp4|mov)$/i.test(fileName);

	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const chatName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
			const attachBtn =
				(await page.$('#main footer button[aria-label*="Attach" i]')) ??
				(await page.$('#main footer [title="Attach"]')) ??
				(await page.$('#main footer [data-icon="plus"]')) ??
				(await page.$('#main footer [data-icon="clip"]'));
			if (!attachBtn) {
				throw new Error(`Could not find Attach button in WhatsApp chat "${chatName}".`);
			}
			await attachBtn.click();
			await sleepAbortable(600, options.signal);

			// Modern WhatsApp Web uses <button role="menuitem"> items ("Document", "Photos & videos") that trigger
			// a native file chooser on click instead of pre-mounting <input type="file"> inside the menu.
			const targetMenuSelector = isMedia
				? 'button[aria-label*="Photos" i][role="menuitem"], button[aria-label*="Photo" i][role="menuitem"]'
				: 'button[aria-label="Document" i][role="menuitem"], button[aria-label*="Document" i][role="menuitem"]';
			const clickedViaFileChooser = await (async () => {
				try {
					const menuBtn = await page.waitForSelector(targetMenuSelector, { timeout: 4_000 }).catch(() => null);
					if (!menuBtn) return false;
					const chooserPromise = page.waitForFileChooser({ timeout: 6_000 });
					// Allow CDP Page.setInterceptFileChooserDialog to arm before clicking
					await sleepAbortable(200, options.signal);
					await menuBtn.click();
					const fileChooser = await chooserPromise;
					await fileChooser.accept([options.filePath]);
					return true;
				} catch {
					return false;
				}
			})();

			if (!clickedViaFileChooser) {
				await page.waitForSelector('input[type="file"]', { timeout: 6_000 });
				const fileInputs = await page.$$('input[type="file"]');
				if (fileInputs.length === 0) {
					throw new Error("Could not find file upload input in WhatsApp Web.");
				}
				let chosenInput = fileInputs[0]!;
				if (fileInputs.length > 1) {
					for (const inp of fileInputs) {
						const accept = await page.evaluate(el => (el.getAttribute("accept") ?? "").toLowerCase(), inp);
						if (isMedia && accept.includes("image")) {
							chosenInput = inp;
							break;
						}
						if (!isMedia && (accept === "*" || !accept || !accept.includes("image"))) {
							chosenInput = inp;
							break;
						}
					}
				}
				await (chosenInput as { uploadFile: (p: string) => Promise<void> }).uploadFile(options.filePath);
			}

			const sendBtn = await page
				.waitForSelector(
					'button[aria-label="Send" i], [role="button"][aria-label="Send" i], button[aria-label^="Send " i], [role="button"][aria-label^="Send " i], [data-icon="send"], [data-icon="wds-ic-send-filled"]',
					{ timeout: 15_000 },
				)
				.catch(() => null);
			if (!sendBtn) {
				throw new Error(`Timed out waiting for WhatsApp Web send preview for "${fileName}".`);
			}
			if (options.caption?.trim()) {
				const capBox = await page.$('div[aria-label*="Add a caption" i], div[aria-placeholder*="caption" i], div[contenteditable="true"]');
				if (capBox) {
					await capBox.click().catch(() => {});
					await page.keyboard.type(options.caption.trim(), { delay: 10 });
				}
			}
			await sendBtn.click();
			await sleepAbortable(2_500, options.signal);
			return { chatName, fileName, sent: true };
		},
		options.signal,
	);
}

/**
 * Open a WhatsApp chat in WhatsApp Web briefly so unread messages are marked as read.
 */
export async function markWhatsAppWebChatRead(options: {
	profileDir: string;
	chat: string;
	signal?: AbortSignal;
}): Promise<{ chatName: string; markedRead: boolean }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const chatName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
			await sleepAbortable(1_500, options.signal);
			return { chatName, markedRead: true };
		},
		options.signal,
	);
}

/**
 * Open a WhatsApp chat in WhatsApp Web, locate a document attachment (PDF, DOCX, XLSX, etc.)
 * matching `filename` (or the latest document in the chat), click its download button,
 * wait for Chromium to finish saving it to `/tmp/aery-whatsapp-media/`, and return the local path.
 */
export async function downloadWhatsAppWebDocument(options: {
	profileDir: string;
	chat: string;
	filename?: string;
	signal?: AbortSignal;
}): Promise<{ chatName: string; filePath: string; filename: string; bytes: number }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	const mediaDir = path.join(os.tmpdir(), "aery-whatsapp-media");
	fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });

	return withWhatsAppWebPage(
		options.profileDir,
		async page => {
			const chatName = await openWhatsAppWebChatOnPage(page, options.chat.trim());
			await waitForMainChatMessagesSync(page, 20_000, options.signal);

			// Configure Chromium CDP download path into our private mediaDir
			const cdp = await page.createCDPSession();
			try {
				await cdp
					.send("Browser.setDownloadBehavior", {
						behavior: "allow",
						downloadPath: mediaDir,
						eventsEnabled: false,
					})
					.catch(async () => {
						await cdp
							.send("Page.setDownloadBehavior", {
								behavior: "allow",
								downloadPath: mediaDir,
							})
							.catch(() => {});
					});

				const beforeSnapshot = new Map<string, number>();
				for (const name of fs.readdirSync(mediaDir)) {
					try {
						const st = fs.statSync(path.join(mediaDir, name));
						beforeSnapshot.set(name, st.mtimeMs);
					} catch {}
				}

				const wantFile = options.filename?.trim().toLowerCase() ?? "";
				let clickedDocLabel: string | null = null;

				for (let step = 0; step <= 8; step++) {
					throwIfWhatsAppAborted(options.signal);
					clickedDocLabel = await page
						.evaluate((targetFilename: string) => {
							const doc = document as any;
							const main = doc.querySelector("#main");
							if (!main) return null;
							const rows = Array.from(main.querySelectorAll('[role="row"]') as Iterable<any>);
							const docExtRe = /\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|rar|7z|json|xml|rtf|odt|ods)\b/i;

							// Walk bottom-to-top so the newest matching document is picked first
							for (let i = rows.length - 1; i >= 0; i--) {
								const row = rows[i]!;
								const hasDocIcon = Boolean(row.querySelector?.('[data-icon*="document" i]'));
								const text = String(row.innerText ?? "").replace(/\s+/g, " ").trim();
								const titleAttr = String(
									row.querySelector?.('a[title], span[title*="."]')?.getAttribute?.("title") ?? "",
								).trim();
								const combined = `${titleAttr} ${text}`.toLowerCase();
								const looksLikeDoc = hasDocIcon || docExtRe.test(combined);
								if (!looksLikeDoc) continue;
								if (targetFilename && !combined.includes(targetFilename)) {
									const tokens = targetFilename.split(/[^a-z0-9]+/).filter(Boolean);
									if (tokens.length === 0 || !tokens.every(t => combined.includes(t))) continue;
								}

								row.scrollIntoView?.({ block: "center", inline: "nearest" });
								const dlBtn =
									row.querySelector?.('[data-icon*="download" i]')?.closest?.('button, [role="button"], div') ??
									row.querySelector?.('button[aria-label*="Download" i], [role="button"][aria-label*="Download" i]') ??
									row.querySelector?.('[data-icon*="document" i]')?.closest?.('button, [role="button"], div') ??
									row.querySelector?.('a[title], span[title*="."]')?.closest?.('button, [role="button"], div');
								if (dlBtn && typeof dlBtn.click === "function") {
									dlBtn.click();
									return titleAttr || text.slice(0, 80) || "document";
								}
							}
							return null;
						}, wantFile)
						.catch(() => null);

					if (clickedDocLabel) break;
					const moved = await scrollMainChatUpOneStep(page);
					if (!moved) break;
					await sleepAbortable(650, options.signal);
				}

				if (!clickedDocLabel) {
					throw new Error(
						options.filename
							? `Could not find document matching "${options.filename}" in WhatsApp chat "${chatName}".`
							: `Could not find any downloadable document attachment in WhatsApp chat "${chatName}".`,
					);
				}

				// Poll mediaDir for the newly downloaded file (ignore .crdownload / .tmp until complete)
				const deadline = Date.now() + 25_000;
				let prevSizes = new Map<string, number>();
				while (Date.now() < deadline) {
					throwIfWhatsAppAborted(options.signal);
					await sleepAbortable(400, options.signal);
					const entries = fs.readdirSync(mediaDir);
					for (const name of entries) {
						if (name.endsWith(".crdownload") || name.endsWith(".tmp") || name.startsWith(".")) continue;
						const full = path.join(mediaDir, name);
						let st: fs.Stats;
						try {
							st = fs.statSync(full);
						} catch {
							continue;
						}
						if (!st.isFile() || st.size <= 0) continue;
						const prevMtime = beforeSnapshot.get(name);
						if (prevMtime !== undefined && st.mtimeMs <= prevMtime) continue;
						const lastSize = prevSizes.get(name);
						if (lastSize === st.size) {
							return { chatName, filePath: full, filename: name, bytes: st.size };
						}
						prevSizes.set(name, st.size);
					}
				}
				throw new Error(
					`Clicked document "${clickedDocLabel}" in "${chatName}", but timed out waiting for Chromium to finish downloading the file.`,
				);
			} finally {
				await cdp.detach().catch(() => {});
			}
		},
		options.signal,
	);
}
