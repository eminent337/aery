/**
 * Offline Local Speech Adapter (STT + TTS with zero cloud API keys).
 *
 * Auto-detects local CLI engines (`whisper-cli` / `whisper` for STT,
 * `piper` / `espeak-ng` for TTS) so Aery can transcribe and synthesize speech
 * completely offline.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface LocalSpeechCapabilities {
	sttBinary: string | null;
	ttsBinary: string | null;
	offlineReady: boolean;
}

export async function detectLocalSpeechCapabilities(
	whichFn: (bin: string) => string | null = bin => Bun.which(bin),
): Promise<LocalSpeechCapabilities> {
	const sttCandidates = ["whisper-cli", "whisper-cpp", "whisper"];
	const ttsCandidates = ["piper", "espeak-ng", "espeak", "say"];
	const sttBinary = sttCandidates.find(b => Boolean(whichFn(b))) ?? null;
	const ttsBinary = ttsCandidates.find(b => Boolean(whichFn(b))) ?? null;
	return {
		sttBinary,
		ttsBinary,
		offlineReady: Boolean(sttBinary || ttsBinary),
	};
}

export async function synthesizeOfflineSpeech(
	text: string,
	outputWavPath: string,
	options?: { ttsBinary?: string; voiceModelPath?: string },
): Promise<{ binary: string; outputPath: string }> {
	const caps = await detectLocalSpeechCapabilities();
	const bin = options?.ttsBinary ?? caps.ttsBinary;
	if (!bin) {
		throw new Error("No offline TTS binary found (install piper or espeak-ng).");
	}
	if (bin.includes("piper")) {
		if (!options?.voiceModelPath) {
			throw new Error("Piper requires a local .onnx voiceModelPath.");
		}
		const proc = Bun.spawn([bin, "--model", options.voiceModelPath, "--output_file", outputWavPath], {
			stdin: "pipe",
		});
		proc.stdin.write(text);
		proc.stdin.end();
		const code = await proc.exited;
		if (code !== 0) throw new Error(`piper exited with code ${code}`);
		return { binary: bin, outputPath: outputWavPath };
	}
	await execFileAsync(bin, ["-w", outputWavPath, text]);
	return { binary: bin, outputPath: outputWavPath };
}
