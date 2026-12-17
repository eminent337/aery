/**
 * Interactive `/diff` overlay with Claude Code-style `f:` / `-f:` glob path filters.
 *
 * Lets users inspect working-tree, staged (`--staged`), or ref-based git diffs
 * without leaving the Aery TUI:
 *  - `n` / `p` or `Tab` / `Shift+Tab`: switch files
 *  - `↑` / `↓` or `j` / `k`, `PgUp` / `PgDn`: scroll diff hunks
 *  - `/`: edit live filter query supporting `f:<glob>`, `-f:<glob>`, and plain substrings
 *  - `s`: toggle Working Tree (`HEAD`) vs Staged (`--cached`)
 *  - `Esc` / `q`: close overlay
 */
import { type Component, matchesKey, truncateToWidth, visibleWidth } from "@aryee337/aery-tui";
import { spawnSync } from "bun";
import { theme } from "../theme/theme";
import { bottomBorder, divider, row, topBorder } from "./overlay-box";

export interface DiffFileEntry {
	path: string;
	oldPath?: string;
	status: "modified" | "added" | "deleted" | "renamed";
	added: number;
	removed: number;
	lines: string[];
}

export interface ParsedDiffFilter {
	includeGlobs: string[];
	excludeGlobs: string[];
	substrings: string[];
}

/**
 * Convert a glob pattern (`*`, `**`, `?`) into a case-insensitive RegExp.
 */
function globToRegex(glob: string): RegExp {
	let pattern = glob.trim();
	if (pattern.startsWith("./")) pattern = pattern.slice(2);
	let regex = "^";
	let i = 0;
	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				// `**/` matches zero or more path segments; trailing `**` matches anything
				if (pattern[i + 2] === "/") {
					regex += "(?:.*/)?";
					i += 3;
				} else {
					regex += ".*";
					i += 2;
				}
			} else {
				regex += "[^/]*";
				i += 1;
			}
		} else if (ch === "?") {
			regex += "[^/]";
			i += 1;
		} else if ("\\^$+?.()|[]{}".includes(ch)) {
			regex += `\\${ch}`;
			i += 1;
		} else {
			regex += ch;
			i += 1;
		}
	}
	regex += "$";
	return new RegExp(regex, "i");
}

function matchGlob(filePath: string, glob: string): boolean {
	const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
	const g = glob.trim().replaceAll("\\", "/");
	if (!g) return true;
	// If the glob has no slash (e.g. `*.ts`), match either full path or basename
	if (!g.includes("/") && !g.includes("**")) {
		const base = normalized.split("/").pop() ?? normalized;
		return globToRegex(g).test(base) || globToRegex(g).test(normalized);
	}
	return globToRegex(g).test(normalized);
}

/**
 * Parse a filter query string supporting `f:<glob>`, `-f:<glob>`, and plain substrings.
 * Example: `f:packages/tui/** -f:*.test.ts markdown`
 */
export function parseDiffFilterQuery(query: string): ParsedDiffFilter {
	const includeGlobs: string[] = [];
	const excludeGlobs: string[] = [];
	const substrings: string[] = [];
	for (const rawToken of query.trim().split(/\s+/)) {
		const token = rawToken.trim();
		if (!token) continue;
		if (token.startsWith("-f:") && token.length > 3) {
			excludeGlobs.push(token.slice(3));
		} else if (token.startsWith("f:") && token.length > 2) {
			includeGlobs.push(token.slice(2));
		} else {
			substrings.push(token.toLowerCase());
		}
	}
	return { includeGlobs, excludeGlobs, substrings };
}

export function matchesDiffFilter(filePath: string, filter: ParsedDiffFilter): boolean {
	const normalized = filePath.replaceAll("\\", "/").toLowerCase();
	if (filter.includeGlobs.length > 0 && !filter.includeGlobs.some(g => matchGlob(filePath, g))) {
		return false;
	}
	if (filter.excludeGlobs.some(g => matchGlob(filePath, g))) {
		return false;
	}
	for (const sub of filter.substrings) {
		if (!normalized.includes(sub)) {
			return false;
		}
	}
	return true;
}

/**
 * Parse unified `git diff` output into per-file sections with +/- stats.
 */
