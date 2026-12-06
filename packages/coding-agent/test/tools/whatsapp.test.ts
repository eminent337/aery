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

	it("allows and revokes WhatsApp Web contact names even when absent from Baileys cache", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());

		const tool = new WhatsAppTool(undefined, authDir);
		const allowRes = await tool.execute("w1", { action: "allow_read", chat: "Dad❤" });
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
