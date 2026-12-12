import { afterEach, describe, expect, it } from "bun:test";
import { WebHubServer } from "../../hub/web-hub-server";
import { BUILTIN_SLASH_COMMAND_DEFS, BUILTIN_SLASH_COMMANDS_INTERNAL, executeBuiltinSlashCommand } from "../builtin-registry";
import { handleBrowsercastCommand, stopActiveBrowsercast } from "../handlers/browsercast";

describe("/browsercast builtin slash command", () => {
	afterEach(async () => {
		await stopActiveBrowsercast();
	});

	it("is registered in BUILTIN_SLASH_COMMAND_DEFS without touching /live", () => {
		const def = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "browsercast");
		expect(def).toBeDefined();
		expect(def?.subcommands?.map(s => s.name)).toEqual(["start", "status", "stop"]);

		const liveDef = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "live");
		expect(liveDef).toBeDefined();

		const spec = BUILTIN_SLASH_COMMANDS_INTERNAL.find(c => c.name === "browsercast");
		expect(spec).toBeDefined();
		expect(typeof spec?.handleTui).toBe("function");
	});

	it("starts, reports status with /projector URL, and stops cleanly", async () => {
		const started = await handleBrowsercastCommand("start", {
			cwd: process.cwd(),
			openBrowser: false,
		});
		expect(started).toContain("http://127.0.0.1:");
		expect(started).toContain("/projector");

		const status = await handleBrowsercastCommand("status", {
			cwd: process.cwd(),
			openBrowser: false,
		});
		expect(status).toContain("Browsercast Projector running");
		expect(status).toContain("/projector");

		const stopped = await handleBrowsercastCommand("stop", {
			cwd: process.cwd(),
			openBrowser: false,
		});
		expect(stopped).toContain("Stopped Browsercast Projector");
	});

	it("executes via executeBuiltinSlashCommand in TUI mode without throwing", async () => {
		const statuses: string[] = [];
		let editorText = "/browsercast status";
		const handled = await executeBuiltinSlashCommand("/browsercast status", {
			ctx: {
				session: {},
				sessionManager: { getCwd: () => process.cwd() },
				showStatus: (text: string) => statuses.push(text),
				editor: { setText: (t: string) => (editorText = t) },
			},
			handleBackgroundCommand: () => {},
		} as any);
		expect(handled).toBe(true);
		expect(editorText).toBe("");
		expect(statuses[0]).toContain("Browsercast Projector is not running");
	});

	it("opens a window when none is open, then reuses the open window for additional sessions", async () => {
		const primaryHub = new WebHubServer({ port: 0, host: "127.0.0.1", cwd: process.cwd(), sessionId: "primary-test", sessionLabel: "Primary" });
		const startedPrimary = await primaryHub.start();
		const openedUrls: string[] = [];
		let ws: WebSocket | undefined;

		try {
			// 1. No window open yet -> opens once with ?session=
			const msg1 = await handleBrowsercastCommand("start", {
				cwd: "/tmp/SecondRepo",
				sessionId: "sec-tab-1",
				sessionLabel: "SecondRepo",
				primaryPort: startedPrimary.port,
				openBrowser: true,
				openUrlImpl: url => openedUrls.push(url),
			});
			expect(openedUrls).toHaveLength(1);
			expect(openedUrls[0]).toContain(`http://127.0.0.1:${startedPrimary.port}/projector?session=sec-tab-1`);
			expect(msg1).toContain("/projector");

			// 2. Simulate an open Browsercast window subscribing to the hub
			ws = new WebSocket(`ws://127.0.0.1:${startedPrimary.port}/ws`);
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("Hub WS timeout")), 3000);
				ws!.onopen = () => ws!.send(JSON.stringify({ type: "subscribe_projector_hub" }));
				ws!.onmessage = event => {
					const msg = JSON.parse(String(event.data));
					if (msg.type === "projector_sessions") {
						clearTimeout(timeout);
						resolve();
					}
				};
				ws!.onerror = err => {
					clearTimeout(timeout);
					reject(err);
				};
			});

			// 3. Re-running /browsercast (or another session) while window is open must NOT open a second window
			const msg2 = await handleBrowsercastCommand("start", {
				cwd: "/tmp/SecondRepo",
				sessionId: "sec-tab-1",
				sessionLabel: "SecondRepo",
				primaryPort: startedPrimary.port,
				openBrowser: true,
				openUrlImpl: url => openedUrls.push(url),
			});
			expect(openedUrls).toHaveLength(1);
			expect(msg2).toContain("existing window");

			const sessionsRes = await fetch(`${startedPrimary.url}/api/projector/sessions`);
			const sessionsJson = (await sessionsRes.json()) as { sessions: Array<{ id: string }> };
			expect(sessionsJson.sessions.map(s => s.id)).toContain("primary-test");
			expect(sessionsJson.sessions.map(s => s.id)).toContain("sec-tab-1");
		} finally {
			ws?.close();
			await stopActiveBrowsercast();
			await primaryHub.stop();
		}
	});
});
