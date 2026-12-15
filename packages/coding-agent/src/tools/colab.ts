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
	callColabMcpTool,
	clearColabAuth,
	clearColabOutputs,
	connectColabMcp,
	createLocalColabNotebook,
	deleteColabCell,
	disconnectColabRuntime,
	downloadColabFile,
	downloadColabNotebook,
	editColabCell,
	getColabAuthStatus,
	getColabBackgroundJobStatus,
	getColabProfileDir,
	getColabOutputs,
	getColabRuntimeStats,
	interruptColabExecution,
	listColabCells,
	listColabMcpTools,
	manageColabSessions,
	mountColabDrive,
	openColabNotebook,
	readColabBackgroundJobLogs,
	restartColabRuntime,
	runAllColabCells,
	runColabCommandPalette,
	runColabLogin,
	runColabShell,
	runColabTerminal,
	setColabKeepAlive,
	setColabRuntime,
	startColabBackgroundJob,
	syncPullFromColab,
	syncPushToColab,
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
		"disconnect_runtime",
		"manage_sessions",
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
		"save_to_github",
		"create_local_notebook",
		"mount_drive",
		"sync_push",
		"sync_pull",
		"run_background",
		"job_status",
		"job_logs",
		"mcp_connect",
		"mcp_tools",
		"mcp_call",
	] as const),
	url: z
		.string()
		.optional()
		.describe(
			"Colab, Google Drive, or plain GitHub notebook URL (github.com/.../blob/...ipynb and raw.githubusercontent.com URLs are auto-converted to colab.research.google.com/github/...)",
		),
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
	mount_point: z.string().optional().describe("Google Drive mount point on Colab VM (default '/content/drive')"),
	workspace_name: z
		.string()
		.optional()
		.describe("Workspace subfolder under /content/drive/MyDrive/aery-workspaces/ created during mount_drive"),
	excludes: z
		.array(z.string())
		.optional()
		.describe("Extra exclude patterns for sync_push / sync_pull (added to .git, node_modules, .venv, dist, etc.)"),
	job_id: z.string().optional().describe("Background job identifier for run_background, job_status, and job_logs"),
	cwd: z.string().optional().describe("Working directory on Colab VM for run_background"),
	tail_lines: z.number().int().min(1).max(2000).optional().describe("Number of trailing log lines to read for job_logs"),
	terminate_other: z.boolean().optional().describe("For manage_sessions: terminate all sessions except the current notebook"),
	terminate_all: z.boolean().optional().describe("For manage_sessions: terminate all active Colab sessions"),
	mcp_tool_name: z
		.string()
		.optional()
		.describe("Native Colab MCP tool name for mcp_call (e.g. 'get_cells', 'add_code_cell', 'run_code_cell')"),
	mcp_arguments: z
		.record(z.string(), z.any())
		.optional()
		.describe("JSON arguments object passed to the native Colab MCP tool for mcp_call"),
	commit_message: z
		.string()
		.optional()
		.describe("Commit message for save_to_github when syncing a downloaded notebook into a local git repo"),
	push: z
		.boolean()
		.optional()
		.describe("For save_to_github with local_path: whether to git push after committing (default false)"),
});

export type ColabToolParams = z.infer<typeof colabSchema>;

export interface ColabToolDeps {
	getAuthStatus?: typeof getColabAuthStatus;
	mountDrive?: typeof mountColabDrive;
	syncPush?: typeof syncPushToColab;
	syncPull?: typeof syncPullFromColab;
	startBackgroundJob?: typeof startColabBackgroundJob;
	getBackgroundJobStatus?: typeof getColabBackgroundJobStatus;
	readBackgroundJobLogs?: typeof readColabBackgroundJobLogs;
	connectMcp?: typeof connectColabMcp;
	listMcpTools?: typeof listColabMcpTools;
	callMcpTool?: typeof callColabMcpTool;
}

