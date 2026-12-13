/**
 * AntigravityLiveTransport: Zero-API-key Gemini Live transport powered by
 * your existing Antigravity / `agy` OAuth login (`daily-cloudcode-pa.googleapis.com`)
 * + Gemini 4 Neon native multimodal audio/image input + local Piper neural TTS.
 *
 * Implements the same EventEmitter surface as `GeminiLiveClient` so
 * `LiveSessionController` works identically whether authenticated via
 * `GEMINI_API_KEY` (BidiGenerateContent WS) or Antigravity OAuth (zero-config).
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { getAntigravityUserAgent } from "@aryee337/aery-ai/providers/google-gemini-headers";
import type { FunctionCallPart, FunctionResponsePart, ToolDeclaration } from "@aryee337/aery-ai/providers/google-types";
import { readAgyKeyringAccessToken } from "@aryee337/aery-ai/utils/oauth/agy-keyring";
import { computeRms, pcmToWav } from "./voice-daemon";
import { defaultVoiceEngine, type VoiceEngine } from "./voice-engine";

export const DEFAULT_ANTIGRAVITY_LIVE_MODEL = "gemini-4-neon-low";
const DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse";

interface ConversationPart {
	text?: string;
	inlineData?: { mimeType: string; data: string };
	functionCall?: { name: string; args: Record<string, unknown>; id?: string };
	thoughtSignature?: string;
	functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
}

interface ConversationTurn {
	role: "user" | "model";
	parts: ConversationPart[];
}

export interface AntigravityLiveTransportOptions {
	accessToken?: string;
	projectId?: string;
	model?: string;
	systemInstruction?: string;
	tools?: ToolDeclaration[];
	/** RMS threshold to start buffering speech (default: 0.022). */
	speechRmsThreshold?: number;
	/** RMS threshold to interrupt active TTS playback (default: 0.065). */
	bargeInRmsThreshold?: number;
	/** Silence duration in ms to end an utterance (default: 700ms). */
	silenceEndMs?: number;
	/** Injectable TTS engine (default: defaultVoiceEngine). Pass `null` to disable local TTS in tests. */
	voiceEngine?: VoiceEngine | null;
	/** Injectable fetch implementation for deterministic unit tests. */
	fetcher?: typeof fetch;
}

export class AntigravityLiveTransport extends EventEmitter {
	private accessToken?: string;
	private projectId: string;
	private model: string;
	private systemInstruction?: string;
	private tools?: ToolDeclaration[];
	private speechRmsThreshold: number;
	private bargeInRmsThreshold: number;
	private silenceEndMs: number;
	private voiceEngine: VoiceEngine | null;
	private fetcher: typeof fetch;
	private sessionId: string;
	private connected = false;
	private history: ConversationTurn[] = [];
	private latestScreenJpeg?: string;

	// VAD state (100ms chunks at 16kHz s16le)
	private preRollChunks: Buffer[] = [];
	private speechChunks: Buffer[] = [];
	private inSpeech = false;
	private speechOnsetHits = 0;
	private silenceMs = 0;
	private bargeInHits = 0;
	private ambientRms = 0.002;
	private lastRms = 0;
	private peakRms = 0;
	private turnInFlight = false;
	private activeAbort?: AbortController;

	constructor(options: AntigravityLiveTransportOptions = {}) {
		super();
		this.accessToken = options.accessToken;
		this.projectId = options.projectId ?? "aicode-consumers";
		this.model = options.model ?? DEFAULT_ANTIGRAVITY_LIVE_MODEL;
		this.systemInstruction = options.systemInstruction;
		this.tools = options.tools;
		this.speechRmsThreshold = options.speechRmsThreshold ?? 0.003;
		this.bargeInRmsThreshold = options.bargeInRmsThreshold ?? 0.02;
		this.silenceEndMs = options.silenceEndMs ?? 650;
		this.voiceEngine = options.voiceEngine === undefined ? defaultVoiceEngine : options.voiceEngine;
		this.fetcher = options.fetcher ?? fetch;
		this.sessionId = `aery-live-${randomUUID()}`;
	}

	get vadStats(): { rms: number; peakRms: number; ambientRms: number; threshold: number; inSpeech: boolean } {
		return {
			rms: this.lastRms,
			peakRms: this.peakRms,
			ambientRms: this.ambientRms,
			threshold: Math.max(this.speechRmsThreshold, this.ambientRms * 1.9),
			inSpeech: this.inSpeech,
		};
	}

	get isConnected(): boolean {
		return this.connected;
	}

	get ready(): boolean {
		return this.connected;
	}

	async connect(): Promise<void> {
		if (this.connected) return;
		if (!this.accessToken) {
			const token = await readAgyKeyringAccessToken();
			if (!token) {
				throw new Error("No Antigravity OAuth token found in OS keyring. Sign in with `agy` or set GEMINI_API_KEY.");
			}
			this.accessToken = token;
		}
		this.connected = true;
		this.emit("open");
		this.emit("setupComplete", { mode: "antigravity-live", model: this.model });
	}

