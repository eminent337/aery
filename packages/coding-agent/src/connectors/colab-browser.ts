/**
 * Google Colab Persistent Browser Connector (Chromium Profile + Browsercast).
 *
 * Lets the user sign into `https://colab.research.google.com` once in a visible
 * Chromium window (`~/.aery/agent/colab-browser-profile/`) and lets Aery create
 * notebooks, switch GPU/TPU runtimes, add/run Python cells, and read stdout,
 * tracebacks, and matplotlib plot images while streaming live on Browsercast.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@aryee337/aery-utils";
import type { Browser, Page } from "puppeteer-core";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";
import { compressVisionImage } from "../utils/image-resize";
import {
	buildColabMcpAttachUrl,
	COLAB_MCP_ALLOWED_ORIGINS,
	type ColabMcpCallToolResult,
	type ColabMcpInitializeResult,
	ColabMcpBridge,
	type ColabMcpToolDefinition,
} from "./colab-mcp-bridge";

export const COLAB_HOME_URL = "https://colab.research.google.com/";
export const COLAB_NEW_URL = "https://colab.research.google.com/#create=true";

export type ColabAccelerator = "cpu" | "t4" | "l4" | "a100" | "tpu";

export interface ColabAuthStatus {
	linked: boolean;
	email?: string;
	linkedAt?: string;
}

export interface ColabCellOutput {
	cellIndex: number;
	text: string;
	imagePaths: string[];
}

export interface ColabCellSummary {
	index: number;
	type: "code" | "markdown";
	preview: string;
	hasOutput: boolean;
}

export interface ColabRuntimeStats {
	url: string;
	connected: boolean;
	executing: boolean;
	keepAlive: boolean;
	statusText: string;
	cellCount: number;
}

interface WarmColabSession {
	browser: Browser;
	page: Page;
	attachedExternal?: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	keepAlive?: boolean;
	mcpBridge?: ColabMcpBridge;
	permissionCdp?: Awaited<ReturnType<Page["createCDPSession"]>>;
}

const warmColabSessions = new Map<string, WarmColabSession>();
const colabProfileLocks = new Map<string, Promise<void>>();
const COLAB_WARM_IDLE_MS = 180_000;
const COLAB_KEEPALIVE_PING_MS = 60_000;
let colabCleanupRegistered = false;

async function releaseWarmColabSession(sess: WarmColabSession): Promise<void> {
	if (sess.mcpBridge) {
		sess.mcpBridge.close();
		sess.mcpBridge = undefined;
	}
	if (sess.permissionCdp) {
		await sess.permissionCdp.detach().catch(() => {});
		sess.permissionCdp = undefined;
	}
	if (sess.attachedExternal) {
		await sess.page.close().catch(() => {});
		await sess.browser.disconnect().catch(() => {});
	} else {
		await sess.browser.close().catch(() => {});
	}
}

export function parseDevToolsActivePort(raw: string): string | null {
	const lines = raw
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	if (lines.length < 2) return null;
	const port = Number(lines[0]);
	const wsPath = lines[1]!;
	if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
	if (!wsPath.startsWith("/")) return null;
	return `ws://127.0.0.1:${port}${wsPath}`;
}

async function tryAttachExistingColabBrowser(profileDir: string): Promise<Browser | null> {
	const portFile = path.join(profileDir, "DevToolsActivePort");
	if (!fs.existsSync(portFile)) return null;
	const raw = fs.readFileSync(portFile, "utf8");
	const browserWSEndpoint = parseDevToolsActivePort(raw);
	if (!browserWSEndpoint) return null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const puppeteer = await loadPuppeteer();
		const connectPromise = puppeteer.connect({
			browserWSEndpoint,
			defaultViewport: { width: 1366, height: 860 },
			protocolTimeout: 60_000,
		});
		const timeoutPromise = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error("Timed out attaching to existing Colab browser")), 5_000);
		});
		return await Promise.race([connectPromise, timeoutPromise]);
	} catch {
		return null;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export async function closeAllWarmColab(): Promise<void> {
	for (const [key, sess] of warmColabSessions) {
		if (sess.idleTimer) clearTimeout(sess.idleTimer);
		warmColabSessions.delete(key);
		await releaseWarmColabSession(sess);
	}
}

export function clearStaleColabLock(profileDir: string): number | null {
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

function ensureColabCleanupHook(): void {
	if (colabCleanupRegistered) return;
	colabCleanupRegistered = true;
	postmortem.register("colab-warm-browsers", () => closeAllWarmColab());
}

export function getColabProfileDir(agentDir: string): string {
	return path.join(agentDir, "colab-browser-profile");
}

function getLinkedMarkerPath(profileDir: string): string {
	return path.join(profileDir, ".linked.json");
}

export function getColabAuthStatus(profileDir: string): ColabAuthStatus {
	const marker = getLinkedMarkerPath(profileDir);
	if (fs.existsSync(marker)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(marker, "utf8")) as { email?: string; linkedAt?: string };
			return { linked: true, email: parsed.email, linkedAt: parsed.linkedAt };
		} catch {
			return { linked: true };
		}
	}
	return { linked: false };
}

export function clearColabAuth(profileDir: string): boolean {
	const warm = warmColabSessions.get(profileDir);
	if (warm) {
		if (warm.idleTimer) clearTimeout(warm.idleTimer);
		warmColabSessions.delete(profileDir);
		void releaseWarmColabSession(warm);
	}
	if (!fs.existsSync(profileDir)) return false;
	fs.rmSync(profileDir, { recursive: true, force: true });
	return true;
}

async function launchColabChromium(options: {
	profileDir: string;
	headless: boolean;
	allowAttach?: boolean;
}): Promise<{ browser: Browser; attachedExternal: boolean }> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const lockDeadline = Date.now() + 2_000;
	let activePid = clearStaleColabLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		await new Promise(r => setTimeout(r, 150));
		activePid = clearStaleColabLock(options.profileDir);
	}
	if (activePid !== null) {
		if (options.allowAttach !== false) {
			const attached = await tryAttachExistingColabBrowser(options.profileDir);
			if (attached) {
				return { browser: attached, attachedExternal: true };
			}
		}
		throw new Error(
			`Colab browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}) and CDP attach was unavailable.`,
		);
	}
	const puppeteer = await loadPuppeteer();
	const executablePath = await ensureChromiumExecutable();
	const browser = await puppeteer.launch({
		executablePath,
		headless: options.headless,
		userDataDir: options.profileDir,
		protocolTimeout: 60_000,
		ignoreDefaultArgs: ["--enable-automation"],
		defaultViewport: options.headless ? { width: 1366, height: 860 } : null,
		args: [
			"--disable-blink-features=AutomationControlled",
			"--disable-popup-blocking",
			"--no-first-run",
			"--no-default-browser-check",
			"--window-size=1366,860",
			"--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
		],
	});
	return { browser, attachedExternal: false };
}

async function hasColabGoogleSession(page: Page): Promise<boolean> {
	const cookies = await page.cookies("https://colab.research.google.com").catch(() => []);
	return cookies.some(c => (c.name === "SID" || c.name === "HSID" || c.name === "SAPISID") && Boolean(c.value));
}

async function assertColabReady(page: Page): Promise<void> {
	const url = page.url();
	if (/accounts\.google\.com\/(v3\/signin|ServiceLogin|signin)/i.test(url)) {
		throw new Error("Google Colab session expired or not signed in. Run colab(action='connect') to sign in.");
	}
	if (/colab\.research\.google\.com/i.test(url) && !(await hasColabGoogleSession(page))) {
		throw new Error("Google Colab session expired or not signed in. Run colab(action='connect') to sign in.");
	}
	const dialogs = await getVisibleColabDialogText(page);
	if (dialogs.some(d => /google sign-in required|must be logged in with a google account/i.test(d))) {
		throw new Error("Google Colab session expired or not signed in. Run colab(action='connect') to sign in.");
	}
	if (/colab\.research\.google\.com/i.test(url)) {
		const signedOutUi = await page
			.evaluate(() => {
				const doc = document as any;
				const hasAccountAvatar = Boolean(doc.querySelector('a[aria-label*="@"], button[aria-label*="@"]'));
				if (hasAccountAvatar) return false;
				const signInLink = doc.querySelector(
					'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/v3/signin"]',
				);
				if (signInLink) {
					const r = signInLink.getBoundingClientRect?.();
					if (r && r.width > 0 && r.height > 0) return true;
				}
				const bodyText = String(doc.body?.innerText ?? "");
				return /google sign-in required|must be logged in with a google account/i.test(bodyText);
			})
			.catch(() => false);
		if (signedOutUi) {
			throw new Error("Google Colab session expired or not signed in. Run colab(action='connect') to sign in.");
		}
	}
}

export async function runColabLogin(options: {
	profileDir: string;
	timeoutMs?: number;
	onOpened?: (url: string) => void;
}): Promise<ColabAuthStatus> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	const warm = warmColabSessions.get(options.profileDir);
	if (warm) {
		if (warm.idleTimer) clearTimeout(warm.idleTimer);
		warmColabSessions.delete(options.profileDir);
		await releaseWarmColabSession(warm);
	}
	const { browser } = await launchColabChromium({ profileDir: options.profileDir, headless: false, allowAttach: false });
	try {
		const pages = await browser.pages();
		const page = pages[0] ?? (await browser.newPage());
		await page.goto(COLAB_HOME_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		options.onOpened?.(COLAB_HOME_URL);

		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (!browser.connected) {
				throw new Error("Browser window was closed before Google Colab sign-in finished.");
			}
			if (/colab\.research\.google\.com/i.test(page.url()) && (await hasColabGoogleSession(page))) {
				await new Promise(r => setTimeout(r, 2_000));
				const email = await page
					.evaluate(() => {
						const doc = document as any;
						const acct = doc.querySelector('a[aria-label*="@"], button[aria-label*="@"]');
						const m = String(acct?.getAttribute?.("aria-label") ?? "").match(/[\w.+-]+@[\w.-]+\.\w+/);
						return m?.[0];
					})
					.catch(() => undefined);
				const status: ColabAuthStatus = {
					linked: true,
					...(email ? { email } : {}),
					linkedAt: new Date().toISOString(),
				};
				fs.writeFileSync(getLinkedMarkerPath(options.profileDir), JSON.stringify(status, null, 2), { mode: 0o600 });
				return status;
			}
			await new Promise(r => setTimeout(r, 1_500));
		}
		throw new Error(`Google Colab login timed out after ${Math.round(timeoutMs / 1000)}s.`);
	} finally {
		await browser.close().catch(() => {});
	}
}

async function withColabPage<T>(
	profileDir: string,
	fn: (page: Page, sess: WarmColabSession) => Promise<T>,
): Promise<T> {
	if (!getColabAuthStatus(profileDir).linked) {
		throw new Error("Google Colab is not connected yet. Run colab(action='connect') to sign in with Google.");
	}
	ensureColabCleanupHook();
	const prev = colabProfileLocks.get(profileDir) ?? Promise.resolve();
	let releaseLock!: () => void;
	const nextLock = new Promise<void>(resolve => {
		releaseLock = resolve;
	});
	colabProfileLocks.set(profileDir, nextLock);
	await prev;

	try {
		let sess = warmColabSessions.get(profileDir);
		if (sess?.idleTimer) {
			clearTimeout(sess.idleTimer);
			sess.idleTimer = undefined;
		}
		if (!sess || !sess.browser.connected || sess.page.isClosed()) {
			if (sess) {
				warmColabSessions.delete(profileDir);
				await releaseWarmColabSession(sess);
			}
			const { browser, attachedExternal } = await launchColabChromium({ profileDir, headless: true, allowAttach: true });
			const pages = await browser.pages();
			// When attaching to another agent's Chromium via CDP, open an isolated dedicated tab so we never steal their active tab.
			const page = attachedExternal ? await browser.newPage() : (pages[0] ?? (await browser.newPage()));
			sess = { browser, page, attachedExternal };
			warmColabSessions.set(profileDir, sess);
			ProjectorBridge.getInstance().registerPage("colab", "Google Colab", page);
			browser.on("disconnected", () => {
				if (warmColabSessions.get(profileDir) === sess) {
					if (sess?.idleTimer) clearTimeout(sess.idleTimer);
					sess?.mcpBridge?.close();
					if (sess) sess.mcpBridge = undefined;
					void sess?.permissionCdp?.detach().catch(() => {});
					if (sess) sess.permissionCdp = undefined;
					warmColabSessions.delete(profileDir);
				}
				ProjectorBridge.getInstance().unregisterPage("colab");
			});
		}
		const currentSess = sess;
		try {
			return await fn(currentSess.page, currentSess);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/ProtocolError|timed out|Target closed|Session closed|Execution context was destroyed/i.test(msg)) {
				if (warmColabSessions.get(profileDir) === currentSess) {
					warmColabSessions.delete(profileDir);
					await releaseWarmColabSession(currentSess);
				}
			}
			throw err;
		} finally {
			scheduleColabIdleClose(profileDir, currentSess);
		}
	} finally {
		releaseLock();
	}
}

function scheduleColabIdleClose(profileDir: string, sess: WarmColabSession): void {
	if (warmColabSessions.get(profileDir) !== sess) return;
	if (sess.idleTimer) clearTimeout(sess.idleTimer);
	const delay = sess.keepAlive ? COLAB_KEEPALIVE_PING_MS : COLAB_WARM_IDLE_MS;
	sess.idleTimer = setTimeout(() => {
		void (async () => {
			if (warmColabSessions.get(profileDir) !== sess) return;
			if (!sess.browser.connected || sess.page.isClosed()) {
				warmColabSessions.delete(profileDir);
				return;
			}
			const stillBusy = sess.keepAlive || (await isColabExecuting(sess.page).catch(() => false));
			if (stillBusy) {
				await sess.page.mouse.move(10 + Math.floor(Math.random() * 20), 10).catch(() => {});
				scheduleColabIdleClose(profileDir, sess);
				return;
			}
			warmColabSessions.delete(profileDir);
			await releaseWarmColabSession(sess);
		})();
	}, delay);
	sess.idleTimer.unref?.();
}

async function getVisibleColabDialogText(page: Page): Promise<string[]> {
	return page
		.evaluate(() => {
			const deepText = (el: any, depth = 0): string => {
				if (!el || depth > 10) return "";
				let txt = String(el.innerText ?? el.textContent ?? "");
				if (el.shadowRoot) {
					for (const child of Array.from(el.shadowRoot.children as Iterable<any>)) {
						txt += ` ${deepText(child, depth + 1)}`;
					}
				}
				return txt.replace(/\s+/g, " ").trim();
			};
			const results: string[] = [];
			const walk = (root: any, depth = 0): void => {
				if (!root?.querySelectorAll || depth > 8) return;
				for (const el of Array.from(root.querySelectorAll("dialog, mwc-dialog, md-dialog, paper-dialog, [role='dialog']") as Iterable<any>)) {
					const r = el.getBoundingClientRect?.();
					if (r && r.width > 0 && r.height > 0) {
						const txt = deepText(el);
						if (txt) results.push(txt.slice(0, 500));
					}
				}
				for (const node of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
					if (node.shadowRoot) walk(node.shadowRoot, depth + 1);
				}
			};
			walk(document);
			return results;
		})
		.catch(() => []);
}

async function dismissColabDialogsIfPresent(page: Page): Promise<void> {
	await page
		.evaluate(() => {
			const doc = document as any;
			const buttons = Array.from(
				doc.querySelectorAll("button, md-text-button, md-filled-button, mwc-button, paper-button") as Iterable<any>,
			);
			for (const btn of buttons) {
				const txt = String(btn.textContent ?? btn.getAttribute?.("aria-label") ?? "").trim();
				if (/^(agree|run anyway|ok|got it)$/i.test(txt) && btn.getBoundingClientRect().width > 0) {
					if (typeof btn.click === "function") btn.click();
				}
			}
		})
		.catch(() => {});
}

async function waitForColabNotebookLoaded(page: Page, timeoutMs = 25_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await assertColabReady(page);
		await dismissColabDialogsIfPresent(page);
		const ready = await page
			.evaluate(() => Boolean((document as any).querySelector(".cell, colab-cell, #toolbar-add-code, .monaco-editor")))
			.catch(() => false);
		if (ready) {
			await new Promise(r => setTimeout(r, 800));
			await dismissColabDialogsIfPresent(page);
			return;
		}
		await new Promise(r => setTimeout(r, 400));
	}
}

function normalizeColabUrlKey(rawUrl: string): string {
	try {
		const parsed = new URL(rawUrl);
		return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
	} catch {
		return rawUrl.split("#")[0]!.split("?")[0]!.replace(/\/+$/, "");
	}
}

/**
 * Convert plain GitHub / raw.githubusercontent.com `.ipynb` URLs into native
 * `https://colab.research.google.com/github/...` URLs automatically.
 */
