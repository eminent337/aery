/**
 * Google Colab Persistent Browser Connector (Chromium Profile + Browsercast).
 *
 * Lets the user sign into `https://colab.research.google.com` once in a visible
 * Chromium window (`~/.aery/agent/colab-browser-profile/`) and lets Aery create
 * notebooks, switch GPU/TPU runtimes, add/run Python cells, and read stdout,
 * tracebacks, and matplotlib plot images while streaming live on Browsercast.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@aryee337/aery-utils";
import type { Browser, Page } from "puppeteer-core";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ensureChromiumExecutable, loadPuppeteer } from "../tools/browser/launch";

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

const warmColabSessions = new Map<
	string,
	{ browser: Browser; page: Page; idleTimer?: ReturnType<typeof setTimeout> }
>();
const colabProfileLocks = new Map<string, Promise<void>>();
const COLAB_WARM_IDLE_MS = 180_000;
let colabCleanupRegistered = false;

export async function closeAllWarmColab(): Promise<void> {
	for (const [key, sess] of warmColabSessions) {
		if (sess.idleTimer) clearTimeout(sess.idleTimer);
		warmColabSessions.delete(key);
		await sess.browser.close().catch(() => {});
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
		void warm.browser.close().catch(() => {});
	}
	if (!fs.existsSync(profileDir)) return false;
	fs.rmSync(profileDir, { recursive: true, force: true });
	return true;
}

async function launchColabChromium(options: { profileDir: string; headless: boolean }): Promise<Browser> {
	fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
	const lockDeadline = Date.now() + 2_000;
	let activePid = clearStaleColabLock(options.profileDir);
	while (activePid !== null && Date.now() < lockDeadline) {
		await new Promise(r => setTimeout(r, 150));
		activePid = clearStaleColabLock(options.profileDir);
	}
	if (activePid !== null) {
		throw new Error(
			`Colab browser profile is currently locked by Chromium PID ${activePid} (${options.profileDir}). Close the other session or wait for it to finish.`,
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
		await warm.browser.close().catch(() => {});
	}
	const browser = await launchColabChromium({ profileDir: options.profileDir, headless: false });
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

async function withColabPage<T>(profileDir: string, fn: (page: Page) => Promise<T>): Promise<T> {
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
				await sess.browser.close().catch(() => {});
			}
			const browser = await launchColabChromium({ profileDir, headless: true });
			const pages = await browser.pages();
			const page = pages[0] ?? (await browser.newPage());
			sess = { browser, page };
			warmColabSessions.set(profileDir, sess);
			ProjectorBridge.getInstance().registerPage("colab", "Google Colab", page);
			browser.on("disconnected", () => {
				if (warmColabSessions.get(profileDir) === sess) {
					if (sess?.idleTimer) clearTimeout(sess.idleTimer);
					warmColabSessions.delete(profileDir);
				}
				ProjectorBridge.getInstance().unregisterPage("colab");
			});
		}
		const currentSess = sess;
		try {
			return await fn(currentSess.page);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (/ProtocolError|timed out|Target closed|Session closed|Execution context was destroyed/i.test(msg)) {
				if (warmColabSessions.get(profileDir) === currentSess) {
					warmColabSessions.delete(profileDir);
					await currentSess.browser.close().catch(() => {});
				}
			}
			throw err;
		} finally {
			if (warmColabSessions.get(profileDir) === currentSess) {
				if (currentSess.idleTimer) clearTimeout(currentSess.idleTimer);
				currentSess.idleTimer = setTimeout(() => {
					if (warmColabSessions.get(profileDir) === currentSess) {
						warmColabSessions.delete(profileDir);
						void currentSess.browser.close().catch(() => {});
					}
				}, COLAB_WARM_IDLE_MS);
				currentSess.idleTimer.unref?.();
			}
		}
	} finally {
		releaseLock();
	}
}

async function waitForColabNotebookLoaded(page: Page, timeoutMs = 25_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		await assertColabReady(page);
		const ready = await page
			.evaluate(() => Boolean((document as any).querySelector(".cell, colab-cell, #toolbar-add-code, .monaco-editor")))
			.catch(() => false);
		if (ready) {
			await new Promise(r => setTimeout(r, 800));
			return;
		}
		await new Promise(r => setTimeout(r, 400));
	}
}

export async function openColabNotebook(options: {
	profileDir: string;
	url?: string;
}): Promise<{ url: string; title: string }> {
	const targetUrl = options.url?.trim() || COLAB_NEW_URL;
	return withColabPage(options.profileDir, async page => {
		await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
		await waitForColabNotebookLoaded(page);
		return {
			url: page.url(),
			title: (await page.title().catch(() => "")) || "Google Colab Notebook",
		};
	});
}

export async function setColabRuntime(options: {
	profileDir: string;
	accelerator: ColabAccelerator;
	url?: string;
}): Promise<{ accelerator: ColabAccelerator; applied: boolean; message: string }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await page.goto(options.url.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		} else if (!/colab\.research\.google\.com/i.test(page.url())) {
			await page.goto(COLAB_NEW_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await waitForColabNotebookLoaded(page);

		// Open Runtime -> Change runtime type
		const openedMenu = await page.evaluate(() => {
			const doc = document as any;
			const menu = Array.from(doc.querySelectorAll("div, button, span") as Iterable<any>).find(
				(el: any) => /^Runtime$/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (menu && typeof menu.click === "function") {
				menu.click();
				return true;
			}
			return false;
		});
		if (!openedMenu) {
			return {
				accelerator: options.accelerator,
				applied: false,
				message: "Could not locate 'Runtime' menu in Colab toolbar.",
			};
		}
		await new Promise(r => setTimeout(r, 450));
		const clickedChange = await page.evaluate(() => {
			const doc = document as any;
			const item = Array.from(doc.querySelectorAll('[role="menuitem"], div, span') as Iterable<any>).find(
				(el: any) => /change runtime type/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (item && typeof item.click === "function") {
				item.click();
				return true;
			}
			return false;
		});
		if (!clickedChange) {
			return {
				accelerator: options.accelerator,
				applied: false,
				message: "Could not locate 'Change runtime type' menu item.",
			};
		}
		await new Promise(r => setTimeout(r, 700));

		const labelMap: Record<ColabAccelerator, RegExp> = {
			cpu: /\bCPU\b/i,
			t4: /\bT4\s*GPU\b/i,
			l4: /\bL4\s*GPU\b/i,
			a100: /\bA100\s*GPU\b/i,
			tpu: /\bTPU\b/i,
		};
		const pattern = labelMap[options.accelerator].source;

		const selected = await page.evaluate((pat: string) => {
			const doc = document as any;
			const re = new RegExp(pat, "i");
			const radios = Array.from(doc.querySelectorAll('md-radio, input[type="radio"], label, [role="radio"]') as Iterable<any>);
			for (const el of radios) {
				const txt = String(el.textContent ?? el.getAttribute?.("aria-label") ?? "").trim();
				if (re.test(txt) && el.getBoundingClientRect().width > 0 && typeof el.click === "function") {
					el.click();
					return true;
				}
			}
			return false;
		}, pattern);

		await new Promise(r => setTimeout(r, 300));
		const saved = await page.evaluate(() => {
			const doc = document as any;
			const btn = Array.from(doc.querySelectorAll("button, md-text-button, md-filled-button") as Iterable<any>).find(
				(el: any) => /^save$/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
			);
			if (btn && typeof btn.click === "function") {
				btn.click();
				return true;
			}
			return false;
		});
		await new Promise(r => setTimeout(r, 800));
		return {
			accelerator: options.accelerator,
			applied: Boolean(selected && saved),
			message:
				selected && saved
					? `Switched Colab runtime accelerator to ${options.accelerator.toUpperCase()}.`
					: `Attempted to select ${options.accelerator.toUpperCase()} (selected=${selected}, saved=${saved}).`,
		};
	});
}

async function scrapeColabCellOutputs(page: Page): Promise<ColabCellOutput[]> {
	const raw = await page.evaluate(() => {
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

	const outDir = path.join(os.tmpdir(), "aery-colab-outputs");
	return raw.map(item => {
		const imagePaths: string[] = [];
		item.images.forEach((dataUrl, imgIdx) => {
			const m = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
			if (!m) return;
			try {
				fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
				const ext = m[1] === "jpeg" ? "jpg" : m[1]!.replace(/[^a-z0-9]/gi, "") || "png";
				const p = path.join(outDir, `colab-cell-${item.cellIndex}-${Date.now()}-${imgIdx}.${ext}`);
				fs.writeFileSync(p, Buffer.from(m[2]!, "base64"), { mode: 0o600 });
				imagePaths.push(p);
			} catch {}
		});
		return { cellIndex: item.cellIndex, text: item.text, imagePaths };
	});
}

export async function addAndRunColabCell(options: {
	profileDir: string;
	code: string;
	run?: boolean;
	url?: string;
	waitMs?: number;
}): Promise<{ url: string; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await page.goto(options.url.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		} else if (!/colab\.research\.google\.com/i.test(page.url())) {
			await page.goto(COLAB_NEW_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await waitForColabNotebookLoaded(page);

		// Click "+ Code" toolbar button to append a fresh code cell
		await page.evaluate(() => {
			const doc = document as any;
			const addBtn =
				doc.querySelector("#toolbar-add-code") ??
				Array.from(doc.querySelectorAll("button, md-text-button") as Iterable<any>).find(
					(el: any) => /^\+?\s*code$/i.test(String(el.textContent ?? "").trim()) && el.getBoundingClientRect().width > 0,
				);
			if (addBtn && typeof addBtn.click === "function") addBtn.click();
		});
		await new Promise(r => setTimeout(r, 500));

		// Focus the last Monaco/CodeMirror editor textarea and insert code
		const focused = await page.evaluate(() => {
			const doc = document as any;
			const areas = Array.from(doc.querySelectorAll(".monaco-editor textarea, .CodeMirror textarea") as Iterable<any>);
			const last = areas[areas.length - 1];
			if (last && typeof last.focus === "function") {
				last.focus();
				return true;
			}
			return false;
		});
		if (!focused) {
			throw new Error("Could not focus a Colab code cell editor.");
		}
		await page.keyboard.down("Control");
		await page.keyboard.press("a");
		await page.keyboard.up("Control");
		await page.keyboard.press("Backspace");
		await page.keyboard.sendCharacter(options.code);

		if (options.run !== false) {
			await page.keyboard.down("Control");
			await page.keyboard.press("Enter");
			await page.keyboard.up("Control");
			const waitBudget = Math.min(Math.max(options.waitMs ?? 12_000, 1_500), 120_000);
			const deadline = Date.now() + waitBudget;
			await new Promise(r => setTimeout(r, 1_500));
			while (Date.now() < deadline) {
				const running = await page
					.evaluate(() => Boolean((document as any).querySelector(".cell.running, colab-run-button[running], .running")))
					.catch(() => false);
				if (!running) break;
				await new Promise(r => setTimeout(r, 600));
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
		if (options.url?.trim()) {
			await page.goto(options.url.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
		}
		await waitForColabNotebookLoaded(page);
		await page.keyboard.down("Control");
		await page.keyboard.press("F9");
		await page.keyboard.up("Control");
		const waitBudget = Math.min(Math.max(options.waitMs ?? 15_000, 2_000), 180_000);
		const deadline = Date.now() + waitBudget;
		await new Promise(r => setTimeout(r, 2_000));
		while (Date.now() < deadline) {
			const running = await page
				.evaluate(() => Boolean((document as any).querySelector(".cell.running, colab-run-button[running], .running")))
				.catch(() => false);
			if (!running) break;
			await new Promise(r => setTimeout(r, 700));
		}
		const outputs = await scrapeColabCellOutputs(page);
		return { url: page.url(), outputs };
	});
}

export async function getColabOutputs(options: {
	profileDir: string;
	url?: string;
}): Promise<{ url: string; outputs: ColabCellOutput[] }> {
	return withColabPage(options.profileDir, async page => {
		if (options.url?.trim()) {
			await page.goto(options.url.trim(), { waitUntil: "domcontentloaded", timeout: 45_000 });
			await waitForColabNotebookLoaded(page);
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
