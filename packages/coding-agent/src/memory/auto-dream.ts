/**
 * autoDream: Cross-Session Memory Consolidation for Aery.
 *
 * Wakes periodically (or on `/memory dream`) across project sessions to:
 * 1. Orient: read existing MEMORY.md facts
 * 2. Gather: scan recent session .jsonl transcripts for durable directives/facts
 * 3. Consolidate: deduplicate near-identical facts and resolve contradictions
 *    by keeping the newer timestamped fact (zero-LLM deterministic default,
 *    plus optional `synthesizeFn` hook)
 * 4. Prune & Persist: write clean consolidated facts back to MEMORY.md under
 *    `<!-- autoDream:start -->` ... `<!-- autoDream:end -->` markers while
 *    preserving user-authored sections.
 */

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { getProjectMemoryDir, loadProjectMemory, saveProjectMemory } from "./project-memory";

export const DEFAULT_DREAM_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_DREAM_MIN_SESSIONS = 2;
export const DEFAULT_DREAM_LOCK_STALE_MS = 10 * 60 * 1000;
export const DEFAULT_DREAM_MAX_FACTS = 100;

const DREAM_START_MARKER = "<!-- autoDream:start -->";
const DREAM_END_MARKER = "<!-- autoDream:end -->";

export interface AutoDreamFactInput {
	text: string;
	timestamp?: number;
}

export interface AutoDreamOptions {
	cwd: string;
	sessionFiles?: string[];
	sessionsDir?: string;
	additionalFacts?: Array<string | AutoDreamFactInput>;
	force?: boolean;
	cooldownMs?: number;
	minNewSessions?: number;
	maxFacts?: number;
	nowMs?: number;
	synthesizeFn?: (facts: string[]) => Promise<string[]>;
}

export interface AutoDreamStats {
	factsBefore: number;
	factsAfter: number;
	added: number;
	deduplicated: number;
	contradictionsResolved: number;
	sessionsScanned: number;
}

export interface AutoDreamState {
	lastDreamAt: number;
	processedSessionIds: string[];
	lastStats?: AutoDreamStats;
}

export interface AutoDreamResult {
	ran: boolean;
	reason: "consolidated" | "cooldown" | "insufficient_sessions" | "locked" | "no_facts";
	memoryPath?: string;
	stats: AutoDreamStats;
}

interface CandidateFact {
	text: string;
	timestamp: number;
	polarity?: "positive" | "negative";
	subjectKey?: string;
}

const DIRECTIVE_PATTERNS: RegExp[] = [
	/\bremember(?:\s+that)?\s+([^.!?\n]{4,240})/i,
	/\b(always use\s+[^.!?\n]{3,200})/i,
	/\b(never use\s+[^.!?\n]{3,200})/i,
	/\b(?:i\s+prefer|preference\s*:|please\s+always)\s+([^.!?\n]{4,220})/i,
	/\b(?:convention|decision|architecture|invariant)\s*:\s*([^\n]{4,240})/i,
	/\b(avoid\s+(?:using\s+)?[^.!?\n]{3,200})/i,
];

function getStateFilePath(cwd: string): string {
	return path.join(getProjectMemoryDir(cwd), ".dream-state.json");
}

function getLockFilePath(cwd: string): string {
	return path.join(getProjectMemoryDir(cwd), ".dream.lock");
}

export async function getAutoDreamState(cwd: string): Promise<AutoDreamState | null> {
	try {
		const raw = await fsp.readFile(getStateFilePath(cwd), "utf8");
		const parsed = JSON.parse(raw) as AutoDreamState;
		if (typeof parsed.lastDreamAt === "number" && Array.isArray(parsed.processedSessionIds)) {
			return parsed;
		}
	} catch {}
	return null;
}

