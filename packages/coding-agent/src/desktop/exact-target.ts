/**
 * Cua-inspired fail-closed ExactWindowTarget, one-use `capture_id` registry,
 * and deterministic tri-valued `verify_state` predicate evaluator.
 *
 * Design principles ported from `trycua/cua` (`cua-driver-core`):
 *  - One-use `capture_id`: every visual observation binds to an exact window
 *    identity `(pid, windowAddress, windowTitle)` and can authorize at most one
 *    capture-derived mutating action before expiring or being invalidated by
 *    focus/window mismatch.
 *  - Tri-valued `verify_state`: predicates evaluate to `"satisfied"`,
 *    `"unsatisfied"`, or `"unknown"` — `"unknown"` NEVER implies success.
 *    Supports `1..8` predicates combined with logical AND across `stable_samples`
 *    consecutive polls (`1..5`) within `timeout_ms` (`0..10000`).
 */

import crypto from "node:crypto";

export interface CaptureWindowIdentity {
	windowAddress?: string;
	windowTitle?: string;
	appName?: string;
	pid?: number;
}

export interface RegisteredCapture extends CaptureWindowIdentity {
	captureId: string;
	createdAt: number;
	used: boolean;
}

export type CaptureConsumeResult =
	| { ok: true; capture: RegisteredCapture }
	| {
			ok: false;
			reason: "not_found" | "already_consumed" | "stale" | "window_mismatch";
			message: string;
	  };

const DEFAULT_CAPTURE_MAX_AGE_MS = 15_000;
const MAX_STORED_CAPTURES = 64;

export class CaptureTargetRegistry {
	#captures = new Map<string, RegisteredCapture>();

	registerCapture(identity: CaptureWindowIdentity, now = Date.now()): string {
		// Evict oldest entries to keep memory bounded
		if (this.#captures.size >= MAX_STORED_CAPTURES) {
			const oldestKey = this.#captures.keys().next().value;
			if (oldestKey) this.#captures.delete(oldestKey);
		}
		const captureId = `cap_${crypto.randomBytes(6).toString("hex")}`;
		this.#captures.set(captureId, {
			...identity,
			captureId,
			createdAt: now,
			used: false,
		});
		return captureId;
	}

	consumeCapture(
		captureId: string,
		liveTarget?: CaptureWindowIdentity,
		options?: { now?: number; maxAgeMs?: number },
	): CaptureConsumeResult {
		const entry = this.#captures.get(captureId);
		if (!entry) {
			return {
				ok: false,
				reason: "not_found",
				message: `Unknown or expired capture_id "${captureId}". Re-observe with live_eye or screenshot first.`,
			};
		}
		if (entry.used) {
			return {
				ok: false,
				reason: "already_consumed",
				message: `capture_id "${captureId}" has already been consumed by a prior action (one-use enforcement). Re-observe before acting again.`,
			};
		}
		const now = options?.now ?? Date.now();
		const maxAgeMs = options?.maxAgeMs ?? DEFAULT_CAPTURE_MAX_AGE_MS;
		if (now - entry.createdAt > maxAgeMs) {
			return {
				ok: false,
				reason: "stale",
				message: `capture_id "${captureId}" is stale (${now - entry.createdAt}ms > ${maxAgeMs}ms). Re-observe before acting.`,
			};
		}
		if (liveTarget) {
			if (entry.windowAddress && liveTarget.windowAddress && entry.windowAddress !== liveTarget.windowAddress) {
				return {
					ok: false,
					reason: "window_mismatch",
					message: `capture_id "${captureId}" belongs to window "${entry.windowAddress}", but active window is "${liveTarget.windowAddress}".`,
				};
			}
			if (entry.pid && liveTarget.pid && entry.pid !== liveTarget.pid) {
				return {
					ok: false,
					reason: "window_mismatch",
					message: `capture_id "${captureId}" belongs to PID ${entry.pid}, but active window PID is ${liveTarget.pid}.`,
				};
			}
			if (
				!entry.windowAddress &&
				!entry.pid &&
				entry.windowTitle &&
				liveTarget.windowTitle &&
				entry.windowTitle !== liveTarget.windowTitle
			) {
				return {
					ok: false,
					reason: "window_mismatch",
					message: `capture_id "${captureId}" belongs to "${entry.windowTitle}", but active window is "${liveTarget.windowTitle}".`,
				};
			}
		}

		entry.used = true;
		return { ok: true, capture: entry };
	}

	clear(): void {
		this.#captures.clear();
	}
}