export class ColabTool implements AgentTool<typeof colabSchema> {
	readonly name = "colab";
	readonly label = "Google Colab";
	readonly loadMode = "discoverable";
	readonly summary =
		"Cloud GPU/TPU workstation & 5TB Google Drive workspace on Colab (cells, shell, sync, background jobs, Browsercast)";
	readonly description =
		"Control Google Colab Pro/Free as a full cloud GPU/TPU workstation & 5TB Drive workspace: " +
		"auth (status, connect, disconnect), notebooks (create_notebook, open_notebook, upload_notebook, download_notebook, create_local_notebook), " +
		"runtime (set_runtime [cpu|t4|l4|a100|tpu + high_ram], runtime_stats, keep_alive, interrupt, restart_runtime), " +
		"cells & shell (list_cells, add_cell, run_cell, edit_cell, delete_cell, clear_outputs, run_all, run_shell, terminal, get_outputs), " +
		"command_palette (Ctrl+Shift+P), file transfer (upload_file, download_file), " +
		"native reverse-WebSocket MCP bridge (mcp_connect, mcp_tools, mcp_call - accelerates list_cells/add_cell/run_cell/edit_cell/delete_cell/run_shell once connected), " +
		"and 5TB Drive remote workspace (mount_drive, sync_push, sync_pull, run_background, job_status, job_logs). Streams live on Browsercast (/projector).";
	readonly parameters = colabSchema;
	readonly strict = true;

	readonly #cwd: string;
	readonly #profileDir: string;
	readonly #deps: ColabToolDeps;

	constructor(session?: ToolSession, profileDir?: string, deps?: ColabToolDeps) {
		this.#cwd = session?.cwd ?? process.cwd();
		this.#profileDir = profileDir ?? getColabProfileDir(getAgentDir());
		this.#deps = deps ?? {};
	}

