/**
 * Proactivity Change-Only Observer.
 *
 * Inspired by n8n Nod's Proactivity Engine:
 * - Watches registered sources (e.g. price pages, feeds, inbox summaries,
 *   repo statuses) on a schedule.
 * - Normalizes and SHA-256 hashes each observation snapshot in SQLite.
 * - Suppresses noisy alerts when nothing changed; emits a structured
 *   `ChangeNotification` ONLY when the observed state differs from the
 *   previous baseline.
 */

import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface WatchedSource {
	id: string;
	name: string;
	description?: string;
	lastHash: string | null;
	lastSnapshot: string | null;
	lastCheckedAt: number | null;
	lastChangedAt: number | null;
	checkCount: number;
	changeCount: number;
	enabled: boolean;
}

export interface ObservationOutcome {
	sourceId: string;
	sourceName: string;
	changed: boolean;
	isInitialBaseline: boolean;
	previousSnapshot: string | null;
	currentSnapshot: string;
	hash: string;
	checkedAt: number;
}

interface StoredSourceRow {
	id: string;
	name: string;
	description: string | null;
	last_hash: string | null;
	last_snapshot: string | null;
	last_checked_at: number | null;
	last_changed_at: number | null;
	check_count: number;
	change_count: number;
	enabled: number;
}

function normalizeSnapshot(raw: string): string {
	return raw.replace(/\r\n/g, "\n").trim();
}

function hashSnapshot(normalized: string): string {
	return crypto.createHash("sha256").update(normalized).digest("hex");
}

export class ProactivityObserver {
	readonly #db: Database;
	#closed = false;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS watched_sources (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				description TEXT,
				last_hash TEXT,
				last_snapshot TEXT,
				last_checked_at INTEGER,
				last_changed_at INTEGER,
				check_count INTEGER NOT NULL DEFAULT 0,
				change_count INTEGER NOT NULL DEFAULT 0,
				enabled INTEGER NOT NULL DEFAULT 1
			);
		`);
	}

	#toSource(row: StoredSourceRow): WatchedSource {
		return {
			id: row.id,
			name: row.name,
			...(row.description ? { description: row.description } : {}),
			lastHash: row.last_hash,
			lastSnapshot: row.last_snapshot,
			lastCheckedAt: row.last_checked_at,
			lastChangedAt: row.last_changed_at,
			checkCount: row.check_count,
			changeCount: row.change_count,
			enabled: row.enabled === 1,
		};
	}

	registerSource(id: string, name: string, description?: string): WatchedSource {
		this.#db
			.query(
				`INSERT INTO watched_sources (id, name, description, enabled)
				 VALUES (?, ?, ?, 1)
				 ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, enabled = 1`,
			)
			.run(id.trim(), name.trim(), description?.trim() ?? null);
		return this.getSource(id.trim())!;
	}

	getSource(id: string): WatchedSource | undefined {
		const row = this.#db.query("SELECT * FROM watched_sources WHERE id = ?").get(id) as StoredSourceRow | null;
		return row ? this.#toSource(row) : undefined;
	}

	listSources(): WatchedSource[] {
		const rows = this.#db.query("SELECT * FROM watched_sources ORDER BY name ASC").all() as StoredSourceRow[];
		return rows.map(r => this.#toSource(r));
	}

	removeSource(id: string): boolean {
		return this.#db.query("DELETE FROM watched_sources WHERE id = ?").run(id).changes > 0;
	}

	/**
	 * Record a fresh observation for a watched source.
	 * Returns `changed: false` on initial baseline or identical content, and
	 * `changed: true` ONLY when content genuinely differs from the prior baseline.
	 */
	observe(
		sourceId: string,
		rawSnapshot: string,
		options?: { notifyOnBaseline?: boolean; now?: number },
	): ObservationOutcome {
		const source = this.getSource(sourceId);
		if (!source) {
			throw new Error(`Watched source "${sourceId}" is not registered`);
		}
		const now = options?.now ?? Date.now();
		const normalized = normalizeSnapshot(rawSnapshot);
		const hash = hashSnapshot(normalized);
		const isInitialBaseline = source.lastHash === null;
		const changed = isInitialBaseline ? options?.notifyOnBaseline === true : source.lastHash !== hash;

		this.#db
			.query(
				`UPDATE watched_sources
				 SET last_hash = ?,
				     last_snapshot = ?,
				     last_checked_at = ?,
				     last_changed_at = CASE WHEN ? = 1 THEN ? ELSE last_changed_at END,
				     check_count = check_count + 1,
				     change_count = change_count + CASE WHEN ? = 1 THEN 1 ELSE 0 END
				 WHERE id = ?`,
			)
			.run(hash, normalized, now, changed ? 1 : 0, now, changed ? 1 : 0, sourceId);

		return {
			sourceId: source.id,
			sourceName: source.name,
			changed,
			isInitialBaseline,
			previousSnapshot: source.lastSnapshot,
			currentSnapshot: normalized,
			hash,
			checkedAt: now,
		};
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}
}