export type TriStateOutcome = "satisfied" | "unsatisfied" | "unknown";

export interface WindowVerifyPredicate {
	title_contains?: string;
	title_equals?: string;
	app_contains?: string;
	focused?: boolean;
	visible?: boolean;
	pid?: number;
}

export interface ElementVerifyPredicate {
	role?: string;
	name?: string;
	name_contains?: string;
	exists?: boolean;
	enabled?: boolean;
	focused?: boolean;
	checked?: boolean;
	value_contains?: string;
}

export interface TextVerifyPredicate {
	contains?: string;
	not_contains?: string;
	case_sensitive?: boolean;
}

export interface VerifyStatePredicate {
	window?: WindowVerifyPredicate;
	element?: ElementVerifyPredicate;
	text?: TextVerifyPredicate;
}

export interface VerifyWindowSample {
	title?: string;
	app?: string;
	pid?: number;
	focused?: boolean;
	visible?: boolean;
}

export interface VerifyElementNode {
	role?: string;
	name?: string;
	value?: string;
	enabled?: boolean;
	focused?: boolean;
	checked?: boolean;
	states?: string[];
	children?: VerifyElementNode[];
}

export interface VerifyStateSample {
	window?: VerifyWindowSample | null;
	accessibilityRoot?: VerifyElementNode | null;
	accessibilityAvailable?: boolean;
	ocrText?: string | null;
}

export interface PredicateEvaluation {
	index: number;
	status: TriStateOutcome;
	detail: string;
}

export interface VerifyStateResult {
	status: TriStateOutcome;
	satisfied: boolean;
	samplesChecked: number;
	consecutiveSatisfied: number;
	elapsedMs: number;
	predicates: PredicateEvaluation[];
}

function flattenElements(root: VerifyElementNode | null | undefined): VerifyElementNode[] {
	if (!root) return [];
	const out: VerifyElementNode[] = [root];
	if (Array.isArray(root.children)) {
		for (const child of root.children) {
			out.push(...flattenElements(child));
		}
	}
	return out;
}

function hasState(node: VerifyElementNode, flag: string): boolean | undefined {
	if (flag === "enabled" && typeof node.enabled === "boolean") return node.enabled;
	if (flag === "focused" && typeof node.focused === "boolean") return node.focused;
	if (flag === "checked" && typeof node.checked === "boolean") return node.checked;
	if (Array.isArray(node.states)) {
		const lower = node.states.map(s => s.toLowerCase());
		if (flag === "enabled") {
			if (lower.includes("disabled")) return false;
			if (lower.includes("enabled") || lower.includes("sensitive")) return true;
		}
		if (lower.includes(flag)) return true;
	}
	return undefined;
}

