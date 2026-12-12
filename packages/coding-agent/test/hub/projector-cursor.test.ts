import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
	inferAgentCursorFromTool,
	ProjectorBridge,
	type ProjectorAgentCursor,
} from "../../src/hub/projector-bridge";
import { renderProjectorHtml } from "../../src/hub/projector-ui";
import { WebHubServer } from "../../src/hub/web-hub-server";

describe("Browsercast live agent cursor and action state overlay", () => {
	const tmpDirs: string[] = [];
	const servers: WebHubServer[] = [];

	afterEach(async () => {
		for (const hub of servers.splice(0)) {
			await hub.stop().catch(() => undefined);
		}
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
		ProjectorBridge.resetForTest();
	});

	test("inferAgentCursorFromTool maps tool actions to cursor states and coordinates", () => {
		expect(inferAgentCursorFromTool("browser", { action: "open", url: "https://example.com" })).toEqual({
			state: "loading",
			label: "Open https://example.com",
		});
		expect(inferAgentCursorFromTool("browser", { action: "click_element", index: 4 })).toEqual({
			state: "clicking",
			label: "Click element #4",
		});
		expect(inferAgentCursorFromTool("desktop_control", { action: "click", x: 320, y: 180 })).toEqual({
			state: "clicking",
			label: "Desktop click",
			x: 320,
			y: 180,
		});
		expect(inferAgentCursorFromTool("desktop_accessibility", { action: "type", ref: "@s1:e2" })).toEqual({
			state: "typing",
			label: "Type in @s1:e2",
		});
	});

	test("ProjectorBridge tracks session events and streams projector_cursor over WebHubServer WebSocket", async () => {
		ProjectorBridge.resetForTest();
		const bridge = ProjectorBridge.getInstance();
		let sessionHandler: ((event: unknown) => void) | undefined;
		bridge.bindSession({
			subscribe: cb => {
				sessionHandler = cb;
				return () => {
					sessionHandler = undefined;
				};
			},
		});

		const seenCursors: ProjectorAgentCursor[] = [];
		const unsub = bridge.subscribe((type, payload) => {
			if (type === "projector_cursor") {
				seenCursors.push(payload as ProjectorAgentCursor);
			}
		});

		sessionHandler?.({ type: "agent_start" });
		sessionHandler?.({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "desktop_control",
			args: { action: "click", x: 0.45, y: 0.6 },
		});
		sessionHandler?.({ type: "agent_end" });
		unsub();

		expect(seenCursors.map(c => c.state)).toEqual(["thinking", "clicking", "done"]);
		expect(seenCursors[1]?.x).toBe(0.45);
		expect(seenCursors[1]?.y).toBe(0.6);

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-cursor-hub-"));
		tmpDirs.push(tmpDir);
		const hub = new WebHubServer({ port: 0, host: "127.0.0.1", cwd: tmpDir, agentDir: tmpDir });
		servers.push(hub);
		const started = await hub.start();

		const wsUrl = started.url.replace(/^http/, "ws") + "/ws";
		const received = await new Promise<ProjectorAgentCursor[]>((resolve, reject) => {
			const cursors: ProjectorAgentCursor[] = [];
			const ws = new WebSocket(wsUrl);
			const timer = setTimeout(() => reject(new Error("WebSocket cursor timeout")), 4000);
			ws.addEventListener("open", () => {
				ws.send(JSON.stringify({ type: "subscribe_projector" }));
			});
			ws.addEventListener("message", ev => {
				const msg = JSON.parse(String(ev.data)) as { type?: string; payload?: unknown };
				if (msg.type === "projector_cursor") {
					cursors.push(msg.payload as ProjectorAgentCursor);
					if (cursors.length === 1) {
						bridge.setAgentCursor({ state: "scrolling", label: "Feed", x: 0.5, y: 0.7 });
					} else {
						clearTimeout(timer);
						ws.close();
						resolve(cursors);
					}
				}
			});
			ws.addEventListener("error", () => {
				clearTimeout(timer);
				reject(new Error("WebSocket error"));
			});
		});

		expect(received[0]?.state).toBe("done");
		expect(received[1]?.state).toBe("scrolling");
		expect(received[1]?.label).toBe("Feed");

		const html = renderProjectorHtml();
		expect(html).toContain('id="agent-status-pill"');
		expect(html).toContain('id="agent-cursor"');
		expect(html).toContain("renderAgentCursor");
	});
});
