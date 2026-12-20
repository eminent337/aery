/**
 * Per-bot isolated SQLite state store (`~/.aery/bots/<handle>/state.db`).
 *
 * Persists pause status, daily call/token budgets, conversation history,
 * key/value bot memory, and approval-gated action queues across restarts.
 */

import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	BotApprovalRecord,
	BotApprovalStatus,
	BotBudgetSnapshot,
	BotChannel,
	BotHandoffRecord,
	BotHandoffStatus,
	BotMemoryEntry,
	BotMessageRecord,
} from "./types";

const MAX_MESSAGE_HISTORY = 200;

function todayDateString(now = new Date()): string {
	const y = now.getUTCFullYear();
	const m = String(now.getUTCMonth() + 1).padStart(2, "0");
	const d = String(now.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${d}`;
}

export class BotStateStore {
	readonly botHandle: string;
	readonly dbPath: string;
	readonly #db: Database;
	#closed = false;

	constructor(botHandle: string, dbPath: string) {
		this.botHandle = botHandle;
		this.dbPath = dbPath;
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS bot_meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bot_messages (
				id TEXT PRIMARY KEY,
				channel TEXT NOT NULL,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_bot_messages_created ON bot_messages(created_at);
			CREATE TABLE IF NOT EXISTS bot_memory (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS bot_approvals (
				id TEXT PRIMARY KEY,
				action_type TEXT NOT NULL,
				summary TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				resolved_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS bot_handoffs (
				id TEXT PRIMARY KEY,
				from_bot TEXT NOT NULL,
				to_bot TEXT NOT NULL,
				summary TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				artifacts_json TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				consumed_at INTEGER
			);
		`);
	}

	#getMeta(key: string): string | null {
		const row = this.#db.query("SELECT value FROM bot_meta WHERE key = ?").get(key) as { value: string } | null;
		return row ? row.value : null;
	}

	#setMeta(key: string, value: string): void {
		this.#db
			.query(
				"INSERT INTO bot_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(key, value);
	}

	isPaused(): boolean {
		return this.#getMeta("paused") === "1";
	}

	setPaused(paused: boolean): void {
		this.#setMeta("paused", paused ? "1" : "0");
	}

	#syncBudgetDate(dateStr: string): { calls: number; tokens: number } {
		const savedDate = this.#getMeta("budget_date");
		if (savedDate !== dateStr) {
			this.#setMeta("budget_date", dateStr);
			this.#setMeta("budget_calls", "0");
			this.#setMeta("budget_tokens", "0");
			return { calls: 0, tokens: 0 };
		}
		const calls = Number.parseInt(this.#getMeta("budget_calls") ?? "0", 10) || 0;
		const tokens = Number.parseInt(this.#getMeta("budget_tokens") ?? "0", 10) || 0;
		return { calls, tokens };
	}

	getBudgetSnapshot(
		dailyCallLimit: number,
		dailyTokenBudget: number,
		dateStr = todayDateString(),
	): BotBudgetSnapshot {
		const { calls, tokens } = this.#syncBudgetDate(dateStr);
		let exceeded = false;
		let reason: string | undefined;
		if (dailyCallLimit > 0 && calls >= dailyCallLimit) {
			exceeded = true;
			reason = `daily call limit reached (${calls}/${dailyCallLimit})`;
		} else if (dailyTokenBudget > 0 && tokens >= dailyTokenBudget) {
			exceeded = true;
			reason = `daily token budget reached (${tokens}/${dailyTokenBudget})`;
		}
		return { date: dateStr, calls, tokens, dailyCallLimit, dailyTokenBudget, exceeded, reason };
	}

	recordRunUsage(estimatedTokens = 0, dateStr = todayDateString()): void {
		const current = this.#syncBudgetDate(dateStr);
		const safeTokens = Math.max(0, Math.round(estimatedTokens));
		this.#setMeta("budget_calls", String(current.calls + 1));
		this.#setMeta("budget_tokens", String(current.tokens + safeTokens));
		const totalRuns = Number.parseInt(this.#getMeta("total_runs") ?? "0", 10) || 0;
		this.#setMeta("total_runs", String(totalRuns + 1));
		this.#setMeta("last_run_at", String(Date.now()));
	}

	appendMessage(
		channel: BotChannel,
		role: "user" | "assistant" | "system",
		content: string,
	): BotMessageRecord {
		const record: BotMessageRecord = {
			id: crypto.randomUUID(),
			channel,
			role,
			content,
			createdAt: Date.now(),
		};
		this.#db
			.query(
				"INSERT INTO bot_messages (id, channel, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
			)
			.run(record.id, record.channel, record.role, record.content, record.createdAt);

		// Keep history bounded to the most recent MAX_MESSAGE_HISTORY messages.
		const countRow = this.#db.query("SELECT COUNT(*) AS count FROM bot_messages").get() as { count: number };
		if (countRow.count > MAX_MESSAGE_HISTORY) {
			const excess = countRow.count - MAX_MESSAGE_HISTORY;
			this.#db
				.query(
					"DELETE FROM bot_messages WHERE id IN (SELECT id FROM bot_messages ORDER BY created_at ASC, rowid ASC LIMIT ?)",
				)
				.run(excess);
		}
		return record;
	}

	getRecentMessages(limit = 12): BotMessageRecord[] {
		const safeLimit = Math.max(1, Math.min(limit, MAX_MESSAGE_HISTORY));
		const rows = this.#db
			.query(
				"SELECT id, channel, role, content, created_at FROM bot_messages ORDER BY created_at DESC, rowid DESC LIMIT ?",
			)
			.all(safeLimit) as Array<{
			id: string;
			channel: BotChannel;
			role: "user" | "assistant" | "system";
			content: string;
			created_at: number;
		}>;
		return rows.reverse().map(r => ({
			id: r.id,
			channel: r.channel,
			role: r.role,
			content: r.content,
			createdAt: r.created_at,
		}));
	}

	clearMessages(): void {
		this.#db.exec("DELETE FROM bot_messages");
	}

	setMemory(key: string, value: string): BotMemoryEntry {
		const trimmedKey = key.trim();
		const entry: BotMemoryEntry = {
			key: trimmedKey,
			value: value.trim(),
			updatedAt: Date.now(),
		};
		this.#db
			.query(
				"INSERT INTO bot_memory (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			)
			.run(entry.key, entry.value, entry.updatedAt);
		return entry;
	}

	getMemory(): BotMemoryEntry[] {
		const rows = this.#db
			.query("SELECT key, value, updated_at FROM bot_memory ORDER BY key ASC")
			.all() as Array<{ key: string; value: string; updated_at: number }>;
		return rows.map(r => ({ key: r.key, value: r.value, updatedAt: r.updated_at }));
	}

	deleteMemory(key: string): boolean {
		const res = this.#db.query("DELETE FROM bot_memory WHERE key = ?").run(key.trim());
		return res.changes > 0;
	}

	queueApproval(input: {
		actionType: string;
		summary: string;
		payload?: Record<string, unknown>;
	}): BotApprovalRecord {
		const id = `apr-${crypto.randomBytes(2).toString("hex")}`;
		const record: BotApprovalRecord = {
			id,
			botHandle: this.botHandle,
			actionType: input.actionType.trim(),
			summary: input.summary.trim(),
			payload: input.payload ?? {},
			status: "pending",
			createdAt: Date.now(),
			resolvedAt: null,
		};
		this.#db
			.query(
				"INSERT INTO bot_approvals (id, action_type, summary, payload_json, status, created_at, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				record.id,
				record.actionType,
				record.summary,
				JSON.stringify(record.payload),
				record.status,
				record.createdAt,
				null,
			);
		return record;
	}

	#mapApprovalRow(row: {
		id: string;
		action_type: string;
		summary: string;
		payload_json: string;
		status: BotApprovalStatus;
		created_at: number;
		resolved_at: number | null;
	}): BotApprovalRecord {
		let payload: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(row.payload_json);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				payload = parsed as Record<string, unknown>;
			}
		} catch {
			payload = {};
		}
		return {
			id: row.id,
			botHandle: this.botHandle,
			actionType: row.action_type,
			summary: row.summary,
			payload,
			status: row.status,
			createdAt: row.created_at,
			resolvedAt: row.resolved_at,
		};
	}

	listApprovals(status?: BotApprovalStatus): BotApprovalRecord[] {
		const rows = status
			? (this.#db
					.query(
						"SELECT id, action_type, summary, payload_json, status, created_at, resolved_at FROM bot_approvals WHERE status = ? ORDER BY created_at DESC",
					)
					.all(status) as Array<{
					id: string;
					action_type: string;
					summary: string;
					payload_json: string;
					status: BotApprovalStatus;
					created_at: number;
					resolved_at: number | null;
			  }>)
			: (this.#db
					.query(
						"SELECT id, action_type, summary, payload_json, status, created_at, resolved_at FROM bot_approvals ORDER BY created_at DESC LIMIT 50",
					)
					.all() as Array<{
					id: string;
					action_type: string;
					summary: string;
					payload_json: string;
					status: BotApprovalStatus;
					created_at: number;
					resolved_at: number | null;
			  }>);
		return rows.map(r => this.#mapApprovalRow(r));
	}

	getApproval(id: string): BotApprovalRecord | null {
		const row = this.#db
			.query(
				"SELECT id, action_type, summary, payload_json, status, created_at, resolved_at FROM bot_approvals WHERE id = ?",
			)
			.get(id.trim()) as {
			id: string;
			action_type: string;
			summary: string;
			payload_json: string;
			status: BotApprovalStatus;
			created_at: number;
			resolved_at: number | null;
		} | null;
		return row ? this.#mapApprovalRow(row) : null;
	}

	resolveApproval(id: string, status: "approved" | "rejected" | "executed"): BotApprovalRecord | null {
		const existing = this.getApproval(id);
		if (!existing) return null;
		const now = Date.now();
		this.#db
			.query("UPDATE bot_approvals SET status = ?, resolved_at = ? WHERE id = ?")
			.run(status, now, existing.id);
		return { ...existing, status, resolvedAt: now };
	}

	recordIncomingHandoff(input: {
		fromBot: string;
		summary: string;
		payload?: Record<string, unknown>;
		artifacts?: string[];
	}): BotHandoffRecord {
		const id = `hnd-${crypto.randomBytes(2).toString("hex")}`;
		const record: BotHandoffRecord = {
			id,
			fromBot: input.fromBot.trim().replace(/^@+/, "").toLowerCase(),
			toBot: this.botHandle,
			summary: input.summary.trim(),
			payload: input.payload ?? {},
			artifacts: (input.artifacts ?? []).map(a => a.trim()).filter(Boolean),
			status: "pending",
			createdAt: Date.now(),
			consumedAt: null,
		};
		this.#db
			.query(
				"INSERT INTO bot_handoffs (id, from_bot, to_bot, summary, payload_json, artifacts_json, status, created_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(
				record.id,
				record.fromBot,
				record.toBot,
				record.summary,
				JSON.stringify(record.payload),
				JSON.stringify(record.artifacts),
				record.status,
				record.createdAt,
				null,
			);
		return record;
	}

	#mapHandoffRow(row: {
		id: string;
		from_bot: string;
		to_bot: string;
		summary: string;
		payload_json: string;
		artifacts_json: string;
		status: BotHandoffStatus;
		created_at: number;
		consumed_at: number | null;
	}): BotHandoffRecord {
		let payload: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(row.payload_json);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				payload = parsed as Record<string, unknown>;
			}
		} catch {
			payload = {};
		}
		let artifacts: string[] = [];
		try {
			const parsed = JSON.parse(row.artifacts_json);
			if (Array.isArray(parsed)) {
				artifacts = parsed.map(x => String(x)).filter(Boolean);
			}
		} catch {
			artifacts = [];
		}
		return {
			id: row.id,
			fromBot: row.from_bot,
			toBot: row.to_bot,
			summary: row.summary,
			payload,
			artifacts,
			status: row.status,
			createdAt: row.created_at,
			consumedAt: row.consumed_at,
		};
	}

	listHandoffs(status?: BotHandoffStatus): BotHandoffRecord[] {
		const rows = status
			? (this.#db
					.query(
						"SELECT id, from_bot, to_bot, summary, payload_json, artifacts_json, status, created_at, consumed_at FROM bot_handoffs WHERE status = ? ORDER BY created_at DESC",
					)
					.all(status) as Array<{
					id: string;
					from_bot: string;
					to_bot: string;
					summary: string;
					payload_json: string;
					artifacts_json: string;
					status: BotHandoffStatus;
					created_at: number;
					consumed_at: number | null;
			  }>)
			: (this.#db
					.query(
						"SELECT id, from_bot, to_bot, summary, payload_json, artifacts_json, status, created_at, consumed_at FROM bot_handoffs ORDER BY created_at DESC LIMIT 50",
					)
					.all() as Array<{
					id: string;
					from_bot: string;
					to_bot: string;
					summary: string;
					payload_json: string;
					artifacts_json: string;
					status: BotHandoffStatus;
					created_at: number;
					consumed_at: number | null;
			  }>);
		return rows.map(r => this.#mapHandoffRow(r));
	}

	getHandoff(id: string): BotHandoffRecord | null {
		const row = this.#db
			.query(
				"SELECT id, from_bot, to_bot, summary, payload_json, artifacts_json, status, created_at, consumed_at FROM bot_handoffs WHERE id = ?",
			)
			.get(id.trim()) as {
			id: string;
			from_bot: string;
			to_bot: string;
			summary: string;
			payload_json: string;
			artifacts_json: string;
			status: BotHandoffStatus;
			created_at: number;
			consumed_at: number | null;
		} | null;
		return row ? this.#mapHandoffRow(row) : null;
	}

	resolveHandoff(id: string, status: "consumed" | "dismissed"): BotHandoffRecord | null {
		const existing = this.getHandoff(id);
		if (!existing) return null;
		const now = Date.now();
		this.#db
			.query("UPDATE bot_handoffs SET status = ?, consumed_at = ? WHERE id = ?")
			.run(status, now, existing.id);
		return { ...existing, status, consumedAt: now };
	}

	getSummaryStats(): {
		paused: boolean;
		totalRuns: number;
		lastRunAt: number | null;
		messageCount: number;
		memoryCount: number;
		pendingApprovals: number;
		pendingHandoffs: number;
	} {
		const totalRuns = Number.parseInt(this.#getMeta("total_runs") ?? "0", 10) || 0;
		const lastRunRaw = this.#getMeta("last_run_at");
		const lastRunAt = lastRunRaw ? Number.parseInt(lastRunRaw, 10) || null : null;
		const messageCount = (
			this.#db.query("SELECT COUNT(*) AS count FROM bot_messages").get() as { count: number }
		).count;
		const memoryCount = (
			this.#db.query("SELECT COUNT(*) AS count FROM bot_memory").get() as { count: number }
		).count;
		const pendingApprovals = (
			this.#db
				.query("SELECT COUNT(*) AS count FROM bot_approvals WHERE status = 'pending'")
				.get() as { count: number }
		).count;
		const pendingHandoffs = (
			this.#db
				.query("SELECT COUNT(*) AS count FROM bot_handoffs WHERE status = 'pending'")
				.get() as { count: number }
		).count;
		return {
			paused: this.isPaused(),
			totalRuns,
			lastRunAt,
			messageCount,
			memoryCount,
			pendingApprovals,
			pendingHandoffs,
		};
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}
}
