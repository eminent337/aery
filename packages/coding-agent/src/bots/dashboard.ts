/**
 * Live Bots Status Dashboard (TUI, Telegram, Slack, Tool).
 */

import { type BotRegistry, getGlobalBotRegistry } from "./registry";
import type { BotDashboardRow, BotDashboardSnapshot } from "./types";

export function getBotsDashboardSnapshot(registry: BotRegistry = getGlobalBotRegistry()): BotDashboardSnapshot {
	const rows: BotDashboardRow[] = [];
	let active = 0;
	let paused = 0;
	let callsToday = 0;
	let tokensToday = 0;
	let pendingApprovals = 0;
	let pendingHandoffs = 0;

	for (const bot of registry.list()) {
		const store = registry.getStore(bot.handle);
		const stats = store.getSummaryStats();
		const budget = store.getBudgetSnapshot(bot.dailyCallLimit, bot.dailyTokenBudget);
		if (stats.paused) paused += 1;
		else active += 1;
		callsToday += budget.calls;
		tokensToday += budget.tokens;
		pendingApprovals += stats.pendingApprovals;
		pendingHandoffs += stats.pendingHandoffs;

		rows.push({
			handle: bot.handle,
			name: bot.name,
			description: bot.description,
			source: bot.source,
			safety: bot.safety,
			paused: stats.paused,
			calls: budget.calls,
			dailyCallLimit: budget.dailyCallLimit,
			tokens: budget.tokens,
			dailyTokenBudget: budget.dailyTokenBudget,
			memoryCount: stats.memoryCount,
			messageCount: stats.messageCount,
			pendingApprovals: stats.pendingApprovals,
			pendingHandoffs: stats.pendingHandoffs,
			lastRunAt: stats.lastRunAt,
			...(bot.schedule ? { schedule: bot.schedule } : {}),
			...(bot.watchUrl ? { watchUrl: bot.watchUrl } : {}),
		});
	}

	return {
		generatedAt: Date.now(),
		totals: {
			bots: rows.length,
			active,
			paused,
			callsToday,
			tokensToday,
			pendingApprovals,
			pendingHandoffs,
		},
		bots: rows,
	};
}

function formatMiniBar(used: number, limit: number): string {
	if (limit <= 0) return "[-----]";
	const ratio = Math.min(1, Math.max(0, used / limit));
	const filled = Math.round(ratio * 5);
	return `[${"#".repeat(filled)}${"-".repeat(5 - filled)}]`;
}

export function formatBotDashboard(registry: BotRegistry = getGlobalBotRegistry()): string {
	const snap = getBotsDashboardSnapshot(registry);
	const t = snap.totals;
	const lines: string[] = [
		`Aery Bots Dashboard — ${t.active} active, ${t.paused} paused | ${t.callsToday} calls today | ${t.pendingApprovals} approvals | ${t.pendingHandoffs} handoffs`,
		"",
	];

	for (const b of snap.bots) {
		const dot = b.paused ? "PAUSED" : "ACTIVE";
		const bar = formatMiniBar(b.calls, b.dailyCallLimit);
		const badges: string[] = [];
		if (b.pendingApprovals > 0) badges.push(`${b.pendingApprovals} apr`);
		if (b.pendingHandoffs > 0) badges.push(`${b.pendingHandoffs} hnd`);
		if (b.schedule) badges.push(`cron:${b.schedule}`);
		if (b.watchUrl) badges.push("watch");
		const badgeSuffix = badges.length > 0 ? ` | ${badges.join(" · ")}` : "";
		lines.push(
			`• @${b.handle} [${dot}] (${b.safety}) ${bar} ${b.calls}/${b.dailyCallLimit} calls · ${b.memoryCount} mem${badgeSuffix}`,
		);
	}

	lines.push(
		"",
		"Quick: @<handle> /status | /bot approve <handle> <id> | /bot handoff <from> <to> <summary>",
	);
	return lines.join("\n");
}
