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
}): Promise<{ chatName: string; messages: WhatsAppCachedMessage[] }> {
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
			(await page.$('div[contenteditable="true"][data-tab="3"]')) ??
			(await page.$('div[aria-label="Search input textbox"]')) ??
			(await page.$('#side div[contenteditable="true"]'));
		if (!searchBox) {
			throw new Error("Could not find WhatsApp Web search input.");
		}
		await searchBox.click();
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await searchBox.type(options.chat.trim(), { delay: 20 });
		await new Promise(r => setTimeout(r, 1_500));

		// Click the matching chat row in the sidebar
		const matchedName = await page.evaluate((target: string) => {
			const lower = target.trim().toLowerCase();
			const spans = Array.from(document.querySelectorAll("#pane-side span[title]"));
			const best =
				spans.find(s => (s.getAttribute("title") ?? "").toLowerCase() === lower) ??
				spans.find(s => (s.getAttribute("title") ?? "").toLowerCase().includes(lower));
			if (!best) return null;
			const row = best.closest('div[role="listitem"], div[role="row"], div[tabindex="-1"]') ?? best;
			if (row instanceof HTMLElement) {
				row.click();
				return best.getAttribute("title") ?? target;
			}
			return null;
		}, options.chat);

		if (!matchedName) {
			throw new Error(`Could not find WhatsApp chat "${options.chat}" in WhatsApp Web.`);
		}

		// Wait for message bubbles in the opened chat pane
		await page.waitForSelector('div[data-pre-plain-text], div.message-in, div.message-out', { timeout: 12_000 }).catch(() => {});
		await new Promise(r => setTimeout(r, 1_200));

		const rawMessages = await page.evaluate((limit: number) => {
			const nodes = Array.from(document.querySelectorAll("div.message-in, div.message-out"));
			return nodes.slice(-limit).map((node, idx) => {
				const fromMe = node.classList.contains("message-out");
				const metaEl = node.querySelector("[data-pre-plain-text]");
				const prePlain = metaEl?.getAttribute("data-pre-plain-text") ?? "";
				const textNodes = Array.from(node.querySelectorAll("span.selectable-text"));
				const text = textNodes
					.map(n => (n as HTMLElement).innerText?.trim() ?? n.textContent?.trim() ?? "")
					.filter(Boolean)
					.join("\n");
				return { idx, fromMe, prePlain, text };
			});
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

		return { chatName: matchedName, messages };
	} finally {
		await browser.close().catch(() => {});
	}
}
