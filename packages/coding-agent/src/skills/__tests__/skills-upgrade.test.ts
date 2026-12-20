import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BotRegistry, buildBotTurnPrompt } from "../../bots";
import { executeBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { auditSkills, formatSkillAuditReport, loadSkillPromptSnippet } from "../audit";
import { loadAerySkills } from "../loader";

describe("Aery Skills Upgrade (YAML loader, audit, snippet resolver, and Bot skills binding)", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-skills-upgrade-"));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("loadAerySkills parses multiline YAML descriptions, quoted names, and skill.json fallback", async () => {
		const skillsDir = path.join(tempDir, "skills");
		const yamlSkill = path.join(skillsDir, "multi-yaml");
		const jsonSkill = path.join(skillsDir, "json-fallback");
		fs.mkdirSync(yamlSkill, { recursive: true });
		fs.mkdirSync(jsonSkill, { recursive: true });

		fs.writeFileSync(
			path.join(yamlSkill, "SKILL.md"),
			`---\nname: "multi-yaml"\ndescription: >\n  Line one description\n  continued on line two.\n---\n# Body\nFollow these steps.\n`,
			"utf8",
		);
		fs.writeFileSync(
			path.join(jsonSkill, "skill.json"),
			JSON.stringify({ name: "json-skill", description: "Loaded from skill.json" }),
			"utf8",
		);

		const loaded = await loadAerySkills(skillsDir);
		expect(loaded).toHaveLength(2);
		const yaml = loaded.find(s => s.name === "multi-yaml");
		const json = loaded.find(s => s.name === "json-skill");
		expect(yaml?.description).toBe("Line one description continued on line two.");
		expect(json?.description).toBe("Loaded from skill.json");
	});

	it("auditSkills detects missing frontmatter, thin stubs, oversized skills, scripts/, and duplicates", () => {
		const projRoot = path.join(tempDir, "proj-skills");
		const userRoot = path.join(tempDir, "user-skills");

		// Healthy skill with scripts/
		const goodDir = path.join(projRoot, "good-skill");
		fs.mkdirSync(path.join(goodDir, "scripts"), { recursive: true });
		fs.writeFileSync(
			path.join(goodDir, "SKILL.md"),
			`---\nname: good-skill\ndescription: Well-formed skill\n---\n` + "line\n".repeat(45),
			"utf8",
		);

		// Duplicate in userRoot
		const dupDir = path.join(userRoot, "good-skill");
		fs.mkdirSync(dupDir, { recursive: true });
		fs.writeFileSync(
			path.join(dupDir, "SKILL.md"),
			`---\nname: good-skill\ndescription: Duplicate copy\n---\n` + "line\n".repeat(45),
			"utf8",
		);

		// Missing description + thin stub
		const badDir = path.join(projRoot, "broken-stub");
		fs.mkdirSync(badDir, { recursive: true });
		fs.writeFileSync(path.join(badDir, "SKILL.md"), "# No frontmatter\nJust text\n", "utf8");

		// Oversized skill (> 500 lines)
		const bigDir = path.join(projRoot, "huge-skill");
		fs.mkdirSync(bigDir, { recursive: true });
		fs.writeFileSync(
			path.join(bigDir, "SKILL.md"),
			`---\nname: huge-skill\ndescription: Too large\n---\n` + "detail\n".repeat(520),
			"utf8",
		);

		const report = auditSkills({
			roots: [
				{ source: "project", dir: projRoot },
				{ source: "personal", dir: userRoot },
			],
		});

		expect(report.total).toBe(4);
		expect(report.withScripts).toBe(1);
		expect(report.duplicates).toHaveLength(1);
		expect(report.duplicates[0]?.name).toBe("good-skill");
		expect(report.errors).toBe(2); // missing_name + missing_description on broken-stub
		expect(report.warnings).toBeGreaterThanOrEqual(4); // thin_stub + oversized + 2 duplicate warnings

		const formatted = formatSkillAuditReport(report);
		expect(formatted).toContain("Duplicates:");
		expect(formatted).toContain("good-skill");
		expect(formatted).toContain("broken-stub");
		expect(formatted).toContain("huge-skill");
	});

	it("auditSkills deduplicates symlinks to the same skill directory while still flagging real duplicate copies", () => {
		const rootA = path.join(tempDir, "root-a");
		const rootB = path.join(tempDir, "root-b");
		fs.mkdirSync(rootA, { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });

		const sharedSkillDir = path.join(rootA, "shared-skill");
		fs.mkdirSync(sharedSkillDir, { recursive: true });
		fs.writeFileSync(
			path.join(sharedSkillDir, "SKILL.md"),
			`---\nname: shared-skill\ndescription: Shared via symlink\n---\n` + "line\n".repeat(40),
			"utf8",
		);
		fs.symlinkSync(sharedSkillDir, path.join(rootB, "shared-skill"));

		const copyA = path.join(rootA, "copied-skill");
		const copyB = path.join(rootB, "copied-skill");
		fs.mkdirSync(copyA, { recursive: true });
		fs.mkdirSync(copyB, { recursive: true });
		fs.writeFileSync(
			path.join(copyA, "SKILL.md"),
			`---\nname: copied-skill\ndescription: Real copy A\n---\n` + "line\n".repeat(40),
			"utf8",
		);
		fs.writeFileSync(
			path.join(copyB, "SKILL.md"),
			`---\nname: copied-skill\ndescription: Real copy B\n---\n` + "line\n".repeat(40),
			"utf8",
		);

		const report = auditSkills({
			roots: [
				{ source: "project", dir: rootA },
				{ source: "aery", dir: rootB },
			],
		});

		const sharedEntries = report.entries.filter(e => e.name === "shared-skill");
		expect(sharedEntries).toHaveLength(1);
		expect(sharedEntries[0]?.findings).toHaveLength(0);

		const copiedEntries = report.entries.filter(e => e.name === "copied-skill");
		expect(copiedEntries).toHaveLength(2);
		expect(report.duplicates).toHaveLength(1);
		expect(report.duplicates[0]?.name).toBe("copied-skill");
	});

	it("loadSkillPromptSnippet strips frontmatter and truncates cleanly", () => {
		const dir = path.join(tempDir, "search-skills");
		const skillDir = path.join(dir, "sample-skill");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			`---\nname: sample-skill\ndescription: Sample\n---\n# Playbook\n` + "A".repeat(300),
			"utf8",
		);

		const snippet = loadSkillPromptSnippet("sample-skill", { searchDirs: [dir], maxChars: 60 });
		expect(snippet).not.toBeNull();
		expect(snippet?.content).not.toContain("description: Sample");
		expect(snippet?.content).toContain("# Playbook");
		expect(snippet?.content).toContain("(truncated)");
	});

	it("binds skills to built-in bots and injects Bound Skill Playbooks into bot turn prompts", () => {
		const reg = new BotRegistry({ botsDir: path.join(tempDir, "bots") });
		try {
			const mailbot = reg.get("mailbot")!;
			const geobot = reg.get("geobot")!;
			const jobbot = reg.get("jobbot")!;
			const socialbot = reg.get("socialbot")!;

			expect(mailbot.skills).toContain("gmail-outreach-triage");
			expect(geobot.skills).toContain("geospatial-gee-aerynel");
			expect(geobot.skills).toContain("colab-gpu-offload");
			expect(jobbot.skills).toContain("gmail-outreach-triage");
			expect(socialbot.skills).toContain("ai-humanizer");
			expect(socialbot.skills).toContain("linkedin-demo-studio");

			const geoPrompt = buildBotTurnPrompt(geobot, reg.getStore("geobot"), "Check Tarkwa slope", "tui");
			expect(geoPrompt).toContain("Bound Skill Playbooks:");
			expect(geoPrompt).toContain('<skill name="geospatial-gee-aerynel">');
			expect(geoPrompt).toContain("47821");

			const socialPrompt = buildBotTurnPrompt(socialbot, reg.getStore("socialbot"), "Draft post", "tui");
			expect(socialPrompt).toContain('<skill name="ai-humanizer">');
			expect(socialPrompt).toContain('<skill name="linkedin-demo-studio">');
		} finally {
			reg.closeAll();
		}
	});

	it("executes /skill audit through executeBuiltinSlashCommand", async () => {
		const outputs: string[] = [];
		const handled = await executeBuiltinSlashCommand("/skill audit", {
			ctx: {
				editor: { setText: () => {} },
				showStatus: (msg: string) => outputs.push(msg),
				sessionManager: { getCwd: () => "/home/aryee/aery/ai_agent" },
				session: { skills: [] },
			},
		} as never);
		expect(handled).toBe(true);
		expect(outputs.join("\n")).toContain("Skill Audit —");
	});
});
