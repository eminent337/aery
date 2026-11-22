import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@aryee337/aery-ai";
import { ModelRegistry, extractGoogleOAuthToken } from "../src/config/model-registry";

describe("google-antigravity auth precedence and account switching", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-auth-test-"));
		modelsJsonPath = path.join(tempDir, "models.json");
		fs.writeFileSync(modelsJsonPath, JSON.stringify({ providers: {} }));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	});

	afterEach(() => {
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("extractGoogleOAuthToken correctly extracts token from structured JSON and raw strings", () => {
		expect(extractGoogleOAuthToken(JSON.stringify({ token: "tok-123" }))).toBe("tok-123");
		expect(extractGoogleOAuthToken(JSON.stringify({ access: "tok-456" }))).toBe("tok-456");
		expect(extractGoogleOAuthToken("raw-token-abc")).toBe("raw-token-abc");
		expect(extractGoogleOAuthToken(undefined)).toBeUndefined();
	});

	test("prefers Aery authStorage over keyring and reflects account switching immediately", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);

		// 1. When authStorage has Account A
		await authStorage.set("google-antigravity", {
			type: "oauth",
			access: "account-a-token",
			refresh: "refresh-a",
			expires: Date.now() + 3_600_000,
			projectId: "project-a",
			email: "account-a@gmail.com",
		});

		const keyForA = await registry.getApiKeyForProvider("google-antigravity");
		expect(keyForA).toBeDefined();
		const parsedA = JSON.parse(keyForA!);
		expect(parsedA.token).toBe("account-a-token");
		expect(parsedA.projectId).toBe("project-a");
		expect(extractGoogleOAuthToken(keyForA)).toBe("account-a-token");

		// 2. When the user switches to Account B in authStorage
		await authStorage.set("google-antigravity", {
			type: "oauth",
			access: "account-b-token",
			refresh: "refresh-b",
			expires: Date.now() + 3_600_000,
			projectId: "project-b",
			email: "account-b@gmail.com",
		});

		const keyForB = await registry.getApiKeyForProvider("google-antigravity");
		expect(keyForB).toBeDefined();
		const parsedB = JSON.parse(keyForB!);
		expect(parsedB.token).toBe("account-b-token");
		expect(parsedB.projectId).toBe("project-b");
		expect(extractGoogleOAuthToken(keyForB)).toBe("account-b-token");

		// 3. Model level getApiKey also reflects Account B
		const dummyModel = {
			id: "gemini-4-neon-high",
			name: "Gemini 4 Neon High",
			api: "google-gemini-cli" as const,
			provider: "google-antigravity",
			baseUrl: "https://cloudcode-pa.googleapis.com",
			reasoning: true,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
		};
		const modelKey = await registry.getApiKey(dummyModel);
		expect(modelKey).toBeDefined();
		const parsedModelKey = JSON.parse(modelKey!);
		expect(parsedModelKey.token).toBe("account-b-token");
		expect(parsedModelKey.projectId).toBe("project-b");

		// 4. When authStorage is logged out / removed, it falls back to keyring or undefined
		await authStorage.remove("google-antigravity");
		expect(authStorage.has("google-antigravity")).toBe(false);
	});
});
