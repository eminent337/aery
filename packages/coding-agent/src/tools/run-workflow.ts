/**
 * Dynamic Python Workflows (`run_workflow` tool).
 *
 * Inspired by Antigravity's `run_workflow` (v1.5.14):
 * - Runs a Python orchestration script with built-in primitives:
 *   `args`, `phase(name)`, `parallel(callables)`, `pipeline(initial, *stages)`,
 *   `shell(cmd)`, and `agent(prompt, role="worker")`.
 * - Wraps the script in a function so top-level `return <expr>` works cleanly
 *   without throwing Python's `'return' outside function` SyntaxError.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import type { ToolSession } from "../sdk";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";

const RunWorkflowSchema = z.object({
	script: z.string().optional().describe("Python workflow source code (supports top-level return)"),
	script_path: z.string().optional().describe("Absolute path to a Python workflow script file"),
	args: z.record(z.string(), z.unknown()).optional().describe("Optional dictionary exposed as `args` in Python"),
	cwd: z.string().optional().describe("Optional working directory"),
	description: z.string().optional().describe("Brief summary of the workflow goal"),
	timeout_seconds: z.number().int().min(1).max(600).optional().describe("Timeout in seconds (default 120)"),
});

export type RunWorkflowParams = z.infer<typeof RunWorkflowSchema>;

export interface RunWorkflowResult {
	ok: boolean;
	phases: string[];
	result: unknown;
	stdout: string;
	stderr: string;
	durationMs: number;
}

function buildPythonHarness(userSource: string, argsJson: string, cwd: string): string {
	const indented = userSource
		.split("\n")
		.map(line => `    ${line}`)
		.join("\n");

	return `import concurrent.futures
import json
import os
import subprocess
import sys

args = json.loads(${JSON.stringify(argsJson)})
_phases = []
_cwd = ${JSON.stringify(cwd)}

def phase(name):
    _phases.append(str(name))
    print(f"[phase] {name}", flush=True)

def parallel(tasks, max_workers=8):
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = [pool.submit(fn) for fn in tasks]
        return [f.result() for f in futures]

def pipeline(initial, *stages):
    val = initial
    for stage in stages:
        val = stage(val)
    return val

def shell(cmd):
    proc = subprocess.run(cmd, shell=True, cwd=_cwd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"shell command failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout.strip()

def agent(prompt, role="worker", model=None):
    cmd = ["aery", "-p", str(prompt), "--no-session"]
    if model:
        cmd.extend(["--model", str(model)])
    proc = subprocess.run(cmd, cwd=_cwd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"agent({role}) failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc.stdout.strip()

def __workflow_main__():
${indented || "    return None"}

try:
    _val = __workflow_main__()
    print("__AERY_WORKFLOW_RESULT__=" + json.dumps({"ok": True, "phases": _phases, "result": _val}, default=str))
except Exception as _exc:
    print("__AERY_WORKFLOW_RESULT__=" + json.dumps({"ok": False, "phases": _phases, "error": str(_exc)}), file=sys.stderr)
    sys.exit(1)
`;
}

export async function executePythonWorkflow(options: {
	script: string;
	args?: Record<string, unknown>;
	cwd?: string;
	timeoutMs?: number;
}): Promise<RunWorkflowResult> {
	const started = Date.now();
	const cwd = options.cwd ?? process.cwd();
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-workflow-"));
	const scriptFile = path.join(tmpDir, "workflow.py");
	const harness = buildPythonHarness(options.script, JSON.stringify(options.args ?? {}), cwd);
	fs.writeFileSync(scriptFile, harness, "utf8");

	try {
		const proc = Bun.spawn(["python3", scriptFile], {
			cwd,
			stdout: "pipe",
			stderr: "pipe",
		});

		const timeoutMs = options.timeoutMs ?? 120_000;
		const timer = setTimeout(() => {
			try {
				proc.kill();
			} catch {
				// Ignore
			}
		}, timeoutMs);

		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		clearTimeout(timer);

		const marker = "__AERY_WORKFLOW_RESULT__=";
		const outLines = stdout.split("\n");
		const resultLine = [...outLines].reverse().find(l => l.startsWith(marker));
		const cleanStdout = outLines.filter(l => !l.startsWith(marker)).join("\n").trim();

		if (exitCode === 0 && resultLine) {
			const parsed = JSON.parse(resultLine.slice(marker.length)) as {
				ok: boolean;
				phases: string[];
				result: unknown;
			};
			return {
				ok: true,
				phases: parsed.phases ?? [],
				result: parsed.result,
				stdout: cleanStdout,
				stderr: stderr.trim(),
				durationMs: Date.now() - started,
			};
		}

		const errLine = stderr
			.split("\n")
			.reverse()
			.find(l => l.startsWith(marker));
		let errMsg = stderr.trim() || `Python workflow exited with code ${exitCode}`;
		if (errLine) {
			try {
				const parsedErr = JSON.parse(errLine.slice(marker.length)) as { error?: string };
				if (parsedErr.error) errMsg = parsedErr.error;
			} catch {
				// Keep raw stderr
			}
		}
		throw new ToolError(`Workflow failed: ${errMsg}`);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

export class RunWorkflowTool implements AgentTool<typeof RunWorkflowSchema> {
	readonly name = "run_workflow";
	readonly label = "Run Workflow";
	readonly loadMode = "discoverable";
	readonly summary = "Execute a Python workflow script with parallel(), pipeline(), phase(), shell(), and agent()";
	readonly description =
		"Run a dynamic Python workflow script that orchestrates parallel fan-outs, staged pipelines, shell tasks, or agent calls. Supports top-level `return`.";
	readonly parameters = RunWorkflowSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	async execute(_toolCallId: string, params: RunWorkflowParams): Promise<AgentToolResult<Record<string, unknown>>> {
		let source = params.script;
		if (!source && params.script_path) {
			if (!fs.existsSync(params.script_path)) {
				throw new ToolError(`Workflow script not found: ${params.script_path}`);
			}
			source = fs.readFileSync(params.script_path, "utf8");
		}
		if (!source?.trim()) {
			throw new ToolError("Provide either 'script' or 'script_path'.");
		}

		const res = await executePythonWorkflow({
			script: source,
			args: params.args,
			cwd: params.cwd ?? this.session.cwd,
			timeoutMs: (params.timeout_seconds ?? 120) * 1000,
		});

		const text = [
			params.description ? `Workflow: ${params.description}` : "Workflow completed",
			res.phases.length > 0 ? `Phases: ${res.phases.join(" -> ")}` : undefined,
			`Duration: ${res.durationMs}ms`,
			res.stdout ? `Output:\n${res.stdout}` : undefined,
			`Result:\n${JSON.stringify(res.result, null, 2)}`,
		]
			.filter(Boolean)
			.join("\n");

		return toolResult<Record<string, unknown>>({
			ok: res.ok,
			phases: res.phases,
			durationMs: res.durationMs,
			result: res.result,
		})
			.text(text)
			.done();
	}
}
