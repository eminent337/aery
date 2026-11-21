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
import type { AuthStorage } from "../session/auth-storage";
import { AntigravityLiveTransport, DEFAULT_ANTIGRAVITY_LIVE_MODEL } from "./antigravity-live-transport";
import { LiveAudioIO, type LiveAudioIOOptions } from "./live-audio-io";
import { LiveScreenFeeder, type LiveScreenSource, type ScreenFeederOptions } from "./screen-feeder";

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
	"You are Aery's real-time multimodal desktop assistant (like Gemini Live). " +
	"You are watching the user's screen in real time while conversing naturally via voice. " +
	"Be concise, natural, and proactive. When the user asks you to interact with their desktop or run actions, call the available tools.";

export const DEFAULT_LIVE_TOOL_DECLARATIONS: ToolDeclaration[] = [
	{
		functionDeclarations: [
			{
				name: "desktop_control",
				description:
					"Control the user's Linux desktop: list_windows, focus_window, close_window, launch_app, switch_workspace, click_at, double_click, right_click, move_cursor, scroll, type_text, press_key, read_ui_tree, click_element, batch.",
				parameters: {
					type: "OBJECT",
					properties: {
						action: {
							type: "STRING",
							description:
								"Action: list_windows, focus_window, close_window, launch_app, switch_workspace, click_at, double_click, right_click, move_cursor, scroll, type_text, press_key, read_ui_tree, click_element, batch",
						},
						x: { type: "NUMBER", description: "X pixel coordinate" },
						y: { type: "NUMBER", description: "Y pixel coordinate" },
						text: { type: "STRING", description: "Text to type, window title, app name, or UI element name" },
						key: { type: "STRING", description: "Key combo to press (e.g. Return, ctrl+l, Super+2)" },
						direction: { type: "STRING", description: "Scroll direction: up, down, left, right" },
						count: { type: "NUMBER", description: "Scroll tick count (1-20)" },
						workspace: { type: "NUMBER", description: "Workspace number for switch_workspace (1-based)" },
						window_id: { type: "STRING", description: "Window ID from list_windows" },
						app: { type: "STRING", description: "Application command/name for launch_app or focus_window" },
						element_name: { type: "STRING", description: "Accessible UI element name for click_element" },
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
		for (const provider of ["google", "google-aistudio"]) {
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
				},
			};
			this.client = this.options.createClient
				? this.options.createClient(clientOpts)
				: new GeminiLiveClient(clientOpts);
		} else {
			// Zero-API-key path: automatically use your existing Antigravity / agy OAuth login
			// with Gemini 4 Neon multimodal audio+image + local Piper neural TTS.
			const agyToken = await readAgyKeyringAccessToken();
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

	stop(): void {
		for (const controller of this.inFlightTools.values()) {
			controller.abort();
		}
		this.inFlightTools.clear();
		this.screen?.stop();
		this.audio?.stop();
		this.client?.disconnect();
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
			if (client.ready) {
				client.sendRealtimeAudio(chunk.toString("base64"));
			}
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
			audio.playPcm24k(Buffer.from(base64Pcm24k, "base64"));
		});

		client.on("interrupted", () => {
			audio.flushPlayback();
			this.setState("listening");
			this.emit("interrupted");
		});

		client.on("turnComplete", () => {
			if (this.state === "speaking") {
				this.setState("listening");
			}
			this.emit("turnComplete");
		});

		client.on("inputTranscript", (text: string) => {
			this.emit("transcript", { role: "user", text } satisfies LiveTranscriptEvent);
		});

		client.on("outputTranscript", (text: string) => {
			this.emit("transcript", { role: "model", text } satisfies LiveTranscriptEvent);
		});

		client.on("text", (text: string) => {
			this.emit("transcript", { role: "model", text } satisfies LiveTranscriptEvent);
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
				const id = call.id || `${call.name}-${Date.now()}`;
				const ctrl = new AbortController();
				this.inFlightTools.set(id, ctrl);
				this.emit("toolStart", { id, name: call.name, args: call.args });

				try {
					const result = await this.executeTool(call.name, call.args ?? {}, ctrl.signal);
					this.emit("toolEnd", { id, name: call.name, result });
					return { id, name: call.name, response: result };
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					this.emit("toolEnd", { id, name: call.name, error: message });
					return { id, name: call.name, response: { error: message } };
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
		if (name === "desktop_control") {
			const { DesktopControlTool } = await import("../tools/desktop-control");
			const tool = new DesktopControlTool();
			const normalized: Record<string, unknown> = { ...args };
			// Map convenient voice aliases to DesktopControlTool's schema fields
			if (normalized.action === "launch_app" && !normalized.app && typeof normalized.text === "string") {
				normalized.app = normalized.text;
			}
			if (normalized.action === "focus_window" && !normalized.title && typeof normalized.text === "string") {
				normalized.title = normalized.text;
			}
			if (normalized.action === "click_element" && !normalized.element_name && typeof normalized.text === "string") {
				normalized.element_name = normalized.text;
			}
			const res = await tool.execute(`live-${Date.now()}`, normalized as any, signal);
			const textParts = (res.content ?? [])
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map(c => c.text)
				.join("\n");
			return {
				ok: true,
				output: textParts || "Action completed.",
			};
		}
		return { error: `Unknown tool "${name}"` };
	}
}

/** Singleton active TUI live session so `/live stop`, `/live mute`, `/live screen` control it. */
let activeTuiLiveSession: LiveSessionController | undefined;

export function getActiveTuiLiveSession(): LiveSessionController | undefined {
	return activeTuiLiveSession;
}

export function setActiveTuiLiveSession(session: LiveSessionController | undefined): void {
	activeTuiLiveSession = session;
}
