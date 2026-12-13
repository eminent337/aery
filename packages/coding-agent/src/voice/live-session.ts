/**
 * LiveSessionController: Unified orchestrator for Aery Gemini Multimodal Live.
 *
 * Shared by both standalone `aery live` CLI and in-TUI `/live` slash command.
 * Coordinates:
 * - Credential resolution (env GEMINI_API_KEY / GOOGLE_API_KEY -> AuthStorage google / google-aistudio)
 * - GeminiLiveClient (BidiGenerateContent WebSocket)
 * - LiveAudioIO (full-duplex PipeWire mic 16kHz -> speaker 24kHz + instant barge-in flush)
 * - LiveScreenFeeder (true JPEG full/window/camera/off streaming)
 * - Real-time tool execution + cancellation (desktop_control and session tools)
 */

import { EventEmitter } from "node:events";
import {
	DEFAULT_GEMINI_LIVE_MODEL,
	GeminiLiveClient,
	type GeminiLiveClientOptions,
} from "@aryee337/aery-ai";
import type { FunctionCallPart, ToolDeclaration } from "@aryee337/aery-ai/providers/google-types";
import { readAgyKeyringAccessToken } from "@aryee337/aery-ai/utils/oauth/agy-keyring";
import { extractGoogleOAuthToken } from "../config/model-registry";
import {
	type CompressedSomScreen,
	getHyprlandActiveWindow,
	paintSetOfMarkJpeg,
	scanLinuxSomScreen,
} from "../desktop/set-of-mark";
import type { AuthStorage } from "../session/auth-storage";
import { AntigravityLiveTransport, DEFAULT_ANTIGRAVITY_LIVE_MODEL } from "./antigravity-live-transport";
import { LiveAudioIO, type LiveAudioIOOptions } from "./live-audio-io";
import { VoiceContextCarryoverBuffer } from "./voice-context-carryover";
import { LiveScreenFeeder, type LiveScreenSource, type ScreenFeederOptions } from "./screen-feeder";
import { computeRms } from "./voice-daemon";

export type LiveSessionState = "idle" | "connecting" | "listening" | "speaking" | "tool_running" | "stopped";

export interface LiveTranscriptEvent {
	role: "user" | "model";
	text: string;
}

