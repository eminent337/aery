import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildBackgroundJobScript,
	buildMountDrivePython,
	parseColabDriveMountOutput,
	parseDevToolsActivePort,
	sanitizeColabJobId,
	sanitizeColabWorkspaceName,
	splitBufferIntoBase64Chunks,
	validateTarArchiveEntries,
} from "../../src/connectors/colab-browser";
import { ColabTool } from "../../src/tools/colab";

describe("Colab Pro + 5TB Drive Remote Workspace helpers", () => {
	it("sanitizes workspace names and rejects traversal or empty input", () => {
		expect(sanitizeColabWorkspaceName("aery-geoai_v2")).toBe("aery-geoai_v2");
		expect(() => sanitizeColabWorkspaceName("")).toThrow();
		expect(() => sanitizeColabWorkspaceName("..")).toThrow();
		expect(() => sanitizeColabWorkspaceName("../escape")).toThrow();
		expect(() => sanitizeColabWorkspaceName("-flag")).toThrow();
	});

	it("sanitizes job IDs and validates tar archive entries against zip-slip", () => {
		expect(sanitizeColabJobId("train_unet-01")).toBe("train_unet-01");
		expect(sanitizeColabJobId()).toMatch(/^job-/);
		expect(() => sanitizeColabJobId("../evil")).toThrow();
		expect(() => sanitizeColabJobId("bad id")).toThrow();

		expect(() => validateTarArchiveEntries(["./src/main.py", "checkpoints/best.pt"])).not.toThrow();
		expect(() => validateTarArchiveEntries(["/etc/passwd"])).toThrow();
		expect(() => validateTarArchiveEntries(["../../outside.txt"])).toThrow();
		expect(() => validateTarArchiveEntries(["C:\\Windows\\System32\\cmd.exe"])).toThrow();
	});

	it("builds Drive mount python with workspace creation and disk usage check", () => {
		const py = buildMountDrivePython({
			mountPoint: "/content/drive",
			workspacePath: "/content/drive/MyDrive/aery-workspaces/sar-project",
		});
		expect(py).toContain("from google.colab import drive");
		expect(py).toContain('drive.mount(__mp, force_remount=False)');
		expect(py).toContain("/content/drive/MyDrive/aery-workspaces/sar-project");
		expect(py).toContain("AERY_DRIVE_MOUNTED:");
	});

	it("builds detached nohup background job script with pid, log, and exit tracking", () => {
		const built = buildBackgroundJobScript({
			jobId: "sar_epoch5",
			command: "python3 train.py --epochs 50",
			cwd: "/content/drive/MyDrive/aery-workspaces/sar",
		});
		expect(built.pidPath).toBe("/tmp/aery-jobs/sar_epoch5.pid");
		expect(built.logPath).toBe("/tmp/aery-jobs/sar_epoch5.log");
		expect(built.exitPath).toBe("/tmp/aery-jobs/sar_epoch5.exit");
		expect(built.script).toContain("nohup bash -c");
		expect(built.script).toContain("'/content/drive/MyDrive/aery-workspaces/sar'");
	});

	it("parses Drive mount telemetry and splits binary buffers into exact base64 chunks", () => {
		const parsedOk = parseColabDriveMountOutput(
			"Mounted at /content/drive\nAERY_DRIVE_MOUNTED: mount=/content/drive total_gb=5120.0 free_gb=4891.5 workspace=/content/drive/MyDrive/aery-workspaces/geoai\n",
		);
		expect(parsedOk).toEqual({
			mounted: true,
			mountPoint: "/content/drive",
			totalGb: 5120,
			freeGb: 4891.5,
			workspacePath: "/content/drive/MyDrive/aery-workspaces/geoai",
		});

		expect(parseColabDriveMountOutput("__AERY_SH_abc_START__no mount__AERY_SH_abc_END__")).toEqual({ mounted: false });

		const raw = Buffer.alloc(9500, 0xab);
		const chunks = splitBufferIntoBase64Chunks(raw, 4000);
		expect(chunks).toHaveLength(3);
		const rebuilt = Buffer.concat(chunks.map(c => Buffer.from(c, "base64")));
		expect(rebuilt.equals(raw)).toBe(true);

		expect(parseDevToolsActivePort("41234\n/devtools/browser/abc-123\n")).toBe(
			"ws://127.0.0.1:41234/devtools/browser/abc-123",
		);
		expect(parseDevToolsActivePort("bad\n/devtools/browser/x")).toBeNull();
		expect(parseDevToolsActivePort("41234\nno-leading-slash")).toBeNull();
	});
});

