/**
 * Google Gemini Multimodal Live Client.
 *
 * Implements bidirectional real-time streaming over WebSocket:
 * - Sends streaming audio (PCM 16kHz) and zero-disk screen frames (JPEG).
 * - Receives real-time streaming model speech (PCM 24kHz), transcripts, and text.
 * - Handles real-time tool calls and tool call cancellations.
 */

import { EventEmitter } from "node:events";
import type {
	BidiClientMessage,
	BidiServerMessage,
	BidiSetupConfig,
	RealtimeMediaChunk,
} from "./gemini-live-types";
import type { FunctionResponsePart } from "./google-types";

export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025";
export const DEFAULT_GEMINI_LIVE_HOST =
	"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

export interface GeminiLiveWebSocketLike {
	onopen: ((event?: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
	onclose: ((event: { code?: number; reason?: string }) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	send(data: string): void;
	close(code?: number, reason?: string): void;
}

export type GeminiLiveWebSocketFactory = (
	url: string,
	options?: { headers?: Record<string, string> },
) => GeminiLiveWebSocketLike;

export interface GeminiLiveClientOptions {
	/** Google AI Studio API key (passed via `?key=`). Mutually optional with `accessToken`. */
	apiKey?: string;
	/** OAuth2 Bearer access token (passed via `Authorization: Bearer` header). */
	accessToken?: string;
	model?: string;
	host?: string;
	setupConfig?: Partial<BidiSetupConfig>;
	/** Optional WebSocket factory for deterministic testing. */
	webSocketFactory?: GeminiLiveWebSocketFactory;
}

export class GeminiLiveClient extends EventEmitter {
	private ws?: GeminiLiveWebSocketLike;
	private apiKey?: string;
	private accessToken?: string;
	private model: string;
	private host: string;
	private setupConfig?: Partial<BidiSetupConfig>;
	private webSocketFactory?: GeminiLiveWebSocketFactory;
	private connected = false;
	private isSetupComplete = false;
	private resumptionHandle?: string;

	get sessionResumptionHandle(): string | undefined {
		return this.resumptionHandle;
	}

	constructor(options: GeminiLiveClientOptions) {
		super();
		this.apiKey = options.apiKey?.trim() || undefined;
		this.accessToken = options.accessToken?.trim() || undefined;
		if (!this.apiKey && !this.accessToken) {
			throw new Error("GeminiLiveClient requires either apiKey or accessToken");
		}
		this.model = options.model ?? DEFAULT_GEMINI_LIVE_MODEL;
		this.host = options.host ?? DEFAULT_GEMINI_LIVE_HOST;
		this.setupConfig = options.setupConfig;
		this.webSocketFactory = options.webSocketFactory;
	}

	/** Connect to the Gemini Live WebSocket endpoint and send setup. */
	async connect(): Promise<void> {
		if (this.connected) return;

		const url = this.apiKey ? `${this.host}?key=${encodeURIComponent(this.apiKey)}` : this.host;
		const wsOptions =
			!this.apiKey && this.accessToken
				? { headers: { Authorization: `Bearer ${this.accessToken}` } }
				: undefined;

		if (this.webSocketFactory) {
			this.ws = this.webSocketFactory(url, wsOptions);
		} else {
			// Bun's WebSocket constructor accepts `{ headers }` as its second argument.
			this.ws = (
				wsOptions ? new (WebSocket as unknown as new (u: string, opts: unknown) => WebSocket)(url, wsOptions) : new WebSocket(url)
			) as unknown as GeminiLiveWebSocketLike;
		}

		return new Promise((resolve, reject) => {
			if (!this.ws) return reject(new Error("WebSocket initialization failed"));

			this.ws.onopen = () => {
				this.connected = true;
				this.emit("open");
				this.sendSetup();
				resolve();
			};

			this.ws.onerror = err => {
				this.emit("error", err);
				if (!this.connected) reject(err);
			};

			this.ws.onclose = event => {
				this.connected = false;
				this.isSetupComplete = false;
				this.emit("close", event);
			};

			this.ws.onmessage = event => {
				this.handleMessage(event.data);
			};
		});
	}

	/** Send a real-time media chunk (audio or image). */
	sendRealtimeMedia(chunk: RealtimeMediaChunk): void {
		if (!this.connected || !this.ws) {
			throw new Error("Cannot send media chunk: GeminiLiveClient is not connected");
		}

		const msg: BidiClientMessage = {
			realtimeInput: {
				mediaChunks: [chunk],
			},
		};

		this.sendMessage(msg);
	}

	/** Stream a 16kHz mono signed 16-bit PCM audio chunk (base64). */
	sendRealtimeAudio(base64Pcm16k: string): void {
		if (!this.connected || !this.ws) {
			throw new Error("Cannot send audio chunk: GeminiLiveClient is not connected");
		}
		const msg: BidiClientMessage = {
			realtimeInput: {
				audio: {
					mimeType: "audio/pcm;rate=16000",
					data: base64Pcm16k,
				},
			},
		};
		this.sendMessage(msg);
	}

	/** Stream a JPEG video/screen frame (base64). */
	sendRealtimeVideo(base64Jpeg: string, mimeType = "image/jpeg"): void {
		if (!this.connected || !this.ws) {
			throw new Error("Cannot send video frame: GeminiLiveClient is not connected");
		}
		const msg: BidiClientMessage = {
			realtimeInput: {
				video: {
					mimeType,
					data: base64Jpeg,
				},
			},
		};
		this.sendMessage(msg);
	}

	/** Send a text turn into the live conversation. */
	sendClientText(text: string, turnComplete = true): void {
		if (!this.connected || !this.ws) {
			throw new Error("Cannot send text turn: GeminiLiveClient is not connected");
		}
		const msg: BidiClientMessage = {
			clientContent: {
				turns: [{ role: "user", parts: [{ text }] }],
				turnComplete,
			},
		};
		this.sendMessage(msg);
	}

	/** Send tool call responses back to Gemini. */
	sendToolResponse(responses: FunctionResponsePart[]): void {
		if (!this.connected || !this.ws) {
			throw new Error("Cannot send tool response: GeminiLiveClient is not connected");
		}

		const msg: BidiClientMessage = {
			toolResponse: {
				functionResponses: responses,
			},
		};

		this.sendMessage(msg);
	}

	/** Disconnect cleanly. */
	disconnect(): void {
		if (this.ws) {
			try {
				this.ws.close(1000, "client disconnect");
			} catch {}
			this.ws = undefined;
		}
		this.connected = false;
		this.isSetupComplete = false;
	}

	get isConnected(): boolean {
		return this.connected;
	}

	get ready(): boolean {
		return this.connected && this.isSetupComplete;
	}

	private sendSetup(): void {
		const setupMsg: BidiClientMessage = {
			setup: {
				model: `models/${this.model.replace(/^models\//, "")}`,
				generationConfig: {
					responseModalities: ["AUDIO"],
					speechConfig: {
						voiceConfig: {
							prebuiltVoiceConfig: {
								voiceName: "Aoede",
							},
						},
					},
					...this.setupConfig?.generationConfig,
				},
				...(this.setupConfig?.systemInstruction ? { systemInstruction: this.setupConfig.systemInstruction } : {}),
				...(this.setupConfig?.tools ? { tools: this.setupConfig.tools } : {}),
				inputAudioTranscription: this.setupConfig?.inputAudioTranscription ?? {},
				outputAudioTranscription: this.setupConfig?.outputAudioTranscription ?? {},
			},
		};

		this.sendMessage(setupMsg);
	}

	private sendMessage(msg: BidiClientMessage): void {
		if (this.ws && this.connected) {
			this.ws.send(JSON.stringify(msg));
		}
	}

	private async decodePayload(data: unknown): Promise<string> {
		if (typeof data === "string") return data;
		if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
		if (ArrayBuffer.isView(data)) {
			return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
		}
		if (typeof Blob !== "undefined" && data instanceof Blob) {
			return data.text();
		}
		return data?.toString?.() ?? "";
	}

	private handleMessage(data: unknown): void {
		void this.decodePayload(data)
			.then(str => {
				if (!str) return;
				const parsed = JSON.parse(str) as BidiServerMessage;

				if ("setupComplete" in parsed) {
					this.isSetupComplete = true;
					this.emit("setupComplete", parsed.setupComplete);
				} else if ("serverContent" in parsed) {
					const sc = parsed.serverContent;
					if (sc.inputTranscription?.text) {
						this.emit("inputTranscript", sc.inputTranscription.text);
					}
					if (sc.outputTranscription?.text) {
						this.emit("outputTranscript", sc.outputTranscription.text);
					}
					if (sc.modelTurn?.parts) {
						for (const part of sc.modelTurn.parts) {
							if (part.text && !part.thought) {
								this.emit("text", part.text);
							}
							if (part.inlineData && part.inlineData.mimeType.startsWith("audio/")) {
								this.emit("audio", part.inlineData.data);
							}
						}
					}
					if (sc.interrupted) {
						this.emit("interrupted");
					}
					if (sc.turnComplete) {
						this.emit("turnComplete");
					}
				} else if ("toolCall" in parsed) {
					this.emit("toolCall", parsed.toolCall.functionCalls);
				} else if ("toolCallCancellation" in parsed) {
					this.emit("toolCallCancellation", parsed.toolCallCancellation.ids);
				} else if ("sessionResumptionUpdate" in parsed) {
					if (parsed.sessionResumptionUpdate.newHandle) {
						this.resumptionHandle = parsed.sessionResumptionUpdate.newHandle;
					}
					this.emit("sessionResumptionUpdate", parsed.sessionResumptionUpdate);
				} else if ("goAway" in parsed) {
					this.emit("goAway", parsed.goAway);
				}
			})
			.catch(err => {
				this.emit("error", err);
			});
	}
}
