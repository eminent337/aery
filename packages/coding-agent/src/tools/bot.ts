/**
 * Built-in `bot` Tool — gives Aery and persistent bots (@mailbot, @geobot, custom)
 * structured access to bot management, per-bot SQLite memory, approval queues,
 * and reply logging.
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import {
	type BotChannel,
	type BotRegistry,
	type BotSafetyMode,
	formatBotDashboard,
	getBotsDashboardSnapshot,
	getGlobalBotRegistry,
	handoffBetweenBots,
	routeBotMessage,
} from "../bots";
import { AgentRegistry } from "../registry/agent-registry";
import { SubagentRunner } from "../registry/subagent-runner";
import type { ToolSession } from "./index";

const botSchema = z.object({
	action: z.enum([
		"list",
		"dashboard",
		"info",
		"create",
		"pause",
		"resume",
		"delegate",
		"remember",
		"recall",
		"forget",
		"queue_approval",
		"list_approvals",
		"approve",
		"reject",
		"handoff",
		"list_handoffs",
		"consume_handoff",
		"record_reply",
	] as const),
	handle: z.string().optional().describe("Bot handle (or target bot for delegate/handoff), e.g. 'mailbot' or 'socialbot'"),
	from_handle: z.string().optional().describe("Source bot handle for action='handoff', e.g. 'geobot' or 'jobbot'"),
	task: z.string().optional().describe("Task or prompt to delegate to the target bot for action='delegate'"),
	wait: z.boolean().optional().describe("For action='delegate', wait for the bot turn to finish and return its output (default true)"),
	model: z.string().optional().describe("Optional model override for action='delegate'"),
	name: z.string().optional().describe("Display name when creating a bot"),
	description: z.string().optional().describe("Short description when creating a bot"),
	safety: z.enum(["read-only", "draft-only", "auto"] as const).optional().describe("Safety mode for create"),
	tools: z.array(z.string()).optional().describe("Allowed tool names when creating a bot"),
	schedule: z.string().optional().describe("Optional cron schedule when creating a bot"),
	system_prompt: z.string().optional().describe("Custom persona/instructions when creating a bot"),
	key: z.string().optional().describe("Memory key for remember/forget"),
	value: z.string().optional().describe("Memory value for remember"),
	action_type: z.string().optional().describe("Action category for queue_approval, e.g. 'gmail_send'"),
	summary: z.string().optional().describe("Human-readable approval or handoff summary"),
	payload: z.record(z.string(), z.unknown()).optional().describe("Structured JSON payload for queue_approval or handoff"),
	artifacts: z.array(z.string()).optional().describe("File paths or artifact references for action='handoff'"),
	approval_id: z.string().optional().describe("Approval ID (e.g. 'apr-a1b2') for approve/reject"),
	handoff_id: z.string().optional().describe("Handoff ID (e.g. 'hnd-a1b2') for consume_handoff"),
	content: z.string().optional().describe("Reply summary text for record_reply"),
	channel: z
		.enum(["tui", "telegram", "slack", "whatsapp", "web", "cron"] as const)
		.optional()
		.describe("Channel name for record_reply (default: 'tui')"),
});

export type BotToolParams = z.infer<typeof botSchema>;

function jsonText(data: unknown): AgentToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
		details: data && typeof data === "object" ? (data as Record<string, unknown>) : { value: data },
	};
}

export class BotTool implements AgentTool<typeof botSchema> {
	readonly name = "bot";
	readonly label = "Bot";
	readonly approval = "exec" as const;
	readonly loadMode = "essential" as const;
	readonly summary =
		"Coordinate persistent Aery bots (@mailbot, @geobot, @jobbot, @socialbot, custom): delegate scoped bot turns, dashboard, create/pause/resume, memory, approvals, and bot-to-bot handoffs";
	readonly description =
		"Coordinate persistent Aery bots and their isolated SQLite memory, history, approval queues, and handoffs. Actions: list, dashboard, info, create, pause, resume, delegate, remember, recall, forget, queue_approval, list_approvals, approve, reject, handoff, list_handoffs, consume_handoff, record_reply.";
	readonly parameters = botSchema;

	readonly #session?: ToolSession;
	readonly #registry: BotRegistry;
	#runner?: Pick<SubagentRunner, "launch">;

	constructor(session?: ToolSession, registry?: BotRegistry, runner?: Pick<SubagentRunner, "launch">) {
		this.#session = session;
		this.#registry = registry ?? getGlobalBotRegistry();
		this.#runner = runner;
	}

	async execute(
		_toolCallId: string,
		params: BotToolParams,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_context?: AgentToolContext,
	): Promise<AgentToolResult> {
		const registry = this.#registry;
		const cleanHandle = params.handle?.trim().replace(/^@+/, "").toLowerCase();

		switch (params.action) {
			case "list": {
				const bots = registry.list().map(b => {
					const store = registry.getStore(b.handle);
					const stats = store.getSummaryStats();
					const budget = store.getBudgetSnapshot(b.dailyCallLimit, b.dailyTokenBudget);
					return {
						handle: b.handle,
						name: b.name,
						description: b.description,
						safety: b.safety,
						source: b.source,
						paused: stats.paused,
						pendingApprovals: stats.pendingApprovals,
						memoryCount: stats.memoryCount,
						callsToday: `${budget.calls}/${budget.dailyCallLimit}`,
						...(b.schedule ? { schedule: b.schedule } : {}),
					};
				});
				return jsonText({ ok: true, count: bots.length, bots });
			}

			case "info": {
				if (!cleanHandle) return jsonText({ ok: false, error: "handle is required for action='info'" });
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const store = registry.getStore(bot.handle);
				return jsonText({
					ok: true,
					bot: {
						handle: bot.handle,
						name: bot.name,
						description: bot.description,
						safety: bot.safety,
						tools: bot.tools,
						channels: bot.channels,
						schedule: bot.schedule,
						source: bot.source,
						filePath: bot.filePath,
					},
					stats: store.getSummaryStats(),
					budget: store.getBudgetSnapshot(bot.dailyCallLimit, bot.dailyTokenBudget),
					memory: store.getMemory(),
					pendingApprovals: store.listApprovals("pending"),
				});
			}

			case "create": {
				if (!cleanHandle) return jsonText({ ok: false, error: "handle is required for action='create'" });
				const created = registry.createUserBot({
					handle: cleanHandle,
					name: params.name,
					description: params.description,
					safety: params.safety as BotSafetyMode | undefined,
					tools: params.tools,
					schedule: params.schedule,
					systemPrompt: params.system_prompt,
				});
				return jsonText({ ok: true, handle: created.handle, filePath: created.filePath, safety: created.safety });
			}

			case "pause":
			case "resume": {
				if (!cleanHandle) return jsonText({ ok: false, error: `handle is required for action='${params.action}'` });
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const paused = params.action === "pause";
				registry.getStore(bot.handle).setPaused(paused);
				return jsonText({ ok: true, handle: bot.handle, paused });
			}

			case "delegate": {
				if (!cleanHandle || !params.task?.trim()) {
					return jsonText({
						ok: false,
						error: "handle and task are required for action='delegate'",
					});
				}
				const channel: BotChannel = (params.channel as BotChannel | undefined) ?? "tui";
				const routed = await routeBotMessage(`@${cleanHandle} ${params.task.trim()}`, {
					channel,
					registry,
				});
				if (!routed.matched) {
					return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				}
				if (routed.handledDirectly) {
					return jsonText({
						ok: true,
						handle: routed.bot.handle,
						handledDirectly: true,
						response: routed.response,
					});
				}
				const runner =
					this.#runner ?? new SubagentRunner(this.#session?.agentRegistry ?? AgentRegistry.global());
				this.#runner = runner;
				const launchResult = await runner.launch({
					TypeName: "self",
					Role: `Bot @${routed.bot.handle}`,
					Prompt: routed.prompt,
					Model: params.model ?? routed.bot.model,
					wait: params.wait ?? true,
					parentId: this.#session?.getAgentId?.() ?? undefined,
					parentModel: this.#session?.getModelState?.()?.currentModel ?? undefined,
					cwd: this.#session?.cwd ?? undefined,
				});
				if (launchResult.completed && launchResult.output) {
					registry.getStore(routed.bot.handle).appendMessage(channel, "assistant", launchResult.output);
				}
				return jsonText({
					ok: true,
					handle: routed.bot.handle,
					handledDirectly: false,
					conversationId: launchResult.conversationId,
					completed: Boolean(launchResult.completed),
					status: launchResult.status ?? "running",
					output: launchResult.output ?? "",
				});
			}

			case "remember": {
				if (!cleanHandle || !params.key?.trim() || params.value === undefined) {
					return jsonText({ ok: false, error: "handle, key, and value are required for action='remember'" });
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const entry = registry.getStore(bot.handle).setMemory(params.key, params.value);
				return jsonText({ ok: true, handle: bot.handle, entry });
			}

			case "recall": {
				if (!cleanHandle) return jsonText({ ok: false, error: "handle is required for action='recall'" });
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				return jsonText({ ok: true, handle: bot.handle, memory: registry.getStore(bot.handle).getMemory() });
			}

			case "forget": {
				if (!cleanHandle || !params.key?.trim()) {
					return jsonText({ ok: false, error: "handle and key are required for action='forget'" });
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const deleted = registry.getStore(bot.handle).deleteMemory(params.key);
				return jsonText({ ok: true, handle: bot.handle, key: params.key.trim(), deleted });
			}

			case "queue_approval": {
				if (!cleanHandle || !params.action_type?.trim() || !params.summary?.trim()) {
					return jsonText({
						ok: false,
						error: "handle, action_type, and summary are required for action='queue_approval'",
					});
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const approval = registry.getStore(bot.handle).queueApproval({
					actionType: params.action_type,
					summary: params.summary,
					payload: params.payload,
				});
				return jsonText({
					ok: true,
					approval,
					hint: `Ask the user to approve with /bot approve ${bot.handle} ${approval.id} or reject with /bot reject ${bot.handle} ${approval.id}.`,
				});
			}

			case "list_approvals": {
				const targets = cleanHandle
					? [registry.get(cleanHandle)].filter((b): b is NonNullable<typeof b> => Boolean(b))
					: registry.list();
				if (cleanHandle && targets.length === 0) {
					return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				}
				const approvals = targets.flatMap(b => registry.getStore(b.handle).listApprovals("pending"));
				return jsonText({ ok: true, count: approvals.length, approvals });
			}

			case "approve":
			case "reject": {
				if (!cleanHandle || !params.approval_id?.trim()) {
					return jsonText({
						ok: false,
						error: `handle and approval_id are required for action='${params.action}'`,
					});
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const updated = registry
					.getStore(bot.handle)
					.resolveApproval(params.approval_id, params.action === "approve" ? "approved" : "rejected");
				if (!updated) {
					return jsonText({ ok: false, error: `Approval "${params.approval_id}" not found on @${bot.handle}` });
				}
				return jsonText({ ok: true, approval: updated });
			}

			case "dashboard": {
				return jsonText({
					ok: true,
					snapshot: getBotsDashboardSnapshot(registry),
					formatted: formatBotDashboard(registry),
				});
			}

			case "handoff": {
				if (!params.from_handle?.trim() || !cleanHandle || !params.summary?.trim()) {
					return jsonText({
						ok: false,
						error: "from_handle, handle (target), and summary are required for action='handoff'",
					});
				}
				try {
					const res = handoffBetweenBots({
						fromHandle: params.from_handle,
						toHandle: cleanHandle,
						summary: params.summary,
						payload: params.payload,
						artifacts: params.artifacts,
						channel: (params.channel as BotChannel | undefined) ?? "tui",
						registry,
					});
					return jsonText({
						ok: true,
						handoff: res.handoff,
						hint: `Target bot @${res.toBot.handle} will see this handoff automatically on its next turn, or run /bot handoff --run.`,
					});
				} catch (err) {
					return jsonText({ ok: false, error: err instanceof Error ? err.message : String(err) });
				}
			}

			case "list_handoffs": {
				const targets = cleanHandle
					? [registry.get(cleanHandle)].filter((b): b is NonNullable<typeof b> => Boolean(b))
					: registry.list();
				if (cleanHandle && targets.length === 0) {
					return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				}
				const handoffs = targets.flatMap(b => registry.getStore(b.handle).listHandoffs("pending"));
				return jsonText({ ok: true, count: handoffs.length, handoffs });
			}

			case "consume_handoff": {
				if (!cleanHandle || !params.handoff_id?.trim()) {
					return jsonText({
						ok: false,
						error: "handle and handoff_id are required for action='consume_handoff'",
					});
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const updated = registry.getStore(bot.handle).resolveHandoff(params.handoff_id, "consumed");
				if (!updated) {
					return jsonText({ ok: false, error: `Handoff "${params.handoff_id}" not found on @${bot.handle}` });
				}
				return jsonText({ ok: true, handoff: updated });
			}

			case "record_reply": {
				if (!cleanHandle || !params.content?.trim()) {
					return jsonText({ ok: false, error: "handle and content are required for action='record_reply'" });
				}
				const bot = registry.get(cleanHandle);
				if (!bot) return jsonText({ ok: false, error: `Unknown bot: @${cleanHandle}` });
				const ch: BotChannel = (params.channel as BotChannel | undefined) ?? "tui";
				const record = registry.getStore(bot.handle).appendMessage(ch, "assistant", params.content.trim());
				return jsonText({ ok: true, handle: bot.handle, messageId: record.id });
			}
		}
	}
}
