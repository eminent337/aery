import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadReadableWhatsAppChats } from "@aryee337/aery/connectors/whatsapp";
import { getWhatsAppWebProfileDir, parseWhatsAppWebPrePlainText } from "@aryee337/aery/connectors/whatsapp-web";
import { WhatsAppTool } from "@aryee337/aery/tools/whatsapp";

describe("WhatsAppTool & Web connector", () => {
	let tmpDir: string;
	let authDir: string;
	let webProfileDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-whatsapp-test-"));
		authDir = path.join(tmpDir, "whatsapp-auth");
		webProfileDir = getWhatsAppWebProfileDir(authDir);
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("gates allow_read behind 1-click TUI approval popup so the agent cannot self-approve chats", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());

		const tool = new WhatsAppTool(undefined, authDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Deny";
				},
			},
		} as any;

		await expect(tool.execute("w0", { action: "allow_read", chat: "Dad❤" }, undefined, undefined, denyContext)).rejects.toThrow(
			'User denied enabling read access for WhatsApp chat "Dad❤".',
		);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain('Enable permanent read access for WhatsApp chat "Dad❤"?');
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");

		const approveContext = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => options[0],
			},
		} as any;
		const allowRes = await tool.execute("w1", { action: "allow_read", chat: "Dad❤" }, undefined, undefined, approveContext);
		expect((allowRes.details as { jid: string }).jid).toBe("Dad❤");
		expect(loadReadableWhatsAppChats(authDir)).toContain("Dad❤");

		const revokeRes = await tool.execute("w2", { action: "revoke_read", chat: "Dad❤" });
		expect((revokeRes.details as { jid: string }).jid).toBe("Dad❤");
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");
	});

	it("parses WhatsApp Web pre-plain-text timestamps and senders", () => {
		expect(parseWhatsAppWebPrePlainText("[05:56, 06/12/2026] Dad❤: ")).toEqual({
			timeLabel: "05:56, 06/12/2026",
			sender: "Dad❤",
		});
		expect(parseWhatsAppWebPrePlainText("")).toEqual({ timeLabel: "", sender: "" });
	});
});