async function acquireDreamLock(lockPath: string, nowMs: number): Promise<boolean> {
	await fsp.mkdir(path.dirname(lockPath), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = await fsp.open(lockPath, "wx");
			await fd.writeFile(JSON.stringify({ pid: process.pid, createdAt: nowMs }));
			await fd.close();
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") return false;
			try {
				const st = await fsp.stat(lockPath);
				if (nowMs - st.mtimeMs > DEFAULT_DREAM_LOCK_STALE_MS) {
					await fsp.unlink(lockPath).catch(() => {});
					continue;
				}
			} catch {
				continue;
			}
			return false;
		}
	}
	return false;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type?: string; text?: string } => Boolean(block && typeof block === "object"))
		.filter(block => block.type === "text" && typeof block.text === "string")
		.map(block => block.text as string)
		.join("\n");
}

function extractFactsFromText(text: string, timestamp: number): CandidateFact[] {
	const results: CandidateFact[] = [];
	const segments = text
		.split("\n")
		.flatMap(l => l.split(/(?<=[.!?])\s+/))
		.map(l => l.trim())
		.filter(l => l.length > 0 && !l.startsWith("/"));

	for (const segment of segments) {
		for (const pattern of DIRECTIVE_PATTERNS) {
			const m = pattern.exec(segment);
			if (!m?.[1]) continue;
			const cleaned = m[1].trim().replace(/\.+$/, "");
			if (cleaned.length < 4) continue;
			results.push(classifyFact(cleaned, timestamp));
			break;
		}
	}
	return results;
}

function normalizeWords(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9\s]+/g, " ")
		.split(/\s+/)
		.filter(Boolean);
}

function jaccardSimilarity(aWords: string[], bWords: string[]): number {
	if (aWords.length === 0 || bWords.length === 0) return 0;
	const aSet = new Set(aWords);
	const bSet = new Set(bWords);
	let intersection = 0;
	for (const w of aSet) {
		if (bSet.has(w)) intersection++;
	}
	const union = aSet.size + bSet.size - intersection;
	return union === 0 ? 0 : intersection / union;
}

function classifyFact(rawText: string, timestamp: number): CandidateFact {
	const text = rawText.trim().replace(/^[-*]\s+/, "");
	const lower = text.toLowerCase();

	let polarity: "positive" | "negative" | undefined;
	let subject = "";

	const negMatch =
		/^(?:never use|do not use|don't use|avoid using|avoid|disable|never)\s+(.+)$/i.exec(lower);
	const posMatch =
		/^(?:always use|prefer using|prefer|must use|enable|use)\s+(.+)$/i.exec(lower);

	if (negMatch?.[1]) {
		polarity = "negative";
		subject = normalizeWords(negMatch[1]).join(" ");
	} else if (posMatch?.[1]) {
		polarity = "positive";
		subject = normalizeWords(posMatch[1]).join(" ");
	}

	return {
		text,
		timestamp,
		polarity,
		subjectKey: subject.length >= 2 ? subject : undefined,
	};
}

function parseSessionTranscriptFacts(filePath: string, fallbackTimestamp: number): CandidateFact[] {
	if (!fs.existsSync(filePath)) return [];
	const content = fs.readFileSync(filePath, "utf8");
	const extracted: CandidateFact[] = [];
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const entry = JSON.parse(trimmed) as {
				type?: string;
				timestamp?: string | number;
				message?: { role?: string; content?: unknown; timestamp?: number };
			};
			if (entry.type !== "message" || !entry.message) continue;
			if (entry.message.role !== "user" && entry.message.role !== "assistant") continue;
			const ts =
				typeof entry.message.timestamp === "number"
					? entry.message.timestamp
					: typeof entry.timestamp === "number"
						? entry.timestamp
						: typeof entry.timestamp === "string"
							? Date.parse(entry.timestamp) || fallbackTimestamp
							: fallbackTimestamp;
			const text = extractTextFromContent(entry.message.content);
			if (text) {
				extracted.push(...extractFactsFromText(text, ts));
			}
		} catch {
			// Skip malformed lines
		}
	}
	return extracted;
}

