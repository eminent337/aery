/**
 * Local Conversation Management HTTP+JSON API.
 *
 * Inspired by Antigravity App v2.35.0 (`conversations` API):
 * - Unlimited local conversation retention by default (no 500-conversation cap).
 * - Full CRUD over SQLite + localhost HTTP+JSON (`127.0.0.1`):
 *   create, list, inspect, rename, pin, star, archive, tag, group, and delete.
 */

import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface ConversationRecord {
	id: string;
	title: string;
	workspace?: string;
	groupName?: string;
	tags: string[];
	pinned: boolean;
	starred: boolean;
	archived: boolean;
	status: "idle" | "running" | "interrupted";
	initialPrompt?: string;
	createdAt: number;
	updatedAt: number;
}

interface RawConversationRow {
	id: string;
	title: string;
	workspace: string | null;
	group_name: string | null;
	tags_json: string;
	pinned: number;
	starred: number;
	archived: number;
	status: "idle" | "running" | "interrupted";
	initial_prompt: string | null;
	created_at: number;
	updated_at: number;
}

export class ConversationStore {
	readonly #db: Database;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS conversations (
				id TEXT PRIMARY KEY,
				title TEXT NOT NULL,
				workspace TEXT,
				group_name TEXT,
				tags_json TEXT NOT NULL DEFAULT '[]',
				pinned INTEGER NOT NULL DEFAULT 0,
				starred INTEGER NOT NULL DEFAULT 0,
				archived INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL DEFAULT 'idle',
				initial_prompt TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
		`);
	}

	#toRecord(row: RawConversationRow): ConversationRecord {
		let tags: string[] = [];
		try {
			tags = JSON.parse(row.tags_json) as string[];
		} catch {
			tags = [];
		}
		return {
			id: row.id,
			title: row.title,
			...(row.workspace ? { workspace: row.workspace } : {}),
			...(row.group_name ? { groupName: row.group_name } : {}),
			tags,
			pinned: row.pinned === 1,
			starred: row.starred === 1,
			archived: row.archived === 1,
			status: row.status,
			...(row.initial_prompt ? { initialPrompt: row.initial_prompt } : {}),
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	create(input: {
		id?: string;
		title: string;
		workspace?: string;
		groupName?: string;
		tags?: string[];
		initialPrompt?: string;
	}): ConversationRecord {
		const id = input.id?.trim() || crypto.randomUUID();
		const now = Date.now();
		this.#db
			.query(
				`INSERT INTO conversations (id, title, workspace, group_name, tags_json, initial_prompt, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.title.trim() || "Untitled Conversation",
				input.workspace ?? null,
				input.groupName ?? null,
				JSON.stringify(input.tags ?? []),
				input.initialPrompt ?? null,
				now,
				now,
			);
		return this.get(id)!;
	}

	get(id: string): ConversationRecord | undefined {
		const row = this.#db.query("SELECT * FROM conversations WHERE id = ?").get(id) as RawConversationRow | null;
		return row ? this.#toRecord(row) : undefined;
	}

	list(filters?: {
		archived?: boolean;
		pinned?: boolean;
		starred?: boolean;
		tag?: string;
		groupName?: string;
		query?: string;
	}): ConversationRecord[] {
		const rows = this.#db
			.query("SELECT * FROM conversations ORDER BY pinned DESC, updated_at DESC")
			.all() as RawConversationRow[];
		return rows
			.map(r => this.#toRecord(r))
			.filter(rec => {
				if (filters?.archived !== undefined && rec.archived !== filters.archived) return false;
				if (filters?.pinned !== undefined && rec.pinned !== filters.pinned) return false;
				if (filters?.starred !== undefined && rec.starred !== filters.starred) return false;
				if (filters?.groupName && rec.groupName !== filters.groupName) return false;
				if (filters?.tag && !rec.tags.includes(filters.tag)) return false;
				if (filters?.query) {
					const q = filters.query.toLowerCase();
					if (!rec.title.toLowerCase().includes(q) && !(rec.initialPrompt ?? "").toLowerCase().includes(q)) {
						return false;
					}
				}
				return true;
			});
	}

	update(
		id: string,
		patch: Partial<
			Pick<ConversationRecord, "title" | "workspace" | "groupName" | "tags" | "pinned" | "starred" | "archived" | "status">
		>,
	): ConversationRecord | undefined {
		const existing = this.get(id);
		if (!existing) return undefined;
		const next: ConversationRecord = {
			...existing,
			...patch,
			updatedAt: Date.now(),
		};
		this.#db
			.query(
				`UPDATE conversations
				 SET title = ?, workspace = ?, group_name = ?, tags_json = ?, pinned = ?, starred = ?, archived = ?, status = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.run(
				next.title,
				next.workspace ?? null,
				next.groupName ?? null,
				JSON.stringify(next.tags),
				next.pinned ? 1 : 0,
				next.starred ? 1 : 0,
				next.archived ? 1 : 0,
				next.status,
				next.updatedAt,
				id,
			);
		return this.get(id);
	}

	delete(id: string): boolean {
		return this.#db.query("DELETE FROM conversations WHERE id = ?").run(id).changes > 0;
	}

	close(): void {
		this.#db.close();
	}
}

export interface ConversationsApiHandle {
	url: string;
	port: number;
	store: ConversationStore;
	stop: () => void;
}

/**
 * Start a localhost HTTP+JSON Conversation Management API server on `127.0.0.1`.
 */
export function startConversationsApiServer(options: {
	dbPath: string;
	port?: number;
	authToken?: string;
}): ConversationsApiHandle {
	const store = new ConversationStore(options.dbPath);

	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
		});

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: options.port ?? 0,
		async fetch(req) {
			if (options.authToken) {
				const auth = req.headers.get("authorization");
				if (auth !== `Bearer ${options.authToken}`) {
					return json({ error: "Unauthorized" }, 401);
				}
			}
			const url = new URL(req.url);
			const matchId = /^\/conversations\/([^/]+)$/.exec(url.pathname);

			if (url.pathname === "/conversations" && req.method === "GET") {
				const boolParam = (k: string) => {
					const v = url.searchParams.get(k);
					return v === "true" ? true : v === "false" ? false : undefined;
				};
				const items = store.list({
					archived: boolParam("archived"),
					pinned: boolParam("pinned"),
					starred: boolParam("starred"),
					tag: url.searchParams.get("tag") ?? undefined,
					groupName: url.searchParams.get("group") ?? undefined,
					query: url.searchParams.get("q") ?? undefined,
				});
				return json({ conversations: items, count: items.length });
			}

			if (url.pathname === "/conversations" && req.method === "POST") {
				const body = (await req.json()) as {
					id?: string;
					title?: string;
					workspace?: string;
					groupName?: string;
					tags?: string[];
					initialPrompt?: string;
				};
				const created = store.create({
					id: body.id,
					title: body.title ?? "Untitled Conversation",
					workspace: body.workspace,
					groupName: body.groupName,
					tags: body.tags,
					initialPrompt: body.initialPrompt,
				});
				return json(created, 201);
			}

			if (matchId && req.method === "GET") {
				const rec = store.get(decodeURIComponent(matchId[1]!));
				return rec ? json(rec) : json({ error: "Not found" }, 404);
			}

			if (matchId && req.method === "PATCH") {
				const patch = (await req.json()) as Record<string, unknown>;
				const updated = store.update(decodeURIComponent(matchId[1]!), patch);
				return updated ? json(updated) : json({ error: "Not found" }, 404);
			}

			if (matchId && req.method === "DELETE") {
				const deleted = store.delete(decodeURIComponent(matchId[1]!));
				return deleted ? json({ deleted: true }) : json({ error: "Not found" }, 404);
			}

			return json({ error: "Not found" }, 404);
		},
	});

	return {
		url: `http://127.0.0.1:${server.port}`,
		port: server.port ?? 0,
		store,
		stop: () => {
			void server.stop();
			store.close();
		},
	};
}
