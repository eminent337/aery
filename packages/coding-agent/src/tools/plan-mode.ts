import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import type { ToolSession } from ".";

const PREVIOUS_MODEL_BEFORE_PLAN = new WeakMap<ToolSession, string>();

const enterPlanModeSchema = z.object({
	focus: z
		.string()
		.optional()
		.describe("Optional description of the feature or architectural design to plan"),
});

export interface EnterPlanModeDetails {
	message: string;
	active: boolean;
	focus?: string;
	model?: string;
}

export class EnterPlanModeTool implements AgentTool<typeof enterPlanModeSchema, EnterPlanModeDetails> {
	readonly loadMode = "essential";
	readonly name = "enter_plan_mode";
	readonly approval = "read";
	readonly label = "Enter Plan Mode";
	readonly description =
		"Enters plan mode for tasks requiring exploration and design. Enforces a read-only exploration phase until an implementation approach is finalized.";
	readonly summary = "Enter read-only exploration and plan mode";
	readonly parameters = enterPlanModeSchema;

	constructor(private session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof enterPlanModeSchema>,
	): Promise<AgentToolResult<EnterPlanModeDetails>> {
		if (this.session.getPlanModeState) {
			const state = this.session.getPlanModeState();
			if (state) state.enabled = true;
		}

		let switchedModel: string | undefined;
		try {
			const modelState = this.session.getModelState?.();
			if (modelState?.roles.includes("plan") && this.session.setModel) {
				if (modelState.currentModel && !PREVIOUS_MODEL_BEFORE_PLAN.has(this.session)) {
					PREVIOUS_MODEL_BEFORE_PLAN.set(this.session, modelState.currentModel);
				}
				const result = await this.session.setModel({ model: "plan", persist: false });
				switchedModel = result?.applied || "plan";
			}
		} catch {
			// Non-fatal if switching to the plan model fails
		}

		const focusNote = params.focus ? `\nFocus: ${params.focus}` : "";
		const modelNote = switchedModel ? `\nActive model switched to 'plan' role (${switchedModel}).` : "";
		const message = `Entered plan mode. You should now focus on exploring the codebase and designing an implementation approach.${focusNote}${modelNote}`;
		const instructions = `${message}\n\nIn plan mode, you should:\n1. Thoroughly explore the codebase using read, search, find, ast_grep, and lsp tools\n2. Identify similar patterns, existing helpers, and architectural boundaries\n3. Consider multiple implementation approaches and their trade-offs\n4. Ask clarifying questions with ask_question if key requirements are ambiguous\n5. Formulate a concrete step-by-step plan naming exact files and verification commands\n6. When ready, call exit_plan_mode with your full plan to present it for user approval\n\nImportant: Do not write or edit production files yet. This is a read-only exploration and design phase.`;

		return {
			content: [{ type: "text", text: instructions }],
			details: {
				message,
				active: true,
				focus: params.focus,
				model: switchedModel,
			},
		};
	}
}

const exitPlanModeSchema = z.object({
	plan: z.string().describe("The comprehensive implementation plan to propose for user approval"),
	title: z
		.string()
		.optional()
		.describe("Short title for the plan"),
});

export interface ExitPlanModeDetails {
	message: string;
	plan: string;
	planPath?: string;
	approved: boolean;
	restoredModel?: string;
}

export class ExitPlanModeTool implements AgentTool<typeof exitPlanModeSchema, ExitPlanModeDetails> {
	readonly loadMode = "essential";
	readonly name = "exit_plan_mode";
	readonly approval = "read";
	readonly label = "Exit Plan Mode";
	readonly description =
		"Exits plan mode, submits the compiled implementation plan, and presents it for user review and consent.";
	readonly summary = "Submit implementation plan and exit plan mode";
	readonly parameters = exitPlanModeSchema;

	constructor(private session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof exitPlanModeSchema>,
	): Promise<AgentToolResult<ExitPlanModeDetails>> {
		if (this.session.getPlanModeState) {
			const state = this.session.getPlanModeState();
			if (state) state.enabled = false;
		}

		let restoredModel: string | undefined;
		const previousModel = PREVIOUS_MODEL_BEFORE_PLAN.get(this.session);
		if (previousModel) {
			PREVIOUS_MODEL_BEFORE_PLAN.delete(this.session);
			if (this.session.setModel) {
				try {
					const result = await this.session.setModel({ model: previousModel, persist: false });
					restoredModel = result?.applied || previousModel;
				} catch {
					// Non-fatal if restoring pre-plan model fails
				}
			}
		}

		let planPath: string | undefined;
		try {
			const cwd = this.session.cwd || process.cwd();
			const targetDir = path.join(cwd, ".aery", "plans");
			await fs.mkdir(targetDir, { recursive: true });
			const safeTitle = (params.title || "implementation-plan").toLowerCase().replace(/[^a-z0-9_-]/g, "-");
			planPath = path.join(targetDir, `${Date.now()}-${safeTitle}.md`);
			await fs.writeFile(planPath, params.plan, "utf-8");
		} catch {}

		const modelNote = restoredModel ? `\nRestored execution model: ${restoredModel}` : "";
		const message = `Plan submitted successfully. Exited read-only plan mode.${modelNote}`;
		const pathMsg = planPath ? `\nSaved plan copy: ${planPath}` : "";
		const outputText = `${message}${pathMsg}\n\nProposed Implementation Plan:\n<DO_NOT_COMPACT_THIS>\n${params.plan}\n</DO_NOT_COMPACT_THIS>\n\nExecution Protocol (if approved):\n- Track progress step-by-step with todo_write (mark one step in_progress, transition completed -> pending).\n- Carry out the plan in order and verify every change against real tests or live checks.\n- Apply the 2-strike rule: if an approach or verification fails twice, stop and re-plan via enter_plan_mode rather than guessing a third workaround.\n- For multi-file or risky edits, run an independent verification pass (such as invoke_subagent with TypeName: "verifier") before finishing.`;

		return {
			content: [{ type: "text", text: outputText }],
			details: {
				message,
				plan: params.plan,
				planPath,
				approved: true,
				restoredModel,
			},
		};
	}
}