export function normalizeColabNotebookUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) return trimmed;
	const withScheme = /^(?:github\.com|raw\.githubusercontent\.com)\//i.test(trimmed) ? `https://${trimmed}` : trimmed;
	try {
		const parsed = new URL(withScheme);
		const host = parsed.hostname.toLowerCase();
		if (host === "github.com" || host === "www.github.com") {
			// /<owner>/<repo>/blob/<branch>/<path...>
			const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
			if (m) {
				return `https://colab.research.google.com/github/${m[1]}/${m[2]}/blob/${m[3]}`;
			}
		}
		if (host === "raw.githubusercontent.com") {
			// /<owner>/<repo>/<branch>/<path...>
			const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
			if (m) {
				return `https://colab.research.google.com/github/${m[1]}/${m[2]}/blob/${m[3]}/${m[4]}`;
			}
		}
	} catch {
		// Return original trimmed URL if not parseable
	}
	return trimmed;
}

async function ensureColabNotebookPage(
	page: Page,
	targetUrl?: string,
	options: { createIfMissing?: boolean } = {},
): Promise<void> {
	const trimmed = targetUrl?.trim() ? normalizeColabNotebookUrl(targetUrl) : "";
	const current = page.url();
	if (trimmed) {
		if (!current || normalizeColabUrlKey(current) !== normalizeColabUrlKey(trimmed)) {
			await page.goto(trimmed, { waitUntil: "domcontentloaded", timeout: 60_000 });
		}
		await waitForColabNotebookLoaded(page);
		return;
	}
	if (!/colab\.research\.google\.com/i.test(current)) {
		if (!options.createIfMissing) return;
		await page.goto(COLAB_NEW_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
	}
	await waitForColabNotebookLoaded(page);
}

interface McpNotebookCell {
	cell_type?: string;
	id?: string;
	source?: string | string[];
	execution_count?: number | null;
	outputs?: unknown[];
}

function joinMcpCellSource(source: string | string[] | undefined): string {
	if (Array.isArray(source)) return source.join("");
	return typeof source === "string" ? source : "";
}

function parseMcpToolPayload<T extends Record<string, unknown>>(res: ColabMcpCallToolResult): T {
	if (res.isError) {
		const errText = res.content?.map(c => c.text ?? "").filter(Boolean).join("\n") || "Colab MCP tool returned error";
		throw new Error(errText);
	}
	if (res.structuredContent && typeof res.structuredContent === "object") {
		return res.structuredContent as T;
	}
	const rawText = res.content?.find(c => typeof c.text === "string")?.text ?? "{}";
	return JSON.parse(rawText) as T;
}

async function saveColabImageData(
	base64Data: string,
	mimeType: string,
	cellIndex: number,
	imgIdx: number,
): Promise<string | null> {
	const outDir = path.join(os.tmpdir(), "aery-colab-outputs");
	try {
		fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
		const resized = await compressVisionImage({
			type: "image",
			data: base64Data,
			mimeType,
		});
		const ext = resized.mimeType === "image/webp" ? "webp" : resized.mimeType === "image/jpeg" ? "jpg" : "png";
		const p = path.join(outDir, `colab-cell-${cellIndex}-${Date.now()}-${imgIdx}.${ext}`);
		fs.writeFileSync(p, resized.buffer, { mode: 0o600 });
		return p;
	} catch {
		return null;
	}
}

async function jupyterOutputsToColabOutputs(rawOutputs: unknown[], cellIndex: number): Promise<ColabCellOutput[]> {
	const textParts: string[] = [];
	const imagePaths: string[] = [];
	let imgCounter = 0;

	for (const entry of rawOutputs) {
		if (!entry || typeof entry !== "object") continue;
		const item = entry as Record<string, unknown>;
		const outType = String(item.output_type ?? "");
		if (outType === "stream") {
			const txt = joinMcpCellSource(item.text as string | string[] | undefined);
			if (txt) textParts.push(txt);
		} else if (outType === "execute_result" || outType === "display_data") {
			const data = (item.data ?? {}) as Record<string, unknown>;
			const plain = joinMcpCellSource(data["text/plain"] as string | string[] | undefined);
			if (plain) textParts.push(plain.endsWith("\n") ? plain : `${plain}\n`);
			for (const imgMime of ["image/png", "image/jpeg", "image/webp"]) {
				const rawImg = joinMcpCellSource(data[imgMime] as string | string[] | undefined).replace(/\s+/g, "");
				if (rawImg) {
					const saved = await saveColabImageData(rawImg, imgMime, cellIndex, imgCounter++);
					if (saved) imagePaths.push(saved);
				}
			}
		} else if (outType === "error") {
			const header = [item.ename, item.evalue].filter(Boolean).join(": ");
			const tb = Array.isArray(item.traceback)
				? item.traceback.map(line => String(line).replace(/\x1b\[[0-9;]*m/g, "")).join("\n")
				: "";
			const errTxt = tb || header;
			if (errTxt) textParts.push(`${errTxt}\n`);
		}
	}

	const combinedText = textParts.join("").trimEnd().slice(0, 16_000);
	if (!combinedText && imagePaths.length === 0) return [];
	return [{ cellIndex, text: combinedText, imagePaths }];
}

async function grantColabLoopbackPermissions(sess: WarmColabSession): Promise<void> {
	// Keep permissionCdp attached for the session lifetime because detaching reverts Browser.setPermission overrides in Chromium.
	if (!sess.permissionCdp) {
		sess.permissionCdp = await sess.page.createCDPSession().catch(() => undefined);
	}
	const cdp = sess.permissionCdp;
	if (!cdp) return;
	for (const origin of COLAB_MCP_ALLOWED_ORIGINS) {
		for (const name of ["loopback-network", "local-network", "local-network-access"]) {
			await cdp
				.send("Browser.setPermission" as any, {
					origin,
					permission: { name } as any,
					setting: "granted",
				})
				.catch(() => {});
		}
	}
}

async function approveColabMcpConsentDialog(
	page: Page,
	bridge: ColabMcpBridge,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastClickAt = 0;

	while (!bridge.isConnected && Date.now() < deadline) {
		await assertColabReady(page);
		await dismissColabDialogsIfPresent(page);
		if (Date.now() - lastClickAt >= 2_500) {
			const shouldDomFallback = lastClickAt > 0;
			const btnPos = await page
				.evaluate((allowDomClick: boolean) => {
					const findConnectButton = (root: any, depth = 0): { x: number; y: number } | null => {
						if (!root?.querySelectorAll || depth > 8) return null;
						for (const el of Array.from(
							root.querySelectorAll("button, md-text-button, md-filled-button, mwc-button, paper-button") as Iterable<any>,
						)) {
							const txt = String(el.innerText ?? el.textContent ?? el.getAttribute?.("aria-label") ?? "").trim();
							if (/^connect$/i.test(txt)) {
								const r = el.getBoundingClientRect?.();
								if (r && r.width > 0 && r.height > 0) {
									if (allowDomClick && typeof el.click === "function") el.click();
									return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
								}
							}
						}
						for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
							if (el.shadowRoot) {
								const hit = findConnectButton(el.shadowRoot, depth + 1);
								if (hit) return hit;
							}
						}
						return null;
					};

					const walkDialogs = (root: any, depth = 0): { x: number; y: number } | null => {
						if (!root?.querySelectorAll || depth > 8) return null;
						for (const el of Array.from(
							root.querySelectorAll("dialog, mwc-dialog, md-dialog, paper-dialog, [role='dialog']") as Iterable<any>,
						)) {
							const r = el.getBoundingClientRect?.();
							const isOpen = Boolean(el.open || el.opened || (r && r.width > 0 && r.height > 0));
							const txt = String(el.innerText ?? el.textContent ?? "")
								.replace(/\s+/g, " ")
								.trim();
							if (isOpen && /local Colab MCP server|mcp/i.test(txt)) {
								const hit = findConnectButton(el) ?? (el.shadowRoot ? findConnectButton(el.shadowRoot) : null);
								if (hit) return hit;
							}
						}
						for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
							if (el.shadowRoot) {
								const hit = walkDialogs(el.shadowRoot, depth + 1);
								if (hit) return hit;
							}
						}
						return null;
					};

					return walkDialogs(document);
				}, shouldDomFallback)
				.catch(() => null);

			if (btnPos) {
				await new Promise(r => setTimeout(r, 150));
				await page.mouse.click(btnPos.x, btnPos.y).catch(() => {});
				lastClickAt = Date.now();
			}
		}

		if (bridge.isConnected) return;
		await new Promise(r => setTimeout(r, 500));
	}

	const remaining = Math.max(1_000, deadline - Date.now());
	await bridge.waitForConnection(remaining);
}

async function runWithColabMcpDialogMonitor<T>(
	page: Page,
	work: () => Promise<T>,
	onPoll?: (page: Page) => Promise<void>,
): Promise<T> {
	let active = true;
	let blockingError: Error | null = null;

	const monitor = (async () => {
		while (active && !blockingError) {
			await dismissColabDialogsIfPresent(page);
			const dialogs = await getVisibleColabDialogText(page);
			for (const dlg of dialogs) {
				if (/too many (?:active )?sessions/i.test(dlg)) {
					blockingError = new Error(
						`Colab runtime blocked: "${dlg.slice(0, 160)}". Run colab(action='manage_sessions', terminate_other=true) or colab(action='disconnect_runtime') and retry.`,
					);
					return;
				}
				if (/cannot currently connect to a gpu|usage limits/i.test(dlg)) {
					blockingError = new Error(`Colab accelerator quota limit: "${dlg.slice(0, 200)}".`);
					return;
				}
			}
			if (onPoll) {
				await onPoll(page).catch(() => {});
			}
			await new Promise(r => setTimeout(r, 1_500));
		}
	})();

	try {
		const result = await work();
		if (blockingError) throw blockingError;
		return result;
	} finally {
		active = false;
		await monitor.catch(() => {});
	}
}

export async function connectColabMcp(options: {
	profileDir: string;
	url?: string;
	timeoutMs?: number;
}): Promise<{
	connected: boolean;
	port: number;
	url: string;
	serverInfo: ColabMcpInitializeResult | null;
	tools: ColabMcpToolDefinition[];
}> {
	const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 35_000, 5_000), 120_000);
	return withColabPage(options.profileDir, async (page, sess) => {
		const requestedUrl = options.url?.trim();
		const currentUrl = page.url();
		const sameTarget = requestedUrl && currentUrl && normalizeColabUrlKey(currentUrl) === normalizeColabUrlKey(requestedUrl);

		if (sess.mcpBridge?.isInitialized && (!requestedUrl || sameTarget)) {
			const tools = await sess.mcpBridge.listTools(false, timeoutMs);
			return {
				connected: true,
				port: sess.mcpBridge.port,
				url: page.url(),
				serverInfo: sess.mcpBridge.serverInfo,
				tools,
			};
		}

		if (sess.mcpBridge) {
			sess.mcpBridge.close();
			sess.mcpBridge = undefined;
		}

		const bridge = new ColabMcpBridge({ requestTimeoutMs: timeoutMs });
		const { port, token } = bridge.start();
		sess.mcpBridge = bridge;

		try {
			await grantColabLoopbackPermissions(sess);
			const baseUrl = requestedUrl || (/colab\.(?:research\.)?google\.com/i.test(currentUrl) ? currentUrl : undefined);
			const attachUrl = buildColabMcpAttachUrl(baseUrl, port, token);
			if (currentUrl && normalizeColabUrlKey(currentUrl) === normalizeColabUrlKey(attachUrl)) {
				// Reload through about:blank so Colab re-evaluates the #mcpProxyToken / #mcpProxyPort hash on boot
				await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
			}
			await page.goto(attachUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await assertColabReady(page);
			await approveColabMcpConsentDialog(page, bridge, timeoutMs);
			const serverInfo = await bridge.initialize(timeoutMs);
			const tools = await bridge.listTools(true, timeoutMs);
			await waitForColabNotebookLoaded(page, 15_000);
			return {
				connected: true,
				port,
				url: page.url(),
				serverInfo,
				tools,
			};
		} catch (err) {
			bridge.close();
			if (sess.mcpBridge === bridge) {
				sess.mcpBridge = undefined;
			}
			throw err;
		}
	});
}

export async function listColabMcpTools(options: {
	profileDir: string;
	url?: string;
	refresh?: boolean;
	timeoutMs?: number;
}): Promise<{ url: string; tools: ColabMcpToolDefinition[] }> {
	const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 35_000, 5_000), 120_000);
	let activeTools: ColabMcpToolDefinition[] | null = null;
	let activeUrl = "";

	await withColabPage(options.profileDir, async (page, sess) => {
		const requestedUrl = options.url?.trim();
		const currentUrl = page.url();
		const sameTarget = requestedUrl && currentUrl && normalizeColabUrlKey(currentUrl) === normalizeColabUrlKey(requestedUrl);
		if (sess.mcpBridge?.isInitialized && (!requestedUrl || sameTarget)) {
			activeTools = await sess.mcpBridge.listTools(Boolean(options.refresh), timeoutMs);
			activeUrl = page.url();
		}
	});

	if (activeTools !== null) {
		return { url: activeUrl, tools: activeTools };
	}
	const connected = await connectColabMcp({
		profileDir: options.profileDir,
		url: options.url,
		timeoutMs,
	});
	return { url: connected.url, tools: connected.tools };
}

export async function callColabMcpTool(options: {
	profileDir: string;
	name: string;
	arguments?: Record<string, unknown>;
	url?: string;
	timeoutMs?: number;
}): Promise<{ url: string; toolName: string; result: ColabMcpCallToolResult }> {
	const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 45_000, 5_000), 180_000);
	let ready = false;
	await withColabPage(options.profileDir, async (page, sess) => {
		const requestedUrl = options.url?.trim();
		const currentUrl = page.url();
		const sameTarget = requestedUrl && currentUrl && normalizeColabUrlKey(currentUrl) === normalizeColabUrlKey(requestedUrl);
		ready = Boolean(sess.mcpBridge?.isInitialized && (!requestedUrl || sameTarget));
	});
	if (!ready) {
		await connectColabMcp({
			profileDir: options.profileDir,
			url: options.url,
			timeoutMs,
		});
	}
	return withColabPage(options.profileDir, async (page, sess) => {
		if (!sess.mcpBridge?.isInitialized) {
			throw new Error("Colab MCP WebSocket bridge is not connected.");
		}
		const result = await sess.mcpBridge.callTool(options.name, options.arguments ?? {}, timeoutMs);
		return {
			url: page.url(),
			toolName: options.name,
			result,
		};
	});
}

