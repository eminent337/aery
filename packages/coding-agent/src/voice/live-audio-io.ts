/**
 * LiveAudioIO: Full-duplex low-latency Linux audio I/O for Gemini Multimodal Live.
 *
 * - Mic capture: PipeWire `pw-record` (fallback: `parec`, `ffmpeg`) -> 16kHz mono s16le PCM
 *   framed into ~100ms chunks (3200 bytes) emitted as `micChunk` (`Buffer`).
 * - Speaker playback: persistent PipeWire `pw-play` (fallback: `paplay`) stdin stream at
 *   24kHz mono s16le PCM for gapless speech output.
 * - Instant barge-in (`flushPlayback()`): kills active playback sink immediately (<20ms)
 *   so buffered speaker audio stops the moment the user interrupts.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { $which } from "@aryee337/aery-utils";

/** 100ms of 16kHz mono signed 16-bit LE PCM = 1600 samples * 2 bytes = 3200 bytes. */
export const LIVE_MIC_CHUNK_BYTES = 3200;

export type AudioSpawnFn = (cmd: string, args: string[]) => ChildProcess;

export interface LiveAudioIOOptions {
	/** Chunk size in bytes for outbound mic PCM frames (default: 3200 = 100ms at 16kHz). */
	micChunkBytes?: number;
	/** Start with microphone muted (default: false). */
	muted?: boolean;
	/** Optional PipeWire/PulseAudio source target (e.g. echo-cancel source). */
	inputDevice?: string;
	/** Optional injectable process spawner for deterministic unit tests. */
	spawnProcess?: AudioSpawnFn;
	/** Optional injectable command availability checker for tests. */
	hasCommand?: (name: string) => boolean;
}

export class LiveAudioIO extends EventEmitter {
	private micProc?: ChildProcess;
	private playProc?: ChildProcess;
	private micChunkBytes: number;
	private muted: boolean;
	private inputDevice?: string;
	private spawnProcess: AudioSpawnFn;
	private hasCommand: (name: string) => boolean;
	private running = false;
	private micRemainder: Buffer<ArrayBufferLike> = Buffer.alloc(0);

	constructor(options: LiveAudioIOOptions = {}) {
		super();
		this.micChunkBytes = Math.max(640, options.micChunkBytes ?? LIVE_MIC_CHUNK_BYTES);
		this.muted = options.muted ?? false;
		this.inputDevice = options.inputDevice;
		this.spawnProcess =
			options.spawnProcess ??
			((cmd, args) =>
				spawn(cmd, args, {
					stdio: ["pipe", "pipe", "pipe"],
				}));
		this.hasCommand = options.hasCommand ?? (name => Boolean($which(name)));
	}

	get isRunning(): boolean {
		return this.running;
	}

	get isMuted(): boolean {
		return this.muted;
	}

	/** Start live microphone capture (speaker playback opens lazily on first audio chunk). */
	start(): void {
		if (this.running) return;
		this.running = true;
		this.micRemainder = Buffer.alloc(0);
		this.startMicProcess();
	}

	/** Stop both microphone capture and speaker playback cleanly. */
	stop(): void {
		this.running = false;
		this.micRemainder = Buffer.alloc(0);
		if (this.micProc) {
			try {
				this.micProc.kill("SIGTERM");
			} catch {}
			this.micProc = undefined;
		}
		this.flushPlayback();
	}

	mute(): void {
		if (!this.muted) {
			this.muted = true;
			this.emit("muteChanged", true);
		}
	}

	unmute(): void {
		if (this.muted) {
			this.muted = false;
			this.emit("muteChanged", false);
		}
	}

	toggleMute(): boolean {
		this.muted = !this.muted;
		this.emit("muteChanged", this.muted);
		return this.muted;
	}

	/** Write a decoded 24kHz mono s16le PCM chunk to speaker playback. */
	playPcm24k(pcmBuffer: Buffer): void {
		if (!this.running || pcmBuffer.length === 0) return;
		const proc = this.ensurePlayProcess();
		if (!proc?.stdin || proc.stdin.destroyed) return;
		try {
			proc.stdin.write(pcmBuffer);
		} catch (err) {
			this.emit("error", err);
		}
	}

