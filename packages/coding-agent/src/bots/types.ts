/**
 * Types for Aery's persistent GrokBot-inspired Bot layer.
 *
 * Bots are thin declarative specialists (BOT.md + isolated SQLite state)
 * that run directly on top of Aery's existing agent loop, channels, and cron.
 */

export type BotSafetyMode = "read-only" | "draft-only" | "auto";

export type BotChannel = "tui" | "telegram" | "slack" | "whatsapp" | "web" | "cron";

export interface BotCommandDef {
	name: string;
	description: string;
	usage?: string;
}

export interface BotDefinition {
	id: string;
	/** Normalized lowercase handle without leading `@`. */
	handle: string;
	name: string;
	description: string;
	model?: string;
	tools: string[];
	skills: string[];
	safety: BotSafetyMode;
	channels: BotChannel[];
	schedule?: string;
	watchUrl?: string;
	dailyTokenBudget: number;
	dailyCallLimit: number;
	commands: BotCommandDef[];
	systemPrompt: string;
	source: "builtin" | "user";
	filePath: string;
}

export interface BotMessageRecord {
	id: string;
	channel: BotChannel;
	role: "user" | "assistant" | "system";
	content: string;
	createdAt: number;
}

export interface BotMemoryEntry {
	key: string;
	value: string;
	updatedAt: number;
}

export type BotApprovalStatus = "pending" | "approved" | "rejected" | "executed";

export interface BotApprovalRecord {
	id: string;
	botHandle: string;
	actionType: string;
	summary: string;
	payload: Record<string, unknown>;
	status: BotApprovalStatus;
	createdAt: number;
	resolvedAt: number | null;
}

export interface BotBudgetSnapshot {
	date: string;
	calls: number;
	tokens: number;
	dailyCallLimit: number;
	dailyTokenBudget: number;
	exceeded: boolean;
	reason?: string;
}

export type BotHandoffStatus = "pending" | "consumed" | "dismissed";

export interface BotHandoffRecord {
	id: string;
	fromBot: string;
	toBot: string;
	summary: string;
	payload: Record<string, unknown>;
	artifacts: string[];
	status: BotHandoffStatus;
	createdAt: number;
	consumedAt: number | null;
}

export interface BotDashboardRow {
	handle: string;
	name: string;
	description: string;
	source: "builtin" | "user";
	safety: BotSafetyMode;
	paused: boolean;
	calls: number;
	dailyCallLimit: number;
	tokens: number;
	dailyTokenBudget: number;
	memoryCount: number;
	messageCount: number;
	pendingApprovals: number;
	pendingHandoffs: number;
	lastRunAt: number | null;
	schedule?: string;
	watchUrl?: string;
}

export interface BotDashboardSnapshot {
	generatedAt: number;
	totals: {
		bots: number;
		active: number;
		paused: number;
		callsToday: number;
		tokensToday: number;
		pendingApprovals: number;
		pendingHandoffs: number;
	};
	bots: BotDashboardRow[];
}

export type BotDispatchResult =
	| { matched: false }
	| {
			matched: true;
			bot: BotDefinition;
			handledDirectly: true;
			response: string;
	  }
	| {
			matched: true;
			bot: BotDefinition;
			handledDirectly: false;
			prompt: string;
			userMessage: string;
	  };
