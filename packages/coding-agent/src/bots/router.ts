/**
 * @mention Bot Router & Zero-Token Fast-Path Command Dispatcher.
 *
 * Strictly matches ONLY leading `@<handle>` when `<handle>` exists in
 * BotRegistry, so `@file.ts`, `@dir:src`, `@rule:x`, `@agent:id`, and emails
 * are never misrouted.
 */

import type { UnifiedThreadBridge } from "../connectors/unified-thread";
import { loadSkillPromptSnippet } from "../skills/audit";
import { type BotRegistry, getGlobalBotRegistry } from "./registry";
import type { BotStateStore } from "./state-store";
import type { BotChannel, BotDefinition, BotDispatchResult } from "./types";

const LEADING_BOT_MENTION_RE = /^@([a-zA-Z][a-zA-Z0-9_-]{1,31})(?:\s+([\s\S]*))?$/;

export function parseBotMention(
	input: string,
	registry: BotRegistry = getGlobalBotRegistry(),
): { bot: BotDefinition; body: string } | null {
	const trimmed = input.trim();
	const match = LEADING_BOT_MENTION_RE.exec(trimmed);
	if (!match) return null;
	const bot = registry.get(match[1]);
	if (!bot) return null;
	return { bot, body: (match[2] ?? "").trim() };
}

function formatStatusCard(bot: BotDefinition, store: BotStateStore): string {
	const stats = store.getSummaryStats();
	const budget = store.getBudgetSnapshot(bot.dailyCallLimit, bot.dailyTokenBudget);
	const lines = [
		`🤖 **${bot.name}** (\`@${bot.handle}\`) — ${stats.paused ? "PAUSED" : "ACTIVE"}`,
		bot.description,
		`• Safety: \`${bot.safety}\` | Source: \`${bot.source}\``,
		`• Budget (${budget.date}): ${budget.calls}/${budget.dailyCallLimit} calls · ~${budget.tokens}/${budget.dailyTokenBudget} tokens`,
		`• Memory: ${stats.memoryCount} facts | History: ${stats.messageCount} msgs | Pending approvals: ${stats.pendingApprovals} | Pending handoffs: ${stats.pendingHandoffs}`,
		`• Tools: ${bot.tools.length > 0 ? bot.tools.join(", ") : "(default)"}`,
		...(bot.skills.length > 0 ? [`• Skills: ${bot.skills.join(", ")}`] : []),
		...(bot.schedule ? [`• Schedule: \`${bot.schedule}\``] : []),
	];
	return lines.join("\n");
}

function formatHandoffsList(bot: BotDefinition, store: BotStateStore): string {
	const pending = store.listHandoffs("pending");
	if (pending.length === 0) {
		return `✅ No pending handoffs for \`@${bot.handle}\`.`;
	}
	const lines = pending.map(h => {
		const art = h.artifacts.length > 0 ? ` [${h.artifacts.join(", ")}]` : "";
		return `• \`${h.id}\` from \`@${h.fromBot}\` — ${h.summary}${art}`;
	});
	return [
		`📨 **Pending handoffs for \`@${bot.handle}\` (${pending.length}):**`,
		...lines,
		`_Ask \`@${bot.handle} process pending handoffs\` to consume them._`,
	].join("\n");
}

function formatApprovalsList(bot: BotDefinition, store: BotStateStore): string {
	const pending = store.listApprovals("pending");
	if (pending.length === 0) {
		return `✅ No pending approvals for \`@${bot.handle}\`.`;
	}
	const lines = pending.map(a => `• \`${a.id}\` [${a.actionType}] — ${a.summary}`);
	return [
		`⏳ **Pending approvals for \`@${bot.handle}\` (${pending.length}):**`,
		...lines,
		`_Approve: \`/bot approve ${bot.handle} <id>\` · Reject: \`/bot reject ${bot.handle} <id>\`_`,
	].join("\n");
}

async function probeAerynelBridge(): Promise<string> {
	try {
		const res = await fetch("http://127.0.0.1:47821/health", {
			signal: AbortSignal.timeout(2000),
		});
		const body = (await res.text().catch(() => "")).trim();
		let summary = "";
		if (body) {
			try {
				const parsed = JSON.parse(body) as Record<string, unknown>;
				const parts: string[] = [];
				if (typeof parsed.status === "string") parts.push(`status=${parsed.status}`);
				if (typeof parsed.service === "string") parts.push(parsed.service);
				if (typeof parsed.version === "string") parts.push(`v${parsed.version}`);
				summary = parts.length > 0 ? ` — ${parts.join(", ")}` : "";
			} catch {
				summary = ` — ${body.slice(0, 80)}`;
			}
		}
		if (res.ok) {
			return `🟢 Aerynel Desktop MCP bridge healthy at \`http://127.0.0.1:47821/health\` (HTTP ${res.status})${summary}.`;
		}
		return `🟡 Aerynel Desktop MCP bridge responded at \`http://127.0.0.1:47821/health\` (HTTP ${res.status})${summary}.`;
	} catch {
		return "🔴 Aerynel Desktop MCP bridge is not reachable at `http://127.0.0.1:47821/health` (start Aerynel Desktop first).";
	}
}

