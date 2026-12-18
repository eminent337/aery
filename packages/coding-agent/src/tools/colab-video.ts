/**
 * Google Colab GPU video generation backend (`ltx-video` & `wan2.1-1.3b`).
 *
 * Orchestrates Aery's built-in Colab bridge (`colab-browser.ts`) so `/studio` and
 * `generate_video` can render open-weights videos on a free Colab T4/L4/A100 GPU
 * and pull the resulting MP4 locally without extra API keys.
 */

import * as fs from "node:fs";
import { $envpos, getAgentDir, untilAborted } from "@aryee337/aery-utils";
import {
	connectColabMcp,
	disconnectColabRuntime,
	downloadColabFile,
	getColabAuthStatus,
	getColabBackgroundJobStatus,
	getColabProfileDir,
	manageColabSessions,
	runColabShell,
	setColabKeepAlive,
	setColabRuntime,
	startColabBackgroundJob,
} from "../connectors/colab-browser";

export const COLAB_VIDEO_MODELS = ["ltx-video", "wan2.1-1.3b"] as const;
export const DEFAULT_COLAB_VIDEO_MODEL = COLAB_VIDEO_MODELS[0];

const COLAB_VIDEO_MAX_WAIT_MS = 15 * 60 * 1000;

export interface ColabVideoOps {
	connectColabMcp: typeof connectColabMcp;
	setColabRuntime: typeof setColabRuntime;
	setColabKeepAlive: typeof setColabKeepAlive;
	runColabShell: typeof runColabShell;
	startColabBackgroundJob: typeof startColabBackgroundJob;
	getColabBackgroundJobStatus: typeof getColabBackgroundJobStatus;
	downloadColabFile: typeof downloadColabFile;
	disconnectColabRuntime: typeof disconnectColabRuntime;
	manageColabSessions: typeof manageColabSessions;
}

const DEFAULT_OPS: ColabVideoOps = {
	connectColabMcp,
	setColabRuntime,
	setColabKeepAlive,
	runColabShell,
	startColabBackgroundJob,
	getColabBackgroundJobStatus,
	downloadColabFile,
	disconnectColabRuntime,
	manageColabSessions,
};

/** Dimensions tailored to each model's divisibility rule and 16GB T4 VRAM limits. */
const LTX_DIMENSIONS: Record<string, { width: number; height: number }> = {
	"16:9": { width: 704, height: 480 },
	"9:16": { width: 480, height: 704 },
	"1:1": { width: 512, height: 512 },
	"4:3": { width: 640, height: 480 },
	"3:4": { width: 480, height: 640 },
	"21:9": { width: 768, height: 352 },
};

const WAN_DIMENSIONS: Record<string, { width: number; height: number }> = {
	"16:9": { width: 832, height: 480 },
	"9:16": { width: 480, height: 832 },
	"1:1": { width: 640, height: 640 },
	"4:3": { width: 704, height: 528 },
	"3:4": { width: 528, height: 704 },
	"21:9": { width: 832, height: 368 },
};

export function resolveColabVideoDimensions(model: string, ratio?: string): { width: number; height: number } {
	const key = ratio ?? "16:9";
	if (/wan/i.test(model)) {
		return WAN_DIMENSIONS[key] ?? WAN_DIMENSIONS["16:9"]!;
	}
	return LTX_DIMENSIONS[key] ?? LTX_DIMENSIONS["16:9"]!;
}

/**
 * Returns true when the user has linked a persistent Google Colab browser
 * profile (`~/.aery/agent/colab-browser-profile/.linked.json`).
 */
export function isColabVideoAvailable(profileDir?: string): boolean {
	const dir = profileDir ?? getColabProfileDir(getAgentDir());
	return getColabAuthStatus(dir).linked;
}

/**
 * Build the remote Python script executed on the Colab GPU VM.
 * Emits single-line `STAGE:` and `STEP:` progress lines so the Studio UI
 * can stream real-time progress without polling huge logs.
 */