export async function openColabNotebook(options: {
	profileDir: string;
	url?: string;
}): Promise<{ url: string; title: string }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		} else {
			await page.goto(COLAB_NEW_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
			await waitForColabNotebookLoaded(page);
		}
		return {
			url: page.url(),
			title: (await page.title().catch(() => "")) || "Google Colab Notebook",
		};
	});
}

async function findCenterMatching(
	page: Page,
	selector: string,
	patternSource: string,
): Promise<{ x: number; y: number } | null> {
	return page.evaluate(
		(sel: string, pat: string) => {
			const re = new RegExp(pat, "i");
			let best: { x: number; y: number; area: number } | null = null;
			const visit = (root: any): void => {
				if (!root?.querySelectorAll) return;
				const nodes = Array.from(root.querySelectorAll(sel) as Iterable<any>);
				for (const el of nodes) {
					const txt = String(el.innerText ?? el.textContent ?? el.getAttribute?.("aria-label") ?? "").trim();
					const rect = el.getBoundingClientRect?.();
					if (rect && rect.width > 0 && rect.height > 0 && re.test(txt)) {
						const area = rect.width * rect.height;
						if (!best || area < best.area) {
							best = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, area };
						}
					}
				}
				const all = Array.from(root.querySelectorAll("*") as Iterable<any>);
				for (const el of all) {
					if (el.shadowRoot) visit(el.shadowRoot);
				}
			};
			visit(document);
			return best ? { x: (best as any).x, y: (best as any).y } : null;
		},
		selector,
		patternSource,
	);
}

export async function setColabRuntime(options: {
	profileDir: string;
	accelerator: ColabAccelerator;
	highRam?: boolean;
	url?: string;
}): Promise<{ accelerator: ColabAccelerator; highRam?: boolean; applied: boolean; message: string }> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url, { createIfMissing: true });

		// Open Runtime -> Change runtime type using real mouse clicks
		const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
		if (!runtimePos) {
			return {
				accelerator: options.accelerator,
				applied: false,
				message: "Could not locate 'Runtime' menu in Colab toolbar.",
			};
		}
		await page.mouse.click(runtimePos.x, runtimePos.y);
		await new Promise(r => setTimeout(r, 500));

		const changePos = await findCenterMatching(page, '[role="menuitem"], div, span, button', "^change runtime type$");
		if (!changePos) {
			return {
				accelerator: options.accelerator,
				applied: false,
				message: "Could not locate 'Change runtime type' menu item.",
			};
		}
		await page.mouse.click(changePos.x, changePos.y);
		await new Promise(r => setTimeout(r, 800));

		const labelMap: Record<ColabAccelerator, RegExp> = {
			cpu: /\bCPU\b/i,
			t4: /\bT4\s*GPU\b/i,
			l4: /\bL4\s*GPU\b/i,
			a100: /\bA100\s*GPU\b/i,
			tpu: /\bTPU\b/i,
		};
		const accelPos = await findCenterMatching(
			page,
			'md-radio, input[type="radio"], label, [role="radio"], span, div',
			labelMap[options.accelerator].source,
		);
		let selected = false;
		if (accelPos) {
			await page.mouse.click(accelPos.x, accelPos.y);
			selected = true;
		}

		let highRamNote = "";
		if (typeof options.highRam === "boolean") {
			await new Promise(r => setTimeout(r, 250));
			const toggleInfo = await page.evaluate(() => {
				const findSwitch = (root: any): { x: number; y: number; checked: boolean } | null => {
					if (!root?.querySelectorAll) return null;
					const switches = Array.from(
						root.querySelectorAll('md-switch, mwc-switch, [role="switch"], input[type="checkbox"]') as Iterable<any>,
					);
					for (const sw of switches) {
						const ctx = String(
							sw.getAttribute?.("aria-label") ?? sw.parentElement?.innerText ?? sw.closest?.("div, label")?.innerText ?? "",
						);
						const r = sw.getBoundingClientRect?.();
						if (r && r.width > 0 && r.height > 0 && /high[- ]?ram/i.test(ctx)) {
							const checked = Boolean(sw.selected ?? sw.checked ?? sw.getAttribute?.("aria-checked") === "true");
							return { x: r.x + r.width / 2, y: r.y + r.height / 2, checked };
						}
					}
					for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
						if (el.shadowRoot) {
							const hit = findSwitch(el.shadowRoot);
							if (hit) return hit;
						}
					}
					return null;
				};
				return findSwitch(document);
			});
			if (toggleInfo) {
				if (toggleInfo.checked !== options.highRam) {
					await page.mouse.click(toggleInfo.x, toggleInfo.y);
				}
				highRamNote = `, High-RAM=${options.highRam ? "ON" : "OFF"}`;
			} else {
				highRamNote = " (High-RAM toggle not available for this runtime)";
			}
		}

		await new Promise(r => setTimeout(r, 400));
		const savePos = await findCenterMatching(page, "button, md-text-button, md-filled-button", "^save$");
		let saved = false;
		if (savePos) {
			await page.mouse.click(savePos.x, savePos.y);
			saved = true;
		}
		await new Promise(r => setTimeout(r, 800));
		await dismissColabDialogsIfPresent(page);
		// Ensure Change Runtime Type dialog has finished closing before subsequent cell actions
		const closeDeadline = Date.now() + 4_000;
		while (Date.now() < closeDeadline) {
			const dialogOpen = await page
				.evaluate(() =>
					Array.from((document as any).querySelectorAll("mwc-dialog[open], md-dialog[open], paper-dialog[aria-hidden='false']") as Iterable<any>)
						.some((d: any) => d.getBoundingClientRect?.().width > 0),
				)
				.catch(() => false);
			if (!dialogOpen) break;
			await new Promise(r => setTimeout(r, 250));
		}
		await new Promise(r => setTimeout(r, 400));
		return {
			accelerator: options.accelerator,
			...(typeof options.highRam === "boolean" ? { highRam: options.highRam } : {}),
			applied: Boolean(selected && saved),
			message:
				selected && saved
					? `Switched Colab runtime accelerator to ${options.accelerator.toUpperCase()}${highRamNote}.`
					: `Attempted to select ${options.accelerator.toUpperCase()}${highRamNote} (selected=${selected}, saved=${saved}).`,
		};
	});
}

async function scrapeColabCellOutputs(page: Page): Promise<ColabCellOutput[]> {
	const raw: Array<{ cellIndex: number; text: string; images: string[] }> = await page.evaluate(() => {
		const doc = document as any;
		const cells = Array.from(doc.querySelectorAll(".cell, colab-cell") as Iterable<any>);
		const out: Array<{ cellIndex: number; text: string; images: string[] }> = [];
		cells.forEach((cell: any, idx: number) => {
			const outputArea = cell.querySelector(".output_area, .output_wrapper, colab-output, .output-content");
			if (!outputArea) return;
			const text = String(outputArea.innerText ?? "").trim();
			const imgs = Array.from(outputArea.querySelectorAll("img") as Iterable<any>)
				.map((im: any) => String(im.src ?? ""))
				.filter((src: string) => src.startsWith("data:image/"));
			if (text || imgs.length > 0) {
				out.push({ cellIndex: idx, text: text.slice(0, 6000), images: imgs.slice(0, 4) });
			}
		});
		return out;
	});

	// Colab renders cell outputs inside sandboxed outputframe.html iframes.
	let frameIdx = raw.length;
	for (const frame of page.frames()) {
		if (!/outputframe\.html/i.test(frame.url())) continue;
		const frameOut = await frame
			.evaluate(() => {
				const doc = document as any;
				const text = String(doc.body?.innerText ?? "").trim();
				const imgs = Array.from(doc.querySelectorAll("img") as Iterable<any>)
					.map((im: any) => String(im.src ?? ""))
					.filter((src: string) => src.startsWith("data:image/"));
				return { text: text.slice(0, 6000), images: imgs.slice(0, 4) };
			})
			.catch(() => ({ text: "", images: [] as string[] }));
		if (frameOut.text || frameOut.images.length > 0) {
			raw.push({ cellIndex: frameIdx++, text: frameOut.text, images: frameOut.images });
		}
	}

	const outDir = path.join(os.tmpdir(), "aery-colab-outputs");
	return Promise.all(
		raw.map(async item => {
			const imagePaths: string[] = [];
			for (let imgIdx = 0; imgIdx < item.images.length; imgIdx++) {
				const dataUrl = item.images[imgIdx]!;
				const m = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
				if (!m) continue;
				try {
					fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
					const rawMime = `image/${m[1] === "jpg" ? "jpeg" : m[1]}`;
					const resized = await compressVisionImage({
						type: "image",
						data: m[2]!,
						mimeType: rawMime,
					});
					const ext =
						resized.mimeType === "image/webp"
							? "webp"
							: resized.mimeType === "image/jpeg"
								? "jpg"
								: "png";
					const p = path.join(outDir, `colab-cell-${item.cellIndex}-${Date.now()}-${imgIdx}.${ext}`);
					fs.writeFileSync(p, resized.buffer, { mode: 0o600 });
					imagePaths.push(p);
				} catch {}
			}
			return { cellIndex: item.cellIndex, text: item.text, imagePaths };
		}),
	);
}

async function isColabExecuting(page: Page): Promise<boolean> {
	return page
		.evaluate(() => {
			const doc = document as any;
			if (doc.querySelector(".cell.running, .cell.pending, colab-run-button[running], .running")) return true;
			const runBtns = Array.from(doc.querySelectorAll("colab-run-button") as Iterable<any>);
			for (const btn of runBtns) {
				const root = btn.shadowRoot ?? btn;
				const inner = root.querySelector?.("button, [role='button'], .cell-execution-indicator");
				const label = String(inner?.getAttribute?.("aria-label") ?? btn.getAttribute?.("aria-label") ?? "").toLowerCase();
				if (/interrupt|cancel|running|executing|queued/.test(label)) return true;
				if (root.querySelector?.(".running, .pending, .executing, [running]")) return true;
			}
			const statusText = String(doc.querySelector("colab-connect-button")?.innerText ?? "").toLowerCase();
			if (/connecting|allocating|initializing/.test(statusText)) return true;
			return false;
		})
		.catch(() => false);
}

async function hasFocusedCellStartedOrFinished(page: Page): Promise<boolean> {
	if (await isColabExecuting(page)) return true;
	return page
		.evaluate(() => {
			const c = (document as any).querySelector(".cell.focused, colab-cell.focused");
			return Boolean(c && /\b(pending|running|code-has-output)\b/.test(String(c.className ?? "")));
		})
		.catch(() => false);
}

async function runFocusedColabCell(page: Page): Promise<void> {
	// Primary: scroll focused cell's Shadow DOM colab-run-button -> button into view and click directly.
	await page
		.evaluate(() => {
			const doc = document as any;
			const focusedCell = doc.querySelector(".cell.focused, colab-cell.focused");
			const btn =
				focusedCell?.querySelector?.("colab-run-button") ??
				Array.from(doc.querySelectorAll("colab-run-button") as Iterable<any>).pop();
			const target = btn?.shadowRoot?.querySelector?.("button, [role='button'], .cell-execution-indicator") ?? btn;
			target?.scrollIntoView?.({ block: "center" });
		})
		.catch(() => {});
	await new Promise(r => setTimeout(r, 150));

	const runBtnPos = await page.evaluate(() => {
		const doc = document as any;
		const focusedCell = doc.querySelector(".cell.focused, colab-cell.focused");
		const btn =
			focusedCell?.querySelector?.("colab-run-button") ??
			Array.from(doc.querySelectorAll("colab-run-button") as Iterable<any>).pop();
		if (!btn) return null;
		const target = btn.shadowRoot?.querySelector?.("button, [role='button'], .cell-execution-indicator") ?? btn;
		const r = target.getBoundingClientRect?.();
		return r && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
	});
	if (runBtnPos) {
		await page.mouse.move(runBtnPos.x, runBtnPos.y);
		await new Promise(r => setTimeout(r, 120));
		await page.mouse.click(runBtnPos.x, runBtnPos.y);
		await new Promise(r => setTimeout(r, 1_500));
		if (await hasFocusedCellStartedOrFinished(page)) {
			return;
		}
	}

	// Fallback 1: direct DOM click inside colab-run-button Shadow DOM
	const domClicked = await page
		.evaluate(() => {
			const doc = document as any;
			const focusedCell = doc.querySelector(".cell.focused, colab-cell.focused");
			const btn =
				focusedCell?.querySelector?.("colab-run-button") ??
				Array.from(doc.querySelectorAll("colab-run-button") as Iterable<any>).pop();
			const target = btn?.shadowRoot?.querySelector?.("button, [role='button'], .cell-execution-indicator") ?? btn;
			if (target && typeof target.click === "function") {
				target.click();
				return true;
			}
			return false;
		})
		.catch(() => false);
	if (domClicked) {
		await new Promise(r => setTimeout(r, 1_500));
		if (await hasFocusedCellStartedOrFinished(page)) {
			return;
		}
	}

	// Fallback 2: Command Palette ("Run the focused cell")
	try {
		const pal = await openCommandPaletteOnPage(page, "Run the focused cell", true);
		if (pal.executed) {
			await new Promise(r => setTimeout(r, 1_200));
			if (await hasFocusedCellStartedOrFinished(page)) {
				return;
			}
		}
	} catch {}

	// Fallback 3: Runtime -> Run the focused cell
	const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
	if (runtimePos) {
		await page.mouse.click(runtimePos.x, runtimePos.y);
		await new Promise(r => setTimeout(r, 550));
		const runItem = await findCenterMatching(
			page,
			'[role="menuitem"], div, span, button',
			"^run the focused cell",
		);
		if (runItem) {
			await page.mouse.click(runItem.x, runItem.y);
			await new Promise(r => setTimeout(r, 800));
			if (await hasFocusedCellStartedOrFinished(page)) {
				return;
			}
		} else {
			await page.keyboard.press("Escape");
		}
	}

	// Fallback 2: click focused editor view-lines and send Ctrl+Enter
	const viewPos = await page.evaluate(() => {
		const doc = document as any;
		const focusedCell = doc.querySelector(".cell.focused, colab-cell.focused");
		const scope = focusedCell ?? doc;
		const view = scope.querySelector?.(".monaco-editor .view-lines");
		const r = view?.getBoundingClientRect?.();
		return r && r.width > 0 && r.height > 0 ? { x: r.x + Math.min(r.width / 2, 120), y: r.y + Math.min(r.height / 2, 24) } : null;
	});
	if (viewPos) {
		await page.mouse.click(viewPos.x, viewPos.y);
		await new Promise(r => setTimeout(r, 150));
	}
	await page.keyboard.down("Control");
	await page.keyboard.press("Enter");
	await page.keyboard.up("Control");
}

