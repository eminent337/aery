/**
 * Browser Screenshot Hash-Deduplication & Deterministic `verify_state`.
 *
 * Ported from Claude Desktop (`capturePreviewScreenshotIfChanged`) and Cua
 * (`verify_state`) to make Aery's headless/CDP `browser` tool leaner and
 * more deterministic:
 *  - `BrowserScreenshotDedup`: hashes image payloads (`sha256`) per tab and
 *    replaces identical consecutive screenshots with a 1-line notice unless
 *    `force: true` is passed.
 *  - `runBrowserVerifyLoop`: polls DOM/URL/title/text predicates across
 *    `stable_samples` (`1..5`) consecutive samples in one tool call.
 */

import crypto from "node:crypto";

export interface BrowserVerifyPredicate {
	url_contains?: string;
	title_contains?: string;
	selector_exists?: string;
	selector_visible?: string;
	text_contains?: string;
	text_not_contains?: string;
}

export interface BrowserDomSample {
	url: string;
	title: string;
	bodyText: string;
	existingSelectors: Record<string, boolean>;
	visibleSelectors: Record<string, boolean>;
}

export interface BrowserPredicateEval {
	index: number;
	satisfied: boolean;
	detail: string;
}

export interface BrowserVerifyResult {
	satisfied: boolean;
	samplesChecked: number;
	consecutiveSatisfied: number;
	elapsedMs: number;
	url: string;
	title: string;
	predicates: BrowserPredicateEval[];
}

export class BrowserScreenshotDedup {
	#lastHashByTab = new Map<string, string>();

	deduplicateDisplays<T extends { type: string; data?: string; text?: string }>(
		tabName: string,
		displays: T[],
		force = false,
	): { items: Array<T | { type: "text"; text: string }>; deduplicatedCount: number } {
		let deduplicatedCount = 0;
		const items: Array<T | { type: "text"; text: string }> = [];

		for (const item of displays) {
			if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
				const hash = crypto.createHash("sha256").update(item.data).digest("hex");
				const prev = this.#lastHashByTab.get(tabName);
				this.#lastHashByTab.set(tabName, hash);
				if (!force && prev === hash) {
					deduplicatedCount += 1;
					items.push({
						type: "text",
						text: `[Screenshot unchanged since last capture on tab "${tabName}" — pass force=true to re-emit]`,
					});
					continue;
				}
			}
			items.push(item);
		}
		return { items, deduplicatedCount };
	}

	clearTab(tabName: string): void {
		this.#lastHashByTab.delete(tabName);
	}
}

export function evaluateBrowserPredicates(
	predicates: BrowserVerifyPredicate[],
	sample: BrowserDomSample,
): { allSatisfied: boolean; evaluations: BrowserPredicateEval[] } {
	const evaluations: BrowserPredicateEval[] = [];
	let allSatisfied = true;

	for (let i = 0; i < predicates.length; i++) {
		const p = predicates[i];
		let satisfied = true;
		let detail = "matched";

		if (p.url_contains !== undefined && !sample.url.toLowerCase().includes(p.url_contains.toLowerCase())) {
			satisfied = false;
			detail = `URL "${sample.url}" lacks "${p.url_contains}"`;
		} else if (
			p.title_contains !== undefined &&
			!sample.title.toLowerCase().includes(p.title_contains.toLowerCase())
		) {
			satisfied = false;
			detail = `Title "${sample.title}" lacks "${p.title_contains}"`;
		} else if (p.selector_exists !== undefined && !sample.existingSelectors[p.selector_exists]) {
			satisfied = false;
			detail = `Selector "${p.selector_exists}" not found`;
		} else if (p.selector_visible !== undefined && !sample.visibleSelectors[p.selector_visible]) {
			satisfied = false;
			detail = `Selector "${p.selector_visible}" not visible`;
		} else if (
			p.text_contains !== undefined &&
			!sample.bodyText.toLowerCase().includes(p.text_contains.toLowerCase())
		) {
			satisfied = false;
			detail = `Page text lacks "${p.text_contains}"`;
		} else if (
			p.text_not_contains !== undefined &&
			sample.bodyText.toLowerCase().includes(p.text_not_contains.toLowerCase())
		) {
			satisfied = false;
			detail = `Page text unexpectedly contains "${p.text_not_contains}"`;
		}

		if (!satisfied) allSatisfied = false;
		evaluations.push({ index: i, satisfied, detail });
	}

	return { allSatisfied, evaluations };
}

export function buildBrowserSampleScript(predicates: BrowserVerifyPredicate[]): string {
	const selectors = Array.from(
		new Set(
			predicates
				.flatMap(p => [p.selector_exists, p.selector_visible])
				.filter((s): s is string => typeof s === "string" && s.length > 0),
		),
	);
	return `return await tab.evaluate((sels) => {
		const existingSelectors = {};
		const visibleSelectors = {};
		for (const sel of sels) {
			const el = document.querySelector(sel);
			existingSelectors[sel] = Boolean(el);
			if (el) {
				const r = el.getBoundingClientRect();
				const st = getComputedStyle(el);
				visibleSelectors[sel] = r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
			} else {
				visibleSelectors[sel] = false;
			}
		}
		return {
			url: location.href,
			title: document.title || "",
			bodyText: (document.body?.innerText || "").slice(0, 32000),
			existingSelectors,
			visibleSelectors,
		};
	}, ${JSON.stringify(selectors)});`;
}

export async function runBrowserVerifyLoop(options: {
	expect: BrowserVerifyPredicate[];
	timeoutMs?: number;
	stableSamples?: number;
	pollIntervalMs?: number;
	sampleFn: () => Promise<BrowserDomSample>;
}): Promise<BrowserVerifyResult> {
	const timeoutMs = Math.max(0, Math.min(30_000, options.timeoutMs ?? 5_000));
	const stableSamples = Math.max(1, Math.min(5, options.stableSamples ?? 1));
	const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 200);
	const start = Date.now();

	let samplesChecked = 0;
	let consecutiveSatisfied = 0;
	let lastSample: BrowserDomSample = {
		url: "",
		title: "",
		bodyText: "",
		existingSelectors: {},
		visibleSelectors: {},
	};
	let lastEvals: BrowserPredicateEval[] = [];

	while (true) {
		lastSample = await options.sampleFn();
		const evaluated = evaluateBrowserPredicates(options.expect, lastSample);
		samplesChecked += 1;
		lastEvals = evaluated.evaluations;

		if (evaluated.allSatisfied) {
			consecutiveSatisfied += 1;
			if (consecutiveSatisfied >= stableSamples) {
				return {
					satisfied: true,
					samplesChecked,
					consecutiveSatisfied,
					elapsedMs: Date.now() - start,
					url: lastSample.url,
					title: lastSample.title,
					predicates: lastEvals,
				};
			}
		} else {
			consecutiveSatisfied = 0;
		}

		const elapsed = Date.now() - start;
		if (timeoutMs === 0 || elapsed >= timeoutMs) {
			return {
				satisfied: false,
				samplesChecked,
				consecutiveSatisfied,
				elapsedMs: elapsed,
				url: lastSample.url,
				title: lastSample.title,
				predicates: lastEvals,
			};
		}

		await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, timeoutMs - elapsed)));
	}
}
