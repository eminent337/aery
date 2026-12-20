import {
	type BotChannel,
	type BotRegistry,
	formatBotDashboard,
	formatBotTriggerStatus,
	getGlobalBotRegistry,
	handoffBetweenBots,
	routeBotMessage,
	syncBotTriggersWithScheduler,
} from "../bots";
import { commandConsumed } from "./helpers/parse";
import type {
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export interface BotCliResult {
	text: string;
	followUpPrompt?: string;
}

function cleanHandle(raw: string | undefined): string {
	return (raw ?? "").trim().replace(/^@+/, "").toLowerCase();
}

export async function executeBotCliCommand(
	argsText: string,
	options?: { channel?: BotChannel; registry?: BotRegistry },
): Promise<BotCliResult> {
	const registry = options?.registry ?? getGlobalBotRegistry();
	const channel: BotChannel = options?.channel ?? "tui";
	const parts = argsText.trim().split(/\s+/).filter(Boolean);
	const sub = (parts[0] ?? "list").toLowerCase();

	if (sub === "list") {
		const bots = registry.list();
		if (bots.length === 0) return { text: "No bots registered." };
		const lines = bots.map(b => {
			const store = registry.getStore(b.handle);
			const stats = store.getSummaryStats();
			const budget = store.getBudgetSnapshot(b.dailyCallLimit, b.dailyTokenBudget);
			const status = stats.paused ? "paused" : "active";
			const apr = stats.pendingApprovals > 0 ? ` | ${stats.pendingApprovals} pending` : "";
			return `• @${b.handle} [${status} · ${b.safety} · ${budget.calls}/${budget.dailyCallLimit}${apr}] — ${b.description}`;
		});
		return {
			text: `Aery Bots (${bots.length}):\n${lines.join("\n")}\n\nTip: Address any bot directly with @<handle> <message> or run /bot info <handle>.`,
		};
	}

	if (sub === "info") {
		const handle = cleanHandle(parts[1]);
		if (!handle) return { text: "Usage: /bot info <handle>" };
		const bot = registry.get(handle);
		if (!bot) return { text: `Unknown bot: @${handle}. Use /bot list to see available bots.` };
		const store = registry.getStore(bot.handle);
		const stats = store.getSummaryStats();
		const budget = store.getBudgetSnapshot(bot.dailyCallLimit, bot.dailyTokenBudget);
		const memory = store.getMemory();
		const pending = store.listApprovals("pending");
		const lines = [
			`${bot.name} (@${bot.handle}) — ${stats.paused ? "PAUSED" : "ACTIVE"}`,
			bot.description,
			`Source: ${bot.source} (${bot.filePath})`,
			`Safety: ${bot.safety}`,
			`Tools: ${bot.tools.length > 0 ? bot.tools.join(", ") : "(default)"}`,
			...(bot.skills.length > 0 ? [`Skills: ${bot.skills.join(", ")}`] : []),
			`Channels: ${bot.channels.join(", ")}`,
			...(bot.schedule ? [`Schedule: ${bot.schedule}`] : []),
			`Budget (${budget.date}): ${budget.calls}/${budget.dailyCallLimit} calls · ~${budget.tokens}/${budget.dailyTokenBudget} tokens`,
			`History: ${stats.messageCount} msgs | Memory: ${memory.length} facts | Pending approvals: ${pending.length}`,
		];
		if (memory.length > 0) {
			lines.push("", "Memory:", ...memory.map(m => `  - ${m.key}: ${m.value}`));
		}
		if (pending.length > 0) {
			lines.push(
				"",
				"Pending Approvals:",
				...pending.map(a => `  - ${a.id} [${a.actionType}]: ${a.summary}`),
			);
		}
		return { text: lines.join("\n") };
	}

	if (sub === "create") {
		const rawHandle = parts[1];
		if (!rawHandle) return { text: "Usage: /bot create <handle> [description...]" };
		const description = parts.slice(2).join(" ").trim() || undefined;
		try {
			const created = registry.createUserBot({ handle: rawHandle, description });
			return {
				text: `Created bot @${created.handle} at ${created.filePath}\nSend a message with @${created.handle} /status or edit BOT.md to customize persona, tools, and schedule.`,
			};
		} catch (err) {
			return { text: err instanceof Error ? err.message : String(err) };
		}
	}

	if (sub === "pause" || sub === "resume") {
		const handle = cleanHandle(parts[1]);
		if (!handle) return { text: `Usage: /bot ${sub} <handle>` };
		const bot = registry.get(handle);
		if (!bot) return { text: `Unknown bot: @${handle}.` };
		const paused = sub === "pause";
		registry.getStore(bot.handle).setPaused(paused);
		return { text: `${paused ? "Paused" : "Resumed"} @${bot.handle}.` };
	}

	if (sub === "approvals") {
		const targetHandle = cleanHandle(parts[1]);
		const targets = targetHandle
			? [registry.get(targetHandle)].filter((b): b is NonNullable<typeof b> => Boolean(b))
			: registry.list();
		if (targetHandle && targets.length === 0) {
			return { text: `Unknown bot: @${targetHandle}.` };
		}
		const lines: string[] = [];
		for (const bot of targets) {
			const pending = registry.getStore(bot.handle).listApprovals("pending");
			for (const a of pending) {
				lines.push(`• @${bot.handle} ${a.id} [${a.actionType}] — ${a.summary}`);
			}
		}
		if (lines.length === 0) {
			return { text: targetHandle ? `No pending approvals for @${targetHandle}.` : "No pending bot approvals." };
		}
		return {
			text: `Pending Bot Approvals (${lines.length}):\n${lines.join("\n")}\n\nApprove: /bot approve <handle> <id>\nReject:  /bot reject <handle> <id>`,
		};
	}

	if (sub === "approve" || sub === "reject") {
		const handle = cleanHandle(parts[1]);
		const approvalId = parts[2]?.trim();
		if (!handle || !approvalId) return { text: `Usage: /bot ${sub} <handle> <approval-id>` };
		const bot = registry.get(handle);
		if (!bot) return { text: `Unknown bot: @${handle}.` };
		const store = registry.getStore(bot.handle);
		const updated = store.resolveApproval(approvalId, sub === "approve" ? "approved" : "rejected");
		if (!updated) return { text: `Approval "${approvalId}" not found for @${bot.handle}.` };
		if (sub === "reject") {
			return { text: `Rejected approval ${updated.id} for @${bot.handle} (${updated.summary}).` };
		}
		const payloadJson = JSON.stringify(updated.payload);
		return {
			text: `Approved ${updated.id} for @${bot.handle}: ${updated.summary}`,
			followUpPrompt: `The user explicitly APPROVED action ${updated.id} for @${bot.handle} (${updated.actionType}): ${updated.summary}\nPayload: ${payloadJson}\nExecute this approved action now and confirm completion with bot(action="record_reply", handle="${bot.handle}", channel="${channel}", content="...").`,
		};
	}

	if (sub === "run") {
		const handle = cleanHandle(parts[1]);
		const message = parts.slice(2).join(" ").trim();
		if (!handle || !message) return { text: "Usage: /bot run <handle> <message...>" };
		const routed = await routeBotMessage(`@${handle} ${message}`, { channel, registry });
		if (!routed.matched) {
			return { text: `Unknown bot: @${handle}. Use /bot list to see available bots.` };
		}
		if (routed.handledDirectly) {
			return { text: routed.response };
		}
		return { text: `Running @${routed.bot.handle}...`, followUpPrompt: routed.prompt };
	}

	if (sub === "dashboard" || sub === "dash") {
		return { text: formatBotDashboard(registry) };
	}

	if (sub === "handoff") {
		const rawArgs = parts.slice(1);
		const runImmediately = rawArgs.includes("--run");
		const positional = rawArgs.filter(a => a !== "--run");
		const fromHandle = cleanHandle(positional[0]);
		const toHandle = cleanHandle(positional[1]);
		const summary = positional.slice(2).join(" ").trim();
		if (!fromHandle || !toHandle || !summary) {
			return { text: "Usage: /bot handoff [--run] <from> <to> <summary...>" };
		}
		try {
			const res = handoffBetweenBots({
				fromHandle,
				toHandle,
				summary,
				channel,
				registry,
			});
			const text = `Handed off ${res.handoff.id}: @${res.fromBot.handle} -> @${res.toBot.handle}\n${summary}${
				runImmediately ? `\nRunning @${res.toBot.handle} now...` : `\nProcess anytime with @${res.toBot.handle} /handoffs`
			}`;
			return runImmediately ? { text, followUpPrompt: res.followUpPrompt } : { text };
		} catch (err) {
			return { text: err instanceof Error ? err.message : String(err) };
		}
	}

	if (sub === "sync") {
		const res = await syncBotTriggersWithScheduler(registry);
		const lines = [
			`Bot trigger sync complete.`,
			`Synced: ${res.synced.length > 0 ? res.synced.join(", ") : "none"}`,
			`Watched: ${res.watched.length > 0 ? res.watched.join(", ") : "none"}`,
			`Skipped: ${res.skipped.length > 0 ? res.skipped.join(", ") : "none"}`,
			formatBotTriggerStatus(registry),
		];
		return { text: lines.join("\n") };
	}

	return {
		text: "Usage: /bot list | dashboard | info <handle> | create <handle> [desc] | pause <handle> | resume <handle> | run <handle> <msg> | handoff [--run] <from> <to> <summary> | approvals [handle] | approve <handle> <id> | reject <handle> <id> | sync",
	};
}

async function handleBotTui(command: ParsedSlashCommand, runtime: TuiSlashCommandRuntime): Promise<SlashCommandResult> {
	runtime.ctx.editor.setText("");
	const res = await executeBotCliCommand(command.args, { channel: "tui" });
	runtime.ctx.showStatus(res.text);
	if (res.followUpPrompt) {
		return { prompt: res.followUpPrompt };
	}
	return commandConsumed();
}

async function handleBotNonTui(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const res = await executeBotCliCommand(command.args, { channel: "tui" });
	await runtime.output(res.text);
	return res.followUpPrompt ? { prompt: res.followUpPrompt } : commandConsumed();
}

export const botCommand: SlashCommandSpec = {
	name: "bot",
	description: "Manage and run persistent Aery bots (@mailbot, @geobot, @jobbot, @socialbot, custom)",
	subcommands: [
		{ name: "list", description: "List all registered bots and status" },
		{ name: "dashboard", description: "Show live bots status, budgets, approvals, and handoffs" },
		{ name: "info", description: "Show detailed status, tools, memory, and approvals", usage: "<handle>" },
		{ name: "create", description: "Create a new user bot in ~/.aery/bots/", usage: "<handle> [description]" },
		{ name: "run", description: "Send a prompt to a bot", usage: "<handle> <message>" },
		{ name: "handoff", description: "Hand off a task or artifacts between bots", usage: "[--run] <from> <to> <summary>" },
		{ name: "pause", description: "Pause a bot", usage: "<handle>" },
		{ name: "resume", description: "Resume a paused bot", usage: "<handle>" },
		{ name: "approvals", description: "List pending approvals", usage: "[handle]" },
		{ name: "approve", description: "Approve a pending bot action", usage: "<handle> <approval-id>" },
		{ name: "reject", description: "Reject a pending bot action", usage: "<handle> <approval-id>" },
		{ name: "sync", description: "Sync scheduled and watched bot triggers" },
	],
	inlineHint: "[list|dashboard|info|create|run|handoff|pause|resume|approvals|approve|reject|sync]",
	allowArgs: true,
	handleTui: handleBotTui,
	handle: handleBotNonTui,
};
