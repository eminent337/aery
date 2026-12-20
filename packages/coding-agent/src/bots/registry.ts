/**
 * Bot Registry & Declarative BOT.md Loader.
 *
 * Discovers built-in flagship bots and user bots under `~/.aery/bots/<handle>/BOT.md`.
 * User definitions override built-ins with the same handle.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseFrontmatter } from "@aryee337/aery-utils";
import { BUILTIN_BOT_MARKDOWNS } from "./builtins";
import { BotStateStore } from "./state-store";
import type { BotChannel, BotCommandDef, BotDefinition, BotSafetyMode } from "./types";

const HANDLE_RE = /^[a-z][a-z0-9_-]{1,31}$/;
const DEFAULT_CHANNELS: BotChannel[] = ["tui", "telegram", "slack", "whatsapp", "web"];
const VALID_CHANNELS = new Set<BotChannel>(["tui", "telegram", "slack", "whatsapp", "web", "cron"]);
const VALID_SAFETY = new Set<BotSafetyMode>(["read-only", "draft-only", "auto"]);

export function defaultBotsDir(): string {
	return path.join(os.homedir(), ".aery", "bots");
}

export function normalizeBotHandle(raw: string): string {
	const cleaned = raw.trim().replace(/^@+/, "").toLowerCase();
	if (!HANDLE_RE.test(cleaned)) {
		throw new Error(
			`Invalid bot handle "${raw}". Use 2-32 lowercase letters, digits, '-' or '_' starting with a letter.`,
		);
	}
	return cleaned;
}

function asStringArray(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value.map(item => String(item).trim()).filter(Boolean);
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map(item => item.trim())
			.filter(Boolean);
	}
	return [];
}

function parseCommands(value: unknown): BotCommandDef[] {
	if (!Array.isArray(value)) return [];
	const out: BotCommandDef[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		const name = typeof rec.name === "string" ? rec.name.trim().replace(/^\//, "") : "";
		if (!name) continue;
		out.push({
			name,
			description: typeof rec.description === "string" ? rec.description.trim() : "",
			...(typeof rec.usage === "string" && rec.usage.trim() ? { usage: rec.usage.trim() } : {}),
		});
	}
	return out;
}

function parsePositiveInt(value: unknown, fallback: number): number {
	const num = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
	return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

export function parseBotMarkdown(
	filePath: string,
	content: string,
	source: "builtin" | "user",
	fallbackHandle?: string,
): BotDefinition {
	const { frontmatter, body } = parseFrontmatter(content, { location: filePath, level: "warn" });
	const rawHandle =
		(typeof frontmatter.handle === "string" && frontmatter.handle) ||
		fallbackHandle ||
		(typeof frontmatter.name === "string" && frontmatter.name) ||
		path.basename(path.dirname(filePath));
	const handle = normalizeBotHandle(rawHandle);
	const name =
		typeof frontmatter.name === "string" && frontmatter.name.trim()
			? frontmatter.name.trim()
			: handle.charAt(0).toUpperCase() + handle.slice(1);
	const description =
		typeof frontmatter.description === "string" ? frontmatter.description.trim() : `${name} persistent Aery bot`;
	const rawSafety = typeof frontmatter.safety === "string" ? frontmatter.safety.trim().toLowerCase() : "draft-only";
	const safety: BotSafetyMode = VALID_SAFETY.has(rawSafety as BotSafetyMode)
		? (rawSafety as BotSafetyMode)
		: "draft-only";

	const parsedChannels = asStringArray(frontmatter.channels)
		.map(c => c.toLowerCase())
		.filter((c): c is BotChannel => VALID_CHANNELS.has(c as BotChannel));
	const channels = parsedChannels.length > 0 ? parsedChannels : [...DEFAULT_CHANNELS];

	const tools = asStringArray(frontmatter.tools);
	const skills = asStringArray(frontmatter.skills);
	const model = typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined;
	const schedule =
		typeof frontmatter.schedule === "string" && frontmatter.schedule.trim()
			? frontmatter.schedule.trim()
			: undefined;
	const watchUrlRaw = frontmatter.watchUrl ?? frontmatter.watch_url;
	const watchUrl = typeof watchUrlRaw === "string" && watchUrlRaw.trim() ? watchUrlRaw.trim() : undefined;

	const dailyTokenBudget = parsePositiveInt(
		frontmatter.dailyTokenBudget ?? frontmatter.daily_token_budget,
		100_000,
	);
	const dailyCallLimit = parsePositiveInt(
		frontmatter.dailyCallLimit ?? frontmatter.daily_call_limit,
		50,
	);

	return {
		id: `bot:${handle}`,
		handle,
		name,
		description,
		model,
		tools,
		skills,
		safety,
		channels,
		schedule,
		watchUrl,
		dailyTokenBudget,
		dailyCallLimit,
		commands: parseCommands(frontmatter.commands),
		systemPrompt: body.trim(),
		source,
		filePath,
	};
}

export class BotRegistry {
	readonly botsDir: string;
	readonly #bots = new Map<string, BotDefinition>();
	readonly #stores = new Map<string, BotStateStore>();

	constructor(options?: { botsDir?: string }) {
		this.botsDir = options?.botsDir ?? defaultBotsDir();
		this.reload();
	}

	reload(): void {
		this.#bots.clear();

		// 1. Load built-in bots first.
		for (const builtin of BUILTIN_BOT_MARKDOWNS) {
			const def = parseBotMarkdown(`builtin:${builtin.handle}/BOT.md`, builtin.content, "builtin", builtin.handle);
			this.#bots.set(def.handle, def);
		}

		// 2. Discover user bots under `<botsDir>/*/BOT.md` (override built-ins by handle).
		if (fs.existsSync(this.botsDir)) {
			let entries: fs.Dirent[] = [];
			try {
				entries = fs.readdirSync(this.botsDir, { withFileTypes: true });
			} catch {
				entries = [];
			}
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const botFile = path.join(this.botsDir, entry.name, "BOT.md");
				if (!fs.existsSync(botFile)) continue;
				try {
					const content = fs.readFileSync(botFile, "utf8");
					const def = parseBotMarkdown(botFile, content, "user", entry.name);
					this.#bots.set(def.handle, def);
				} catch {
					// Skip malformed user BOT.md without breaking other bots.
				}
			}
		}
	}

	list(): BotDefinition[] {
		return Array.from(this.#bots.values()).sort((a, b) => a.handle.localeCompare(b.handle));
	}

	get(handle: string): BotDefinition | undefined {
		const cleaned = handle.trim().replace(/^@+/, "").toLowerCase();
		if (!cleaned) return undefined;
		return this.#bots.get(cleaned);
	}

	has(handle: string): boolean {
		return Boolean(this.get(handle));
	}

	getStore(handle: string): BotStateStore {
		const normalized = normalizeBotHandle(handle);
		let store = this.#stores.get(normalized);
		if (!store) {
			const dbPath = path.join(this.botsDir, normalized, "state.db");
			store = new BotStateStore(normalized, dbPath);
			this.#stores.set(normalized, store);
		}
		return store;
	}

	createUserBot(input: {
		handle: string;
		name?: string;
		description?: string;
		safety?: BotSafetyMode;
		tools?: string[];
		skills?: string[];
		channels?: BotChannel[];
		schedule?: string;
		watchUrl?: string;
		dailyTokenBudget?: number;
		dailyCallLimit?: number;
		systemPrompt?: string;
	}): BotDefinition {
		const handle = normalizeBotHandle(input.handle);
		const name = input.name?.trim() || handle.charAt(0).toUpperCase() + handle.slice(1);
		const description = input.description?.trim() || `${name} persistent Aery bot`;
		const safety: BotSafetyMode = input.safety && VALID_SAFETY.has(input.safety) ? input.safety : "draft-only";
		const tools = input.tools && input.tools.length > 0 ? input.tools : ["read", "search", "bot"];
		const channels = input.channels && input.channels.length > 0 ? input.channels : DEFAULT_CHANNELS;
		const dailyTokenBudget = input.dailyTokenBudget ?? 100_000;
		const dailyCallLimit = input.dailyCallLimit ?? 50;

		const lines = [
			"---",
			`name: ${name}`,
			`handle: ${handle}`,
			`description: ${description}`,
			`safety: ${safety}`,
			"tools:",
			...tools.map(t => `  - ${t}`),
			...(input.skills && input.skills.length > 0 ? ["skills:", ...input.skills.map(s => `  - ${s}`)] : []),
			"channels:",
			...channels.map(c => `  - ${c}`),
			...(input.schedule ? [`schedule: "${input.schedule}"`] : []),
			...(input.watchUrl ? [`watchUrl: "${input.watchUrl}"`] : []),
			`dailyTokenBudget: ${dailyTokenBudget}`,
			`dailyCallLimit: ${dailyCallLimit}`,
			"commands:",
			"  - name: status",
			"    description: Show bot status, budget, and pending approvals",
			"  - name: memory",
			"    description: View or update saved bot memory",
			"  - name: history",
			"    description: Show recent bot messages",
			"  - name: clear",
			"    description: Clear bot conversation history",
			"  - name: pause",
			"    description: Pause this bot",
			"  - name: resume",
			"    description: Resume this bot",
			"---",
			input.systemPrompt?.trim() ||
				`You are **@${handle}**, a persistent Aery specialist bot.\n\nStay focused on: ${description}\nUse \`bot(action="remember", handle="${handle}", ...)\` to persist durable facts and \`bot(action="queue_approval", handle="${handle}", ...)\` before any irreversible or external action.`,
			"",
		];

		const botDir = path.join(this.botsDir, handle);
		fs.mkdirSync(botDir, { recursive: true });
		const botFile = path.join(botDir, "BOT.md");
		fs.writeFileSync(botFile, lines.join("\n"), "utf8");
		this.reload();
		return this.get(handle)!;
	}

	deleteUserBot(handle: string): boolean {
		const normalized = normalizeBotHandle(handle);
		const botFile = path.join(this.botsDir, normalized, "BOT.md");
		if (!fs.existsSync(botFile)) return false;
		fs.unlinkSync(botFile);
		this.reload();
		return true;
	}

	closeAll(): void {
		for (const store of this.#stores.values()) {
			store.close();
		}
		this.#stores.clear();
	}
}

let globalBotRegistryInstance: BotRegistry | undefined;

export function getGlobalBotRegistry(): BotRegistry {
	if (!globalBotRegistryInstance) {
		globalBotRegistryInstance = new BotRegistry();
	}
	return globalBotRegistryInstance;
}

export function resetGlobalBotRegistryForTests(botsDir?: string): BotRegistry {
	globalBotRegistryInstance?.closeAll();
	globalBotRegistryInstance = botsDir ? new BotRegistry({ botsDir }) : undefined;
	return globalBotRegistryInstance ?? getGlobalBotRegistry();
}