export async function addAndRunColabCell(options: {
	profileDir: string;
	code: string;
	run?: boolean;
	url?: string;
	waitMs?: number;
	expectedMarker?: string;
	onPoll?: (page: Page) => Promise<void>;
}): Promise<{ url: string; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async (page, sess) => {
		await ensureColabNotebookPage(page, options.url, { createIfMissing: true });
		if (sess.mcpBridge?.isInitialized) {
			try {
				const listRes = await sess.mcpBridge.callTool("get_cells", { includeOutputs: false }, 15_000);
				const listPayload = parseMcpToolPayload<{ cells?: McpNotebookCell[] }>(listRes);
				const existingCells = Array.isArray(listPayload.cells) ? listPayload.cells : [];
				const insertIndex = existingCells.length;
				const addRes = await sess.mcpBridge.callTool(
					"add_code_cell",
					{
						cellIndex: insertIndex,
						language: "python",
						code: options.code,
					},
					15_000,
				);
				const addPayload = parseMcpToolPayload<{ newCellId?: string }>(addRes);
				const cellId = addPayload.newCellId;
				if (cellId) {
					if (options.run === false) {
						return { url: page.url(), outputs: [] };
					}
					const waitBudget = Math.min(Math.max(options.waitMs ?? 45_000, 5_000), 180_000);
					const runRes = await runWithColabMcpDialogMonitor(
						page,
						() => sess.mcpBridge!.callTool("run_code_cell", { cellId }, waitBudget),
						options.onPoll,
					);
					const runPayload = parseMcpToolPayload<{ outputs?: unknown[] }>(runRes);
					const rawOutputs = Array.isArray(runPayload.outputs) ? runPayload.outputs : [];
					const outputs = await jupyterOutputsToColabOutputs(rawOutputs, insertIndex);
					return { url: page.url(), outputs };
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/Colab runtime blocked|Colab accelerator quota limit|MCP 'run_code_cell'.*timed out/i.test(msg)) {
					throw err;
				}
				// Transparent fallback to DOM automation if MCP cell execution hits a transient UI/socket glitch
			}
		}
		const priorOutputs = await scrapeColabCellOutputs(page);
		const priorCount = priorOutputs.length;

		// Reuse currently focused code cell if already empty (e.g. fresh #create=true notebook), otherwise click "+ Code"
		const needNewCell = await page.evaluate(() => {
			const doc = document as any;
			const focusedCell = doc.querySelector(".cell.code.focused, colab-cell.code.focused");
			if (!focusedCell) return true;
			const codeEl = focusedCell.querySelector(".monaco-editor .view-lines, .CodeMirror-code");
			const text = String(codeEl?.innerText ?? "")
				.replace(/\u00a0/g, " ")
				.trim();
			return text.length > 0;
		});
		if (needNewCell) {
			await page.evaluate(() => {
				const doc = document as any;
				const addBtn =
					doc.querySelector("#toolbar-add-code") ??
					Array.from(doc.querySelectorAll("button, md-text-button") as Iterable<any>).find(
						(el: any) => /^\+?\s*code$/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
					);
				if (addBtn && typeof addBtn.click === "function") addBtn.click();
			});
			await new Promise(r => setTimeout(r, 600));
		}

		// Focus the newly created focused cell's Monaco/CodeMirror editor (not a stale bottom cell)
		const focused = await page.evaluate(() => {
			const doc = document as any;
			const focusedCell = doc.querySelector(".cell.focused, colab-cell.focused");
			const scope = focusedCell ?? doc;
			const viewLines = Array.from(scope.querySelectorAll(".monaco-editor .view-lines") as Iterable<any>);
			const targetView = focusedCell ? viewLines[0] : viewLines[viewLines.length - 1];
			if (targetView && typeof targetView.click === "function") targetView.click();
			const areas = Array.from(scope.querySelectorAll(".monaco-editor textarea, .CodeMirror textarea") as Iterable<any>);
			const targetArea = focusedCell ? areas[0] : areas[areas.length - 1];
			if (targetArea && typeof targetArea.focus === "function") {
				targetArea.focus();
				return true;
			}
			return false;
		});
		if (!focused) {
			throw new Error("Could not focus a Colab code cell editor.");
		}
		await typeCodeIntoFocusedEditor(page, options.code);

		if (options.run !== false) {
			await runFocusedColabCell(page);
			const waitBudget = Math.min(Math.max(options.waitMs ?? 30_000, 2_000), 120_000);
			const deadline = Date.now() + waitBudget;
			await new Promise(r => setTimeout(r, 2_500));
			let sawRunning = false;
			while (Date.now() < deadline) {
				await dismissColabDialogsIfPresent(page);
				const blockingDialogs = await getVisibleColabDialogText(page);
				for (const dlg of blockingDialogs) {
					if (/too many (?:active )?sessions/i.test(dlg)) {
						throw new Error(
							`Colab runtime blocked: "${dlg.slice(0, 160)}". Run colab(action='manage_sessions', terminate_other=true) or colab(action='disconnect_runtime') and retry.`,
						);
					}
					if (/cannot currently connect to a gpu|usage limits/i.test(dlg)) {
						throw new Error(`Colab accelerator quota limit: "${dlg.slice(0, 200)}".`);
					}
				}
				if (options.onPoll) {
					await options.onPoll(page).catch(() => {});
				}
				const running = await isColabExecuting(page);
				if (running) sawRunning = true;
				const currentOutputs = await scrapeColabCellOutputs(page);
				if (options.expectedMarker) {
					if (currentOutputs.some(o => o.text.includes(options.expectedMarker!))) {
						break;
					}
					// If the newly added cell finished with a Python traceback, stop waiting early instead of timing out.
					if (
						!running &&
						currentOutputs.length > priorCount &&
						currentOutputs.slice(priorCount).some(o => /Traceback \(most recent call last\)|MessageError:|ValueError:/i.test(o.text))
					) {
						break;
					}
				} else if (
					!running &&
					(currentOutputs.length > priorCount || (sawRunning && Date.now() > deadline - waitBudget + 4_000))
				) {
					break;
				}
				await new Promise(r => setTimeout(r, 800));
			}
		}

		const outputs = await scrapeColabCellOutputs(page);
		return { url: page.url(), outputs };
	});
}

export async function runAllColabCells(options: {
	profileDir: string;
	url?: string;
	waitMs?: number;
}): Promise<{ url: string; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url);
		const clickedRunAll = await page.evaluate(() => {
			const doc = document as any;
			const btn = Array.from(doc.querySelectorAll("button, md-text-button, colab-toolbar-button") as Iterable<any>).find(
				(el: any) => /^run all$/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (btn && typeof btn.click === "function") {
				btn.click();
				return true;
			}
			return false;
		});
		if (!clickedRunAll) {
			await page.keyboard.down("Control");
			await page.keyboard.press("F9");
			await page.keyboard.up("Control");
		}
		const waitBudget = Math.min(Math.max(options.waitMs ?? 15_000, 2_000), 180_000);
		const deadline = Date.now() + waitBudget;
		await new Promise(r => setTimeout(r, 2_000));
		while (Date.now() < deadline) {
			await dismissColabDialogsIfPresent(page);
			const running = await isColabExecuting(page);
			if (!running) break;
			await new Promise(r => setTimeout(r, 800));
		}
		const outputs = await scrapeColabCellOutputs(page);
		return { url: page.url(), outputs };
	});
}

export async function getColabOutputs(options: {
	profileDir: string;
	url?: string;
}): Promise<{ url: string; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async (page, sess) => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		if (sess.mcpBridge?.isInitialized) {
			try {
				const listRes = await sess.mcpBridge.callTool("get_cells", { includeOutputs: true }, 15_000);
				const payload = parseMcpToolPayload<{ cells?: McpNotebookCell[] }>(listRes);
				const cells = Array.isArray(payload.cells) ? payload.cells : [];
				const outputs: ColabCellOutput[] = [];
				for (let idx = 0; idx < cells.length; idx++) {
					const raw = Array.isArray(cells[idx]?.outputs) ? cells[idx]!.outputs! : [];
					if (raw.length > 0) {
						outputs.push(...(await jupyterOutputsToColabOutputs(raw, idx)));
					}
				}
				return { url: page.url(), outputs };
			} catch {
				// Fall back to DOM scraping
			}
		}
		const outputs = await scrapeColabCellOutputs(page);
		return { url: page.url(), outputs };
	});
}

export function createLocalColabNotebook(options: {
	filePath: string;
	cells: Array<{ type?: "code" | "markdown"; source: string }>;
	accelerator?: ColabAccelerator;
}): { filePath: string; cellCount: number } {
	const dir = path.dirname(options.filePath);
	fs.mkdirSync(dir, { recursive: true });
	const nb = {
		nbformat: 4,
		nbformat_minor: 5,
		metadata: {
			colab: {
				provenance: [],
				...(options.accelerator && options.accelerator !== "cpu"
					? { gpuType: options.accelerator.toUpperCase() }
					: {}),
			},
			kernelspec: { name: "python3", display_name: "Python 3" },
			language_info: { name: "python" },
			...(options.accelerator && options.accelerator !== "cpu"
				? { accelerator: options.accelerator === "tpu" ? "TPU" : "GPU" }
				: {}),
		},
		cells: options.cells.map(c => ({
			cell_type: c.type === "markdown" ? "markdown" : "code",
			metadata: {},
			source: c.source.split("\n").map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line)),
			...(c.type === "markdown" ? {} : { execution_count: null, outputs: [] }),
		})),
	};
	fs.writeFileSync(options.filePath, `${JSON.stringify(nb, null, 2)}\n`, "utf8");
	return { filePath: options.filePath, cellCount: nb.cells.length };
}

export function setColabKeepAlive(profileDir: string, enabled: boolean): { keepAlive: boolean; activeSession: boolean } {
	const sess = warmColabSessions.get(profileDir);
	if (!sess) return { keepAlive: enabled, activeSession: false };
	sess.keepAlive = enabled;
	scheduleColabIdleClose(profileDir, sess);
	return { keepAlive: enabled, activeSession: true };
}

export async function getColabRuntimeStats(options: {
	profileDir: string;
	url?: string;
}): Promise<ColabRuntimeStats> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		const executing = await isColabExecuting(page);
		const info = await page.evaluate(() => {
			const doc = document as any;
			const btn = doc.querySelector("colab-connect-button");
			const statusText = String(btn?.innerText ?? btn?.shadowRoot?.innerText ?? "").replace(/\s+/g, " ").trim();
			const cellCount = doc.querySelectorAll(".cell, colab-cell").length;
			const connected = Boolean(statusText && !/^connect$/i.test(statusText));
			return { statusText: statusText || "Disconnected", cellCount, connected };
		});
		const sess = warmColabSessions.get(options.profileDir);
		return {
			url: page.url(),
			connected: info.connected,
			executing,
			keepAlive: Boolean(sess?.keepAlive),
			statusText: info.statusText,
			cellCount: info.cellCount,
		};
	});
}

export async function interruptColabExecution(options: {
	profileDir: string;
	url?: string;
}): Promise<{ interrupted: boolean; message: string }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
		if (runtimePos) {
			await page.mouse.click(runtimePos.x, runtimePos.y);
			await new Promise(r => setTimeout(r, 400));
			const intPos = await findCenterMatching(page, '[role="menuitem"], div, span, button', "^interrupt execution");
			if (intPos) {
				await page.mouse.click(intPos.x, intPos.y);
				await new Promise(r => setTimeout(r, 500));
				return { interrupted: true, message: "Sent Interrupt execution to Colab runtime." };
			}
			await page.keyboard.press("Escape");
		}
		// Fallback shortcut: Ctrl+M then I
		await page.keyboard.down("Control");
		await page.keyboard.press("m");
		await page.keyboard.up("Control");
		await page.keyboard.press("i");
		return { interrupted: true, message: "Sent Ctrl+M I interrupt shortcut to Colab runtime." };
	});
}

export async function restartColabRuntime(options: {
	profileDir: string;
	url?: string;
}): Promise<{ restarted: boolean; message: string }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
		if (!runtimePos) {
			return { restarted: false, message: "Could not locate 'Runtime' menu." };
		}
		await page.mouse.click(runtimePos.x, runtimePos.y);
		await new Promise(r => setTimeout(r, 450));
		const restartPos = await findCenterMatching(
			page,
			'[role="menuitem"], div, span, button',
			"^restart session($|\\s+ctrl)",
		);
		if (!restartPos) {
			await page.keyboard.press("Escape");
			return { restarted: false, message: "Could not locate 'Restart session' menu item (runtime may not be connected)." };
		}
		await page.mouse.click(restartPos.x, restartPos.y);
		await new Promise(r => setTimeout(r, 600));
		const yesPos = await findCenterMatching(page, "button, md-text-button, md-filled-button", "^(yes|ok|restart)$");
		if (yesPos) {
			await page.mouse.click(yesPos.x, yesPos.y);
		}
		await new Promise(r => setTimeout(r, 1_500));
		return { restarted: true, message: "Restarted Colab runtime session." };
	});
}

export async function disconnectColabRuntime(options: {
	profileDir: string;
	url?: string;
}): Promise<{ disconnected: boolean; message: string }> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url);
		let executed = false;
		const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
		if (runtimePos) {
			await page.mouse.click(runtimePos.x, runtimePos.y);
			await new Promise(r => setTimeout(r, 450));
			const discPos = await findCenterMatching(
				page,
				'[role="menuitem"], div, span, button',
				"^disconnect and delete runtime",
			);
			if (discPos) {
				await page.mouse.click(discPos.x, discPos.y);
				executed = true;
			} else {
				await page.keyboard.press("Escape").catch(() => {});
			}
		}
		if (!executed) {
			const pal = await openCommandPaletteOnPage(page, "Disconnect and delete runtime", true);
			executed = pal.executed;
		}
		await new Promise(r => setTimeout(r, 600));
		const yesPos = await findCenterMatching(page, "button, md-text-button, md-filled-button, mwc-button", "^(yes|ok|delete)$");
		if (yesPos) {
			await page.mouse.click(yesPos.x, yesPos.y);
			await new Promise(r => setTimeout(r, 1_000));
		}
		return {
			disconnected: executed,
			message: executed
				? "Disconnected and deleted active Colab runtime."
				: "Could not locate 'Disconnect and delete runtime' command (runtime may already be disconnected).",
		};
	});
}

