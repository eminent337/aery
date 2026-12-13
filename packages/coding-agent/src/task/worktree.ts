import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@aryee337/aery-engine";
import { getWorktreeDir, getWorktreesDir, hashPath, logger, Snowflake } from "@aryee337/aery-utils";
import * as git from "../utils/git";

const { IsoBackendKind } = natives;
type IsoBackendKind = natives.IsoBackendKind;

/** Baseline state for a single git repository. */
export interface RepoBaseline {
	repoRoot: string;
	headCommit: string;
	staged: string;
	unstaged: string;
	untracked: string[];
	untrackedPatch: string;
}

/** Baseline state for the project, including any nested git repos. */
export interface WorktreeBaseline {
	root: RepoBaseline;
	/** Nested git repos (path relative to root.repoRoot). */
	nested: Array<{ relativePath: string; baseline: RepoBaseline }>;
}

export async function getRepoRoot(cwd: string): Promise<string> {
	const repoRoot = await git.repo.root(cwd);
	if (!repoRoot) {
		throw new Error("Git repository not found for isolated task execution.");
	}

	return repoRoot;
}

const GIT_NO_INDEX_NULL_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

export function getGitNoIndexNullPath(): string {
	return GIT_NO_INDEX_NULL_PATH;
}

/** Find nested git repositories (non-submodule) under the given root. */
async function discoverNestedRepos(repoRoot: string): Promise<string[]> {
	// Get submodule paths so we can exclude them
	const submodulePaths = new Set(await git.ls.submodules(repoRoot));

	// Find all .git dirs/files that aren't the root or known submodules
	const result: string[] = [];
	async function walk(dir: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			if (!entry.isDirectory()) continue;
			const full = path.join(dir, entry.name);
			const rel = path.relative(repoRoot, full);
			// Check if this directory is itself a git repo
			const gitDir = path.join(full, ".git");
			let hasGit = false;
			try {
				await fs.access(gitDir);
				hasGit = true;
			} catch {}
			if (hasGit && !submodulePaths.has(rel)) {
				result.push(rel);
				// Don't recurse into nested repos - they manage their own tree
				continue;
			}
			await walk(full);
		}
	}
	await walk(repoRoot);
	return result;
}

async function captureUntrackedPatch(repoRoot: string, untracked: readonly string[]): Promise<string> {
	if (untracked.length === 0) return "";
	const nullPath = getGitNoIndexNullPath();
	const untrackedDiffs = await Promise.all(
		untracked.map(entry =>
			git.diff(repoRoot, {
				allowFailure: true,
				binary: true,
				noIndex: { left: nullPath, right: entry },
			}),
		),
	);
	return untrackedDiffs.filter(diff => diff.trim()).join("\n");
}

async function captureRepoBaseline(repoRoot: string): Promise<RepoBaseline> {
	const headCommit = (await git.head.sha(repoRoot)) ?? "";
	const staged = await git.diff(repoRoot, { binary: true, cached: true });
	const unstaged = await git.diff(repoRoot, { binary: true });
	const untracked = await git.ls.untracked(repoRoot);
	const untrackedPatch = await captureUntrackedPatch(repoRoot, untracked);
	return { repoRoot, headCommit, staged, unstaged, untracked, untrackedPatch };
}

async function writeSyntheticTree(repoDir: string, baseTreeish: string, patches: readonly string[]): Promise<string> {
	const tempIndex = path.join(os.tmpdir(), `aery-task-index-${Snowflake.next()}`);
	try {
		await git.readTree(repoDir, baseTreeish, {
			env: { GIT_INDEX_FILE: tempIndex },
		});
		for (const patch of patches) {
			if (!patch.trim()) continue;
			await git.patch.applyText(repoDir, patch, {
				cached: true,
				env: { GIT_INDEX_FILE: tempIndex },
			});
		}
		return await git.writeTree(repoDir, {
			env: { GIT_INDEX_FILE: tempIndex },
		});
	} finally {
		await fs.rm(tempIndex, { force: true });
	}
}

