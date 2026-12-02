import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@aryee337/aery/session/auth-storage";
import type { UsageProvider } from "@aryee337/aery-ai";
import * as oauth from "@aryee337/aery-ai/utils/oauth";
import type { OAuthCredentials } from "@aryee337/aery-ai/utils/oauth/types";
import { Snowflake } from "@aryee337/aery-utils";

describe("AuthStorage account rotation", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let usageExhausted = false;

	const usageProvider: UsageProvider = {
		id: "openai-codex",
		async fetchUsage(params) {
			const accountId = params.credential.accountId ?? "unknown";
			return {
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: `requests-${accountId}`,
						label: "Requests",
						scope: { provider: "openai-codex", accountId },
						amount: { unit: "requests", used: usageExhausted ? 100 : 10, limit: 100 },
						status: usageExhausted ? "exhausted" : "ok",
					},
				],
			};
		},
	};

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `aery-test-auth-rotation-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		usageExhausted = false;

		authStorage = await AuthStorage.create(path.join(tempDir, "testauth.db"), {
			usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
		});

		// Stub the refresh path so AuthStorage doesn't hit a real OAuth endpoint
		// when the credential lands inside the 60s skew. Returning the credential
		// unchanged preserves the test's deterministic accountId routing.
		vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			return credential;
		});
		vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"] as OAuthCredentials | undefined;
			if (!credential) return null;
			return {
				apiKey: `api-${credential.accountId ?? "unknown"}`,
				newCredentials: credential,
			};
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true });
		}
	});

	test("returns a fallback key when every OAuth account is usage-limited", async () => {
		await authStorage.set("openai-codex", [
			{
				type: "oauth",
				access: "access-1",
				refresh: "refresh-1",
				expires: Date.now() + 60_000,
				accountId: "acct-1",
			},
			{
				type: "oauth",
				access: "access-2",
				refresh: "refresh-2",
				expires: Date.now() + 60_000,
				accountId: "acct-2",
			},
		]);

		const sessionId = "issue-55-session";
		const firstKey = await authStorage.getApiKey("openai-codex", sessionId);
		expect(firstKey).toMatch(/^api-acct-/);

		usageExhausted = true;
		const switched = await authStorage.markUsageLimitReached("openai-codex", sessionId);
		expect(switched).toBe(true);

		const exhaustedFallbackKey = await authStorage.getApiKey("openai-codex", sessionId);
		expect(exhaustedFallbackKey).toMatch(/^api-acct-/);
	});

	test("disableSessionCredential permanently excludes the failed account across restarts", async () => {
		const dbPath = path.join(tempDir, "testauth.db");
		await authStorage.set("openai-codex", [
			{
				type: "oauth",
				access: "access-1",
				refresh: "refresh-1",
				expires: Date.now() + 60_000,
				accountId: "acct-bad",
			},
			{
				type: "oauth",
				access: "access-2",
				refresh: "refresh-2",
				expires: Date.now() + 60_000,
				accountId: "acct-good",
			},
		]);

		const sessionId = "disable-session-test";
		const firstKey = await authStorage.getApiKey("openai-codex", sessionId);
		expect(firstKey).toBe("api-acct-bad");

		const switched = authStorage.disableSessionCredential(
			"openai-codex",
			sessionId,
			"403: This service has been disabled in this account",
		);
		expect(switched).toBe(true);

		const secondKey = await authStorage.getApiKey("openai-codex", sessionId);
		expect(secondKey).toBe("api-acct-good");

		// Reopen AuthStorage from the same SQLite DB (simulates full Aery restart)
		authStorage.close();
		authStorage = await AuthStorage.create(dbPath, {
			usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
		});
		await authStorage.reload();
		const afterRestartKey = await authStorage.getApiKey("openai-codex", "fresh-session");
		expect(afterRestartKey).toBe("api-acct-good");
		const remaining = authStorage.getAll()["openai-codex"];
		expect(Array.isArray(remaining) ? remaining : [remaining]).toHaveLength(1);
	});
});