export async function manageColabSessions(options: {
	profileDir: string;
	url?: string;
	terminateOther?: boolean;
	terminateAll?: boolean;
}): Promise<{ url: string; sessionsFound: number; terminated: number; dialogText: string }> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url, { createIfMissing: true });
		let opened = false;
		// 1) If "Too many sessions" dialog already exposes a "Manage sessions" button, click it.
		const modalBtn = await findCenterMatching(
			page,
			"button, md-text-button, md-filled-button, mwc-button",
			"^manage sessions$",
		);
		if (modalBtn) {
			await page.mouse.click(modalBtn.x, modalBtn.y);
			opened = true;
		}
		// 2) Primary: Runtime -> Manage sessions menu
		if (!opened) {
			const runtimePos = await findCenterMatching(page, "div, button, span", "^Runtime$");
			if (runtimePos) {
				await page.mouse.click(runtimePos.x, runtimePos.y);
				await new Promise(r => setTimeout(r, 450));
				const itemPos = await findCenterMatching(page, '[role="menuitem"], div, span, button', "^manage sessions$");
				if (itemPos) {
					await page.mouse.click(itemPos.x, itemPos.y);
					opened = true;
				} else {
					await page.keyboard.press("Escape").catch(() => {});
				}
			}
		}
		// 3) Fallback: Command Palette
		if (!opened) {
			const pal = await openCommandPaletteOnPage(page, "Manage sessions", true);
			opened = pal.executed;
		}
		if (!opened) {
			throw new Error("Could not open 'Manage sessions' dialog in Colab.");
		}
		await new Promise(r => setTimeout(r, 1_500));

		const readDialog = async (): Promise<{ text: string; terminateTargets: Array<{ x: number; y: number; rowText: string }> }> =>
			page.evaluate(() => {
				const deepText = (el: any, depth = 0): string => {
					if (!el || depth > 10) return "";
					let txt = String(el.innerText ?? el.textContent ?? "");
					if (el.shadowRoot) {
						for (const child of Array.from(el.shadowRoot.children as Iterable<any>)) {
							txt += ` ${deepText(child, depth + 1)}`;
						}
					}
					return txt.replace(/\s+/g, " ").trim();
				};
				const targets: Array<{ x: number; y: number; rowText: string }> = [];
				let dlgText = "";
				const visit = (root: any, depth = 0): void => {
					if (!root?.querySelectorAll || depth > 10) return;
					for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
						const tag = String(el.tagName || "").toLowerCase();
						const r = el.getBoundingClientRect?.();
						if (r && r.width > 0 && r.height > 0) {
							if (tag.includes("dialog") || el.getAttribute?.("role") === "dialog") {
								const txt = deepText(el);
								if (/active sessions|manage sessions|terminate/i.test(txt)) {
									dlgText = txt.slice(0, 1200);
								}
							}
							if (/button|icon-button/.test(tag) || el.getAttribute?.("role") === "button") {
								const bTxt = deepText(el);
								const aria = String(el.getAttribute?.("aria-label") ?? "").trim();
								if (/^terminate$/i.test(bTxt) || /\bterminate\b/i.test(aria)) {
									const row = el.closest?.("tr, li, .session-row, div") ?? el.parentElement;
									targets.push({
										x: r.x + r.width / 2,
										y: r.y + r.height / 2,
										rowText: deepText(row).slice(0, 120),
									});
								}
							}
						}
						if (el.shadowRoot) visit(el.shadowRoot, depth + 1);
					}
				};
				visit(document);
				return { text: dlgText, terminateTargets: targets };
			});

		const initial = await readDialog();
		const sessionsFound = initial.terminateTargets.length;
		let terminated = 0;

		if (options.terminateAll || options.terminateOther) {
			for (let pass = 0; pass < 12; pass++) {
				const cur = await readDialog();
				const next = cur.terminateTargets.find(t =>
					options.terminateAll ? true : !/\bcurrent\b/i.test(t.rowText),
				);
				if (!next) break;
				await page.mouse.click(next.x, next.y);
				terminated++;
				await new Promise(r => setTimeout(r, 700));
				const yesPos = await findCenterMatching(page, "button, md-text-button, md-filled-button, mwc-button", "^(yes|ok|terminate)$");
				if (yesPos) {
					await page.mouse.click(yesPos.x, yesPos.y);
					await new Promise(r => setTimeout(r, 600));
				}
			}
		}

		const closeBtn = await findCenterMatching(page, "button, md-text-button, mwc-button", "^close$");
		if (closeBtn) {
			await page.mouse.click(closeBtn.x, closeBtn.y).catch(() => {});
		} else {
			await page.keyboard.press("Escape").catch(() => {});
		}
		await new Promise(r => setTimeout(r, 400));
		return {
			url: page.url(),
			sessionsFound,
			terminated,
			dialogText: initial.text,
		};
	});
}

export async function listColabCells(options: {
	profileDir: string;
	url?: string;
}): Promise<{ url: string; cells: ColabCellSummary[] }> {
	return withColabPage(options.profileDir, async (page, sess) => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		if (sess.mcpBridge?.isInitialized) {
			try {
				const res = await sess.mcpBridge.callTool("get_cells", { includeOutputs: true }, 15_000);
				const payload = parseMcpToolPayload<{ cells?: McpNotebookCell[] }>(res);
				const rawCells = Array.isArray(payload.cells) ? payload.cells : [];
				const cells: ColabCellSummary[] = rawCells.map((cell, index) => ({
					index,
					type: cell.cell_type === "markdown" ? "markdown" : "code",
					preview: joinMcpCellSource(cell.source).replace(/\s+/g, " ").trim().slice(0, 160),
					hasOutput: Array.isArray(cell.outputs) && cell.outputs.length > 0,
				}));
				return { url: page.url(), cells };
			} catch {
				// Fall back to DOM cell listing
			}
		}
		const cells: ColabCellSummary[] = await page.evaluate(() => {
			const doc = document as any;
			const nodes = Array.from(doc.querySelectorAll(".cell, colab-cell") as Iterable<any>);
			return nodes.map((cell: any, index: number) => {
				const cls = String(cell.className ?? "");
				const type: "code" | "markdown" = /\btext\b|\bmarkdown\b/i.test(cls) ? "markdown" : "code";
				const preview = String(cell.innerText ?? "")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 160);
				const hasOutput = Boolean(
					cell.querySelector(".output_area, .output_wrapper, colab-output, iframe[src*='outputframe']"),
				);
				return { index, type, preview, hasOutput };
			});
		});
		return { url: page.url(), cells };
	});
}

async function typeCodeIntoFocusedEditor(page: Page, code: string): Promise<void> {
	await page.keyboard.down("Control");
	await page.keyboard.press("a");
	await page.keyboard.up("Control");
	await page.keyboard.press("Backspace");
	const normalized = code.replace(/\r\n/g, "\n");
	// Use execCommand('insertText') first so Monaco/CodeMirror inserts raw code atomically
	// without auto-closing quotes/braces or auto-indent mangling multiline Python.
	const inserted = await page
		.evaluate((text: string) => {
			const doc = document as any;
			return Boolean(doc.execCommand?.("insertText", false, text));
		}, normalized)
		.catch(() => false);
	if (!inserted) {
		const lines = normalized.split("\n");
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]!.length > 0) {
				await page.keyboard.sendCharacter(lines[i]!);
			}
			if (i < lines.length - 1) {
				await page.keyboard.press("Enter");
			}
		}
	}
}

export async function editColabCell(options: {
	profileDir: string;
	cellIndex: number;
	code: string;
	run?: boolean;
	url?: string;
	waitMs?: number;
	onPoll?: (page: Page) => Promise<void>;
}): Promise<{ url: string; cellIndex: number; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async (page, sess) => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		if (sess.mcpBridge?.isInitialized) {
			const listRes = await sess.mcpBridge.callTool("get_cells", { includeOutputs: false }, 15_000);
			const listPayload = parseMcpToolPayload<{ cells?: McpNotebookCell[] }>(listRes);
			const cells = Array.isArray(listPayload.cells) ? listPayload.cells : [];
			const targetCellId = cells[options.cellIndex]?.id;
			if (!targetCellId) {
				throw new Error(`Cell index ${options.cellIndex} was not found in the active Colab notebook.`);
			}
			await sess.mcpBridge.callTool("update_cell", { cellId: targetCellId, content: options.code }, 15_000);
			if (options.run === false) {
				return { url: page.url(), cellIndex: options.cellIndex, outputs: [] };
			}
			const waitBudget = Math.min(Math.max(options.waitMs ?? 45_000, 5_000), 180_000);
			const runRes = await runWithColabMcpDialogMonitor(
				page,
				() => sess.mcpBridge!.callTool("run_code_cell", { cellId: targetCellId }, waitBudget),
				options.onPoll,
			);
			const runPayload = parseMcpToolPayload<{ outputs?: unknown[] }>(runRes);
			const rawOutputs = Array.isArray(runPayload.outputs) ? runPayload.outputs : [];
			const outputs = await jupyterOutputsToColabOutputs(rawOutputs, options.cellIndex);
			return { url: page.url(), cellIndex: options.cellIndex, outputs };
		}
		const targetPos = await page.evaluate((idx: number) => {
			const doc = document as any;
			const cells = Array.from(doc.querySelectorAll(".cell, colab-cell") as Iterable<any>);
			const cell = cells[idx];
			if (!cell) return null;
			cell.scrollIntoView?.({ block: "center" });
			const editor = cell.querySelector(".monaco-editor .view-lines, .CodeMirror, .monaco-editor") ?? cell;
			const r = editor.getBoundingClientRect?.();
			return r && r.width > 0 ? { x: r.x + Math.min(r.width / 2, 120), y: r.y + Math.min(r.height / 2, 24) } : null;
		}, options.cellIndex);
		if (!targetPos) {
			throw new Error(`Cell index ${options.cellIndex} was not found in the active Colab notebook.`);
		}
		await page.mouse.click(targetPos.x, targetPos.y);
		await new Promise(r => setTimeout(r, 350));
		await typeCodeIntoFocusedEditor(page, options.code);

		if (options.run !== false) {
			await runFocusedColabCell(page);
			const waitBudget = Math.min(Math.max(options.waitMs ?? 30_000, 2_000), 120_000);
			const deadline = Date.now() + waitBudget;
			await new Promise(r => setTimeout(r, 2_500));
			while (Date.now() < deadline) {
				await dismissColabDialogsIfPresent(page);
				const blockingDialogs = await getVisibleColabDialogText(page);
				for (const dlg of blockingDialogs) {
					if (/too many (?:active )?sessions/i.test(dlg)) {
						throw new Error(
							`Colab runtime blocked: "${dlg.slice(0, 160)}". Run colab(action='manage_sessions', terminate_other=true) or colab(action='disconnect_runtime') and retry.`,
						);
					}
					if (/cannot currently connect to a gpu|usage limits/i.test(dlg)) {
						throw new Error(`Colab accelerator quota limit: "${dlg.slice(0, 200)}".`);
					}
				}
				if (options.onPoll) {
					await options.onPoll(page).catch(() => {});
				}
				const running = await isColabExecuting(page);
				if (!running) break;
				await new Promise(r => setTimeout(r, 800));
			}
		}
		const outputs = await scrapeColabCellOutputs(page);
		return { url: page.url(), cellIndex: options.cellIndex, outputs };
	});
}

export async function deleteColabCell(options: {
	profileDir: string;
	cellIndex: number;
	url?: string;
}): Promise<{ deleted: boolean; remainingCells: number }> {
	return withColabPage(options.profileDir, async (page, sess) => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		if (sess.mcpBridge?.isInitialized) {
			const listRes = await sess.mcpBridge.callTool("get_cells", { includeOutputs: false }, 15_000);
			const listPayload = parseMcpToolPayload<{ cells?: McpNotebookCell[] }>(listRes);
			const cells = Array.isArray(listPayload.cells) ? listPayload.cells : [];
			const targetCellId = cells[options.cellIndex]?.id;
			if (!targetCellId) {
				throw new Error(`Cell index ${options.cellIndex} was not found in the active Colab notebook.`);
			}
			await sess.mcpBridge.callTool("delete_cell", { cellId: targetCellId }, 15_000);
			return { deleted: true, remainingCells: Math.max(0, cells.length - 1) };
		}
		const cellPos = await page.evaluate((idx: number) => {
			const doc = document as any;
			const cells = Array.from(doc.querySelectorAll(".cell, colab-cell") as Iterable<any>);
			const cell = cells[idx];
			if (!cell) return null;
			cell.scrollIntoView?.({ block: "center" });
			const r = cell.getBoundingClientRect?.();
			return r && r.width > 0 ? { x: r.x + 80, y: r.y + 18 } : null;
		}, options.cellIndex);
		if (!cellPos) {
			throw new Error(`Cell index ${options.cellIndex} was not found in the active Colab notebook.`);
		}
		await page.mouse.click(cellPos.x, cellPos.y);
		await new Promise(r => setTimeout(r, 300));
		await page.keyboard.down("Control");
		await page.keyboard.press("m");
		await page.keyboard.up("Control");
		await page.keyboard.press("d");
		await new Promise(r => setTimeout(r, 500));
		const remainingCells = await page.evaluate(() => (document as any).querySelectorAll(".cell, colab-cell").length);
		return { deleted: true, remainingCells };
	});
}

export async function clearColabOutputs(options: {
	profileDir: string;
	url?: string;
}): Promise<{ cleared: boolean }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		const editPos = await findCenterMatching(page, "div, button, span", "^Edit$");
		if (editPos) {
			await page.mouse.click(editPos.x, editPos.y);
			await new Promise(r => setTimeout(r, 450));
			const clearPos = await findCenterMatching(page, '[role="menuitem"], div, span, button', "^clear all outputs$");
			if (clearPos) {
				await page.mouse.click(clearPos.x, clearPos.y);
				await new Promise(r => setTimeout(r, 500));
				return { cleared: true };
			}
			await page.keyboard.press("Escape");
		}
		return { cleared: false };
	});
}