export async function captureBaseline(repoRoot: string): Promise<WorktreeBaseline> {
	const [root, nestedPaths] = await Promise.all([captureRepoBaseline(repoRoot), discoverNestedRepos(repoRoot)]);
	const nested = await Promise.all(
		nestedPaths.map(async relativePath => ({
			relativePath,
			baseline: await captureRepoBaseline(path.join(repoRoot, relativePath)),
		})),
	);
	return { root, nested };
}

async function captureRepoDeltaPatch(repoDir: string, rb: RepoBaseline): Promise<string> {
	const currentHead = (await git.head.sha(repoDir)) ?? "";
	const currentStaged = await git.diff(repoDir, { binary: true, cached: true });
	const currentUnstaged = await git.diff(repoDir, { binary: true });
	const currentUntracked = await git.ls.untracked(repoDir);
	const currentUntrackedPatch = await captureUntrackedPatch(repoDir, currentUntracked);

	const baselineTree = await writeSyntheticTree(repoDir, rb.headCommit, [rb.staged, rb.unstaged, rb.untrackedPatch]);
	const currentTree = await writeSyntheticTree(repoDir, currentHead, [
		currentStaged,
		currentUnstaged,
		currentUntrackedPatch,
	]);

	return git.diff.tree(repoDir, baselineTree, currentTree, {
		allowFailure: true,
		binary: true,
	});
}

export interface NestedRepoPatch {
	relativePath: string;
	patch: string;
}

export interface DeltaPatchResult {
	rootPatch: string;
	nestedPatches: NestedRepoPatch[];
}