function mergeMemoryDocument(
	existingContent: string | null,
	facts: string[],
	supersededNorms: Set<string>,
): string {
	const bulletSection = facts.map(f => `- ${f}`).join("\n");
	const block = `${DREAM_START_MARKER}\n## Consolidated Memory (autoDream)\n\n${bulletSection}\n${DREAM_END_MARKER}`;

	if (!existingContent || !existingContent.trim()) {
		return `# Project Memory\n\n${block}\n`;
	}

	const startIdx = existingContent.indexOf(DREAM_START_MARKER);
	const endIdx = existingContent.indexOf(DREAM_END_MARKER);
	if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
		const before = existingContent.slice(0, startIdx).trimEnd();
		const after = existingContent.slice(endIdx + DREAM_END_MARKER.length).trimStart();
		const parts = [before, block, after].filter(Boolean);
		return `${parts.join("\n\n")}\n`;
	}

	// Preserve existing manually authored headings/notes that don't duplicate or get superseded by consolidated facts
	const normalizedFactSet = new Set(facts.map(f => normalizeWords(f).join(" ")));
	const keptLines = existingContent.split("\n").filter(line => {
		const t = line.trim();
		if (t.startsWith("- ") || t.startsWith("* ")) {
			const norm = normalizeWords(t.slice(2)).join(" ");
			if (normalizedFactSet.has(norm) || supersededNorms.has(norm)) return false;
		}
		return true;
	});
	const preservedBody = keptLines.join("\n").trimEnd();
	if (!preservedBody) {
		return `# Project Memory\n\n${block}\n`;
	}
	return `${preservedBody}\n\n${block}\n`;
}

/**
 * Run cross-session autoDream memory consolidation for a workspace.
 */
