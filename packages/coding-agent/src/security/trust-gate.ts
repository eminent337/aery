/**
 * Action-Bound Trust & Policy Gate.
 *
 * Inspired by n8n Nod's `src/server/trust.ts`:
 * - Classifies actions into read-only vs committing side effects (sending,
 *   deleting, submitting forms, paying, signing in, changing settings).
 * - Binds every user confirmation to the exact `(action, canonicalArgs)` SHA-256
 *   digest so approving one action never authorizes a different target/amount.
 * - Enforces one-shot consumption: a confirmed action runs at most once and is
 *   never silently replayed if interrupted or uncertain.
 * - In scheduled/background runs, unapproved committing actions are automatically
 *   refused rather than hanging or executing silently.
 * - Standing owner rules can explicitly require confirmation or forbid actions
 *   (including reads).
 */

import * as crypto from "node:crypto";

export type TrustOrigin = "user" | "schedule" | "background" | "event";

export type TrustDecision =
	| { allowed: true; source: "read" | "confirmed" | "standing_rule"; actionDigest: string }
	| {
			allowed: false;
			requiresConfirmation: boolean;
			reason: "background_refused" | "schedule_refused" | "unconfirmed_commit" | "standing_rule_forbid" | "already_consumed";
			actionDigest: string;
			message: string;
	  };

export interface StandingRule {
	id: string;
	/** Glob-like or regex pattern matching action name (e.g. "vault_*", "send_*"). */
	actionPattern: RegExp;
	effect: "allow" | "ask" | "forbid";
	description: string;
}

export interface TrustCheckRequest {
	action: string;
	args: Record<string, unknown>;
	origin: TrustOrigin;
	/** True only if the tool call is provably read-only with no external side effects. */
	isReadOnly: boolean;
	/** Optional confirmation token issued by `grantConfirmation`. */
	confirmationId?: string;
}

interface StoredConfirmation {
	id: string;
	actionDigest: string;
	action: string;
	grantedAt: number;
	expiresAt: number;
	consumed: boolean;
}

function canonicalize(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map(canonicalize).join(",")}]`;
	}
	const keys = Object.keys(value as Record<string, unknown>).sort();
	return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/**
 * Compute deterministic SHA-256 binding digest for an exact action + arguments pair.
 */
export function computeActionDigest(action: string, args: Record<string, unknown>): string {
	return crypto.createHash("sha256").update(`${action}:${canonicalize(args)}`).digest("hex");
}

export class TrustGate {
	readonly #rules: StandingRule[] = [];
	readonly #confirmations = new Map<string, StoredConfirmation>();
	readonly #defaultTtlMs: number;

	constructor(options?: { rules?: StandingRule[]; defaultConfirmationTtlMs?: number }) {
		if (options?.rules) {
			this.#rules.push(...options.rules);
		}
		this.#defaultTtlMs = options?.defaultConfirmationTtlMs ?? 5 * 60 * 1000;
	}

	addRule(rule: StandingRule): void {
		this.#rules.push(rule);
	}

	/**
	 * Issue a one-shot confirmation token bound strictly to `(action, args)`.
	 */
	grantConfirmation(action: string, args: Record<string, unknown>, ttlMs = this.#defaultTtlMs): string {
		const id = crypto.randomUUID();
		const now = Date.now();
		this.#confirmations.set(id, {
			id,
			action,
			actionDigest: computeActionDigest(action, args),
			grantedAt: now,
			expiresAt: now + ttlMs,
			consumed: false,
		});
		return id;
	}

	/**
	 * Evaluate whether an action may execute right now.
	 * If a matching one-shot confirmation is supplied, it is atomically consumed.
	 */
	evaluate(req: TrustCheckRequest, now = Date.now()): TrustDecision {
		const actionDigest = computeActionDigest(req.action, req.args);

		// 1. Standing rules: explicit forbid or ask overrides even reads.
		for (const rule of this.#rules) {
			if (!rule.actionPattern.test(req.action)) continue;
			if (rule.effect === "forbid") {
				return {
					allowed: false,
					requiresConfirmation: false,
					reason: "standing_rule_forbid",
					actionDigest,
					message: `TrustGate: action "${req.action}" is forbidden by standing rule "${rule.id}" (${rule.description}).`,
				};
			}
			if (rule.effect === "ask") {
				return this.#checkConfirmationOrDeny(req, actionDigest, now);
			}
		}

		// 2. Provably read-only operations are permitted.
		if (req.isReadOnly) {
			return { allowed: true, source: "read", actionDigest };
		}

		// 3. Standing allow rule for committing actions.
		const allowRule = this.#rules.find(r => r.effect === "allow" && r.actionPattern.test(req.action));
		if (allowRule) {
			return { allowed: true, source: "standing_rule", actionDigest };
		}

		// 4. Non-read committing actions require exact action-bound confirmation.
		return this.#checkConfirmationOrDeny(req, actionDigest, now);
	}

	#checkConfirmationOrDeny(req: TrustCheckRequest, actionDigest: string, now: number): TrustDecision {
		if (req.confirmationId) {
			const record = this.#confirmations.get(req.confirmationId);
			if (record) {
				if (record.consumed) {
					return {
						allowed: false,
						requiresConfirmation: true,
						reason: "already_consumed",
						actionDigest,
						message: `TrustGate: confirmation for "${req.action}" was already consumed and cannot be replayed.`,
					};
				}
				if (record.actionDigest === actionDigest && now <= record.expiresAt) {
					record.consumed = true;
					return { allowed: true, source: "confirmed", actionDigest };
				}
			}
		}

		if (req.origin === "schedule") {
			return {
				allowed: false,
				requiresConfirmation: false,
				reason: "schedule_refused",
				actionDigest,
				message: `TrustGate: committing action "${req.action}" refused in scheduled run without standing rule or pre-approval.`,
			};
		}

		if (req.origin === "background" || req.origin === "event") {
			return {
				allowed: false,
				requiresConfirmation: false,
				reason: "background_refused",
				actionDigest,
				message: `TrustGate: committing action "${req.action}" refused in background/event run.`,
			};
		}

		return {
			allowed: false,
			requiresConfirmation: true,
			reason: "unconfirmed_commit",
			actionDigest,
			message: `TrustGate: action "${req.action}" requires explicit user confirmation bound to its exact arguments.`,
		};
	}
}
