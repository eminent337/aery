/**
 * Lightweight Event-Loop Stall Monitor.
 *
 * Ports Claude Desktop 19.9903.1's `stall-sampler-worker` telemetry using
 * `node:perf_hooks` `monitorEventLoopDelay` so `/api/health` can expose live
 * p50/p95/p99/max event-loop lag and stall counts without external overhead.
 */

import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";

export interface EventLoopStallSnapshot {
	enabled: boolean;
	minMs: number;
	meanMs: number;
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
	maxMs: number;
	stallCount: number;
	thresholdMs: number;
}

const NS_PER_MS = 1_000_000;

function roundMs(ns: number): number {
	if (!Number.isFinite(ns) || ns <= 0 || ns > 1e14) return 0;
	return Math.round((ns / NS_PER_MS) * 100) / 100;
}

export class EventLoopStallMonitor {
	#histogram: IntervalHistogram | null = null;
	#sampleTimer: ReturnType<typeof setInterval> | null = null;
	#stallCount = 0;
	#lastMaxSeenMs = 0;
	#started = false;
	readonly #thresholdMs: number;

	constructor(thresholdMs = 100) {
		this.#thresholdMs = Math.max(10, thresholdMs);
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		try {
			this.#histogram = monitorEventLoopDelay({ resolution: 20 });
			this.#histogram.enable();
			this.#sampleTimer = setInterval(() => {
				if (!this.#histogram) return;
				const curMaxMs = roundMs(this.#histogram.max);
				if (curMaxMs > this.#thresholdMs && curMaxMs > this.#lastMaxSeenMs) {
					this.#stallCount += 1;
					this.#lastMaxSeenMs = curMaxMs;
				}
			}, 1_000);
			this.#sampleTimer.unref?.();
		} catch {
			this.#histogram = null;
		}
	}

	stop(): void {
		this.#started = false;
		if (this.#sampleTimer) {
			clearInterval(this.#sampleTimer);
			this.#sampleTimer = null;
		}
		if (this.#histogram) {
			try {
				this.#histogram.disable();
			} catch {}
			this.#histogram = null;
		}
	}

	getSnapshot(): EventLoopStallSnapshot {
		if (!this.#histogram) {
			return {
				enabled: false,
				minMs: 0,
				meanMs: 0,
				p50Ms: 0,
				p95Ms: 0,
				p99Ms: 0,
				maxMs: 0,
				stallCount: this.#stallCount,
				thresholdMs: this.#thresholdMs,
			};
		}
		return {
			enabled: true,
			minMs: roundMs(this.#histogram.min),
			meanMs: roundMs(this.#histogram.mean),
			p50Ms: roundMs(this.#histogram.percentile(50)),
			p95Ms: roundMs(this.#histogram.percentile(95)),
			p99Ms: roundMs(this.#histogram.percentile(99)),
			maxMs: roundMs(this.#histogram.max),
			stallCount: this.#stallCount,
			thresholdMs: this.#thresholdMs,
		};
	}
}