export function buildColabVideoPythonScript(opts: {
	model: string;
	prompt: string;
	ratio?: string;
	duration?: number;
	outputPath: string;
}): string {
	const isWan = /wan/i.test(opts.model);
	const { width, height } = resolveColabVideoDimensions(opts.model, opts.ratio);
	const targetDuration = opts.duration ?? 4;

	const fps = isWan ? 16 : 24;
	const rawFrames = Math.round(targetDuration * fps) + 1;
	const stepAlign = isWan ? 4 : 8;
	const alignedFrames = Math.round((rawFrames - 1) / stepAlign) * stepAlign + 1;
	const numFrames = isWan ? Math.min(81, Math.max(49, alignedFrames)) : Math.min(121, Math.max(49, alignedFrames));
	const numSteps = isWan ? 24 : 28;

	return [
		"import importlib.util, os, shutil, subprocess, sys",
		'print("STAGE: Checking dependencies...", flush=True)',
		"REQUIRED = [",
		'    ("diffusers", "diffusers>=0.32.2"),',
		'    ("transformers", "transformers"),',
		'    ("accelerate", "accelerate"),',
		'    ("sentencepiece", "sentencepiece"),',
		'    ("imageio", "imageio[ffmpeg]"),',
		'    ("ftfy", "ftfy"),',
		'    ("einops", "einops"),',
		"]",
		"missing = [pkg for mod, pkg in REQUIRED if importlib.util.find_spec(mod) is None]",
		"if missing:",
		'    print(f"STAGE: Installing {len(missing)} package(s)...", flush=True)',
		"    subprocess.check_call([sys.executable, '-m', 'pip', 'install', '-q', *missing])",
		"",
		"import torch",
		"from diffusers.utils import export_to_video",
		"if not torch.cuda.is_available():",
		'    raise RuntimeError("No CUDA GPU available on Colab runtime")',
		"",
		"major, _ = torch.cuda.get_device_capability(0)",
		"dtype = torch.bfloat16 if major >= 8 else torch.float16",
		`PROMPT = ${JSON.stringify(opts.prompt)}`,
		`OUTPUT_PATH = ${JSON.stringify(opts.outputPath)}`,
		`RAW_OUTPUT_PATH = OUTPUT_PATH + ".raw.mp4"`,
		`WIDTH = ${width}`,
		`HEIGHT = ${height}`,
		`NUM_FRAMES = ${numFrames}`,
		`NUM_STEPS = ${numSteps}`,
		`FPS = ${fps}`,
		"",
		"def on_step(_pipe, step_idx, _t, kwargs):",
		'    print(f"STEP: {step_idx + 1}/{NUM_STEPS}", flush=True)',
		"    return kwargs",
		"",
		...(isWan
			? [
					'print("STAGE: Loading Wan2.1-T2V-1.3B weights...", flush=True)',
					"from diffusers import AutoencoderKLWan, WanPipeline",
					'MODEL_ID = "Wan-AI/Wan2.1-T2V-1.3B-Diffusers"',
					'vae = AutoencoderKLWan.from_pretrained(MODEL_ID, subfolder="vae", torch_dtype=torch.float32)',
					"pipe = WanPipeline.from_pretrained(MODEL_ID, vae=vae, torch_dtype=dtype)",
					"pipe.enable_model_cpu_offload()",
					'print("STAGE: Rendering frames on Colab GPU...", flush=True)',
					"result = pipe(",
					"    prompt=PROMPT,",
					'    negative_prompt="worst quality, blurry, watermark, distorted",',
					"    height=HEIGHT,",
					"    width=WIDTH,",
					"    num_frames=NUM_FRAMES,",
					"    num_inference_steps=NUM_STEPS,",
					"    guidance_scale=5.0,",
					"    callback_on_step_end=on_step,",
					")",
				]
			: [
					'print("STAGE: Loading LTX-Video weights...", flush=True)',
					"from diffusers import LTXPipeline",
					'MODEL_ID = "Lightricks/LTX-Video"',
					"pipe = LTXPipeline.from_pretrained(MODEL_ID, torch_dtype=dtype)",
					"pipe.enable_model_cpu_offload()",
					"if hasattr(pipe, 'vae') and hasattr(pipe.vae, 'enable_tiling'):",
					"    pipe.vae.enable_tiling()",
					'print("STAGE: Rendering frames on Colab GPU...", flush=True)',
					"result = pipe(",
					"    prompt=PROMPT,",
					'    negative_prompt="worst quality, inconsistent motion, blurry, jittery, distorted",',
					"    width=WIDTH,",
					"    height=HEIGHT,",
					"    num_frames=NUM_FRAMES,",
					"    num_inference_steps=NUM_STEPS,",
					"    callback_on_step_end=on_step,",
					")",
				]),
		"",
		'print("STAGE: Encoding MP4...", flush=True)',
		"os.makedirs(os.path.dirname(OUTPUT_PATH) or '/tmp', exist_ok=True)",
		"export_to_video(result.frames[0], RAW_OUTPUT_PATH, fps=FPS)",
		'ffmpeg_bin = shutil.which("ffmpeg")',
		"if ffmpeg_bin:",
		"    try:",
		"        subprocess.check_call([",
		'            ffmpeg_bin, "-y", "-v", "error", "-i", RAW_OUTPUT_PATH,',
		'            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", OUTPUT_PATH',
		"        ])",
		"        os.remove(RAW_OUTPUT_PATH)",
		"    except Exception:",
		"        os.replace(RAW_OUTPUT_PATH, OUTPUT_PATH)",
		"else:",
		"    os.replace(RAW_OUTPUT_PATH, OUTPUT_PATH)",
		'print(f"DONE: {OUTPUT_PATH}", flush=True)',
	].join("\n");
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function shellSingleQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function extractLatestProgressLine(tail: string): string | undefined {
	const lines = tail.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const trimmed = lines[i]!.trim();
		if (trimmed.startsWith("STEP: ")) {
			return `Colab GPU rendering ${trimmed.slice(6)}`;
		}
		if (trimmed.startsWith("STAGE: ")) {
			return trimmed.slice(7);
		}
	}
	return undefined;
}

