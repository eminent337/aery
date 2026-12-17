/**
 * Claude-OS-inspired Cross-Scope Memory Search & 24h Inline Health Checks.
 *
 * Ported cleanly from `brobertsaz/claude-os`:
 *  - `searchAllMemoryScopes`: searches across project `MEMORY.md`,
 *    `.aery/agent-memory/**`, and global `~/.aery/agent/MEMORY.md` with
 *    score ranking and cross-scope deduplication.
 *  - `getCachedMemoryHealth`: runs a fast duplicate/bloat check at most once
 *    every 24h (cached in `.aery/agent-memory/health_cache.json`) and surfaces
 *    actionable warnings inline during `recall` without slowing down search.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectMemoryDir, getProjectMemoryPath } from "./project-memory";

export interface MemorySearchHit {
	scope: "project" | "global";
	source: string;
	fact: string;
	score: number;
}

export interface MemoryHealthReport {
	checkedAt: number;
	totalFacts: number;
	totalBytes: number;
	duplicateCount: number;
	warnings: string[];
}

const HEALTH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeFact(fact: string): string {
	return fact
		.toLowerCase()
		.replace(/[`*_#]/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function extractFactsFromMarkdown(content: string): string[] {
	return content
		.split("\n")
		.map(l => l.trim())
		.filter(l => l.startsWith("- ") || l.startsWith("* "))
		.map(l => l.replace(/^[-*]\s+/, "").trim())
		.filter(Boolean);
}

async function collectMarkdownFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				files.push(...(await collectMarkdownFiles(full)));
			} else if (entry.isFile() && entry.name.endsWith(".md")) {
				files.push(full);
			}
		}
	} catch {
		// Directory does not exist
	}
	return files;
}

async function collectScopeSources(cwd: string): Promise<Array<{ scope: "project" | "global"; filePath: string }>> {
	const sources: Array<{ scope: "project" | "global"; filePath: string }> = [];
	sources.push({ scope: "project", filePath: getProjectMemoryPath(cwd) });
	for (const f of await collectMarkdownFiles(getProjectMemoryDir(cwd))) {
		sources.push({ scope: "project", filePath: f });
	}
	const globalBase = path.join(os.homedir(), ".aery", "agent");
	sources.push({ scope: "global", filePath: path.join(globalBase, "MEMORY.md") });
	for (const f of await collectMarkdownFiles(path.join(globalBase, "agent-memory"))) {
		sources.push({ scope: "global", filePath: f });
	}
	return sources;
}

function scoreFact(query: string, queryTokens: string[], fact: string): number {
	const lower = fact.toLowerCase();
	let score = 0;
	if (lower.includes(query.toLowerCase())) {
		score += 3;
	}
	for (const tok of queryTokens) {
		if (lower.includes(tok)) score += 1;
	}
	return score;
}

/**
 * Search across project and global Aery memory files with cross-scope deduplication.
 */
export async function searchAllMemoryScopes(
	query: string,
	cwd = process.cwd(),
	options?: { scopeFilter?: "project" | "global"; limit?: number },
): Promise<MemorySearchHit[]> {
	const trimmed = query.trim();
	if (!trimmed) return [];
	const queryTokens = trimmed
		.toLowerCase()
		.split(/\s+/)
		.filter(t => t.length >= 2);
	if (queryTokens.length === 0) queryTokens.push(trimmed.toLowerCase());

	const sources = await collectScopeSources(cwd);
	const seenFacts = new Set<string>();
	const hits: MemorySearchHit[] = [];

	for (const src of sources) {
		if (options?.scopeFilter && src.scope !== options.scopeFilter) continue;
		let content = "";
		try {
			content = await fs.readFile(src.filePath, "utf-8");
		} catch {
			continue;
		}
		for (const fact of extractFactsFromMarkdown(content)) {
			const norm = normalizeFact(fact);
			if (!norm || seenFacts.has(norm)) continue;
			const score = scoreFact(trimmed, queryTokens, fact);
			if (score > 0) {
				seenFacts.add(norm);
				hits.push({
					scope: src.scope,
					source: path.basename(src.filePath),
					fact,
					score,
				});
			}
		}
	}

	hits.sort((a, b) => b.score - a.score);
	return hits.slice(0, options?.limit ?? 15);
}

/**
 * Compute or load a 24h-cached memory health report for inline recall warnings.
 */
export async function getCachedMemoryHealth(
	cwd = process.cwd(),
	options?: { now?: number; force?: boolean },
): Promise<MemoryHealthReport> {
	const now = options?.now ?? Date.now();
	const cachePath = path.join(getProjectMemoryDir(cwd), "health_cache.json");

	if (!options?.force) {
		try {
			const raw = await fs.readFile(cachePath, "utf-8");
			const cached = JSON.parse(raw) as MemoryHealthReport;
			if (typeof cached.checkedAt === "number" && now - cached.checkedAt < HEALTH_CACHE_TTL_MS) {
				return cached;
			}
		} catch {
			// Cache miss or corrupt
		}
	}

	const sources = await collectScopeSources(cwd);
	const seen = new Set<string>();
	let totalFacts = 0;
	let totalBytes = 0;
	let duplicateCount = 0;

	for (const src of sources) {
		if (src.scope !== "project") continue;
		let content = "";
		try {
			content = await fs.readFile(src.filePath, "utf-8");
		} catch {
			continue;
		}
		totalBytes += Buffer.byteLength(content, "utf-8");
		for (const fact of extractFactsFromMarkdown(content)) {
			totalFacts += 1;
			const norm = normalizeFact(fact);
			if (seen.has(norm)) duplicateCount += 1;
			else seen.add(norm);
		}
	}

	const warnings: string[] = [];
	if (duplicateCount >= 3) {
		warnings.push(`${duplicateCount} duplicate memory facts detected — run /dream to consolidate.`);
	}
	if (totalFacts > 120 || totalBytes > 24_576) {
		warnings.push(`Project memory is large (${totalFacts} facts, ${Math.round(totalBytes / 1024)}KB) — consider consolidating.`);
	}

	const report: MemoryHealthReport = {
		checkedAt: now,
		totalFacts,
		totalBytes,
		duplicateCount,
		warnings,
	};

	try {
		await fs.mkdir(path.dirname(cachePath), { recursive: true });
		await fs.writeFile(cachePath, JSON.stringify(report, null, 2), "utf-8");
	} catch {
		// Best-effort cache write
	}

	return report;
}