export type LiveToolExecutor = (
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<Record<string, unknown>>;

export interface LiveSessionOptions {
	apiKey?: string;
	accessToken?: string;
	authStorage?: AuthStorage;
	model?: string;
	voice?: string;
	fps?: number;
	source?: LiveScreenSource;
	muted?: boolean;
	enableTools?: boolean;
	systemInstruction?: string;
	toolDeclarations?: ToolDeclaration[];
	toolExecutor?: LiveToolExecutor;
	/** Injectable factories for deterministic unit tests. */
	createClient?: (opts: GeminiLiveClientOptions) => GeminiLiveClient;
	createAudio?: (opts: LiveAudioIOOptions) => LiveAudioIO;
	createScreen?: (opts: ScreenFeederOptions) => LiveScreenFeeder;
}

export const DEFAULT_LIVE_SYSTEM_INSTRUCTION =
	"You are Aery's real-time multimodal desktop assistant (like Gemini Live) controlling the user's Linux desktop. " +
	"You are watching the user's screen in real time while conversing naturally via voice. " +
	"Be concise, natural, and proactive. " +
	"DESKTOP CONTROL RULES: " +
	"1. Prefer deterministic OS actions first: list_windows, focus_window, switch_workspace, launch_app (with command/url), system_control, and keyboard shortcuts (press_key: ctrl+l, ctrl+t, ctrl+w, Return, Escape, alt+F4). " +
	"2. NEVER guess raw click coordinates on buttons, links, tabs, or text boxes! Call scan_screen first to get a numbered Set-of-Mark screenshot ([1], [2], [3]...) and element list, then call click_mark(mark_id) or type_mark(mark_id, text, press_enter). " +
	"3. If you must use raw coordinates (click_at, drag_and_drop_at, scroll_at), ALL x/y values MUST be on a 0..1000 normalized grid where (0,0) is top-left and (1000,1000) is bottom-right. " +
	"4. After every tool call, inspect the fresh post-action screenshot attached to the tool response to verify your action succeeded before telling the user it is done; self-correct if it missed.";

export const DEFAULT_LIVE_TOOL_DECLARATIONS: ToolDeclaration[] = [
	{
		functionDeclarations: [
			{
				name: "desktop_control",
				description:
					"Control the user's Linux desktop with Set-of-Mark precision. Actions: scan_screen (returns numbered [1]..[N] interactive elements + marked screenshot), click_mark (click exact element by mark_id), type_mark (click mark_id and type text), list_windows, focus_window, close_window, launch_app, switch_workspace, click_at, double_click, right_click, move_cursor, drag_and_drop_at, scroll_at, type_text, press_key, run (multi-step batch), system_control.",
				parameters: {
					type: "OBJECT",
					properties: {
						action: {
							type: "STRING",
							description:
								"Action: scan_screen, click_mark, type_mark, list_windows, focus_window, close_window, launch_app, switch_workspace, click_at, double_click, right_click, move_cursor, drag_and_drop_at, scroll_at, type_text, press_key, run, system_control",
						},
						mark_id: {
							type: "NUMBER",
							description: "Numbered Set-of-Mark element ID from scan_screen (for click_mark / type_mark)",
						},
						double_click: {
							type: "BOOLEAN",
							description: "When true with click_mark, performs a double click",
						},
						button: {
							type: "STRING",
							description: "Mouse button for click_mark / click_at: left, right, middle",
						},
						x: { type: "NUMBER", description: "Normalized X coordinate (0..1000, left to right)" },
						y: { type: "NUMBER", description: "Normalized Y coordinate (0..1000, top to bottom)" },
						from_x: { type: "NUMBER", description: "Drag start normalized X (0..1000)" },
						from_y: { type: "NUMBER", description: "Drag start normalized Y (0..1000)" },
						to_x: { type: "NUMBER", description: "Drag end normalized X (0..1000)" },
						to_y: { type: "NUMBER", description: "Drag end normalized Y (0..1000)" },
						target: {
							type: "STRING",
							description: "Window title/class for focus_window/close_window, or exact visible OCR word/button label for click_at",
						},
						command: {
							type: "STRING",
							description: "Binary/command to launch for launch_app (e.g. 'brave', 'code', 'kitty', 'nautilus')",
						},
						url: { type: "STRING", description: "Optional URL to open with launch_app" },
						text: { type: "STRING", description: "Text string to type for type_mark / type_text" },
						press_enter: { type: "BOOLEAN", description: "Press Return after typing text" },
						key: { type: "STRING", description: "Key or combo for press_key (e.g. Return, Escape, ctrl+l, ctrl+t, Super+2)" },
						direction: { type: "STRING", description: "Scroll direction for scroll_at: up, down, left, right" },
						count: { type: "NUMBER", description: "Scroll tick count (1-20) or repeat count" },
						workspace: { type: "STRING", description: "Workspace number or name for switch_workspace (e.g. '1', '2')" },
						subAction: {
							type: "STRING",
							description: "For system_control: volume, media, brightness, lock, web_search",
						},
						actions: {
							type: "ARRAY",
							description: "For action='run': array of sequential action step objects to execute at native speed",
							items: {
								type: "OBJECT",
								properties: {
									action: { type: "STRING" },
									target: { type: "STRING" },
									x: { type: "NUMBER" },
									y: { type: "NUMBER" },
									text: { type: "STRING" },
									key: { type: "STRING" },
									press_enter: { type: "BOOLEAN" },
									direction: { type: "STRING" },
									count: { type: "NUMBER" },
									wait_ms: { type: "NUMBER" },
								},
							},
						},
					},
					required: ["action"],
				},
			},
			{
				name: "run_shell",
				description:
					"Run a Linux bash command directly (for system settings like wpctl/brightnessctl, file checks, git, opening URLs with xdg-open, etc.). Prefer this over desktop_control whenever a shell command can accomplish the task directly.",
				parameters: {
					type: "OBJECT",
					properties: {
						command: {
							type: "STRING",
							description: "Exact bash command to execute (e.g. 'wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.7')",
						},
					},
					required: ["command"],
				},
			},
			{
				name: "run_python",
				description: "Run a Python 3 snippet locally and return stdout/stderr (great for calculations, data parsing, file processing).",
				parameters: {
					type: "OBJECT",
					properties: {
						code: { type: "STRING", description: "Python 3 source code to execute" },
					},
					required: ["code"],
				},
			},
			{
				name: "clipboard",
				description: "Read or write the Linux Wayland/X11 system clipboard (use action='set' then press_key ctrl+v for instant pasting of long text).",
				parameters: {
					type: "OBJECT",
					properties: {
						action: { type: "STRING", description: "'get' to read clipboard, 'set' to copy text to clipboard" },
						text: { type: "STRING", description: "Text to copy to clipboard when action='set'" },
					},
					required: ["action"],
				},
			},
		],
	},
];

export async function resolveGeminiLiveCredentials(options: {
	apiKey?: string;
	accessToken?: string;
	authStorage?: AuthStorage;
}): Promise<{ apiKey?: string; accessToken?: string }> {
	if (options.apiKey?.trim()) return { apiKey: options.apiKey.trim() };
	if (options.accessToken?.trim()) return { accessToken: options.accessToken.trim() };

	const envKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
	if (envKey) return { apiKey: envKey };

	if (options.authStorage) {
		try {
			if (typeof options.authStorage.list === "function" && options.authStorage.list().length === 0) {
				await options.authStorage.reload?.();
			}
		} catch {}
		for (const provider of ["google-aistudio", "google"]) {
			try {
				const raw = await options.authStorage.getApiKey(provider);
				if (!raw) continue;
				const trimmed = raw.trim();
				if (trimmed.startsWith("AIza") || trimmed.startsWith("AQ.")) {
					return { apiKey: trimmed };
				}
				if (trimmed.startsWith("{")) {
					const parsed = JSON.parse(trimmed) as { token?: string; access?: string; apiKey?: string };
					if (parsed.apiKey) return { apiKey: parsed.apiKey };
					const tok = parsed.token ?? parsed.access;
					if (tok) return { accessToken: tok };
				}
				return { accessToken: trimmed };
			} catch {}
		}
	}

	return {};
}

export type LiveTransportLike = GeminiLiveClient | AntigravityLiveTransport;

export class LiveSessionController extends EventEmitter {
	private options: LiveSessionOptions;
	private client?: LiveTransportLike;
	private audio?: LiveAudioIO;
	private screen?: LiveScreenFeeder;
	private state: LiveSessionState = "idle";
	private inFlightTools = new Map<string, AbortController>();
	private backendMode: "gemini-bidi" | "antigravity-live" = "gemini-bidi";
	private desktopTool?: { execute: (id: string, params: any, signal?: AbortSignal) => Promise<any> };
	private lastSomScreen?: CompressedSomScreen;
	// Google GeminiMacOS-style Barge-In Gate state for gemini-bidi mode
	private bidiAmbientRms = 0.008;
	private bidiLastRms = 0;
	private bidiPeakRms = 0;
	private consecutiveBargeInFrames = 0;
	private pendingBargeInOnsetChunks: Buffer[] = [];
	private bidiPlaybackDrainUntil = 0;

	constructor(options: LiveSessionOptions = {}) {
		super();
		this.options = options;
	}

	get activeBackend(): "gemini-bidi" | "antigravity-live" {
		return this.backendMode;
	}

	get currentState(): LiveSessionState {
		return this.state;
	}

	get isRunning(): boolean {
		return this.state !== "idle" && this.state !== "stopped";
	}

	get isMuted(): boolean {
		return this.audio?.isMuted ?? this.options.muted ?? false;
	}

	get screenSource(): LiveScreenSource {
		return this.screen?.currentSource ?? this.options.source ?? "full";
	}

	get vadStats(): { rms: number; peakRms: number; ambientRms: number; threshold: number; inSpeech: boolean } | undefined {
		if (this.client instanceof AntigravityLiveTransport) {
			return this.client.vadStats;
		}
		if (this.backendMode === "gemini-bidi") {
			return {
				rms: this.bidiLastRms,
				peakRms: this.bidiPeakRms,
				ambientRms: this.bidiAmbientRms,
				threshold: Math.max(0.045, this.bidiAmbientRms * 3.0),
				inSpeech: this.consecutiveBargeInFrames > 0,
			};
		}
		return undefined;
	}

	private setState(next: LiveSessionState): void {
		if (this.state === next) return;
		this.state = next;
		this.emit("state", next);
	}

	async start(): Promise<void> {
		if (this.isRunning) return;
		this.setState("connecting");

		const creds = await resolveGeminiLiveCredentials({
			apiKey: this.options.apiKey,
			accessToken: this.options.accessToken,
			authStorage: this.options.authStorage,
		});

		const enableTools = this.options.enableTools ?? true;
		const tools = enableTools ? (this.options.toolDeclarations ?? DEFAULT_LIVE_TOOL_DECLARATIONS) : undefined;
		const systemInstructionText = this.options.systemInstruction ?? DEFAULT_LIVE_SYSTEM_INSTRUCTION;

		if (creds.apiKey || creds.accessToken) {
			this.backendMode = "gemini-bidi";
			const model = this.options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
			const voice = this.options.voice ?? "Aoede";
			const clientOpts: GeminiLiveClientOptions = {
				...creds,
				model,
				setupConfig: {
					generationConfig: {
						responseModalities: ["AUDIO"],
						speechConfig: {
							voiceConfig: {
								prebuiltVoiceConfig: { voiceName: voice },
							},
						},
					},
					systemInstruction: {
						role: "system",
						parts: [{ text: systemInstructionText }],
					},
					...(tools && tools.length > 0 ? { tools } : {}),
					inputAudioTranscription: {},
					outputAudioTranscription: {},
					realtimeInputConfig: {
						automaticActivityDetection: {
							disabled: false,
							startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
							endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
							prefixPaddingMs: 300,
							silenceDurationMs: 550,
						},
					},
					sessionResumption: {},
				},
			};
			this.client = this.options.createClient
				? this.options.createClient(clientOpts)
				: new GeminiLiveClient(clientOpts);
		} else {
			// Zero-API-key path: automatically use your existing Antigravity login
			// (preferring Aery's own stored credential, falling back to agy OS keyring)
			// with Gemini 4 Neon multimodal audio+image + local Piper neural TTS.
			let agyToken = this.options.accessToken;
			if (!agyToken && this.options.authStorage) {
				const key = await this.options.authStorage.getApiKey("google-antigravity");
				agyToken = extractGoogleOAuthToken(key);
			}
			if (!agyToken) {
				agyToken = await readAgyKeyringAccessToken();
			}
			if (!agyToken) {
				this.setState("stopped");
				throw new Error(
					"No Gemini API key or Antigravity login found. Sign in with `agy` or set GEMINI_API_KEY.",
				);
			}
			this.backendMode = "antigravity-live";
			const agyModel =
				this.options.model && !this.options.model.includes("native-audio") && !this.options.model.includes("2.0-flash-exp")
					? this.options.model
					: DEFAULT_ANTIGRAVITY_LIVE_MODEL;
			this.client = new AntigravityLiveTransport({
				accessToken: agyToken,
				model: agyModel,
				systemInstruction: systemInstructionText,
				tools,
			});
		}
		this.audio = this.options.createAudio
			? this.options.createAudio({ muted: this.options.muted })
			: new LiveAudioIO({ muted: this.options.muted });
		this.screen = this.options.createScreen
			? this.options.createScreen({
					fps: this.options.fps ?? 1.0,
					source: this.options.source ?? "full",
				})
			: new LiveScreenFeeder({
					fps: this.options.fps ?? 1.0,
					maxWidth: 1280,
					maxHeight: 720,
					source: this.options.source ?? "full",
				});

		this.wireEvents();
		await this.client.connect();
	}

	readonly voiceCarryover = new VoiceContextCarryoverBuffer();
	#lastCarryoverContext: string | null = null;

	consumeCarryoverContext(): string | null {
		const ctx = this.#lastCarryoverContext;
		this.#lastCarryoverContext = null;
		return ctx;
	}

	stop(): void {
		for (const controller of this.inFlightTools.values()) {
			controller.abort();
		}
		this.inFlightTools.clear();
		this.screen?.stop();
		this.audio?.stop();
		this.client?.disconnect();
		const carryover = this.voiceCarryover.flushCarryoverMessage();
		if (carryover) {
			this.#lastCarryoverContext = carryover;
			this.emit("carryoverContext", carryover);
		}
		this.setState("stopped");
	}

	toggleMute(): boolean {
		if (!this.audio) return false;
		const muted = this.audio.toggleMute();
		this.emit("muteChanged", muted);
		return muted;
	}

	setScreenSource(source: LiveScreenSource): void {
		this.screen?.setSource(source);
		this.emit("sourceChanged", source);
	}

	cycleScreenSource(): LiveScreenSource {
		if (!this.screen) return "off";
		const next = this.screen.cycleSource();
		this.emit("sourceChanged", next);
		return next;
	}

	sendText(text: string): void {
		if (this.client?.ready) {
			this.client.sendClientText(text, true);
		}
	}

	private wireEvents(): void {
		const client = this.client!;
		const audio = this.audio!;
		const screen = this.screen!;

		audio.on("micChunk", (chunk: Buffer) => {
			if (!client.ready) return;

			if (this.backendMode === "gemini-bidi") {
				const rms = computeRms(chunk) / 32768;
				this.bidiLastRms = rms;
				if (rms > this.bidiPeakRms) this.bidiPeakRms = rms;

				const inPlaybackGate = this.state === "speaking" || Date.now() < this.bidiPlaybackDrainUntil;
				if (inPlaybackGate) {
					// Barge-in gate (matching Google GeminiMacOS consecutiveBargeInFrames + pendingBargeInOnsetChunks):
					// Do NOT stream speaker echo back to server VAD; break through cleanly on normal-volume user speech.
					const bargeInThresh = Math.max(0.025, this.bidiAmbientRms * 2.5);
					if (rms >= bargeInThresh) {
						this.consecutiveBargeInFrames++;
						this.pendingBargeInOnsetChunks.push(chunk);
						if (this.consecutiveBargeInFrames >= 2) {
							this.consecutiveBargeInFrames = 0;
							this.bidiPlaybackDrainUntil = 0;
							audio.flushPlayback();
							this.setState("listening");
							this.emit("interrupted");
							for (const onset of this.pendingBargeInOnsetChunks) {
								client.sendRealtimeAudio(onset.toString("base64"));
							}
							this.pendingBargeInOnsetChunks = [];
						}
					} else {
						this.consecutiveBargeInFrames = 0;
						this.pendingBargeInOnsetChunks = [];
					}
					return;
				}

				// While listening, track quiet room floor smoothly and forward clean audio to server VAD
				if (rms < 0.03) {
					this.bidiAmbientRms = this.bidiAmbientRms * 0.94 + rms * 0.06;
				}
				client.sendRealtimeAudio(chunk.toString("base64"));
				return;
			}

			client.sendRealtimeAudio(chunk.toString("base64"));
		});
		audio.on("error", err => this.emit("error", err));

		screen.on("frame", frame => {
			if (client.ready) {
				client.sendRealtimeVideo(frame.data, frame.mimeType);
			}
		});
		screen.on("error", err => this.emit("warning", err));

		client.on("setupComplete", () => {
			this.setState("listening");
			audio.start();
			screen.start();
			this.emit("ready");
		});

		client.on("audio", (base64Pcm24k: string) => {
			this.setState("speaking");
			this.bidiPlaybackDrainUntil = Date.now() + 450;
			audio.playPcm24k(Buffer.from(base64Pcm24k, "base64"));
		});

		client.on("interrupted", () => {
			this.consecutiveBargeInFrames = 0;
			this.pendingBargeInOnsetChunks = [];
			this.bidiPlaybackDrainUntil = 0;
			audio.flushPlayback();
			this.setState("listening");
			this.emit("interrupted");
		});

		client.on("turnComplete", () => {
			if (this.state === "speaking") {
				// Keep brief speaker-drain guard so trailing speaker audio doesn't false-trigger server VAD
				this.bidiPlaybackDrainUntil = Date.now() + 350;
				this.setState("listening");
			}
			this.emit("turnComplete");
		});

		client.on("inputTranscript", (text: string) => {
			this.voiceCarryover.record("user", text);
			this.emit("transcript", { role: "user", text } satisfies LiveTranscriptEvent);
		});

		client.on("outputTranscript", (text: string) => {
			this.voiceCarryover.record("assistant", text);
			this.emit("transcript", { role: "model", text } satisfies LiveTranscriptEvent);
		});

		client.on("text", (text: string) => {
			this.voiceCarryover.record("assistant", text);
			this.emit("transcript", { role: "model", text } satisfies LiveTranscriptEvent);
		});

		client.on("speechStart", () => {
			this.emit("speechStart");
		});

		client.on("speechEnd", () => {
			this.emit("speechEnd");
		});

		client.on("toolCall", (calls: FunctionCallPart[]) => {
			void this.handleToolCalls(calls);
		});

		client.on("toolCallCancellation", (ids: string[]) => {
			for (const id of ids) {
				const ctrl = this.inFlightTools.get(id);
				if (ctrl) {
					ctrl.abort();
					this.inFlightTools.delete(id);
				}
			}
			this.emit("toolCancelled", ids);
		});

		client.on("close", (event: { code?: number; reason?: string }) => {
			this.screen?.stop();
			this.audio?.stop();
			this.setState("stopped");
			this.emit("close", event);
		});

		client.on("error", err => {
			this.emit("error", err);
		});
	}

	private async handleToolCalls(calls: FunctionCallPart[]): Promise<void> {
		if (!this.client || !calls.length) return;
		this.setState("tool_running");

		const responses = await Promise.all(
			calls.map(async call => {
				const toolName = call.name ?? "";
				const id = call.id || `${toolName}-${Date.now()}`;
				const ctrl = new AbortController();
				this.inFlightTools.set(id, ctrl);
				this.emit("toolStart", { id, name: toolName, args: call.args });

				try {
					const result = await this.executeTool(toolName, call.args ?? {}, ctrl.signal);
					this.emit("toolEnd", { id, name: toolName, result });
					return { id, name: toolName, response: result };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					this.emit("toolEnd", { id, name: toolName, error: message });
					return { id, name: toolName, response: { error: message } };
				} finally {
					this.inFlightTools.delete(id);
				}
			}),
		);

		if (this.client?.ready) {
			this.client.sendToolResponse(responses);
		}
		if (this.inFlightTools.size === 0 && this.state === "tool_running") {
			this.setState("listening");
		}
	}

	private async executeTool(
		name: string,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<Record<string, unknown>> {
		if (this.options.toolExecutor) {
			return this.options.toolExecutor(name, args, signal);
		}
		if (name === "run_shell") {
			const cmd = typeof args.command === "string" ? args.command.trim() : "";
			if (!cmd) {
				return { ok: false, error: "missing_command", output: "Provide a bash command to run." };
			}
			const { execFile } = await import("node:child_process");
			const { promisify } = await import("node:util");
			const execFileAsync = promisify(execFile);
			try {
				const { stdout, stderr } = await execFileAsync("bash", ["-lc", cmd], {
					timeout: 15_000,
					maxBuffer: 2 * 1024 * 1024,
					signal,
				});
				const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(0, 2000);
				return { ok: true, output: combined || "Command succeeded (no output)." };
			} catch (err: unknown) {
				const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
				const msg = [e.stderr?.trim(), e.stdout?.trim(), e.message].filter(Boolean).join("\n").slice(0, 1000);
				return { ok: false, error: `exit_${e.code ?? 1}`, output: msg || "Command failed." };
			}
		}
		if (name === "run_python") {
			const code = typeof args.code === "string" ? args.code : "";
			if (!code.trim()) {
				return { ok: false, error: "missing_code", output: "Provide Python 3 code to run." };
			}
			const { execFile } = await import("node:child_process");
			const { promisify } = await import("node:util");
			const execFileAsync = promisify(execFile);
			try {
				const { stdout, stderr } = await execFileAsync("python3", ["-c", code], {
					timeout: 15_000,
					maxBuffer: 2 * 1024 * 1024,
					signal,
				});
				const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(0, 2000);
				return { ok: true, output: combined || "Python executed (no output)." };
			} catch (err: unknown) {
				const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
				const msg = [e.stderr?.trim(), e.stdout?.trim(), e.message].filter(Boolean).join("\n").slice(0, 1000);
				return { ok: false, error: `exit_${e.code ?? 1}`, output: msg || "Python execution failed." };
			}
		}
		if (name === "clipboard") {
			const act = typeof args.action === "string" ? args.action.trim().toLowerCase() : "get";
			const { execFile, spawn } = await import("node:child_process");
			const { promisify } = await import("node:util");
			const execFileAsync = promisify(execFile);
			if (act === "set") {
				const text = typeof args.text === "string" ? args.text : "";
				const ok = await new Promise<boolean>(resolve => {
					const proc = spawn("wl-copy", [], { stdio: ["pipe", "ignore", "ignore"] });
					proc.on("error", () => resolve(false));
					proc.on("close", code => resolve(code === 0));
					proc.stdin.on("error", () => {});
					proc.stdin.end(text);
				});
				return ok
					? { ok: true, output: `Copied ${text.length} chars to clipboard.` }
					: { ok: false, error: "clipboard_write_failed", output: "Failed to copy text to clipboard." };
			}
			try {
				const { stdout } = await execFileAsync("wl-paste", ["--no-newline"], { timeout: 3000, signal });
				return { ok: true, output: stdout.slice(0, 2000) };
			} catch {
				return { ok: false, error: "clipboard_read_failed", output: "Clipboard is empty or unreadable." };
			}
		}
		if (name === "desktop_control") {
			if (!this.desktopTool) {
				const { DesktopControlTool } = await import("../tools/desktop-control");
				this.desktopTool = new DesktopControlTool();
			}

			const rawAction = typeof args.action === "string" ? args.action.trim() : "";

			// 1. Set-of-Mark visual scan: AT-SPI2 + OCR + numbered corner badges painted onto the live JPEG
			if (rawAction === "scan_screen") {
				const rawBuf = await this.screen?.captureRawBuffer();
				if (!rawBuf || rawBuf.length === 0) {
					return { ok: false, error: "capture_failed", output: "Could not capture screen for scan_screen." };
				}
				const som = await scanLinuxSomScreen(rawBuf);
				this.lastSomScreen = som;
				try {
					const markedJpeg = await paintSetOfMarkJpeg(rawBuf, som, 1280, 720, 74);
					if (this.client?.ready) {
						this.client.sendRealtimeVideo(markedJpeg.toString("base64"), "image/jpeg");
					}
				} catch {
					// Keep going with text list + regular screen frame even if Pillow fails
				}
				return {
					ok: true,
					marks_count: som.ordered.length,
					window: som.activeWindow?.title ?? "desktop",
					output: som.text,
				};
			}

			// 2. Set-of-Mark exact element click / type with Hyprland live focus gate
			if (rawAction === "click_mark" || rawAction === "type_mark") {
				const markId = Number(args.mark_id ?? args.index);
				if (!Number.isFinite(markId) || markId < 1) {
					return { ok: false, error: "missing_mark_id", output: "Provide a valid numeric mark_id from scan_screen." };
				}
				if (!this.lastSomScreen) {
					return { ok: false, error: "no_scan", output: "No active scan_screen snapshot. Call scan_screen first." };
				}
				const el = this.lastSomScreen.elements.get(markId);
				if (!el) {
					return {
						ok: false,
						error: "mark_not_found",
						output: `Mark [${markId}] not found (available: 1..${this.lastSomScreen.ordered.length}). Call scan_screen again.`,
					};
				}

				// CUA-style live focus gate: refuse to click if the active window unexpectedly changed
				const expectedAddr = this.lastSomScreen.activeWindow?.address;
				if (expectedAddr) {
					const liveWin = await getHyprlandActiveWindow();
					if (liveWin?.address && liveWin.address !== expectedAddr) {
						await this.screen?.captureNow().catch(() => {});
						return {
							ok: false,
							error: "window_changed",
							output: `Active window changed from "${this.lastSomScreen.activeWindow?.title}" to "${liveWin.title}". Call scan_screen again before clicking.`,
						};
					}
				}

				const clickAction = args.double_click
					? "double_click"
					: args.button === "right"
						? "right_click"
						: "click_at";
				const clickParams = normalizeLiveDesktopArgs({
					action: clickAction,
					x: el.normX,
					y: el.normY,
					fast: true,
				});
				const clickRes = await this.desktopTool.execute(`live-mark-${Date.now()}`, clickParams, signal);
				const clickErr = clickRes.details?.error && clickRes.details.error !== "none" ? String(clickRes.details.error) : null;
				if (clickErr) {
					await this.screen?.captureNow().catch(() => {});
					return { ok: false, error: clickErr, output: `Failed to click [${markId}] "${el.label}": ${clickErr}` };
				}

				if (rawAction === "type_mark") {
					const text = typeof args.text === "string" ? args.text : "";
					if (text) {
						await Bun.sleep(80);
						const typeParams = normalizeLiveDesktopArgs({
							action: "type_text",
							text,
							press_enter: Boolean(args.press_enter),
							fast: true,
						});
						const typeRes = await this.desktopTool.execute(`live-type-${Date.now()}`, typeParams, signal);
						const typeErr = typeRes.details?.error && typeRes.details.error !== "none" ? String(typeRes.details.error) : null;
						if (typeErr) {
							await this.screen?.captureNow().catch(() => {});
							return { ok: false, error: typeErr, output: `Clicked [${markId}] but typing failed: ${typeErr}` };
						}
					}
				}

				// Smart post-action settle + fresh screenshot
				await Bun.sleep(160);
				await this.screen?.captureNow().catch(() => {});
				return {
					ok: true,
					output:
						rawAction === "type_mark"
							? `Clicked [${markId}] "${el.label}" and typed "${String(args.text ?? "")}"${args.press_enter ? " + Enter" : ""}.`
							: `Clicked [${markId}] "${el.label}" at (${el.normX}, ${el.normY}).`,
				};
			}

			const normalized = normalizeLiveDesktopArgs(args);
			const res = await this.desktopTool.execute(`live-${Date.now()}`, normalized, signal);
			const textParts = (res.content ?? [])
				.filter((c: unknown): c is { type: "text"; text: string } => {
					return typeof c === "object" && c !== null && (c as { type?: string }).type === "text";
				})
				.map((c: { text: string }) => c.text)
				.join("\n");

			// Capture a fresh post-action screenshot for mutating actions so Gemini immediately sees the result
			const action = String(normalized.action ?? "");
			if (action !== "list_windows" && action !== "live_eye" && action !== "cursor_pos" && action !== "display_info") {
				await Bun.sleep(180);
				await this.screen?.captureNow().catch(() => {});
			}

			const hasError = Boolean(res.details?.error && res.details.error !== "none");
			return {
				ok: !hasError,
				...(hasError ? { error: String(res.details.error) } : {}),
				output: textParts || "Action completed.",
			};
		}
		return { error: `Unknown tool "${name}"` };
	}
}

const POINTER_ACTIONS = new Set([
	"click_at",
	"click",
	"double_click",
	"right_click",
	"middle_click",
	"move_cursor",
	"drag_and_drop_at",
	"scroll_at",
	"scroll",
]);

/** Normalize Live voice/vision desktop_control arguments to DesktopControlTool's exact schema. */
export function normalizeLiveDesktopArgs(args: Record<string, unknown>): Record<string, unknown> {
	const normalized: Record<string, unknown> = { ...args };
	let action = typeof normalized.action === "string" ? normalized.action.trim() : "";

	if (action === "read_ui_tree") {
		action = "live_eye";
	} else if (action === "click_element") {
		action = "click_at";
		if (!normalized.target && typeof normalized.element_name === "string") {
			normalized.target = normalized.element_name;
		}
	} else if (action === "scroll") {
		action = "scroll_at";
	}
	normalized.action = action;

	// Default to native compositor speed (fast: true) unless explicitly disabled
	if (normalized.fast === undefined) {
		normalized.fast = true;
	}

	// Ensure ALL pointer actions consistently use 0..1000 normalized coordinates
	if (
		POINTER_ACTIONS.has(action) &&
		normalized.coordinate_system === undefined &&
		(normalized.x !== undefined ||
			normalized.y !== undefined ||
			normalized.from_x !== undefined ||
			normalized.to_x !== undefined)
	) {
		normalized.coordinate_system = "normalized_1000";
	}

	if (action === "launch_app") {
		const cmd =
			(typeof normalized.command === "string" && normalized.command.trim()) ||
			(typeof normalized.app === "string" && normalized.app.trim()) ||
			(typeof normalized.text === "string" && normalized.text.trim()) ||
			(typeof normalized.target === "string" && normalized.target.trim()) ||
			"";
		if (cmd) {
			const url = typeof normalized.url === "string" ? normalized.url.trim() : "";
			normalized.command = url && !cmd.includes(url) ? `${cmd} ${url}` : cmd;
		}
	}

	if (action === "focus_window" || action === "close_window") {
		const target =
			(typeof normalized.target === "string" && normalized.target.trim()) ||
			(typeof normalized.app === "string" && normalized.app.trim()) ||
			(typeof normalized.query === "string" && normalized.query.trim()) ||
			(typeof normalized.window_id === "string" && normalized.window_id.trim()) ||
			(typeof normalized.text === "string" && normalized.text.trim()) ||
			"";
		if (target) {
			normalized.app = target;
			normalized.query = target;
			normalized.target = target;
		}
	}

	if (action === "switch_workspace" && normalized.workspace !== undefined) {
		normalized.workspace = String(normalized.workspace);
	}

	if ((action === "run" || action === "batch") && Array.isArray(normalized.actions)) {
		const parsedSteps: Record<string, unknown>[] = [];
		for (const rawStep of normalized.actions) {
			let stepObj: unknown = rawStep;
			if (typeof stepObj === "string") {
				try {
					stepObj = JSON.parse(stepObj);
				} catch {
					continue;
				}
			}
			if (!stepObj || typeof stepObj !== "object") continue;
			const s = { ...(stepObj as Record<string, unknown>) };
			const sa = typeof s.action === "string" ? s.action.trim() : "";
			// Prevent recursive run/batch inside actions
			if (!sa || sa === "run" || sa === "batch") continue;
			if (
				POINTER_ACTIONS.has(sa) &&
				s.coordinate_system === undefined &&
				(s.x !== undefined || s.y !== undefined)
			) {
				s.coordinate_system = "normalized_1000";
			}
			if (s.fast === undefined) s.fast = true;
			parsedSteps.push(s);
		}
		normalized.actions = parsedSteps;
	}

	return normalized;
}

/** Singleton active TUI live session so `/live stop`, `/live mute`, `/live screen` control it. */
let activeTuiLiveSession: LiveSessionController | undefined;

export function getActiveTuiLiveSession(): LiveSessionController | undefined {
	return activeTuiLiveSession;
}

export function setActiveTuiLiveSession(session: LiveSessionController | undefined): void {
	activeTuiLiveSession = session;
}
