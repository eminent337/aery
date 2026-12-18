import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildColabVideoPythonScript,
	type ColabVideoOps,
	isColabVideoAvailable,
	resolveColabVideoDimensions,
	runColabVideoGeneration,
} from "@aryee337/aery/tools/colab-video";

describe("colab-video", () => {
	it("resolves T4-safe dimensions divisible by 32 (LTX) and 16 (Wan2.1)", () => {
		for (const ratio of ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"]) {
			const ltx = resolveColabVideoDimensions("ltx-video", ratio);
			expect(ltx.width % 32).toBe(0);
			expect(ltx.height % 32).toBe(0);

			const wan = resolveColabVideoDimensions("wan2.1-1.3b", ratio);
			expect(wan.width % 16).toBe(0);
			expect(wan.height % 16).toBe(0);
		}
	});

	it("builds valid Python inference scripts for ltx-video and wan2.1-1.3b", () => {
		const ltxScript = buildColabVideoPythonScript({
			model: "ltx-video",
			prompt: 'ocean waves "sunset"',
			ratio: "16:9",
			duration: 4,
			outputPath: "/tmp/out-ltx.mp4",
		});
		expect(ltxScript).toContain("Lightricks/LTX-Video");
		expect(ltxScript).toContain("LTXPipeline");
		expect(ltxScript).toContain("WIDTH = 704");
		expect(ltxScript).toContain("HEIGHT = 480");
		expect(ltxScript).toContain('print("STAGE:');
		expect(ltxScript).toContain('print(f"STEP:');

		const wanScript = buildColabVideoPythonScript({
			model: "wan2.1-1.3b",
			prompt: "cyberpunk street rain",
			ratio: "9:16",
			duration: 5,
			outputPath: "/tmp/out-wan.mp4",
		});
		expect(wanScript).toContain("Wan-AI/Wan2.1-T2V-1.3B-Diffusers");
		expect(wanScript).toContain("AutoencoderKLWan");
		expect(wanScript).toContain("WanPipeline");
		expect(wanScript).toContain("WIDTH = 480");
		expect(wanScript).toContain("HEIGHT = 832");
	});

	it("detects Colab availability from .linked.json", () => {
		const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-avail-"));
		try {
			expect(isColabVideoAvailable(tmpProfile)).toBe(false);
			fs.writeFileSync(path.join(tmpProfile, ".linked.json"), JSON.stringify({ email: "user@example.com" }));
			expect(isColabVideoAvailable(tmpProfile)).toBe(true);
		} finally {
			fs.rmSync(tmpProfile, { recursive: true, force: true });
		}
	});

	it("orchestrates MCP bridge, T4 runtime switch, keep-alive, polling, download, and cleanup", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-run-"));
		const profileDir = path.join(tmpDir, "profile");
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ email: "user@example.com" }));
		const localOutputPath = path.join(tmpDir, "result.mp4");

		const callOrder: string[] = [];
		const keepAliveStates: boolean[] = [];
		const progressNotes: string[] = [];
		let nvidiaChecks = 0;
		let polls = 0;

		const mockOps: ColabVideoOps = {
			connectColabMcp: async () => {
				callOrder.push("connectColabMcp");
				return { connected: true, port: 9999, url: "https://colab.research.google.com/", serverInfo: null, tools: [] };
			},
			runColabShell: async opts => {
				callOrder.push(`runColabShell:${opts.command.slice(0, 10)}`);
				if (opts.command.startsWith("nvidia-smi")) {
					nvidiaChecks += 1;
					// First check returns no GPU so T4 switch triggers; second returns Tesla T4.
					return {
						url: "https://colab.research.google.com/",
						exitCode: nvidiaChecks === 1 ? 1 : 0,
						stdout: nvidiaChecks === 1 ? "" : "Tesla T4\n",
						stderr: "",
					};
				}
				return { url: "https://colab.research.google.com/", exitCode: 0, stdout: "ok", stderr: "" };
			},
			setColabRuntime: async opts => {
				callOrder.push(`setColabRuntime:${opts.accelerator}`);
				return { accelerator: opts.accelerator, applied: true, message: "Switched to T4" };
			},
			setColabKeepAlive: (_dir, enabled) => {
				callOrder.push(`keepAlive:${enabled}`);
				keepAliveStates.push(enabled);
				return { keepAlive: enabled, activeSession: true };
			},
			startColabBackgroundJob: async opts => {
				callOrder.push("startColabBackgroundJob");
				return {
					url: "https://colab.research.google.com/",
					jobId: opts.jobId ?? "job",
					pid: 1234,
					pidPath: "/tmp/p.pid",
					logPath: "/tmp/p.log",
					exitPath: "/tmp/p.exit",
					output: "PID=1234",
				};
			},
			getColabBackgroundJobStatus: async opts => {
				polls += 1;
				callOrder.push(`poll:${polls}`);
				if (polls === 1) {
					return {
						url: "https://colab.research.google.com/",
						jobId: opts.jobId,
						status: "running",
						logBytes: 42,
						tail: "STAGE: Loading LTX-Video weights...",
					};
				}
				return {
					url: "https://colab.research.google.com/",
					jobId: opts.jobId,
					status: "exited",
					exitCode: 0,
					logBytes: 120,
					tail: "STEP: 28/28\nDONE: /tmp/out.mp4",
				};
			},
			downloadColabFile: async opts => {
				callOrder.push("downloadColabFile");
				fs.writeFileSync(opts.localPath, Buffer.from("colab-mp4-data"));
				return { remotePath: opts.remotePath, localPath: opts.localPath, bytes: 14 };
			},
			disconnectColabRuntime: async () => ({ disconnected: true, message: "ok" }),
			manageColabSessions: async () => ({ url: "", sessionsFound: 0, terminated: 0, dialogText: "" }),
		};

		try {
			const res = await runColabVideoGeneration({
				model: "ltx-video",
				prompt: "golden waves at dusk",
				ratio: "16:9",
				duration: 4,
				localOutputPath,
				profileDir,
				pollIntervalMs: 5,
				ops: mockOps,
				onProgress: note => progressNotes.push(note),
			});

			expect(res.videoPath).toBe(localOutputPath);
			expect(fs.readFileSync(localOutputPath, "utf8")).toBe("colab-mp4-data");
			expect(callOrder[0]).toBe("connectColabMcp");
			expect(callOrder).toContain("setColabRuntime:t4");
			expect(callOrder).toContain("startColabBackgroundJob");
			expect(callOrder).toContain("downloadColabFile");
			expect(keepAliveStates).toEqual([true, false]);
			expect(progressNotes).toContain("Loading LTX-Video weights...");
			expect(progressNotes).toContain("Colab GPU rendering 28/28");
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
