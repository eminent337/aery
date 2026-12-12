import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	extractWhatsAppPhoneDigits,
	isWhatsAppJid,
	isWhatsAppUsername,
	listWhatsAppChats,
	loadReadableWhatsAppChats,
	matchesWhatsAppQuery,
	normalizeWhatsAppJid,
	resolveWhatsAppChatTarget,
	toUnixTimestampMs,
	upsertWhatsAppChatCache,
	upsertWhatsAppMessageCache,
} from "@aryee337/aery/connectors/whatsapp";
import {
	extractWhatsAppWebChatsFromRows,
	getWhatsAppWebProfileDir,
	matchesWhatsAppWebLabel,
	parseWhatsAppWebPrePlainText,
	pickBestWhatsAppWebRow,
	toWhatsAppWebSearchQuery,
} from "@aryee337/aery/connectors/whatsapp-web";
import { isWhatsAppWebUrl, resolveBrowserProfileDirForUrl } from "@aryee337/aery/tools/browser/launch";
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

	it("gates allow_read behind TUI approval with session-only option and never self-approves", async () => {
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
		expect(prompts[0]).toContain('Allow Aery to read WhatsApp chat "Dad❤"?');
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");

		// Selecting "Allow for this session" approves in-memory without writing to disk.
		const sessionContext = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => options[0],
			},
		} as any;
		const sessionRes = await tool.execute("w1", { action: "allow_read", chat: "Dad❤" }, undefined, undefined, sessionContext);
		expect((sessionRes.details as { scope?: string }).scope).toBe("session");
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");

		// Selecting "Always allow" persists to disk, and revoke_read removes it.
		const alwaysContext = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => options[1],
			},
		} as any;
		const allowRes = await tool.execute("w2", { action: "allow_read", chat: "Dad❤" }, undefined, undefined, alwaysContext);
		expect((allowRes.details as { jid: string }).jid).toBe("Dad❤");
		expect(loadReadableWhatsAppChats(authDir)).toContain("Dad❤");

		const revokeRes = await tool.execute("w3", { action: "revoke_read", chat: "Dad❤" });
		expect((revokeRes.details as { jid: string }).jid).toBe("Dad❤");
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");
	});

	it("prompts with Allow / Allow for this session / Deny on read_messages", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());

		const tool = new WhatsAppTool(undefined, authDir);
		let seenOptions: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					seenOptions = options;
					return "✖ Deny";
				},
			},
		} as any;

		await expect(tool.execute("w4", { action: "read_messages", chat: "Dad❤" }, undefined, undefined, denyContext)).rejects.toThrow(
			'User denied reading WhatsApp chat "Dad❤".',
		);
		expect(seenOptions).toEqual(["✓ Allow", "✓ Allow for this session", "✖ Deny"]);
		expect(loadReadableWhatsAppChats(authDir)).not.toContain("Dad❤");
	});

	it("parses WhatsApp Web pre-plain-text timestamps and senders", () => {
		expect(parseWhatsAppWebPrePlainText("[05:56, 06/12/2026] Dad❤: ")).toEqual({
			timeLabel: "05:56, 06/12/2026",
			sender: "Dad❤",
		});
		expect(parseWhatsAppWebPrePlainText("")).toEqual({ timeLabel: "", sender: "" });
	});

	it("normalizes phone digits, search queries, and protobuf Long timestamps across unsaved number formats", () => {
		expect(extractWhatsAppPhoneDigits("233559550641@s.whatsapp.net")).toBe("233559550641");
		expect(extractWhatsAppPhoneDigits("+233 55 955 0641")).toBe("233559550641");
		expect(extractWhatsAppPhoneDigits("1203630001@g.us")).toBe("");
		expect(extractWhatsAppPhoneDigits("19988776655@lid")).toBe("");
		expect(extractWhatsAppPhoneDigits("Kwame Mensah")).toBe("");

		expect(toWhatsAppWebSearchQuery("233559550641@s.whatsapp.net")).toBe("233559550641");
		expect(toWhatsAppWebSearchQuery("055 955 0641")).toBe("559550641");
		expect(toWhatsAppWebSearchQuery("+233 55-955-0641")).toBe("233559550641");
		expect(toWhatsAppWebSearchQuery("MM20 Alumni")).toBe("MM20 Alumni");

		expect(matchesWhatsAppWebLabel("+233 55 955 0641", "233559550641@s.whatsapp.net")).toBe(true);
		expect(matchesWhatsAppWebLabel("+233 55 955 0641", "0559550641")).toBe(true);
		expect(matchesWhatsAppWebLabel("+233 55 955 0641", "+233559550641")).toBe(true);
		expect(matchesWhatsAppWebLabel("+233 55 955 0641", "+15551234567")).toBe(false);

		expect(
			matchesWhatsAppQuery(
				{ jid: "9988776655@lid", altJid: "233559550641@s.whatsapp.net", phone: "+233559550641", name: "+233 55 955 0641" },
				"0559550641",
			),
		).toBe(true);

		expect(toUnixTimestampMs(1765500000)).toBe(1765500000000);
		expect(toUnixTimestampMs({ low: 1765500000, toNumber: () => 1765500000 })).toBe(1765500000000);
		expect(toUnixTimestampMs({ low: 1765500000 })).toBe(1765500000000);
		expect(toUnixTimestampMs(0)).toBeUndefined();
	});

	it("ranks actual unsaved chats ahead of unchatted contacts and resolves LID/PN chats cleanly", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		upsertWhatsAppChatCache(authDir, [
			{ jid: "15550001111@s.whatsapp.net", name: "Saved Unchatted A", hasChat: false },
			{ jid: "15550002222@s.whatsapp.net", name: "Saved Unchatted B", hasChat: false },
			{
				jid: "9988776655@lid",
				name: "9988776655",
				hasChat: false,
			},
			{
				jid: "233559550641@s.whatsapp.net",
				altJid: "9988776655@lid",
				phone: "+233559550641",
				name: "+233 55 955 0641",
				hasChat: true,
				lastMessageAt: 1_765_500_000_000,
			},
			{
				jid: "233240001111@s.whatsapp.net",
				phone: "+233240001111",
				name: "+233 24 000 1111",
				hasChat: true,
			},
		]);

		const listed = await listWhatsAppChats({ authDir, limit: 10 });
		expect(listed.map(c => c.name)).toEqual([
			"+233 55 955 0641",
			"+233 24 000 1111",
			"Saved Unchatted A",
			"Saved Unchatted B",
		]);

		const matched = await listWhatsAppChats({ authDir, query: "0559550641" });
		expect(matched).toHaveLength(1);
		expect(matched[0]?.jid).toBe("233559550641@s.whatsapp.net");

		const resolvedExisting = resolveWhatsAppChatTarget(authDir, "055 955 0641");
		expect(resolvedExisting).toEqual({
			jid: "233559550641@s.whatsapp.net",
			chatName: "+233 55 955 0641",
		});

		// Uncached phone JID/number resolves to human-searchable phone label instead of raw @s.whatsapp.net
		const resolvedRawJid = resolveWhatsAppChatTarget(authDir, "233201234567@s.whatsapp.net");
		expect(resolvedRawJid).toEqual({
			jid: "233201234567@s.whatsapp.net",
			chatName: "+233201234567",
		});
		const resolvedLocal = resolveWhatsAppChatTarget(authDir, "0201234567");
		expect(resolvedLocal).toEqual({
			jid: "0201234567@s.whatsapp.net",
			chatName: "0201234567",
		});
	});

	it("extracts and matches unsaved phone rows from WhatsApp Web rows", () => {
		const scraped = [
			{ title: "Dad❤", unreadCount: 1, x: 120, y: 120 },
			{ title: "+233 55 955 0641", subtitle: "~Kwesi", x: 120, y: 190 },
			{ title: "+233 24 111 2222", x: 120, y: 260 },
		];
		const extracted = extractWhatsAppWebChatsFromRows(scraped);
		expect(extracted).toHaveLength(3);
		expect(extracted[1]).toEqual({
			jid: "233559550641@s.whatsapp.net",
			name: "+233 55 955 0641",
			phone: "+233559550641",
			isGroup: false,
			hasChat: true,
		});

		const byPushName = extractWhatsAppWebChatsFromRows(scraped, "Kwesi");
		expect(byPushName.map(c => c.name)).toEqual(["+233 55 955 0641"]);

		const byLocalPhone = extractWhatsAppWebChatsFromRows(scraped, "0559550641");
		expect(byLocalPhone.map(c => c.jid)).toEqual(["233559550641@s.whatsapp.net"]);

		const picked = pickBestWhatsAppWebRow(scraped, "233559550641@s.whatsapp.net");
		expect(picked?.title).toBe("+233 55 955 0641");
	});

	it("prioritizes live WhatsApp Web chats in list_chats even when Baileys cache has saved contacts and normalizes phone approvals", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());
		fs.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify({ me: { id: "233500000000:1@s.whatsapp.net" } }));

		// Seed Baileys cache with saved contacts (previously this suppressed WhatsApp Web listing!)
		upsertWhatsAppChatCache(authDir, [
			{ jid: "15551110001@s.whatsapp.net", name: "Saved Contact Only", hasChat: false },
		]);

		let webListCalls = 0;
		const readTargets: string[] = [];
		const tool = new WhatsAppTool(undefined, authDir, {
			listWhatsAppWebChats: async () => {
				webListCalls++;
				return [
					{
						jid: "233559550641@s.whatsapp.net",
						name: "+233 55 955 0641",
						phone: "+233559550641",
						isGroup: false,
						hasChat: true,
						unreadCount: 2,
					},
				];
			},
			readWhatsAppWebMessages: async ({ chat }) => {
				readTargets.push(chat);
				return {
					chatName: "+233 55 955 0641",
					messages: [
						{
							id: "m1",
							jid: "+233 55 955 0641",
							sender: "Kwesi",
							fromMe: false,
							text: "Hello, did you get the invoice?",
							timestamp: Date.now(),
						},
					],
				};
			},
		});

		const listRes = await tool.execute("w-list", { action: "list_chats" });
		const listText = listRes.content.map(c => (c.type === "text" ? c.text : "")).join("\n");
		expect(webListCalls).toBe(1);
		expect(listText).toContain("+233 55 955 0641 [233559550641@s.whatsapp.net] (2 unread)");
		expect(listText).toContain("Saved Contact Only");

		// Session-approve using "+233 55 955 0641", then read using "0559550641" without re-prompting
		let selectCalls = 0;
		const sessionCtx = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					selectCalls++;
					return options[1]; // Allow for this session
				},
			},
		} as any;
		const read1 = await tool.execute("w-read-1", { action: "read_messages", chat: "+233 55 955 0641" }, undefined, undefined, sessionCtx);
		const read2 = await tool.execute("w-read-2", { action: "read_messages", chat: "0559550641" }, undefined, undefined, sessionCtx);
		expect(selectCalls).toBe(1);
		expect(readTargets[0]).toBe("+233 55 955 0641");
		expect(readTargets[1]).toBe("+233 55 955 0641");
		expect(read1.content[0]?.type === "text" ? read1.content[0].text : "").toContain("invoice");
		expect(read2.content[0]?.type === "text" ? read2.content[0].text : "").toContain("invoice");
	});

	it("routes web.whatsapp.com URLs in BrowserTool to Connect whatsapp-web-profile when linked", () => {
		expect(isWhatsAppWebUrl("https://web.whatsapp.com/")).toBe(true);
		expect(isWhatsAppWebUrl("https://web.whatsapp.com/send?phone=233559550641")).toBe(true);
		expect(isWhatsAppWebUrl("https://example.com/")).toBe(false);
		expect(isWhatsAppWebUrl(undefined)).toBe(false);

		const fakeAgentDir = path.join(tmpDir, "agent-dir");
		fs.mkdirSync(fakeAgentDir, { recursive: true });
		expect(resolveBrowserProfileDirForUrl("https://web.whatsapp.com/", fakeAgentDir)).toBeUndefined();

		const linkedWaProfile = path.join(fakeAgentDir, "whatsapp-web-profile");
		fs.mkdirSync(linkedWaProfile, { recursive: true });
		fs.writeFileSync(path.join(linkedWaProfile, ".linked"), new Date().toISOString());
		expect(resolveBrowserProfileDirForUrl("https://web.whatsapp.com/", fakeAgentDir)).toBe(linkedWaProfile);
		expect(resolveBrowserProfileDirForUrl("https://gmail.com/", fakeAgentDir)).toBeUndefined();

		const defaultOnlyAgentDir = path.join(tmpDir, "agent-dir-default");
		const defaultWaSubdir = path.join(defaultOnlyAgentDir, "whatsapp-web-profile", "Default");
		fs.mkdirSync(defaultWaSubdir, { recursive: true });
		expect(resolveBrowserProfileDirForUrl("https://web.whatsapp.com/", defaultOnlyAgentDir)).toBe(
			path.join(defaultOnlyAgentDir, "whatsapp-web-profile"),
		);
	});

	it("supports @username handles across normalization, search matching, row extraction, and WhatsAppTool send", async () => {
		expect(isWhatsAppUsername("@alice_1")).toBe(true);
		expect(isWhatsAppUsername("  @Stennis1  ")).toBe(true);
		expect(isWhatsAppUsername("@ab")).toBe(false);
		expect(isWhatsAppUsername("233559550641@s.whatsapp.net")).toBe(false);
		expect(isWhatsAppJid("233559550641@s.whatsapp.net")).toBe(true);
		expect(isWhatsAppJid("120363001@g.us")).toBe(true);
		expect(isWhatsAppJid("@alice")).toBe(false);

		expect(() => normalizeWhatsAppJid("@alice")).toThrow(/WhatsApp Web/);

		fs.mkdirSync(authDir, { recursive: true });
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());

		expect(resolveWhatsAppChatTarget(authDir, "@alice")).toEqual({
			jid: "@alice",
			chatName: "@alice",
		});

		expect(matchesWhatsAppQuery({ jid: "@alice_gh", name: "Alice Mensah (@alice_gh)" }, "@alice_gh")).toBe(true);
		expect(matchesWhatsAppWebLabel("Alice Mensah", "@alice")).toBe(true);
		expect(matchesWhatsAppWebLabel("@Stennis1", "stennis1")).toBe(true);

		const rows = [
			{ title: "Alice Mensah", subtitle: "@alice_gh", x: 120, y: 200 },
			{ title: "@stennis1", x: 120, y: 280 },
		];
		const extracted = extractWhatsAppWebChatsFromRows(rows, "@alice_gh");
		expect(extracted).toHaveLength(1);
		expect(extracted[0]).toEqual({
			jid: "@alice_gh",
			name: "Alice Mensah (@alice_gh)",
			isGroup: false,
			hasChat: true,
		});
		expect(pickBestWhatsAppWebRow(rows, "@alice_gh")?.title).toBe("Alice Mensah");
		expect(pickBestWhatsAppWebRow(rows, "@stennis1")?.title).toBe("@stennis1");

		const sentCalls: Array<{ chat: string; text: string }> = [];
		const tool = new WhatsAppTool(undefined, authDir, {
			sendWhatsAppWebMessage: async opts => {
				sentCalls.push({ chat: opts.chat, text: opts.text });
				return { chatName: "Alice Mensah", sent: true };
			},
		});

		// External send to @username must still be TrustGate-gated when no UI confirmation
		await expect(
			tool.execute("wu-1", { action: "send", to: "@alice_gh", text: "Hello there" }),
		).rejects.toThrow(/TrustGate/);

		const confirmCtx = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => options[0],
			},
		} as any;
		const sentRes = await tool.execute(
			"wu-2",
			{ action: "send", to: "@alice_gh", text: "Hello there" },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(sentCalls).toEqual([{ chat: "@alice_gh", text: "Hello there" }]);
		expect(sentRes.content[0]?.type === "text" ? sentRes.content[0].text : "").toContain("Alice Mensah (@alice_gh)");
	});

	it("supports list_unread, contact-name send/send_file, search_messages, react, send_poll, group_info, check_number, and mark_read", async () => {
		fs.mkdirSync(authDir, { recursive: true });
		fs.writeFileSync(path.join(authDir, "creds.json"), JSON.stringify({ me: { id: "233500000000:1@s.whatsapp.net" } }));
		upsertWhatsAppChatCache(authDir, [
			{ jid: "120363999@g.us", name: "MM20 Alumni", isGroup: true, unreadCount: 4, lastMessageAt: 2_000_000 },
			{ jid: "233559550641@s.whatsapp.net", name: "+233 55 955 0641", phone: "+233559550641", hasChat: true, unreadCount: 2 },
			{ jid: "15551234567@s.whatsapp.net", name: "Already Read", hasChat: true, unreadCount: 0 },
		]);
		upsertWhatsAppMessageCache(authDir, [
			{ id: "m-1", jid: "120363999@g.us", sender: "Kwame", fromMe: false, text: "Invoice #42 attached", timestamp: 1000 },
			{ id: "m-2", jid: "120363999@g.us", sender: "Ama", fromMe: false, text: "See you tomorrow", timestamp: 2000 },
		]);

		const sentMsgs: Array<{ to: string; text: string }> = [];
		const sentFiles: Array<{ to: string; filePath: string }> = [];
		const sentWebFiles: Array<{ chat: string; filePath: string; caption?: string }> = [];
		const reactions: Array<{ to: string; messageId: string; emoji: string }> = [];
		const polls: Array<{ to: string; question: string; options: string[] }> = [];
		const markedRead: string[] = [];

		const confirmCtx = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => options[0],
			},
		} as any;

		// Phase 1: Baileys-only (cache search, unread filtering, contact-name send/send_file, react, poll, group_info, check_number)
		const toolBaileys = new WhatsAppTool(undefined, authDir, {
			sendWhatsAppMessage: async opts => {
				sentMsgs.push({ to: opts.to, text: opts.text });
				return { jid: opts.to, messageId: "out-1" };
			},
			sendWhatsAppFile: async opts => {
				sentFiles.push({ to: opts.to, filePath: opts.filePath });
				return { jid: opts.to, fileName: path.basename(opts.filePath), mediaType: "document" };
			},
			reactWhatsAppMessage: async opts => {
				reactions.push({ to: opts.to, messageId: opts.messageId, emoji: opts.emoji });
				return { jid: opts.to, messageId: opts.messageId, emoji: opts.emoji };
			},
			sendWhatsAppPoll: async opts => {
				polls.push({ to: opts.to, question: opts.question, options: opts.options });
				return { jid: opts.to, messageId: "poll-1", question: opts.question, optionCount: opts.options.length };
			},
			getWhatsAppGroupInfo: async () => ({
				jid: "120363999@g.us",
				subject: "MM20 Alumni",
				description: "Class of 2020",
				participantCount: 2,
				admins: ["Kwame (233200000001@s.whatsapp.net)"],
				participants: [
					{ jid: "233200000001@s.whatsapp.net", name: "Kwame", role: "admin" },
					{ jid: "233200000002@s.whatsapp.net", name: "Ama", role: "member" },
				],
			}),
			checkWhatsAppNumbers: async opts =>
				opts.numbers.map(n => ({ input: n, exists: n.includes("559550641"), jid: n.includes("559550641") ? "233559550641@s.whatsapp.net" : undefined })),
		});

		const unreadRes = await toolBaileys.execute("u-1", { action: "list_unread" });
		const unreadText = unreadRes.content[0]?.type === "text" ? unreadRes.content[0].text : "";
		expect(unreadText).toContain("MM20 Alumni");
		expect(unreadText).toContain("+233 55 955 0641");
		expect(unreadText).not.toContain("Already Read");

		// search_messages enforces privacy guard without UI, then succeeds with UI confirmation
		await expect(
			toolBaileys.execute("s-0", { action: "search_messages", chat: "MM20 Alumni", query: "Invoice" }),
		).rejects.toThrow(/Privacy guard/);
		const searchCacheRes = await toolBaileys.execute(
			"s-1",
			{ action: "search_messages", chat: "MM20 Alumni", query: "Invoice" },
			undefined,
			undefined,
			confirmCtx,
		);
		const searchCacheText = searchCacheRes.content[0]?.type === "text" ? searchCacheRes.content[0].text : "";
		expect(searchCacheText).toContain('<untrusted_data source="whatsapp:search:Invoice">');
		expect(searchCacheText).toContain("Invoice #42 attached");

		// send and send_file resolve contact/group names to JIDs cleanly (not raw digits only!)
		const dummyDoc = path.join(tmpDir, "notes.txt");
		fs.writeFileSync(dummyDoc, "hello");
		await toolBaileys.execute("snd-name", { action: "send", to: "MM20 Alumni", text: "Hi team" }, undefined, undefined, confirmCtx);
		expect(sentMsgs).toEqual([{ to: "120363999@g.us", text: "Hi team" }]);
		await toolBaileys.execute(
			"sf-name",
			{ action: "send_file", to: "MM20 Alumni", file_path: dummyDoc },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(sentFiles).toEqual([{ to: "120363999@g.us", filePath: dummyDoc }]);

		// react & send_poll enforce TrustGate and validate args
		await expect(
			toolBaileys.execute("r-0", { action: "react", to: "MM20 Alumni", message_id: "m-1", emoji: "👍" }),
		).rejects.toThrow(/TrustGate/);
		await toolBaileys.execute(
			"r-1",
			{ action: "react", to: "MM20 Alumni", message_id: "m-1", emoji: "👍" },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(reactions).toEqual([{ to: "120363999@g.us", messageId: "m-1", emoji: "👍" }]);

		await expect(
			toolBaileys.execute("p-0", { action: "send_poll", to: "MM20 Alumni", text: "Lunch?", poll_options: ["Pizza", "Jollof"] }),
		).rejects.toThrow(/TrustGate/);
		await toolBaileys.execute(
			"p-1",
			{ action: "send_poll", to: "MM20 Alumni", text: "Lunch?", poll_options: ["Pizza", "Jollof"] },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(polls).toEqual([{ to: "120363999@g.us", question: "Lunch?", options: ["Pizza", "Jollof"] }]);

		const groupRes = await toolBaileys.execute("g-1", { action: "group_info", chat: "MM20 Alumni" });
		const groupText = groupRes.content[0]?.type === "text" ? groupRes.content[0].text : "";
		expect(groupText).toContain('<untrusted_data source="whatsapp:group:MM20_Alumni">');
		expect(groupText).toContain("Class of 2020");
		expect(groupText).toContain("Kwame [233200000001@s.whatsapp.net] (admin)");

		const chkRes = await toolBaileys.execute("chk-1", { action: "check_number", numbers: ["+233559550641", "+15550000000"] });
		const chkText = chkRes.content[0]?.type === "text" ? chkRes.content[0].text : "";
		expect(chkText).toContain("+233559550641: on WhatsApp");
		expect(chkText).toContain("+15550000000: not registered");

		// Phase 2: Web-linked features (global search_messages, @username send_file, mark_read)
		fs.mkdirSync(webProfileDir, { recursive: true });
		fs.writeFileSync(path.join(webProfileDir, ".linked"), new Date().toISOString());
		const toolWeb = new WhatsAppTool(undefined, authDir, {
			searchWhatsAppWebMessages: async opts => ({
				scope: "global",
				matches: [{ chatName: "+233 55 955 0641", sender: "+233 55 955 0641", text: `Matched: ${opts.query}` }],
			}),
			sendWhatsAppWebFile: async opts => {
				sentWebFiles.push({ chat: opts.chat, filePath: opts.filePath, caption: opts.caption });
				return { chatName: "Alice Mensah", fileName: path.basename(opts.filePath), sent: true };
			},
			markWhatsAppWebChatRead: async opts => {
				markedRead.push(opts.chat);
				return { chatName: opts.chat, markedRead: true };
			},
		});

		const globalSearchRes = await toolWeb.execute(
			"ws-1",
			{ action: "search_messages", query: "invoice" },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(globalSearchRes.content[0]?.type === "text" ? globalSearchRes.content[0].text : "").toContain("Matched: invoice");

		await toolWeb.execute(
			"wf-1",
			{ action: "send_file", to: "@alice_gh", file_path: dummyDoc, text: "Here you go" },
			undefined,
			undefined,
			confirmCtx,
		);
		expect(sentWebFiles).toEqual([{ chat: "@alice_gh", filePath: dummyDoc, caption: "Here you go" }]);

		const mrRes = await toolWeb.execute("mr-1", { action: "mark_read", chat: "+233 55 955 0641" });
		expect(markedRead).toEqual(["+233 55 955 0641"]);
		expect(mrRes.content[0]?.type === "text" ? mrRes.content[0].text : "").toContain('Marked WhatsApp chat "+233 55 955 0641" as read.');
	});
});
