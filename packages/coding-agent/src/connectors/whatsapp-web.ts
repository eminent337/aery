/**
 * On-Demand WhatsApp Web History Reader (Persistent Chromium Profile).
 *
 * Lets the user link `https://web.whatsapp.com` once in Chromium and lets Aery
 * open a single specific chat/group on demand to read its real previous message
 * history without ever caching or touching any other chats.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, Page } from "puppeteer-core";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";
import type { WhatsAppCachedMessage } from "./whatsapp";

export const WHATSAPP_WEB_URL = "https://web.whatsapp.com/";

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

async function launchWhatsAppChromium(options: { profileDir: string; headless: boolean }): Promise<Browser> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	return puppeteer.launch({
		executablePath,
		headless: options.headless,
		userDataDir: options.profileDir,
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
 * Open a visible Chromium window to `https://web.whatsapp.com` so the user can
 * scan the QR code once. Saves `.linked` marker when the chat list loads.
 */
export async function runWhatsAppWebLogin(options: {
	profileDir: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<{ profileDir: string }> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	const browser = await launchWhatsAppChromium({ profileDir: options.profileDir, headless: false });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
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
 * Open `web.whatsapp.com` in headless Chromium, search and open ONLY the
 * requested chat/group, scrape its visible previous message history, and close
 * without caching any other chat.
 */
export async function readWhatsAppWebMessages(options: {
	profileDir: string;
	chat: string;
	limit?: number;
}): Promise<{ chatName: string; messages: WhatsAppCachedMessage[]; syncingOlderMessages?: boolean }> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		throw new Error(
			"WhatsApp Web history reader is not linked yet. Call whatsapp(action='connect_web') or link in /settings -> Connect -> WhatsApp.",
		);
	}
	const maxCount = Math.min(Math.max(options.limit ?? 20, 1), 100);
	const browser = await launchWhatsAppChromium({ profileDir: options.profileDir, headless: true });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		await page.goto(WHATSAPP_WEB_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });

		// Wait for WhatsApp Web chat list (or detect expired session QR)
		const deadline = Date.now() + 35_000;
		let ready = false;
		while (Date.now() < deadline) {
			if (await isWhatsAppWebChatListReady(page)) {
				ready = true;
				break;
			}
			const hasQr = await page
				.evaluate(() => Boolean(document.querySelector('canvas[aria-label*="Scan"]')))
				.catch(() => false);
			if (hasQr) {
				throw new Error("WhatsApp Web session expired. Re-link via whatsapp(action='connect_web').");
			}
			await new Promise(r => setTimeout(r, 600));
		}
		if (!ready) {
			throw new Error("Timed out loading WhatsApp Web chat list.");
		}
		await new Promise(r => setTimeout(r, 1_000));

		// Focus search box and type the requested chat/group name
		const searchBox =
			(await page.$('input[data-tab="3"]')) ??
			(await page.$('input[aria-label*="Search"]')) ??
			(await page.$('div[contenteditable="true"][data-tab="3"]')) ??
			(await page.$('div[aria-label="Search input textbox"]')) ??
			(await page.$('#side [role="textbox"]'));
		if (!searchBox) {
			throw new Error("Could not find WhatsApp Web search input.");
		}
		await searchBox.click();
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await searchBox.type(options.chat.trim(), { delay: 20 });

		// Poll up to 4.5s for WhatsApp Web's filtered search results to render, then click the matching row.
		// Note: WhatsApp Web's filtered search results often omit `span[title]` and render text in
		// `[role="gridcell"] span` / `[role="row"] span` / `[role="listitem"] span`.
		let matchedRow: { name: string; x: number; y: number } | null = null;
		const searchDeadline = Date.now() + 4_500;
		while (Date.now() < searchDeadline) {
			matchedRow = await page.evaluate((target: string) => {
				const lower = target.trim().toLowerCase();
				const candidates = Array.from(
					document.querySelectorAll(
						'#pane-side span[title], #pane-side [role="gridcell"] span, #pane-side [role="row"] span, #pane-side [role="listitem"] span',
					),
				).filter(el => el.getBoundingClientRect().width > 0);
				const labelOf = (el: Element) => (el.getAttribute("title") ?? el.textContent ?? "").trim();
				const best =
					candidates.find(el => labelOf(el).toLowerCase() === lower) ??
					candidates.find(el => labelOf(el).toLowerCase().includes(lower));
				if (!best) return null;
				const r = best.getBoundingClientRect();
				return { name: labelOf(best) || target, x: r.x + r.width / 2, y: r.y + r.height / 2 };
			}, options.chat);
			if (matchedRow) break;
			await new Promise(r => setTimeout(r, 300));
		}

		if (!matchedRow) {
			throw new Error(`Could not find WhatsApp chat "${options.chat}" in WhatsApp Web.`);
		}
		const matchedName = matchedRow.name;
		await page.mouse.click(matchedRow.x, matchedRow.y);

		// Wait specifically for #main chat pane rows (never scrape the sidebar)
		await page.waitForSelector('#main [role="row"]', { timeout: 15_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 1_500));

		const rawMessages = await page.evaluate((limit: number) => {
			const main = document.querySelector("#main");
			if (!main) return [];
			const legacyNodes = Array.from(main.querySelectorAll("div.message-in, div.message-out"));
			const nodes = legacyNodes.length > 0 ? legacyNodes : Array.from(main.querySelectorAll('[role="row"]'));
			const skipRe = /^(today|yesterday|syncing older messages\.?|messages and calls are end-to-end encrypted)/i;

			const extracted: Array<{ idx: number; fromMe: boolean; prePlain: string; text: string }> = [];
			for (let idx = 0; idx < nodes.length; idx++) {
				const node = nodes[idx]!;
				const fromMe =
					node.classList.contains("message-out") ||
					Boolean(node.querySelector('[data-icon="msg-dblcheck"], [data-icon="msg-check"]'));
				const metaEl = node.querySelector("[data-pre-plain-text]");
				const prePlain = metaEl?.getAttribute("data-pre-plain-text") ?? "";
				const rawInner = ((node as HTMLElement).innerText ?? "").trim();
				if (!rawInner || skipRe.test(rawInner)) continue;
				const textNodes = Array.from(node.querySelectorAll("span.selectable-text"));
				const selectable = textNodes
					.map(n => (n as HTMLElement).innerText?.trim() ?? n.textContent?.trim() ?? "")
					.filter(Boolean)
					.join("\n");
				const text = (selectable || rawInner).replace(/\n{3,}/g, "\n").trim();
				if (!text) continue;
				extracted.push({ idx, fromMe, prePlain, text });
			}
			return extracted.slice(-limit);
		}, maxCount);

		const messages: WhatsAppCachedMessage[] = rawMessages
			.filter(m => m.text.trim().length > 0)
			.map(m => {
				const parsed = parseWhatsAppWebPrePlainText(m.prePlain);
				return {
					id: `wa-web-${Date.now()}-${m.idx}`,
					jid: matchedName,
					sender: m.fromMe ? "You" : parsed.sender || matchedName,
					fromMe: m.fromMe,
					text: parsed.timeLabel ? `[${parsed.timeLabel}] ${m.text}` : m.text,
					timestamp: Date.now(),
				};
			});

		const syncingOlderMessages =
			messages.length === 0 &&
			(await page
				.evaluate(() => /syncing older messages/i.test((document.querySelector("#main") as HTMLElement)?.innerText ?? ""))
				.catch(() => false));

		return { chatName: matchedName, messages, ...(syncingOlderMessages ? { syncingOlderMessages: true } : {}) };
	} finally {
		await browser.close().catch(() => {});
	}
}