export async function captureDeltaPatch(isolationDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult> {
	const rootPatch = await captureRepoDeltaPatch(isolationDir, baseline.root);
	const nestedPatches: NestedRepoPatch[] = [];

	for (const { relativePath, baseline: nb } of baseline.nested) {
		const nestedDir = path.join(isolationDir, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
		} catch {
			continue;
		}
		const patch = await captureRepoDeltaPatch(nestedDir, nb);
		if (patch.trim()) nestedPatches.push({ relativePath, patch });
	}

	return { rootPatch, nestedPatches };
}

/**
 * Apply nested repo patches directly to their working directories after parent merge.
 * @param commitMessage Optional async function to generate a commit message from the combined diff.
 *                      If omitted or returns null, falls back to a generic message.
 */
export async function applyNestedPatches(
	repoRoot: string,
	patches: NestedRepoPatch[],
	commitMessage?: (diff: string) => Promise<string | null>,
): Promise<void> {
	// Group patches by target repo to apply all at once and commit
	const byRepo = new Map<string, NestedRepoPatch[]>();
	for (const p of patches) {
		if (!p.patch.trim()) continue;
		const group = byRepo.get(p.relativePath) ?? [];
		group.push(p);
		byRepo.set(p.relativePath, group);
	}

	for (const [relativePath, repoPatches] of byRepo) {
		const nestedDir = path.join(repoRoot, relativePath);
		try {
			await fs.access(path.join(nestedDir, ".git"));
		} catch {
			continue;
		}

		const combinedDiff = repoPatches.map(p => p.patch).join("\n");
		for (const { patch } of repoPatches) {
			await git.patch.applyText(nestedDir, patch);
		}

		// Commit so nested repo history reflects the task changes
		if ((await git.status(nestedDir)).trim().length > 0) {
			const msg = (await commitMessage?.(combinedDiff)) ?? "changes from isolated task(s)";
			await git.stage.files(nestedDir);
			await git.commit(nestedDir, msg);
		}
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Unified isolation lifecycle - picks the best backend via the PAL and
// returns the merged-view path together with the resolved kind.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * User-facing isolation mode names exposed by the `task.isolation.mode`
 * setting. Mapped to a backend-kind hint via {@link parseIsolationMode};
 * the PAL's `iso_resolve` then falls back through the kind order
 * whenever the hint isn't available on the current host.
 */
export type TaskIsolationMode =
	| "none"
	| "auto"
	| "apfs"
	| "btrfs"
	| "zfs"
	| "reflink"
	| "overlayfs"
	| "projfs"
	| "block-clone"
	| "rcopy"
	// Legacy values, accepted for back-compat with pre-PAL settings files.
	| "worktree"
	| "fuse-overlay"
	| "fuse-projfs";

/**
 * Translate a {@link TaskIsolationMode} string to an [`IsoBackendKind`]
 * the PAL can act on. `"none"` returns `null` (caller skips isolation
 * entirely); `"auto"` returns `undefined` (no hint - let the resolver
 * pick). Anything else returns the matching kind.
 */
export function parseIsolationMode(mode: TaskIsolationMode): IsoBackendKind | undefined {
	switch (mode) {
		case "none":
		case "auto":
			return undefined;
		case "apfs":
			return IsoBackendKind.Apfs;
		case "btrfs":
			return IsoBackendKind.Btrfs;
		case "zfs":
			return IsoBackendKind.Zfs;
		case "reflink":
			return IsoBackendKind.LinuxReflink;
		case "overlayfs":
		case "fuse-overlay":
			return IsoBackendKind.Overlayfs;
		case "projfs":
		case "fuse-projfs":
			return IsoBackendKind.Projfs;
		case "block-clone":
			return IsoBackendKind.WindowsBlockClone;
		case "rcopy":
		case "worktree":
			return IsoBackendKind.Rcopy;
	}
}

export interface IsolationHandle {
	/** Merged view materialised by the backend; pass this to the task. */
	mergedDir: string;
	/** Backend the PAL actually used. */
	backend: IsoBackendKind;
	/** True when the resolver downgraded from `preferred` to `backend`. */
	fellBack: boolean;
	/** Optional reason associated with `fellBack`. */
	fallbackReason: string | null;
}

/**
 * Materialise `merged` for a single task. `preferred` is a hint - when
 * its prerequisites are missing the PAL silently falls back, and the
 * caller learns about that through `IsolationHandle.fellBack` +
 * `fallbackReason`.
 */

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export async function ensureIsolation(
	baseCwd: string,
	id: string,
	preferred?: IsoBackendKind,
): Promise<IsolationHandle> {
	const repoRoot = await getRepoRoot(baseCwd);
	const baseDir = getWorktreeDir(`${id}-${hashPath(repoRoot)}`);
	const mergedDir = path.join(baseDir, "merged");

	const resolution = natives.isoResolve(preferred ?? null);
	const candidates = resolution.candidates.length > 0 ? resolution.candidates : [resolution.kind];
	let fallbackReason = resolution.reason ?? null;

	for (const candidate of candidates) {
		await fs.rm(baseDir, { recursive: true, force: true });
		try {
			await natives.isoStart(candidate, repoRoot, mergedDir);
			return {
				mergedDir,
				backend: candidate,
				fellBack: candidate !== resolution.kind || resolution.fellBack,
				fallbackReason,
			};
		} catch (err) {
			await fs.rm(baseDir, { recursive: true, force: true });
			const message = errorMessage(err);
			if (!natives.isoIsUnavailableError(message)) {
				throw err;
			}
			fallbackReason ??= message;
		}
	}

	throw new Error(fallbackReason ?? "No isolation backend is available.");
}

/** Tear down a handle returned by {@link ensureIsolation}. */
export async function cleanupIsolation(handle: IsolationHandle): Promise<void> {
	try {
		try {
			await natives.isoStop(handle.backend, handle.mergedDir);
		} catch (err) {
			logger.warn("isolation backend stop failed during cleanup", {
				backend: handle.backend,
				mergedDir: handle.mergedDir,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	} finally {
		// baseDir is the parent of the merged directory
		const baseDir = path.dirname(handle.mergedDir);
		await fs.rm(baseDir, { recursive: true, force: true });
	}
}

// ═══════════════════════════════════════════════════════════════════════════
// Branch-mode isolation
// ═══════════════════════════════════════════════════════════════════════════

function baselineHasRootWip(baseline: RepoBaseline): boolean {
	return !!(baseline.staged.trim() || baseline.unstaged.trim() || baseline.untrackedPatch.trim());
}

/**
 * Baseline WIP context needed to safely apply a delta patch whose hunks were
 * captured against `HEAD + WIP` (see {@link captureRepoDeltaPatch}). Passed
 * whenever {@link baselineHasRootWip} is true so
 * {@link commitPatchToBranchWorktree} can replay the WIP into the temp
 * worktree first, then rewind WIP-only files after applying the delta.
 */
interface BaselineWipContext {
	readonly staged: string;
	readonly unstaged: string;
	readonly untrackedPatch: string;
	/** Untracked file paths present in the baseline (never in HEAD). */
	readonly untracked: readonly string[];
}

function collectWipPatches(wip: BaselineWipContext | undefined): string[] {
	if (!wip) return [];
	return [wip.staged, wip.unstaged, wip.untrackedPatch].filter(p => p.trim());
}

function unquoteGitDiffPath(rawPath: string): string {
	let value = rawPath;
	if (value.startsWith('"') && value.endsWith('"')) {
		try {
			value = JSON.parse(value) as string;
		} catch {
			value = value.slice(1, -1);
		}
	}
	return value.replace(/^[ab]\//, "");
}

function parseDiffGitLinePaths(line: string): string[] {
	if (!line.startsWith("diff --git ")) return [];
	const rest = line.slice("diff --git ".length);
	const quoted = rest.match(/^("(?:\\.|[^"])+"|\/dev\/null) ("(?:\\.|[^"])+"|\/dev\/null)$/);
	const parts = quoted ? [quoted[1], quoted[2]] : rest.split(" ");
	if (parts.length < 2) return [];
	const paths = parts
		.slice(0, 2)
		.map(unquoteGitDiffPath)
		.filter(file => file && file !== "/dev/null");
	return [...new Set(paths)];
}

function patchTouchedFiles(patch: string): string[] {
	const files = new Set<string>();
	for (const line of patch.split("\n")) {
		for (const file of parseDiffGitLinePaths(line)) files.add(file);
	}
	return [...files];
}

async function applyDeltaOverBaselineWip(
	tmpDir: string,
	_taskId: string,
	patchText: string,
	wipPatches: readonly string[],
	baselineWip: BaselineWipContext,
): Promise<void> {
	for (const wip of wipPatches) {
		await git.patch.applyText(tmpDir, wip);
	}
	await git.patch.applyText(tmpDir, patchText);

	const wipFiles = new Set(wipPatches.flatMap(patchTouchedFiles));
	const deltaFiles = new Set(patchTouchedFiles(patchText));
	const wipOnly = [...wipFiles].filter(f => !deltaFiles.has(f));
	if (wipOnly.length === 0) return;

	// Any wipOnly file baselined as untracked cannot be in HEAD.
	// Everything else may or may not - verify against HEAD's tree.
	const untrackedSet = new Set(baselineWip.untracked);
	const candidates = wipOnly.filter(f => !untrackedSet.has(f));
	const inHead = candidates.length > 0 ? new Set(await git.ls.tree(tmpDir, "HEAD", candidates)) : new Set<string>();
	const toRestore = candidates.filter(f => inHead.has(f));
	const toRemove = wipOnly.filter(f => !toRestore.includes(f));
	if (toRestore.length > 0) {
		await git.restore(tmpDir, { source: "HEAD", staged: true, worktree: true, files: toRestore });
	}
	for (const rel of toRemove) {
		await fs.rm(path.join(tmpDir, rel), { force: true });
	}
}

async function commitPatchToBranchWorktree(
	tmpDir: string,
	taskId: string,
	patchText: string,
	message: string,
	baselineWip?: BaselineWipContext,
): Promise<void> {
	let plainErr: git.GitCommandError | undefined;
	try {
		await git.patch.applyText(tmpDir, patchText);
	} catch (err) {
		if (!(err instanceof git.GitCommandError)) throw err;
		plainErr = err;
	}
	if (plainErr) {
		let threeWayErr: git.GitCommandError | undefined;
		try {
			await git.patch.applyText(tmpDir, patchText, { threeWay: true });
		} catch (err) {
			if (!(err instanceof git.GitCommandError)) throw err;
			threeWayErr = err;
		}
		if (threeWayErr) {
			const wipPatches = collectWipPatches(baselineWip);
			if (wipPatches.length === 0 || !baselineWip) {
				const stderr = threeWayErr.result.stderr.slice(0, 2000);
				logger.error("commitToBranch: git apply --3way failed", {
					taskId,
					exitCode: threeWayErr.result.exitCode,
					stderr,
					initialStderr: plainErr.result.stderr.slice(0, 2000),
					patchSize: patchText.length,
					patchHead: patchText.slice(0, 500),
				});
				throw new Error(`git apply --3way failed for task ${taskId}: ${stderr}`);
			}
			try {
				await git.reset(tmpDir, { hard: true, target: "HEAD" });
				await applyDeltaOverBaselineWip(tmpDir, taskId, patchText, wipPatches, baselineWip);
			} catch (wipErr) {
				if (!(wipErr instanceof git.GitCommandError)) throw wipErr;
				const stderr = wipErr.result.stderr.slice(0, 2000);
				logger.error("commitToBranch: git apply with baseline WIP failed", {
					taskId,
					exitCode: wipErr.result.exitCode,
					stderr,
					threeWayStderr: threeWayErr.result.stderr.slice(0, 2000),
					initialStderr: plainErr.result.stderr.slice(0, 2000),
					patchSize: patchText.length,
					patchHead: patchText.slice(0, 500),
				});
				throw new Error(`git apply with baseline WIP failed for task ${taskId}: ${stderr}`);
			}
		}
	}
	await git.stage.files(tmpDir);
	await git.commit(tmpDir, message);
}

export interface CommitToBranchResult {
	branchName?: string;
	nestedPatches: NestedRepoPatch[];
}

/**
 * Commit task-only changes to a new branch.
 * Only root repo changes go on the branch. Nested repo patches are returned
 * separately since the parent git can't track files inside gitlinks.
 */
export async function commitToBranch(
	isolationDir: string,
	baseline: WorktreeBaseline,
	taskId: string,
	description: string | undefined,
	commitMessage?: (diff: string) => Promise<string | null>,
): Promise<CommitToBranchResult | null> {
	const { rootPatch, nestedPatches } = await captureDeltaPatch(isolationDir, baseline);
	if (!rootPatch.trim() && nestedPatches.length === 0) return null;

	const repoRoot = baseline.root.repoRoot;
	const branchName = `aery/task/${taskId}`;
	const fallbackMessage = description || taskId;

	// Only create a branch if the root repo has changes
	if (rootPatch.trim()) {
		await git.branch.create(repoRoot, branchName);
		const tmpDir = path.join(os.tmpdir(), `aery-branch-${Snowflake.next()}`);
		try {
			await git.worktree.add(repoRoot, tmpDir, branchName);
			const msg = (commitMessage && (await commitMessage(rootPatch))) || fallbackMessage;
			const wip = baselineHasRootWip(baseline.root) ? baseline.root : undefined;
			await commitPatchToBranchWorktree(tmpDir, taskId, rootPatch, msg, wip);
		} finally {
			await git.worktree.tryRemove(repoRoot, tmpDir);
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	}

	return { branchName: rootPatch.trim() ? branchName : undefined, nestedPatches };
}

export interface MergeBranchResult {
	merged: string[];
	failed: string[];
	conflict?: string;
}

/**
 * Cherry-pick task branch commits sequentially onto HEAD.
 * Each branch has a single commit that gets replayed cleanly.
 * Stops on first conflict and reports which branches succeeded.
 */
export async function mergeTaskBranches(
	repoRoot: string,
	branches: Array<{ branchName: string; taskId: string; description?: string }>,
): Promise<MergeBranchResult> {
	const merged: string[] = [];
	const failed: string[] = [];

	// Stash dirty working tree so cherry-pick can operate on a clean HEAD.
	// Without this, cherry-pick refuses to run when uncommitted changes exist.
	const didStash = await git.stash.push(repoRoot, "aery-task-merge");

	let conflictResult: MergeBranchResult | undefined;

	try {
		for (const { branchName } of branches) {
			try {
				await git.cherryPick(repoRoot, branchName);
			} catch (err) {
				try {
					await git.cherryPick.abort(repoRoot);
				} catch {
					/* no state to abort */
				}
				const stderr =
					err instanceof git.GitCommandError
						? err.result.stderr.trim()
						: err instanceof Error
							? err.message
							: String(err);
				failed.push(branchName);
				conflictResult = {
					merged,
					failed: [...failed, ...branches.slice(merged.length + failed.length).map(b => b.branchName)],
					conflict: `${branchName}: ${stderr}`,
				};
				break;
			}

			merged.push(branchName);
		}
	} finally {
		if (didStash) {
			try {
				await git.stash.pop(repoRoot, { index: true });
			} catch {
				// Stash-pop conflicts mean the replayed changes clash with the user's
				// uncommitted edits. Treat this as a merge failure so the caller preserves
				// recovery branches instead of reporting success and deleting them.
				logger.warn("Failed to restore stashed changes after task merge; stash entry preserved");
				if (!conflictResult) {
					conflictResult = {
						merged,
						failed: merged,
						conflict:
							"stash pop: cherry-picked changes conflict with uncommitted edits. Run `git stash pop` and resolve manually.",
					};
				}
			}
		}
	}

	return conflictResult ?? { merged, failed };
}

/** Clean up temporary task branches. */
export async function cleanupTaskBranches(repoRoot: string, branches: string[]): Promise<void> {
	for (const branch of branches) {
		await git.branch.tryDelete(repoRoot, branch);
	}
}

export const NON_LOCKING_GIT_ARGS = ["-c", "gc.auto=0", "-c", "core.commitGraph=false"] as const;

export interface PruneStaleWorktreesOptions {
	/** Root folder holding orphaned/stale worktrees (defaults to getWorktreesDir() from utils). */
	worktreesRoot?: string;
	/** Maximum age in ms before a non-active worktree directory is pruned (default 24h; pass 0 for all). */
	maxAgeMs?: number;
	/** When true, measure and report candidates without deleting files or pruning git refs. */
	dryRun?: boolean;
	/** Worktree paths currently in active use that must never be deleted. */
	activePaths?: Iterable<string>;
}

export interface PruneStaleWorktreesResult {
	scanned: number;
	removed: string[];
	skippedActive: string[];
	freedBytes: number;
	dryRun: boolean;
}

async function computeDirSizeBytes(dirPath: string): Promise<number> {
	let total = 0;
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const full = path.join(dirPath, entry.name);
		if (entry.isDirectory()) {
			total += await computeDirSizeBytes(full);
		} else if (entry.isFile()) {
			try {
				const st = await fs.stat(full);
				total += st.size;
			} catch {}
		}
	}
	return total;
}

/**
 * Scan for orphaned or stale agent worktrees (matching Claude Desktop `DeviceStorage`
 * worktree cleanup), compute reclaimed size, remove stale directories, and run
 * non-locking `git worktree prune`.
 */
export async function pruneStaleWorktrees(
	repoRoot: string,
	options: PruneStaleWorktreesOptions = {},
): Promise<PruneStaleWorktreesResult> {
	const root = options.worktreesRoot ?? getWorktreesDir();
	const maxAgeMs = options.maxAgeMs ?? 24 * 60 * 60 * 1000;
	const dryRun = Boolean(options.dryRun);
	const resolvedRepoRoot = path.resolve(repoRoot);
	const activeSet = new Set<string>([resolvedRepoRoot]);
	if (options.activePaths) {
		for (const p of options.activePaths) {
			activeSet.add(path.resolve(p));
		}
	}
	if (maxAgeMs > 0) {
		const prewarmed = prewarmedWorktrees.get(resolvedRepoRoot);
		if (prewarmed) {
			activeSet.add(path.resolve(prewarmed.path));
		}
	}

	const candidates = new Set<string>();
	try {
		const entries = await fs.readdir(root, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isDirectory()) {
				candidates.add(path.resolve(root, entry.name));
			}
		}
	} catch {
		// Worktrees root may not exist yet
	}

	try {
		const listed = await git.worktree.list(resolvedRepoRoot);
		for (const wt of listed) {
			const wtPath = path.resolve(wt.path);
			if (wtPath !== resolvedRepoRoot && wtPath.startsWith(path.resolve(root))) {
				candidates.add(wtPath);
			}
		}
	} catch {
		// Ignore git worktree list failure when repo has no extra worktrees
	}

	const now = Date.now();
	const removed: string[] = [];
	const skippedActive: string[] = [];
	let freedBytes = 0;

	for (const candidate of candidates) {
		if (activeSet.has(candidate)) {
			skippedActive.push(candidate);
			continue;
		}
		let stale = maxAgeMs <= 0;
		if (!stale) {
			try {
				const st = await fs.stat(candidate);
				stale = now - st.mtimeMs >= maxAgeMs;
			} catch {
				stale = true;
			}
		}
		if (!stale) {
			skippedActive.push(candidate);
			continue;
		}

		freedBytes += await computeDirSizeBytes(candidate);
		if (!dryRun) {
			try {
				await git.worktree.remove(resolvedRepoRoot, candidate, { force: true });
			} catch {
				await fs.rm(candidate, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		removed.push(candidate);
	}

	if (!dryRun) {
		try {
			await git.worktree.prune(resolvedRepoRoot);
		} catch {}
	}

	return {
		scanned: candidates.size,
		removed,
		skippedActive,
		freedBytes,
		dryRun,
	};
}

// ═══════════════════════════════════════════════════════════════════════════
// Background Worktree Pre-Warming Pool
// ═══════════════════════════════════════════════════════════════════════════

export interface PrewarmedWorktreeEntry {
	repoRoot: string;
	path: string;
	headSha: string;
	createdAt: number;
}

const prewarmedWorktrees = new Map<string, PrewarmedWorktreeEntry>();
const prewarmInFlight = new Map<string, Promise<PrewarmedWorktreeEntry | null>>();

async function pathExists(p: string): Promise<boolean> {
	try {
		await fs.access(p);
		return true;
	} catch {
		return false;
	}
}

async function detachCheckoutRef(worktreeDir: string, ref: string): Promise<boolean> {
	try {
		const proc = Bun.spawn(["git", ...NON_LOCKING_GIT_ARGS, "checkout", "--detach", ref], {
			cwd: worktreeDir,
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await proc.exited;
		return code === 0;
	} catch {
		return false;
	}
}

/**
 * Pre-warm a detached git worktree in the background for a repository so subsequent
 * `enter_worktree` calls claim an already-checked-out worktree instantaneously.
 */
export async function prewarmWorktree(
	repoRoot: string,
	options: { worktreesRoot?: string } = {},
): Promise<PrewarmedWorktreeEntry | null> {
	const resolvedRepoRoot = path.resolve(repoRoot);
	const existing = prewarmedWorktrees.get(resolvedRepoRoot);
	if (existing && (await pathExists(existing.path))) {
		return existing;
	}
	prewarmedWorktrees.delete(resolvedRepoRoot);

	const inflight = prewarmInFlight.get(resolvedRepoRoot);
	if (inflight) return inflight;

	const job = (async (): Promise<PrewarmedWorktreeEntry | null> => {
		try {
			const headSha = (await git.head.sha(resolvedRepoRoot)) ?? "";
			if (!headSha) return null;
			const root = options.worktreesRoot ?? getWorktreesDir();
			const prewarmDir = path.join(root, `.prewarm-${hashPath(resolvedRepoRoot)}-${Snowflake.next()}`);
			await fs.mkdir(root, { recursive: true });
			await git.worktree.add(resolvedRepoRoot, prewarmDir, headSha, { detach: true });
			const entry: PrewarmedWorktreeEntry = {
				repoRoot: resolvedRepoRoot,
				path: path.resolve(prewarmDir),
				headSha,
				createdAt: Date.now(),
			};
			prewarmedWorktrees.set(resolvedRepoRoot, entry);
			return entry;
		} catch (err) {
			logger.debug("prewarmWorktree failed", { repoRoot: resolvedRepoRoot, error: errorMessage(err) });
			return null;
		} finally {
			prewarmInFlight.delete(resolvedRepoRoot);
		}
	})();

	prewarmInFlight.set(resolvedRepoRoot, job);
	return job;
}

/**
 * Inspect whether a repository currently has a ready or in-flight pre-warmed worktree.
 */
export function getPrewarmedWorktreeStatus(repoRoot: string): {
	ready: boolean;
	path?: string;
	headSha?: string;
	inFlight: boolean;
} {
	const resolvedRepoRoot = path.resolve(repoRoot);
	const entry = prewarmedWorktrees.get(resolvedRepoRoot);
	return {
		ready: Boolean(entry),
		...(entry ? { path: entry.path, headSha: entry.headSha } : {}),
		inFlight: prewarmInFlight.has(resolvedRepoRoot),
	};
}

/**
 * Claim a pre-warmed detached worktree for `repoRoot` if available on disk.
 * Adjusts HEAD via non-locking detached checkout when `targetRef` differs from the pre-warmed SHA,
 * and optionally triggers non-blocking background replenishment for the next caller.
 */
export async function claimPrewarmedWorktree(
	repoRoot: string,
	options: { targetRef?: string; autoReplenish?: boolean; worktreesRoot?: string } = {},
): Promise<{ path: string; prewarmed: true; headSha: string } | null> {
	const resolvedRepoRoot = path.resolve(repoRoot);
	const entry = prewarmedWorktrees.get(resolvedRepoRoot);
	if (!entry) return null;
	prewarmedWorktrees.delete(resolvedRepoRoot);

	if (!(await pathExists(entry.path))) {
		return null;
	}

	const ref = options.targetRef?.trim() || "HEAD";
	const currentTargetSha =
		ref === "HEAD" ? ((await git.head.sha(resolvedRepoRoot)) ?? entry.headSha) : ref;
	if (currentTargetSha && currentTargetSha !== entry.headSha) {
		const ok = await detachCheckoutRef(entry.path, currentTargetSha);
		if (!ok) {
			await git.worktree.tryRemove(resolvedRepoRoot, entry.path, { force: true });
			return null;
		}
	}

	if (options.autoReplenish) {
		setImmediate(() => {
			void prewarmWorktree(resolvedRepoRoot, { worktreesRoot: options.worktreesRoot });
		});
	}

	return {
		path: entry.path,
		prewarmed: true,
		headSha: currentTargetSha || entry.headSha,
	};
}

/**
 * Clean up any unused pre-warmed worktrees (optionally scoped to one repository).
 */
export async function cleanupPrewarmedWorktrees(repoRoot?: string): Promise<number> {
	let cleaned = 0;
	const targets = repoRoot
		? (() => {
				const resolved = path.resolve(repoRoot);
				const e = prewarmedWorktrees.get(resolved);
				return e ? [e] : [];
			})()
		: Array.from(prewarmedWorktrees.values());

	for (const entry of targets) {
		prewarmedWorktrees.delete(entry.repoRoot);
		const removed = await git.worktree.tryRemove(entry.repoRoot, entry.path, { force: true });
		if (!removed) {
			await fs.rm(entry.path, { recursive: true, force: true }).catch(() => undefined);
			await git.worktree.prune(entry.repoRoot).catch(() => undefined);
		}
		cleaned++;
	}
	return cleaned;
}
