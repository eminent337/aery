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
import type { WhatsAppCachedMessage } from "./whatsapp";

export const WHATSAPP_WEB_URL = "https://web.whatsapp.com/";

const whatsappProfileLocks = new Map<string, Promise<void>>();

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

async function launchWhatsAppChromium(options: { profileDir: string; headless: boolean }): Promise<Browser> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const lockDeadline = Date.now() + 3_000;
	let activePid = clearStaleWhatsAppLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		await new Promise(r => setTimeout(r, 200));
		activePid = clearStaleWhatsAppLock(options.profileDir);
	}
	if (activePid !== null) {
		throw new Error(
			`WhatsApp Web browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}). Wait for the other WhatsApp operation to finish.`,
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
	const browser = await launchWhatsAppChromium({ profileDir: options.profileDir, headless: false });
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
 * Open `web.whatsapp.com` in headless Chromium and list chats/contacts from
 * `#pane-side` (optionally filtered by `query`).
 */
export async function listWhatsAppWebChats(options: {
	profileDir: string;
	query?: string;
	limit?: number;
}): Promise<Array<{ jid: string; name: string; isGroup: boolean }>> {
	if (!isWhatsAppWebLinked(options.profileDir)) {
		return [];
	}
	const maxCount = Math.min(Math.max(options.limit ?? 25, 1), 100);
	return withWhatsAppWebLock(options.profileDir, async () => {
		const browser = await launchWhatsAppChromium({ profileDir: options.profileDir, headless: true });
		try {
			const pages = await browser.pages();
			const page = pages[0] ?? (await browser.newPage());
			ProjectorBridge.getInstance().registerPage("whatsapp", "WhatsApp Web", page);
			await page.goto(WHATSAPP_WEB_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });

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
			await waitForWhatsAppWebSync(page);

			const q = options.query?.trim();
			if (q) {
				const searchBox =
					(await page.$('input[data-tab="3"]')) ??
					(await page.$('input[aria-label*="Search"]')) ??
					(await page.$('div[contenteditable="true"][data-tab="3"]')) ??
					(await page.$('div[aria-label="Search input textbox"]')) ??
					(await page.$('#side [role="textbox"]'));
				if (searchBox) {
					await searchBox.click();
					await page.keyboard.down("Control");
					await page.keyboard.press("a");
					await page.keyboard.up("Control");
					await page.keyboard.press("Backspace");
					await searchBox.type(q, { delay: 20 });
					await new Promise(r => setTimeout(r, 2_000));
				}
			}

			const names = await page.evaluate(
				(args: { query: string; limit: number }) => {
					const lower = args.query.toLowerCase();
					const els = Array.from(
						document.querySelectorAll(
							'#pane-side span[title], #pane-side [role="gridcell"] span, #pane-side [role="row"] span, #pane-side [role="listitem"] span',
						),
					).filter(el => el.getBoundingClientRect().width > 0);
					const seen = new Set<string>();
					const out: string[] = [];
					const skipRe =
						/^(chats|messages|contacts|groups|unread|favorites|archived|\d{1,2}:\d{2}\s*(am|pm)?|yesterday|today)$|\bis also in this group$/i;
					for (const el of els) {
						const label = (el.getAttribute("title") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();
						if (!label || label.length > 80 || skipRe.test(label)) continue;
						if (lower && !label.toLowerCase().includes(lower)) continue;
						const key = label.toLowerCase();
						if (seen.has(key)) continue;
						seen.add(key);
						out.push(label);
						if (out.length >= args.limit) break;
					}
					return out;
				},
				{ query: q ?? "", limit: maxCount },
			);

			return names.map(name => ({ jid: name, name, isGroup: false }));
		} finally {
			ProjectorBridge.getInstance().unregisterPage("whatsapp");
			await browser.close().catch(() => {});
		}
	});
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
	return withWhatsAppWebLock(options.profileDir, async () => {
	const browser = await launchWhatsAppChromium({ profileDir: options.profileDir, headless: true });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		ProjectorBridge.getInstance().registerPage("whatsapp", "WhatsApp Web", page);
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
		await waitForWhatsAppWebSync(page);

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

		const rawMessages = await page.evaluate(async (limit: number) => {
			const main = document.querySelector("#main");
			if (!main) return [];
			const legacyNodes = Array.from(main.querySelectorAll("div.message-in, div.message-out"));
			const nodes = legacyNodes.length > 0 ? legacyNodes : Array.from(main.querySelectorAll('[role="row"]'));
			const skipRe = /^(today|yesterday|syncing older messages\.?|messages and calls are end-to-end encrypted)/i;

			const blobToDataUrl = async (src: string): Promise<string | null> => {
				try {
					if (src.startsWith("data:image/")) return src;
					if (!src.startsWith("blob:")) return null;
					const resp = await fetch(src);
					const blob = await resp.blob();
					return await new Promise<string | null>(resolve => {
						const reader = new FileReader();
						reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : null);
						reader.onerror = () => resolve(null);
						reader.readAsDataURL(blob);
					});
				} catch {
					return null;
				}
			};

			const extracted: Array<{
				idx: number;
				fromMe: boolean;
				prePlain: string;
				text: string;
				mediaTag?: string;
				imageDataUrl?: string | null;
			}> = [];
			const startIdx = Math.max(0, nodes.length - limit);
			for (let idx = startIdx; idx < nodes.length; idx++) {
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

				// Detect media attachments (images, voice notes, videos, documents, stickers)
				const hasOpenPic = Boolean(node.querySelector('[aria-label*="Open picture" i]'));
				const imgs = Array.from(node.querySelectorAll("img")).filter(
					im => (im.naturalWidth || im.width) >= 80 && (im.naturalHeight || im.height) >= 80,
				);
				const blobImg = imgs.find(im => im.src?.startsWith("blob:")) ?? imgs.find(im => im.src?.startsWith("data:image/"));
				const hasVoice = Boolean(
					node.querySelector('[aria-label*="Voice message" i], [data-icon="audio-play"], audio'),
				);
				const hasVideo = Boolean(node.querySelector('[aria-label*="Play video" i], [data-icon="media-play"], video'));
				const hasDoc = Boolean(node.querySelector('[data-icon*="document" i]'));
				const hasSticker = Boolean(node.querySelector('[aria-label*="Sticker" i]'));

				let mediaTag: string | undefined;
				let imageDataUrl: string | null = null;
				if (hasOpenPic || blobImg) {
					mediaTag = "[Image]";
					if (blobImg?.src) {
						imageDataUrl = await blobToDataUrl(blobImg.src);
					}
				} else if (hasVoice) {
					mediaTag = "[Voice message]";
				} else if (hasVideo) {
					mediaTag = "[Video]";
				} else if (hasDoc) {
					mediaTag = "[Document]";
				} else if (hasSticker) {
					mediaTag = "[Sticker]";
				}

				const text = (selectable || rawInner).replace(/\n{3,}/g, "\n").trim();
				if (!text && !mediaTag) continue;
				extracted.push({ idx, fromMe, prePlain, text, mediaTag, imageDataUrl });
			}
			return extracted.slice(-limit);
		}, maxCount);

		const mediaDir = path.join(os.tmpdir(), "aery-whatsapp-media");
		const messages: WhatsAppCachedMessage[] = rawMessages
			.filter(m => m.text.trim().length > 0 || Boolean(m.mediaTag))
			.map(m => {
				const parsed = parseWhatsAppWebPrePlainText(m.prePlain);
				let mediaPrefix = m.mediaTag ?? "";
				if (m.imageDataUrl) {
					try {
						const match = m.imageDataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
						if (match) {
							fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
							const ext = match[1] === "jpeg" ? "jpg" : match[1]!.replace(/[^a-z0-9]/gi, "") || "jpg";
							const filePath = path.join(mediaDir, `wa-${Date.now()}-${m.idx}.${ext}`);
							fs.writeFileSync(filePath, Buffer.from(match[2]!, "base64"), { mode: 0o600 });
							mediaPrefix = `[Image saved to ${filePath} - use read tool to view/OCR it]`;
						}
					} catch {
						// Keep fallback [Image] tag
					}
				}
				const combinedBody = [mediaPrefix, m.text].filter(Boolean).join(" ").trim();
				return {
					id: `wa-web-${Date.now()}-${m.idx}`,
					jid: matchedName,
					sender: m.fromMe ? "You" : parsed.sender || matchedName,
					fromMe: m.fromMe,
					text: parsed.timeLabel ? `[${parsed.timeLabel}] ${combinedBody}` : combinedBody,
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
		ProjectorBridge.getInstance().unregisterPage("whatsapp");
		await browser.close().catch(() => {});
	}
	});
}
