/**
 * Built-in Google Colab Tool (`colab`).
 *
 * Gives Aery on-demand cloud GPU/TPU notebook execution via persistent Chromium
 * (`~/.aery/agent/colab-browser-profile/`) with live Browsercast streaming,
 * plus local `.ipynb` notebook authoring.
 */

import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import {
	addAndRunColabCell,
	clearColabAuth,
	createLocalColabNotebook,
	getColabAuthStatus,
	getColabOutputs,
	getColabProfileDir,
	openColabNotebook,
	runAllColabCells,
	runColabLogin,
	setColabRuntime,
} from "../connectors/colab-browser";
import type { ToolSession } from "../sdk";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const colabSchema = z.object({
	action: z.enum([
		"status",
		"connect",
		"disconnect",
		"create_notebook",
		"open_notebook",
		"set_runtime",
		"add_cell",
		"run_cell",
		"run_all",
		"get_outputs",
		"create_local_notebook",
	] as const),
	url: z.string().optional().describe("Colab, Google Drive, or GitHub notebook URL"),
	code: z.string().optional().describe("Python code for add_cell / run_cell"),
	accelerator: z
		.enum(["cpu", "t4", "l4", "a100", "tpu"] as const)
		.optional()
		.describe("Hardware accelerator for set_runtime or create_local_notebook"),
	wait_ms: z.number().int().min(1_500).max(180_000).optional().describe("Max ms to wait for cell execution"),
	file_path: z.string().optional().describe("Output .ipynb file path for create_local_notebook"),
	cells: z
		.array(
			z.object({
				type: z.enum(["code", "markdown"]).optional(),
				source: z.string(),
			}),
		)
		.optional()
		.describe("Cells for create_local_notebook"),
});

export type ColabToolParams = z.infer<typeof colabSchema>;

export class ColabTool implements AgentTool<typeof colabSchema> {
	readonly name = "colab";
	readonly label = "Google Colab";
	readonly loadMode = "essential";
	readonly summary = "Run Python notebooks on Google Colab cloud GPUs/TPUs and author local .ipynb notebooks";
	readonly description =
		"Control Google Colab (status, connect, disconnect, create_notebook, open_notebook, set_runtime [cpu|t4|l4|a100|tpu], add_cell, run_cell, run_all, get_outputs, create_local_notebook). " +
		"Streams live on Browsercast (/projector) so the user can watch GPU training or take control anytime.";
	readonly parameters = colabSchema;
	readonly strict = true;

	readonly #cwd: string;
	readonly #profileDir: string;

	constructor(session?: ToolSession, profileDir?: string) {
		this.#cwd = session?.cwd ?? process.cwd();
		this.#profileDir = profileDir ?? getColabProfileDir(getAgentDir());
	}

