import { describe, expect, test } from "bun:test";
import {
	isDeadFallbackErrorMessage,
	isDisqualifiedFallbackModel,
	ProviderFallbackRouter,
	scoreFallbackModelQuality,
} from "../src/config/provider-fallback";
import { Settings } from "../src/config/settings";
import { handleFallbackCommand } from "../src/slash-commands/handlers/fallback";

describe("Smart Model Fallback Quality Filtering, Ranking, Dead-Model Blacklist & /fallback", () => {
	test("disqualifies tiny, deprecated, non-chat, and low-tier models on pro fallback", () => {
		expect(isDisqualifiedFallbackModel("text-embedding-3-large")).toBe(true);
		expect(isDisqualifiedFallbackModel("whisper-1")).toBe(true);
		expect(isDisqualifiedFallbackModel("llama-3.1-8b-instant")).toBe(true);
		expect(isDisqualifiedFallbackModel("gpt-3.5-turbo")).toBe(true);
		expect(isDisqualifiedFallbackModel("qwen-2.5-3b")).toBe(true);
		expect(isDisqualifiedFallbackModel("some-model", 8_192)).toBe(true);
		expect(isDisqualifiedFallbackModel("gemini-2.0-flash-lite", 1_000_000, "pro")).toBe(true);
		expect(isDisqualifiedFallbackModel("gpt-4o-mini", 128_000, "pro")).toBe(true);

		expect(isDisqualifiedFallbackModel("claude-sonnet-4-5", 200_000, "pro")).toBe(false);
		expect(isDisqualifiedFallbackModel("gemini-2.5-pro", 1_000_000, "pro")).toBe(false);
		expect(isDisqualifiedFallbackModel("deepseek-v3", 128_000, "pro")).toBe(false);
	});

	test("ranks user role models and flagship coding models ahead of weak/random registry models", () => {
		const router = new ProviderFallbackRouter([
			// Weak/random models first in registry order
			{ provider: "openrouter", modelId: "meta-llama/llama-3.1-8b:free", tier: "pro", contextWindow: 128_000 },
			{ provider: "openrouter", modelId: "random-tiny-model:free", tier: "pro", contextWindow: 64_000 },
			{ provider: "openai", modelId: "gpt-4o-mini", tier: "fast", contextWindow: 128_000 },
			// Strong flagship later in registry order
			{ provider: "anthropic", modelId: "claude-sonnet-4-5", tier: "pro", contextWindow: 200_000 },
			// User's configured role model
			{ provider: "google", modelId: "gemini-2.5-pro", tier: "pro", contextWindow: 1_000_000, isRoleModel: true },
		]);

		// Picks user's role model first
		expect(router.select("pro")?.modelId).toBe("gemini-2.5-pro");

		// If role model is rate-limited, picks flagship claude-sonnet-4-5 (NOT random/8b/mini!)
		router.markRateLimited("google", "gemini-2.5-pro", 60_000);
		expect(router.select("pro")?.modelId).toBe("claude-sonnet-4-5");
		expect(
			scoreFallbackModelQuality({ provider: "anthropic", modelId: "claude-sonnet-4-5", tier: "pro", contextWindow: 200_000 }, "pro"),
		).toBeGreaterThan(
			scoreFallbackModelQuality({ provider: "openrouter", modelId: "random-model:free", tier: "pro", contextWindow: 64_000 }, "pro"),
		);
	});

	test("permanently blacklists dead models for the session and detects dead error messages", () => {
		expect(isDeadFallbackErrorMessage("404 model_not_found: xyz")).toBe(true);
		expect(isDeadFallbackErrorMessage("403 Forbidden: unauthorized")).toBe(true);
		expect(isDeadFallbackErrorMessage("Model is deprecated")).toBe(true);
		expect(isDeadFallbackErrorMessage("429 Too Many Requests")).toBe(false);

		const router = new ProviderFallbackRouter([
			{ provider: "broken", modelId: "claude-sonnet-4-5", tier: "pro", contextWindow: 200_000 },
			{ provider: "good", modelId: "gemini-2.5-pro", tier: "pro", contextWindow: 1_000_000 },
		]);

		router.markDead("broken", "claude-sonnet-4-5");
		// Even far in the future, dead model is never selected again
		const farFuture = Date.now() + 24 * 60 * 60 * 1000;
		expect(router.select("pro", farFuture)?.provider).toBe("good");

		router.markDead("good", "gemini-2.5-pro");
		expect(router.select("pro", farFuture)).toBeUndefined();
	});

	test("/fallback command manages default fallback chain and strict mode", () => {
		const settings = Settings.isolated();
		expect(handleFallbackCommand("status", { settings })).toContain("Strict fallback only: OFF");

		const setMsg = handleFallbackCommand("set anthropic/claude-sonnet-4-5 google/gemini-2.5-pro", { settings });
		expect(setMsg).toContain("anthropic/claude-sonnet-4-5 -> google/gemini-2.5-pro");
		expect((settings.get("retry.fallbackChains") as Record<string, string[]>).default).toEqual([
			"anthropic/claude-sonnet-4-5",
			"google/gemini-2.5-pro",
		]);

		handleFallbackCommand("add openai/gpt-5", { settings });
		expect((settings.get("retry.fallbackChains") as Record<string, string[]>).default).toEqual([
			"anthropic/claude-sonnet-4-5",
			"google/gemini-2.5-pro",
			"openai/gpt-5",
		]);

		expect(handleFallbackCommand("strict on", { settings })).toContain("Strict fallback enabled");
		expect(settings.get("retry.strictFallbackOnly")).toBe(true);

		handleFallbackCommand("clear", { settings });
		expect((settings.get("retry.fallbackChains") as Record<string, string[]>).default).toBeUndefined();
	});
});
