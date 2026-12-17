import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@aryee337/aery-core";
import { getAgentDir, prompt, untilAborted } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import browserDescription from "../prompts/tools/browser.md" with { type: "text" };
import type { ToolSession } from "../sdk";
import { ZeroLlmVault } from "../security/vault";
import { executeVaultBrowserSignIn, isOneTimeOtpId } from "../security/vault-browser";
import { enforceInlineByteCap } from "../session/streaming-output";
import { truncateForPrompt } from "./approval";
import { acquireBrowser, type BrowserHandle, type BrowserKind, type BrowserKindTag } from "./browser/registry";
import {
	getBrowserProfileDir,
	isWhatsAppWebUrl,
	launchHeadlessBrowser,
	resolveBrowserProfileDirForUrl,
} from "./browser/launch";
import type { Observation, ScreenshotResult } from "./browser/tab-protocol";
import {
	acquireTab,
	dropHeadlessTabs,
	dropHeadlessTabsForProfile,
	getTab,
	releaseAllTabs,
	releaseTab,
	runInTab,
	type TabSession,
} from "./browser/tab-supervisor";
import {
	attachContinuousEyeFrame,
	getContinuousEyeSession,
	shouldAttachContinuousEyeForBrowser,
} from "./continuous-eye";
import type { OutputMeta } from "./output-meta";
import { resolveToCwd } from "./path-utils";
import { assertPublicUrl } from "../security/ssrf-guard";
import { ProjectorBridge } from "../hub/projector-bridge";
import { ToolAbortError, ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";
import { wrapUntrustedData } from "./untrusted-envelope";
import {
	runBoundedBrowserScript,
	SCRIPT_LIMITS,
	ScriptError,
	type ScriptExecutionStats,
	type ScriptLedgerEntry,
} from "./browser/script-jail";
import {
	extractChromeCookiesForSite,
	isExcludedGoogleAuthSite,
	listChromeCookieSites,
} from "./browser/chrome-cookies";
import {
	type BrowserDomSample,
	BrowserScreenshotDedup,
	type BrowserVerifyPredicate,
	buildBrowserSampleScript,
	runBrowserVerifyLoop,
} from "./browser/verify-and-dedup";

export { extractReadableFromHtml, type ReadableFormat, type ReadableResult } from "./browser/readable";
export type { Observation, ObservationEntry } from "./browser/tab-protocol";

const DEFAULT_TAB_NAME = "main";
const SESSION_APPROVED_VAULT_LOGINS = new Set<string>();
const browserScreenshotDedup = new BrowserScreenshotDedup();

const appSchema = z.object({
	path: z.string().describe("binary path to spawn").optional(),
	cdp_url: z.string().describe("existing cdp endpoint").optional(),
	args: z.array(z.string()).describe("extra cli args").optional(),
	target: z.string().describe("substring to pick a window").optional(),
});

const browserSchema = z.object({
	action: z
		.enum([
			"open",
			"close",
			"run",
			"run_script",
			"index_elements",
			"click_element",
			"vault_fill",
			"human_login",
			"webmcp_list_tools",
			"webmcp_call_tool",
			"list_chrome_sites",
			"import_cookies",
			"verify_state",
		] as const)
		.describe("operation"),
	name: z.string().describe("tab id (default 'main')").optional(),
	url: z.string().describe("url to open").optional(),
	app: appSchema.optional(),
	viewport: z
		.object({
			width: z.number(),
			height: z.number(),
			scale: z.number().optional(),
		})
		.optional(),
	wait_until: z
		.enum(["load", "domcontentloaded", "networkidle0", "networkidle2"] as const)
		.describe("navigation wait condition")
		.optional(),
	dialogs: z
		.enum(["accept", "dismiss"] as const)
		.describe("auto-handle dialogs")
		.optional(),
	code: z.string().describe("js body to run in tab (for run or bounded run_script)").optional(),
	tool_name: z.string().describe("WebMCP tool name for webmcp_call_tool").optional(),
	tool_args: z.record(z.string(), z.unknown()).describe("JSON arguments object for webmcp_call_tool").optional(),
	site: z.string().describe("Registrable domain (e.g. 'github.com') for import_cookies").optional(),
	profile: z
		.string()
		.describe("Optional Chrome/Chromium profile name or directory path for list_chrome_sites / import_cookies")
		.optional(),
	index: z.number().int().min(1).describe("1-based element index from index_elements for click_element").optional(),
	viewport_only: z.boolean().describe("For index_elements: limit to viewport elements (default true)").optional(),
	overlay: z.boolean().describe("For index_elements: draw numbered [1]..[N] visual badges (default true)").optional(),
	entry_id: z.string().describe("vault entry id for vault_fill").optional(),
	username_selector: z.string().describe("optional CSS selector for username field").optional(),
	password_selector: z.string().describe("optional CSS selector for password field").optional(),
	totp_selector: z.string().describe("optional CSS selector for TOTP field").optional(),
	submit_selector: z.string().describe("optional CSS selector for submit button").optional(),
	force: z.boolean().describe("For screenshot/run: bypass screenshot hash deduplication and always emit image.").optional(),
	stable_samples: z
		.number()
		.int()
		.min(1)
		.max(5)
		.describe("For verify_state: consecutive matching DOM/URL samples required (1-5, default 1).")
		.optional(),
	expect: z
		.array(
			z.object({
				url_contains: z.string().optional(),
				title_contains: z.string().optional(),
				selector_exists: z.string().optional(),
				selector_visible: z.string().optional(),
				text_contains: z.string().optional(),
				text_not_contains: z.string().optional(),
			}),
		)
		.min(1)
		.max(8)
		.describe("For verify_state: 1-8 deterministic DOM/URL/text predicates combined with logical AND.")
		.optional(),
	timeout: z.number().default(30).describe("timeout in seconds (default 30, max 300)").optional(),
	all: z.boolean().describe("close every tab").optional(),
	kill: z.boolean().describe("also kill spawned-app browsers").optional(),
});

/** Input schema for the browser tool. */
export type BrowserParams = z.infer<typeof browserSchema>;

/** Details describing a browser tool execution result (for renderers + transcript). */
export interface BrowserToolDetails {
	action: BrowserParams["action"];
	name?: string;
	url?: string;
	browser?: BrowserKindTag;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	observation?: Observation;
	screenshots?: ScreenshotResult[];
	result?: string;
	meta?: OutputMeta;
	liveEye?: { at?: number; continuous?: boolean; viewDesc?: string };
	scriptStats?: ScriptExecutionStats;
	scriptLedger?: ScriptLedgerEntry[];
	site?: string;
}

function resolveBrowserKind(params: BrowserParams, session: ToolSession, existingTab?: TabSession): BrowserKind {
	const app = params.app;
	if (app?.cdp_url) {
		return { kind: "connected", cdpUrl: app.cdp_url.replace(/\/+$/, "") };
	}
	if (app?.path) {
		const exe = resolveToCwd(app.path, session.cwd);
		return { kind: "spawned", path: exe };
	}
	const headless = session.settings.get("browser.headless") as boolean;
	const existingProfileDir =
		existingTab?.browser.kind.kind === "headless" ? existingTab.browser.kind.profileDir : undefined;
	const profileDir = params.url ? resolveBrowserProfileDirForUrl(params.url) : existingProfileDir;
	return { kind: "headless", headless, ...(profileDir ? { profileDir } : {}) };
}

/**
 * Browser tool: stateful, multi-tab. Three actions:
 * - `open`  → acquire/create a named tab on a browser kind (headless | spawned | connected) and optionally goto a url.
 * - `close` → release a named tab (or all tabs); dispose browser when refcount hits 0.
 * - `run`   → execute JS code against an existing tab with `page`/`browser`/`tab` helpers in scope.
 */
export class BrowserTool implements AgentTool<typeof browserSchema, BrowserToolDetails> {
	readonly name = "browser";
	readonly approval = "exec" as const;
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<BrowserParams>;
		const lines = [`Action: ${typeof params.action === "string" ? params.action : "(missing)"}`];
		const tabName = typeof params.name === "string" ? params.name : DEFAULT_TAB_NAME;
		lines.push(`Tab: ${truncateForPrompt(tabName)}`);
		if (typeof params.url === "string" && params.url.length > 0) {
			lines.push(`URL: ${truncateForPrompt(params.url)}`);
		}
		if (typeof params.site === "string" && params.site.length > 0) {
			lines.push(`Site: ${truncateForPrompt(params.site)}`);
		}
		if (typeof params.tool_name === "string" && params.tool_name.length > 0) {
			lines.push(`Tool: ${truncateForPrompt(params.tool_name)}`);
		}
		if (typeof params.profile === "string" && params.profile.length > 0) {
			lines.push(`Profile: ${truncateForPrompt(params.profile)}`);
		}
		if (typeof params.code === "string" && params.code.length > 0) {
			lines.push(`Code:\n${truncateForPrompt(params.code)}`);
		}
		return lines;
	};
	readonly label = "Browser";
	readonly loadMode = "essential";
	readonly summary = "Control a headless browser to navigate and interact with web pages";
	readonly parameters = browserSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}
	#description?: string;
	get description(): string {
		this.#description ??= prompt.render(browserDescription, {});
		return this.#description;
	}

	/** Restart browser to apply mode changes (e.g. headless toggle). Drops only headless browsers. */
	async restartForModeChange(): Promise<void> {
		await dropHeadlessTabs();
	}

	async execute(
		_toolCallId: string,
		params: BrowserParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<BrowserToolDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		try {
			throwIfAborted(signal);
			const timeoutSeconds = clampTimeout("browser", params.timeout);
			const timeoutMs = timeoutSeconds * 1000;
			const name = params.name ?? DEFAULT_TAB_NAME;
			const details: BrowserToolDetails = { action: params.action, name };

			let result: AgentToolResult<BrowserToolDetails>;
			switch (params.action) {
				case "open":
					result = await this.#open(name, params, details, timeoutMs, signal);
					break;
				case "close":
					return await this.#close(name, params, details, signal);
				case "run":
					result = await this.#run(name, params, details, timeoutMs, signal);
					break;
				case "run_script":
					result = await this.#runScript(name, params, details, timeoutMs, signal);
					break;
				case "index_elements":
					result = await this.#indexElementsAction(name, params, details, timeoutMs, signal);
					break;
				case "click_element":
					result = await this.#clickElementAction(name, params, details, timeoutMs, signal);
					break;
				case "vault_fill":
					result = await this.#vaultFill(name, params, details, timeoutMs, signal, ctx);
					break;
				case "human_login":
					result = await this.#humanLogin(name, params, details, onUpdate, signal);
					break;
				case "webmcp_list_tools":
					result = await this.#webmcpListTools(name, details, timeoutMs, signal);
					break;
				case "webmcp_call_tool":
					result = await this.#webmcpCallTool(name, params, details, timeoutMs, signal);
					break;
				case "list_chrome_sites":
					result = this.#listChromeSites(params, details);
					break;
				case "import_cookies":
					result = await this.#importCookies(name, params, details, timeoutMs, signal, ctx);
					break;
				case "verify_state":
					result = await this.#verifyStateAction(name, params, details, timeoutMs, signal);
					break;
				default:
					throw new ToolError(`Unsupported action: ${(params as BrowserParams).action}`);
			}
			if (shouldAttachContinuousEyeForBrowser(params.action)) {
				const eye = getContinuousEyeSession(this.session);
				if (eye?.isActive) {
					return await attachContinuousEyeFrame(
						result as AgentToolResult<BrowserToolDetails & Record<string, unknown>>,
						eye,
					);
				}
			}
			return result;
		} catch (error) {
			if (error instanceof ToolAbortError) throw error;
			if (error instanceof Error && error.name === "AbortError") {
				throw new ToolAbortError();
			}
			throw error;
		}
	}

	async #open(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		if (params.url && params.url !== "about:blank" && process.env.AERY_ALLOW_PRIVATE_NET !== "1") {
			const isLocalDev = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(params.url);
			if (!isLocalDev || process.env.AERY_STRICT_EGRESS === "1") {
				await assertPublicUrl(params.url);
			}
		}
		const existing = getTab(name);
		const kind = resolveBrowserKind(params, this.session, existing);
		details.browser = kind.kind;

		// If a tab with this name already exists on a different browser kind, release headless profile switches seamlessly or fail fast on kind mismatch.
		if (existing && !sameBrowserKind(existing.browser.kind, kind)) {
			if (
				existing.browser.kind.kind === "headless" &&
				kind.kind === "headless" &&
				existing.browser.kind.headless === kind.headless
			) {
				await releaseTab(name, { kill: false });
			} else {
				throw new ToolError(
					`Tab ${JSON.stringify(name)} is bound to a different browser (${describeKind(existing.browser.kind)}). Close it first.`,
				);
			}
		}

		const browser = await untilAborted(signal, () =>
			acquireBrowser(kind, {
				cwd: this.session.cwd,
				viewport: params.viewport
					? {
							width: params.viewport.width,
							height: params.viewport.height,
							deviceScaleFactor: params.viewport.scale,
						}
					: undefined,
				appArgs: params.app?.args,
				signal,
			}),
		);

		const result = await untilAborted(signal, () =>
			acquireTab(name, browser, {
				url: params.url,
				waitUntil: params.wait_until,
				viewport: params.viewport
					? {
							width: params.viewport.width,
							height: params.viewport.height,
							deviceScaleFactor: params.viewport.scale,
						}
					: undefined,
				target: params.app?.target,
				timeoutMs,
				dialogs: params.dialogs,
				signal,
			}),
		);
		const tab = result.tab;
		const url = tab.info.url;
		const title = tab.info.title ?? "";
		details.url = url;
		details.viewport = tab.info.viewport;
		const verb = result.created ? "Opened" : "Reused";
		const lines = [
			`${verb} tab ${JSON.stringify(name)} on ${describeBrowser(browser)}`,
			`URL: ${url}`,
			title ? `Title: ${title}` : null,
		].filter((l): l is string => typeof l === "string");
		details.result = lines.join("\n");
		return toolResult(details).text(lines.join("\n")).done();
	}

	async #close(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const kill = !!params.kill;
		if (params.all) {
			const count = await untilAborted(signal, () => releaseAllTabs({ kill }));
			details.result = `Closed ${count} tab(s)`;
			return toolResult(details).text(details.result).done();
		}
		const closed = await untilAborted(signal, () => releaseTab(name, { kill }));
		details.result = closed ? `Closed tab ${JSON.stringify(name)}` : `No tab named ${JSON.stringify(name)}`;
		return toolResult(details).text(details.result).done();
	}

	async #run(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		if (!params.code?.trim()) {
			throw new ToolError("Missing required parameter 'code' for action 'run'.");
		}
		const tab = getTab(name);
		if (tab) {
			details.browser = tab.browser.kind.kind;
			details.url = tab.info.url;
		}

		const { displays, returnValue, screenshots } = await runInTab(name, {
			code: params.code,
			timeoutMs,
			signal,
			session: this.session,
		});

		if (screenshots.length) details.screenshots = screenshots;

		const deduped = browserScreenshotDedup.deduplicateDisplays(name, displays, params.force === true);
		const content: Array<{ type: "text"; text: string } | (typeof displays)[number]> = [...deduped.items];
		if (returnValue !== undefined) {
			content.push({ type: "text", text: stringifyReturnValue(returnValue) });
		}
		if (!content.length) {
			content.push({ type: "text", text: `Ran code on tab ${JSON.stringify(name)}` });
		}
		const textOnly = content
			.filter((c): c is { type: "text"; text: string } => c.type === "text")
			.map(c => c.text)
			.join("\n");
		const cappedText = await enforceInlineByteCap(textOnly, {
			label: "browser output",
			saveArtifact: full => saveBrowserOutputArtifact(this.session, full),
		});
		details.result = cappedText;
		if (cappedText !== textOnly) {
			const nonText = content.filter(c => c.type !== "text");
			return toolResult(details)
				.content([...nonText, { type: "text", text: cappedText }])
				.done();
		}
		return toolResult(details).content(content).done();
	}

	async #indexElementsAction(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const tab = getTab(name);
		if (tab) {
			details.browser = tab.browser.kind.kind;
			details.url = tab.info.url;
		}
		const vpOnly = params.viewport_only ?? true;
		const overlay = params.overlay ?? true;
		const { returnValue } = await runInTab(name, {
			code: `return await tab.indexElements({ viewportOnly: ${JSON.stringify(vpOnly)}, overlay: ${JSON.stringify(overlay)} });`,
			timeoutMs,
			signal,
			session: this.session,
		});
		const summary = stringifyReturnValue(returnValue);
		details.result = summary;
		return toolResult(details).text(summary).done();
	}

	async #clickElementAction(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		if (typeof params.index !== "number") {
			throw new ToolError("Missing required parameter 'index' (1-based integer) for action 'click_element'.");
		}
		const tab = getTab(name);
		if (tab) {
			details.browser = tab.browser.kind.kind;
			details.url = tab.info.url;
		}
		const { returnValue } = await runInTab(name, {
			code: `return await tab.clickElement(${Math.trunc(params.index)});`,
			timeoutMs,
			signal,
			session: this.session,
		});
		const summary = stringifyReturnValue(returnValue);
		details.result = summary;
		return toolResult(details).text(summary).done();
	}

	async #vaultFill(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		if (!params.entry_id?.trim()) {
			throw new ToolError("Missing required parameter 'entry_id' for action 'vault_fill'.");
		}
		const tab = getTab(name);
		if (!tab) {
			throw new ToolError(`No open browser tab named ${JSON.stringify(name)}. Open the login page first.`);
		}
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;

		const vault = new ZeroLlmVault(path.join(getAgentDir(), "vault.db"));
		try {
			const entryId = params.entry_id.trim();
			const isOneTimeOtp = isOneTimeOtpId(entryId);
			const meta = isOneTimeOtp ? undefined : vault.getMetadata(entryId);
			let originKey = entryId;
			try {
				originKey = `${entryId}@${new URL(tab.info.url).origin}`;
			} catch {
				// Use entryId fallback for non-HTTP URLs (e.g. about:blank)
			}
			if (!isOneTimeOtp && ctx?.hasUI && ctx.ui && !SESSION_APPROVED_VAULT_LOGINS.has(originKey)) {
				const accountLabel = meta?.kind === "login" && meta.username ? ` (${meta.username})` : "";
				const APPROVE_ONCE = "✓ Approve once";
				const APPROVE_SESSION = "✓ Approve for this session";
				const CANCEL = "✖ Cancel";
				const choice = await ctx.ui.select(
					`Allow Aery to sign into ${tab.info.url} using saved Vault login "${meta?.label ?? entryId}"${accountLabel}?`,
					[APPROVE_ONCE, APPROVE_SESSION, CANCEL],
					{ signal },
				);
				if (choice === APPROVE_SESSION) {
					SESSION_APPROVED_VAULT_LOGINS.add(originKey);
				} else if (choice !== APPROVE_ONCE) {
					throw new ToolError("User cancelled Vault sign-in.");
				}
			}

			const signInResult = await executeVaultBrowserSignIn(
				vault,
				{
					currentUrl: tab.info.url,
					fillFields: async fields => {
						const payloadJson = JSON.stringify(fields);
						const fillCode = `
return await page.evaluate((cfg) => {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const resolveInput = (selector, fallbacks) => {
    if (selector) {
      const direct = document.querySelector(selector);
      if (direct) return direct;
    }
    for (const fb of fallbacks) {
      const candidates = Array.from(document.querySelectorAll(fb));
      const vis = candidates.find(isVisible) || candidates[0];
      if (vis) return vis;
    }
    return null;
  };
  const fill = (selector, fallbacks, value) => {
    if (typeof value !== "string" || value.length === 0) return false;
    const el = resolveInput(selector, fallbacks);
    if (!el) return false;
    el.focus();
    if (nativeSetter && el instanceof HTMLInputElement) {
      nativeSetter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  };
  const passwordEl = resolveInput(cfg.passwordSelector, ['input[type="password"]']);
  const filledUsername = fill(
    cfg.usernameSelector,
    [
      'input[autocomplete="username"]',
      'input[name="session_key"]',
      'input[type="email"]',
      'input[name="email"]',
      'input[name*="email" i]',
      'input[name*="user" i]',
      'input[aria-label*="email" i]',
      'input[aria-label*="phone" i]',
      'input[type="text"]',
    ],
    cfg.username,
  );
  const filledPassword = fill(cfg.passwordSelector, ['input[type="password"]'], cfg.password);
  const fillOtp = (selector, code) => {
    if (typeof code !== "string" || !code.trim()) return false;
    const cleanCode = code.trim();
    // Support split multi-box OTP inputs (e.g. 6 separate <input maxlength="1"> boxes)
    const singleCharBoxes = Array.from(
      document.querySelectorAll('input[maxlength="1"], input[aria-label*="digit" i], input[data-testid*="otp" i][maxlength="1"]')
    ).filter(el => isVisible(el) && !el.disabled && !el.readOnly && el.type !== "hidden" && el.type !== "checkbox" && el.type !== "radio");
    if (singleCharBoxes.length >= 4 && singleCharBoxes.length <= 8 && cleanCode.length >= 4) {
      const chars = cleanCode.split("");
      for (let i = 0; i < Math.min(singleCharBoxes.length, chars.length); i++) {
        const box = singleCharBoxes[i];
        box.focus();
        if (nativeSetter && box instanceof HTMLInputElement) {
          nativeSetter.call(box, chars[i]);
        } else {
          box.value = chars[i];
        }
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.dispatchEvent(new Event("change", { bubbles: true }));
      }
      return true;
    }
    return fill(
      selector,
      [
        'input[autocomplete="one-time-code"]',
        'input[name*="otp" i]',
        'input[name*="totp" i]',
        'input[name*="code" i]',
        'input[inputmode="numeric"]',
        'input[type="tel"]',
        'input[type="text"]',
      ],
      cleanCode,
    );
  };
  const filledTotp = cfg.totpCode ? fillOtp(cfg.totpSelector, cfg.totpCode) : false;
  let submitted = false;
  const findSubmit = () => {
    if (cfg.submitSelector) {
      const direct = document.querySelector(cfg.submitSelector);
      if (direct) return direct;
    }
    const byAttr = document.querySelector('button[name="login"], button[type="submit"], div[role="button"][aria-label*="Log in" i], div[role="button"][aria-label*="Sign in" i], div[role="button"][aria-label*="Verify" i]');
    if (byAttr) return byAttr;
    const btns = Array.from(document.querySelectorAll('button, div[role="button"], input[type="submit"]'));
    return btns.find(b => /^(log\\s*in|sign\\s*in|continue|verify|confirm|submit)$/i.test((b.textContent || b.value || "").trim()) && b.getBoundingClientRect().width > 0) || null;
  };
  const btn = findSubmit();
  if (btn && typeof btn.click === "function") {
    btn.click();
    submitted = true;
  } else {
    const pw = passwordEl || document.querySelector('input[type="password"]');
    if (pw && pw.form) {
      pw.form.requestSubmit ? pw.form.requestSubmit() : pw.form.submit();
      submitted = true;
    }
  }
  return { filledUsername, filledPassword, filledTotp, submitted };
}, ${payloadJson});
`;
						const { returnValue } = await runInTab(name, {
							code: fillCode,
							timeoutMs,
							signal,
							session: this.session,
						});
						const rv = (returnValue && typeof returnValue === "object" ? returnValue : {}) as Record<
							string,
							unknown
						>;
						return {
							filledUsername: Boolean(rv.filledUsername),
							filledPassword: Boolean(rv.filledPassword),
							filledTotp: Boolean(rv.filledTotp),
							submitted: Boolean(rv.submitted),
						};
					},
				},
				{
					entryId: params.entry_id.trim(),
					usernameSelector: params.username_selector,
					passwordSelector: params.password_selector,
					totpSelector: params.totp_selector,
					submitSelector: params.submit_selector,
				},
			);

			let postState: { url?: string; title?: string; captchaCheck?: boolean; otpCheck?: boolean; securityCheck?: boolean } = {};
			if (signInResult.submitted) {
				try {
					const startUrl = tab.info.url;
					const settleCode = `
const start = ${JSON.stringify(startUrl)};
const deadline = Date.now() + 1800;
while (Date.now() < deadline) {
  if (page.url() !== start) break;
  await new Promise(r => setTimeout(r, 200));
}
return await page.evaluate(() => {
  const txt = (document.body?.innerText || "").toLowerCase();
  const hasCaptchaFrame = Boolean(
    document.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], iframe[src*="challenges.cloudflare.com" i], .g-recaptcha, .h-captcha, .cf-turnstile')
  );
  const captchaCheck = hasCaptchaFrame || /verify you are human|i'?m not a robot|captcha|cloudflare|human verification|security challenge/.test(txt);
  const hasOtpBoxes =
    Boolean(document.querySelector('input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i]')) ||
    document.querySelectorAll('input[maxlength="1"]').length >= 4;
  const otpCheck = !captchaCheck && (hasOtpBoxes || /verification code|two-factor|2-step|enter the code|6-digit|one-time/.test(txt));
  const securityCheck = captchaCheck || otpCheck || /security check|unusual activity/.test(txt);
  return { url: location.href, title: document.title, captchaCheck, otpCheck, securityCheck };
});
`;
					const { returnValue } = await runInTab(name, {
						code: settleCode,
						timeoutMs: Math.min(timeoutMs, 5_000),
						signal,
						session: this.session,
					});
					if (returnValue && typeof returnValue === "object") {
						postState = returnValue as typeof postState;
						if (postState.url) details.url = postState.url;
					}
				} catch {}
			}

			const summary = [
				`Vault sign-in executed for "${signInResult.entry.label}" (${signInResult.entry.id}) on ${postState.url ?? tab.info.url}`,
				`Username filled: ${signInResult.filledUsername}`,
				`Password filled: ${signInResult.filledPassword}`,
				`TOTP/OTP filled: ${signInResult.filledTotp}`,
				`Submitted: ${signInResult.submitted}`,
				...(postState.title ? [`Page title: ${postState.title}`] : []),
				...(postState.captchaCheck
					? [
							`Notice: CAPTCHA / "Verify you are human" challenge detected. Do NOT retry or bypass headlessly — immediately call browser(action="human_login", url="${postState.url ?? tab.info.url}") so the user can complete the verification box directly.`,
						]
					: postState.otpCheck
						? [
								`Notice: Verification code / OTP box detected. Call vault(action="request_otp", origin="${(() => {
									try {
										return new URL(postState.url ?? tab.info.url).origin;
									} catch {
										return postState.url ?? tab.info.url;
									}
								})()}", label="${signInResult.entry.label}", reason="Enter verification code") to prompt the user in the terminal (not saved to Vault), then immediately call browser(action="vault_fill", entry_id="otp:...") to fill the box(es).`,
							]
						: postState.securityCheck
							? [
									`Notice: Site is showing a security/verification check. Call browser(action="human_login", url="${postState.url ?? tab.info.url}") or let the user take control in /browsercast.`,
								]
							: []),
			].join("\n");
			details.result = summary;
			return toolResult(details).text(summary).done();
		} finally {
			vault.close();
		}
	}

	/**
	 * Open a visible Chromium window backed by Aery's persistent browser profile
	 * so the user can sign in via Google SSO ("Continue with Google"), OAuth,
	 * passkeys, or 2FA without sharing their Google password with Aery.
	 */
	async #humanLogin(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		onUpdate?: AgentToolUpdateCallback<BrowserToolDetails>,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const existingTab = getTab(name);
		const targetUrl = params.url?.trim() || existingTab?.info.url;
		if (!targetUrl) {
			throw new ToolError("Missing required parameter 'url' (or open a tab first) for action 'human_login'.");
		}
		await assertPublicUrl(targetUrl);

		const isWaWeb = isWhatsAppWebUrl(targetUrl);
		const profileDir = isWaWeb ? path.join(getAgentDir(), "whatsapp-web-profile") : getBrowserProfileDir();
		// Release headless tabs first so the persistent profile SingletonLock is free.
		await dropHeadlessTabs();
		await dropHeadlessTabsForProfile(profileDir);
		const waitMs = Math.min(Math.max((params.timeout ?? 180) * 1000, 15_000), 300_000);

		const browser = await launchHeadlessBrowser({
			headless: false,
			userDataDir: profileDir,
			viewport: params.viewport ? { ...params.viewport, deviceScaleFactor: params.viewport.scale ?? 1 } : undefined,
		});
		let lastUrl = targetUrl;
		let linkedMarkerWritten = false;
		try {
			const pages = await browser.pages();
			const page = pages[0] ?? (await browser.newPage());
			ProjectorBridge.getInstance().registerPage(`human_login:${name}`, `Human Login (${name})`, page);
			await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
			onUpdate?.({
				content: [
					{
						type: "text",
						text: `🌐 Opened visible browser for Google/SSO sign-in: ${targetUrl}\nComplete sign-in (e.g. "Continue with Google" / 2FA), then close the browser window when done.`,
					},
				],
				details: { ...details, url: targetUrl, browser: "headless" },
			});

			const deadline = Date.now() + waitMs;
			while (Date.now() < deadline) {
				if (signal?.aborted) {
					throw new ToolAbortError();
				}
				if (!browser.connected) break;
				try {
					const current = page.url();
					if (current && current !== "about:blank") lastUrl = current;
					if (isWaWeb && !linkedMarkerWritten) {
						const ready = await page
							.evaluate(
								() =>
									Boolean((document as any).querySelector("#pane-side")) ||
									Boolean((document as any).querySelector('div[aria-label="Chat list"]')),
							)
							.catch(() => false);
						if (ready) {
							fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
							fs.writeFileSync(path.join(profileDir, ".linked"), new Date().toISOString(), { mode: 0o600 });
							linkedMarkerWritten = true;
						}
					}
				} catch {
					// Page may have navigated or closed
				}
				await new Promise(r => setTimeout(r, 750));
			}
		} finally {
			if (browser.connected) {
				await browser.close().catch(() => {});
			}
		}

		details.url = lastUrl;
		details.browser = "headless";
		return toolResult(details)
			.text(
				`Completed interactive Google/SSO login (last URL: ${lastUrl}). Session cookies are saved in Aery's persistent browser profile; call browser(action="open", url="${lastUrl}") to continue.`,
			)
			.done();
	}

	async #runScript(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		if (!params.code?.trim()) {
			throw new ToolError("Missing required parameter 'code' for action 'run_script'.");
		}
		const tab = getTab(name);
		if (!tab) {
			throw new ToolError(`No open browser tab named ${JSON.stringify(name)}. Call browser(action="open", ...) first.`);
		}
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;

		const collectedScreenshots: ScreenshotResult[] = [];
		const scriptTimeoutMs = Math.min(timeoutMs, SCRIPT_LIMITS.maxTimeoutMs);

		const executor = async (method: string, args: unknown[]): Promise<unknown> => {
			let tabCode: string;
			switch (method) {
				case "url":
					tabCode = "return tab.url();";
					break;
				case "title":
					tabCode = "return await tab.title();";
					break;
				case "observe": {
					const opts = args[0] && typeof args[0] === "object" ? args[0] : {};
					tabCode = `return await tab.observe(${JSON.stringify(opts)});`;
					break;
				}
				case "extract": {
					const fmt = typeof args[0] === "string" ? args[0] : "markdown";
					tabCode = `return await tab.extract(${JSON.stringify(fmt)});`;
					break;
				}
				case "text": {
					const sel = String(args[0] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "text(selector) requires a selector", true);
					tabCode = `
const val = await page.evaluate((s) => {
  const el = document.querySelector(s);
  return el ? (el.textContent || "") : null;
}, ${JSON.stringify(sel)});
if (val === null) throw Object.assign(new Error("Element not found: " + ${JSON.stringify(sel)}), { code: "ELEMENT_NOT_FOUND" });
return val;
`;
					break;
				}
				case "exists": {
					const sel = String(args[0] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "exists(selector) requires a selector", true);
					tabCode = `return await page.evaluate((s) => Boolean(document.querySelector(s)), ${JSON.stringify(sel)});`;
					break;
				}
				case "attribute": {
					const sel = String(args[0] ?? "");
					const attr = String(args[1] ?? "");
					if (!sel || !attr) {
						throw new ScriptError("INVALID_ARGUMENT", "attribute(selector, attr) requires selector and attr", true);
					}
					tabCode = `return await page.evaluate((s, a) => { const el = document.querySelector(s); return el ? el.getAttribute(a) : null; }, ${JSON.stringify(sel)}, ${JSON.stringify(attr)});`;
					break;
				}
				case "waitFor": {
					const sel = String(args[0] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "waitFor(selector) requires a selector", true);
					tabCode = `const h = await tab.waitFor(${JSON.stringify(sel)}); await h?.dispose?.().catch(() => {}); return true;`;
					break;
				}
				case "goto": {
					const targetUrl = String(args[0] ?? "");
					if (!targetUrl) throw new ScriptError("INVALID_ARGUMENT", "goto(url) requires a URL", true);
					if (targetUrl !== "about:blank" && process.env.AERY_ALLOW_PRIVATE_NET !== "1") {
						const isLocalDev = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(targetUrl);
						if (!isLocalDev || process.env.AERY_STRICT_EGRESS === "1") {
							await assertPublicUrl(targetUrl);
						}
					}
					const opts = args[1] && typeof args[1] === "object" ? args[1] : undefined;
					tabCode = opts
						? `await tab.goto(${JSON.stringify(targetUrl)}, ${JSON.stringify(opts)}); return tab.url();`
						: `await tab.goto(${JSON.stringify(targetUrl)}); return tab.url();`;
					break;
				}
				case "click": {
					const sel = String(args[0] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "click(selector) requires a selector", true);
					tabCode = `await tab.click(${JSON.stringify(sel)}); return true;`;
					break;
				}
				case "clickElement": {
					const idx = Number(args[0]);
					if (!Number.isFinite(idx) || idx < 1) {
						throw new ScriptError("INVALID_ARGUMENT", "clickElement(index) requires a 1-based index", true);
					}
					tabCode = `return await tab.clickElement(${Math.trunc(idx)});`;
					break;
				}
				case "fill": {
					const sel = String(args[0] ?? "");
					const val = String(args[1] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "fill(selector, value) requires a selector", true);
					tabCode = `await tab.fill(${JSON.stringify(sel)}, ${JSON.stringify(val)}); return true;`;
					break;
				}
				case "type": {
					const sel = String(args[0] ?? "");
					const txt = String(args[1] ?? "");
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "type(selector, text) requires a selector", true);
					tabCode = `await tab.type(${JSON.stringify(sel)}, ${JSON.stringify(txt)}); return true;`;
					break;
				}
				case "press": {
					const key = String(args[0] ?? "");
					if (!key) throw new ScriptError("INVALID_ARGUMENT", "press(key) requires a key name", true);
					const opts = args[1] && typeof args[1] === "object" ? args[1] : undefined;
					tabCode = opts
						? `await tab.press(${JSON.stringify(key)}, ${JSON.stringify(opts)}); return true;`
						: `await tab.press(${JSON.stringify(key)}); return true;`;
					break;
				}
				case "select": {
					const sel = String(args[0] ?? "");
					const vals = args.slice(1).map(v => String(v));
					if (!sel) throw new ScriptError("INVALID_ARGUMENT", "select(selector, ...values) requires a selector", true);
					tabCode = `return await tab.select(${JSON.stringify(sel)}, ...${JSON.stringify(vals)});`;
					break;
				}
				case "scroll": {
					const dx = Number(args[0] ?? 0);
					const dy = Number(args[1] ?? 0);
					tabCode = `await tab.scroll(${Number.isFinite(dx) ? dx : 0}, ${Number.isFinite(dy) ? dy : 0}); return true;`;
					break;
				}
				case "screenshot": {
					const opts = args[0] && typeof args[0] === "object" ? args[0] : {};
					tabCode = `return await tab.screenshot(${JSON.stringify(opts)});`;
					break;
				}
				case "webmcpListTools":
					tabCode = "return await tab.webmcpListTools();";
					break;
				case "webmcpCallTool": {
					const toolName = String(args[0] ?? "");
					const toolArgs = args[1] && typeof args[1] === "object" ? args[1] : {};
					tabCode = `return await tab.webmcpCallTool(${JSON.stringify(toolName)}, ${JSON.stringify(toolArgs)}, ${scriptTimeoutMs});`;
					break;
				}
				default:
					throw new ScriptError("POLICY_DENIED", `Unsupported script method: ${method}`, false);
			}

			const runRes = await runInTab(name, {
				code: tabCode,
				timeoutMs: scriptTimeoutMs,
				signal,
				session: this.session,
			});
			if (method === "goto" && typeof runRes.returnValue === "string") {
				details.url = runRes.returnValue;
			}
			if (runRes.screenshots.length > 0) {
				collectedScreenshots.push(...runRes.screenshots);
			}
			return runRes.returnValue;
		};

		try {
			const scriptOutcome = await runBoundedBrowserScript({
				code: params.code,
				timeoutMs: scriptTimeoutMs,
				signal,
				executor,
			});

			if (collectedScreenshots.length > 0) {
				details.screenshots = collectedScreenshots;
			}
			details.scriptStats = scriptOutcome.stats;
			details.scriptLedger = scriptOutcome.ledger;

			const payloadJson = JSON.stringify(
				{
					result: scriptOutcome.result ?? null,
					logs: scriptOutcome.logs,
					stats: scriptOutcome.stats,
					ledger: scriptOutcome.ledger,
				},
				null,
				2,
			);
			const wrapped = wrapUntrustedData(`browser-script:${details.url ?? name}`, payloadJson);
			const capped = await enforceInlineByteCap(wrapped, {
				label: "browser script output",
				saveArtifact: full => saveBrowserOutputArtifact(this.session, full),
			});
			details.result = capped;
			return toolResult(details).text(capped).done();
		} catch (err) {
			if (err instanceof ScriptError) {
				if (err.stats) details.scriptStats = err.stats;
				if (err.ledger) details.scriptLedger = err.ledger;
				throw new ToolError(`Bounded script aborted [${err.code}]: ${err.message}`);
			}
			throw err;
		}
	}

	async #webmcpListTools(
		name: string,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const tab = getTab(name);
		if (!tab) {
			throw new ToolError(`No open browser tab named ${JSON.stringify(name)}. Call browser(action="open", ...) first.`);
		}
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;

		const { returnValue } = await runInTab(name, {
			code: "return await tab.webmcpListTools();",
			timeoutMs,
			signal,
			session: this.session,
		});
		const serialized = stringifyReturnValue(returnValue);
		const wrapped = wrapUntrustedData(`webmcp:${tab.info.url}`, serialized);
		const capped = await enforceInlineByteCap(wrapped, {
			label: "webmcp tool list",
			saveArtifact: full => saveBrowserOutputArtifact(this.session, full),
		});
		details.result = capped;
		return toolResult(details).text(capped).done();
	}

	async #webmcpCallTool(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const toolName = params.tool_name?.trim();
		if (!toolName) {
			throw new ToolError("Missing required parameter 'tool_name' for action 'webmcp_call_tool'.");
		}
		const tab = getTab(name);
		if (!tab) {
			throw new ToolError(`No open browser tab named ${JSON.stringify(name)}. Call browser(action="open", ...) first.`);
		}
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;

		const args = params.tool_args ?? {};
		const { returnValue } = await runInTab(name, {
			code: `return await tab.webmcpCallTool(${JSON.stringify(toolName)}, ${JSON.stringify(args)}, ${timeoutMs});`,
			timeoutMs,
			signal,
			session: this.session,
		});
		const serialized = stringifyReturnValue(returnValue);
		const wrapped = wrapUntrustedData(`webmcp:${tab.info.url}:${toolName}`, serialized);
		const capped = await enforceInlineByteCap(wrapped, {
			label: "webmcp tool result",
			saveArtifact: full => saveBrowserOutputArtifact(this.session, full),
		});
		details.result = capped;
		return toolResult(details).text(capped).done();
	}

	#listChromeSites(params: BrowserParams, details: BrowserToolDetails): AgentToolResult<BrowserToolDetails> {
		const profileArg = params.profile?.trim();
		const isDirPath = Boolean(profileArg && (profileArg.includes("/") || profileArg.includes("\\")));
		const listed = listChromeCookieSites(
			isDirPath ? { profileDir: profileArg } : { profile: profileArg },
		);
		const summary = [
			`Chrome profile: ${listed.profile.displayName} (${listed.profile.profileDir})`,
			`Excluded: Google and corporate auth domains are filtered out (use human_login instead).`,
			...(listed.sites.length === 0
				? ["No importable third-party sites found."]
				: listed.sites.slice(0, 60).map(s => `- ${s.site} (${s.cookieCount} cookies)`)),
		].join("\n");
		details.result = summary;
		return toolResult(details).text(summary).done();
	}

	async #importCookies(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const rawSite = params.site?.trim();
		if (!rawSite) {
			throw new ToolError("Missing required parameter 'site' for action 'import_cookies'.");
		}
		if (isExcludedGoogleAuthSite(rawSite)) {
			throw new ToolError(
				`Refused Chrome cookie import for excluded Google/corporate domain ${JSON.stringify(rawSite)}. Use browser(action="human_login") instead.`,
			);
		}
		const tab = getTab(name);
		if (!tab) {
			throw new ToolError(`No open browser tab named ${JSON.stringify(name)}. Open the target site first.`);
		}
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;
		details.site = rawSite;

		const profileArg = params.profile?.trim();
		const isDirPath = Boolean(profileArg && (profileArg.includes("/") || profileArg.includes("\\")));
		const extracted = extractChromeCookiesForSite(
			rawSite,
			isDirPath ? { profileDir: profileArg } : { profile: profileArg },
		);
		details.site = extracted.site;

		if (ctx?.hasUI && ctx.ui) {
			const APPROVE = `✓ Import ${extracted.cookies.length} cookie(s) for ${extracted.site}`;
			const CANCEL = "✖ Cancel";
			const choice = await ctx.ui.select(
				`Allow Aery to import ${extracted.cookies.length} Chrome cookies from "${extracted.profile.displayName}" for ${extracted.site} into tab "${name}"?`,
				[APPROVE, CANCEL],
				{ signal },
			);
			if (choice !== APPROVE) {
				throw new ToolError("User cancelled Chrome cookie import.");
			}
		}

		let imported = 0;
		if (extracted.cookies.length > 0) {
			const res = await runInTab(name, {
				code: `return await tab.importCookies(${JSON.stringify(extracted.cookies)});`,
				timeoutMs,
				signal,
				session: this.session,
			});
			const rv = res.returnValue as { imported?: number } | undefined;
			imported = typeof rv?.imported === "number" ? rv.imported : extracted.cookies.length;
		}

		// Never return raw cookie values to the model - metadata summary only.
		const summary = [
			`Imported ${imported} cookie(s) for ${extracted.site} into tab ${JSON.stringify(name)}.`,
			`Source profile: ${extracted.profile.displayName} (${extracted.profile.name})`,
			...(extracted.skipped > 0 ? [`Skipped: ${extracted.skipped} unreadable/excluded cookie(s)`] : []),
		].join("\n");
		details.result = summary;
		return toolResult(details).text(summary).done();
	}

	async #verifyStateAction(
		name: string,
		params: BrowserParams,
		details: BrowserToolDetails,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<AgentToolResult<BrowserToolDetails>> {
		const predicates = (params.expect ?? []) as BrowserVerifyPredicate[];
		if (predicates.length === 0) {
			throw new ToolError("verify_state requires 1-8 predicates in 'expect'.");
		}
		const tab = getTab(name);
		if (tab) {
			details.browser = tab.browser.kind.kind;
			details.url = tab.info.url;
		}
		const sampleScript = buildBrowserSampleScript(predicates);
		const verifyRes = await runBrowserVerifyLoop({
			expect: predicates,
			timeoutMs: Math.min(timeoutMs, 30_000),
			stableSamples: params.stable_samples ?? 1,
			sampleFn: async () => {
				const res = await runInTab(name, {
					code: sampleScript,
					timeoutMs: Math.min(timeoutMs, 5_000),
					signal,
					session: this.session,
				});
				return (res.returnValue ?? {
					url: "",
					title: "",
					bodyText: "",
					existingSelectors: {},
					visibleSelectors: {},
				}) as BrowserDomSample;
			},
		});
		details.url = verifyRes.url || details.url;
		const summary = [
			`browser verify_state: ${verifyRes.satisfied ? "satisfied" : "unsatisfied"} (${verifyRes.samplesChecked} sample(s), ${verifyRes.consecutiveSatisfied} consecutive, ${verifyRes.elapsedMs}ms)`,
			`URL: ${verifyRes.url} | Title: ${verifyRes.title}`,
			...verifyRes.predicates.map(p => `  [${p.index}] ${p.satisfied ? "satisfied" : "unsatisfied"}: ${p.detail}`),
		].join("\n");
		details.result = summary;
		return toolResult(details).text(summary).done();
	}
}