	disconnect(): void {
		this.connected = false;
		this.activeAbort?.abort();
		this.activeAbort = undefined;
		this.voiceEngine?.stopSpeaking();
		this.speechChunks = [];
		this.preRollChunks = [];
		this.inSpeech = false;
		this.emit("close", { code: 1000, reason: "client disconnect" });
	}

	/** Store the latest live JPEG screen frame (sent alongside each voice/text turn). */
	sendRealtimeVideo(base64Jpeg: string): void {
		this.latestScreenJpeg = base64Jpeg;
	}

	/** Feed 100ms 16kHz mono s16le PCM audio chunk through RMS VAD + barge-in detector. */
	sendRealtimeAudio(base64Pcm16k: string): void {
		if (!this.connected) return;
		const pcm = Buffer.from(base64Pcm16k, "base64");
		if (pcm.length === 0) return;

		// computeRms returns int16 scale (0..32767); normalize to 0..1
		const rms = computeRms(pcm) / 32768;
		this.lastRms = rms;
		if (rms > this.peakRms) this.peakRms = rms;
		const speakingNow = this.voiceEngine?.isSpeaking ?? false;

		// Adaptive thresholds above ambient room floor (1.9x lets normal desk-distance speech trigger cleanly)
		const effectiveSpeechThreshold = Math.max(this.speechRmsThreshold, this.ambientRms * 1.9);
		const effectiveBargeInThreshold = Math.max(this.bargeInRmsThreshold, this.ambientRms * 4.0);

		if (speakingNow) {
			if (rms >= effectiveBargeInThreshold) {
				this.bargeInHits++;
				if (this.bargeInHits >= 3) {
					this.bargeInHits = 0;
					this.voiceEngine?.stopSpeaking();
					this.activeAbort?.abort();
					this.emit("interrupted");
					this.inSpeech = true;
					this.silenceMs = 0;
					this.speechChunks = [...this.preRollChunks, pcm];
				}
			} else {
				this.bargeInHits = 0;
			}
			return;
		}

		this.bargeInHits = 0;

		if (!this.inSpeech) {
			// Track ambient noise floor slowly when idle
			if (rms < effectiveSpeechThreshold) {
				this.ambientRms = this.ambientRms * 0.92 + rms * 0.08;
				this.speechOnsetHits = 0;
			}
			this.preRollChunks.push(pcm);
			if (this.preRollChunks.length > 4) this.preRollChunks.shift();
			if (rms >= effectiveSpeechThreshold) {
				this.speechOnsetHits++;
				// Require 2 consecutive 100ms chunks above threshold to ignore single clicks/taps
				if (this.speechOnsetHits >= 2) {
					this.speechOnsetHits = 0;
					this.inSpeech = true;
					this.silenceMs = 0;
					this.speechChunks = [...this.preRollChunks];
					this.preRollChunks = [];
					this.emit("speechStart");
				}
			}
			return;
		}

		// Currently inside a spoken utterance
		this.speechChunks.push(pcm);
		if (rms < effectiveSpeechThreshold * 0.75) {
			this.silenceMs += 100;
		} else {
			this.silenceMs = 0;
		}

		const totalDurationMs = this.speechChunks.length * 100;
		if (this.silenceMs >= this.silenceEndMs || totalDurationMs >= 15_000) {
			const utterance = Buffer.concat(this.speechChunks);
			this.speechChunks = [];
			this.inSpeech = false;
			this.silenceMs = 0;
			// Require at least 300ms of audio so brief clicks/taps don't trigger turns, while short words ("yes", "stop") do
			if (utterance.length >= 9600) {
				this.emit("speechEnd");
				void this.sendAudioTurn(utterance);
			}
		}
	}

	/** Send an explicit text turn (with latest screen frame if available). */
	sendClientText(text: string): void {
		if (!this.connected || !text.trim()) return;
		const parts: ConversationPart[] = [];
		if (this.latestScreenJpeg) {
			parts.push({ inlineData: { mimeType: "image/jpeg", data: this.latestScreenJpeg } });
		}
		parts.push({ text: text.trim() });
		void this.runModelTurn({ role: "user", parts });
	}

	/** Return tool execution results back to Gemini 4 Neon (with a fresh post-action screen frame) to continue the turn. */
	sendToolResponse(responses: FunctionResponsePart[]): void {
		if (!this.connected || responses.length === 0) return;
		const parts: ConversationPart[] = responses.map(r => ({
			functionResponse: {
				name: r.name,
				id: r.id,
				response: r.response,
			},
		}));
		if (this.latestScreenJpeg) {
			parts.push({ inlineData: { mimeType: "image/jpeg", data: this.latestScreenJpeg } });
		}
		void this.runModelTurn({ role: "user", parts });
	}

	private async sendAudioTurn(pcm16k: Buffer): Promise<void> {
		const wav = pcmToWav(pcm16k, 16000, 1);
		const parts: ConversationPart[] = [];
		if (this.latestScreenJpeg) {
			parts.push({ inlineData: { mimeType: "image/jpeg", data: this.latestScreenJpeg } });
		}
		parts.push({ inlineData: { mimeType: "audio/wav", data: wav.toString("base64") } });
		parts.push({
			text: "Respond naturally and concisely to the user's spoken audio above. Refer to the attached screen image if relevant. Plain spoken text only (no markdown formatting).",
		});
		await this.runModelTurn({ role: "user", parts });
	}

