/**
 * Proactivity Change-Only Alert Dispatcher.
 *
 * Bridges `ProactivityObserver` to delivery sinks (Telegram, Slack, TUI,
 * UnifiedThreadBridge) so notifications fire ONLY when observed content changes.
 */

import type { ObservationOutcome, ProactivityObserver } from "./proactivity-observer";

export interface ChangeAlertSink {
	name: string;
	send: (message: string, outcome: ObservationOutcome) => Promise<void> | void;
}

export function formatChangeAlert(outcome: ObservationOutcome): string {
	return [
		`[Aery Watch] Change detected in "${outcome.sourceName}" (${outcome.sourceId})`,
		outcome.previousSnapshot ? `Previous: ${outcome.previousSnapshot.slice(0, 300)}` : undefined,
		`Current: ${outcome.currentSnapshot.slice(0, 300)}`,
	]
		.filter(Boolean)
		.join("\n");
}

export class ProactivityDispatcher {
	readonly #observer: ProactivityObserver;
	readonly #sinks: ChangeAlertSink[];

	constructor(observer: ProactivityObserver, sinks: ChangeAlertSink[] = []) {
		this.#observer = observer;
		this.#sinks = [...sinks];
	}

	addSink(sink: ChangeAlertSink): void {
		this.#sinks.push(sink);
	}

	/**
	 * Observe a source and dispatch alerts to all sinks ONLY if `outcome.changed === true`.
	 */
	async checkAndNotify(sourceId: string, snapshot: string): Promise<{ outcome: ObservationOutcome; notified: number }> {
		const outcome = this.#observer.observe(sourceId, snapshot);
		if (!outcome.changed) {
			return { outcome, notified: 0 };
		}
		const message = formatChangeAlert(outcome);
		let notified = 0;
		for (const sink of this.#sinks) {
			await sink.send(message, outcome);
			notified += 1;
		}
		return { outcome, notified };
	}
}