export async function runColabShell(options: {
	profileDir: string;
	command: string;
	url?: string;
	waitMs?: number;
}): Promise<{ url: string; exitCode: number; stdout: string; stderr: string }> {
	const token = `SH_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
	const cmdB64 = Buffer.from(options.command, "utf8").toString("base64");
	const pyCode = [
		"import base64, json, subprocess",
		`__cmd = base64.b64decode(${JSON.stringify(cmdB64)}).decode("utf-8")`,
		`__p = subprocess.run(__cmd, shell=True, capture_output=True, text=True)`,
		`print(${JSON.stringify(`__AERY_${token}_START__`)} + json.dumps({"rc": __p.returncode, "out": __p.stdout[-8000:], "err": __p.stderr[-4000:]}) + ${JSON.stringify(`__AERY_${token}_END__`)})`,
	].join("\n");

	const startTag = `__AERY_${token}_START__`;
	const endTag = `__AERY_${token}_END__`;
	const res = await addAndRunColabCell({
		profileDir: options.profileDir,
		code: pyCode,
		run: true,
		...(options.url ? { url: options.url } : {}),
		waitMs: options.waitMs ?? 45_000,
		expectedMarker: endTag,
	});
	for (let i = res.outputs.length - 1; i >= 0; i--) {
		const txt = res.outputs[i]!.text;
		const s = txt.indexOf(startTag);
		const e = txt.indexOf(endTag);
		if (s !== -1 && e !== -1 && e > s) {
			try {
				const parsed = JSON.parse(txt.slice(s + startTag.length, e)) as {
					rc: number;
					out: string;
					err: string;
				};
				return { url: res.url, exitCode: parsed.rc, stdout: parsed.out, stderr: parsed.err };
			} catch {}
		}
	}
	const lastOut = res.outputs[res.outputs.length - 1]?.text?.slice(0, 300) ?? "(no cell output)";
	throw new Error(
		`Colab shell command did not produce expected output marker ${endTag} (${res.url}). ` +
			`Captured ${res.outputs.length} output block(s); latest=${JSON.stringify(lastOut)}`,
	);
}

async function waitForDownloadedFile(dir: string, timeoutMs = 45_000): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const entries = fs.readdirSync(dir).filter(f => !f.endsWith(".crdownload") && !f.startsWith("."));
		if (entries.length > 0) {
			const full = path.join(dir, entries[0]!);
			const stat = fs.statSync(full);
			if (stat.size > 0) {
				await new Promise(r => setTimeout(r, 400));
				return full;
			}
		}
		await new Promise(r => setTimeout(r, 400));
	}
	throw new Error(`Timed out waiting for Colab file download after ${Math.round(timeoutMs / 1000)}s.`);
}

export const COLAB_INLINE_UPLOAD_BYTES = 256 * 1024;
export const COLAB_CHUNKED_UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const COLAB_INLINE_DOWNLOAD_BYTES = 4096;
export const COLAB_CHUNKED_DOWNLOAD_SLICE_BYTES = 4000;
export const COLAB_CHUNKED_DOWNLOAD_MAX_BYTES = 128 * 1024;

export function splitBufferIntoBase64Chunks(buf: Buffer, chunkBytes: number): string[] {
	if (chunkBytes <= 0) throw new Error("chunkBytes must be > 0");
	if (buf.length === 0) return [""];
	const chunks: string[] = [];
	for (let offset = 0; offset < buf.length; offset += chunkBytes) {
		chunks.push(buf.subarray(offset, offset + chunkBytes).toString("base64"));
	}
	return chunks;
}

export async function uploadColabFile(options: {
	profileDir: string;
	localPath: string;
	remotePath?: string;
	url?: string;
}): Promise<{ remotePath: string; bytes: number; method: "base64" | "chunked_base64" | "file_chooser" }> {
	if (!fs.existsSync(options.localPath)) {
		throw new Error(`Local file not found: ${options.localPath}`);
	}
	const stat = fs.statSync(options.localPath);
	const remotePath = options.remotePath?.trim() || `/content/${path.basename(options.localPath)}`;

	// Small files (<= 256 KB): single-shot base64 write via runColabShell.
	if (stat.size <= COLAB_INLINE_UPLOAD_BYTES) {
		const raw = fs.readFileSync(options.localPath);
		const b64 = raw.toString("base64");
		const expectedSha = crypto.createHash("sha256").update(raw).digest("hex");
		const pySource = [
			"import base64, hashlib, os",
			`p = ${JSON.stringify(remotePath)}`,
			'os.makedirs(os.path.dirname(p) or ".", exist_ok=True)',
			`data = base64.b64decode(${JSON.stringify(b64)})`,
			'open(p, "wb").write(data)',
			'print(f"{len(data)} {hashlib.sha256(data).hexdigest()}")',
		].join("\n");
		const pyB64 = Buffer.from(pySource, "utf8").toString("base64");
		const res = await runColabShell({
			profileDir: options.profileDir,
			command: `python3 -c "$(printf %s ${shellSingleQuote(pyB64)} | base64 -d)"`,
			...(options.url ? { url: options.url } : {}),
			waitMs: 55_000,
		});
		if (res.exitCode !== 0 || !res.stdout.includes(expectedSha)) {
			throw new Error(`Colab upload verification failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`);
		}
		return { remotePath, bytes: stat.size, method: "base64" };
	}

	// Medium files (256 KB .. 4 MB): chunked base64 append with SHA-256 verification.
	if (stat.size <= COLAB_CHUNKED_UPLOAD_MAX_BYTES) {
		const raw = fs.readFileSync(options.localPath);
		const expectedSha = crypto.createHash("sha256").update(raw).digest("hex");
		const chunks = splitBufferIntoBase64Chunks(raw, COLAB_INLINE_UPLOAD_BYTES);
		for (let i = 0; i < chunks.length; i++) {
			const mode = i === 0 ? "wb" : "ab";
			const pySource = [
				"import base64, os",
				`p = ${JSON.stringify(remotePath)}`,
				'os.makedirs(os.path.dirname(p) or ".", exist_ok=True)',
				`open(p, ${JSON.stringify(mode)}).write(base64.b64decode(${JSON.stringify(chunks[i]!)}))`,
			].join("\n");
			const pyB64 = Buffer.from(pySource, "utf8").toString("base64");
			const chunkRes = await runColabShell({
				profileDir: options.profileDir,
				command: `python3 -c "$(printf %s ${shellSingleQuote(pyB64)} | base64 -d)"`,
				...(options.url ? { url: options.url } : {}),
				waitMs: 55_000,
			});
			if (chunkRes.exitCode !== 0) {
				throw new Error(
					`Colab chunked upload failed on chunk ${i + 1}/${chunks.length} (exit=${chunkRes.exitCode}): ${chunkRes.stderr || chunkRes.stdout}`,
				);
			}
		}
		const verifyPy = Buffer.from(
			`import hashlib, os; d=open(${JSON.stringify(remotePath)},"rb").read(); print(f"{len(d)} {hashlib.sha256(d).hexdigest()}")`,
			"utf8",
		).toString("base64");
		const verifyRes = await runColabShell({
			profileDir: options.profileDir,
			command: `python3 -c "$(printf %s ${shellSingleQuote(verifyPy)} | base64 -d)"`,
			...(options.url ? { url: options.url } : {}),
			waitMs: 30_000,
		});
		if (verifyRes.exitCode !== 0 || !verifyRes.stdout.includes(expectedSha)) {
			throw new Error(`Colab chunked upload SHA mismatch: expected ${expectedSha}, got ${verifyRes.stdout}`);
		}
		return { remotePath, bytes: stat.size, method: "chunked_base64" };
	}

	// Larger files (> 4 MB): use Colab's Files sidebar native upload via Puppeteer file chooser.
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await ensureColabNotebookPage(page, options.url);
		}
		const folderPos = await findCenterMatching(page, "button, md-icon-button, colab-left-pane-button", "^files$|folder");
		if (folderPos) {
			await page.mouse.click(folderPos.x, folderPos.y);
			await new Promise(r => setTimeout(r, 1_000));
		}
		const uploadPos = await findCenterMatching(
			page,
			"button, md-icon-button, [role='button']",
			"upload to session storage",
		);
		if (!uploadPos) {
			throw new Error("Could not locate 'Upload to session storage' button in Colab Files sidebar.");
		}
		const [chooser] = await Promise.all([
			page.waitForFileChooser({ timeout: 15_000 }),
			page.mouse.click(uploadPos.x, uploadPos.y),
		]);
		await chooser.accept([options.localPath]);
		await new Promise(r => setTimeout(r, 2_500));
		return { remotePath: `/content/${path.basename(options.localPath)}`, bytes: stat.size, method: "file_chooser" };
	});
}

export async function downloadColabFile(options: {
	profileDir: string;
	remotePath: string;
	localPath: string;
	url?: string;
	timeoutMs?: number;
}): Promise<{ remotePath: string; localPath: string; bytes: number }> {
	const metaPy = [
		"import base64, hashlib, json, os",
		`p = ${JSON.stringify(options.remotePath)}`,
		'raw = open(p, "rb").read()',
		'sz = len(raw)',
		'sha = hashlib.sha256(raw).hexdigest()',
		`inline = base64.b64encode(raw).decode("ascii") if sz <= ${COLAB_INLINE_DOWNLOAD_BYTES} else None`,
		'print(json.dumps({"size": sz, "sha256": sha, "inline": inline}))',
	].join("\n");
	const metaB64 = Buffer.from(metaPy, "utf8").toString("base64");
	const sizeCheck = await runColabShell({
		profileDir: options.profileDir,
		command: `python3 -c "$(printf %s ${shellSingleQuote(metaB64)} | base64 -d)"`,
		...(options.url ? { url: options.url } : {}),
		waitMs: 35_000,
	});
	if (sizeCheck.exitCode !== 0) {
		throw new Error(`Remote file unavailable on Colab (${options.remotePath}): ${sizeCheck.stderr || sizeCheck.stdout}`);
	}

	const meta = JSON.parse(sizeCheck.stdout.trim()) as { size: number; sha256: string; inline: string | null };
	if (typeof meta.inline === "string") {
		const buf = Buffer.from(meta.inline, "base64");
		const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
		if (actualSha !== meta.sha256) {
			throw new Error(`Download SHA-256 mismatch for ${options.remotePath}`);
		}
		fs.mkdirSync(path.dirname(options.localPath), { recursive: true });
		fs.writeFileSync(options.localPath, buf);
		return { remotePath: options.remotePath, localPath: options.localPath, bytes: buf.length };
	}

	// For > 4 KB files, try fast native CDP download first (~2s) and verify SHA-256;
	// fall back to deterministic 4000-byte chunked base64 (<= 128 KB) if CDP download fails.
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-dl-"));
	try {
		await withColabPage(options.profileDir, async page => {
			const cdp = await page.browser().target().createCDPSession();
			await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: tmpDir });
		});
		await addAndRunColabCell({
			profileDir: options.profileDir,
			code: `from google.colab import files\nfiles.download(${JSON.stringify(options.remotePath)})`,
			run: true,
			...(options.url ? { url: options.url } : {}),
			waitMs: 30_000,
		});
		const downloaded = await waitForDownloadedFile(tmpDir, Math.min(options.timeoutMs ?? 20_000, 25_000));
		const buf = fs.readFileSync(downloaded);
		const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
		if (actualSha === meta.sha256) {
			fs.mkdirSync(path.dirname(options.localPath), { recursive: true });
			fs.copyFileSync(downloaded, options.localPath);
			return { remotePath: options.remotePath, localPath: options.localPath, bytes: buf.length };
		}
	} catch (cdpErr) {
		if (meta.size > COLAB_CHUNKED_DOWNLOAD_MAX_BYTES) {
			throw cdpErr;
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}

	// Deterministic chunked base64 slices under cell output truncation cap for files <= 128 KB.
	const parts: Buffer[] = [];
	for (let offset = 0; offset < meta.size; offset += COLAB_CHUNKED_DOWNLOAD_SLICE_BYTES) {
		const slicePy = Buffer.from(
			`import base64\nwith open(${JSON.stringify(options.remotePath)},"rb") as f:\n    f.seek(${offset})\n    print(base64.b64encode(f.read(${COLAB_CHUNKED_DOWNLOAD_SLICE_BYTES})).decode("ascii"))`,
			"utf8",
		).toString("base64");
		const sliceRes = await runColabShell({
			profileDir: options.profileDir,
			command: `python3 -c "$(printf %s ${shellSingleQuote(slicePy)} | base64 -d)"`,
			...(options.url ? { url: options.url } : {}),
			waitMs: 35_000,
		});
		if (sliceRes.exitCode !== 0) {
			throw new Error(
				`Chunked download failed at offset ${offset} (${options.remotePath}): ${sliceRes.stderr || sliceRes.stdout}`,
			);
		}
		parts.push(Buffer.from(sliceRes.stdout.trim(), "base64"));
	}
	const combined = Buffer.concat(parts);
	const actualSha = crypto.createHash("sha256").update(combined).digest("hex");
	if (actualSha !== meta.sha256) {
		throw new Error(
			`Chunked download checksum mismatch for ${options.remotePath}: expected ${meta.sha256}, got ${actualSha}`,
		);
	}
	fs.mkdirSync(path.dirname(options.localPath), { recursive: true });
	fs.writeFileSync(options.localPath, combined);
	return { remotePath: options.remotePath, localPath: options.localPath, bytes: combined.length };
}

export async function uploadColabNotebook(options: {
	profileDir: string;
	localPath: string;
}): Promise<{ url: string; title: string }> {
	if (!fs.existsSync(options.localPath)) {
		throw new Error(`Notebook file not found: ${options.localPath}`);
	}
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, undefined, { createIfMissing: true });
		const filePos = await findCenterMatching(page, "div, button, span", "^File$");
		if (!filePos) throw new Error("Could not locate 'File' menu.");
		await page.mouse.click(filePos.x, filePos.y);
		await new Promise(r => setTimeout(r, 450));
		const uploadItem = await findCenterMatching(page, '[role="menuitem"], div, span, button', "^upload notebook$");
		if (!uploadItem) throw new Error("Could not locate 'Upload notebook' menu item.");
		await page.mouse.click(uploadItem.x, uploadItem.y);
		await new Promise(r => setTimeout(r, 900));
		const browsePos = await findCenterMatching(page, "button, md-filled-button, md-outlined-button, span", "^browse$");
		if (!browsePos) throw new Error("Could not locate 'Browse' button in Upload notebook dialog.");
		const [chooser] = await Promise.all([
			page.waitForFileChooser({ timeout: 15_000 }),
			page.mouse.click(browsePos.x, browsePos.y),
		]);
		await chooser.accept([options.localPath]);
		await new Promise(r => setTimeout(r, 4_000));
		await waitForColabNotebookLoaded(page);
		return {
			url: page.url(),
			title: (await page.title().catch(() => "")) || path.basename(options.localPath),
		};
	});
}

export async function downloadColabNotebook(options: {
	profileDir: string;
	localPath: string;
	url?: string;
	timeoutMs?: number;
}): Promise<{ localPath: string; bytes: number }> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-nb-"));
	try {
		return await withColabPage(options.profileDir, async page => {
			if (options.url?.trim()) {
				await ensureColabNotebookPage(page, options.url);
			}
			const cdp = await page.browser().target().createCDPSession();
			await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: tmpDir });
			const filePos = await findCenterMatching(page, "div, button, span", "^File$");
			if (!filePos) throw new Error("Could not locate 'File' menu.");
			await page.mouse.click(filePos.x, filePos.y);
			await new Promise(r => setTimeout(r, 450));
			const dlPos = await findCenterMatching(page, '[role="menuitem"], div, span', "^download");
			if (!dlPos) throw new Error("Could not locate 'Download' submenu.");
			await page.mouse.move(dlPos.x, dlPos.y);
			await new Promise(r => setTimeout(r, 500));
			const ipynbPos = await findCenterMatching(page, '[role="menuitem"], div, span', "download \\.ipynb");
			if (!ipynbPos) throw new Error("Could not locate 'Download .ipynb' item.");
			await page.mouse.click(ipynbPos.x, ipynbPos.y);
			const downloaded = await waitForDownloadedFile(tmpDir, options.timeoutMs ?? 30_000);
			fs.mkdirSync(path.dirname(options.localPath), { recursive: true });
			fs.copyFileSync(downloaded, options.localPath);
			const bytes = fs.statSync(options.localPath).size;
			return { localPath: options.localPath, bytes };
		});
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function openCommandPaletteOnPage(
	page: Page,
	query: string,
	execute: boolean,
): Promise<{ executed: boolean; matches: string[]; selected?: string }> {
	await page.keyboard.down("Control");
	await page.keyboard.down("Shift");
	await page.keyboard.press("P");
	await page.keyboard.up("Shift");
	await page.keyboard.up("Control");
	await new Promise(r => setTimeout(r, 600));

	if (query.trim()) {
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await page.keyboard.type(query.trim(), { delay: 18 });
		await new Promise(r => setTimeout(r, 500));
	}

	const matches: string[] = await page
		.evaluate(() => {
			const doc = document as any;
			const pal = doc.querySelector("colab-command-palette");
			if (!pal) return [];
			const raw = String(pal.innerText ?? "")
				.split("\n")
				.map((s: string) => s.trim())
				.filter((s: string) => s.length > 0 && !/^(Ctrl|Alt|Shift|Meta)\+/i.test(s));
			return raw.slice(0, 30);
		})
		.catch(() => []);

	if (execute && query.trim() && matches.length > 0) {
		await page.keyboard.press("Enter");
		await new Promise(r => setTimeout(r, 700));
		await dismissColabDialogsIfPresent(page);
		return { executed: true, matches, selected: matches[0] };
	}

	await page.keyboard.press("Escape");
	await new Promise(r => setTimeout(r, 250));
	return { executed: false, matches };
}

export async function runColabCommandPalette(options: {
	profileDir: string;
	query: string;
	execute?: boolean;
	url?: string;
}): Promise<{ url: string; executed: boolean; matches: string[]; selected?: string }> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url, { createIfMissing: true });
		const res = await openCommandPaletteOnPage(page, options.query, options.execute !== false);
		return { url: page.url(), ...res };
	});
}

async function readColabTerminalScreen(page: Page): Promise<{ open: boolean; text: string }> {
	return page
		.evaluate(() => {
			const queryDeep = (root: any, sel: string, depth = 0): any => {
				if (!root?.querySelector || depth > 10) return null;
				const direct = root.querySelector(sel);
				if (direct) return direct;
				for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
					if (el.shadowRoot) {
						const hit = queryDeep(el.shadowRoot, sel, depth + 1);
						if (hit) return hit;
					}
				}
				return null;
			};
			const container = queryDeep(document, ".colab-terminal, .terminal.xterm");
			if (!container) return { open: false, text: "" };
			const rows =
				container.querySelector(".xterm-rows") ?? container.querySelector(".xterm-accessibility-tree") ?? container;
			const raw = String(rows.innerText ?? "")
				.replace(/\u00a0/g, " ")
				.split("\n")
				.map((line: string) => line.replace(/\s+$/, ""))
				.join("\n")
				.trim();
			return { open: true, text: raw };
		})
		.catch(() => ({ open: false, text: "" }));
}

async function focusColabTerminal(page: Page): Promise<boolean> {
	const pos = await page.evaluate(() => {
		const queryDeep = (root: any, sel: string, depth = 0): any => {
			if (!root?.querySelector || depth > 10) return null;
			const direct = root.querySelector(sel);
			if (direct) return direct;
			for (const el of Array.from(root.querySelectorAll("*") as Iterable<any>)) {
				if (el.shadowRoot) {
					const hit = queryDeep(el.shadowRoot, sel, depth + 1);
					if (hit) return hit;
				}
			}
			return null;
		};
		const ta = queryDeep(
			document,
			".colab-terminal textarea.xterm-helper-textarea, .terminal.xterm textarea.xterm-helper-textarea",
		);
		ta?.focus?.();
		const screen = queryDeep(document, ".colab-terminal .xterm-screen, .terminal.xterm .xterm-screen");
		if (!screen) return null;
		const r = screen.getBoundingClientRect?.();
		return r && r.width > 0 && r.height > 0 ? { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 120) } : null;
	});
	if (pos) {
		await page.mouse.click(pos.x, pos.y);
		await new Promise(r => setTimeout(r, 200));
		return true;
	}
	return false;
}

async function sendColabTerminalKey(page: Page, keySpec: string): Promise<void> {
	const trimmed = keySpec.trim();
	const ctrlMatch = trimmed.match(/^ctrl\+([a-z])$/i);
	if (ctrlMatch) {
		await page.keyboard.down("Control");
		await page.keyboard.press(ctrlMatch[1]!.toLowerCase() as any);
		await page.keyboard.up("Control");
		return;
	}
	await page.keyboard.press(trimmed as any);
}

async function typeIntoColabTerminal(page: Page, text: string): Promise<void> {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.length > 0) {
			await page.keyboard.type(lines[i]!, { delay: 5 });
		}
		if (i < lines.length - 1) {
			await page.keyboard.press("Enter");
		}
	}
}

export async function runColabTerminal(options: {
	profileDir: string;
	command?: string;
	keys?: string[];
	raw?: boolean;
	url?: string;
	waitMs?: number;
}): Promise<{
	url: string;
	open: boolean;
	completed: boolean;
	exitCode?: number;
	output: string;
	screen: string;
}> {
	return withColabPage(options.profileDir, async page => {
		await ensureColabNotebookPage(page, options.url, { createIfMissing: true });

		// Ensure the Colab Pro native terminal drawer is open
		let state = await readColabTerminalScreen(page);
		if (!state.open) {
			const termBtnPos = await findCenterMatching(page, "md-text-button", "(?:^|\\n)terminal$");
			if (termBtnPos) {
				await page.mouse.click(termBtnPos.x, termBtnPos.y);
				await new Promise(r => setTimeout(r, 1_500));
				state = await readColabTerminalScreen(page);
			}
			if (!state.open) {
				const pal = await openCommandPaletteOnPage(page, "Show terminal", true);
				if (!pal.executed) {
					throw new Error(
						"Could not open Colab Terminal ('Show terminal' requires Colab Pro / connected runtime).",
					);
				}
			}
		}

		// Wait for the PTY shell prompt to appear (cold GPU VM connection can take 10-25s)
		const bootDeadline = Date.now() + Math.max(options.waitMs ?? 35_000, 30_000);
		while (Date.now() < bootDeadline) {
			await dismissColabDialogsIfPresent(page);
			state = await readColabTerminalScreen(page);
			if (state.open && (/\/content#|[#$]\s*$/m.test(state.text) || state.text.length > 40)) {
				await new Promise(r => setTimeout(r, 500));
				state = await readColabTerminalScreen(page);
				break;
			}
			await new Promise(r => setTimeout(r, 700));
		}
		if (!state.open) {
			throw new Error("Colab Terminal did not open.");
		}

		await focusColabTerminal(page);

		// Send any explicit interactive keystrokes (e.g. ["Ctrl+C"], ["Tab"], ["Enter"])
		if (options.keys && options.keys.length > 0) {
			for (const k of options.keys) {
				await sendColabTerminalKey(page, k);
				await new Promise(r => setTimeout(r, 150));
			}
			await new Promise(r => setTimeout(r, 800));
			const afterKeys = await readColabTerminalScreen(page);
			return {
				url: page.url(),
				open: afterKeys.open,
				completed: true,
				output: afterKeys.text,
				screen: afterKeys.text,
			};
		}

		// Read-only / open-only mode
		if (!options.command?.trim()) {
			return {
				url: page.url(),
				open: state.open,
				completed: true,
				output: state.text,
				screen: state.text,
			};
		}

		const cmd = options.command.replace(/\r\n/g, "\n").trim();
		const waitBudget = Math.min(Math.max(options.waitMs ?? 20_000, 1_500), 120_000);

		// Raw interactive mode (for TUI/CLI apps like agy, tmux, htop, or answering prompts)
		if (options.raw) {
			await typeIntoColabTerminal(page, cmd);
			await page.keyboard.press("Enter");
			await new Promise(r => setTimeout(r, Math.min(waitBudget, 5_000)));
			const afterRaw = await readColabTerminalScreen(page);
			return {
				url: page.url(),
				open: afterRaw.open,
				completed: true,
				output: afterRaw.text,
				screen: afterRaw.text,
			};
		}

		// Deterministic command execution with short 4-char markers on their own lines (never wraps in narrow drawer)
		const tok = Math.random().toString(36).slice(2, 6);
		const startMark = `@@S${tok}@@`;
		const endPrefix = `@@E${tok}:`;
		const wrapped = `printf '\\n${startMark}\\n'; ${cmd}; printf '\\n${endPrefix}%d@@\\n' $?`;
		await typeIntoColabTerminal(page, wrapped);
		await page.keyboard.press("Enter");

		const endRe = new RegExp(`^${endPrefix}(\\d+)@@$`, "m");
		const startRe = new RegExp(`^${startMark}$`, "m");
		const deadline = Date.now() + waitBudget;
		let latest = state.text;
		let exitCode: number | undefined;
		let completed = false;
		while (Date.now() < deadline) {
			await new Promise(r => setTimeout(r, 500));
			const cur = await readColabTerminalScreen(page);
			latest = cur.text;
			const m = latest.match(endRe);
			if (m) {
				exitCode = Number(m[1]);
				completed = true;
				break;
			}
		}

		let output = latest;
		const endMatch = latest.match(endRe);
		const endIdx = endMatch?.index;
		if (endIdx !== undefined) {
			const beforeEnd = latest.slice(0, endIdx);
			let startEnd = -1;
			let mStart: RegExpExecArray | null;
			const startGlobalRe = new RegExp(`^${startMark}$`, "gm");
			while ((mStart = startGlobalRe.exec(beforeEnd)) !== null) {
				startEnd = mStart.index + mStart[0].length;
			}
			if (startEnd !== -1) {
				output = beforeEnd.slice(startEnd).trim();
			} else {
				// fallback if start line scrolled out
				output = beforeEnd.trim();
			}
		} else {
			void startRe;
		}
		return {
			url: page.url(),
			open: true,
			completed,
			...(exitCode !== undefined ? { exitCode } : {}),
			output,
			screen: latest,
		};
	});
}

// ============================================================================
// Colab Pro + 5TB Google Drive Remote Workspace
// ============================================================================

export const DEFAULT_COLAB_SYNC_EXCLUDES = [
	".git",
	"node_modules",
	".venv",
	"__pycache__",
	"dist",
	".next",
	"target",
] as const;

export const COLAB_DEFAULT_DRIVE_MOUNT = "/content/drive";
export const COLAB_JOBS_DIR = "/tmp/aery-jobs";

function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function sanitizeColabWorkspaceName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed || trimmed === "." || trimmed === "..") {
		throw new Error("Workspace name must be non-empty and cannot be '.' or '..'.");
	}
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(trimmed)) {
		throw new Error(
			`Invalid workspace name "${name}". Use alphanumeric characters, '.', '_', or '-', starting with an alphanumeric character.`,
		);
	}
	return trimmed;
}

export function sanitizeColabJobId(jobId?: string): string {
	if (!jobId || !jobId.trim()) {
		return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
	}
	const trimmed = jobId.trim();
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(trimmed)) {
		throw new Error(
			`Invalid Colab job_id "${jobId}". Use alphanumeric characters, '_', or '-' (1-64 chars, starting with alphanumeric).`,
		);
	}
	return trimmed;
}

export function validateTarArchiveEntries(entries: string[]): void {
	for (const rawEntry of entries) {
		const entry = rawEntry.trim();
		if (!entry) continue;
		if (entry.startsWith("/") || entry.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(entry)) {
			throw new Error(`Unsafe archive entry with absolute path: ${entry}`);
		}
		const segments = entry.split(/[\\/]+/);
		if (segments.includes("..")) {
			throw new Error(`Unsafe archive entry with parent directory traversal: ${entry}`);
		}
	}
}

export function buildMountDrivePython(options: { mountPoint: string; workspacePath?: string }): string {
	const lines = [
		"import os, shutil",
		"from google.colab import drive",
		`__mp = ${JSON.stringify(options.mountPoint)}`,
		"drive.mount(__mp, force_remount=False)",
	];
	if (options.workspacePath) {
		lines.push(`__ws = ${JSON.stringify(options.workspacePath)}`);
		lines.push("os.makedirs(__ws, exist_ok=True)");
		lines.push("__du = shutil.disk_usage(__ws)");
	} else {
		lines.push("__du = shutil.disk_usage(__mp)");
	}
	lines.push(
		'print(f"AERY_DRIVE_MOUNTED: mount={__mp} total_gb={__du.total / (1024**3):.1f} free_gb={__du.free / (1024**3):.1f}" + (f" workspace={__ws}" if "__ws" in globals() else ""))',
	);
	return lines.join("\n");
}

export function buildBackgroundJobScript(options: {
	jobId: string;
	command: string;
	cwd?: string;
	jobsDir?: string;
}): { script: string; pidPath: string; logPath: string; exitPath: string; metaPath: string } {
	const safeId = sanitizeColabJobId(options.jobId);
	const jobsDir = options.jobsDir ?? COLAB_JOBS_DIR;
	const pidPath = `${jobsDir}/${safeId}.pid`;
	const logPath = `${jobsDir}/${safeId}.log`;
	const exitPath = `${jobsDir}/${safeId}.exit`;
	const metaPath = `${jobsDir}/${safeId}.meta`;
	const cmdB64 = Buffer.from(options.command, "utf8").toString("base64");
	const cwd = options.cwd?.trim() || "";

	const runner = cwd
		? 'cd "$1" && bash -c "$(printf %s "$2" | base64 -d)"; printf "%s\\n" "$?" > "$3"'
		: 'bash -c "$(printf %s "$2" | base64 -d)"; printf "%s\\n" "$?" > "$3"';

	const script = [
		`mkdir -p ${shellSingleQuote(jobsDir)}`,
		`rm -f ${shellSingleQuote(exitPath)}`,
		`printf 'started=%s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > ${shellSingleQuote(metaPath)}`,
		`nohup bash -c ${shellSingleQuote(runner)} _ ${shellSingleQuote(cwd)} ${shellSingleQuote(cmdB64)} ${shellSingleQuote(exitPath)} > ${shellSingleQuote(logPath)} 2>&1 < /dev/null &`,
		`__pid=$!`,
		`printf '%s\\n' "$__pid" > ${shellSingleQuote(pidPath)}`,
		`echo "PID=$__pid"`,
	].join("\n");

	return { script, pidPath, logPath, exitPath, metaPath };
}

