import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderFallbackRouter } from "../src/config/provider-fallback";
import { UnifiedThreadBridge } from "../src/connectors/unified-thread";
import { ProactivityDispatcher } from "../src/cron/proactivity-dispatcher";
import { ProactivityObserver } from "../src/cron/proactivity-observer";
import { buildOwnerMemoryPromptSection, curateOwnerMessage } from "../src/memory/auto-curator";
import { OwnerMemoryCurator } from "../src/memory/owner-curator";
import { TrustGate } from "../src/security/trust-gate";
import { TrustRulesStore } from "../src/security/trust-rules-store";
import { ZeroLlmVault } from "../src/security/vault";
import { executeVaultBrowserSignIn } from "../src/security/vault-browser";
import {
	handleAccountCommand,
	handleTrustCommand,
	handleVaultCommand,
	handleWatchCommand,
} from "../src/slash-commands/helpers/nod-commands";

describe("Nod Phase 2 Aery Features (all 8 enhancements)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-nod-phase2-"));
	});

	afterEach(() => {
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("1. /account lists and removes a single account without wiping sibling accounts", () => {
		const dbPath = path.join(tempDir, "agent.db");
		const db = new Database(dbPath);
		db.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				disabled_cause TEXT,
				identity_key TEXT
			);
			INSERT INTO auth_credentials VALUES (1, 'google-antigravity', 'oauth', NULL, 'email:free@gmail.com');
			INSERT INTO auth_credentials VALUES (2, 'google-antigravity', 'oauth', NULL, 'email:pro@gmail.com');
		`);
		db.close();

		const listOut = handleAccountCommand("list", dbPath);
		expect(listOut).toContain("#1");
		expect(listOut).toContain("email:free@gmail.com");
		expect(listOut).toContain("email:pro@gmail.com");

		const rmOut = handleAccountCommand("remove 1", dbPath);
		expect(rmOut).toContain("Removed account #1");

		const afterOut = handleAccountCommand("list google-antigravity", dbPath);
		expect(afterOut).not.toContain("email:free@gmail.com");
		expect(afterOut).toContain("email:pro@gmail.com");
	});

	test("2. /vault command and Browser sign_in autofill inject secrets without returning them", async () => {
		const vaultPath = path.join(tempDir, "vault.db");
		const addOut = handleVaultCommand(
			"add-login Github https://github.com/login octocat supersecret99 JBSWY3DPEHPK3PXP",
			vaultPath,
		);
		expect(addOut).toContain("Saved login");
		expect(addOut).not.toContain("supersecret99");
		expect(addOut).not.toContain("JBSWY3DPEHPK3PXP");

		const idMatch = /\[id=([^\]]+)\]/.exec(addOut);
		expect(idMatch).not.toBeNull();
		const entryId = idMatch![1]!;

		const vault = new ZeroLlmVault(vaultPath);
		try {
			let capturedPassword = "";
			let capturedTotp = "";
			const signInRes = await executeVaultBrowserSignIn(
				vault,
				{
					currentUrl: "https://github.com/session",
					fillFields: async fields => {
						capturedPassword = fields.password;
						capturedTotp = fields.totpCode ?? "";
						return { filledUsername: true, filledPassword: true, filledTotp: true, submitted: true };
					},
				},
				{ entryId },
			);
			expect(signInRes.ok).toBe(true);
			expect(signInRes.filledPassword).toBe(true);
			expect(signInRes.filledTotp).toBe(true);
			expect(capturedPassword).toBe("supersecret99");
			expect(capturedTotp).toMatch(/^\d{6}$/);
			expect(JSON.stringify(signInRes)).not.toContain("supersecret99");
		} finally {
			vault.close();
		}
	});

	test("3. Auto owner-memory curation extracts owner preferences and renders prompt section", () => {
		const memPath = path.join(tempDir, "owner-memory.json");
		const curator = new OwnerMemoryCurator(memPath);

		const saved = curateOwnerMessage(curator, "I prefer concise TypeScript examples with Bun tests.", "msg-1");
		expect(saved.length).toBe(1);
		expect(saved[0]!.area).toBe("preferences");

		const promptBlock = buildOwnerMemoryPromptSection(memPath);
		expect(promptBlock).toContain("<owner_memory>");
		expect(promptBlock).toContain("concise TypeScript examples with Bun tests");
	});

	test("4. /trust persistent standing rules hydrate TrustGate", () => {
		const rulesPath = path.join(tempDir, "trust-rules.json");
		const added = handleTrustCommand("add forbid ^git_force_push$ Never force push", rulesPath);
		expect(added).toContain("FORBID");

		const store = new TrustRulesStore(rulesPath);
		const gate = new TrustGate({ rules: store.toStandingRules() });
		const decision = gate.evaluate({ action: "git_force_push", args: {}, origin: "user", isReadOnly: false });
		expect(decision.allowed).toBe(false);
		if (!decision.allowed) expect(decision.reason).toBe("standing_rule_forbid");
	});

	test("5. /watch and ProactivityDispatcher notify sinks ONLY on content change", async () => {
		const obsPath = path.join(tempDir, "observer.db");
		expect(handleWatchCommand("add eth-price ETH Price Watch", obsPath)).toContain("Registered");

		const observer = new ProactivityObserver(obsPath);
		try {
			const alerts: string[] = [];
			const dispatcher = new ProactivityDispatcher(observer, [
				{ name: "telegram", send: msg => { alerts.push(msg); } },
			]);

			const r1 = await dispatcher.checkAndNotify("eth-price", "$3,000");
			expect(r1.notified).toBe(0);
			const r2 = await dispatcher.checkAndNotify("eth-price", "$3,000");
			expect(r2.notified).toBe(0);
			const r3 = await dispatcher.checkAndNotify("eth-price", "$3,450");
			expect(r3.notified).toBe(1);
			expect(alerts[0]).toContain("$3,450");
		} finally {
			observer.close();
		}
	});

	test("6. UnifiedThreadBridge fans out cross-channel messages without echoing back to sender", async () => {
		const bridge = new UnifiedThreadBridge(path.join(tempDir, "unified.db"));
		try {
			const tuiInbox: string[] = [];
			const telegramInbox: string[] = [];
			bridge.subscribe("tui", msg => { tuiInbox.push(msg.content); });
			bridge.subscribe("telegram", msg => { telegramInbox.push(msg.content); });

			await bridge.publish({ channel: "tui", role: "owner", content: "Started deploy from terminal" });
			expect(tuiInbox.length).toBe(0);
			expect(telegramInbox).toEqual(["Started deploy from terminal"]);

			await bridge.publish({ channel: "telegram", role: "owner", content: "Approved from phone" });
			expect(tuiInbox).toEqual(["Approved from phone"]);
			expect(bridge.getRecent().length).toBe(2);
		} finally {
			bridge.close();
		}
	});

	test("7. ProviderFallbackRouter routes by tier and fails over across providers on 429 cooldown", () => {
		const router = new ProviderFallbackRouter([
			{ provider: "google-antigravity", modelId: "gemini-4-neon-high", tier: "pro" },
			{ provider: "openai-codex", modelId: "gpt-5.4", tier: "pro" },
			{ provider: "google-antigravity", modelId: "gemini-3.8-flash-high", tier: "fast" },
		]);

		const t0 = 1_000_000;
		expect(router.select("pro", t0)?.modelId).toBe("gemini-4-neon-high");
		expect(router.select("fast", t0)?.modelId).toBe("gemini-3.8-flash-high");

		router.markRateLimited("google-antigravity", "gemini-4-neon-high", 60_000, t0);
		expect(router.select("pro", t0 + 5_000)?.provider).toBe("openai-codex");
		expect(router.select("pro", t0 + 61_000)?.modelId).toBe("gemini-4-neon-high");
	});
});