describe("ColabTool remote workspace action dispatch & validation", () => {
	let tmpDir: string;
	let profileDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-ws-test-"));
		profileDir = path.join(tmpDir, "profile");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("validates required params for sync_push, sync_pull, run_background, job_status, job_logs", async () => {
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir, {
			getAuthStatus: () => ({ linked: true, email: "pro@example.com" }),
		});

		await expect(tool.execute("e1", { action: "sync_push" })).rejects.toThrow(/requires 'local_path'/);
		await expect(tool.execute("e2", { action: "sync_pull", local_path: "out" })).rejects.toThrow(/requires both/);
		await expect(tool.execute("e3", { action: "run_background" })).rejects.toThrow(/requires 'command'/);
		await expect(tool.execute("e4", { action: "job_status" })).rejects.toThrow(/requires 'job_id'/);
		await expect(tool.execute("e5", { action: "job_logs" })).rejects.toThrow(/requires 'job_id'/);
	});

	it("dispatches mount_drive, sync_push, sync_pull, run_background, job_status, and job_logs cleanly", async () => {
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir, {
			getAuthStatus: () => ({ linked: true, email: "pro@example.com" }),
			mountDrive: async opts => ({
				url: "https://colab.research.google.com/drive/abc",
				mountPoint: opts.mountPoint ?? "/content/drive",
				mounted: true,
				workspacePath: `/content/drive/MyDrive/aery-workspaces/${opts.workspaceName}`,
				output: "AERY_DRIVE_MOUNTED: total_gb=5120.0 free_gb=4980.0",
			}),
			syncPush: async opts => ({
				url: "https://colab.research.google.com/drive/abc",
				localPath: opts.localPath,
				remotePath: opts.remotePath ?? "/content/proj",
				archiveBytes: 2048,
			}),
			syncPull: async opts => ({
				remotePath: opts.remotePath,
				localPath: opts.localPath,
				archiveBytes: 4096,
				fileCount: 12,
			}),
			startBackgroundJob: async opts => ({
				url: "https://colab.research.google.com/drive/abc",
				jobId: opts.jobId ?? "job-1",
				pid: 4242,
				pidPath: "/tmp/aery-jobs/job-1.pid",
				logPath: "/tmp/aery-jobs/job-1.log",
				exitPath: "/tmp/aery-jobs/job-1.exit",
				output: "PID=4242",
			}),
			getBackgroundJobStatus: async opts => ({
				url: "https://colab.research.google.com/drive/abc",
				jobId: opts.jobId,
				status: "running",
				pid: 4242,
				logBytes: 512,
				tail: "Epoch 1/10 loss=0.14",
			}),
			readBackgroundJobLogs: async opts => ({
				url: "https://colab.research.google.com/drive/abc",
				jobId: opts.jobId,
				logPath: `/tmp/aery-jobs/${opts.jobId}.log`,
				tailLines: opts.tailLines ?? 100,
				logs: "Epoch 1/10 loss=0.14\nEpoch 2/10 loss=0.09",
			}),
		});

		const m = await tool.execute("a1", { action: "mount_drive", workspace_name: "sar-geoai" });
		expect((m.details as { workspacePath: string }).workspacePath).toBe(
			"/content/drive/MyDrive/aery-workspaces/sar-geoai",
		);
		expect(m.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("5120.0");

		const push = await tool.execute("a2", {
			action: "sync_push",
			local_path: "repo",
			remote_path: "/content/drive/MyDrive/aery-workspaces/sar-geoai",
		});
		expect((push.details as { localPath: string }).localPath).toBe(path.resolve(tmpDir, "repo"));

		const pull = await tool.execute("a3", {
			action: "sync_pull",
			remote_path: "/content/drive/MyDrive/aery-workspaces/sar-geoai/outputs",
			local_path: "outputs",
		});
		expect((pull.details as { fileCount: number }).fileCount).toBe(12);

		const bg = await tool.execute("a4", {
			action: "run_background",
			job_id: "train_run",
			command: "python3 train.py",
		});
		expect((bg.details as { pid: number }).pid).toBe(4242);

		const st = await tool.execute("a5", { action: "job_status", job_id: "train_run" });
		expect((st.details as { status: string }).status).toBe("running");

		const lg = await tool.execute("a6", { action: "job_logs", job_id: "train_run", tail_lines: 50 });
		expect(lg.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("Epoch 2/10");
	});

	it("validates and dispatches mcp_connect, mcp_tools, and mcp_call with untrusted wrapping", async () => {
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir, {
			getAuthStatus: () => ({ linked: true, email: "pro@example.com" }),
			connectMcp: async opts => ({
				connected: true,
				port: 41001,
				url: opts.url ?? "https://colab.research.google.com/notebooks/empty.ipynb",
				serverInfo: {
					protocolVersion: "2024-11-05",
					serverInfo: { name: "ColabMCP", version: "1.0.0" },
				},
				tools: [
					{ name: "get_cells", description: "Gets notebook cells" },
					{ name: "run_code_cell", description: "Executes a code cell" },
				],
			}),
			listMcpTools: async opts => ({
				url: opts.url ?? "https://colab.research.google.com/notebooks/empty.ipynb",
				tools: [{ name: "get_cells", description: "Gets notebook cells" }],
			}),
			callMcpTool: async opts => ({
				url: opts.url ?? "https://colab.research.google.com/notebooks/empty.ipynb",
				toolName: opts.name,
				result: {
					content: [{ type: "text", text: JSON.stringify({ echoArgs: opts.arguments ?? {} }) }],
					structuredContent: { echoArgs: opts.arguments ?? {} },
				},
			}),
		});

		await expect(tool.execute("m0", { action: "mcp_call" })).rejects.toThrow(/requires 'mcp_tool_name'/);

		const conn = await tool.execute("m1", { action: "mcp_connect" });
		expect((conn.details as { connected: boolean; port: number }).connected).toBe(true);
		expect((conn.details as { port: number }).port).toBe(41001);
		expect(conn.content.map(c => (c.type === "text" ? c.text : "")).join("")).toContain("ColabMCP");

		const listed = await tool.execute("m2", { action: "mcp_tools" });
		expect((listed.details as { toolCount: number }).toolCount).toBe(1);
		const listedText = listed.content.map(c => (c.type === "text" ? c.text : "")).join("");
		expect(listedText).toContain("get_cells");
		expect(listedText).toContain("untrusted");

		const called = await tool.execute("m3", {
			action: "mcp_call",
			mcp_tool_name: "get_cells",
			mcp_arguments: { includeOutputs: true },
		});
		expect((called.details as { toolName: string }).toolName).toBe("get_cells");
		const callText = called.content.map(c => (c.type === "text" ? c.text : "")).join("");
		expect(callText).toContain('"includeOutputs":true');
		expect(callText).toContain("untrusted");
	});
});