export function parseUnifiedGitDiff(rawDiff: string): DiffFileEntry[] {
	if (!rawDiff.trim()) return [];
	const lines = rawDiff.split("\n");
	const files: DiffFileEntry[] = [];
	let current: DiffFileEntry | null = null;

	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (current) files.push(current);
			const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
			const oldPath = match?.[1];
			const newPath = match?.[2] ?? line.slice("diff --git ".length);
			current = {
				path: newPath,
				oldPath: oldPath && oldPath !== newPath ? oldPath : undefined,
				status: oldPath && oldPath !== newPath ? "renamed" : "modified",
				added: 0,
				removed: 0,
				lines: [],
			};
			continue;
		}
		if (!current) continue;
		if (line.startsWith("new file mode ")) {
			current.status = "added";
			continue;
		}
		if (line.startsWith("deleted file mode ")) {
			current.status = "deleted";
			continue;
		}
		if (line.startsWith("rename from ")) {
			current.status = "renamed";
			current.oldPath = line.slice("rename from ".length);
			continue;
		}
		if (
			line.startsWith("index ") ||
			line.startsWith("--- ") ||
			line.startsWith("+++ ") ||
			line.startsWith("rename to ") ||
			line.startsWith("similarity index ")
		) {
			continue;
		}
		if (line.startsWith("+") && !line.startsWith("+++")) {
			current.added += 1;
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			current.removed += 1;
		}
		current.lines.push(line);
	}
	if (current) files.push(current);
	return files;
}

/**
 * Split `/diff` CLI arguments into git ref/mode options and initial filter query.
 * Example: `--staged f:src/** -f:*.test.ts` -> `{ staged: true, ref: undefined, filterQuery: "f:src/** -f:*.test.ts" }`
 */
