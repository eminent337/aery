/**
 * Swarm Narrator & Stall Monitor.
 *
 * Inspects live workers in `AgentRegistry`, detects stalled workers whose
 * `lastActivity` exceeds the stall threshold, and synthesizes a structured
 * `view.json` overview for AI coordinators and WebHubServer (`/api/swarm`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentRef } from "../registry/agent-registry";

export const DEFAULT_SWARM_STALL_MS = 90_000;

export interface SwarmWorkerView {
	id: string;
	displayName: string;
	kind: "main" | "sub";
	parentId?: string;
	status: string;
	idleMs: number;
	stalled: boolean;
	currentTool?: string;
	lastIntent?: string;
}

export interface SwarmAttentionItem {
	id: string;
	kind: "stall" | "aborted";
	severity: "high" | "medium";
	workerId: string;
	title: string;
	why: string;
}

export interface SwarmView {
	version: 1;
	updatedAt: string;
	headline: string;
	counts: {
		total: number;
		running: number;
		idle: number;
		parked: number;
		aborted: number;
		stalled: number;
	};
	workers: SwarmWorkerView[];
	attention: SwarmAttentionItem[];
}

export function buildSwarmView(
	agents: readonly AgentRef[],
	options?: { stallThresholdMs?: number; now?: number },
): SwarmView {
	const now = options?.now ?? Date.now();
	const stallThresholdMs = Math.max(5_000, options?.stallThresholdMs ?? DEFAULT_SWARM_STALL_MS);

	const workers: SwarmWorkerView[] = [];
	const attention: SwarmAttentionItem[] = [];
	const counts = { total: agents.length, running: 0, idle: 0, parked: 0, aborted: 0, stalled: 0 };

	for (const a of agents) {
		if (a.status === "running") counts.running++;
		else if (a.status === "idle") counts.idle++;
		else if (a.status === "parked") counts.parked++;
		else if (a.status === "aborted") counts.aborted++;

		const idleMs = Math.max(0, now - a.lastActivity);
		const stalled = a.kind === "sub" && a.status === "running" && idleMs >= stallThresholdMs;
		if (stalled) {
			counts.stalled++;
			attention.push({
				id: `stall-${a.id}`,
				kind: "stall",
				severity: "high",
				workerId: a.id,
				title: `Worker "${a.displayName || a.id}" appears stalled (${Math.round(idleMs / 1000)}s without activity)`,
				why: a.currentTool
					? `Last seen running tool "${a.currentTool}". Check logs or nudge/abort the worker.`
					: "No tool or status update within threshold.",
			});
		} else if (a.kind === "sub" && a.status === "aborted") {
			attention.push({
				id: `aborted-${a.id}`,
				kind: "aborted",
				severity: "medium",
				workerId: a.id,
				title: `Worker "${a.displayName || a.id}" was aborted`,
				why: "Re-assign or clean up remaining work if needed.",
			});
		}

		workers.push({
			id: a.id,
			displayName: a.displayName,
			kind: a.kind,
			...(a.parentId ? { parentId: a.parentId } : {}),
			status: a.status,
			idleMs,
			stalled,
			...(a.currentTool ? { currentTool: a.currentTool } : {}),
			...(a.lastIntent ? { lastIntent: a.lastIntent } : {}),
		});
	}

	const subCount = workers.filter(w => w.kind === "sub").length;
	const headline =
		subCount === 0
			? "No active subagent workers."
			: counts.stalled > 0
				? `${counts.running} running (${counts.stalled} stalled), ${counts.idle} idle across ${subCount} workers.`
				: `${counts.running} running, ${counts.idle} idle across ${subCount} workers.`;

	return {
		version: 1,
		updatedAt: new Date(now).toISOString(),
		headline,
		counts,
		workers,
		attention,
	};
}

export function writeSwarmViewFile(agentDir: string, view: SwarmView): string {
	const outDir = path.join(agentDir, "swarm_view");
	fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
	const target = path.join(outDir, "view.json");
	const tmp = `${target}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(view, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	fs.renameSync(tmp, target);
	return target;
}