export async function runAutoDream(options: AutoDreamOptions): Promise<AutoDreamResult> {
	const nowMs = options.nowMs ?? Date.now();
	const cooldownMs = options.cooldownMs ?? DEFAULT_DREAM_COOLDOWN_MS;
	const minNewSessions = options.minNewSessions ?? DEFAULT_DREAM_MIN_SESSIONS;
	const maxFacts = options.maxFacts ?? DEFAULT_DREAM_MAX_FACTS;

	const existingState = await getAutoDreamState(options.cwd);
	const processedSet = new Set(existingState?.processedSessionIds ?? []);

	// Discover candidate session files
	const candidateFiles = new Set<string>(options.sessionFiles ?? []);
	if (options.sessionsDir && fs.existsSync(options.sessionsDir)) {
		try {
			for (const name of await fsp.readdir(options.sessionsDir)) {
				if (name.endsWith(".jsonl")) {
					candidateFiles.add(path.join(options.sessionsDir, name));
				}
			}
		} catch {}
	}
	const newSessionFiles = Array.from(candidateFiles).filter(f => !processedSet.has(f));

	if (!options.force) {
		if (existingState && nowMs - existingState.lastDreamAt < cooldownMs) {
			return {
				ran: false,
				reason: "cooldown",
				stats: existingState.lastStats ?? {
					factsBefore: 0,
					factsAfter: 0,
					added: 0,
					deduplicated: 0,
					contradictionsResolved: 0,
					sessionsScanned: 0,
				},
			};
		}
		const hasExtra = (options.additionalFacts?.length ?? 0) > 0;
		if (!hasExtra && newSessionFiles.length < minNewSessions) {
			return {
				ran: false,
				reason: "insufficient_sessions",
				stats: existingState?.lastStats ?? {
					factsBefore: 0,
					factsAfter: 0,
					added: 0,
					deduplicated: 0,
					contradictionsResolved: 0,
					sessionsScanned: 0,
				},
			};
		}
	}

	const lockPath = getLockFilePath(options.cwd);
	const locked = await acquireDreamLock(lockPath, nowMs);
	if (!locked) {
		return {
			ran: false,
			reason: "locked",
			stats: existingState?.lastStats ?? {
				factsBefore: 0,
				factsAfter: 0,
				added: 0,
				deduplicated: 0,
				contradictionsResolved: 0,
				sessionsScanned: 0,
			},
		};
	}

	try {
		const existingMem = await loadProjectMemory(options.cwd);
		const existingFacts = (existingMem?.facts ?? []).map((f, idx) =>
			classifyFact(f, Math.max(1, (existingState?.lastDreamAt ?? 1) + idx)),
		);

		const gathered: CandidateFact[] = [...existingFacts];
		const filesToScan = options.force ? Array.from(candidateFiles) : newSessionFiles;
		for (const sf of filesToScan) {
			gathered.push(...parseSessionTranscriptFacts(sf, nowMs));
		}
		for (const item of options.additionalFacts ?? []) {
			if (typeof item === "string") {
				gathered.push(classifyFact(item, nowMs));
			} else if (item?.text?.trim()) {
				gathered.push(classifyFact(item.text, item.timestamp ?? nowMs));
			}
		}

		if (gathered.length === 0) {
			return {
				ran: false,
				reason: "no_facts",
				stats: {
					factsBefore: 0,
					factsAfter: 0,
					added: 0,
					deduplicated: 0,
					contradictionsResolved: 0,
					sessionsScanned: filesToScan.length,
				},
			};
		}

		// Sort ascending by timestamp so newer entries win conflicts and stay deterministic
		gathered.sort((a, b) => a.timestamp - b.timestamp);

		const kept: CandidateFact[] = [];
		const supersededNorms = new Set<string>();
		let deduplicated = 0;
		let contradictionsResolved = 0;

		for (const cand of gathered) {
			const candWords = normalizeWords(cand.text);
			if (candWords.length === 0) continue;

			// 1. Resolve polarity contradiction on matching subjectKey ("always X" vs "never X")
			if (cand.polarity && cand.subjectKey) {
				const opp = cand.polarity === "positive" ? "negative" : "positive";
				const conflictIdx = kept.findIndex(
					k => k.polarity === opp && k.subjectKey && k.subjectKey === cand.subjectKey,
				);
				if (conflictIdx !== -1) {
					supersededNorms.add(normalizeWords(kept[conflictIdx]!.text).join(" "));
					kept.splice(conflictIdx, 1, cand);
					contradictionsResolved++;
					continue;
				}
			}

			// 2. Exact / high-similarity deduplication
			const dupIdx = kept.findIndex(k => jaccardSimilarity(normalizeWords(k.text), candWords) >= 0.85);
			if (dupIdx !== -1) {
				// Keep the newer or more detailed representation
				if (cand.text.length >= kept[dupIdx].text.length) {
					supersededNorms.add(normalizeWords(kept[dupIdx]!.text).join(" "));
					kept[dupIdx] = cand;
				} else {
					supersededNorms.add(candWords.join(" "));
				}
				deduplicated++;
				continue;
			}

			kept.push(cand);
		}

		let finalFacts = kept.slice(-maxFacts).map(k => k.text);
		if (options.synthesizeFn && finalFacts.length > 0) {
			const synthesized = await options.synthesizeFn(finalFacts);
			if (Array.isArray(synthesized) && synthesized.length > 0) {
				finalFacts = synthesized.map(s => s.trim()).filter(Boolean).slice(0, maxFacts);
			}
		}

		const nextDoc = mergeMemoryDocument(existingMem?.content ?? null, finalFacts, supersededNorms);
		const memoryPath = await saveProjectMemory(nextDoc, options.cwd);

		const updatedProcessed = Array.from(new Set([...processedSet, ...filesToScan])).slice(-200);
		const existingNormSet = new Set(existingFacts.map(f => normalizeWords(f.text).join(" ")));
		const added = finalFacts.filter(f => !existingNormSet.has(normalizeWords(f).join(" "))).length;

		const stats: AutoDreamStats = {
			factsBefore: existingFacts.length,
			factsAfter: finalFacts.length,
			added,
			deduplicated,
			contradictionsResolved,
			sessionsScanned: filesToScan.length,
		};

		const nextState: AutoDreamState = {
			lastDreamAt: nowMs,
			processedSessionIds: updatedProcessed,
			lastStats: stats,
		};
		await fsp.writeFile(getStateFilePath(options.cwd), JSON.stringify(nextState, null, 2), "utf8");

		return {
			ran: true,
			reason: "consolidated",
			memoryPath,
			stats,
		};
	} finally {
		await fsp.unlink(lockPath).catch(() => {});
	}
}
