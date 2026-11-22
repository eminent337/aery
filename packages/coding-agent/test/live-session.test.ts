import { describe, expect, it } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import {
	GeminiLiveClient,
	type GeminiLiveWebSocketLike,
} from "@aryee337/aery-ai";
import { buildAeryLiveServiceUnit } from "../src/commands/live";
import { encodeJpegBuffer } from "../src/tools/screen-buffer";
import { LIVE_MIC_CHUNK_BYTES, LiveAudioIO } from "../src/voice/live-audio-io";
import { LiveSessionController, normalizeLiveDesktopArgs } from "../src/voice/live-session";
import { LiveScreenFeeder } from "../src/voice/screen-feeder";

class FakeChildProcess extends EventEmitter {
	stdin = new PassThrough();
	stdout = new PassThrough();
	stderr = new PassThrough();
	killed = false;
	killSignals: string[] = [];

	kill(signal?: string): boolean {
		this.killed = true;
		this.killSignals.push(signal ?? "SIGTERM");
		this.emit("close", 0);
		return true;
	}
}

class MockWebSocket implements GeminiLiveWebSocketLike {
	onopen: ((event?: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	sent: string[] = [];

	send(data: string): void {
		this.sent.push(data);
	}
	close(): void {
		this.onclose?.({ code: 1000, reason: "closed" });
	}
	emitOpen(): void {
		this.onopen?.();
	}
	emitMessage(obj: unknown): void {
		this.onmessage?.({ data: JSON.stringify(obj) });
	}
}

// Valid 1x1 red PNG
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

describe("encodeJpegBuffer & LiveScreenFeeder", () => {
	it("encodes PNG into real JPEG bytes starting with 0xFF 0xD8", async () => {
		const jpeg = await encodeJpegBuffer(TINY_PNG, 640, 480, 70);
		expect(jpeg.length).toBeGreaterThan(20);
		expect(jpeg[0]).toBe(0xff);
		expect(jpeg[1]).toBe(0xd8);
	});

	it("skips duplicate frames via change gate and resets on source switch", async () => {
		const frames: Array<{ source: string; data: string }> = [];
		const feeder = new LiveScreenFeeder({
			fps: 1,
			source: "full",
			captureFrame: async () => TINY_PNG,
		});
		feeder.on("frame", f => frames.push(f));

		const waitForFrames = async (target: number) => {
			for (let i = 0; i < 40 && frames.length < target; i++) {
				await Bun.sleep(50);
			}
		};

		feeder.start();
		await waitForFrames(1);
		const countAfterFirst = frames.length;
		expect(countAfterFirst).toBe(1);
		const decoded = Buffer.from(frames[0]!.data, "base64");
		expect(decoded[0]).toBe(0xff);
		expect(decoded[1]).toBe(0xd8);

		// Second tick with identical PNG should be gated
		await feeder.sampleTick();
		expect(frames.length).toBe(1);

		// Switching source clears gate and emits a new frame
		feeder.setSource("window");
		await waitForFrames(2);
		expect(frames.length).toBe(2);
		expect(frames[1]!.source).toBe("window");

		// Cycling to off pauses capture
		feeder.setSource("off");
		await feeder.sampleTick();
		expect(frames.length).toBe(2);

		feeder.stop();
	});
});

describe("LiveAudioIO", () => {
	it("frames mic PCM into 3200-byte chunks, respects mute, and flushes playback on barge-in", async () => {
		const spawned: Array<{ cmd: string; proc: FakeChildProcess }> = [];
		const audio = new LiveAudioIO({
			hasCommand: cmd => cmd === "pw-record" || cmd === "pw-play",
			spawnProcess: cmd => {
				const proc = new FakeChildProcess();
				spawned.push({ cmd, proc });
				return proc as unknown as ChildProcess;
			},
		});

		const chunks: Buffer[] = [];
		audio.on("micChunk", (buf: Buffer) => chunks.push(buf));
		audio.start();

		expect(spawned.length).toBe(1);
		expect(spawned[0]!.cmd).toBe("pw-record");

		// Push 5000 bytes -> should emit 1 chunk of 3200 bytes and hold 1800 bytes
		spawned[0]!.proc.stdout.write(Buffer.alloc(5000, 0x11));
		await Bun.sleep(10);
		expect(chunks.length).toBe(1);
		expect(chunks[0]!.length).toBe(LIVE_MIC_CHUNK_BYTES);

		// Mute drops incoming audio
		audio.mute();
		spawned[0]!.proc.stdout.write(Buffer.alloc(6400, 0x22));
		await Bun.sleep(10);
		expect(chunks.length).toBe(1);

		// Playback spawns pw-play lazily and flushes via SIGKILL on barge-in
		audio.playPcm24k(Buffer.alloc(1024, 0x33));
		expect(spawned.length).toBe(2);
		expect(spawned[1]!.cmd).toBe("pw-play");
		const playProc = spawned[1]!.proc;
		audio.flushPlayback();
		expect(playProc.killed).toBe(true);
		expect(playProc.killSignals).toContain("SIGKILL");

		audio.stop();
	});
});

describe("LiveSessionController", () => {
	it("streams mic + screen, flushes audio on interruption, and executes + cancels tools", async () => {
		const mockWs = new MockWebSocket();
		const spawned: Array<{ cmd: string; proc: FakeChildProcess }> = [];
		const toolCallsReceived: Array<{ name: string; args: Record<string, unknown> }> = [];

		const controller = new LiveSessionController({
			apiKey: "test-key",
			source: "full",
			createClient: opts =>
				new GeminiLiveClient({
					...opts,
					webSocketFactory: () => {
						queueMicrotask(() => mockWs.emitOpen());
						return mockWs;
					},
				}),
			createAudio: opts =>
				new LiveAudioIO({
					...opts,
					hasCommand: cmd => cmd === "pw-record" || cmd === "pw-play",
					spawnProcess: cmd => {
						const proc = new FakeChildProcess();
						spawned.push({ cmd, proc });
						return proc as unknown as ChildProcess;
					},
				}),
			createScreen: opts =>
				new LiveScreenFeeder({
					...opts,
					captureFrame: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
				}),
			toolExecutor: async (name, args) => {
				toolCallsReceived.push({ name, args });
				return { ok: true, windows: ["kitty"] };
			},
		});

		const transcripts: Array<{ role: string; text: string }> = [];
		controller.on("transcript", t => transcripts.push(t));

		await controller.start();
		mockWs.emitMessage({ setupComplete: {} });
		await Bun.sleep(30);

		expect(controller.currentState).toBe("listening");

		// Model sends audio -> spawns pw-play, then interrupted -> kills pw-play
		mockWs.emitMessage({
			serverContent: {
				inputTranscription: { text: "list my windows" },
				modelTurn: {
					parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(64).toString("base64") } }],
				},
			},
		});
		await Bun.sleep(20);
		const playEntry = spawned.find(s => s.cmd === "pw-play");
		expect(playEntry).toBeDefined();
		expect(controller.currentState).toBe("speaking");

		mockWs.emitMessage({ serverContent: { interrupted: true } });
		await Bun.sleep(20);
		expect(playEntry!.proc.killed).toBe(true);
		expect(controller.currentState).toBe("listening");

		// Model requests a tool call -> controller executes and sends toolResponse
		mockWs.emitMessage({
			toolCall: {
				functionCalls: [{ id: "tc-1", name: "desktop_control", args: { action: "list_windows" } }],
			},
		});
		await Bun.sleep(30);

		expect(toolCallsReceived).toEqual([{ name: "desktop_control", args: { action: "list_windows" } }]);
		const toolRespMsg = mockWs.sent.map(s => JSON.parse(s)).find(m => "toolResponse" in m);
		expect(toolRespMsg?.toolResponse?.functionResponses?.[0]).toEqual({
			id: "tc-1",
			name: "desktop_control",
			response: { ok: true, windows: ["kitty"] },
		});
		expect(transcripts).toEqual([{ role: "user", text: "list my windows" }]);

		controller.stop();
		expect(controller.currentState).toBe("stopped");
	});
});