	async execute(
		_toolCallId: string,
		params: ColabToolParams,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = getColabAuthStatus(this.#profileDir);

		if (params.action === "status") {
			if (!status.linked) {
				return toolResult<Record<string, unknown>>({ linked: false })
					.text("Google Colab is not connected. Call colab(action='connect') to sign in once with Google.")
					.done();
			}
			return toolResult<Record<string, unknown>>({ linked: true, email: status.email, linkedAt: status.linkedAt })
				.text(`Google Colab connected${status.email ? ` (${status.email})` : ""}.`)
				.done();
		}

		if (params.action === "connect") {
			const res = await runColabLogin({ profileDir: this.#profileDir });
			return toolResult<Record<string, unknown>>({ linked: true, email: res.email })
				.text(`Google Colab connected${res.email ? ` as ${res.email}` : ""}!`)
				.done();
		}

		if (params.action === "disconnect") {
			const removed = clearColabAuth(this.#profileDir);
			return toolResult<Record<string, unknown>>({ linked: false, removed })
				.text(removed ? "Google Colab disconnected and session cleared." : "Google Colab was already disconnected.")
				.done();
		}

		if (params.action === "create_local_notebook") {
			if (!params.file_path?.trim()) {
				throw new ToolError("Action 'create_local_notebook' requires 'file_path' (e.g. 'train.ipynb').");
			}
			if (!params.cells || params.cells.length === 0) {
				throw new ToolError("Action 'create_local_notebook' requires at least one entry in 'cells'.");
			}
			const resolved = path.isAbsolute(params.file_path.trim())
				? params.file_path.trim()
				: path.resolve(this.#cwd, params.file_path.trim());
			const res = createLocalColabNotebook({
				filePath: resolved,
				cells: params.cells,
				accelerator: params.accelerator,
			});
			return toolResult<Record<string, unknown>>({ filePath: res.filePath, cellCount: res.cellCount })
				.text(`Created Colab-ready notebook ${res.filePath} (${res.cellCount} cells).`)
				.done();
		}

		if (!status.linked) {
			throw new ToolError("Google Colab is not connected. Call colab(action='connect') first.");
		}

		if (params.action === "create_notebook" || params.action === "open_notebook") {
			const res = await openColabNotebook({
				profileDir: this.#profileDir,
				url: params.action === "open_notebook" ? params.url : undefined,
			});
			return toolResult<Record<string, unknown>>({ url: res.url, title: res.title })
				.text(`Opened Google Colab notebook: ${res.title} (${res.url})`)
				.done();
		}

		if (params.action === "set_runtime") {
			if (!params.accelerator) {
				throw new ToolError("Action 'set_runtime' requires 'accelerator' ('cpu', 't4', 'l4', 'a100', or 'tpu').");
			}
			const res = await setColabRuntime({
				profileDir: this.#profileDir,
				accelerator: params.accelerator,
				url: params.url,
			});
			return toolResult<Record<string, unknown>>({ accelerator: res.accelerator, applied: res.applied })
				.text(res.message)
				.done();
		}

		if (params.action === "add_cell" || params.action === "run_cell") {
			if (!params.code?.trim()) {
				throw new ToolError(`Action '${params.action}' requires 'code'.`);
			}
			const res = await addAndRunColabCell({
				profileDir: this.#profileDir,
				code: params.code,
				run: params.action === "run_cell",
				url: params.url,
				waitMs: params.wait_ms,
			});
			const formatted = formatColabOutputs(res.outputs);
			return toolResult<Record<string, unknown>>({ url: res.url, outputCount: res.outputs.length, outputs: res.outputs })
				.text(wrapUntrustedData(`colab:${res.url}`, formatted || "Cell added/executed (no stdout/image output)."))
				.done();
		}

		if (params.action === "run_all") {
			const res = await runAllColabCells({
				profileDir: this.#profileDir,
				url: params.url,
				waitMs: params.wait_ms,
			});
			const formatted = formatColabOutputs(res.outputs);
			return toolResult<Record<string, unknown>>({ url: res.url, outputCount: res.outputs.length, outputs: res.outputs })
				.text(wrapUntrustedData(`colab:${res.url}`, formatted || "Triggered Run All (no output captured yet)."))
				.done();
		}

		if (params.action === "get_outputs") {
			const res = await getColabOutputs({ profileDir: this.#profileDir, url: params.url });
			const formatted = formatColabOutputs(res.outputs);
			return toolResult<Record<string, unknown>>({ url: res.url, outputCount: res.outputs.length, outputs: res.outputs })
				.text(wrapUntrustedData(`colab:${res.url}`, formatted || "No cell outputs found."))
				.done();
		}

		throw new ToolError(`Unsupported Colab action: ${(params as ColabToolParams).action}`);
	}
}

function formatColabOutputs(outputs: Array<{ cellIndex: number; text: string; imagePaths: string[] }>): string {
	return outputs
		.map(o => {
			const imgs = o.imagePaths.map(p => `[Plot image saved to ${p} - use read tool to view]`).join("\n");
			return `[Cell ${o.cellIndex}]\n${[o.text, imgs].filter(Boolean).join("\n")}`;
		})
		.join("\n\n");
}
