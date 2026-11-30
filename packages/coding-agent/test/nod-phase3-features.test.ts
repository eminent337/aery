import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { UnifiedThreadBridge } from "../src/connectors/unified-thread";
import { WhatsAppConnector } from "../src/connectors/whatsapp";
import { buildRedactedBugReport, formatBugReportMarkdown, redactDiagnosticText } from "../src/debug/bug-report";
import { ARTIFACT_NO_NETWORK_CSP, buildSandboxedArtifactIframe } from "../src/export/sandbox-artifact";
import { ProcedureCurator } from "../src/memory/procedure-curator";
import { generateDockerSandboxCompose, generateEgressFirewallScript } from "../src/security/docker-sandbox-spec";
import { SpendingLimitError, UsageLedger } from "../src/session/usage-ledger";
import { handleBudgetCommand, handleBugReportCommand } from "../src/slash-commands/helpers/nod-commands";
import { buildMorningCallBrief, findAvailableCalendarSlots, PersonalAppsTool } from "../src/tools/personal-apps";
import { ProcedureSkillsTool } from "../src/tools/procedure-skills";
import { detectLocalSpeechCapabilities } from "../src/voice/local-speech";

describe("Nod Phase 3 Aery Features (all 8 remaining capabilities)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-nod-phase3-"));
	});

	afterEach(() => {
		if (tempDir && fs.existsSync(tempDir)) {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("1. Self-learning ProcedureCurator strips PII, versions repairs, and works via ProcedureSkillsTool", async () => {
		const procPath = path.join(tempDir, "procedures.json");
		const curator = new ProcedureCurator(procPath);

		const v1 = curator.saveProcedure({
			id: "download-invoice",
			name: "Download Billing Invoice for alice@acme.com",
			domain: "billing.acme.com",
			description: "Fetch invoice PDF with token sk-1234567890abcdef",
			steps: [{ action: "Click Invoices tab", target: "a[href='/invoices']" }],
		});
		expect(v1.version).toBe(1);
		expect(v1.name).not.toContain("alice@acme.com");
		expect(v1.description).not.toContain("sk-1234567890abcdef");

		// Auto-repair bumps version and repairCount
		const v2 = curator.saveProcedure({
			id: "download-invoice",
			name: "Download Billing Invoice",
			domain: "billing.acme.com",
			description: "Updated selector after site redesign",
			steps: [
				{ action: "Open Billing menu" },
				{ action: "Click Export PDF", target: "button[data-testid='export-pdf']" },
			],
		});
		expect(v2.version).toBe(2);
		expect(v2.repairCount).toBe(1);

		const tool = new ProcedureSkillsTool(procPath);
		const found = await tool.execute("call-1", { action: "find", query: "invoice" });
		expect((found.content[0] as { text: string }).text).toContain("Export PDF");
	});

	test("2. WhatsAppConnector enforces JID allowlist and bridges to UnifiedThreadBridge", async () => {
		const bridge = new UnifiedThreadBridge(path.join(tempDir, "unified.db"));
		const sent: Array<{ jid: string; text: string }> = [];
		const tuiMessages: string[] = [];
		bridge.subscribe("tui", msg => {
			tuiMessages.push(msg.content);
		});

		const connector = new WhatsAppConnector({
			allowedJids: ["15551234567@s.whatsapp.net"],
			bridge,
			transport: {
				connect: async () => {},
				sendMessage: async (jid, text) => {
					sent.push({ jid, text });
				},
				disconnect: async () => {},
			},
			onPrompt: async text => `Echo: ${text}`,
		});

		try {
			await connector.start();
			const blocked = await connector.handleIncoming({ jid: "999999@s.whatsapp.net", text: "hack" });
			expect(blocked.handled).toBe(false);
			expect(sent.length).toBe(0);

			const ok = await connector.handleIncoming({ jid: "15551234567@s.whatsapp.net", text: "check server" });
			expect(ok.handled).toBe(true);
			expect(sent[0]?.text).toBe("Echo: check server");
			expect(tuiMessages).toContain("[WhatsApp] check server");
		} finally {
			await connector.stop();
			bridge.close();
		}
	});

	test("3. UsageLedger enforces monthly USD spending caps and exports Markdown reports via /budget", () => {
		const dbPath = path.join(tempDir, "usage.db");
		expect(handleBudgetCommand("set 5.00", dbPath)).toContain("$5.00");

		const ledger = new UsageLedger(dbPath);
		try {
			ledger.record({ provider: "anthropic", modelId: "claude-sonnet-4-6", inputTokens: 1000, outputTokens: 500, costUsd: 2.25 });
			expect(() => ledger.assertWithinMonthlyBudget()).not.toThrow();

			ledger.record({ provider: "anthropic", modelId: "claude-sonnet-4-6", inputTokens: 2000, outputTokens: 1000, costUsd: 3.0 });
			expect(() => ledger.assertWithinMonthlyBudget()).toThrow(SpendingLimitError);

			const report = handleBudgetCommand("report", dbPath);
			expect(report).toContain("LIMIT REACHED");
			expect(report).toContain("claude-sonnet-4-6");
		} finally {
			ledger.close();
		}
	});

	test("4. Docker Sandbox spec enforces cap_drop ALL, read_only browser, and iptables private CIDR blocks", () => {
		const firewall = generateEgressFirewallScript();
		expect(firewall).toContain("169.254.0.0/16");
		expect(firewall).toContain("127.0.0.0/8");
		expect(firewall).toContain("10.0.0.0/8");

		const compose = generateDockerSandboxCompose({ workspaceDir: "./.local/workspaces" });
		expect(compose).toContain("cap_drop: [ALL]");
		expect(compose).toContain("no-new-privileges:true");
		expect(compose).toContain("network_mode: service:workspace-network");
		expect(compose).toContain("read_only: true");
	});

	test("5. Offline Local Speech capability detection works deterministically", async () => {
		const none = await detectLocalSpeechCapabilities(() => null);
		expect(none.offlineReady).toBe(false);

		const withPiper = await detectLocalSpeechCapabilities(bin => (bin === "piper" ? "/usr/bin/piper" : null));
		expect(withPiper.offlineReady).toBe(true);
		expect(withPiper.ttsBinary).toBe("piper");
		expect(withPiper.sttBinary).toBeNull();
	});

	test("6. PersonalAppsTool computes exact calendar gaps with buffers and builds morning call briefs", async () => {
		// Touching intervals (10:00-11:00 and 11:00-12:00) do not overlap; 15m buffer shrinks gaps accurately
		const slots = findAvailableCalendarSlots({
			windowStart: "2026-11-30T09:00:00Z",
			windowEnd: "2026-11-30T14:00:00Z",
			busy: [
				{ start: "2026-11-30T10:00:00Z", end: "2026-11-30T11:00:00Z" },
				{ start: "2026-11-30T11:00:00Z", end: "2026-11-30T12:00:00Z" },
			],
			minDurationMinutes: 30,
			bufferMinutes: 15,
		});
		expect(slots.length).toBe(2);
		expect(slots[0]?.durationMinutes).toBe(45); // 09:00 -> 09:45
		expect(slots[1]?.durationMinutes).toBe(105); // 12:15 -> 14:00

		const brief = buildMorningCallBrief({
			meetingTitle: "Q4 Client Sync",
			meetingTime: "10:00 AM",
			attendees: ["Anna", "Sam"],
			recentMessages: ["Invoice #42 confirmed paid"],
		});
		expect(brief).toContain("# Call Brief: Q4 Client Sync");
		expect(brief).toContain("Invoice #42 confirmed paid");

		const tool = new PersonalAppsTool();
		const res = await tool.execute("call-2", {
			action: "call_brief",
			meeting_title: "Design Review",
			meeting_time: "2:00 PM",
		});
		expect((res.content[0] as { text: string }).text).toContain("Design Review");
	});

	test("7. Redacted Bug Report strips tokens, emails, URLs, and home paths", () => {
		const raw =
			'{"level":"error","msg":"Failed for alice@acme.com at /home/aryee/secret with Bearer sk-abcdefghijklmnop from https://internal.corp/api"}';
		const redacted = redactDiagnosticText(raw);
		expect(redacted).not.toContain("alice@acme.com");
		expect(redacted).not.toContain("sk-abcdefghijklmnop");
		expect(redacted).not.toContain("/home/aryee");
		expect(redacted).not.toContain("https://internal.corp/api");

		const report = buildRedactedBugReport({ recentLogLines: [raw], extraNotes: "Contact bob@test.io" });
		const md = formatBugReportMarkdown(report);
		expect(md).toContain("1 errors");
		expect(md).not.toContain("bob@test.io");

		const cmdOut = handleBugReportCommand("Bug on /home/aryee/app", path.join(tempDir, "no-logs"));
		expect(cmdOut).toContain("# Aery Redacted Diagnostic Report");
		expect(cmdOut).not.toContain("/home/aryee");
	});

	test("8. Sandboxed HTML Artifact iframe enforces no-network CSP and omits allow-same-origin", () => {
		const iframe = buildSandboxedArtifactIframe("<h1>Sales Chart</h1><script>console.log(1)</script>", "Sales");
		expect(iframe).toContain('sandbox="allow-scripts"');
		expect(iframe).not.toContain("allow-same-origin");
		expect(iframe).toContain("default-src &#39;none&#39;".replace("&#39;", "'").split(" ")[0]!);
		expect(ARTIFACT_NO_NETWORK_CSP).toContain("default-src 'none'");
	});
});