function evalWindowPredicate(pred: WindowVerifyPredicate, win: VerifyWindowSample | null | undefined): PredicateEvaluation {
	if (!win) {
		return { index: 0, status: "unknown", detail: "Target window metadata unavailable" };
	}
	if (pred.pid !== undefined && win.pid !== pred.pid) {
		return { index: 0, status: "unsatisfied", detail: `Expected PID ${pred.pid}, got ${win.pid ?? "unknown"}` };
	}
	if (pred.title_equals !== undefined) {
		if (win.title === undefined) return { index: 0, status: "unknown", detail: "Window title unknown" };
		if (win.title !== pred.title_equals) {
			return { index: 0, status: "unsatisfied", detail: `Title "${win.title}" !== "${pred.title_equals}"` };
		}
	}
	if (pred.title_contains !== undefined) {
		if (win.title === undefined) return { index: 0, status: "unknown", detail: "Window title unknown" };
		if (!win.title.toLowerCase().includes(pred.title_contains.toLowerCase())) {
			return { index: 0, status: "unsatisfied", detail: `Title "${win.title}" lacks "${pred.title_contains}"` };
		}
	}
	if (pred.app_contains !== undefined) {
		if (win.app === undefined) return { index: 0, status: "unknown", detail: "Window app name unknown" };
		if (!win.app.toLowerCase().includes(pred.app_contains.toLowerCase())) {
			return { index: 0, status: "unsatisfied", detail: `App "${win.app}" lacks "${pred.app_contains}"` };
		}
	}
	if (pred.focused !== undefined) {
		if (win.focused === undefined) return { index: 0, status: "unknown", detail: "Window focus state unknown" };
		if (win.focused !== pred.focused) {
			return { index: 0, status: "unsatisfied", detail: `Expected focused=${pred.focused}, got ${win.focused}` };
		}
	}
	if (pred.visible !== undefined) {
		if (win.visible === undefined) return { index: 0, status: "unknown", detail: "Window visibility unknown" };
		if (win.visible !== pred.visible) {
			return { index: 0, status: "unsatisfied", detail: `Expected visible=${pred.visible}, got ${win.visible}` };
		}
	}
	return { index: 0, status: "satisfied", detail: `Window matched (${win.title ?? win.app ?? "ok"})` };
}

function evalElementPredicate(
	pred: ElementVerifyPredicate,
	sample: VerifyStateSample,
): PredicateEvaluation {
	if (!sample.accessibilityAvailable || !sample.accessibilityRoot) {
		return { index: 0, status: "unknown", detail: "Accessibility tree unavailable" };
	}
	const nodes = flattenElements(sample.accessibilityRoot);
	const matches = nodes.filter(node => {
		if (pred.role && (node.role ?? "").toLowerCase() !== pred.role.toLowerCase()) return false;
		if (pred.name !== undefined && node.name !== pred.name) return false;
		if (
			pred.name_contains !== undefined &&
			!(node.name ?? "").toLowerCase().includes(pred.name_contains.toLowerCase())
		) {
			return false;
		}
		return true;
	});

	if (pred.exists === false) {
		// Conservative: absence is "unknown" unless tree walk succeeded with >= 1 root
		return matches.length > 0
			? { index: 0, status: "unsatisfied", detail: `Found ${matches.length} matching element(s) when exists=false` }
			: { index: 0, status: "unknown", detail: "Absence cannot be proven exhaustively across accessibility backends" };
	}

	if (matches.length === 0) {
		return { index: 0, status: "unsatisfied", detail: "No matching accessibility element found" };
	}

	for (const node of matches) {
		if (pred.enabled !== undefined) {
			const val = hasState(node, "enabled");
			if (val === undefined) return { index: 0, status: "unknown", detail: "Element enabled state unknown" };
			if (val !== pred.enabled) continue;
		}
		if (pred.focused !== undefined) {
			const val = hasState(node, "focused");
			if (val === undefined) return { index: 0, status: "unknown", detail: "Element focused state unknown" };
			if (val !== pred.focused) continue;
		}
		if (pred.checked !== undefined) {
			const val = hasState(node, "checked");
			if (val === undefined) return { index: 0, status: "unknown", detail: "Element checked state unknown" };
			if (val !== pred.checked) continue;
		}
		if (pred.value_contains !== undefined) {
			const val = node.value ?? "";
			if (!val.toLowerCase().includes(pred.value_contains.toLowerCase())) continue;
		}
		return { index: 0, status: "satisfied", detail: `Element matched (${node.role ?? "node"} "${node.name ?? ""}")` };
	}

	return { index: 0, status: "unsatisfied", detail: "Element found but state predicates did not match" };
}

