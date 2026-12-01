/**
 * Cron Scheduler
 *
 * Periodically checks for due jobs and executes them.
 */

import * as path from "node:path";
import { Database } from "bun:sqlite";
import { getAgentDbPath, getAgentDir } from "@aryee337/aery-utils";
import { assertPublicUrl } from "../security/ssrf-guard.js";
import type { AgentSession } from "../session/agent-session.js";
import { ProactivityDispatcher } from "./proactivity-dispatcher.js";
import { ProactivityObserver, type WatchedSource } from "./proactivity-observer.js";
import { createCronJobStore } from "./store.js";
import type { CronJob, CronJobStore, CronSchedulerHost } from "./types.js";

export interface ProactivityPollConfig {
	observer: ProactivityObserver;
	dispatcher: ProactivityDispatcher;
	fetchSnapshot: (source: WatchedSource) => Promise<string | null>;
}

/** Default check interval in milliseconds */
const DEFAULT_CHECK_INTERVAL_MS = 30_000; // 30 seconds

export class CronScheduler {
	readonly #host: CronSchedulerHost;
	#intervalMs: number;
	#running: boolean;
	#timerId: ReturnType<typeof setInterval> | null;
	#proactivity: ProactivityPollConfig | null;

	constructor(host: CronSchedulerHost, options?: { checkIntervalMs?: number; proactivity?: ProactivityPollConfig }) {
		this.#host = host;
		this.#intervalMs = options?.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
		this.#running = false;
		this.#timerId = null;
		this.#proactivity = options?.proactivity ?? null;
	}

	setProactivity(config: ProactivityPollConfig | null): void {
		this.#proactivity = config;
	}
	get store(): CronJobStore {
		return this.#host.store;
	}

	/**
	 * Start the scheduler.
	 */
	start(): void {
		if (this.#running) {
			return;
		}
		this.#running = true;
		this.#timerId = setInterval(() => this.#tick(), this.#intervalMs);
		this.#host.emit({ type: "scheduler_tick", jobsChecked: 0, jobsExecuted: 0 });
	}

	/**
	 * Stop the scheduler.
	 */
	stop(): void {
		this.#running = false;
		if (this.#timerId !== null) {
			clearInterval(this.#timerId);
			this.#timerId = null;
		}
	}

	/**
	 * Get current running state.
	 */
	get isRunning(): boolean {
		return this.#running;
	}

	/**
	 * Execute due jobs.
	 */
	async executeDue(): Promise<void> {
		const jobs = await this.#host.store.findDue();
		let executed = 0;

		for (const job of jobs) {
			await this.#executeJob(job);
			executed++;
		}

		this.#host.emit({ type: "scheduler_tick", jobsChecked: jobs.length, jobsExecuted: executed });
	}

	/**
	 * Execute a single job.
	 */
	async #executeJob(job: CronJob): Promise<void> {
		this.#host.emit({ type: "job_started", job });

		const startTime = this.#host.now();
		try {
			await this.#host.executeSession(job.sessionId, job.deliveryMode);

			// Update last run and next run
			const now = this.#host.now();
			await this.#host.store.update(job.id, {
				lastRunAt: now,
				updatedAt: now,
			});

			this.#host.emit({ type: "job_completed", job, durationMs: now - startTime });
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			this.#host.emit({ type: "job_failed", job, error });
		}
	}
	/**
	 * Poll enabled proactivity watch sources and dispatch change-only alerts.
	 */
	async executeWatches(): Promise<{ checked: number; notified: number }> {
		if (!this.#proactivity) return { checked: 0, notified: 0 };
		const { observer, dispatcher, fetchSnapshot } = this.#proactivity;
		const sources = observer.listSources().filter(s => s.enabled);
		let checked = 0;
		let notified = 0;
		for (const source of sources) {
			try {
				const snapshot = await fetchSnapshot(source);
				if (snapshot === null) continue;
				const res = await dispatcher.checkAndNotify(source.id, snapshot);
				checked += 1;
				notified += res.notified;
			} catch {
				// Best-effort watch poll; never break other watches or cron jobs.
			}
		}
		return { checked, notified };
	}

	async #tick(): Promise<void> {
		if (!this.#running) return;
		try {
			await this.executeDue();
			await this.executeWatches();
		} catch {
			// Ignore tick errors
		}
	}
}
/**
 * Create a cron scheduler instance.
 */
export function createCronScheduler(
	host: CronSchedulerHost,
	options?: { checkIntervalMs?: number; proactivity?: ProactivityPollConfig },
): CronScheduler {
	return new CronScheduler(host, options);
}
let globalCronSchedulerInstance: CronScheduler | undefined;
export function getGlobalCronScheduler(): CronScheduler {
	if (!globalCronSchedulerInstance) {
		const db = new Database(getAgentDbPath());
		const store = createCronJobStore(db);
		const host: CronSchedulerHost = {
			store,
			now: () => Date.now(),
			emit: _event => {},
			executeSession: async (sessionId, deliveryMode) => {
				// Resolve the live session by id via the process-global agent registry.
				const { AgentRegistry } = await import("../registry/agent-registry.js");
				const registry = AgentRegistry.global();
				let target: AgentSession | null = null;
				for (const ref of registry.list()) {
					if (
						ref.session &&
						(ref.session.sessionManager.getSessionId() === sessionId || ref.sessionFile === sessionId)
					) {
						target = ref.session;
						break;
					}
				}
				if (!target) {
					// Session not live in this process — nothing to deliver to.
					return;
				}
				const prompt =
					deliveryMode === "steer"
						? "Scheduled task: please review and act on your pending scheduled work now."
						: "Scheduled follow-up: continue working on your current objective.";
				await target.sendUserMessage(prompt, {
					deliverAs: deliveryMode === "steer" ? "steer" : "followUp",
				});
			},
		};
		const observer = new ProactivityObserver(path.join(getAgentDir(), "proactivity.db"));
		const dispatcher = new ProactivityDispatcher(observer, [
			{
				name: "active-session-sink",
				send: async message => {
					const { AgentRegistry } = await import("../registry/agent-registry.js");
					const registry = AgentRegistry.global();
					for (const ref of registry.list()) {
						if (ref.session) {
							await ref.session.sendUserMessage(message, { deliverAs: "followUp" });
							break;
						}
					}
				},
			},
			{
				name: "whatsapp-self-sink",
				send: async message => {
					const { getSelfWhatsAppJid, getWhatsAppAuthStatus, sendWhatsAppMessage } = await import(
						"../connectors/whatsapp.js"
					);
					const waDir = path.join(getAgentDir(), "whatsapp-auth");
					if (!getWhatsAppAuthStatus(waDir).linked) return;
					const selfJid = getSelfWhatsAppJid(waDir);
					if (!selfJid) return;
					await sendWhatsAppMessage({ authDir: waDir, to: selfJid, text: `[Aery Watch] ${message}` });
				},
			},
		]);
		const proactivity: ProactivityPollConfig = {
			observer,
			dispatcher,
			fetchSnapshot: async source => {
				const target = source.description?.trim();
				if (!target || !/^https?:\/\//i.test(target)) return null;
				await assertPublicUrl(target);
				const res = await fetch(target, { signal: AbortSignal.timeout(10_000) });
				if (!res.ok) return null;
				return (await res.text()).slice(0, 16_384);
			},
		};
		globalCronSchedulerInstance = new CronScheduler(host, { proactivity });
		globalCronSchedulerInstance.start();
	}
	return globalCronSchedulerInstance;
}
