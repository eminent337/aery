/**
 * PR Review & Secret-Safe Diff Overview Tool (`pr_review`).
 *
 * Ports Claude Desktop 19.9903.1's `DiffOverview` and PR inspection /
 * `armAutoFixOnNextPr` workflows into a discoverable Aery tool.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";
import { sanitizeUnifiedDiff } from "../utils/diff-sanitizer";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const execFileAsync = promisify(execFile);
const NON_LOCK_GIT_ARGS = ["-c", "gc.auto=0", "-c", "core.commitGraph=false"];

const prReviewSchema = z.object({
	action: z
		.enum(["diff_overview", "pr_overview", "pr_checks", "pr_comments", "auto_fix_plan", "reply_comment"])
		.describe(
			"Action: diff_overview (secret-redacted git diff + stats), pr_overview, pr_checks, pr_comments, auto_fix_plan (inspect failed CI runs), or reply_comment",
		),
	pr: z.string().optional().describe("PR number, URL, or branch (defaults to current branch PR when omitted)"),
	base: z.string().optional().describe("Base ref for diff_overview (default HEAD)"),
	body: z.string().optional().describe("Comment body for action='reply_comment'"),
	max_diff_chars: z
		.number()
		.int()
		.min(500)
		.max(100_000)
		.optional()
		.describe("Maximum diff characters to return (default 12000)"),
});

export type PrReviewParams = z.infer<typeof prReviewSchema>;

async function runExec(cmd: string, args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
	return execFileAsync(cmd, args, {
		cwd,
		maxBuffer: 2 * 1024 * 1024,
		timeout: 20_000,
	});
}

function extractRunIdFromUrl(url: string | undefined): string | null {
	if (!url) return null;
	const m = /\/actions\/runs\/(\d+)/.exec(url);
	return m ? m[1] : null;
}

export class PrReviewTool implements AgentTool<typeof prReviewSchema> {
	readonly name = "pr_review";
	readonly label = "PR Review & Safe Diff";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Secret-redacted git diff overview, GitHub PR summary/checks/comments, and CI auto-fix plan";
	readonly description =
		"Inspect repository diffs with automatic credential redaction (diff_overview), inspect GitHub PR metadata/checks/comments, build a CI failure auto-fix plan from failed workflow logs, or post PR comments.";
	readonly parameters = prReviewSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: PrReviewParams,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		const cwd = this.session.cwd || process.cwd();

		if (params.action === "diff_overview") {
			const base = params.base?.trim() || "HEAD";
			const maxChars = params.max_diff_chars ?? 12_000;
			let rawDiff = "";
			let statText = "";

			try {
				const [{ stdout: diffOut }, { stdout: statOut }] = await Promise.all([
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff", base], cwd),
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff", "--stat", base], cwd),
				]);
				rawDiff = diffOut;
				statText = statOut.trim();
			} catch {
				const [unstaged, cached, unstagedStat, cachedStat] = await Promise.all([
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff"], cwd).then(r => r.stdout).catch(() => ""),
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff", "--cached"], cwd).then(r => r.stdout).catch(() => ""),
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff", "--stat"], cwd).then(r => r.stdout.trim()).catch(() => ""),
					runExec("git", [...NON_LOCK_GIT_ARGS, "diff", "--cached", "--stat"], cwd).then(r => r.stdout.trim()).catch(() => ""),
				]);
				rawDiff = [cached, unstaged].filter(Boolean).join("\n");
				statText = [cachedStat, unstagedStat].filter(Boolean).join("\n");
			}

			if (!rawDiff.trim()) {
				return {
					content: [{ type: "text", text: `No diff changes against ${base}.` }],
					details: { base, keptFiles: [], redactedFiles: [], empty: true },
				};
			}

			const sanitized = sanitizeUnifiedDiff(rawDiff);
			const truncated =
				sanitized.diff.length > maxChars
					? `${sanitized.diff.slice(0, maxChars)}\n... [truncated ${sanitized.diff.length - maxChars} chars]`
					: sanitized.diff;

			const lines = [
				`Diff Overview (base: ${base}):`,
				`- Kept files (${sanitized.keptFiles.length}): ${sanitized.keptFiles.join(", ") || "none"}`,
				`- Redacted sensitive files (${sanitized.redactedFiles.length}): ${sanitized.redactedFiles.join(", ") || "none"}`,
				"",
				statText ? `Stats:\n${statText}\n` : "",
				"Sanitized Unified Diff:",
				truncated,
			].filter(s => s !== undefined);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					base,
					keptFiles: sanitized.keptFiles,
					redactedFiles: sanitized.redactedFiles,
					truncated: sanitized.diff.length > maxChars,
				},
			};
		}

		const prArgs = params.pr?.trim() ? [params.pr.trim()] : [];

		if (params.action === "pr_overview") {
			const fields =
				"number,title,state,url,headRefName,baseRefName,author,additions,deletions,changedFiles,mergeable,reviewDecision,statusCheckRollup";
			try {
				const { stdout } = await runExec("gh", ["pr", "view", ...prArgs, "--json", fields], cwd);
				const data = JSON.parse(stdout) as Record<string, unknown>;
				return {
					content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
					details: { pr: data },
				};
			} catch (err) {
				throw new ToolError(`gh pr view failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (params.action === "pr_checks") {
			try {
				const { stdout } = await runExec(
					"gh",
					["pr", "checks", ...prArgs, "--json", "name,state,bucket,link,description"],
					cwd,
				);
				const checks = JSON.parse(stdout) as Array<{ name: string; state: string; bucket: string; link?: string }>;
				const summary =
					checks.length === 0
						? "No checks found on PR."
						: checks.map(c => `- [${c.bucket || c.state}] ${c.name}${c.link ? ` (${c.link})` : ""}`).join("\n");
				return {
					content: [{ type: "text", text: summary }],
					details: { count: checks.length, checks },
				};
			} catch (err) {
				throw new ToolError(`gh pr checks failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (params.action === "pr_comments") {
			try {
				const { stdout } = await runExec(
					"gh",
					["pr", "view", ...prArgs, "--json", "comments,reviews"],
					cwd,
				);
				const data = JSON.parse(stdout) as { comments?: unknown[]; reviews?: unknown[] };
				return {
					content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
					details: {
						commentCount: data.comments?.length ?? 0,
						reviewCount: data.reviews?.length ?? 0,
						...data,
					},
				};
			} catch (err) {
				throw new ToolError(`gh pr view comments failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		if (params.action === "auto_fix_plan") {
			try {
				const { stdout } = await runExec(
					"gh",
					["pr", "checks", ...prArgs, "--json", "name,state,bucket,link"],
					cwd,
				);
				const checks = JSON.parse(stdout) as Array<{ name: string; state: string; bucket: string; link?: string }>;
				const failing = checks.filter(c => c.bucket === "fail" || /fail|cancel/i.test(c.state));
				if (failing.length === 0) {
					return {
						content: [{ type: "text", text: "All PR checks are passing or pending; no failed checks to fix." }],
						details: { failingCount: 0, checks },
					};
				}

				const runIds = [...new Set(failing.map(f => extractRunIdFromUrl(f.link)).filter((x): x is string => Boolean(x)))];
				const logSnippets: string[] = [];
				for (const runId of runIds.slice(0, 2)) {
					try {
						const { stdout: logOut } = await runExec("gh", ["run", "view", runId, "--log-failed"], cwd);
						logSnippets.push(`--- Run ${runId} failed log ---\n${logOut.slice(-4000)}`);
					} catch {
						logSnippets.push(`--- Run ${runId}: unable to fetch failed log ---`);
					}
				}

				const planText = [
					`Auto-Fix Diagnosis (${failing.length} failing check${failing.length === 1 ? "" : "s"}):`,
					...failing.map(f => `- FAIL: ${f.name} (${f.state})${f.link ? ` - ${f.link}` : ""}`),
					"",
					"Recommended Fix Loop:",
					"1. Reproduce the failing check locally with bash before editing.",
					"2. Apply the minimal fix and run targeted tests + typechecks.",
					"3. Run `pr_review(action: 'diff_overview')` to confirm zero secrets leaked, then commit/push.",
					"",
					...logSnippets,
				].join("\n");

				return {
					content: [{ type: "text", text: planText }],
					details: { failingCount: failing.length, failing, runIds },
				};
			} catch (err) {
				throw new ToolError(`auto_fix_plan failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}

		// reply_comment
		const body = params.body?.trim();
		if (!body) {
			throw new ToolError("body is required for action='reply_comment'.");
		}
		try {
			const { stdout } = await runExec("gh", ["pr", "comment", ...prArgs, "--body", body], cwd);
			return {
				content: [{ type: "text", text: stdout.trim() || "Posted PR comment." }],
				details: { posted: true },
			};
		} catch (err) {
			throw new ToolError(`gh pr comment failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}