export function parseDiffCommandArgs(args?: string): {
	staged: boolean;
	ref?: string;
	filterQuery: string;
} {
	const tokens = (args ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	let staged = false;
	let ref: string | undefined;
	const filterTokens: string[] = [];

	for (const token of tokens) {
		if (token === "--staged" || token === "--cached") {
			staged = true;
		} else if (token.startsWith("f:") || token.startsWith("-f:")) {
			filterTokens.push(token);
		} else if (!ref && !token.startsWith("-")) {
			ref = token;
		} else {
			filterTokens.push(token);
		}
	}
	return { staged, ref, filterQuery: filterTokens.join(" ") };
}

function loadGitDiff(cwd: string, staged: boolean, ref?: string): { files: DiffFileEntry[]; label: string; error?: string } {
	const gitArgs = ["diff", "--no-color", "--unified=3"];
	let label = "Working Tree (HEAD)";
	if (staged) {
		gitArgs.push("--cached");
		label = "Staged (--cached)";
	} else if (ref) {
		gitArgs.push(ref);
		label = `Diff vs ${ref}`;
	} else {
		gitArgs.push("HEAD");
	}

	const result = spawnSync(["git", ...gitArgs], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		// Fallback for repos without HEAD commit yet
		if (!staged && !ref) {
			const fallback = spawnSync(["git", "diff", "--no-color", "--unified=3"], {
				cwd,
				stdout: "pipe",
				stderr: "pipe",
			});
			if (fallback.exitCode === 0) {
				const text = new TextDecoder().decode(fallback.stdout);
				return { files: parseUnifiedGitDiff(text), label: "Working Tree" };
			}
		}
		const stderr = new TextDecoder().decode(result.stderr).trim();
		return { files: [], label, error: stderr || `git diff exited with code ${result.exitCode}` };
	}
	const text = new TextDecoder().decode(result.stdout);
	return { files: parseUnifiedGitDiff(text), label };
}

function colorizeDiffLine(line: string, maxWidth: number): string {
	const clipped = truncateToWidth(line, maxWidth);
	if (line.startsWith("@@")) {
		return theme.fg("accent", clipped);
	}
	if (line.startsWith("+")) {
		return theme.fg("toolDiffAdded", clipped);
	}
	if (line.startsWith("-")) {
		return theme.fg("toolDiffRemoved", clipped);
	}
	return theme.fg("toolDiffContext", clipped);
}

export class DiffOverlayComponent implements Component {
	#cwd: string;
	#staged: boolean;
	#ref?: string;
	#label = "";
	#error?: string;
	#allFiles: DiffFileEntry[] = [];
	#filteredFiles: DiffFileEntry[] = [];
	#selectedFileIdx = 0;
	#scrollOffset = 0;
	#filterQuery: string;
	#editingFilter = false;
	#onClose: () => void;
	#onRequestRender: () => void;

	constructor(cwd: string, args: string | undefined, onClose: () => void, onRequestRender: () => void) {
		this.#cwd = cwd;
		const parsed = parseDiffCommandArgs(args);
		this.#staged = parsed.staged;
		this.#ref = parsed.ref;
		this.#filterQuery = parsed.filterQuery;
		this.#onClose = onClose;
		this.#onRequestRender = onRequestRender;
		this.#reload();
	}

	#reload(): void {
		const loaded = loadGitDiff(this.#cwd, this.#staged, this.#ref);
		this.#allFiles = loaded.files;
		this.#label = loaded.label;
		this.#error = loaded.error;
		this.#applyFilter();
	}

	#applyFilter(): void {
		const parsed = parseDiffFilterQuery(this.#filterQuery);
		this.#filteredFiles = this.#allFiles.filter(f => matchesDiffFilter(f.path, parsed));
		if (this.#selectedFileIdx >= this.#filteredFiles.length) {
			this.#selectedFileIdx = Math.max(0, this.#filteredFiles.length - 1);
		}
		this.#scrollOffset = 0;
	}

	handleInput(data: string): void {
		if (this.#editingFilter) {
			if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "return")) {
				this.#editingFilter = false;
				this.#onRequestRender();
				return;
			}
			if (matchesKey(data, "backspace")) {
				this.#filterQuery = this.#filterQuery.slice(0, -1);
				this.#applyFilter();
				this.#onRequestRender();
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				this.#filterQuery = "";
				this.#applyFilter();
				this.#onRequestRender();
				return;
			}
			if (data.length === 1 && data >= " " && data <= "~") {
				this.#filterQuery += data;
				this.#applyFilter();
				this.#onRequestRender();
			}
			return;
		}

		if (matchesKey(data, "escape") || data === "q" || matchesKey(data, "ctrl+c")) {
			this.#onClose();
			return;
		}

		if (data === "/") {
			this.#editingFilter = true;
			this.#onRequestRender();
			return;
		}

		if (data === "s") {
			this.#staged = !this.#staged;
			this.#ref = undefined;
			this.#reload();
			this.#onRequestRender();
			return;
		}

		if (data === "r") {
			this.#reload();
			this.#onRequestRender();
			return;
		}

		if (data === "n" || matchesKey(data, "tab") || matchesKey(data, "right")) {
			if (this.#filteredFiles.length > 0) {
				this.#selectedFileIdx = (this.#selectedFileIdx + 1) % this.#filteredFiles.length;
				this.#scrollOffset = 0;
				this.#onRequestRender();
			}
			return;
		}

		if (data === "p" || matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
			if (this.#filteredFiles.length > 0) {
				this.#selectedFileIdx =
					(this.#selectedFileIdx - 1 + this.#filteredFiles.length) % this.#filteredFiles.length;
				this.#scrollOffset = 0;
				this.#onRequestRender();
			}
			return;
		}

		const currentFile = this.#filteredFiles[this.#selectedFileIdx];
		const maxScroll = currentFile ? Math.max(0, currentFile.lines.length - 10) : 0;

		if (matchesKey(data, "down") || data === "j") {
			this.#scrollOffset = Math.min(maxScroll, this.#scrollOffset + 1);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 1);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.#scrollOffset = Math.min(maxScroll, this.#scrollOffset + 12);
			this.#onRequestRender();
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 12);
			this.#onRequestRender();
			return;
		}
		if (data === "g") {
			this.#scrollOffset = 0;
			this.#onRequestRender();
			return;
		}
		if (data === "G") {
			this.#scrollOffset = maxScroll;
			this.#onRequestRender();
		}
	}

	invalidate(): void {
		// Re-rendered dynamically from current state
	}

	render(width: number): string[] {
		const boxWidth = Math.max(40, width);
		const innerWidth = Math.max(20, boxWidth - 4);
		const totalRows = Math.max(16, (process.stdout.rows || 34) - 4);
		const out: string[] = [];

		const totalAdded = this.#filteredFiles.reduce((sum, f) => sum + f.added, 0);
		const totalRemoved = this.#filteredFiles.reduce((sum, f) => sum + f.removed, 0);
		const title = `Diff · ${this.#label}`;
		out.push(topBorder(boxWidth, title));

		// Summary & filter bar
		const countText =
			this.#filteredFiles.length === this.#allFiles.length
				? `${this.#filteredFiles.length} file${this.#filteredFiles.length === 1 ? "" : "s"}`
				: `${this.#filteredFiles.length}/${this.#allFiles.length} files`;
		const statsText = `${theme.fg("toolDiffAdded", `+${totalAdded}`)} ${theme.fg("toolDiffRemoved", `-${totalRemoved}`)}`;
		const filterPrompt = this.#editingFilter
			? theme.fg("accent", `Filter: ${this.#filterQuery}▎`)
			: this.#filterQuery
				? `${theme.fg("muted", "Filter:")} ${theme.fg("accent", this.#filterQuery)}`
				: theme.fg("dim", "Press / to filter (f:src/** -f:*.test.ts)");
		out.push(row(`${theme.bold(countText)}  ${statsText}  ${theme.fg("dim", "│")}  ${filterPrompt}`, boxWidth));
		out.push(divider(boxWidth));

		if (this.#error) {
			out.push(row(theme.fg("error", `Unable to load diff: ${this.#error}`), boxWidth));
			out.push(divider(boxWidth));
			out.push(row(theme.fg("dim", "s toggle staged · r reload · Esc/q close"), boxWidth));
			out.push(bottomBorder(boxWidth));
			return out;
		}

		if (this.#filteredFiles.length === 0) {
			const msg =
				this.#allFiles.length === 0
					? "Working tree is clean — no changes to display."
					: `No files match filter "${this.#filterQuery}". Press / to edit or Ctrl+U to clear.`;
			out.push(row(theme.fg("muted", msg), boxWidth));
			out.push(divider(boxWidth));
			out.push(row(theme.fg("dim", "/ filter · s toggle staged · r reload · Esc/q close"), boxWidth));
			out.push(bottomBorder(boxWidth));
			return out;
		}

		// Compact file strip (up to 4 lines if many files, showing selected file clearly)
		const maxFileRows = Math.min(4, this.#filteredFiles.length);
		const fileWindowStart = Math.max(
			0,
			Math.min(this.#selectedFileIdx - Math.floor(maxFileRows / 2), this.#filteredFiles.length - maxFileRows),
		);
		for (let i = fileWindowStart; i < fileWindowStart + maxFileRows; i++) {
			const f = this.#filteredFiles[i];
			const isSelected = i === this.#selectedFileIdx;
			const badge =
				f.status === "added"
					? theme.fg("toolDiffAdded", "A")
					: f.status === "deleted"
						? theme.fg("toolDiffRemoved", "D")
						: f.status === "renamed"
							? theme.fg("accent", "R")
							: theme.fg("warning", "M");
			const stat = `${theme.fg("toolDiffAdded", `+${f.added}`)} ${theme.fg("toolDiffRemoved", `-${f.removed}`)}`;
			const statWidth = visibleWidth(stat);
			const prefix = isSelected ? theme.fg("accent", "❯ ") : "  ";
			const nameAvail = Math.max(10, innerWidth - statWidth - 6);
			const displayName = truncateToWidth(f.path, nameAvail);
			const styledName = isSelected ? theme.bold(theme.fg("text", displayName)) : theme.fg("muted", displayName);
			const gap = Math.max(1, innerWidth - visibleWidth(prefix) - visibleWidth(badge) - 1 - visibleWidth(displayName) - statWidth);
			out.push(row(`${prefix}${badge} ${styledName}${" ".repeat(gap)}${stat}`, boxWidth));
		}

		out.push(divider(boxWidth));

		// Diff viewport for selected file
		const currentFile = this.#filteredFiles[this.#selectedFileIdx];
		const headerLine = `${theme.bold(currentFile.path)} ${theme.fg("dim", `(${this.#selectedFileIdx + 1}/${this.#filteredFiles.length})`)}`;
		out.push(row(headerLine, boxWidth));

		const bodyHeight = Math.max(6, totalRows - out.length - 3);
		const visibleDiffLines = currentFile.lines.slice(this.#scrollOffset, this.#scrollOffset + bodyHeight);
		for (const diffLine of visibleDiffLines) {
			out.push(row(colorizeDiffLine(diffLine, innerWidth), boxWidth));
		}
		for (let pad = visibleDiffLines.length; pad < bodyHeight; pad++) {
			out.push(row("", boxWidth));
		}

		out.push(divider(boxWidth));
		const scrollPct =
			currentFile.lines.length <= bodyHeight
				? "100%"
				: `${Math.min(100, Math.round(((this.#scrollOffset + bodyHeight) / currentFile.lines.length) * 100))}%`;
		const footer = this.#editingFilter
			? theme.fg("dim", "Type filter (f:glob -f:glob text) · Ctrl+U clear · Enter/Esc done")
			: theme.fg("dim", `↑/↓ scroll (${scrollPct}) · n/p file · / filter · s staged · r reload · Esc/q close`);
		out.push(row(footer, boxWidth));
		out.push(bottomBorder(boxWidth));
		return out;
	}
}
