import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getCachedMemoryHealth, searchAllMemoryScopes } from "../src/memory/memory-health";
import {
	formatCompactSessionBanner,
	loadCompactSessionState,
	saveCompactSessionState,
} from "../src/session/session-state-oneliner";

const tmpDirs: string[] = [];

afterEach(async () => {
	for (const d of tmpDirs.splice(0)) {
		await fs.rm(d, { recursive: true, force: true }).catch(() => {});
	}
});

describe("Claude-OS Parity: Cross-scope memory search, 24h health check & 4-field session state", () => {
	it("searchAllMemoryScopes ranks and deduplicates facts across MEMORY.md and .aery/agent-memory", async () => {
		const ws = await fs.mkdtemp(path.join(os.tmpdir(), "aery-claude-os-mem-"));
		tmpDirs.push(ws);

		await fs.writeFile(
			path.join(ws, "MEMORY.md"),
			[
				"# Project Memory",
				"- Always use JWT tokens with 15-minute expiry",
				"- Database uses SQLite WAL mode",
			].join("\n"),
			"utf-8",
		);
		await fs.mkdir(path.join(ws, ".aery", "agent-memory"), { recursive: true });
		await fs.writeFile(
			path.join(ws, ".aery", "agent-memory", "patterns.md"),
			[
				"# Patterns",
				"- Always use JWT tokens with 15-minute expiry",
				"- JWT refresh tokens rotate on every use",
			].join("\n"),
			"utf-8",
		);

		const hits = await searchAllMemoryScopes("JWT tokens", ws, { scopeFilter: "project" });
		expect(hits).toHaveLength(2);
		expect(hits[0].fact).toContain("JWT tokens");
		expect(hits[1].fact).toContain("JWT refresh tokens");
	});

	it("getCachedMemoryHealth detects duplicate facts and caches for 24h", async () => {
		const ws = await fs.mkdtemp(path.join(os.tmpdir(), "aery-claude-os-health-"));
		tmpDirs.push(ws);

		await fs.writeFile(
			path.join(ws, "MEMORY.md"),
			[
				"# Memory",
				"- Prefer bun test over jest",
				"- Prefer bun test over jest",
				"- Prefer bun test over jest",
				"- Prefer bun test over jest",
			].join("\n"),
			"utf-8",
		);

		const t0 = 1_700_000_000_000;
		const report1 = await getCachedMemoryHealth(ws, { now: t0 });
		expect(report1.duplicateCount).toBe(3);
		expect(report1.warnings.length).toBeGreaterThan(0);

		// Modify file; cached report within 24h should still be returned without re-scanning
		await fs.writeFile(path.join(ws, "MEMORY.md"), "# Memory\n- Clean\n", "utf-8");
		const cached = await getCachedMemoryHealth(ws, { now: t0 + 60_000 });
		expect(cached.checkedAt).toBe(t0);
		expect(cached.duplicateCount).toBe(3);

		// Past 24h -> re-computes
		const fresh = await getCachedMemoryHealth(ws, { now: t0 + 25 * 60 * 60 * 1000 });
		expect(fresh.duplicateCount).toBe(0);
		expect(fresh.warnings).toEqual([]);
	});

	it("saves, loads, and formats the 4-field compact session state", async () => {
		const ws = await fs.mkdtemp(path.join(os.tmpdir(), "aery-claude-os-sess-"));
		tmpDirs.push(ws);

		const saved = await saveCompactSessionState(ws, {
			lastTask: "Fix OAuth redirect",
			lastBranch: "main",
			stoppedAt: "2026-12-17T21:50:00Z",
			oneLiner: "Wired localhost callback; pending live test",
		});
		expect(saved).toEqual({
			last_task: "Fix OAuth redirect",
			last_branch: "main",
			stopped_at: "2026-12-17T21:50:00Z",
			one_liner: "Wired localhost callback; pending live test",
		});

		const loaded = await loadCompactSessionState(ws);
		expect(loaded).toEqual(saved);
		expect(formatCompactSessionBanner(loaded!)).toBe(
			"Last session [main]: Wired localhost callback; pending live test",
		);
	});
});