	private async runModelTurn(userTurn: ConversationTurn): Promise<void> {
		if (this.turnInFlight) {
			this.activeAbort?.abort();
		}
		this.turnInFlight = true;
		const abort = new AbortController();
		this.activeAbort = abort;

		// Keep history compact (drop inline media from older turns to prevent context bloat)
		for (const prev of this.history) {
			if (prev.role === "user") {
				prev.parts = prev.parts.filter(p => !p.inlineData);
				if (prev.parts.length === 0) {
					prev.parts = [{ text: "[previous spoken turn with screen frame]" }];
				}
			}
		}
		this.history.push(userTurn);
		if (this.history.length > 20) {
			this.history = this.history.slice(-20);
		}

		try {
			const token = this.accessToken || (await readAgyKeyringAccessToken());
			if (!token) throw new Error("Antigravity OAuth token unavailable.");
			this.accessToken = token;

			const requestBody: Record<string, unknown> = {
				project: this.projectId,
				model: this.model,
				requestType: "agent",
				userAgent: "antigravity",
				requestId: `agent-${randomUUID()}`,
				request: {
					sessionId: this.sessionId,
					contents: this.history,
					...(this.systemInstruction
						? { systemInstruction: { role: "user", parts: [{ text: this.systemInstruction }] } }
						: {}),
					...(this.tools && this.tools.length > 0 ? { tools: this.tools } : {}),
				},
			};

			const res = await this.fetcher(DAILY_ENDPOINT, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					"User-Agent": getAntigravityUserAgent(),
				},
				body: JSON.stringify(requestBody),
				signal: abort.signal,
			});

			if (!res.ok) {
				const errText = await res.text();
				throw new Error(`Antigravity Live API error (${res.status}): ${errText.slice(0, 200)}`);
			}

			const { replyText, functionCalls, thoughtSignatures } = await this.consumeSseStream(res, abort.signal);

			if (replyText || functionCalls.length > 0) {
				const modelParts: ConversationPart[] = [];
				if (replyText) modelParts.push({ text: replyText });
				for (let i = 0; i < functionCalls.length; i++) {
					const fc = functionCalls[i]!;
					const sig = thoughtSignatures[i] || "skip_thought_signature_validator";
					modelParts.push({
						functionCall: { name: fc.name ?? "", args: fc.args ?? {}, id: fc.id },
						thoughtSignature: sig,
					});
				}
				this.history.push({ role: "model", parts: modelParts });
			}

			if (functionCalls.length > 0) {
				this.emit("toolCall", functionCalls);
			} else {
				if (replyText && this.voiceEngine?.isReady()) {
					await this.voiceEngine.speak(replyText);
				}
				this.emit("turnComplete");
			}
		} catch (err) {
			if (!abort.signal.aborted) {
				this.emit("error", err instanceof Error ? err : new Error(String(err)));
			}
		} finally {
			if (this.activeAbort === abort) {
				this.activeAbort = undefined;
				this.turnInFlight = false;
			}
		}
	}

	private async consumeSseStream(
		res: Response,
		signal: AbortSignal,
	): Promise<{ replyText: string; functionCalls: FunctionCallPart[]; thoughtSignatures: Array<string | undefined> }> {
		let replyText = "";
		const functionCalls: FunctionCallPart[] = [];
		const thoughtSignatures: Array<string | undefined> = [];
		const reader = res.body?.getReader();
		if (!reader) return { replyText, functionCalls, thoughtSignatures };

		const decoder = new TextDecoder();
		let buffer = "";

		try {
			while (!signal.aborted) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });

				let nlIdx = buffer.indexOf("\n");
				while (nlIdx !== -1) {
					const line = buffer.slice(0, nlIdx).trim();
					buffer = buffer.slice(nlIdx + 1);
					nlIdx = buffer.indexOf("\n");

					if (!line.startsWith("data:")) continue;
					const jsonStr = line.slice(5).trim();
					if (!jsonStr || jsonStr === "[DONE]") continue;

					try {
						const parsed = JSON.parse(jsonStr) as {
							response?: {
								candidates?: Array<{
									content?: {
										parts?: Array<{
											text?: string;
											thought?: boolean;
											thoughtSignature?: string;
											functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
										}>;
									};
								}>;
							};
						};
						const parts = parsed.response?.candidates?.[0]?.content?.parts ?? [];
						for (const part of parts) {
							if (part.text && !part.thought) {
								replyText += part.text;
								this.emit("text", part.text);
							}
							if (part.functionCall) {
								functionCalls.push({
									id: part.functionCall.id ?? `fc-${Date.now()}-${functionCalls.length}`,
									name: part.functionCall.name,
									args: part.functionCall.args ?? {},
								});
								thoughtSignatures.push(part.thoughtSignature);
							}
						}
					} catch {}
				}
			}
		} finally {
			reader.releaseLock();
		}

		return { replyText: replyText.trim(), functionCalls, thoughtSignatures };
	}
}