export interface ParsedColabDriveMount {
	mounted: boolean;
	mountPoint?: string;
	totalGb?: number;
	freeGb?: number;
	workspacePath?: string;
}

export function parseColabDriveMountOutput(output: string): ParsedColabDriveMount {
	const line = output
		.split(/\r?\n/)
		.find(l => l.includes("AERY_DRIVE_MOUNTED:"));
	if (!line) {
		return { mounted: false };
	}
	const mountMatch = /\bmount=(\S+)/.exec(line);
	const totalMatch = /\btotal_gb=([\d.]+)/.exec(line);
	const freeMatch = /\bfree_gb=([\d.]+)/.exec(line);
	const wsMatch = /\bworkspace=(\S+)/.exec(line);
	return {
		mounted: true,
		...(mountMatch ? { mountPoint: mountMatch[1] } : {}),
		...(totalMatch ? { totalGb: Number(totalMatch[1]) } : {}),
		...(freeMatch ? { freeGb: Number(freeMatch[1]) } : {}),
		...(wsMatch ? { workspacePath: wsMatch[1] } : {}),
	};
}

async function handleColabDriveConsentIfPresent(
	page: Page,
	expectedEmail: string | undefined,
	lastActionByUrl: Map<string, number>,
): Promise<string | undefined> {
	// 1) In-page Colab dialog: "Connect to Google Drive"
	const connectBtn = await findCenterMatching(
		page,
		"button, md-filled-button, md-text-button, mwc-button",
		"^connect to google drive$",
	);
	if (connectBtn) {
		await page.mouse.click(connectBtn.x, connectBtn.y);
		await new Promise(r => setTimeout(r, 900));
		return "clicked_connect_to_drive";
	}

	// 2) Newly opened Google OAuth popup page (accounts.google.com)
	const pages = await page.browser().pages().catch(() => [page]);
	for (const candidate of pages) {
		if (candidate === page || candidate.isClosed()) continue;
		const url = candidate.url();
		if (!/accounts\.google\.com/i.test(url)) continue;

		const urlKey = url.split("?")[0]!;
		const lastAt = lastActionByUrl.get(urlKey) ?? 0;
		if (Date.now() - lastAt < 1_800) continue;

		// Bail safely if Google presents a CAPTCHA / 2FA challenge
		const challenge = await candidate
			.evaluate(() => {
				const txt = String((document as any).body?.innerText ?? "");
				return /2-step verification|verify it'?s you|enter the code|captcha|check your phone/i.test(txt);
			})
			.catch(() => false);
		if (challenge) {
			return "challenge_required";
		}

		// Tick scope checkboxes (e.g. "Select all" on Drive consent) before inspecting Continue/Allow
		const tickedCheckbox = await candidate
			.evaluate(() => {
				const doc = document as any;
				let clicked = 0;
				const inputs = Array.from(doc.querySelectorAll('input[type="checkbox"], [role="checkbox"]') as Iterable<any>);
				for (const cb of inputs) {
					const isChecked =
						cb.checked === true ||
						cb.getAttribute?.("aria-checked") === "true" ||
						cb.getAttribute?.("aria-checked") === "mixed";
					if (!isChecked) {
						const r = cb.getBoundingClientRect?.();
						if (r && r.width > 0 && r.height > 0) {
							cb.click?.();
							clicked++;
						}
					}
				}
				return clicked;
			})
			.catch(() => 0);
		if (tickedCheckbox > 0) {
			await new Promise(r => setTimeout(r, 450));
		}

		// Click Continue / Allow if present (wait briefly if form just ticked checkboxes)
		const consentClicked = await candidate
			.evaluate(() => {
				const doc = document as any;
				const btns = Array.from(doc.querySelectorAll("button, [role='button'], input[type='submit']") as Iterable<any>);
				for (const btn of btns) {
					const txt = String(btn.innerText ?? btn.value ?? btn.textContent ?? "").trim();
					const disabled = Boolean(btn.disabled || btn.getAttribute?.("aria-disabled") === "true");
					if (!disabled && /^(continue|allow)$/i.test(txt) && btn.getBoundingClientRect().width > 0) {
						btn.click?.();
						return txt.toLowerCase();
					}
				}
				return "";
			})
			.catch(() => "");
		if (consentClicked) {
			lastActionByUrl.set(urlKey, Date.now());
			await new Promise(r => setTimeout(r, 900));
			return `clicked_${consentClicked}`;
		}

		// Account chooser item only when Continue/Allow isn't on the screen
		const acctClicked = await candidate
			.evaluate((email?: string) => {
				const doc = document as any;
				const items = Array.from(doc.querySelectorAll('[data-identifier], [data-email]') as Iterable<any>);
				for (const item of items) {
					const attrEmail = String(item.getAttribute?.("data-identifier") ?? item.getAttribute?.("data-email") ?? "").toLowerCase();
					if ((!email && attrEmail.includes("@")) || (email && attrEmail.includes(email.toLowerCase()))) {
						const r = item.getBoundingClientRect?.();
						if (r && r.width > 0 && r.height > 0) {
							item.click?.();
							return true;
						}
					}
				}
				return false;
			}, expectedEmail)
			.catch(() => false);
		if (acctClicked) {
			lastActionByUrl.set(urlKey, Date.now());
			await new Promise(r => setTimeout(r, 900));
			return "selected_account";
		}
	}
	return undefined;
}

