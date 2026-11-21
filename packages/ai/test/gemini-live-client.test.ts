import { describe, expect, it } from "bun:test";
import {
	DEFAULT_GEMINI_LIVE_HOST,
	DEFAULT_GEMINI_LIVE_MODEL,
	GeminiLiveClient,
	type GeminiLiveWebSocketLike,
} from "../src/providers/gemini-live-client";

class MockWebSocket implements GeminiLiveWebSocketLike {
	onopen: ((event?: unknown) => void) | null = null;
	onerror: ((event: unknown) => void) | null = null;
	onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	sent: string[] = [];
	closed = false;

	send(data: string): void {
		this.sent.push(data);
	}

	close(): void {
		this.closed = true;
		this.onclose?.({ code: 1000, reason: "closed" });
	}

	emitOpen(): void {
		this.onopen?.();
	}

	emitMessage(obj: unknown): void {
		this.onmessage?.({ data: JSON.stringify(obj) });
	}
}

describe("GeminiLiveClient", () => {
	it("connects with API key query param and sends v1beta setup with audio transcriptions", async () => {
		let capturedUrl = "";
		let capturedOpts: unknown;
		const mockWs = new MockWebSocket();

		const client = new GeminiLiveClient({
			apiKey: "AIza-test-key",
			webSocketFactory: (url, opts) => {
				capturedUrl = url;
				capturedOpts = opts;
				queueMicrotask(() => mockWs.emitOpen());
				return mockWs;
			},
		});

		await client.connect();

		expect(capturedUrl).toBe(`${DEFAULT_GEMINI_LIVE_HOST}?key=AIza-test-key`);
		expect(capturedOpts).toBeUndefined();
		expect(mockWs.sent.length).toBe(1);

		const setup = JSON.parse(mockWs.sent[0]!);
		expect(setup.setup.model).toBe(`models/${DEFAULT_GEMINI_LIVE_MODEL}`);
		expect(setup.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
		expect(setup.setup.inputAudioTranscription).toEqual({});
		expect(setup.setup.outputAudioTranscription).toEqual({});
	});

	it("supports OAuth Bearer header when accessToken is provided without apiKey", async () => {
		let capturedUrl = "";
		let capturedOpts: { headers?: Record<string, string> } | undefined;
		const mockWs = new MockWebSocket();

		const client = new GeminiLiveClient({
			accessToken: "ya29.test-oauth-token",
			webSocketFactory: (url, opts) => {
				capturedUrl = url;
				capturedOpts = opts;
				queueMicrotask(() => mockWs.emitOpen());
				return mockWs;
			},
		});

		await client.connect();

		expect(capturedUrl).toBe(DEFAULT_GEMINI_LIVE_HOST);
		expect(capturedOpts?.headers?.Authorization).toBe("Bearer ya29.test-oauth-token");
	});

	it("sends audio, video, text, and toolResponse messages and emits inbound events", async () => {
		const mockWs = new MockWebSocket();
		const client = new GeminiLiveClient({
			apiKey: "test-key",
			webSocketFactory: () => {
				queueMicrotask(() => mockWs.emitOpen());
				return mockWs;
			},
		});

		const events: Record<string, unknown[]> = {
			setupComplete: [],
			audio: [],
			text: [],
			inputTranscript: [],
			outputTranscript: [],
			interrupted: [],
			toolCall: [],
			toolCallCancellation: [],
		};
		for (const key of Object.keys(events)) {
			client.on(key, payload => events[key]!.push(payload));
		}

		await client.connect();

		client.sendRealtimeAudio("AAAA");
		client.sendRealtimeVideo("BBBB");
		client.sendClientText("hello");
		client.sendToolResponse([{ id: "call-1", name: "desktop_control", response: { ok: true } }]);

		expect(JSON.parse(mockWs.sent[1]!)).toEqual({
			realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAAA" } },
		});
		expect(JSON.parse(mockWs.sent[2]!)).toEqual({
			realtimeInput: { video: { mimeType: "image/jpeg", data: "BBBB" } },
		});
		expect(JSON.parse(mockWs.sent[3]!)).toEqual({
			clientContent: { turns: [{ role: "user", parts: [{ text: "hello" }] }], turnComplete: true },
		});
		expect(JSON.parse(mockWs.sent[4]!)).toEqual({
			toolResponse: { functionResponses: [{ id: "call-1", name: "desktop_control", response: { ok: true } }] },
		});

		mockWs.emitMessage({ setupComplete: {} });
		mockWs.emitMessage({
			serverContent: {
				inputTranscription: { text: "can you see my screen" },
				outputTranscription: { text: "Yes, I see your editor." },
				modelTurn: {
					parts: [
						{ text: "Yes, I see your editor." },
						{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "PCM24" } },
					],
				},
			},
		});
		mockWs.emitMessage({ serverContent: { interrupted: true } });
		mockWs.emitMessage({ toolCall: { functionCalls: [{ id: "c1", name: "desktop_control", args: { action: "screenshot" } }] } });
		mockWs.emitMessage({ toolCallCancellation: { ids: ["c1"] } });

		await Bun.sleep(10);

		expect(client.ready).toBe(true);
		expect(events.setupComplete.length).toBe(1);
		expect(events.inputTranscript).toEqual(["can you see my screen"]);
		expect(events.outputTranscript).toEqual(["Yes, I see your editor."]);
		expect(events.text).toEqual(["Yes, I see your editor."]);
		expect(events.audio).toEqual(["PCM24"]);
		expect(events.interrupted.length).toBe(1);
		expect(events.toolCall.length).toBe(1);
		expect(events.toolCallCancellation).toEqual([["c1"]]);
	});
});
