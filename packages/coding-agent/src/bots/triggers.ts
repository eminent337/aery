/**
 * Proactive Trigger Bridge: connects scheduled & watch-URL Aery Bots to
 * CronScheduler and ProactivityObserver (zero-token change-only monitoring).
 */

import * as path from "node:path";
import { getAgentDir } from "@aryee337/aery-utils";
import { ProactivityObserver } from "../cron/proactivity-observer";
import type { CronScheduler } from "../cron/scheduler";
import { type BotRegistry, getGlobalBotRegistry } from "./registry";

export async function syncBotTriggersWithScheduler(
	registry: BotRegistry = getGlobalBotRegistry(),
	scheduler?: Pick<CronScheduler, "store">,
	observer?: Pick<ProactivityObserver, "registerSource">,
): Promise<{ synced: string[]; skipped: string[]; watched: string[] }> {
	const targetScheduler = scheduler ?? (await import("../cron/scheduler.js")).getGlobalCronScheduler();
	const targetObserver = observer ?? new ProactivityObserver(path.join(getAgentDir(), "proactivity.db"));
	const existingJobs = await targetScheduler.store.list();
	const existingSessions = new Set(existingJobs.map(j => j.sessionId));

	const synced: string[] = [];
	const skipped: string[] = [];
	const watched: string[] = [];

	for (const bot of registry.list()) {
		const store = registry.getStore(bot.handle);
		const isPaused = store.isPaused();

		if (bot.schedule) {
			if (isPaused) {
				skipped.push(`${bot.handle} (paused)`);
			} else {
				const sessionId = `bot:${bot.handle}`;
				if (existingSessions.has(sessionId)) {
					skipped.push(`${bot.handle} (already scheduled)`);
				} else {
					await targetScheduler.store.create({
						schedule: bot.schedule,
						sessionId,
						deliveryMode: "follow_up",
						enabled: true,
					});
					existingSessions.add(sessionId);
					synced.push(`${bot.handle} (${bot.schedule})`);
				}
			}
		}

		if (bot.watchUrl && !isPaused) {
			targetObserver.registerSource(`bot:${bot.handle}`, `@${bot.handle} Watch`, bot.watchUrl);
			watched.push(`${bot.handle} (${bot.watchUrl})`);
		}
	}

	return { synced, skipped, watched };
}

export function formatBotTriggerStatus(registry: BotRegistry = getGlobalBotRegistry()): string {
	const scheduled = registry.list().filter(b => Boolean(b.schedule));
	if (scheduled.length === 0) return "No bots have cron schedules configured.";
	return scheduled
		.map(b => {
			const paused = registry.getStore(b.handle).isPaused();
			return `• \`@${b.handle}\`: \`${b.schedule}\` (${paused ? "paused" : "active"})`;
		})
		.join("\n");
}
