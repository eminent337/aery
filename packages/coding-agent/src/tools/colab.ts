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
	clearColabOutputs,
	createLocalColabNotebook,
	deleteColabCell,
	downloadColabFile,
	downloadColabNotebook,
	editColabCell,
	getColabAuthStatus,
	getColabOutputs,
	getColabProfileDir,
	getColabRuntimeStats,
	interruptColabExecution,
	listColabCells,
	openColabNotebook,
	restartColabRuntime,
	runAllColabCells,
	runColabCommandPalette,
	runColabLogin,
	runColabShell,
	runColabTerminal,
	setColabKeepAlive,
	setColabRuntime,
	uploadColabFile,
	uploadColabNotebook,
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
		"runtime_stats",
		"keep_alive",
		"interrupt",
		"restart_runtime",
		"list_cells",
		"add_cell",
		"run_cell",
		"edit_cell",
		"delete_cell",
		"clear_outputs",
		"run_all",
		"run_shell",
		"terminal",
		"command_palette",
		"get_outputs",
		"upload_file",
		"download_file",
		"upload_notebook",
		"download_notebook",
		"create_local_notebook",
	] as const),
	url: z.string().optional().describe("Colab, Google Drive, or GitHub notebook URL"),
	code: z.string().optional().describe("Python code for add_cell / run_cell / edit_cell"),
	command: z.string().optional().describe("Bash command to execute on the Colab GPU VM for run_shell or terminal"),
	query: z
		.string()
		.optional()
		.describe(
			"Search query for command_palette (Ctrl+Shift+P), e.g. 'Show terminal', 'Antigravity CLI', 'Disconnect and delete runtime'",
		),
	keys: z
		.array(z.string())
		.optional()
		.describe("Interactive keystrokes for terminal (e.g. ['Ctrl+C'], ['Tab'], ['Enter'])"),
	raw: z
		.boolean()
		.optional()
		.describe("For terminal: send raw input without exit-code wrapper (for interactive CLIs like agy, tmux, htop)"),
	cell_index: z.number().int().min(0).optional().describe("0-based cell index for edit_cell or delete_cell"),
	run: z
		.boolean()
		.optional()
		.describe("For edit_cell or command_palette: whether to execute after editing/searching (default true)"),
	accelerator: z
		.enum(["cpu", "t4", "l4", "a100", "tpu"] as const)
		.optional()
		.describe("Hardware accelerator for set_runtime or create_local_notebook"),
	high_ram: z.boolean().optional().describe("Colab Pro High-RAM toggle for set_runtime"),
	enabled: z.boolean().optional().describe("Enable or disable keep_alive background session protection"),
	wait_ms: z.number().int().min(1_500).max(180_000).optional().describe("Max ms to wait for cell/shell execution"),
	local_path: z
		.string()
		.optional()
		.describe("Local file path for upload_file, download_file, upload_notebook, or download_notebook"),
	remote_path: z.string().optional().describe("Remote VM path on Colab (e.g. '/content/model.pt') for upload_file / download_file"),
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
	readonly summary = "Full cloud GPU/TPU workstation on Google Colab (cells, shell, files, High-RAM, keep-alive, Browsercast)";
	readonly description =
		"Control Google Colab Pro/Free as a full cloud GPU/TPU workstation: " +
		"auth (status, connect, disconnect), notebooks (create_notebook, open_notebook, upload_notebook, download_notebook, create_local_notebook), " +
		"runtime (set_runtime [cpu|t4|l4|a100|tpu + high_ram], runtime_stats, keep_alive, interrupt, restart_runtime), " +
		"cells & shell (list_cells, add_cell, run_cell, edit_cell, delete_cell, clear_outputs, run_all, run_shell, terminal, get_outputs), " +
		"command_palette (Ctrl+Shift+P), and two-way file transfer (upload_file, download_file). Streams live on Browsercast (/projector).";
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
				highRam: params.high_ram,
				url: params.url,
			});
			return toolResult<Record<string, unknown>>({
				accelerator: res.accelerator,
				highRam: res.highRam,
				applied: res.applied,
			})
				.text(res.message)
				.done();
		}

		if (params.action === "keep_alive") {
			const enabled = params.enabled ?? true;
			const res = setColabKeepAlive(this.#profileDir, enabled);
			return toolResult<Record<string, unknown>>({ ...res })
				.text(
					res.activeSession
						? `Colab keep-alive ${enabled ? "enabled (session will stay open during long training)" : "disabled"}.`
						: `Colab keep-alive preference noted (${enabled}), but no active browser session is open yet.`,
				)
				.done();
		}

		if (params.action === "runtime_stats") {
			const res = await getColabRuntimeStats({ profileDir: this.#profileDir, url: params.url });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(
					`Colab runtime: ${res.statusText} | connected=${res.connected} | executing=${res.executing} | keepAlive=${res.keepAlive} | cells=${res.cellCount} (${res.url})`,
				)
				.done();
		}

		if (params.action === "interrupt") {
			const res = await interruptColabExecution({ profileDir: this.#profileDir, url: params.url });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(res.message)
				.done();
		}

		if (params.action === "restart_runtime") {
			const res = await restartColabRuntime({ profileDir: this.#profileDir, url: params.url });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(res.message)
				.done();
		}

		if (params.action === "list_cells") {
			const res = await listColabCells({ profileDir: this.#profileDir, url: params.url });
			const lines = res.cells.map(
				c => `[${c.index}] (${c.type}${c.hasOutput ? ", has output" : ""}) ${c.preview || "<empty>"}`,
			);
			return toolResult<Record<string, unknown>>({ url: res.url, cellCount: res.cells.length, cells: res.cells })
				.text(wrapUntrustedData(`colab:${res.url}`, lines.join("\n") || "No cells found."))
				.done();
		}

		if (params.action === "edit_cell") {
			if (typeof params.cell_index !== "number") {
				throw new ToolError("Action 'edit_cell' requires 'cell_index' (0-based integer).");
			}
			if (!params.code?.trim()) {
				throw new ToolError("Action 'edit_cell' requires 'code'.");
			}
			const res = await editColabCell({
				profileDir: this.#profileDir,
				cellIndex: params.cell_index,
				code: params.code,
				run: params.run ?? true,
				url: params.url,
				waitMs: params.wait_ms,
			});
			const formatted = formatColabOutputs(res.outputs);
			return toolResult<Record<string, unknown>>({
				url: res.url,
				cellIndex: res.cellIndex,
				outputCount: res.outputs.length,
				outputs: res.outputs,
			})
				.text(wrapUntrustedData(`colab:${res.url}`, formatted || `Edited cell ${res.cellIndex}.`))
				.done();
		}

		if (params.action === "delete_cell") {
			if (typeof params.cell_index !== "number") {
				throw new ToolError("Action 'delete_cell' requires 'cell_index' (0-based integer).");
			}
			const res = await deleteColabCell({
				profileDir: this.#profileDir,
				cellIndex: params.cell_index,
				url: params.url,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Deleted cell ${params.cell_index} (${res.remainingCells} cells remaining).`)
				.done();
		}

		if (params.action === "clear_outputs") {
			const res = await clearColabOutputs({ profileDir: this.#profileDir, url: params.url });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(res.cleared ? "Cleared all Colab cell outputs." : "Could not locate 'Clear all outputs' menu item.")
				.done();
		}

		if (params.action === "run_shell") {
			if (!params.command?.trim()) {
				throw new ToolError("Action 'run_shell' requires 'command' (e.g. 'nvidia-smi' or 'pip install -q timm').");
			}
			const res = await runColabShell({
				profileDir: this.#profileDir,
				command: params.command,
				url: params.url,
				waitMs: params.wait_ms,
			});
			const body = [
				`exit_code: ${res.exitCode}`,
				res.stdout ? `stdout:\n${res.stdout}` : "",
				res.stderr ? `stderr:\n${res.stderr}` : "",
			]
				.filter(Boolean)
				.join("\n\n");
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-shell:${res.url}`, body))
				.done();
		}

		if (params.action === "upload_file") {
			if (!params.local_path?.trim()) {
				throw new ToolError("Action 'upload_file' requires 'local_path'.");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await uploadColabFile({
				profileDir: this.#profileDir,
				localPath: resolved,
				remotePath: params.remote_path,
				url: params.url,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Uploaded ${resolved} -> ${res.remotePath} (${res.bytes} bytes via ${res.method}).`)
				.done();
		}

		if (params.action === "download_file") {
			if (!params.remote_path?.trim() || !params.local_path?.trim()) {
				throw new ToolError("Action 'download_file' requires both 'remote_path' and 'local_path'.");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await downloadColabFile({
				profileDir: this.#profileDir,
				remotePath: params.remote_path.trim(),
				localPath: resolved,
				url: params.url,
				timeoutMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Downloaded ${res.remotePath} -> ${res.localPath} (${res.bytes} bytes).`)
				.done();
		}

		if (params.action === "upload_notebook") {
			if (!params.local_path?.trim()) {
				throw new ToolError("Action 'upload_notebook' requires 'local_path' (path to a local .ipynb file).");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await uploadColabNotebook({ profileDir: this.#profileDir, localPath: resolved });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Uploaded notebook to Google Colab: ${res.title} (${res.url})`)
				.done();
		}

		if (params.action === "download_notebook") {
			if (!params.local_path?.trim()) {
				throw new ToolError("Action 'download_notebook' requires 'local_path' (destination .ipynb path).");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await downloadColabNotebook({
				profileDir: this.#profileDir,
				localPath: resolved,
				url: params.url,
				timeoutMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Downloaded Colab notebook -> ${res.localPath} (${res.bytes} bytes).`)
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

		if (params.action === "command_palette") {
			const res = await runColabCommandPalette({
				profileDir: this.#profileDir,
				query: params.query ?? "",
				execute: params.run ?? true,
				url: params.url,
			});
			const body = [
				res.executed ? `Executed: ${res.selected ?? "(first match)"}` : "Listed matching commands (not executed).",
				res.matches.length > 0 ? `Matches:\n- ${res.matches.slice(0, 15).join("\n- ")}` : "No matching commands found.",
			].join("\n\n");
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-palette:${res.url}`, body))
				.done();
		}

		if (params.action === "terminal") {
			const res = await runColabTerminal({
				profileDir: this.#profileDir,
				command: params.command,
				keys: params.keys,
				raw: params.raw,
				url: params.url,
				waitMs: params.wait_ms,
			});
			const body = [
				res.exitCode !== undefined ? `exit_code: ${res.exitCode}` : `completed: ${res.completed}`,
				res.output ? `output:\n${res.output}` : "",
				res.screen && res.screen !== res.output ? `screen:\n${res.screen}` : "",
			]
				.filter(Boolean)
				.join("\n\n");
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-terminal:${res.url}`, body || "Colab Terminal opened (empty screen)."))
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
