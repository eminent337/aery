/**
 * Turn Lease Fencing and 5-Strike Tool Failure Circuit Breaker.
 *
 * Inspired by n8n Nod's `withTurnLock` + `toolProgress()` safety invariants:
 * - Every side-effecting write during a turn runs inside `withTurnLock`,
 *   checked against an active turn lease and monotonic `fenceToken`.
 * - Interrupting a turn (`/stop`, `Esc`, or starting a newer turn) advances
 *   the fence token and revokes the previous lease so late in-flight writes
 *   are deterministically refused.
 * - `ToolFailureCircuitBreaker` aborts a turn if any tool fails 5 consecutive
 *   times without an intervening success on validation, policy, or target errors.
 */

export interface TurnLease {
	readonly turnId: string;
	readonly sessionId: string;
	readonly fenceToken: number;
	readonly startedAt: number;
	readonly expiresAt: number;
}

export class TurnFenceError extends Error {
	readonly code: "LEASE_EXPIRED" | "LEASE_REVOKED" | "FENCE_STALE";
	readonly turnId: string;
	readonly fenceToken: number;

	constructor(code: "LEASE_EXPIRED" | "LEASE_REVOKED" | "FENCE_STALE", turnId: string, fenceToken: number, detail: string) {
		super(`Turn fence rejected write (${code}) for turn ${turnId} [fence=${fenceToken}]: ${detail}`);
		this.name = "TurnFenceError";
		this.code = code;
		this.turnId = turnId;
		this.fenceToken = fenceToken;
	}
}

export class TurnFenceManager {
	#monotonicFence = 0;
	#activeLeases = new Map<string, TurnLease>();
	#revokedTurns = new Set<string>();
	readonly #defaultLeaseMs: number;

	constructor(defaultLeaseMs = 10 * 60 * 1000) {
		this.#defaultLeaseMs = defaultLeaseMs;
	}

	/**
	 * Acquire a fenced turn lease for a session, superseding any prior lease
	 * on the same session by incrementing the global monotonic fence token.
	 */
	acquire(sessionId: string, turnId: string, leaseMs = this.#defaultLeaseMs): TurnLease {
		const prior = this.#activeLeases.get(sessionId);
		if (prior) {
			this.#revokedTurns.add(prior.turnId);
		}
		this.#monotonicFence += 1;
		const now = Date.now();
		const lease: TurnLease = {
			turnId,
			sessionId,
			fenceToken: this.#monotonicFence,
			startedAt: now,
			expiresAt: now + leaseMs,
		};
		this.#activeLeases.set(sessionId, lease);
		return lease;
	}

	/**
	 * Revoke the active lease for a session (e.g. on Esc / /stop / abort).
	 */
	revoke(sessionId: string): void {
		const active = this.#activeLeases.get(sessionId);
		if (active) {
			this.#revokedTurns.add(active.turnId);
			this.#activeLeases.delete(sessionId);
		}
		this.#monotonicFence += 1;
	}

	/**
	 * Renew an active lease before expiry if it is still the current fence holder.
	 */
	renew(lease: TurnLease, extendMs = this.#defaultLeaseMs): TurnLease {
		this.assertValid(lease);
		const renewed: TurnLease = {
			...lease,
			expiresAt: Date.now() + extendMs,
		};
		this.#activeLeases.set(lease.sessionId, renewed);
		return renewed;
	}

	/**
	 * Assert that a lease is still active, unrevoked, and matches the session's
	 * current monotonic fence token.
	 */
	assertValid(lease: TurnLease, now = Date.now()): void {
		if (this.#revokedTurns.has(lease.turnId)) {
			throw new TurnFenceError("LEASE_REVOKED", lease.turnId, lease.fenceToken, "turn was stopped or superseded");
		}
		const active = this.#activeLeases.get(lease.sessionId);
		if (!active || active.turnId !== lease.turnId || active.fenceToken !== lease.fenceToken) {
			throw new TurnFenceError(
				"FENCE_STALE",
				lease.turnId,
				lease.fenceToken,
				`active fence is ${active?.fenceToken ?? "none"}`,
			);
		}
		if (now > active.expiresAt) {
			throw new TurnFenceError("LEASE_EXPIRED", lease.turnId, lease.fenceToken, "turn lease expired");
		}
	}

	/**
	 * Execute a side-effecting write guarded by pre- and post-fence validation.
	 */
	async withTurnLock<T>(lease: TurnLease, fn: (lease: TurnLease) => Promise<T> | T): Promise<T> {
		this.assertValid(lease);
		const result = await fn(lease);
		this.assertValid(lease);
		return result;
	}

	get currentFenceToken(): number {
		return this.#monotonicFence;
	}
}

export interface ToolOutcomeSample {
	name: string;
	error?: string;
}

const DEFAULT_CIRCUIT_ERROR_PATTERN =
	/^(?:Validation failed|Invalid (?:arguments|input|params)|Tool \S+ not found|Permission denied|PolicyGuardian|TrustGate|Turn fence rejected|SSRF blocked|Desktop safety guard)/i;

/**
 * 5-strike consecutive tool failure circuit breaker.
 * Resets a tool's streak on any successful call.
 */
export class ToolFailureCircuitBreaker {
	readonly #maxConsecutiveFailures: number;
	readonly #errorPattern: RegExp;
	#failures = new Map<string, { count: number; lastError: string }>();

	constructor(options?: { maxConsecutiveFailures?: number; errorPattern?: RegExp }) {
		this.#maxConsecutiveFailures = options?.maxConsecutiveFailures ?? 5;
		this.#errorPattern = options?.errorPattern ?? DEFAULT_CIRCUIT_ERROR_PATTERN;
	}

	record(outcomes: ToolOutcomeSample[]): boolean {
		for (const outcome of outcomes) {
			if (outcome.error === undefined) {
				this.#failures.delete(outcome.name);
				continue;
			}
			if (this.#errorPattern.test(outcome.error.trim())) {
				const prev = this.#failures.get(outcome.name);
				this.#failures.set(outcome.name, {
					count: (prev?.count ?? 0) + 1,
					lastError: outcome.error,
				});
			}
		}
		return this.isTripped();
	}

	isTripped(): boolean {
		for (const state of this.#failures.values()) {
			if (state.count >= this.#maxConsecutiveFailures) {
				return true;
			}
		}
		return false;
	}

	getTripError(): string | undefined {
		for (const [name, state] of this.#failures.entries()) {
			if (state.count >= this.#maxConsecutiveFailures) {
				return `Tool "${name}" failed ${state.count} consecutive times without a successful call. Last failure: ${state.lastError}`;
			}
		}
		return undefined;
	}

	reset(): void {
		this.#failures.clear();
	}
}
