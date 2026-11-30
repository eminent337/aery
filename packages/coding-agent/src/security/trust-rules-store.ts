/**
 * Persistent Standing Rules Store for TrustGate (`~/.aery/agent/trust-rules.json`).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { StandingRule } from "./trust-gate";

export interface SerializedStandingRule {
	id: string;
	pattern: string;
	effect: "allow" | "ask" | "forbid";
	description: string;
	createdAt: number;
}

export class TrustRulesStore {
	readonly #filePath: string;
	#rules: SerializedStandingRule[];

	constructor(filePath: string) {
		this.#filePath = filePath;
		this.#rules = this.#load();
	}

	#load(): SerializedStandingRule[] {
		if (!fs.existsSync(this.#filePath)) return [];
		try {
			const parsed = JSON.parse(fs.readFileSync(this.#filePath, "utf8")) as SerializedStandingRule[];
			return Array.isArray(parsed) ? parsed : [];
		} catch {
			return [];
		}
	}

	#save(): void {
		fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
		fs.writeFileSync(this.#filePath, JSON.stringify(this.#rules, null, 2), { mode: 0o600 });
	}

	list(): SerializedStandingRule[] {
		return [...this.#rules];
	}

	toStandingRules(): StandingRule[] {
		const out: StandingRule[] = [];
		for (const item of this.#rules) {
			try {
				out.push({
					id: item.id,
					actionPattern: new RegExp(item.pattern, "i"),
					effect: item.effect,
					description: item.description,
				});
			} catch {
				// Skip invalid regex patterns safely.
			}
		}
		return out;
	}

	add(input: { pattern: string; effect: "allow" | "ask" | "forbid"; description: string; id?: string }): SerializedStandingRule {
		// Validate regex before persisting
		new RegExp(input.pattern, "i");
		const entry: SerializedStandingRule = {
			id: input.id?.trim() || `rule-${crypto.randomBytes(4).toString("hex")}`,
			pattern: input.pattern,
			effect: input.effect,
			description: input.description.trim() || `${input.effect} ${input.pattern}`,
			createdAt: Date.now(),
		};
		this.#rules.push(entry);
		this.#save();
		return entry;
	}

	remove(id: string): boolean {
		const before = this.#rules.length;
		this.#rules = this.#rules.filter(r => r.id !== id);
		if (this.#rules.length !== before) {
			this.#save();
			return true;
		}
		return false;
	}
}