export async function mountColabDrive(options: {
	profileDir: string;
	mountPoint?: string;
	workspaceName?: string;
	url?: string;
	waitMs?: number;
}): Promise<{
	url: string;
	mountPoint: string;
	mounted: boolean;
	totalGb?: number;
	freeGb?: number;
	workspacePath?: string;
	consentAction?: string;
	output: string;
}> {
	const mountPoint = options.mountPoint?.trim() || COLAB_DEFAULT_DRIVE_MOUNT;
	const workspacePath = options.workspaceName?.trim()
		? `${mountPoint.replace(/\/+$/, "")}/MyDrive/aery-workspaces/${sanitizeColabWorkspaceName(options.workspaceName)}`
		: undefined;
	const expectedEmail = getColabAuthStatus(options.profileDir).email;
	let lastConsentAction: string | undefined;
	const lastActionByUrl = new Map<string, number>();
	const code = buildMountDrivePython({ mountPoint, workspacePath });
	const res = await addAndRunColabCell({
		profileDir: options.profileDir,
		code,
		run: true,
		...(options.url ? { url: options.url } : {}),
		waitMs: options.waitMs ?? 90_000,
		expectedMarker: "AERY_DRIVE_MOUNTED:",
		onPoll: async page => {
			const action = await handleColabDriveConsentIfPresent(page, expectedEmail, lastActionByUrl);
			if (action) lastConsentAction = action;
		},
	});
	const matchedOutput = res.outputs.find(o => o.text.includes("AERY_DRIVE_MOUNTED:"))?.text;
	const latestCleanOutput = [...res.outputs]
		.reverse()
		.find(o => o.text && !o.text.includes("__AERY_SH_"))?.text;
	const output = matchedOutput ?? latestCleanOutput ?? "";
	const parsed = parseColabDriveMountOutput(output);
	return {
		url: res.url,
		mountPoint: parsed.mountPoint ?? mountPoint,
		mounted: parsed.mounted,
		...(parsed.totalGb !== undefined ? { totalGb: parsed.totalGb } : {}),
		...(parsed.freeGb !== undefined ? { freeGb: parsed.freeGb } : {}),
		...(parsed.workspacePath || workspacePath ? { workspacePath: parsed.workspacePath ?? workspacePath } : {}),
		...(lastConsentAction ? { consentAction: lastConsentAction } : {}),
		output,
	};
}

export async function syncPushToColab(options: {
	profileDir: string;
	localPath: string;
	remotePath?: string;
	excludes?: string[];
	url?: string;
	waitMs?: number;
}): Promise<{ url: string; localPath: string; remotePath: string; archiveBytes: number }> {
	const localResolved = path.resolve(options.localPath);
	if (!fs.existsSync(localResolved)) {
		throw new Error(`Local sync source not found: ${localResolved}`);
	}
	const stat = fs.statSync(localResolved);
	const remotePath = options.remotePath?.trim() || `/content/${path.basename(localResolved)}`;
	const excludes = Array.from(new Set([...DEFAULT_COLAB_SYNC_EXCLUDES, ...(options.excludes ?? [])]));
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-push-"));
	const localTar = path.join(tmpDir, "workspace.tar.gz");
	const remoteTar = `/tmp/aery-sync-push-${Date.now().toString(36)}.tar.gz`;

	try {
		const excludeArgs = excludes.flatMap(pattern => [`--exclude=${pattern}`]);
		const tarArgs = stat.isDirectory()
			? ["-czf", localTar, ...excludeArgs, "-C", localResolved, "."]
			: ["-czf", localTar, "-C", path.dirname(localResolved), path.basename(localResolved)];
		const packed = Bun.spawnSync(["tar", ...tarArgs], { stdout: "pipe", stderr: "pipe" });
		if (packed.exitCode !== 0) {
			throw new Error(`Failed to pack local path for Colab sync: ${packed.stderr.toString().trim()}`);
		}
		const archiveBytes = fs.statSync(localTar).size;
		await uploadColabFile({
			profileDir: options.profileDir,
			localPath: localTar,
			remotePath: remoteTar,
			...(options.url ? { url: options.url } : {}),
		});

		const extractCmd = stat.isDirectory()
			? `mkdir -p ${shellSingleQuote(remotePath)} && tar -xzf ${shellSingleQuote(remoteTar)} -C ${shellSingleQuote(remotePath)} && rm -f ${shellSingleQuote(remoteTar)}`
			: `mkdir -p ${shellSingleQuote(path.posix.dirname(remotePath))} && tar -xzf ${shellSingleQuote(remoteTar)} -C ${shellSingleQuote(path.posix.dirname(remotePath))} && rm -f ${shellSingleQuote(remoteTar)}`;
		const res = await runColabShell({
			profileDir: options.profileDir,
			command: extractCmd,
			...(options.url ? { url: options.url } : {}),
			waitMs: options.waitMs ?? 60_000,
		});
		if (res.exitCode !== 0) {
			throw new Error(`Colab remote unpack failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`);
		}
		return { url: res.url, localPath: localResolved, remotePath, archiveBytes };
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

export async function syncPullFromColab(options: {
	profileDir: string;
	remotePath: string;
	localPath: string;
	excludes?: string[];
	url?: string;
	waitMs?: number;
}): Promise<{ remotePath: string; localPath: string; archiveBytes: number; fileCount: number }> {
	const remotePath = options.remotePath.trim();
	if (!remotePath) {
		throw new Error("remotePath is required for syncPullFromColab.");
	}
	const localResolved = path.resolve(options.localPath);
	const excludes = Array.from(new Set([...DEFAULT_COLAB_SYNC_EXCLUDES, ...(options.excludes ?? [])]));
	const excludeFlags = excludes.map(p => `--exclude=${shellSingleQuote(p)}`).join(" ");
	const remoteTar = `/tmp/aery-sync-pull-${Date.now().toString(36)}.tar.gz`;
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-pull-"));
	const localTar = path.join(tmpDir, "pull.tar.gz");

	try {
		const packCmd = [
			`if [ -d ${shellSingleQuote(remotePath)} ]; then`,
			`  tar -czf ${shellSingleQuote(remoteTar)} ${excludeFlags} -C ${shellSingleQuote(remotePath)} .;`,
			`else`,
			`  tar -czf ${shellSingleQuote(remoteTar)} -C "$(dirname ${shellSingleQuote(remotePath)})" "$(basename ${shellSingleQuote(remotePath)})";`,
			`fi`,
		].join(" ");
		const packRes = await runColabShell({
			profileDir: options.profileDir,
			command: packCmd,
			...(options.url ? { url: options.url } : {}),
			waitMs: options.waitMs ?? 60_000,
		});
		if (packRes.exitCode !== 0) {
			throw new Error(`Colab remote pack failed (exit=${packRes.exitCode}): ${packRes.stderr || packRes.stdout}`);
		}

		const dl = await downloadColabFile({
			profileDir: options.profileDir,
			remotePath: remoteTar,
			localPath: localTar,
			...(options.url ? { url: options.url } : {}),
			timeoutMs: options.waitMs ?? 60_000,
		});

		await runColabShell({
			profileDir: options.profileDir,
			command: `rm -f ${shellSingleQuote(remoteTar)}`,
			...(options.url ? { url: options.url } : {}),
			waitMs: 15_000,
		}).catch(() => {});

		const listRes = Bun.spawnSync(["tar", "-tzf", localTar], { stdout: "pipe", stderr: "pipe" });
		if (listRes.exitCode !== 0) {
			throw new Error(`Failed to inspect downloaded Colab archive: ${listRes.stderr.toString().trim()}`);
		}
		const entries = listRes.stdout
			.toString("utf8")
			.split("\n")
			.map(s => s.trim())
			.filter(Boolean);
		validateTarArchiveEntries(entries);

		fs.mkdirSync(localResolved, { recursive: true });
		const unpackRes = Bun.spawnSync(["tar", "-xzf", localTar, "-C", localResolved], {
			stdout: "pipe",
			stderr: "pipe",
		});
		if (unpackRes.exitCode !== 0) {
			throw new Error(`Failed to extract downloaded Colab archive: ${unpackRes.stderr.toString().trim()}`);
		}

		return {
			remotePath,
			localPath: localResolved,
			archiveBytes: dl.bytes,
			fileCount: entries.length,
		};
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

export async function startColabBackgroundJob(options: {
	profileDir: string;
	command: string;
	jobId?: string;
	cwd?: string;
	url?: string;
	waitMs?: number;
}): Promise<{
	url: string;
	jobId: string;
	pid?: number;
	pidPath: string;
	logPath: string;
	exitPath: string;
	output: string;
}> {
	const jobId = sanitizeColabJobId(options.jobId);
	const built = buildBackgroundJobScript({ jobId, command: options.command, cwd: options.cwd });
	const res = await runColabShell({
		profileDir: options.profileDir,
		command: built.script,
		...(options.url ? { url: options.url } : {}),
		waitMs: options.waitMs ?? 30_000,
	});
	if (res.exitCode !== 0) {
		throw new Error(`Failed to launch Colab background job '${jobId}': ${res.stderr || res.stdout}`);
	}
	const pidMatch = /PID=(\d+)/.exec(res.stdout);
	const pid = pidMatch ? Number(pidMatch[1]) : undefined;
	return {
		url: res.url,
		jobId,
		...(pid !== undefined && Number.isFinite(pid) ? { pid } : {}),
		pidPath: built.pidPath,
		logPath: built.logPath,
		exitPath: built.exitPath,
		output: res.stdout.trim(),
	};
}

export async function getColabBackgroundJobStatus(options: {
	profileDir: string;
	jobId: string;
	url?: string;
	waitMs?: number;
}): Promise<{
	url: string;
	jobId: string;
	status: "running" | "exited" | "unknown";
	pid?: number;
	exitCode?: number;
	logBytes: number;
	tail: string;
}> {
	const jobId = sanitizeColabJobId(options.jobId);
	const base = `${COLAB_JOBS_DIR}/${jobId}`;
	const pySource = [
		"import json, os",
		`base = ${JSON.stringify(base)}`,
		'pid_file = base + ".pid"',
		'exit_file = base + ".exit"',
		'log_path = base + ".log"',
		'pid = int(open(pid_file).read().strip()) if os.path.exists(pid_file) else None',
		'exit_code = int(open(exit_file).read().strip()) if os.path.exists(exit_file) else None',
		"running = False",
		"if pid is not None and exit_code is None:",
		"    try:",
		"        os.kill(pid, 0)",
		"        running = True",
		"    except OSError:",
		"        running = False",
		"log_bytes = os.path.getsize(log_path) if os.path.exists(log_path) else 0",
		'tail_lines = open(log_path, errors="replace").read().splitlines()[-20:] if log_bytes > 0 else []',
		'status = "running" if running else ("exited" if exit_code is not None else "unknown")',
		'print(json.dumps({"status": status, "pid": pid, "exitCode": exit_code, "logBytes": log_bytes, "tail": "\\n".join(tail_lines)}))',
	].join("\n");
	const pyB64 = Buffer.from(pySource, "utf8").toString("base64");
	const pyCheck = `python3 -c "$(printf %s ${shellSingleQuote(pyB64)} | base64 -d)"`;
	const res = await runColabShell({
		profileDir: options.profileDir,
		command: pyCheck,
		...(options.url ? { url: options.url } : {}),
		waitMs: options.waitMs ?? 25_000,
	});
	if (res.exitCode !== 0) {
		throw new Error(`Failed to inspect Colab job '${jobId}': ${res.stderr || res.stdout}`);
	}
	const parsed = JSON.parse(res.stdout.trim()) as {
		status: "running" | "exited" | "unknown";
		pid: number | null;
		exitCode: number | null;
		logBytes: number;
		tail: string;
	};
	return {
		url: res.url,
		jobId,
		status: parsed.status,
		...(parsed.pid !== null ? { pid: parsed.pid } : {}),
		...(parsed.exitCode !== null ? { exitCode: parsed.exitCode } : {}),
		logBytes: parsed.logBytes,
		tail: parsed.tail,
	};
}

export async function readColabBackgroundJobLogs(options: {
	profileDir: string;
	jobId: string;
	tailLines?: number;
	url?: string;
	waitMs?: number;
}): Promise<{ url: string; jobId: string; logPath: string; tailLines: number; logs: string }> {
	const jobId = sanitizeColabJobId(options.jobId);
	const tailLines = Math.min(Math.max(options.tailLines ?? 100, 1), 2000);
	const logPath = `${COLAB_JOBS_DIR}/${jobId}.log`;
	const cmd = `if [ -f ${shellSingleQuote(logPath)} ]; then tail -n ${tailLines} ${shellSingleQuote(logPath)}; else echo "(no log file yet: ${logPath})"; fi`;
	const res = await runColabShell({
		profileDir: options.profileDir,
		command: cmd,
		...(options.url ? { url: options.url } : {}),
		waitMs: options.waitMs ?? 25_000,
	});
	if (res.exitCode !== 0) {
		throw new Error(`Failed to read Colab job '${jobId}' logs: ${res.stderr || res.stdout}`);
	}
	return {
		url: res.url,
		jobId,
		logPath,
		tailLines,
		logs: res.stdout,
	};
}