	/**
	 * Instant barge-in flush: immediately terminate the active speaker sink so
	 * buffered audio cuts off within ~10-20ms. Next `playPcm24k` spawns a fresh sink.
	 */
	flushPlayback(): void {
		if (this.playProc) {
			const proc = this.playProc;
			this.playProc = undefined;
			try {
				proc.stdin?.end();
			} catch {}
			try {
				proc.kill("SIGKILL");
			} catch {}
		}
	}

	private resolveMicCommand(): [string, string[]] {
		if (this.hasCommand("pw-record")) {
			// --raw is critical: without it, pw-record outputs big-endian Sun .snd (AU) to stdout!
			const args = ["--raw", "--rate", "16000", "--channels", "1", "--format", "s16"];
			if (this.inputDevice) args.push("--target", this.inputDevice);
			args.push("-");
			return ["pw-record", args];
		}
		if (this.hasCommand("parec")) {
			const args = ["--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=60"];
			if (this.inputDevice) args.push(`--device=${this.inputDevice}`);
			return ["parec", args];
		}
		if (this.hasCommand("ffmpeg")) {
			return [
				"ffmpeg",
				[
					"-hide_banner",
					"-loglevel",
					"error",
					"-f",
					"pulse",
					"-i",
					this.inputDevice ?? "default",
					"-ac",
					"1",
					"-ar",
					"16000",
					"-f",
					"s16le",
					"pipe:1",
				],
			];
		}
		throw new Error("No supported audio capture binary found (expected pw-record, parec, or ffmpeg).");
	}

	private resolvePlayCommand(): [string, string[]] {
		if (this.hasCommand("pw-play")) {
			return ["pw-play", ["--raw", "--rate", "24000", "--channels", "1", "--format", "s16", "-"]];
		}
		if (this.hasCommand("paplay")) {
			return ["paplay", ["--raw", "--format=s16le", "--rate=24000", "--channels=1", "--latency-msec=60"]];
		}
		throw new Error("No supported audio playback binary found (expected pw-play or paplay).");
	}

	private startMicProcess(): void {
		let cmd: string;
		let args: string[];
		try {
			[cmd, args] = this.resolveMicCommand();
		} catch (err) {
			this.emit("error", err);
			return;
		}

		const proc = this.spawnProcess(cmd, args);
		this.micProc = proc;

		proc.stdout?.on("data", (data: Buffer) => {
			if (!this.running) return;
			if (this.muted) {
				this.micRemainder = Buffer.alloc(0);
				return;
			}
			const combined = this.micRemainder.length > 0 ? Buffer.concat([this.micRemainder, data]) : data;
			let offset = 0;
			while (offset + this.micChunkBytes <= combined.length) {
				const frame = combined.subarray(offset, offset + this.micChunkBytes);
				this.emit("micChunk", Buffer.from(frame));
				offset += this.micChunkBytes;
			}
			this.micRemainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
		});

		proc.on("error", err => {
			if (this.running) this.emit("error", err);
		});

		proc.on("close", () => {
			if (this.micProc === proc) {
				this.micProc = undefined;
			}
		});
	}

	private ensurePlayProcess(): ChildProcess | undefined {
		if (this.playProc && !this.playProc.killed) {
			return this.playProc;
		}
		let cmd: string;
		let args: string[];
		try {
			[cmd, args] = this.resolvePlayCommand();
		} catch (err) {
			this.emit("error", err);
			return undefined;
		}
		const proc = this.spawnProcess(cmd, args);
		this.playProc = proc;
		proc.stdin?.on("error", () => {});
		proc.on("error", err => {
			if (this.running) this.emit("error", err);
		});
		proc.on("close", () => {
			if (this.playProc === proc) {
				this.playProc = undefined;
			}
		});
		return proc;
	}
}
