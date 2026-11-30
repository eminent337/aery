/**
 * Monthly Spending Caps & Model Usage Ledger.
 *
 * Inspired by n8n Nod's `src/server/ledger.ts` + `usage-report.ts`:
 * - Single SQLite ledger (`model_usage`) tracking per-call token and USD spend.
 * - Enforces a configurable monthly USD cap (`assertWithinMonthlyBudget`) so
 *   runaway loops cannot overspend paid API keys.
 * - Exports clean Markdown usage reports grouped by provider and model.
 */

import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";

export interface UsageLedgerEntry {
	provider: string;
	modelId: string;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens?: number;
	costUsd: number;
	sessionId?: string;
	timestamp?: number;
}

export interface MonthlyUsageSummary {
	monthKey: string;
	totalCostUsd: number;
	monthlyLimitUsd: number | null;
	remainingUsd: number | null;
	limitReached: boolean;
	totalRequests: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	byModel: Array<{
		provider: string;
		modelId: string;
		requests: number;
		inputTokens: number;
		outputTokens: number;
		costUsd: number;
	}>;
}

export class SpendingLimitError extends Error {
	readonly spentUsd: number;
	readonly limitUsd: number;

	constructor(spentUsd: number, limitUsd: number) {
		super(
			`Monthly API spending limit reached ($${spentUsd.toFixed(2)} spent of $${limitUsd.toFixed(2)} limit). Update with /budget set <usd>.`,
		);
		this.name = "SpendingLimitError";
		this.spentUsd = spentUsd;
		this.limitUsd = limitUsd;
	}
}

function getMonthRange(now = Date.now()): { monthKey: string; startMs: number; endMs: number } {
	const d = new Date(now);
	const year = d.getUTCFullYear();
	const month = d.getUTCMonth();
	const startMs = Date.UTC(year, month, 1);
	const endMs = Date.UTC(year, month + 1, 1);
	const monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
	return { monthKey, startMs, endMs };
}

export class UsageLedger {
	readonly #db: Database;
	#closed = false;

	constructor(dbPath: string) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS model_usage (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				model_id TEXT NOT NULL,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				cache_read_tokens INTEGER NOT NULL DEFAULT 0,
				cost_usd REAL NOT NULL DEFAULT 0,
				session_id TEXT,
				timestamp INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS ledger_settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_model_usage_ts ON model_usage(timestamp);
		`);
	}

	record(entry: UsageLedgerEntry): void {
		this.#db
			.query(
				`INSERT INTO model_usage (provider, model_id, input_tokens, output_tokens, cache_read_tokens, cost_usd, session_id, timestamp)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				entry.provider,
				entry.modelId,
				entry.inputTokens,
				entry.outputTokens,
				entry.cacheReadTokens ?? 0,
				entry.costUsd,
				entry.sessionId ?? null,
				entry.timestamp ?? Date.now(),
			);
	}

	setMonthlyLimitUsd(limitUsd: number | null): void {
		if (limitUsd === null) {
			this.#db.query("DELETE FROM ledger_settings WHERE key = 'monthly_limit_usd'").run();
			return;
		}
		if (!Number.isFinite(limitUsd) || limitUsd < 0) {
			throw new Error("Monthly limit must be a non-negative number");
		}
		this.#db
			.query(
				"INSERT INTO ledger_settings (key, value) VALUES ('monthly_limit_usd', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			)
			.run(String(limitUsd));
	}

	getMonthlyLimitUsd(): number | null {
		const row = this.#db
			.query("SELECT value FROM ledger_settings WHERE key = 'monthly_limit_usd'")
			.get() as { value: string } | null;
		if (!row) return null;
		const parsed = Number(row.value);
		return Number.isFinite(parsed) ? parsed : null;
	}

	getMonthlySummary(now = Date.now()): MonthlyUsageSummary {
		const { monthKey, startMs, endMs } = getMonthRange(now);
		const rows = this.#db
			.query(
				`SELECT provider, model_id, COUNT(*) as requests,
				        SUM(input_tokens) as input_tokens,
				        SUM(output_tokens) as output_tokens,
				        SUM(cost_usd) as cost_usd
				 FROM model_usage
				 WHERE timestamp >= ? AND timestamp < ?
				 GROUP BY provider, model_id
				 ORDER BY cost_usd DESC`,
			)
			.all(startMs, endMs) as Array<{
			provider: string;
			model_id: string;
			requests: number;
			input_tokens: number;
			output_tokens: number;
			cost_usd: number;
		}>;

		let totalCostUsd = 0;
		let totalRequests = 0;
		let totalInputTokens = 0;
		let totalOutputTokens = 0;
		const byModel = rows.map(r => {
			totalCostUsd += r.cost_usd;
			totalRequests += r.requests;
			totalInputTokens += r.input_tokens;
			totalOutputTokens += r.output_tokens;
			return {
				provider: r.provider,
				modelId: r.model_id,
				requests: r.requests,
				inputTokens: r.input_tokens,
				outputTokens: r.output_tokens,
				costUsd: r.cost_usd,
			};
		});

		const monthlyLimitUsd = this.getMonthlyLimitUsd();
		const remainingUsd = monthlyLimitUsd !== null ? Math.max(0, monthlyLimitUsd - totalCostUsd) : null;
		const limitReached = monthlyLimitUsd !== null && totalCostUsd >= monthlyLimitUsd;

		return {
			monthKey,
			totalCostUsd,
			monthlyLimitUsd,
			remainingUsd,
			limitReached,
			totalRequests,
			totalInputTokens,
			totalOutputTokens,
			byModel,
		};
	}

	assertWithinMonthlyBudget(now = Date.now()): void {
		const summary = this.getMonthlySummary(now);
		if (summary.limitReached && summary.monthlyLimitUsd !== null) {
			throw new SpendingLimitError(summary.totalCostUsd, summary.monthlyLimitUsd);
		}
	}

	exportMarkdownReport(now = Date.now()): string {
		const s = this.getMonthlySummary(now);
		const limitLine =
			s.monthlyLimitUsd !== null
				? `$${s.totalCostUsd.toFixed(4)} / $${s.monthlyLimitUsd.toFixed(2)} (${s.limitReached ? "LIMIT REACHED" : `$${s.remainingUsd!.toFixed(2)} remaining`})`
				: `$${s.totalCostUsd.toFixed(4)} (no monthly limit set)`;
		const lines = [
			`# Aery Usage Report (${s.monthKey})`,
			"",
			`- **Monthly Spend**: ${limitLine}`,
			`- **Total Requests**: ${s.totalRequests}`,
			`- **Tokens**: ${s.totalInputTokens.toLocaleString()} in / ${s.totalOutputTokens.toLocaleString()} out`,
			"",
		];
		if (s.byModel.length > 0) {
			lines.push("| Provider | Model | Requests | Input | Output | Cost (USD) |");
			lines.push("| :--- | :--- | ---: | ---: | ---: | ---: |");
			for (const row of s.byModel) {
				lines.push(
					`| ${row.provider} | ${row.modelId} | ${row.requests} | ${row.inputTokens} | ${row.outputTokens} | $${row.costUsd.toFixed(4)} |`,
				);
			}
		} else {
			lines.push("_No paid usage recorded this month._");
		}
		return lines.join("\n");
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}
}
