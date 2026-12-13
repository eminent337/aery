import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import { getWorktreesDir } from "@aryee337/aery-utils";
import * as z from "zod/v4";
import { DeclarativeHooksEngine } from "../extensibility/declarative-hooks/engine";
import {
	claimPrewarmedWorktree,
	prewarmWorktree,
	pruneStaleWorktrees,
	type PruneStaleWorktreesResult,
} from "../task/worktree";
import * as git from "../utils/git";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const enterWorktreeSchema = z.object({
	name: z.string().optional().describe("Name for the isolated worktree or branch (defaults to aery-wt-<id>)"),
	branch: z.string().optional().describe("Base ref or branch to branch off of (defaults to HEAD)"),
});

export interface EnterWorktreeDetails {
	isolatedPath: string;
	parentRepo: string;
	worktreeName: string;
	prewarmed?: boolean;
}

export class EnterWorktreeTool implements AgentTool<typeof enterWorktreeSchema, EnterWorktreeDetails> {
	readonly loadMode = "discoverable";
	readonly name = "enter_worktree";
	readonly approval = "exec";
	readonly label = "Enter Worktree";
	readonly description =
		"Creates and switches into an isolated git worktree before making modifications to protect the user's primary working tree.";
	readonly summary = "Create and switch into an isolated git worktree";
	readonly parameters = enterWorktreeSchema;

