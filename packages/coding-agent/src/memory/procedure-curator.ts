/**
 * Self-Learning Procedure Curator.
 *
 * Inspired by n8n Nod's `procedure-curator.ts`:
 * - Distills successful multi-step web/app workflows into reusable procedures
 *   stored in `~/.aery/agent/procedures.json`.
 * - Strips personal data (emails, phone numbers, tokens, long numeric IDs)
 *   before persisting so learned skills stay clean and shareable.
 * - Supports versioned auto-repair when a site selector or step changes.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface ProcedureStep {
	order: number;
	action: string;
	target?: string;
	notes?: string;
}

export interface LearnedProcedure {
	id: string;
	name: string;
	domain?: string;
	description: string;
	steps: ProcedureStep[];
	version: number;
	successCount: number;
	repairCount: number;
	createdAt: number;
	updatedAt: number;
}

interface ProcedureStoreData {
	version: 1;
	procedures: Record<string, LearnedProcedure>;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function stripPersonalData(text: string): string {
	return text
		.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>")
		.replace(/\b(?:sk-|ya29\.|ghp_|xox[baprs]-)[A-Za-z0-9._-]{8,}\b/g, "<secret>")
		.replace(/\+?\d[\d\s().-]{6,}\d/g, "<number>")
		.replace(/\b\d{6,}\b/g, "<id>")
		.trim();
}

export class ProcedureCurator {
	readonly #filePath: string;
	#data: ProcedureStoreData;

	constructor(filePath: string) {
		this.#filePath = filePath;
		this.#data = this.#load();
	}

	#load(): ProcedureStoreData {
		if (fs.existsSync(this.#filePath)) {
			try {
				const parsed = JSON.parse(fs.readFileSync(this.#filePath, "utf8")) as ProcedureStoreData;
				if (parsed && parsed.version === 1 && parsed.procedures) {
					return parsed;
				}
			} catch {
				// Fall through to empty store
			}
		}
		return { version: 1, procedures: {} };
	}

	#save(): void {
		fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
		fs.writeFileSync(this.#filePath, JSON.stringify(this.#data, null, 2), { mode: 0o600 });
	}

	saveProcedure(input: {
		id: string;
		name: string;
		domain?: string;
		description: string;
		steps: Array<{ action: string; target?: string; notes?: string }>;
	}): LearnedProcedure {
		const id = input.id.trim().toLowerCase();
		if (!SLUG_RE.test(id)) {
			throw new Error(`Invalid procedure id "${input.id}" (use lowercase a-z, 0-9, -, _)`);
		}
		if (input.steps.length === 0) {
			throw new Error("Procedure must have at least one step");
		}
		const existing = this.#data.procedures[id];
		const now = Date.now();
		const sanitizedSteps: ProcedureStep[] = input.steps.map((step, idx) => ({
			order: idx + 1,
			action: stripPersonalData(step.action),
			...(step.target ? { target: stripPersonalData(step.target) } : {}),
			...(step.notes ? { notes: stripPersonalData(step.notes) } : {}),
		}));

		const proc: LearnedProcedure = {
			id,
			name: stripPersonalData(input.name),
			...(input.domain ? { domain: input.domain.trim().toLowerCase() } : {}),
			description: stripPersonalData(input.description),
			steps: sanitizedSteps,
			version: (existing?.version ?? 0) + 1,
			successCount: (existing?.successCount ?? 0) + 1,
			repairCount: existing ? existing.repairCount + 1 : 0,
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};
		this.#data.procedures[id] = proc;
		this.#save();
		return proc;
	}

	get(id: string): LearnedProcedure | undefined {
		return this.#data.procedures[id.trim().toLowerCase()];
	}

	list(domain?: string): LearnedProcedure[] {
		const normalizedDomain = domain?.trim().toLowerCase();
		return Object.values(this.#data.procedures)
			.filter(p => !normalizedDomain || p.domain === normalizedDomain)
			.sort((a, b) => b.updatedAt - a.updatedAt);
	}

	find(query: string): LearnedProcedure[] {
		const terms = query
			.toLowerCase()
			.split(/\s+/)
			.filter(t => t.length >= 2);
		if (terms.length === 0) return this.list();
		return this.list().filter(proc => {
			const hay = `${proc.id} ${proc.name} ${proc.domain ?? ""} ${proc.description}`.toLowerCase();
			return terms.some(t => hay.includes(t));
		});
	}

	remove(id: string): boolean {
		const key = id.trim().toLowerCase();
		if (!(key in this.#data.procedures)) return false;
		delete this.#data.procedures[key];
		this.#save();
		return true;
	}
}
