/**
 * Single-Session Limit Auto-Resume Engine (`LimitAutoResumeEngine`).
 *
 * Ports Claude Desktop 19.9903.1's `LimitAutoResumeEngine`: when a single session
 * hits a usage/rate-limit window longer than `retry.maxDelayMs` (up to
 * `retry.limitAutoResumeMaxWaitMs`) and no fallback credential or model can handle
 * the turn, the engine arms a cancellable countdown timer and resumes the turn
 * automatically once the quota reset window expires.
 */

import { scheduler } from "node:timers/promises";

export interface LimitAutoResumeState {
	armed: boolean;
	resumeAt: number | null;
	remainingMs: number;
	reason: string | null;
	attempts: number;
	maxWaitMs: number;
}

export interface LimitAutoResumeArmOptions {
	delayMs: number;
	reason: string;
	maxWaitMs: number;
	signal?: AbortSignal;
	onTick?: (state: LimitAutoResumeState) => void;
	waitFn?: (ms: number, opts?: { signal?: AbortSignal }) => Promise<void>;
}

export type LimitAutoResumeResult =
	| { resumed: true }
	| { resumed: false; cancelled: boolean; error?: string };

export class LimitAutoResumeEngine {
	#armed = false;
	#resumeAt: number | null = null;
	#reason: string | null = null;
	#attempts = 0;
	#maxWaitMs = 0;
	#abortController: AbortController | null = null;

	getState(now = Date.now()): LimitAutoResumeState {
		const remainingMs =
			this.#armed && this.#resumeAt !== null ? Math.max(0, this.#resumeAt - now) : 0;
		return {
			armed: this.#armed,
			resumeAt: this.#resumeAt,
			remainingMs,
			reason: this.#reason,
			attempts: this.#attempts,
			maxWaitMs: this.#maxWaitMs,
		};
	}

	disarm(): void {
		this.#abortController?.abort();
		this.#abortController = null;
		this.#armed = false;
		this.#resumeAt = null;
	}

	async arm(options: LimitAutoResumeArmOptions): Promise<LimitAutoResumeResult> {
		const { delayMs, reason, maxWaitMs, signal, onTick, waitFn } = options;
		if (!Number.isFinite(delayMs) || delayMs <= 0) {
			return { resumed: false, cancelled: false, error: "Invalid auto-resume delayMs" };
		}
		if (maxWaitMs > 0 && delayMs > maxWaitMs) {
			return {
				resumed: false,
				cancelled: false,
				error: `Wait ${delayMs}ms exceeds limitAutoResumeMaxWaitMs (${maxWaitMs}ms)`,
			};
		}
		if (signal?.aborted) {
			return { resumed: false, cancelled: true };
		}

		this.disarm();
		const controller = new AbortController();
		this.#abortController = controller;
		this.#armed = true;
		this.#resumeAt = Date.now() + delayMs;
		this.#reason = reason;
		this.#attempts += 1;
		this.#maxWaitMs = maxWaitMs;

		const onExternalAbort = () => controller.abort();
		signal?.addEventListener("abort", onExternalAbort, { once: true });

		let tickTimer: ReturnType<typeof setInterval> | null = null;
		if (onTick) {
			onTick(this.getState());
			const tickIntervalMs = Math.max(50, Math.min(1000, Math.floor(delayMs / 4) || 50));
			tickTimer = setInterval(() => {
				if (this.#armed) {
					onTick(this.getState());
				}
			}, tickIntervalMs);
			tickTimer.unref?.();
		}

		try {
			const doWait = waitFn ?? ((ms: number, opts?: { signal?: AbortSignal }) => scheduler.wait(ms, opts));
			await doWait(delayMs, { signal: controller.signal });
			if (controller.signal.aborted) {
				return { resumed: false, cancelled: true };
			}
			return { resumed: true };
		} catch {
			return { resumed: false, cancelled: true };
		} finally {
			if (tickTimer) {
				clearInterval(tickTimer);
			}
			signal?.removeEventListener("abort", onExternalAbort);
			if (this.#abortController === controller) {
				this.#abortController = null;
				this.#armed = false;
				this.#resumeAt = null;
			}
		}
	}
}