/**
 * Execute deterministic zero-LLM-token bot slash commands.
 * Returns `null` when the message should flow through to the LLM.
 */
export async function handleBotFastCommand(
	bot: BotDefinition,
	store: BotStateStore,
	body: string,
): Promise<string | null> {
	const trimmed = body.trim();
	if (trimmed === "" || trimmed === "/status") {
		return formatStatusCard(bot, store);
	}
	if (trimmed === "/pause") {
		store.setPaused(true);
		return `⏸️ Paused \`@${bot.handle}\`. Resume anytime with \`@${bot.handle} /resume\` or \`/bot resume ${bot.handle}\`.`;
	}
	if (trimmed === "/resume") {
		store.setPaused(false);
		return `▶️ Resumed \`@${bot.handle}\`.`;
	}
	if (trimmed === "/clear") {
		store.clearMessages();
		return `🧹 Cleared conversation history for \`@${bot.handle}\`.`;
	}
	if (trimmed === "/history") {
		const recent = store.getRecentMessages(10);
		if (recent.length === 0) return `📭 No history recorded for \`@${bot.handle}\`.`;
		const lines = recent.map(m => {
			const ts = new Date(m.createdAt).toLocaleTimeString([], { hour12: false });
			return `[${ts} · ${m.channel} · ${m.role}] ${m.content.slice(0, 140)}`;
		});
		return `📜 **Recent history for \`@${bot.handle}\`:**\n${lines.join("\n")}`;
	}
	if (trimmed === "/approvals") {
		return formatApprovalsList(bot, store);
	}
	if (trimmed === "/handoffs") {
		return formatHandoffsList(bot, store);
	}
	if (trimmed === "/memory" || trimmed.startsWith("/memory ")) {
		const rest = trimmed.slice("/memory".length).trim();
		if (!rest || rest === "list") {
			const entries = store.getMemory();
			if (entries.length === 0) return `🧠 No memory entries stored for \`@${bot.handle}\`.`;
			return `🧠 **Memory for \`@${bot.handle}\`:**\n${entries.map(e => `• \`${e.key}\`: ${e.value}`).join("\n")}`;
		}
		if (rest.startsWith("set ")) {
			const args = rest.slice(4).trim();
			const spaceIdx = args.indexOf(" ");
			if (spaceIdx === -1) {
				return `Usage: \`@${bot.handle} /memory set <key> <value>\``;
			}
			const key = args.slice(0, spaceIdx).trim();
			const value = args.slice(spaceIdx + 1).trim();
			const saved = store.setMemory(key, value);
			return `🧠 Saved memory \`${saved.key}\` = \`${saved.value}\` on \`@${bot.handle}\`.`;
		}
		if (rest.startsWith("del ") || rest.startsWith("delete ")) {
			const key = rest.replace(/^del(?:ete)?\s+/, "").trim();
			const ok = store.deleteMemory(key);
			return ok
				? `🗑️ Deleted memory \`${key}\` from \`@${bot.handle}\`.`
				: `Memory key \`${key}\` not found on \`@${bot.handle}\`.`;
		}
		return `Usage: \`@${bot.handle} /memory [list|set <key> <value>|del <key>]\``;
	}
	if (bot.handle === "geobot" && trimmed === "/bridge") {
		return probeAerynelBridge();
	}
	return null;
}

function safetyInstruction(bot: BotDefinition): string {
	switch (bot.safety) {
		case "read-only":
			return "READ-ONLY: Never mutate files, send messages, post publicly, or delete anything. Report findings only.";
		case "draft-only":
			return `DRAFT-ONLY: Prepare drafts only. Before sending, posting, or deleting anything externally, call bot(action="queue_approval", handle="${bot.handle}", action_type="...", summary="...", payload={...}) and ask the user to run /bot approve ${bot.handle} <id>.`;
		case "auto":
			return `AUTO (GUARDED): Execute requested tasks within your allowed tools. Queue approval via bot(action="queue_approval", handle="${bot.handle}", ...) before irreversible deletions or public external posts.`;
	}
}