	async execute(
		_toolCallId: string,
		params: ColabToolParams,
		_signal?: AbortSignal,
		_onUpdate?: unknown,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = (this.#deps.getAuthStatus ?? getColabAuthStatus)(this.#profileDir);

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

		if (params.action === "disconnect_runtime") {
			const res = await disconnectColabRuntime({ profileDir: this.#profileDir, url: params.url });
			return toolResult<Record<string, unknown>>({ ...res })
				.text(res.message)
				.done();
		}

		if (params.action === "manage_sessions") {
			const res = await manageColabSessions({
				profileDir: this.#profileDir,
				url: params.url,
				terminateOther: params.terminate_other,
				terminateAll: params.terminate_all,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(
					`Colab active sessions: found=${res.sessionsFound}, terminated=${res.terminated}\n${res.dialogText}`,
				)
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

		if (params.action === "mount_drive") {
			const res = await (this.#deps.mountDrive ?? mountColabDrive)({
				profileDir: this.#profileDir,
				mountPoint: params.mount_point,
				workspaceName: params.workspace_name,
				url: params.url,
				waitMs: params.wait_ms,
			});
			const summaryText = res.mounted
				? res.output
				: `Drive mount cell submitted for ${res.mountPoint}${res.workspacePath ? ` (${res.workspacePath})` : ""}, awaiting Drive OAuth / permission approval in Colab UI (check Browsercast /projector).\n${res.output}`;
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-drive:${res.url}`, summaryText))
				.done();
		}

		if (params.action === "sync_push") {
			if (!params.local_path?.trim()) {
				throw new ToolError("Action 'sync_push' requires 'local_path'.");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await (this.#deps.syncPush ?? syncPushToColab)({
				profileDir: this.#profileDir,
				localPath: resolved,
				remotePath: params.remote_path,
				excludes: params.excludes,
				url: params.url,
				waitMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Synced ${res.localPath} -> ${res.remotePath} (${res.archiveBytes} bytes archive).`)
				.done();
		}

		if (params.action === "sync_pull") {
			if (!params.remote_path?.trim() || !params.local_path?.trim()) {
				throw new ToolError("Action 'sync_pull' requires both 'remote_path' and 'local_path'.");
			}
			const resolved = path.isAbsolute(params.local_path.trim())
				? params.local_path.trim()
				: path.resolve(this.#cwd, params.local_path.trim());
			const res = await (this.#deps.syncPull ?? syncPullFromColab)({
				profileDir: this.#profileDir,
				remotePath: params.remote_path.trim(),
				localPath: resolved,
				excludes: params.excludes,
				url: params.url,
				waitMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(`Pulled ${res.remotePath} -> ${res.localPath} (${res.fileCount} entries, ${res.archiveBytes} bytes archive).`)
				.done();
		}

		if (params.action === "run_background") {
			if (!params.command?.trim()) {
				throw new ToolError("Action 'run_background' requires 'command'.");
			}
			const res = await (this.#deps.startBackgroundJob ?? startColabBackgroundJob)({
				profileDir: this.#profileDir,
				command: params.command,
				jobId: params.job_id,
				cwd: params.cwd,
				url: params.url,
				waitMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(
					`Started Colab background job '${res.jobId}'${res.pid !== undefined ? ` (PID ${res.pid})` : ""}.\n` +
						`Log: ${res.logPath} | Exit file: ${res.exitPath}`,
				)
				.done();
		}

		if (params.action === "job_status") {
			if (!params.job_id?.trim()) {
				throw new ToolError("Action 'job_status' requires 'job_id'.");
			}
			const res = await (this.#deps.getBackgroundJobStatus ?? getColabBackgroundJobStatus)({
				profileDir: this.#profileDir,
				jobId: params.job_id.trim(),
				url: params.url,
				waitMs: params.wait_ms,
			});
			const body = [
				`job_id: ${res.jobId}`,
				`status: ${res.status}`,
				res.pid !== undefined ? `pid: ${res.pid}` : "",
				res.exitCode !== undefined ? `exit_code: ${res.exitCode}` : "",
				`log_bytes: ${res.logBytes}`,
				res.tail ? `tail:\n${res.tail}` : "",
			]
				.filter(Boolean)
				.join("\n");
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-job:${res.jobId}`, body))
				.done();
		}

		if (params.action === "job_logs") {
			if (!params.job_id?.trim()) {
				throw new ToolError("Action 'job_logs' requires 'job_id'.");
			}
			const res = await (this.#deps.readBackgroundJobLogs ?? readColabBackgroundJobLogs)({
				profileDir: this.#profileDir,
				jobId: params.job_id.trim(),
				tailLines: params.tail_lines,
				url: params.url,
				waitMs: params.wait_ms,
			});
			return toolResult<Record<string, unknown>>({ ...res })
				.text(wrapUntrustedData(`colab-job-logs:${res.jobId}`, res.logs || "(empty log)"))
				.done();
		}

		if (params.action === "mcp_connect") {
			const res = await (this.#deps.connectMcp ?? connectColabMcp)({
				profileDir: this.#profileDir,
				url: params.url,
				timeoutMs: params.wait_ms,
			});
			const toolNames = res.tools.map(t => t.name).join(", ");
			const srv = res.serverInfo?.serverInfo?.name ?? "ColabMCP";
			const ver = res.serverInfo?.serverInfo?.version ?? "";
			return toolResult<Record<string, unknown>>({ ...res })
				.text(
					`Connected native Colab MCP bridge on port ${res.port} (${srv}${ver ? ` v${ver}` : ""}) for ${res.url}.\n` +
						`Available MCP tools (${res.tools.length}): ${toolNames || "(none)"}`,
				)
				.done();
		}

		if (params.action === "mcp_tools") {
			const res = await (this.#deps.listMcpTools ?? listColabMcpTools)({
				profileDir: this.#profileDir,
				url: params.url,
				timeoutMs: params.wait_ms,
			});
			const lines = res.tools.map(t => `- ${t.name}${t.description ? `: ${t.description}` : ""}`);
			return toolResult<Record<string, unknown>>({
				url: res.url,
				toolCount: res.tools.length,
				tools: res.tools,
			})
				.text(wrapUntrustedData(`colab-mcp-tools:${res.url}`, lines.join("\n") || "No MCP tools reported."))
				.done();
		}

		if (params.action === "mcp_call") {
			if (!params.mcp_tool_name?.trim()) {
				throw new ToolError("Action 'mcp_call' requires 'mcp_tool_name' (e.g. 'get_cells', 'add_code_cell').");
			}
			const toolName = params.mcp_tool_name.trim();
			const res = await (this.#deps.callMcpTool ?? callColabMcpTool)({
				profileDir: this.#profileDir,
				name: toolName,
				arguments: params.mcp_arguments,
				url: params.url,
				timeoutMs: params.wait_ms,
			});
			const textContent = res.result.content
				.map(block => block.text ?? (block.mimeType ? `[${block.mimeType}]` : ""))
				.filter(Boolean)
				.join("\n");
			const body =
				textContent ||
				(res.result.structuredContent !== undefined
					? JSON.stringify(res.result.structuredContent, null, 2)
					: JSON.stringify(res.result));
			return toolResult<Record<string, unknown>>({
				url: res.url,
				toolName: res.toolName,
				isError: Boolean(res.result.isError),
				structuredContent: res.result.structuredContent,
				content: res.result.content,
			})
				.text(wrapUntrustedData(`colab-mcp:${res.toolName}`, body))
				.done();
		}

		if (params.action === "save_to_github") {
			if (params.local_path?.trim()) {
				const resolved = path.isAbsolute(params.local_path.trim())
					? params.local_path.trim()
					: path.resolve(this.#cwd, params.local_path.trim());
				const dl = await downloadColabNotebook({
					profileDir: this.#profileDir,
					localPath: resolved,
					url: params.url,
				});
				const repoDir = path.dirname(resolved);
				const commitMsg = params.commit_message?.trim() || "chore(colab): sync executed notebook outputs";
				const runGit = async (args: string[]) => {
					const proc = Bun.spawn(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
					const [stdout, stderr, exitCode] = await Promise.all([
						new Response(proc.stdout).text(),
						new Response(proc.stderr).text(),
						proc.exited,
					]);
					return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
				};
				const addRes = await runGit(["add", resolved]);
				if (addRes.exitCode !== 0) {
					return toolResult<Record<string, unknown>>({ downloaded: dl, gitError: addRes.stderr })
						.text(`Downloaded Colab notebook to ${dl.localPath} (${dl.bytes} bytes), but git add failed: ${addRes.stderr}`)
						.done();
				}
				const diffRes = await runGit(["diff", "--cached", "--quiet"]);
				let committed = false;
				let pushed = false;
				let commitOut = "";
				let pushOut = "";
				if (diffRes.exitCode !== 0) {
					const cRes = await runGit(["commit", "-m", commitMsg]);
					if (cRes.exitCode !== 0) {
						throw new ToolError(`Downloaded notebook to ${dl.localPath}, but git commit failed: ${cRes.stderr || cRes.stdout}`);
					}
					committed = true;
					commitOut = cRes.stdout;
					if (params.push) {
						const pRes = await runGit(["push"]);
						if (pRes.exitCode !== 0) {
							throw new ToolError(`Committed ${dl.localPath}, but git push failed: ${pRes.stderr || pRes.stdout}`);
						}
						pushed = true;
						pushOut = pRes.stderr || pRes.stdout;
					}
				}
				return toolResult<Record<string, unknown>>({
					localPath: dl.localPath,
					bytes: dl.bytes,
					committed,
					pushed,
				})
					.text(
						[
							`Downloaded Colab notebook to ${dl.localPath} (${dl.bytes} bytes).`,
							committed ? `Committed: ${commitOut}` : "No git diff (notebook already up to date).",
							pushed ? `Pushed to remote: ${pushOut || "ok"}` : params.push ? "" : "Pass push=true to push to GitHub.",
						]
							.filter(Boolean)
							.join("\n"),
					)
					.done();
			}

			// No local_path provided -> trigger Colab's native "Save a copy in GitHub" dialog via Command Palette
			const pal = await runColabCommandPalette({
				profileDir: this.#profileDir,
				query: "Save a copy in GitHub",
				execute: true,
				url: params.url,
			});
			return toolResult<Record<string, unknown>>({ ...pal })
				.text(
					`Triggered Colab "Save a copy in GitHub" dialog (${pal.executed ? "opened" : "searched"}). ` +
						`Complete repo/branch confirmation in Browsercast (/projector) if prompted, or pass local_path (and optional push=true) to download + commit + push directly via git.`,
				)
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
