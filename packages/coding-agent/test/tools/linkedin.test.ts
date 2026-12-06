import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildDateCandidateValues,
	clearLinkedInAuth,
	clearStaleLinkedInLock,
	getLinkedInAuthStatus,
} from "@aryee337/aery/connectors/linkedin-browser";
import { LinkedInTool } from "@aryee337/aery/tools/linkedin";

describe("LinkedInTool & connector auth", () => {
	let tmpDir: string;
	let profileDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-linkedin-test-"));
		profileDir = path.join(tmpDir, "linkedin-browser-profile");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("reports disconnected status, reads linked marker, and disconnects cleanly", async () => {
		const tool = new LinkedInTool(undefined, profileDir);

		const s1 = await tool.execute("c1", { action: "status" });
		expect((s1.details as { linked: boolean }).linked).toBe(false);

		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(
			path.join(profileDir, ".linked.json"),
			JSON.stringify({ linked: true, name: "Peter Aryee", linkedAt: new Date().toISOString() }),
		);

		const status = getLinkedInAuthStatus(profileDir);
		expect(status.linked).toBe(true);
		expect(status.name).toBe("Peter Aryee");

		const s2 = await tool.execute("c2", { action: "status" });
		expect((s2.details as { linked: boolean; name?: string }).linked).toBe(true);
		expect((s2.details as { name?: string }).name).toBe("Peter Aryee");

		const d1 = await tool.execute("c3", { action: "disconnect" });
		expect((d1.details as { linked: boolean; removed: boolean }).removed).toBe(true);
		expect(fs.existsSync(profileDir)).toBe(false);
		expect(clearLinkedInAuth(profileDir)).toBe(false);
	});

	it("gates send_message and create_post behind 1-click TUI approval popup", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);

		let prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(
			tool.execute("c4", { action: "send_message", recipient: "Alice", text: "Hello" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn send_message.");

		await expect(
			tool.execute("c5", { action: "create_post", text: "Excited to share..." }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn create_post.");

		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("Send LinkedIn message to");
		expect(prompts[1]).toContain("Publish this LinkedIn post?");
	});

	it("validates and gates update_headline, update_about, add_skill, and add_experience behind 1-click approval", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(tool.execute("p0", { action: "update_headline" })).rejects.toThrow(/requires 'text'/);
		await expect(tool.execute("p1", { action: "update_about" })).rejects.toThrow(/requires 'text'/);
		await expect(tool.execute("p2", { action: "add_skill" })).rejects.toThrow(/requires 'skill'/);
		await expect(tool.execute("p3", { action: "add_experience", title: "Dev" })).rejects.toThrow(
			/requires 'title', 'company', and 'start_year'/,
		);

		await expect(
			tool.execute("p4", { action: "update_headline", text: "GeoAI Engineer" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn update_headline.");
		await expect(
			tool.execute("p5", { action: "update_about", text: "Building GeoAI systems." }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn update_about.");
		await expect(
			tool.execute("p6", { action: "add_skill", skill: "Geospatial AI" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn add_skill.");
		await expect(
			tool.execute(
				"p7",
				{ action: "add_experience", title: "GeoAI Engineer", company: "Acme", start_year: 2024 },
				undefined,
				undefined,
				denyContext,
			),
		).rejects.toThrow("User cancelled LinkedIn add_experience.");

		expect(prompts).toHaveLength(4);
		expect(prompts[0]).toContain("Update LinkedIn headline to:");
		expect(prompts[1]).toContain("Update LinkedIn About section");
		expect(prompts[2]).toContain('Add skill "Geospatial AI"');
		expect(prompts[3]).toContain('Add LinkedIn Experience: "GeoAI Engineer" at "Acme"');
	});

	it("validates and gates react_post, comment_post, and send_connection behind 1-click approval", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(tool.execute("s0", { action: "react_post" })).rejects.toThrow(/requires 'post_url'/);
		await expect(tool.execute("s1", { action: "comment_post", post_url: "https://linkedin.com/feed/update/1" })).rejects.toThrow(
			/requires both 'post_url' and 'text'/,
		);
		await expect(tool.execute("s2", { action: "send_connection" })).rejects.toThrow(/requires 'profile_url'/);

		await expect(
			tool.execute(
				"s3",
				{ action: "react_post", post_url: "https://linkedin.com/feed/update/1" },
				undefined,
				undefined,
				denyContext,
			),
		).rejects.toThrow("User cancelled LinkedIn react_post.");
		await expect(
			tool.execute(
				"s4",
				{ action: "comment_post", post_url: "https://linkedin.com/feed/update/1", text: "Great post!" },
				undefined,
				undefined,
				denyContext,
			),
		).rejects.toThrow("User cancelled LinkedIn comment_post.");
		await expect(
			tool.execute(
				"s5",
				{ action: "send_connection", profile_url: "https://linkedin.com/in/someone" },
				undefined,
				undefined,
				denyContext,
			),
		).rejects.toThrow("User cancelled LinkedIn send_connection.");

		expect(prompts).toHaveLength(3);
		expect(prompts[0]).toContain("Like LinkedIn post?");
		expect(prompts[1]).toContain("Comment on LinkedIn post");
		expect(prompts[2]).toContain("Send LinkedIn connection request to");
	});

	it("validates and gates edit_experience and delete_experience behind 1-click approval", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(tool.execute("e0", { action: "edit_experience" })).rejects.toThrow(/requires 'experience_id'/);
		await expect(tool.execute("e1", { action: "delete_experience" })).rejects.toThrow(/requires 'experience_id'/);

		await expect(
			tool.execute("e2", { action: "edit_experience", experience_id: "12345", title: "Senior GeoAI" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn edit_experience.");
		await expect(
			tool.execute("e3", { action: "delete_experience", experience_id: "12345" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn delete_experience.");

		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain('Save edits to LinkedIn Experience "12345"?');
		expect(prompts[1]).toContain('Delete LinkedIn Experience "12345"?');
	});

	it("validates and gates delete_skill and delete_post behind 1-click approval", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(tool.execute("k0", { action: "delete_skill" })).rejects.toThrow(/requires 'skill_id'/);
		await expect(tool.execute("k1", { action: "delete_post" })).rejects.toThrow(/requires 'post_url'/);

		await expect(
			tool.execute("k2", { action: "delete_skill", skill_id: "21" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn delete_skill.");
		await expect(
			tool.execute("k3", { action: "delete_post", post_url: "https://linkedin.com/feed/update/1" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn delete_post.");

		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain('Delete LinkedIn skill "21"?');
		expect(prompts[1]).toContain("Delete LinkedIn post?");
	});

	it("clears stale SingletonLock symlinks and reports live Chromium PIDs", () => {
		fs.mkdirSync(profileDir, { recursive: true });
		const lockPath = path.join(profileDir, "SingletonLock");

		// Dead PID symlink should be removed and return null.
		fs.symlinkSync("localhost-99999999", lockPath);
		expect(clearStaleLinkedInLock(profileDir)).toBeNull();
		expect(fs.existsSync(lockPath)).toBe(false);

		// Live PID symlink (current process) should be preserved and return its PID.
		fs.symlinkSync(`localhost-${process.pid}`, lockPath);
		expect(clearStaleLinkedInLock(profileDir)).toBe(process.pid);
		expect(fs.lstatSync(lockPath).isSymbolicLink()).toBe(true);
	});

	it("builds month and year candidate values for LinkedIn date controls", () => {
		expect(buildDateCandidateValues("month", 1)).toEqual(["1", "January", "Jan"]);
		expect(buildDateCandidateValues("month", 12)).toEqual(["12", "December", "Dec"]);
		expect(buildDateCandidateValues("year", 2025)).toEqual(["2025"]);
		expect(() => buildDateCandidateValues("month", 0)).toThrow(/Invalid LinkedIn month/);
		expect(() => buildDateCandidateValues("month", 13)).toThrow(/Invalid LinkedIn month/);
	});

	it("offers Allow / Allow profile edits for this session on profile edits but keeps per-action approval on posts", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);

		const seenOptions: string[][] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (_title: string, options: string[]) => {
					seenOptions.push(options);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(
			tool.execute("s-edit", { action: "edit_experience", experience_id: "123", title: "Lead" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn edit_experience.");
		await expect(
			tool.execute("s-post", { action: "create_post", text: "Hello" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn create_post.");

		expect(seenOptions[0]).toEqual(["✓ Allow", "✓ Allow profile edits for this session", "✖ Cancel"]);
		expect(seenOptions[1]).toEqual(["✓ Approve create_post", "✖ Cancel"]);
	});

	it("validates and gates add_education, add_publication, add_project, add_certification, and delete_section_item", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new LinkedInTool(undefined, profileDir);
		const prompts: string[] = [];
		const denyContext = {
			hasUI: true,
			ui: {
				select: async (title: string) => {
					prompts.push(title);
					return "✖ Cancel";
				},
			},
		} as any;

		await expect(tool.execute("sec0", { action: "add_education" })).rejects.toThrow(/requires 'school'/);
		await expect(tool.execute("sec1", { action: "add_publication" })).rejects.toThrow(/requires 'title'/);
		await expect(tool.execute("sec2", { action: "add_project" })).rejects.toThrow(/requires 'title'/);
		await expect(tool.execute("sec3", { action: "add_certification", title: "AWS" })).rejects.toThrow(/requires 'title'.*'company'/);
		await expect(tool.execute("sec4", { action: "list_section" })).rejects.toThrow(/requires 'section'/);
		await expect(tool.execute("sec5", { action: "delete_section_item", section: "projects" })).rejects.toThrow(
			/requires 'section' and 'item_id'/,
		);

		await expect(
			tool.execute("sec6", { action: "add_education", school: "UMaT", degree: "BSc" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn add_education.");
		await expect(
			tool.execute("sec7", { action: "add_publication", title: "GeoAI Preprint", publisher: "Zenodo" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn add_publication.");
		await expect(
			tool.execute("sec8", { action: "add_project", title: "aery_qgis" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn add_project.");
		await expect(
			tool.execute("sec9", { action: "add_certification", title: "ArcGIS Pro", company: "Esri" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn add_certification.");
		await expect(
			tool.execute("sec10", { action: "delete_section_item", section: "projects", item_id: "99" }, undefined, undefined, denyContext),
		).rejects.toThrow("User cancelled LinkedIn delete_section_item.");

		expect(prompts).toHaveLength(5);
		expect(prompts[0]).toContain('Add LinkedIn Education: "UMaT" (BSc)?');
		expect(prompts[1]).toContain('Add LinkedIn Publication: "GeoAI Preprint" (Zenodo)?');
		expect(prompts[2]).toContain('Add LinkedIn Project: "aery_qgis"?');
		expect(prompts[3]).toContain('Add LinkedIn Certification: "ArcGIS Pro" by "Esri"?');
		expect(prompts[4]).toContain('Delete LinkedIn projects entry "99"?');
	});
});