function describeBrowser(handle: BrowserHandle): string {
	switch (handle.kind.kind) {
		case "headless":
			return `headless browser (${handle.kind.headless ? "hidden" : "visible"})`;
		case "spawned":
			return `spawned ${handle.kind.path} (pid ${handle.pid ?? "?"})`;
		case "connected":
			return `connected ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
	}
}

function describeKind(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `headless ${kind.headless ? "hidden" : "visible"}`;
		case "spawned":
			return `spawned:${kind.path}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
	}
}

function sameBrowserKind(a: BrowserKind, b: BrowserKind): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "headless" && b.kind === "headless") {
		return a.headless === b.headless && (a.profileDir ?? "") === (b.profileDir ?? "");
	}
	if (a.kind === "spawned" && b.kind === "spawned") return a.path === b.path;
	if (a.kind === "connected" && b.kind === "connected") return a.cdpUrl === b.cdpUrl;
	return false;
}

function stringifyReturnValue(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

async function saveBrowserOutputArtifact(
	session: import("../tools").ToolSession,
	originalText: string,
): Promise<string | undefined> {
	try {
		const alloc = await session.allocateOutputArtifact?.("browser-original");
		if (!alloc?.path || !alloc.id) return undefined;
		await Bun.write(alloc.path, originalText);
		return alloc.id;
	} catch (_e) {
		return undefined;
	}
}
