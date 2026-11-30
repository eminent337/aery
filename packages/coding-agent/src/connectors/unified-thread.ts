/**
 * Unified Cross-Channel Thread Bridge (TUI + Telegram + Slack + Web).
 *
 * Shares a single persistent owner thread across channels so a task started in
 * the terminal can be monitored, approved, or continued from Telegram/Slack.
 */

import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type ChannelSource = "tui" | "telegram" | "slack" | "web" | "cron";

export interface UnifiedThreadMessage {
	id: string;
	threadId: string;
	channel: ChannelSource;
	role: "owner" | "assistant" | "system";
	content: string;
	createdAt: number;
}

export type ThreadDeliveryListener = (message: UnifiedThreadMessage) => void | Promise<void>;

export class UnifiedThreadBridge {
	readonly #db: Database;
	readonly #listeners = new Map<ChannelSource, Set<ThreadDeliveryListener>>();
	#closed = false;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS unified_messages (
				id TEXT PRIMARY KEY,
				thread_id TEXT NOT NULL,
				channel TEXT NOT NULL,
				role TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_unified_thread_time ON unified_messages(thread_id, created_at);
		`);
	}

	subscribe(channel: ChannelSource, listener: ThreadDeliveryListener): () => void {
		let set = this.#listeners.get(channel);
		if (!set) {
			set = new Set();
			this.#listeners.set(channel, set);
		}
		set.add(listener);
		return () => set!.delete(listener);
	}

	/**
	 * Append a message to the shared owner thread and fan out to all OTHER
	 * subscribed channels (avoiding echo back to the originating channel).
	 */
	async publish(input: {
		threadId?: string;
		channel: ChannelSource;
		role: "owner" | "assistant" | "system";
		content: string;
	}): Promise<UnifiedThreadMessage> {
		const msg: UnifiedThreadMessage = {
			id: crypto.randomUUID(),
			threadId: input.threadId ?? "owner-main",
			channel: input.channel,
			role: input.role,
			content: input.content,
			createdAt: Date.now(),
		};
		this.#db
			.query(
				"INSERT INTO unified_messages (id, thread_id, channel, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(msg.id, msg.threadId, msg.channel, msg.role, msg.content, msg.createdAt);

		for (const [targetChannel, listeners] of this.#listeners.entries()) {
			if (targetChannel === msg.channel) continue;
			for (const listener of listeners) {
				await listener(msg);
			}
		}
		return msg;
	}

	getRecent(threadId = "owner-main", limit = 20): UnifiedThreadMessage[] {
		const rows = this.#db
			.query(
				"SELECT id, thread_id, channel, role, content, created_at FROM unified_messages WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?",
			)
			.all(threadId, limit) as Array<{
			id: string;
			thread_id: string;
			channel: ChannelSource;
			role: "owner" | "assistant" | "system";
			content: string;
			created_at: number;
		}>;
		return rows
			.reverse()
			.map(r => ({
				id: r.id,
				threadId: r.thread_id,
				channel: r.channel,
				role: r.role,
				content: r.content,
				createdAt: r.created_at,
			}));
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}
}
