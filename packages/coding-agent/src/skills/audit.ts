/**
 * Skill Health Audit & Bound-Skill Prompt Snippet Resolver.
 *
 * Audits installed skills across project, personal, and Aery user directories
 * for frontmatter completeness, thin stubs, oversized playbooks, helper scripts,
 * and duplicate names. Also resolves SKILL.md bodies for bot `skills:` bindings.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseFrontmatter } from "@aryee337/aery-utils";
import { getActiveSkills } from "../extensibility/skills";

export interface SkillAuditRoot {
	source: string;
	dir: string;
}

export interface SkillAuditFinding {
	level: "error" | "warn";
	code: "missing_name" | "missing_description" | "thin_stub" | "oversized" | "duplicate";
	message: string;
}

export interface SkillAuditEntry {
	name: string;
	source: string;
	filePath: string;
	description: string;
	lineCount: number;
	hasScripts: boolean;
	hasReferences: boolean;
	findings: SkillAuditFinding[];
}

export interface SkillAuditReport {
	roots: SkillAuditRoot[];
	total: number;
	healthy: number;
	errors: number;
	warnings: number;
	withScripts: number;
	duplicates: Array<{ name: string; paths: string[] }>;
	entries: SkillAuditEntry[];
}

const THIN_STUB_LINE_THRESHOLD = 35;
const OVERSIZED_LINE_THRESHOLD = 500;

export function defaultSkillAuditRoots(cwd = process.cwd()): SkillAuditRoot[] {
	const candidates: SkillAuditRoot[] = [
		{ source: "project", dir: path.join(cwd, ".agents", "skills") },
		{ source: "personal", dir: path.join(os.homedir(), ".agents", "skills") },
		{ source: "aery", dir: path.join(os.homedir(), ".aery", "skills") },
	];
	const seen = new Set<string>();
	const out: SkillAuditRoot[] = [];
	for (const root of candidates) {
		const resolved = path.resolve(root.dir);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		out.push({ source: root.source, dir: resolved });
	}
	return out;
}

function candidateSkillSearchDirs(cwd = process.cwd()): string[] {
	const candidates = [
		path.join(cwd, ".agents", "skills"),
		path.join(os.homedir(), ".agents", "skills"),
		path.join(os.homedir(), ".aery", "skills"),
	];
	// Walk up parent directories (e.g. from aery/packages/coding-agent to workspace root).
	let cursor = path.resolve(cwd);
	for (let i = 0; i < 4; i++) {
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		candidates.push(path.join(parent, ".agents", "skills"));
		cursor = parent;
	}
	const seen = new Set<string>();
	return candidates.filter(dir => {
		const resolved = path.resolve(dir);
		if (seen.has(resolved)) return false;
		seen.add(resolved);
		return true;
	});
}

export function auditSkills(options?: {
	cwd?: string;
	roots?: SkillAuditRoot[];
}): SkillAuditReport {
	const roots = options?.roots ?? defaultSkillAuditRoots(options?.cwd);
	const entries: SkillAuditEntry[] = [];
	const byName = new Map<string, SkillAuditEntry[]>();
	const seenRealPaths = new Set<string>();

	for (const root of roots) {
		if (!fs.existsSync(root.dir)) continue;
		let dirents: fs.Dirent[] = [];
		try {
			dirents = fs.readdirSync(root.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const dirent of dirents) {
			if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
			const skillDir = path.join(root.dir, dirent.name);
			const mdPath = path.join(skillDir, "SKILL.md");
			if (!fs.existsSync(mdPath)) continue;

			const realMdPath = (() => {
				try {
					return fs.realpathSync(mdPath);
				} catch {
					return path.resolve(mdPath);
				}
			})();
			if (seenRealPaths.has(realMdPath)) continue;
			seenRealPaths.add(realMdPath);

			let raw = "";
			try {
				raw = fs.readFileSync(mdPath, "utf8");
			} catch {
				continue;
			}
			const { frontmatter } = parseFrontmatter(raw, { location: mdPath, level: "off" });
			const fmName = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
			const fmDesc =
				typeof frontmatter.description === "string" ? frontmatter.description.replace(/\s+/g, " ").trim() : "";
			const name = fmName || dirent.name;
			const lineCount = raw.split(/\r?\n/).length;
			const hasScripts = fs.existsSync(path.join(skillDir, "scripts"));
			const hasReferences = fs.existsSync(path.join(skillDir, "references"));

			const findings: SkillAuditFinding[] = [];
			if (!fmName) {
				findings.push({
					level: "error",
					code: "missing_name",
					message: "Frontmatter is missing `name`.",
				});
			}
			if (!fmDesc) {
				findings.push({
					level: "error",
					code: "missing_description",
					message: "Frontmatter is missing `description`.",
				});
			}
			if (lineCount < THIN_STUB_LINE_THRESHOLD) {
				findings.push({
					level: "warn",
					code: "thin_stub",
					message: `Only ${lineCount} lines (< ${THIN_STUB_LINE_THRESHOLD}); consider adding concrete checklists or helper scripts.`,
				});
			}
			if (lineCount > OVERSIZED_LINE_THRESHOLD) {
				findings.push({
					level: "warn",
					code: "oversized",
					message: `${lineCount} lines (> ${OVERSIZED_LINE_THRESHOLD}); consider moving deep reference text into references/.`,
				});
			}

			const entry: SkillAuditEntry = {
				name,
				source: root.source,
				filePath: mdPath,
				description: fmDesc,
				lineCount,
				hasScripts,
				hasReferences,
				findings,
			};
			entries.push(entry);
			const group = byName.get(name) ?? [];
			group.push(entry);
			byName.set(name, group);
		}
	}

	const duplicates: Array<{ name: string; paths: string[] }> = [];
	for (const [name, group] of byName.entries()) {
		if (group.length > 1) {
			const paths = group.map(e => e.filePath);
			duplicates.push({ name, paths });
			for (const entry of group) {
				entry.findings.push({
					level: "warn",
					code: "duplicate",
					message: `Duplicate skill "${name}" found across ${group.length} locations.`,
				});
			}
		}
	}

	let errors = 0;
	let warnings = 0;
	let healthy = 0;
	let withScripts = 0;
	for (const entry of entries) {
		if (entry.hasScripts) withScripts += 1;
		const eCount = entry.findings.filter(f => f.level === "error").length;
		const wCount = entry.findings.filter(f => f.level === "warn").length;
		errors += eCount;
		warnings += wCount;
		if (eCount === 0 && wCount === 0) healthy += 1;
	}

	entries.sort((a, b) => a.name.localeCompare(b.name) || a.source.localeCompare(b.source));

	return {
		roots,
		total: entries.length,
		healthy,
		errors,
		warnings,
		withScripts,
		duplicates,
		entries,
	};
}

export function formatSkillAuditReport(report: SkillAuditReport): string {
	const lines: string[] = [
		`Skill Audit — ${report.total} scanned | ${report.healthy} healthy | ${report.withScripts} with scripts/ | ${report.errors} errors | ${report.warnings} warnings`,
	];

	if (report.duplicates.length > 0) {
		lines.push("", "Duplicates:");
		for (const dup of report.duplicates) {
			lines.push(`• ${dup.name}: ${dup.paths.join(" <-> ")}`);
		}
	}

	const flagged = report.entries.filter(e => e.findings.length > 0);
	if (flagged.length > 0) {
		lines.push("", "Findings:");
		for (const entry of flagged) {
			for (const f of entry.findings) {
				if (f.code === "duplicate") continue; // already listed above
				lines.push(`• [${f.level.toUpperCase()}] ${entry.name} (${entry.source}, ${entry.lineCount}L): ${f.message}`);
			}
		}
	} else if (report.duplicates.length === 0) {
		lines.push("", "All scanned skills look healthy.");
	}

	return lines.join("\n");
}

/**
 * Resolve a skill's instruction body (frontmatter stripped) for bot `skills:` bindings.
 */
