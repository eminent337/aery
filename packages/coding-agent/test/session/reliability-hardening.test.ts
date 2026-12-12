import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@aryee337/aery-ai";
import { createMockModel } from "@aryee337/aery-ai/providers/mock";
import { Agent } from "@aryee337/aery-core";
import { Snowflake } from "@aryee337/aery-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AgentSession, type AgentSessionEvent, isNonRetryableQuotaOrAccountError } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { loadEntriesFromFile, quarantineCorruptSessionFile, SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";

describe("Session auto-quarantine and retry fast-fail", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `aery-quarantine-test-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("quarantines 0-byte session files on load", async () => {
		const file = path.join(tempDir, "empty.jsonl");
		fs.writeFileSync(file, "");

		const entries = await loadEntriesFromFile(file);
		expect(entries).toEqual([]);
		expect(fs.existsSync(file)).toBe(false);

		const files = fs.readdirSync(tempDir);
		expect(files.some(name => name.startsWith("empty.jsonl.corrupt-"))).toBe(true);
	});

	it("quarantines session files containing only corrupt JSON lines or missing session header", async () => {
		const corruptJson = path.join(tempDir, "garbled.jsonl");
		fs.writeFileSync(corruptJson, "{truncated json\nmore garbage\n");
		expect(await loadEntriesFromFile(corruptJson)).toEqual([]);
		expect(fs.existsSync(corruptJson)).toBe(false);

		const badHeader = path.join(tempDir, "bad-header.jsonl");
		fs.writeFileSync(badHeader, '{"type":"not-session","id":"1"}\n');
		expect(await loadEntriesFromFile(badHeader)).toEqual([]);
		expect(fs.existsSync(badHeader)).toBe(false);

		const files = fs.readdirSync(tempDir);
		expect(files.some(name => name.startsWith("garbled.jsonl.corrupt-"))).toBe(true);
		expect(files.some(name => name.startsWith("bad-header.jsonl.corrupt-"))).toBe(true);
	});

	it("leaves valid session files untouched and skips quarantine for MemorySessionStorage", async () => {
		const validFile = path.join(tempDir, "valid.jsonl");
		fs.writeFileSync(
			validFile,
			'{"type":"session","id":"s1","timestamp":"2026-01-01T00:00:00Z","cwd":"/tmp"}\n' +
				'{"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":"hello","timestamp":1}}\n',
		);

		const entries = await loadEntriesFromFile(validFile);
		expect(entries).toHaveLength(2);
		expect(fs.existsSync(validFile)).toBe(true);

		const mem = new MemorySessionStorage();
		await mem.writeText("/mem-empty.jsonl", "");
		expect(await loadEntriesFromFile("/mem-empty.jsonl", mem)).toEqual([]);
		expect(mem.existsSync("/mem-empty.jsonl")).toBe(true);
	});

	it("quarantineCorruptSessionFile returns null cleanly when source does not exist", () => {
		expect(quarantineCorruptSessionFile(path.join(tempDir, "missing.jsonl"), "test")).toBeNull();
	});

	it("detects non-retryable quota, rolling limit, and hard 403 account errors", () => {
		expect(isNonRetryableQuotaOrAccountError("NON_RETRYABLE_QUOTA_EXCEEDED: hard limit")).toBe(true);
		expect(isNonRetryableQuotaOrAccountError("You have hit the 5-hour rolling limit on your plan")).toBe(true);
		expect(isNonRetryableQuotaOrAccountError("Cloud Code Assist API error (403): PERMISSION_DENIED")).toBe(true);
		expect(isNonRetryableQuotaOrAccountError("This service has been disabled in this account")).toBe(true);
		expect(isNonRetryableQuotaOrAccountError("HTTP 503 Service Unavailable - try again")).toBe(false);
		expect(isNonRetryableQuotaOrAccountError("ECONNRESET socket hang up")).toBe(false);
	});
});

describe("AgentSession fast-fail end-to-end on non-retryable quota/403 errors", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `aery-fastfail-e2e-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"));
		authStorage.setRuntimeApiKey("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	for (const errorText of [
		"Cloud Code Assist API error (403): PERMISSION_DENIED - This service has been disabled in this account",
		"NON_RETRYABLE_QUOTA_EXCEEDED: 5-hour rolling limit exhausted",
	]) {
		it(`fast-fails immediately without backoff sleep for: ${errorText.slice(0, 48)}`, async () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled Anthropic model");

			const mock = createMockModel({ handler: () => ({ throw: errorText }) });
			const requestedModels: string[] = [];
			const agent = new Agent({
				getApiKey: provider => `${provider}-test-key`,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (requestedModel, context, options) => {
					requestedModels.push(`${requestedModel.provider}/${requestedModel.id}`);
					return mock.stream(requestedModel, context, options);
				},
			});

			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": 3,
				"retry.baseDelayMs": 5000,
				"retry.maxDelayMs": 60000,
			});
			settings.setModelRole("default", `${model.provider}/${model.id}`);
			// Ensure zero fallback models exist in registry (true "no fallback credential or model" case)
			const origGetAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			modelRegistry.getAvailable = () => origGetAvailable().filter(m => m.provider === model.provider && m.id === model.id);

			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
			});

			const retryStartEvents: AgentSessionEvent[] = [];
			const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
			session.subscribe(ev => {
				if (ev.type === "auto_retry_start") retryStartEvents.push(ev);
				if (ev.type === "auto_retry_end") retryEndEvents.push(ev);
			});

			const t0 = Date.now();
			await session.prompt("Trigger non-retryable error");
			await session.waitForIdle();
			const elapsedMs = Date.now() - t0;

			expect(requestedModels).toHaveLength(1);
			expect(retryStartEvents).toHaveLength(0);
			expect(retryEndEvents).toHaveLength(1);
			expect(retryEndEvents[0]?.success).toBe(false);
			expect(retryEndEvents[0]?.finalError).toContain("Non-retryable quota/account error");
			expect(elapsedMs).toBeLessThan(1500);
			expect(session.isRetrying).toBe(false);
		});
	}
});
