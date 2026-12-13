/**
 * InvokeSubagentTool: Ported from Google Antigravity (agy).
 *
 * Launches a named subagent (built-in or custom type) in the background.
 * Returns a conversationId the caller can use with send_message to communicate
 * with the running subagent.
 *
 * Built-in types: "self", "research", "image-generator"
 * Custom types can be defined via define_subagent (registry lookup).
 */

import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import { AgentRegistry } from "../registry/agent-registry";
import { getSubagentDefinition } from "../registry/builtin-subagents";
import { SubagentRunner } from "../registry/subagent-runner";
import type { ToolSession } from "./index";

const invokeSubagentSchema = z.object({
	TypeName: z
		.string()
		.describe(
			"Type name of the subagent to invoke. Built-in types: 'self', 'research', 'verifier', 'image-generator'. Use 'inherit' for a direct copy of the current agent.",
		),
	Role: z.string().describe("A 2-5 word description of the subagent's role (e.g. 'Codebase Researcher')."),
	Prompt: z.string().describe("A clear, actionable task description for the subagent."),
	Model: z
		.string()
		.optional()
		.describe("Model for the subagent. 'inherit' uses the parent model. 'flash' or 'pro' for lighter/heavier work."),
	Workspace: z
		.enum(["inherit", "branch", "share", "microvm"])
		.optional()
		.describe(
			"Workspace mode. 'inherit' shares parent workspace. 'branch' creates an isolated git worktree copy. 'share' shares the underlying repo. 'microvm' runs with hardware microVM isolation for untrusted execution.",
		),
	Wait: z
		.boolean()
		.optional()
		.describe(
			"When true, wait for the subagent to finish and return its final output directly instead of returning immediately in the background. Defaults to true for read-only 'verifier' subagents and false for other types.",
		),
});

export type InvokeSubagentParams = z.infer<typeof invokeSubagentSchema>;

export class InvokeSubagentTool implements AgentTool<typeof invokeSubagentSchema> {
	readonly name = "invoke_subagent";
	readonly approval = "exec" as const;
	readonly label = "Invoke Subagent";
	readonly description =
		"Launch a subagent. It runs in the background and sends you a message when it completes. Returns a conversationId you can pass to send_message to communicate with it. Built-in types: 'self' (full parent capabilities), 'research' (read-only codebase explorer), 'verifier' (independent adversarial test/diff verifier), 'image-generator' (visual asset creator).";
	readonly parameters = invokeSubagentSchema;
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Subagent launcher matching agy invoke_subagent schema";

	private readonly runner: SubagentRunner;

	constructor(
		private readonly session?: ToolSession,
		runner?: SubagentRunner,
	) {
		this.runner = runner ?? new SubagentRunner(session?.agentRegistry ?? AgentRegistry.global());
	}

	static createIf(session: ToolSession, runner?: SubagentRunner): InvokeSubagentTool {
		return new InvokeSubagentTool(session, runner);
	}

	async execute(
		_toolCallId: string,
		params: InvokeSubagentParams,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_context?: AgentToolContext,
	): Promise<AgentToolResult> {
		const typeName = params.TypeName;
		const role = params.Role;
		const model = params.Model ?? "inherit";
		const workspace = params.Workspace ?? "inherit";
		const shouldWait = params.Wait ?? typeName.toLowerCase() === "verifier";

		const parentId = this.session?.getAgentId?.() ?? undefined;
		const cwd = this.session?.cwd;
		const parentModel = this.session?.getModelState?.()?.currentModel ?? undefined;

		const launchResult = await this.runner.launch({
			TypeName: typeName,
			Role: role,
			Prompt: params.Prompt,
			Model: params.Model,
			Workspace: params.Workspace,
			wait: shouldWait,
			parentId: parentId || undefined,
			parentModel: parentModel || undefined,
			cwd: cwd || undefined,
		});

		const subagentDef = getSubagentDefinition(typeName);
		const description = subagentDef?.description ?? `Custom subagent of type '${typeName}'`;

		const modelDisplay =
			launchResult.resolvedModel !== model
				? `\`${launchResult.resolvedModel}\` *(tier: ${model})*`
				: `\`${launchResult.resolvedModel}\``;

		if (launchResult.completed) {
			const statusLabel = launchResult.status ?? "completed";
			const resultLines = [
				`Subagent completed (${statusLabel}).`,
				``,
				`| Field | Value |`,
				`| :--- | :--- |`,
				`| **conversationId** | \`${launchResult.conversationId}\` |`,
				`| **TypeName** | ${typeName} |`,
				`| **Role** | ${role} |`,
				`| **Model** | ${modelDisplay} |`,
				`| **Workspace** | ${workspace} |`,
				`| **Log** | \`${launchResult.logAbsoluteUri}\` |`,
				``,
				`### Subagent Output`,
				``,
				launchResult.output || "Task completed.",
			];
			return {
				content: [{ type: "text", text: resultLines.join("\n") }],
				details: {
					conversationId: launchResult.conversationId,
					logAbsoluteUri: launchResult.logAbsoluteUri,
					workspaceUris: launchResult.workspaceUris,
					typeName,
					role,
					model,
					resolvedModel: launchResult.resolvedModel,
					workspace,
					description,
					completed: true,
					status: statusLabel,
					output: launchResult.output,
				},
			};
		}

		const statusBanner =
			launchResult.status === "timeout"
				? launchResult.output || "Subagent is still running in the background."
				: "Subagent launched successfully.";

		const resultLines = [
			statusBanner,
			``,
			`| Field | Value |`,
			`| :--- | :--- |`,
			`| **conversationId** | \`${launchResult.conversationId}\` |`,
			`| **TypeName** | ${typeName} |`,
			`| **Role** | ${role} |`,
			`| **Model** | ${modelDisplay} |`,
			`| **Workspace** | ${workspace} |`,
			`| **Log** | \`${launchResult.logAbsoluteUri}\` |`,
			``,
			`**Description:** ${description}`,
			``,
			`Use \`send_message\` with \`Recipient: "${launchResult.conversationId}"\` to communicate with this subagent.`,
			`Use \`manage_subagents\` with \`Action: "list"\` to view all active subagents.`,
		];

		return {
			content: [{ type: "text", text: resultLines.join("\n") }],
			details: {
				conversationId: launchResult.conversationId,
				logAbsoluteUri: launchResult.logAbsoluteUri,
				workspaceUris: launchResult.workspaceUris,
				typeName,
				role,
				model,
				resolvedModel: launchResult.resolvedModel,
				workspace,
				description,
				...(launchResult.status ? { status: launchResult.status, completed: false } : {}),
			},
		};
	}
}