export function loadSkillPromptSnippet(
	skillName: string,
	options?: { cwd?: string; maxChars?: number; searchDirs?: string[] },
): { name: string; filePath: string; content: string } | null {
	const target = skillName.trim();
	if (!target) return null;
	const maxChars = options?.maxChars ?? 2400;

	// 1. Check active session skills first (unless explicit searchDirs were supplied for isolation).
	if (!options?.searchDirs) {
		const active = getActiveSkills().find(s => s.name === target);
		if (active?.filePath && fs.existsSync(active.filePath)) {
			try {
				const raw = fs.readFileSync(active.filePath, "utf8");
				const { body } = parseFrontmatter(raw, { location: active.filePath, level: "off" });
				const trimmed = body.trim();
				const content = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n... (truncated)` : trimmed;
				return { name: active.name, filePath: active.filePath, content };
			} catch {
				// Fall through to filesystem roots.
			}
		}
	}

	// 2. Scan candidate skill directories.
	const dirs = options?.searchDirs ?? candidateSkillSearchDirs(options?.cwd);
	for (const dir of dirs) {
		const mdPath = path.join(dir, target, "SKILL.md");
		if (!fs.existsSync(mdPath)) continue;
		try {
			const raw = fs.readFileSync(mdPath, "utf8");
			const { body } = parseFrontmatter(raw, { location: mdPath, level: "off" });
			const trimmed = body.trim();
			const content = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}\n... (truncated)` : trimmed;
			return { name: target, filePath: mdPath, content };
		} catch {
			return null;
		}
	}

	return null;
}