	constructor(private session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof enterWorktreeSchema>,
	): Promise<AgentToolResult<EnterWorktreeDetails>> {
		const cwd = this.session.cwd || process.cwd();
		let repo: git.GitRepository | null = null;
		try {
			repo = await git.resolveRepository(cwd);
		} catch {}

		if (!repo) {
			throw new ToolError("Worktree isolation requires an active git repository.");
		}

		// Check if already inside an agent worktree
		const wtDir = getWorktreesDir();
		if (cwd.startsWith(wtDir) || cwd.includes("/.aery/worktrees/")) {
			return {
				content: [
					{
						type: "text",
						text: `Already running in an isolated worktree at: ${cwd}`,
					},
				],
				details: {
					isolatedPath: cwd,
					parentRepo: repo.repoRoot,
					worktreeName: path.basename(cwd),
				},
			};
		}

		const suffix = Math.random().toString(36).substring(2, 8);
		const rawName = params.name
			? params.name.trim().replace(/[^a-zA-Z0-9_-]/g, "-")
			: `aery-wt-${Date.now()}-${suffix}`;
		const worktreeName = rawName || `aery-wt-${suffix}`;

		const ref = params.branch || "HEAD";
		let targetPath: string;
		let claimedPrewarmed = false;
		const prewarmedClaim = await claimPrewarmedWorktree(repo.repoRoot, {
			targetRef: ref,
			autoReplenish: true,
		});
		if (prewarmedClaim) {
			targetPath = prewarmedClaim.path;
			claimedPrewarmed = true;
		} else {
			targetPath = path.join(wtDir, `${path.basename(repo.repoRoot)}-${worktreeName}`);
			await fs.mkdir(path.dirname(targetPath), { recursive: true });
			try {
				await git.worktree.add(repo.repoRoot, targetPath, ref, { detach: true });
			} catch (err) {
				throw new ToolError(
					`Failed to create git worktree at ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			setImmediate(() => {
				void prewarmWorktree(repo.repoRoot);
			});
		}

		// Switch current process cwd and update session if writable
		process.chdir(targetPath);
		try {
			const desc = Object.getOwnPropertyDescriptor(this.session, "cwd");
			if (desc && (desc.writable || desc.set)) {
				(this.session as unknown as { cwd: string }).cwd = targetPath;
			}
		} catch {}

		const prewarmNote = claimedPrewarmed ? " (claimed pre-warmed worktree)" : "";
		const message = `Successfully entered isolated git worktree${prewarmNote}.\nIsolated working directory: ${targetPath}\nParent repository: ${repo.repoRoot}\nAll edits and commands will execute in isolation from the main workspace.`;

		const hooks = DeclarativeHooksEngine.getInstance();
		if (hooks.hasHooksFor("WorktreeCreate")) {
			await hooks
				.executeLifecycleEvent("WorktreeCreate", targetPath, {
					AERY_WORKTREE_PATH: targetPath,
					AERY_WORKTREE_NAME: worktreeName,
					AERY_WORKTREE_PARENT: repo.repoRoot,
				})
				.catch(() => {});
		}

		return {
			content: [{ type: "text", text: message }],
			details: {
				isolatedPath: targetPath,
				parentRepo: repo.repoRoot,
				worktreeName,
				prewarmed: claimedPrewarmed,
			},
		};
	}
}

const exitWorktreeSchema = z.object({
	cleanup: z
		.boolean()
		.optional()
		.describe("Whether to delete the worktree and remove it from git tracking (default: false)"),
	prune_stale: z
		.boolean()
		.optional()
		.describe("Prune stale/orphaned agent worktrees from disk and git tracking"),
	dry_run: z
		.boolean()
		.optional()
		.describe("When prune_stale=true, preview candidate worktrees and reclaimable bytes without deleting"),
	max_age_hours: z
		.number()
		.min(0)
		.optional()
		.describe("Age threshold in hours for prune_stale (default 24; pass 0 to prune all non-active worktrees)"),
	prewarm: z
		.boolean()
		.optional()
		.describe("Trigger non-blocking background pre-warming of a replacement worktree after exit"),
});

export interface ExitWorktreeDetails {
	originalRepo: string;
	previousWorktree: string;
	cleanedUp: boolean;
	pruned?: PruneStaleWorktreesResult;
}

export class ExitWorktreeTool implements AgentTool<typeof exitWorktreeSchema, ExitWorktreeDetails> {
	readonly loadMode = "discoverable";
	readonly name = "exit_worktree";
	readonly approval = "exec";
	readonly label = "Exit Worktree";
	readonly description =
		"Exits the current isolated worktree and returns the working directory to the primary repository root.";
	readonly summary = "Exit isolated git worktree";
	readonly parameters = exitWorktreeSchema;

	constructor(private session: ToolSession) {}

	async execute(
		_toolCallId: string,
		params: z.infer<typeof exitWorktreeSchema>,
	): Promise<AgentToolResult<ExitWorktreeDetails>> {
		const currentPath = this.session.cwd || process.cwd();
		let repo: git.GitRepository | null = null;
		try {
			repo = await git.resolveRepository(currentPath);
		} catch {}

		if (!repo) {
			throw new ToolError("Not in a valid git repository.");
		}

		const parentRepo = repo.commonDir ? path.resolve(repo.commonDir, "..") : repo.repoRoot;

		if (parentRepo === currentPath) {
			let pruned: PruneStaleWorktreesResult | undefined;
			if (params.prune_stale) {
				pruned = await pruneStaleWorktrees(parentRepo, {
					dryRun: Boolean(params.dry_run),
					maxAgeMs: params.max_age_hours !== undefined ? params.max_age_hours * 3_600_000 : undefined,
				});
			}
			if (params.prewarm) {
				setImmediate(() => {
					void prewarmWorktree(parentRepo);
				});
			}
			const pruneText = pruned
				? `\nStale worktree scan (${pruned.dryRun ? "dry-run" : "pruned"}): removed=${pruned.removed.length}/${pruned.scanned}, freedBytes=${pruned.freedBytes}`
				: "";
			return {
				content: [
					{
						type: "text",
						text: `Currently at primary repository root (${currentPath}). No worktree to exit.${pruneText}`,
					},
				],
				details: {
					originalRepo: parentRepo,
					previousWorktree: currentPath,
					cleanedUp: false,
					...(pruned ? { pruned } : {}),
				},
			};
		}

		// Change directory back to parent
		process.chdir(parentRepo);
		try {
			const desc = Object.getOwnPropertyDescriptor(this.session, "cwd");
			if (desc && (desc.writable || desc.set)) {
				(this.session as unknown as { cwd: string }).cwd = parentRepo;
			}
		} catch {}

		let cleanedUp = false;
		if (params.cleanup) {
			try {
				await git.worktree.remove(parentRepo, currentPath, { force: true });
				cleanedUp = true;
			} catch {
				try {
					await fs.rm(currentPath, { recursive: true, force: true });
					await git.worktree.prune(parentRepo);
					cleanedUp = true;
				} catch {
					cleanedUp = false;
				}
			}
		}

		let pruned: PruneStaleWorktreesResult | undefined;
		if (params.prune_stale) {
			pruned = await pruneStaleWorktrees(parentRepo, {
				dryRun: Boolean(params.dry_run),
				maxAgeMs: params.max_age_hours !== undefined ? params.max_age_hours * 3_600_000 : undefined,
			});
		}

		if (params.prewarm || cleanedUp) {
			setImmediate(() => {
				void prewarmWorktree(parentRepo);
			});
		}

		const cleanupMsg = cleanedUp ? " (worktree deleted and cleaned up)" : " (worktree preserved on disk)";
		const pruneText = pruned
			? `\nStale worktree scan (${pruned.dryRun ? "dry-run" : "pruned"}): removed=${pruned.removed.length}/${pruned.scanned}, freedBytes=${pruned.freedBytes}`
			: "";
		const message = `Exited worktree${cleanupMsg}.\nRestored working directory: ${parentRepo}${pruneText}`;

		const hooks = DeclarativeHooksEngine.getInstance();
		if (hooks.hasHooksFor("WorktreeRemove")) {
			await hooks
				.executeLifecycleEvent("WorktreeRemove", parentRepo, {
					AERY_WORKTREE_PATH: currentPath,
					AERY_WORKTREE_CLEANED_UP: cleanedUp ? "true" : "false",
					AERY_WORKTREE_PARENT: parentRepo,
				})
				.catch(() => {});
		}

		return {
			content: [{ type: "text", text: message }],
			details: {
				originalRepo: parentRepo,
				previousWorktree: currentPath,
				cleanedUp,
				...(pruned ? { pruned } : {}),
			},
		};
	}
}