function evalTextPredicate(pred: TextVerifyPredicate, ocrText: string | null | undefined): PredicateEvaluation {
	if (ocrText === null || ocrText === undefined) {
		return { index: 0, status: "unknown", detail: "OCR text unavailable" };
	}
	const haystack = pred.case_sensitive ? ocrText : ocrText.toLowerCase();
	if (pred.contains !== undefined) {
		const needle = pred.case_sensitive ? pred.contains : pred.contains.toLowerCase();
		if (!haystack.includes(needle)) {
			return { index: 0, status: "unsatisfied", detail: `Screen text lacks "${pred.contains}"` };
		}
	}
	if (pred.not_contains !== undefined) {
		const needle = pred.case_sensitive ? pred.not_contains : pred.not_contains.toLowerCase();
		if (haystack.includes(needle)) {
			return { index: 0, status: "unsatisfied", detail: `Screen text unexpectedly contains "${pred.not_contains}"` };
		}
	}
	return { index: 0, status: "satisfied", detail: "Screen text matched" };
}

export function evaluateVerifyPredicates(
	predicates: VerifyStatePredicate[],
	sample: VerifyStateSample,
): { status: TriStateOutcome; evaluations: PredicateEvaluation[] } {
	const evaluations: PredicateEvaluation[] = [];
	let anyUnsatisfied = false;
	let anyUnknown = false;

	for (let i = 0; i < predicates.length; i++) {
		const p = predicates[i];
		let res: PredicateEvaluation;
		if (p.window) {
			res = evalWindowPredicate(p.window, sample.window);
		} else if (p.element) {
			res = evalElementPredicate(p.element, sample);
		} else if (p.text) {
			res = evalTextPredicate(p.text, sample.ocrText);
		} else {
			res = { index: i, status: "unknown", detail: "Empty predicate" };
		}
		res.index = i;
		evaluations.push(res);
		if (res.status === "unsatisfied") anyUnsatisfied = true;
		else if (res.status === "unknown") anyUnknown = true;
	}

	const status: TriStateOutcome = anyUnsatisfied ? "unsatisfied" : anyUnknown ? "unknown" : "satisfied";
	return { status, evaluations };
}

export async function runVerifyStateLoop(options: {
	expect: VerifyStatePredicate[];
	timeoutMs?: number;
	stableSamples?: number;
	pollIntervalMs?: number;
	sampleFn: () => Promise<VerifyStateSample>;
}): Promise<VerifyStateResult> {
	const timeoutMs = Math.max(0, Math.min(10_000, options.timeoutMs ?? 2_500));
	const stableSamples = Math.max(1, Math.min(5, options.stableSamples ?? 1));
	const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 200);
	const start = Date.now();

	let samplesChecked = 0;
	let consecutiveSatisfied = 0;
	let lastStatus: TriStateOutcome = "unknown";
	let lastEvaluations: PredicateEvaluation[] = [];

	while (true) {
		const sample = await options.sampleFn();
		const evaluated = evaluateVerifyPredicates(options.expect, sample);
		samplesChecked += 1;
		lastStatus = evaluated.status;
		lastEvaluations = evaluated.evaluations;

		if (evaluated.status === "satisfied") {
			consecutiveSatisfied += 1;
			if (consecutiveSatisfied >= stableSamples) {
				return {
					status: "satisfied",
					satisfied: true,
					samplesChecked,
					consecutiveSatisfied,
					elapsedMs: Date.now() - start,
					predicates: lastEvaluations,
				};
			}
		} else {
			consecutiveSatisfied = 0;
		}

		const elapsed = Date.now() - start;
		if (timeoutMs === 0 || elapsed >= timeoutMs) {
			return {
				status: lastStatus === "satisfied" ? "unsatisfied" : lastStatus,
				satisfied: false,
				samplesChecked,
				consecutiveSatisfied,
				elapsedMs: elapsed,
				predicates: lastEvaluations,
			};
		}

		await new Promise(resolve => setTimeout(resolve, Math.min(pollIntervalMs, timeoutMs - elapsed)));
	}
}
