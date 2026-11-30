/**
 * Dual-Model Orchestrator Router (Planner + Executor Roles).
 *
 * Inspired by Antigravity CLI v1.5.14 / v1.5.15 / App v2.36.0:
 * - Configure separate `Planner` and `Executor` models + thinking effort
 *   levels (defaulting to `"high"` when available).
 * - `/btw` side questions inherit the configured Orchestrator roles.
 * - If Planner and Executor select the exact same model and effort, collapses
 *   cleanly to single-agent execution on that chosen model.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type OrchestratorEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface OrchestratorRoleConfig {
	model: string;
	effort: OrchestratorEffort;
}

export interface OrchestratorConfig {
	planner: OrchestratorRoleConfig;
	executor: OrchestratorRoleConfig;
}

export const DEFAULT_ORCHESTRATOR_EFFORT: OrchestratorEffort = "high";

export class OrchestratorRouter {
	readonly #filePath: string;
	#config: OrchestratorConfig | null = null;

	constructor(filePath: string) {
		this.#filePath = filePath;
		this.#load();
	}

	#load(): void {
		if (!fs.existsSync(this.#filePath)) {
			this.#config = null;
			return;
		}
		try {
			const parsed = JSON.parse(fs.readFileSync(this.#filePath, "utf8")) as Partial<OrchestratorConfig>;
			if (parsed.planner?.model && parsed.executor?.model) {
				this.#config = {
					planner: {
						model: parsed.planner.model,
						effort: parsed.planner.effort ?? DEFAULT_ORCHESTRATOR_EFFORT,
					},
					executor: {
						model: parsed.executor.model,
						effort: parsed.executor.effort ?? DEFAULT_ORCHESTRATOR_EFFORT,
					},
				};
			}
		} catch {
			this.#config = null;
		}
	}

	getConfig(): OrchestratorConfig | null {
		return this.#config ? { planner: { ...this.#config.planner }, executor: { ...this.#config.executor } } : null;
	}

	setConfig(config: {
		plannerModel: string;
		executorModel: string;
		plannerEffort?: OrchestratorEffort;
		executorEffort?: OrchestratorEffort;
	}): OrchestratorConfig {
		this.#config = {
			planner: {
				model: config.plannerModel.trim(),
				effort: config.plannerEffort ?? DEFAULT_ORCHESTRATOR_EFFORT,
			},
			executor: {
				model: config.executorModel.trim(),
				effort: config.executorEffort ?? DEFAULT_ORCHESTRATOR_EFFORT,
			},
		};
		fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
		fs.writeFileSync(this.#filePath, JSON.stringify(this.#config, null, 2));
		return this.getConfig()!;
	}

	clear(): boolean {
		this.#config = null;
		if (!fs.existsSync(this.#filePath)) return false;
		fs.unlinkSync(this.#filePath);
		return true;
	}

	/**
	 * Returns true when Planner and Executor point to the exact same model
	 * (so the runtime runs as a single agent on that chosen model instead of
	 * splitting into two separate handoffs).
	 */
	isSingleAgentCollapsed(): boolean {
		if (!this.#config) return false;
		return (
			this.#config.planner.model === this.#config.executor.model &&
			this.#config.planner.effort === this.#config.executor.effort
		);
	}

	/**
	 * Resolve the model and thinking effort for a given turn role.
	 * Side questions (`btw`) inherit the active Orchestrator configuration
	 * (defaulting to the planner role for analytical side questions).
	 */
	resolveForRole(role: "planner" | "executor" | "btw"): OrchestratorRoleConfig | null {
		if (!this.#config) return null;
		if (role === "executor") return { ...this.#config.executor };
		return { ...this.#config.planner };
	}

	formatStatusLine(): string {
		if (!this.#config) return "Orchestrator: off";
		if (this.isSingleAgentCollapsed()) {
			return `Orchestrator: single (${this.#config.planner.model} @ ${this.#config.planner.effort})`;
		}
		return `Orchestrator: plan=${this.#config.planner.model}(${this.#config.planner.effort}) -> exec=${this.#config.executor.model}(${this.#config.executor.effort})`;
	}
}
