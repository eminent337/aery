import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildSwarmView, writeSwarmViewFile } from "@aryee337/aery/hub/swarm-narrator";
import type { AgentRef } from "@aryee337/aery/registry/agent-registry";
import { CronManageTool, SwarmWatchTool } from "@aryee337/aery/tools/ai-autonomous-tools";
import { RenderWidgetTool, sanitizeWidgetSlug, wrapWidgetHtml } from "@aryee337/aery/tools/render-widget";

describe("AI-native AGY feature parity (widgets, swarm watch, cron manage)", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-agy-feat-"));
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("renders and saves interactive HTML widgets with theme shell", async () => {
		expect(sanitizeWidgetSlug("QGIS Slope Chart!")).toBe("qgis-slope-chart");
		const wrapped = wrapWidgetHtml("Test <Chart>", "<div id='c'>ok</div>");
		expect(wrapped).toContain("<!DOCTYPE html>");
		expect(wrapped).toContain("Test &lt;Chart&gt;");
		expect(wrapped).toContain("--card-border");

		const tool = new RenderWidgetTool(undefined, tmpDir);
		const res = await tool.execute("rw1", {
			title: "Elevation Profile",
			html: "<canvas id='elev'></canvas>",
			open_hub: false,
		});
		const details = res.details as { id: string; filePath: string };
		expect(details.id).toBe("elevation-profile");
		expect(fs.existsSync(details.filePath)).toBe(true);
		expect(fs.readFileSync(details.filePath, "utf8")).toContain("<canvas id='elev'></canvas>");
	});

	it("detects stalled subagent workers in buildSwarmView and writes view.json", async () => {
		const now = 1_000_000;
		const agents: AgentRef[] = [
			{
				id: "Main",
				displayName: "Main",
				kind: "main",
				status: "running",
				session: null,
				sessionFile: null,
				createdAt: now - 10_000,
				lastActivity: now - 5_000,
			},
			{
				id: "worker-1",
				displayName: "Data Parser",
				kind: "sub",
				parentId: "Main",
				status: "running",
				session: null,
				sessionFile: null,
				createdAt: now - 200_000,
				lastActivity: now - 120_000,
				currentTool: "bash",
			},
			{
				id: "worker-2",
				displayName: "Reviewer",
				kind: "sub",
				parentId: "Main",
				status: "idle",
				session: null,
				sessionFile: null,
				createdAt: now - 50_000,
				lastActivity: now - 10_000,
			},
		];

		const view = buildSwarmView(agents, { stallThresholdMs: 90_000, now });
		expect(view.counts.total).toBe(3);
		expect(view.counts.stalled).toBe(1);
		expect(view.attention).toHaveLength(1);
		expect(view.attention[0]?.workerId).toBe("worker-1");
		expect(view.attention[0]?.kind).toBe("stall");

		const viewFile = writeSwarmViewFile(tmpDir, view);
		expect(fs.existsSync(viewFile)).toBe(true);
		const parsed = JSON.parse(fs.readFileSync(viewFile, "utf8")) as { counts: { stalled: number } };
		expect(parsed.counts.stalled).toBe(1);

		const watchTool = new SwarmWatchTool();
		const watchRes = await watchTool.execute("sw1", { write_view: false });
		expect((watchRes.content[0] as { text: string }).text).toContain("Swarm Overview:");
	});

	it("gates ai_cron_manage writes behind confirmation and lists cron jobs", async () => {
		const tool = new CronManageTool({} as any);
		const unconfirmed = await tool.execute("c1", { action: "add", schedule: "0 9 * * *" });
		expect((unconfirmed.details as { needsConfirmation?: boolean }).needsConfirmation).toBe(true);

		const listed = await tool.execute("c2", { action: "list" });
		expect((listed.content[0] as { text: string }).text.length).toBeGreaterThan(0);
	});
});
