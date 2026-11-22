/**
 * Google Gemini Multimodal Live API (BidiGenerateContent) WebSocket Wire Types.
 *
 * Models the bidirectional WebSocket streaming protocol used for low-latency
 * audio, vision, and tool interaction:
 *   wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent
 */

import type { Content, FunctionCallPart, FunctionResponsePart, ToolDeclaration } from "./google-types";

// ==========================================
// Setup & Configuration Types
// ==========================================

export type LiveVoiceName =
	| "Puck"
	| "Charon"
	| "Kore"
	| "Fenrir"
	| "Aoede"
	| "Leda"
	| "Orpheus"
	| "Zephyr";

export interface SpeechConfig {
	voiceConfig?: {
		prebuiltVoiceConfig?: {
			voiceName?: LiveVoiceName | string;
		};
	};
}

export interface LiveGenerationConfig {
	responseModalities?: Array<"TEXT" | "AUDIO" | "IMAGE">;
	speechConfig?: SpeechConfig;
	temperature?: number;
	topP?: number;
	topK?: number;
	maxOutputTokens?: number;
	candidateCount?: number;
}

export interface AutomaticActivityDetectionConfig {
	disabled?: boolean;
	startOfSpeechSensitivity?: "START_SENSITIVITY_UNSPECIFIED" | "START_SENSITIVITY_HIGH" | "START_SENSITIVITY_LOW";
	endOfSpeechSensitivity?: "END_SENSITIVITY_UNSPECIFIED" | "END_SENSITIVITY_HIGH" | "END_SENSITIVITY_LOW";
	prefixPaddingMs?: number;
	silenceDurationMs?: number;
}

export interface RealtimeInputConfig {
	automaticActivityDetection?: AutomaticActivityDetectionConfig;
}

export interface BidiSetupConfig {
	model: string;
	generationConfig?: LiveGenerationConfig;
	systemInstruction?: Content | { role?: string; parts: { text: string }[] };
	tools?: ToolDeclaration[];
	inputAudioTranscription?: Record<string, unknown>;
	outputAudioTranscription?: Record<string, unknown>;
	/** Server-side VAD sensitivity and silence tuning. */
	realtimeInputConfig?: RealtimeInputConfig;
	/** Enable session resumption so long Live sessions can reconnect seamlessly. */
	sessionResumption?: { handle?: string };
}

export interface BidiSetupMessage {
	setup: BidiSetupConfig;
}

// ==========================================
// Real-time Input Types (Client -> Server)
// ==========================================

export interface RealtimeMediaChunk {
	mimeType: "image/jpeg" | "image/webp" | "image/png" | "audio/pcm;rate=16000" | string;
	/** Base64-encoded binary payload */
	data: string;
}

export interface BidiRealtimeInputMessage {
	realtimeInput: {
		mediaChunks?: RealtimeMediaChunk[];
		audio?: RealtimeMediaChunk;
		video?: RealtimeMediaChunk;
		text?: string;
	};
}

export interface BidiClientContentMessage {
	clientContent: {
		turns: Content[];
		turnComplete?: boolean;
	};
}

export interface BidiToolResponseMessage {
	toolResponse: {
		functionResponses: FunctionResponsePart[];
	};
}

/** Union of all messages sent from client to server */
export type BidiClientMessage =
	| BidiSetupMessage
	| BidiRealtimeInputMessage
	| BidiClientContentMessage
	| BidiToolResponseMessage;

// ==========================================
// Server Response Types (Server -> Client)
// ==========================================

export interface BidiSetupCompleteMessage {
	setupComplete: Record<string, unknown>;
}

export interface BidiTranscription {
	text?: string;
}

export interface BidiServerContentMessage {
	serverContent: {
		modelTurn?: {
			parts: Array<{
				text?: string;
				thought?: boolean;
				inlineData?: {
					mimeType: string;
					data: string; // Base64 PCM audio or image
				};
			}>;
		};
		inputTranscription?: BidiTranscription;
		outputTranscription?: BidiTranscription;
		turnComplete?: boolean;
		interrupted?: boolean;
	};
}

export interface BidiToolCallMessage {
	toolCall: {
		functionCalls: FunctionCallPart[];
	};
}

export interface BidiToolCallCancellationMessage {
	toolCallCancellation: {
		ids: string[];
	};
}

export interface BidiSessionResumptionUpdateMessage {
	sessionResumptionUpdate: {
		newHandle?: string;
		resumable?: boolean;
	};
}

export interface BidiGoAwayMessage {
	goAway: {
		timeLeft?: string;
	};
}

/** Union of all messages sent from server to client */
export type BidiServerMessage =
	| BidiSetupCompleteMessage
	| BidiServerContentMessage
	| BidiToolCallMessage
	| BidiToolCallCancellationMessage
	| BidiSessionResumptionUpdateMessage
	| BidiGoAwayMessage;