export function buildBotTurnPrompt(
	bot: BotDefinition,
	store: BotStateStore,
	body: string,
	channel: BotChannel,
): string {
	const memory = store.getMemory();
	const pending = store.listApprovals("pending");
	const handoffs = store.listHandoffs("pending");
	const history = store.getRecentMessages(8);

	const sections: string[] = [
		`<aery_bot_session handle="@${bot.handle}" name="${bot.name}" channel="${channel}" safety="${bot.safety}">`,
		bot.systemPrompt,
		"",
		`Safety Policy: ${safetyInstruction(bot)}`,
		...(bot.tools.length > 0 ? [`Preferred Tools (stay within this list): ${bot.tools.join(", ")}`] : []),
	];

	if (bot.skills.length > 0) {
		const loadedSkills = bot.skills
			.map(name => loadSkillPromptSnippet(name, { maxChars: 1600 }))
			.filter((s): s is NonNullable<typeof s> => Boolean(s));
		if (loadedSkills.length > 0) {
			sections.push("", "Bound Skill Playbooks:");
			for (const skill of loadedSkills) {
				sections.push(`<skill name="${skill.name}">`, skill.content, `</skill>`);
			}
		}
	}

	if (memory.length > 0) {
		sections.push("", "Persistent Bot Memory:");
		for (const entry of memory) {
			sections.push(`- ${entry.key}: ${entry.value}`);
		}
	}

	if (pending.length > 0) {
		sections.push("", "Pending Approvals:");
		for (const apr of pending.slice(0, 5)) {
			sections.push(`- ${apr.id} [${apr.actionType}]: ${apr.summary}`);
		}
	}

	if (handoffs.length > 0) {
		sections.push(
			"",
			`Incoming Handoffs from Other Bots (call bot(action="consume_handoff", handle="${bot.handle}", handoff_id="...") once handled):`,
		);
		for (const h of handoffs.slice(0, 5)) {
			const art = h.artifacts.length > 0 ? ` | artifacts: ${h.artifacts.join(", ")}` : "";
			sections.push(`- ${h.id} from @${h.fromBot}: ${h.summary}${art}`);
		}
	}

	if (history.length > 0) {
		sections.push("", "Recent Bot History:");
		for (const msg of history) {
			const snippet = msg.content.length > 260 ? `${msg.content.slice(0, 260)}...` : msg.content;
			sections.push(`- [${msg.channel}/${msg.role}] ${snippet}`);
		}
	}

	sections.push(
		"",
		`When you learn durable facts, save them with bot(action="remember", handle="${bot.handle}", key="...", value="..."). Record concise final summaries with bot(action="record_reply", handle="${bot.handle}", channel="${channel}", content="...").`,
		`</aery_bot_session>`,
		"",
		`User request for @${bot.handle}:`,
		body,
	);

	return sections.join("\n");
}

export async function routeBotMessage(
	input: string,
	options: {
		channel: BotChannel;
		registry?: BotRegistry;
		bridge?: UnifiedThreadBridge;
	},
): Promise<BotDispatchResult> {
	const registry = options.registry ?? getGlobalBotRegistry();
	const parsed = parseBotMention(input, registry);
	if (!parsed) return { matched: false };

	const { bot, body } = parsed;
	if (!bot.channels.includes(options.channel)) {
		return {
			matched: true,
			bot,
			handledDirectly: true,
			response: `Bot \`@${bot.handle}\` is not enabled on channel \`${options.channel}\` (enabled: ${bot.channels.join(", ")}).`,
		};
	}

	const store = registry.getStore(bot.handle);
	const fastReply = await handleBotFastCommand(bot, store, body);
	if (fastReply !== null) {
		return { matched: true, bot, handledDirectly: true, response: fastReply };
	}

	if (store.isPaused()) {
		return {
			matched: true,
			bot,
			handledDirectly: true,
			response: `⏸️ Bot \`@${bot.handle}\` is paused. Run \`@${bot.handle} /resume\` or \`/bot resume ${bot.handle}\` to resume.`,
		};
	}

	const budget = store.getBudgetSnapshot(bot.dailyCallLimit, bot.dailyTokenBudget);
	if (budget.exceeded) {
		return {
			matched: true,
			bot,
			handledDirectly: true,
			response: `🛑 Bot \`@${bot.handle}\` paused for today — ${budget.reason}.`,
		};
	}

	const prompt = buildBotTurnPrompt(bot, store, body, options.channel);
	store.appendMessage(options.channel, "user", body);
	store.recordRunUsage(Math.ceil(body.length / 4));

	if (options.bridge) {
		const bridgeChannel = options.channel === "whatsapp" ? "web" : options.channel;
		await options.bridge.publish({
			threadId: `bot:${bot.handle}`,
			channel: bridgeChannel,
			role: "owner",
			content: body,
		});
	}

	return {
		matched: true,
		bot,
		handledDirectly: false,
		prompt,
		userMessage: body,
	};
}