function assertNotAuthExpiredError(message: string): void {
	if (/sign in|signed in|logged in|expired|login|auth|captcha|2fa|two-factor|verification/i.test(message)) {
		throw new Error(`Colab authentication expired or requires login. Run colab(action="connect") first. (${message})`);
	}
}

export async function runColabVideoGeneration(options: {
	model: string;
	prompt: string;
	ratio?: string;
	duration?: number;
	localOutputPath: string;
	profileDir?: string;
	onProgress?: (note: string) => void;
	signal?: AbortSignal;
	pollIntervalMs?: number;
	ops?: ColabVideoOps;
}): Promise<{ videoPath: string; remotePath: string }> {
	const profileDir = options.profileDir ?? getColabProfileDir(getAgentDir());
	const ops = options.ops ?? DEFAULT_OPS;
	const pollIntervalMs =
		options.pollIntervalMs ?? Math.min(10_000, $envpos("AERY_VIDEO_POLL_INTERVAL_MS", 5_000));

	if (!isColabVideoAvailable(profileDir)) {
		throw new Error('Google Colab is not linked. Run colab(action="connect") first.');
	}

	const jobId = `aeryvid_${Date.now().toString(36)}`;
	const remoteScriptPath = `/tmp/${jobId}.py`;
	const remoteVideoPath = `/tmp/${jobId}.mp4`;

	// 1. Connect ColabMCP bridge first (best-effort; falls back cleanly to UI/CDP actions)
	options.onProgress?.("Connecting to Colab GPU bridge…");
	try {
		await ops.connectColabMcp({ profileDir });
	} catch (err) {
		assertNotAuthExpiredError(err instanceof Error ? err.message : String(err));
	}

	// 2. Verify GPU attached; switch to T4 GPU if needed
	let hasGpu = false;
	try {
		const check = await ops.runColabShell({
			profileDir,
			command: "nvidia-smi --query-gpu=name --format=csv,noheader",
			waitMs: 30_000,
		});
		hasGpu = check.exitCode === 0 && check.stdout.trim().length > 0;
	} catch (err) {
		assertNotAuthExpiredError(err instanceof Error ? err.message : String(err));
	}

	if (!hasGpu) {
		options.onProgress?.("Switching Colab runtime to T4 GPU…");
		const rt = await ops.setColabRuntime({ profileDir, accelerator: "t4" });
		if (!rt.applied) {
			assertNotAuthExpiredError(rt.message);
			throw new Error(`Could not attach Colab T4 GPU runtime: ${rt.message}`);
		}
		const verify = await ops.runColabShell({
			profileDir,
			command: "nvidia-smi --query-gpu=name --format=csv,noheader",
			waitMs: 45_000,
		});
		if (verify.exitCode !== 0 || verify.stdout.trim().length === 0) {
			throw new Error(`Colab T4 GPU not available after runtime switch: ${verify.stderr || verify.stdout}`);
		}
	}

	// 3. Keep runtime alive during generation and always release keep-alive in finally
	ops.setColabKeepAlive(profileDir, true);
	try {
		const pyScript = buildColabVideoPythonScript({
			model: options.model,
			prompt: options.prompt,
			ratio: options.ratio,
			duration: options.duration,
			outputPath: remoteVideoPath,
		});
		const pyB64 = Buffer.from(pyScript, "utf8").toString("base64");
		options.onProgress?.(`Uploading ${options.model} job to Colab GPU…`);
		const uploadRes = await ops.runColabShell({
			profileDir,
			command: `printf %s ${shellSingleQuote(pyB64)} | base64 -d > ${shellSingleQuote(remoteScriptPath)}`,
			waitMs: 30_000,
		});
		if (uploadRes.exitCode !== 0) {
			throw new Error(`Failed to stage Colab video script: ${uploadRes.stderr || uploadRes.stdout}`);
		}

		await ops.startColabBackgroundJob({
			profileDir,
			jobId,
			command: `python3 -u ${shellSingleQuote(remoteScriptPath)}`,
		});

		const startedAt = Date.now();
		let lastNote = "";
		for (;;) {
			if (options.signal?.aborted) {
				throw new Error("Aborted");
			}
			if (Date.now() - startedAt > COLAB_VIDEO_MAX_WAIT_MS) {
				throw new Error(
					`Colab video render exceeded ${Math.round(COLAB_VIDEO_MAX_WAIT_MS / 60_000)} minutes.`,
				);
			}
			await untilAborted(options.signal, sleep(pollIntervalMs));
			const status = await ops.getColabBackgroundJobStatus({ profileDir, jobId });
			const note = extractLatestProgressLine(status.tail);
			if (note && note !== lastNote) {
				lastNote = note;
				options.onProgress?.(note);
			}
			if (status.status === "exited") {
				if (status.exitCode !== 0) {
					const tailSnippet = status.tail.trim().split(/\r?\n/).slice(-6).join(" | ");
					throw new Error(
						`Colab video job failed (exit ${status.exitCode}): ${tailSnippet || "unknown error"}`,
					);
				}
				break;
			}
		}

		options.onProgress?.("Downloading rendered MP4 from Colab…");
		await ops.downloadColabFile({
			profileDir,
			remotePath: remoteVideoPath,
			localPath: options.localOutputPath,
		});
		const stat = fs.statSync(options.localOutputPath);
		if (!stat.isFile() || stat.size === 0) {
			throw new Error("Downloaded Colab video file is empty.");
		}
		return { videoPath: options.localOutputPath, remotePath: remoteVideoPath };
	} finally {
		ops.setColabKeepAlive(profileDir, false);
	}
}
