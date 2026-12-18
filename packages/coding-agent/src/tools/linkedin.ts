/**
 * Built-in LinkedIn Tool.
 *
 * Allows Aery to:
 * - `status`: check whether LinkedIn is connected via persistent Chromium profile.
 * - `connect`: open a visible Chromium window to `linkedin.com/login` so the user signs in once.
 * - `disconnect`: unlink LinkedIn and clear `~/.aery/agent/linkedin-browser-profile/` (also available in `/settings -> Connect -> LinkedIn`).
 * - `read_profile`: read the user's own LinkedIn profile (`me`) or a specified profile URL.
 * - `search_jobs`: search LinkedIn Jobs by keyword and optional location.
 * - `read_messages`: read recent LinkedIn inbox threads and active conversation messages.
 * - `send_message`: send a LinkedIn message (gated by 1-click TUI approval / TrustGate).
 * - `create_post`: publish a LinkedIn feed post with optional single or multiple image attachments (`images` / `image_path`) or video (`video_path`) (gated by 1-click TUI approval / TrustGate).
 */

import * as path from "node:path";
import type { AgentTool, AgentToolContext, AgentToolResult } from "@aryee337/aery-core";
import { getAgentDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import {
	addLinkedInCertification,
	addLinkedInEducation,
	addLinkedInExperience,
	addLinkedInProject,
	addLinkedInPublication,
	addLinkedInSkill,
	clearLinkedInAuth,
	commentLinkedInPost,
	createLinkedInPost,
	deleteLinkedInExperience,
	deleteLinkedInPost,
	deleteLinkedInSectionItem,
	deleteLinkedInSkill,
	editLinkedInExperience,
	getLinkedInAuthStatus,
	getLinkedInProfileDir,
	listLinkedInExperience,
	listLinkedInSection,
	listLinkedInSkills,
	reactLinkedInPost,
	readLinkedInFeed,
	readLinkedInMessages,
	readLinkedInProfile,
	runLinkedInLogin,
	searchLinkedInJobs,
	sendLinkedInConnection,
	sendLinkedInMessage,
	updateLinkedInAbout,
	updateLinkedInHeadline,
	validateLinkedInImagePaths,
	validateLinkedInVideoPath,
} from "../connectors/linkedin-browser";
import type { ToolSession } from "../sdk";
import { TrustGate } from "../security/trust-gate";
import { TrustRulesStore } from "../security/trust-rules-store";
import { ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { wrapUntrustedData } from "./untrusted-envelope";

const linkedinSchema = z.object({
	action: z.enum([
		"status",
		"connect",
		"disconnect",
		"read_profile",
		"search_jobs",
		"read_messages",
		"send_message",
		"create_post",
		"delete_post",
		"read_feed",
		"react_post",
		"comment_post",
		"send_connection",
		"update_headline",
		"update_about",
		"add_skill",
		"list_skills",
		"delete_skill",
		"add_experience",
		"list_experience",
		"edit_experience",
		"delete_experience",
		"add_education",
		"add_publication",
		"add_project",
		"add_certification",
		"list_section",
		"delete_section_item",
	] as const),
	section: z
		.enum(["education", "publications", "projects", "certifications"] as const)
		.optional()
		.describe("Profile section for action='list_section' or 'delete_section_item'"),
	item_id: z.string().optional().describe("Item ID or editUrl from list_section for action='delete_section_item'"),
	school: z.string().optional().describe("School/University name for action='add_education'"),
	degree: z.string().optional().describe("Degree (e.g. 'Bachelor of Science') for action='add_education'"),
	field_of_study: z.string().optional().describe("Field of study (e.g. 'Geomatic Engineering') for action='add_education'"),
	grade: z.string().optional().describe("Grade / GPA / Honours (e.g. '81.69% CWA, First Class Honours') for action='add_education'"),
	activities: z.string().optional().describe("Activities and societies for action='add_education'"),
	publisher: z.string().optional().describe("Publisher / journal / repository (e.g. 'Zenodo') for action='add_publication'"),
	publication_date: z.string().optional().describe("Publication date in mm/dd/yyyy format for action='add_publication'"),
	url: z.string().optional().describe("Publication URL or Credential URL for add_publication / add_certification"),
	credential_id: z.string().optional().describe("Credential ID for action='add_certification'"),
	experience_id: z.string().optional().describe("Experience ID or editUrl from list_experience for edit_experience / delete_experience"),
	skill_id: z.string().optional().describe("Skill ID or editUrl from list_skills for action='delete_skill'"),
	profile_url: z.string().optional().describe("LinkedIn profile URL for action='read_profile' or 'send_connection'"),
	post_url: z.string().optional().describe("LinkedIn post URL for action='react_post', 'comment_post', or 'delete_post'"),
	query: z.string().optional().describe("Job search keywords for action='search_jobs'"),
	location: z.string().optional().describe("Optional location filter for action='search_jobs' or 'add_experience'"),
	recipient: z.string().optional().describe("Recipient name or profile URL for action='send_message'"),
	text: z.string().optional().describe("Body text for send_message, create_post, update_headline, update_about, or description for add_experience"),
	images: z
		.array(z.string())
		.max(20)
		.optional()
		.describe("Local image file path(s) to attach to action='create_post' (PNG, JPG, JPEG, WEBP, GIF; up to 20 images)."),
	image_path: z
		.string()
		.optional()
		.describe("Single local image file path to attach to action='create_post' (shorthand for images: [image_path])."),
	alt_texts: z
		.array(z.string())
		.max(20)
		.optional()
		.describe("Optional alt text for each image attached in action='create_post' (matched by index)."),
	video_path: z
		.string()
		.optional()
		.describe("Local video file path (regular or vertical short video) to attach to action='create_post' (.mp4, .mov, .webm, .m4v, .avi, .mkv). Cannot be combined with images/image_path."),
	skill: z.string().optional().describe("Skill name for action='add_skill'"),
	title: z.string().optional().describe("Job title for action='add_experience'"),
	company: z.string().optional().describe("Company name for action='add_experience'"),
	start_year: z.number().int().min(1950).max(2100).optional().describe("Start year for action='add_experience'"),
	start_month: z.number().int().min(1).max(12).optional().describe("Start month (1-12) for action='add_experience'"),
	end_year: z.number().int().min(1950).max(2100).optional().describe("End year for action='add_experience' (omit if current role)"),
	end_month: z.number().int().min(1).max(12).optional().describe("End month (1-12) for action='add_experience'"),
	limit: z.number().int().min(1).max(30).optional().describe("Max job results or message threads (default 15)"),
	confirm_token: z.string().optional().describe("One-shot TrustGate confirmation token for external write actions"),
});

export type LinkedInToolParams = z.infer<typeof linkedinSchema>;

export class LinkedInTool implements AgentTool<typeof linkedinSchema> {
	readonly name = "linkedin";
	readonly label = "LinkedIn";
	readonly loadMode = "discoverable";
	readonly summary = "Connect LinkedIn, read feed/profile/messages, search jobs, and post (text, images, video)/comment/react/connect/edit with approval";
	readonly description =
		"Interact with the user's connected LinkedIn account (status, connect, disconnect, read_feed, read_profile, search_jobs, read_messages, send_message, create_post, delete_post, react_post, comment_post, send_connection, update_headline, update_about, add_skill, list_skills, delete_skill, add_experience, list_experience, edit_experience, delete_experience, add_education, add_publication, add_project, add_certification, list_section, delete_section_item). " +
		"create_post supports single and multi-image uploads via 'images' or 'image_path' (plus optional 'alt_texts'), and regular or short video uploads via 'video_path'. " +
		"External writes require 1-click user approval. The user can also connect/disconnect anytime in /settings -> Connect -> LinkedIn.";
	readonly parameters = linkedinSchema;
	readonly strict = true;

	readonly #profileDir: string;
	readonly #cwd: string;
	#sessionProfileEditsApproved = false;

	static readonly #PROFILE_EDIT_ACTIONS = new Set([
		"update_headline",
		"update_about",
		"add_skill",
		"delete_skill",
		"add_experience",
		"edit_experience",
		"delete_experience",
		"add_education",
		"add_publication",
		"add_project",
		"add_certification",
		"delete_section_item",
	]);

	constructor(session?: ToolSession, profileDir?: string) {
		this.#profileDir = profileDir ?? getLinkedInProfileDir(getAgentDir());
		this.#cwd = session?.cwd ?? process.cwd();
	}

	async #confirmExternalWrite(
		actionName: string,
		promptTitle: string,
		confirmToken: string | undefined,
		context?: AgentToolContext,
		signal?: AbortSignal,
	): Promise<void> {
		const isProfileEdit = LinkedInTool.#PROFILE_EDIT_ACTIONS.has(actionName);
		if (isProfileEdit && this.#sessionProfileEditsApproved) {
			return;
		}
		if (context?.hasUI && context.ui) {
			if (isProfileEdit) {
				const APPROVE = "✓ Allow";
				const APPROVE_SESSION = "✓ Allow profile edits for this session";
				const CANCEL = "✖ Cancel";
				const choice = await context.ui.select(promptTitle, [APPROVE, APPROVE_SESSION, CANCEL], { signal });
				if (choice === APPROVE_SESSION) {
					this.#sessionProfileEditsApproved = true;
					return;
				}
				if (choice !== APPROVE) {
					throw new ToolError(`User cancelled LinkedIn ${actionName}.`);
				}
				return;
			}
			const APPROVE = `✓ Approve ${actionName}`;
			const CANCEL = "✖ Cancel";
			const choice = await context.ui.select(promptTitle, [APPROVE, CANCEL], { signal });
			if (choice !== APPROVE) {
				throw new ToolError(`User cancelled LinkedIn ${actionName}.`);
			}
			return;
		}
		const rules = new TrustRulesStore(path.join(getAgentDir(), "trust-rules.json")).toStandingRules();
		const gate = new TrustGate({ rules });
		const decision = gate.evaluate({
			action: `linkedin:${actionName}`,
			args: { target: "linkedin.com" },
			origin: "user",
			isReadOnly: false,
			confirmationId: confirmToken,
		});
		if (!decision.allowed) {
			throw new ToolError(decision.message || `LinkedIn ${actionName} blocked by TrustGate (${decision.reason}).`);
		}
	}

	async execute(
		_toolCallId: string,
		params: LinkedInToolParams,
		signal?: AbortSignal,
		_onUpdate?: unknown,
		context?: AgentToolContext,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const status = getLinkedInAuthStatus(this.#profileDir);

		if (params.action === "status") {
			if (!status.linked) {
				return toolResult<Record<string, unknown>>({ linked: false })
					.text("LinkedIn is not connected. Run linkedin(action='connect') or open /settings -> Connect -> LinkedIn.")
					.done();
			}
			return toolResult<Record<string, unknown>>({ linked: true, name: status.name, linkedAt: status.linkedAt })
				.text(`LinkedIn connected${status.name ? ` (${status.name})` : ""}. Disconnect anytime in /settings -> Connect -> LinkedIn.`)
				.done();
		}

		if (params.action === "connect") {
			const res = await runLinkedInLogin({ profileDir: this.#profileDir });
			return toolResult<Record<string, unknown>>({ linked: true, name: res.name })
				.text(`LinkedIn connected${res.name ? ` as ${res.name}` : ""}!`)
				.done();
		}

		if (params.action === "disconnect") {
			const removed = clearLinkedInAuth(this.#profileDir);
			return toolResult<Record<string, unknown>>({ linked: false, removed })
				.text(removed ? "LinkedIn disconnected and session cleared." : "LinkedIn was already disconnected.")
				.done();
		}

		if (!status.linked) {
			throw new ToolError("LinkedIn is not connected. Connect via /settings -> Connect -> LinkedIn or linkedin(action='connect').");
		}

		if (params.action === "read_profile") {
			const profile = await readLinkedInProfile({
				profileDir: this.#profileDir,
				profileUrl: params.profile_url,
			});
			const summary = [
				`Name: ${profile.name || "(unknown)"}`,
				profile.headline ? `Headline: ${profile.headline}` : "",
				profile.location ? `Location: ${profile.location}` : "",
				`URL: ${profile.url}`,
				"",
				profile.text,
			]
				.filter(Boolean)
				.join("\n");
			return toolResult<Record<string, unknown>>({ url: profile.url, name: profile.name })
				.text(wrapUntrustedData(`linkedin:profile:${profile.url}`, summary))
				.done();
		}

		if (params.action === "search_jobs") {
			if (!params.query?.trim()) {
				throw new ToolError("Missing required 'query' for action 'search_jobs'.");
			}
			const jobs = await searchLinkedInJobs({
				profileDir: this.#profileDir,
				query: params.query,
				location: params.location,
				limit: params.limit,
			});
			if (jobs.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text(`No LinkedIn jobs found for "${params.query}".`)
					.done();
			}
			const formatted = jobs
				.map((j, i) => `${i + 1}. ${j.title}${j.company ? ` — ${j.company}` : ""}${j.location ? ` (${j.location})` : ""}\n   ${j.url}`)
				.join("\n");
			return toolResult<Record<string, unknown>>({ count: jobs.length })
				.text(wrapUntrustedData(`linkedin:jobs:${params.query}`, formatted))
				.done();
		}

		if (params.action === "read_messages") {
			const inbox = await readLinkedInMessages({
				profileDir: this.#profileDir,
				limit: params.limit,
			});
			const threadLines = inbox.threads.map(
				t => `- ${t.sender}${t.time ? ` (${t.time})` : ""}: ${t.snippet}`,
			);
			const combined = [
				"Recent Threads:",
				...(threadLines.length > 0 ? threadLines : ["(none visible)"]),
				"",
				"Active Conversation:",
				inbox.activeThreadText || "(none selected)",
			].join("\n");
			return toolResult<Record<string, unknown>>({ threadCount: inbox.threads.length })
				.text(wrapUntrustedData("linkedin:messages", combined))
				.done();
		}

		if (params.action === "send_message") {
			if (!params.recipient?.trim() || !params.text?.trim()) {
				throw new ToolError("Action 'send_message' requires both 'recipient' and 'text'.");
			}
			await this.#confirmExternalWrite(
				"send_message",
				`Send LinkedIn message to "${params.recipient.trim()}"?\n"${params.text.trim().slice(0, 140)}"`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await sendLinkedInMessage({
				profileDir: this.#profileDir,
				recipient: params.recipient,
				text: params.text,
			});
			return toolResult<Record<string, unknown>>({ sent: true, recipient: res.recipient })
				.text(`Sent LinkedIn message to ${res.recipient}.`)
				.done();
		}

		if (params.action === "create_post") {
			const rawImages = [...(params.image_path ? [params.image_path] : []), ...(params.images ?? [])];
			let resolvedImages: string[];
			let resolvedVideo: { path: string; sizeBytes: number } | undefined;
			try {
				resolvedImages = validateLinkedInImagePaths(rawImages, this.#cwd);
				resolvedVideo = validateLinkedInVideoPath(params.video_path, this.#cwd);
			} catch (err) {
				throw new ToolError(err instanceof Error ? err.message : String(err));
			}
			if (resolvedVideo && resolvedImages.length > 0) {
				throw new ToolError(
					"LinkedIn posts cannot mix images and video in the same post. Provide either images/image_path or video_path.",
				);
			}
			const trimmedText = params.text?.trim() ?? "";
			if (!trimmedText && resolvedImages.length === 0 && !resolvedVideo) {
				throw new ToolError("Action 'create_post' requires 'text', images ('images' / 'image_path'), or a video ('video_path').");
			}
			const textPreview = trimmedText.slice(0, 160);
			const imageNames = resolvedImages.map(p => path.basename(p)).join(", ");
			const formatBytes = (bytes: number) =>
				bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
			const promptTitle = resolvedVideo
				? `Publish this LinkedIn post with video (${path.basename(resolvedVideo.path)}, ${formatBytes(resolvedVideo.sizeBytes)})?${textPreview ? `\n"${textPreview}"` : ""}`
				: resolvedImages.length > 0
					? `Publish this LinkedIn post with ${resolvedImages.length} image(s) (${imageNames})?${textPreview ? `\n"${textPreview}"` : ""}`
					: `Publish this LinkedIn post?\n"${textPreview}"`;
			await this.#confirmExternalWrite(
				"create_post",
				promptTitle,
				params.confirm_token,
				context,
				signal,
			);
			const postRes = await createLinkedInPost({
				profileDir: this.#profileDir,
				text: params.text ?? "",
				images: resolvedImages,
				videoPath: resolvedVideo?.path,
				altTexts: params.alt_texts,
				cwd: this.#cwd,
			});
			const details: Record<string, unknown> = {
				posted: postRes.posted,
				imageCount: resolvedImages.length,
				hasVideo: Boolean(resolvedVideo),
				...(resolvedImages.length > 0 ? { images: resolvedImages } : {}),
				...(resolvedVideo ? { video: resolvedVideo.path } : {}),
			};
			const summaryText = resolvedVideo
				? `Published LinkedIn post with video (${path.basename(resolvedVideo.path)}).`
				: resolvedImages.length > 0
					? `Published LinkedIn post with ${resolvedImages.length} image(s) (${imageNames}).`
					: "Published LinkedIn post.";
			return toolResult<Record<string, unknown>>(details).text(summaryText).done();
		}

		if (params.action === "update_headline") {
			if (!params.text?.trim()) {
				throw new ToolError("Action 'update_headline' requires 'text' with the new headline.");
			}
			await this.#confirmExternalWrite(
				"update_headline",
				`Update LinkedIn headline to:\n"${params.text.trim().slice(0, 160)}"`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await updateLinkedInHeadline({
				profileDir: this.#profileDir,
				headline: params.text,
			});
			return toolResult<Record<string, unknown>>({ updated: true, headline: res.headline })
				.text(`Updated LinkedIn headline to "${res.headline}".`)
				.done();
		}

		if (params.action === "update_about") {
			if (!params.text?.trim()) {
				throw new ToolError("Action 'update_about' requires 'text' with the new About summary.");
			}
			await this.#confirmExternalWrite(
				"update_about",
				`Update LinkedIn About section (${params.text.trim().length} chars)?\n"${params.text.trim().slice(0, 140)}"`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await updateLinkedInAbout({
				profileDir: this.#profileDir,
				about: params.text,
			});
			return toolResult<Record<string, unknown>>({ updated: true, length: res.length })
				.text(`Updated LinkedIn About section (${res.length} chars).`)
				.done();
		}

		if (params.action === "add_skill") {
			if (!params.skill?.trim()) {
				throw new ToolError("Action 'add_skill' requires 'skill'.");
			}
			await this.#confirmExternalWrite(
				"add_skill",
				`Add skill "${params.skill.trim()}" to your LinkedIn profile?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInSkill({
				profileDir: this.#profileDir,
				skill: params.skill,
			});
			return toolResult<Record<string, unknown>>({ added: true, skill: res.skill })
				.text(`Added skill "${res.skill}" to your LinkedIn profile.`)
				.done();
		}

		if (params.action === "add_experience") {
			if (!params.title?.trim() || !params.company?.trim() || !params.start_year) {
				throw new ToolError("Action 'add_experience' requires 'title', 'company', and 'start_year'.");
			}
			await this.#confirmExternalWrite(
				"add_experience",
				`Add LinkedIn Experience: "${params.title.trim()}" at "${params.company.trim()}" (${params.start_year})?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInExperience({
				profileDir: this.#profileDir,
				title: params.title,
				company: params.company,
				startYear: params.start_year,
				startMonth: params.start_month,
				endYear: params.end_year,
				endMonth: params.end_month,
				location: params.location,
				description: params.text,
			});
			return toolResult<Record<string, unknown>>({ added: true, title: res.title, company: res.company })
				.text(`Added LinkedIn Experience: ${res.title} at ${res.company}.`)
				.done();
		}

		if (params.action === "list_experience") {
			const items = await listLinkedInExperience({ profileDir: this.#profileDir });
			if (items.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text("No LinkedIn experience entries found.")
					.done();
			}
			const formatted = items.map(e => `- [${e.id}] ${e.summary} (${e.editUrl})`).join("\n");
			return toolResult<Record<string, unknown>>({ count: items.length })
				.text(wrapUntrustedData("linkedin:experience", formatted))
				.done();
		}

		if (params.action === "edit_experience") {
			if (!params.experience_id?.trim()) {
				throw new ToolError("Action 'edit_experience' requires 'experience_id' (from list_experience).");
			}
			await this.#confirmExternalWrite(
				"edit_experience",
				`Save edits to LinkedIn Experience "${params.experience_id.trim()}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await editLinkedInExperience({
				profileDir: this.#profileDir,
				experienceIdOrUrl: params.experience_id,
				title: params.title,
				company: params.company,
				startYear: params.start_year,
				startMonth: params.start_month,
				endYear: params.end_year,
				endMonth: params.end_month,
				location: params.location,
				description: params.text,
			});
			return toolResult<Record<string, unknown>>({ updated: true, editUrl: res.editUrl })
				.text(`Updated LinkedIn Experience (${res.editUrl}).`)
				.done();
		}

		if (params.action === "delete_experience") {
			if (!params.experience_id?.trim()) {
				throw new ToolError("Action 'delete_experience' requires 'experience_id' (from list_experience).");
			}
			await this.#confirmExternalWrite(
				"delete_experience",
				`Delete LinkedIn Experience "${params.experience_id.trim()}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await deleteLinkedInExperience({
				profileDir: this.#profileDir,
				experienceIdOrUrl: params.experience_id,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, editUrl: res.editUrl })
				.text(`Deleted LinkedIn Experience (${res.editUrl}).`)
				.done();
		}

		if (params.action === "list_skills") {
			const items = await listLinkedInSkills({ profileDir: this.#profileDir });
			if (items.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text("No LinkedIn skills found.")
					.done();
			}
			const formatted = items.map(s => `- [${s.id}] ${s.name} (${s.editUrl})`).join("\n");
			return toolResult<Record<string, unknown>>({ count: items.length })
				.text(wrapUntrustedData("linkedin:skills", formatted))
				.done();
		}

		if (params.action === "delete_skill") {
			if (!params.skill_id?.trim()) {
				throw new ToolError("Action 'delete_skill' requires 'skill_id' (from list_skills).");
			}
			await this.#confirmExternalWrite(
				"delete_skill",
				`Delete LinkedIn skill "${params.skill_id.trim()}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await deleteLinkedInSkill({
				profileDir: this.#profileDir,
				skillIdOrUrl: params.skill_id,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, editUrl: res.editUrl })
				.text(`Deleted LinkedIn skill (${res.editUrl}).`)
				.done();
		}

		if (params.action === "delete_post") {
			if (!params.post_url?.trim()) {
				throw new ToolError("Action 'delete_post' requires 'post_url'.");
			}
			await this.#confirmExternalWrite(
				"delete_post",
				`Delete LinkedIn post?\n${params.post_url.trim()}`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await deleteLinkedInPost({
				profileDir: this.#profileDir,
				postUrl: params.post_url,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, postUrl: res.postUrl })
				.text(`Deleted LinkedIn post (${res.postUrl}).`)
				.done();
		}

		if (params.action === "read_feed") {
			const posts = await readLinkedInFeed({
				profileDir: this.#profileDir,
				limit: params.limit,
			});
			if (posts.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0 })
					.text("No posts visible in LinkedIn feed.")
					.done();
			}
			const formatted = posts
				.map((p, i) => `${i + 1}. ${p.author}${p.url ? ` (${p.url})` : ""}\n   ${p.text}`)
				.join("\n\n");
			return toolResult<Record<string, unknown>>({ count: posts.length })
				.text(wrapUntrustedData("linkedin:feed", formatted))
				.done();
		}

		if (params.action === "react_post") {
			if (!params.post_url?.trim()) {
				throw new ToolError("Action 'react_post' requires 'post_url'.");
			}
			await this.#confirmExternalWrite(
				"react_post",
				`Like LinkedIn post?\n${params.post_url.trim()}`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await reactLinkedInPost({
				profileDir: this.#profileDir,
				postUrl: params.post_url,
			});
			return toolResult<Record<string, unknown>>({ reacted: true, postUrl: res.postUrl })
				.text(`Liked LinkedIn post ${res.postUrl}.`)
				.done();
		}

		if (params.action === "comment_post") {
			if (!params.post_url?.trim() || !params.text?.trim()) {
				throw new ToolError("Action 'comment_post' requires both 'post_url' and 'text'.");
			}
			await this.#confirmExternalWrite(
				"comment_post",
				`Comment on LinkedIn post ${params.post_url.trim()}?\n"${params.text.trim().slice(0, 140)}"`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await commentLinkedInPost({
				profileDir: this.#profileDir,
				postUrl: params.post_url,
				text: params.text,
			});
			return toolResult<Record<string, unknown>>({ commented: true, postUrl: res.postUrl })
				.text(`Commented on LinkedIn post ${res.postUrl}.`)
				.done();
		}

		if (params.action === "send_connection") {
			if (!params.profile_url?.trim()) {
				throw new ToolError("Action 'send_connection' requires 'profile_url'.");
			}
			await this.#confirmExternalWrite(
				"send_connection",
				`Send LinkedIn connection request to ${params.profile_url.trim()}?${params.text?.trim() ? `\nNote: "${params.text.trim().slice(0, 120)}"` : ""}`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await sendLinkedInConnection({
				profileDir: this.#profileDir,
				profileUrl: params.profile_url,
				note: params.text,
			});
			return toolResult<Record<string, unknown>>({ sent: true, profileUrl: res.profileUrl })
				.text(`Sent LinkedIn connection request to ${res.profileUrl}.`)
				.done();
		}

		if (params.action === "add_education") {
			if (!params.school?.trim()) {
				throw new ToolError("Action 'add_education' requires 'school'.");
			}
			await this.#confirmExternalWrite(
				"add_education",
				`Add LinkedIn Education: "${params.school.trim()}"${params.degree?.trim() ? ` (${params.degree.trim()})` : ""}?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInEducation({
				profileDir: this.#profileDir,
				school: params.school,
				degree: params.degree,
				fieldOfStudy: params.field_of_study,
				startMonth: params.start_month,
				startYear: params.start_year,
				endMonth: params.end_month,
				endYear: params.end_year,
				grade: params.grade,
				activities: params.activities,
				description: params.text,
			});
			return toolResult<Record<string, unknown>>({ added: true, school: res.school })
				.text(`Added LinkedIn Education at "${res.school}".`)
				.done();
		}

		if (params.action === "add_publication") {
			if (!params.title?.trim()) {
				throw new ToolError("Action 'add_publication' requires 'title'.");
			}
			const pubDate =
				params.publication_date?.trim() ||
				(params.start_year ? `${String(params.start_month ?? 1).padStart(2, "0")}/01/${params.start_year}` : undefined);
			await this.#confirmExternalWrite(
				"add_publication",
				`Add LinkedIn Publication: "${params.title.trim()}"${params.publisher?.trim() ? ` (${params.publisher.trim()})` : ""}?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInPublication({
				profileDir: this.#profileDir,
				title: params.title,
				publisher: params.publisher,
				publicationDate: pubDate,
				url: params.url,
				description: params.text,
			});
			return toolResult<Record<string, unknown>>({ added: true, title: res.title })
				.text(`Added LinkedIn Publication "${res.title}".`)
				.done();
		}

		if (params.action === "add_project") {
			const projectName = params.title?.trim();
			if (!projectName) {
				throw new ToolError("Action 'add_project' requires 'title' (project name).");
			}
			await this.#confirmExternalWrite(
				"add_project",
				`Add LinkedIn Project: "${projectName}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInProject({
				profileDir: this.#profileDir,
				name: projectName,
				description: params.text,
				startMonth: params.start_month,
				startYear: params.start_year,
				endMonth: params.end_month,
				endYear: params.end_year,
			});
			return toolResult<Record<string, unknown>>({ added: true, name: res.name })
				.text(`Added LinkedIn Project "${res.name}".`)
				.done();
		}

		if (params.action === "add_certification") {
			const certName = params.title?.trim();
			const org = params.company?.trim() || params.publisher?.trim();
			if (!certName || !org) {
				throw new ToolError("Action 'add_certification' requires 'title' (certification name) and 'company' (issuing organization).");
			}
			await this.#confirmExternalWrite(
				"add_certification",
				`Add LinkedIn Certification: "${certName}" by "${org}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await addLinkedInCertification({
				profileDir: this.#profileDir,
				name: certName,
				organization: org,
				issueMonth: params.start_month,
				issueYear: params.start_year,
				expirationMonth: params.end_month,
				expirationYear: params.end_year,
				credentialId: params.credential_id,
				credentialUrl: params.url,
			});
			return toolResult<Record<string, unknown>>({ added: true, name: res.name, organization: res.organization })
				.text(`Added LinkedIn Certification "${res.name}" by "${res.organization}".`)
				.done();
		}

		if (params.action === "list_section") {
			if (!params.section) {
				throw new ToolError("Action 'list_section' requires 'section' ('education', 'publications', 'projects', or 'certifications').");
			}
			const items = await listLinkedInSection({ profileDir: this.#profileDir, section: params.section });
			if (items.length === 0) {
				return toolResult<Record<string, unknown>>({ count: 0, section: params.section, items: [] })
					.text(`No LinkedIn ${params.section} entries found.`)
					.done();
			}
			const formatted = items.map((it, i) => `${i + 1}. [id=${it.id}] ${it.summary}\n   ${it.editUrl}`).join("\n");
			return toolResult<Record<string, unknown>>({ count: items.length, section: params.section, items })
				.text(wrapUntrustedData(`linkedin:${params.section}`, formatted))
				.done();
		}

		if (params.action === "delete_section_item") {
			if (!params.section || !params.item_id?.trim()) {
				throw new ToolError("Action 'delete_section_item' requires 'section' and 'item_id' (from list_section).");
			}
			await this.#confirmExternalWrite(
				"delete_section_item",
				`Delete LinkedIn ${params.section} entry "${params.item_id.trim()}"?`,
				params.confirm_token,
				context,
				signal,
			);
			const res = await deleteLinkedInSectionItem({
				profileDir: this.#profileDir,
				section: params.section,
				itemIdOrUrl: params.item_id,
			});
			return toolResult<Record<string, unknown>>({ deleted: true, section: params.section, editUrl: res.editUrl })
				.text(`Deleted LinkedIn ${params.section} entry (${res.editUrl}).`)
				.done();
		}

		throw new ToolError(`Unsupported LinkedIn action: ${(params as LinkedInToolParams).action}`);
	}
}
