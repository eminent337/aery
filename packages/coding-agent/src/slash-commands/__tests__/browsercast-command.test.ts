import { afterEach, describe, expect, it } from "bun:test";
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
});
