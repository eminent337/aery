/**
 * Claude-OS-inspired Minimal 4-Field Session State (`session-state.json`).
 *
 * Replaces multi-kilobyte resume blobs with a crisp 4-field checkpoint:
 *   { last_task, last_branch, stopped_at, one_liner }
 * Written on session dispose/handoff and surfaced in `/resume` so you can
 * immediately see what a workspace was doing before resuming.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CompactSessionState {
	last_task: string;
	last_branch: string;
	stopped_at: string;
	one_liner: string;
}

export function getCompactSessionStatePath(cwd = process.cwd()): string {
	return path.join(cwd, ".aery", "session-state.json");
}

async function detectCurrentBranch(cwd: string): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
			cwd,
			timeout: 1500,
		});
		return stdout.trim() || "detached";
	} catch {
		return "none";
	}
}

export async function saveCompactSessionState(
	cwd: string,
	input: {
		lastTask: string;
		oneLiner?: string;
		lastBranch?: string;
		stoppedAt?: string;
	},
): Promise<CompactSessionState> {
	const cleanTask = input.lastTask.replace(/\s+/g, " ").trim().slice(0, 140) || "Interactive session";
	const cleanOneLiner = (input.oneLiner ?? cleanTask).replace(/\s+/g, " ").trim().slice(0, 180);
	const state: CompactSessionState = {
		last_task: cleanTask,
		last_branch: input.lastBranch ?? (await detectCurrentBranch(cwd)),
		stopped_at: input.stoppedAt ?? new Date().toISOString(),
		one_liner: cleanOneLiner,
	};

	const targetPath = getCompactSessionStatePath(cwd);
	await fs.mkdir(path.dirname(targetPath), { recursive: true });
	await fs.writeFile(targetPath, `${JSON.stringify(state, null, 2)}\n`, "utf-8");
	return state;
}

export async function loadCompactSessionState(cwd = process.cwd()): Promise<CompactSessionState | null> {
	try {
		const raw = await fs.readFile(getCompactSessionStatePath(cwd), "utf-8");
		const parsed = JSON.parse(raw) as Partial<CompactSessionState>;
		if (!parsed || typeof parsed.last_task !== "string" || typeof parsed.one_liner !== "string") {
			return null;
		}
		return {
			last_task: parsed.last_task,
			last_branch: typeof parsed.last_branch === "string" ? parsed.last_branch : "none",
			stopped_at: typeof parsed.stopped_at === "string" ? parsed.stopped_at : "",
			one_liner: parsed.one_liner,
		};
	} catch {
		return null;
	}
}

export function formatCompactSessionBanner(state: CompactSessionState): string {
	const branchTag = state.last_branch && state.last_branch !== "none" ? ` [${state.last_branch}]` : "";
	return `Last session${branchTag}: ${state.one_liner}`;
}
