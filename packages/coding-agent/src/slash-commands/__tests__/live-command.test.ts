import { afterEach, describe, expect, it } from "bun:test";
import {
	BUILTIN_SLASH_COMMAND_DEFS,
	BUILTIN_SLASH_COMMANDS_INTERNAL,
	executeBuiltinSlashCommand,
} from "../builtin-registry";
import { getActiveTuiLiveSession, setActiveTuiLiveSession } from "../../voice/live-session";

describe("/live builtin slash command", () => {
	afterEach(() => {
		const active = getActiveTuiLiveSession();
		if (active?.isRunning) active.stop();
		setActiveTuiLiveSession(undefined);
	});

	it("is registered in BUILTIN_SLASH_COMMAND_DEFS with both handle and handleTui", () => {
		const def = BUILTIN_SLASH_COMMAND_DEFS.find(c => c.name === "live");
		expect(def).toBeDefined();
		expect(def?.subcommands?.map(s => s.name)).toEqual(["start", "stop", "mute", "screen", "say", "status"]);

		const spec = BUILTIN_SLASH_COMMANDS_INTERNAL.find(c => c.name === "live");
		expect(spec).toBeDefined();
		expect(typeof spec?.handle).toBe("function");
		expect(typeof spec?.handleTui).toBe("function");
	});

	it("reports inactive status and clears editor via handleTui", async () => {
		const statuses: Array<{ text: string; dim?: boolean }> = [];
		let editorText = "/live status";
		const mockCtx: any = {
			session: { modelRegistry: { authStorage: undefined } },
			sessionManager: { getCwd: () => process.cwd() },
			settings: {},
			showStatus: (text: string, opts?: { dim?: boolean }) => {
				statuses.push({ text, dim: opts?.dim });
			},
			editor: {
				setText: (t: string) => {
					editorText = t;
				},
			},
			refreshSlashCommandState: () => {},
		};

		const handled = await executeBuiltinSlashCommand("/live status", {
			ctx: mockCtx,
			handleBackgroundCommand: () => {},
		});
		expect(handled).toBe(true);
		expect(editorText).toBe("");
		expect(statuses.length).toBe(1);
		expect(statuses[0]?.text).toContain("inactive");
		expect(statuses[0]?.dim).toBe(false);
	});

	it("validates /live say usage when no message or no active session", async () => {
		const statuses: string[] = [];
		const mockCtx: any = {
			session: { modelRegistry: { authStorage: undefined } },
			sessionManager: { getCwd: () => process.cwd() },
			settings: {},
			showStatus: (text: string) => statuses.push(text),
			editor: { setText: () => {} },
			refreshSlashCommandState: () => {},
		};

		await executeBuiltinSlashCommand("/live say", {
			ctx: mockCtx,
			handleBackgroundCommand: () => {},
		});
		expect(statuses.at(-1)).toContain("Usage: /live say <message>");

		await executeBuiltinSlashCommand("/live say hello", {
			ctx: mockCtx,
			handleBackgroundCommand: () => {},
		});
		expect(statuses.at(-1)).toContain("No active Gemini Live session");
	});
});
