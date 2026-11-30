/**
 * Mid-Turn Model Switch Queue & Interrupted-Turn Auto-Resume Store.
 *
 * Inspired by Antigravity App v2.35.1 & v2.35.2:
 * - `DeferredModelSwitchQueue`: lets users switch models while a turn is
 *   running without disrupting the active stream; applies automatically on the
 *   next turn or immediately for `/btw` side questions.
 * - `InterruptedTurnStore`: tracks in-flight turns in SQLite so conversations
 *   interrupted by a crash or restart can be automatically resumed on startup.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

export interface PendingModelSwitch {
	provider: string;
	modelId: string;
	thinkingLevel?: string;
	requestedAt: number;
}

export class DeferredModelSwitchQueue {
	#pending: PendingModelSwitch | null = null;

	/**
	 * Queue a model switch while a turn is currently running.
	 */
	queue(provider: string, modelId: string, thinkingLevel?: string): PendingModelSwitch {
		this.#pending = {
			provider,
			modelId,
			thinkingLevel,
			requestedAt: Date.now(),
		};
		return { ...this.#pending };
	}

	peek(): PendingModelSwitch | null {
		return this.#pending ? { ...this.#pending } : null;
	}

	/**
	 * Consume and clear the pending model switch when the next turn starts.
	 */
	consume(): PendingModelSwitch | null {
		const next = this.#pending;
		this.#pending = null;
		return next;
	}

	clear(): void {
		this.#pending = null;
	}
}

export interface InterruptedTurnRecord {
	sessionId: string;
	promptText: string;
	modelSelector?: string;
	startedAt: number;
}

export class InterruptedTurnStore {
	readonly #db: Database;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS active_turns (
				session_id TEXT PRIMARY KEY,
				prompt_text TEXT NOT NULL,
				model_selector TEXT,
				started_at INTEGER NOT NULL
			);
		`);
	}

	markTurnStarted(sessionId: string, promptText: string, modelSelector?: string): void {
		this.#db
			.query(
				`INSERT INTO active_turns (session_id, prompt_text, model_selector, started_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(session_id) DO UPDATE SET
				   prompt_text = excluded.prompt_text,
				   model_selector = excluded.model_selector,
				   started_at = excluded.started_at`,
			)
			.run(sessionId, promptText, modelSelector ?? null, Date.now());
	}

	markTurnCompleted(sessionId: string): void {
		this.#db.query("DELETE FROM active_turns WHERE session_id = ?").run(sessionId);
	}

	/**
	 * Return all sessions whose turns were still marked in-flight when the
	 * process exited or restarted.
	 */
	listInterruptedTurns(): InterruptedTurnRecord[] {
		const rows = this.#db
			.query("SELECT session_id, prompt_text, model_selector, started_at FROM active_turns ORDER BY started_at DESC")
			.all() as Array<{
			session_id: string;
			prompt_text: string;
			model_selector: string | null;
			started_at: number;
		}>;
		return rows.map(r => ({
			sessionId: r.session_id,
			promptText: r.prompt_text,
			...(r.model_selector ? { modelSelector: r.model_selector } : {}),
			startedAt: r.started_at,
		}));
	}

	close(): void {
		this.#db.close();
	}
}