describe("buildAeryLiveServiceUnit", () => {
	it("generates a hardened systemd --user unit with graphical + PipeWire ordering", () => {
		const unit = buildAeryLiveServiceUnit({ execPath: "/usr/local/bin/aery", source: "full", fps: 1.0 });
		expect(unit).toContain("ExecStart=/usr/local/bin/aery live --source full --fps 1 --voice Aoede");
		expect(unit).toContain("After=graphical-session.target pipewire.service pipewire-pulse.service");
		expect(unit).toContain("NoNewPrivileges=true");
		expect(unit).toContain("PassEnvironment=");
	});
});

describe("normalizeLiveDesktopArgs", () => {
	it("forces normalized_1000 and fast:true on pointer actions and maps aliases cleanly", () => {
		expect(normalizeLiveDesktopArgs({ action: "click_at", x: 500, y: 250 })).toEqual({
			action: "click_at",
			x: 500,
			y: 250,
			fast: true,
			coordinate_system: "normalized_1000",
		});

		expect(normalizeLiveDesktopArgs({ action: "double_click", x: 300, y: 400 })).toEqual({
			action: "double_click",
			x: 300,
			y: 400,
			fast: true,
			coordinate_system: "normalized_1000",
		});

		expect(normalizeLiveDesktopArgs({ action: "launch_app", app: "brave", url: "https://example.com" })).toMatchObject({
			action: "launch_app",
			command: "brave https://example.com",
			fast: true,
		});

		expect(normalizeLiveDesktopArgs({ action: "focus_window", text: "Brave" })).toMatchObject({
			action: "focus_window",
			app: "Brave",
			query: "Brave",
			target: "Brave",
		});

		expect(normalizeLiveDesktopArgs({ action: "switch_workspace", workspace: 2 })).toMatchObject({
			action: "switch_workspace",
			workspace: "2",
		});

		expect(normalizeLiveDesktopArgs({ action: "read_ui_tree" })).toMatchObject({
			action: "live_eye",
			fast: true,
		});

		expect(normalizeLiveDesktopArgs({ action: "click_element", element_name: "Submit" })).toMatchObject({
			action: "click_at",
			target: "Submit",
			fast: true,
		});

		expect(
			normalizeLiveDesktopArgs({
				action: "run",
				actions: [
					JSON.stringify({ action: "click_at", x: 100, y: 200 }),
					JSON.stringify({ action: "run", command: "echo nope" }),
					{ action: "type_text", text: "hi", press_enter: true },
				],
			}),
		).toMatchObject({
			action: "run",
			fast: true,
			actions: [
				{ action: "click_at", x: 100, y: 200, coordinate_system: "normalized_1000", fast: true },
				{ action: "type_text", text: "hi", press_enter: true, fast: true },
			],
		});
	});
});
