/**
 * Native Swarm Agent Tools (`swarm`, `post_message`, `read_board`, `swarm_wait`).
 *
 * Exposes Antigravity Native Swarm coordination directly to Aery sessions
 * and worker agents across all 40+ model providers.
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import { NativeSwarmRuntime } from "../swarm/native-swarm-runtime";
import type { ToolSession } from "./index";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

function resolveRuntime(session?: ToolSession, overrideRuntime?: NativeSwarmRuntime): NativeSwarmRuntime {
	return overrideRuntime ?? NativeSwarmRuntime.getOrCreateForSession(session);
}

const swarmSchema = z.object({
	action: z
		.enum(["status", "models", "add", "model", "kill", "title", "channel"] as const)
		.describe("Swarm lifecycle or roster action"),
	name: z
		.string()
		.optional()
		.describe("Worker roster name (or base name when n > 1 or tasks is set)"),
	brief: z
		.string()
		.optional()
		.describe("Public assignment brief for action='add' (what the worker owns and what done looks like)"),
	model: z
		.string()
		.optional()
		.describe("Model ID or provider/model pattern for 'add' or 'model' hot-swap"),
	workspace: z
		.enum(["inherit", "share", "branch"] as const)
		.optional()
		.describe("Workspace mode for 'add': 'inherit' (shared cwd), 'share' (git worktree), or 'branch' (isolated clone)"),
	fork: z
		.string()
		.optional()
		.describe("Optional existing member name (or 'coordinator') whose context the new worker forks from"),
	n: z
		.number()
		.int()
		.min(1)
		.max(16)
		.optional()
		.describe("Spawn n homogeneous worker copies (<name>-1..<name>-n)"),
	tasks: z
		.array(z.string())
		.optional()
		.describe("Per-worker task slices for sharded fan-out (<name>-1..<name>-k)"),
	title: z
		.string()
		.optional()
		.describe("Short title for action='title'"),
	all: z
		.boolean()
		.optional()
		.describe("For action='models': list all configured models across providers rather than only available ones"),
	channel: z
		.string()
		.optional()
		.describe("Channel name for action='channel'"),
	op: z
		.enum(["subscribe", "unsubscribe", "list"] as const)
		.optional()
		.describe("Sub-operation for action='channel'"),
	reason: z
		.string()
		.optional()
		.describe("Optional reason when hot-swapping a worker's model"),
});

export type SwarmToolInput = z.infer<typeof swarmSchema>;

export class SwarmTool implements AgentTool<typeof swarmSchema> {
	readonly name = "swarm";
	readonly approval = "exec" as const;
	readonly label = "Native Swarm";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Spawn, monitor, hot-swap models on, and coordinate a Native Swarm team";
	readonly description =
		"Manage a multi-agent Native Swarm on a shared blackboard: add workers (`workspace: 'inherit'|'share'|'branch'`, `n`/`tasks` fan-out, `fork`), check status, list/hot-swap models across 40+ providers (`models`/`model`), subscribe channels, or `kill` finished workers.";
	readonly parameters = swarmSchema;
	readonly strict = true;

	constructor(
		private readonly session?: ToolSession,
		private readonly runtimeOverride?: NativeSwarmRuntime,
	) {}

	async execute(
		_toolCallId: string,
		params: SwarmToolInput,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_ctx?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const runtime = resolveRuntime(this.session, this.runtimeOverride);
		const caller = runtime.resolveCallerName(this.session);

		switch (params.action) {
			case "status": {
				const snap = runtime.getSnapshot();
				return toolResult<Record<string, unknown>>(snap as unknown as Record<string, unknown>)
					.text(JSON.stringify(snap, null, 2))
					.done();
			}

			case "models": {
				const models = runtime.listModels(Boolean(params.all));
				return toolResult<Record<string, unknown>>({ models })
					.text(JSON.stringify({ count: models.length, models }, null, 2))
					.done();
			}

			case "add": {
				if (!params.name?.trim() || !params.brief?.trim()) {
					throw new ToolError("Parameters 'name' and 'brief' are required for swarm action 'add'.");
				}
				const res = await runtime.addWorkers(
					{
						name: params.name.trim(),
						brief: params.brief.trim(),
						model: params.model,
						workspace: params.workspace,
						fork: params.fork,
						n: params.n,
						tasks: params.tasks,
					},
					caller,
				);
				return toolResult<Record<string, unknown>>(res as unknown as Record<string, unknown>)
					.text(JSON.stringify(res, null, 2))
					.done();
			}

			case "model": {
				const targetName = params.name?.trim() || caller;
				if (!params.model?.trim()) {
					throw new ToolError("Parameter 'model' is required for swarm action 'model'.");
				}
				const swapped = await runtime.hotSwapModel(targetName, params.model.trim(), caller, params.reason);
				return toolResult<Record<string, unknown>>(swapped as unknown as Record<string, unknown>)
					.text(JSON.stringify(swapped, null, 2))
					.done();
			}

			case "kill": {
				if (!params.name?.trim()) {
					throw new ToolError("Parameter 'name' is required for swarm action 'kill'.");
				}
				const res = await runtime.killWorker(params.name.trim(), caller);
				return toolResult<Record<string, unknown>>(res as unknown as Record<string, unknown>)
					.text(JSON.stringify(res, null, 2))
					.done();
			}

			case "title": {
				if (caller !== "coordinator") {
					throw new ToolError("Only the coordinator can set the swarm title.");
				}
				if (!params.title?.trim()) {
					throw new ToolError("Parameter 'title' is required for swarm action 'title'.");
				}
				runtime.supervisor.setTitle(params.title.trim());
				const snap = runtime.getSnapshot(10);
				return toolResult<Record<string, unknown>>({ title: snap.title, swarmId: snap.swarmId })
					.text(`Swarm title set to "${snap.title}".`)
					.done();
			}

			case "channel": {
				const op = params.op ?? "list";
				if (op === "list") {
					const channels = runtime.supervisor.listChannels();
					return toolResult<Record<string, unknown>>({ channels })
						.text(JSON.stringify({ channels }, null, 2))
						.done();
				}
				const channel = params.channel?.trim();
				const memberName = params.name?.trim() || caller;
				if (!channel) {
					throw new ToolError(`Parameter 'channel' is required for channel op '${op}'.`);
				}
				const updated =
					op === "subscribe"
						? runtime.supervisor.subscribeChannel(memberName, channel)
						: runtime.supervisor.unsubscribeChannel(memberName, channel);
				if (!updated) {
					throw new ToolError(`Swarm member "${memberName}" not found.`);
				}
				return toolResult<Record<string, unknown>>({ member: updated })
					.text(JSON.stringify({ member: updated.name, channels: updated.channels }, null, 2))
					.done();
			}
		}
	}
}

const postMessageSchema = z.object({
	text: z.string().min(1).describe("Message content; include @name, @all, or @#channel to wake recipients"),
	channel: z.string().optional().describe("Optional board channel name (default: 'main')"),
});

export class PostMessageTool implements AgentTool<typeof postMessageSchema> {
	readonly name = "post_message";
	readonly label = "Post Swarm Message";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Post a message with @mentions or @#channel tags to the shared swarm board";
	readonly description =
		"Append a message to the shared swarm board (`board.jsonl`) and immediately wake any @mentioned worker, @#channel subscribers, or @all.";
	readonly parameters = postMessageSchema;
	readonly strict = true;

	constructor(
		private readonly session?: ToolSession,
		private readonly runtimeOverride?: NativeSwarmRuntime,
	) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof postMessageSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const runtime = resolveRuntime(this.session, this.runtimeOverride);
		const caller = runtime.resolveCallerName(this.session);
		const msg = runtime.postMessage(caller, params.text, params.channel ?? "main");
		return toolResult<Record<string, unknown>>({ message: msg })
			.text(JSON.stringify(msg, null, 2))
			.done();
	}
}

const readBoardSchema = z.object({
	since: z.number().int().min(0).optional().describe("Only return messages with seq > since"),
	channel: z.string().optional().describe("Filter by channel name"),
	mentions_only: z.boolean().optional().describe("Only return messages mentioning you, @all, or your subscribed channels"),
	limit: z.number().int().min(1).max(200).optional().describe("Maximum recent messages to return"),
	status: z.boolean().optional().describe("Include current member roster statuses alongside messages"),
});

export class ReadBoardTool implements AgentTool<typeof readBoardSchema> {
	readonly name = "read_board";
	readonly label = "Read Swarm Board";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Read messages and roster status from the shared swarm blackboard";
	readonly description =
		"Read messages from the shared swarm blackboard (`since` sequence number, optional `channel`, `mentions_only`, `status: true`).";
	readonly parameters = readBoardSchema;
	readonly strict = true;

	constructor(
		private readonly session?: ToolSession,
		private readonly runtimeOverride?: NativeSwarmRuntime,
	) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof readBoardSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const runtime = resolveRuntime(this.session, this.runtimeOverride);
		const caller = runtime.resolveCallerName(this.session);
		const board = runtime.readBoard(caller, {
			since: params.since,
			channel: params.channel,
			mentionsOnly: params.mentions_only,
			limit: params.limit,
		});
		const payload: Record<string, unknown> = {
			...board,
			...(params.status ? { members: runtime.supervisor.getMembers() } : {}),
		};
		return toolResult<Record<string, unknown>>(payload)
			.text(JSON.stringify(payload, null, 2))
			.done();
	}
}

const swarmWaitSchema = z.object({
	since: z.number().int().min(0).optional().describe("Sequence cursor to wait after (defaults to your lastSeqRead)"),
	mentions_only: z.boolean().optional().describe("Only wake on @mentions/channel tags (default true)"),
	timeout_ms: z.number().int().min(50).max(300_000).optional().describe("Wait timeout in milliseconds (default 30000)"),
});

export class SwarmWaitTool implements AgentTool<typeof swarmWaitSchema> {
	readonly name = "swarm_wait";
	readonly label = "Wait for Swarm Wakeup";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Sleep at zero token cost until a swarm @mention or broadcast wakes you";
	readonly description =
		"Park safely at zero token cost until a new message targeting you (@name, @all, or @#channel) arrives on the swarm board.";
	readonly parameters = swarmWaitSchema;
	readonly strict = true;

	constructor(
		private readonly session?: ToolSession,
		private readonly runtimeOverride?: NativeSwarmRuntime,
	) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof swarmWaitSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const runtime = resolveRuntime(this.session, this.runtimeOverride);
		const caller = runtime.resolveCallerName(this.session);
		const res = await runtime.waitForBoard(caller, {
			since: params.since,
			mentionsOnly: params.mentions_only,
			timeoutMs: params.timeout_ms,
		});
		return toolResult<Record<string, unknown>>(res as unknown as Record<string, unknown>)
			.text(JSON.stringify(res, null, 2))
			.done();
	}
}
