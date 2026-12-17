import { beforeAll, describe, expect, it } from "bun:test";
import { Markdown, renderLatexUnicode } from "@aryee337/aery-tui";
import { Settings } from "../src/config/settings";
import {
	DiffOverlayComponent,
	matchesDiffFilter,
	parseDiffCommandArgs,
	parseDiffFilterQuery,
	parseUnifiedGitDiff,
} from "../src/modes/components/diff-overlay";
import { getMarkdownTheme, initTheme } from "../src/modes/theme/theme";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

beforeAll(async () => {
	await Settings.init();
	await initTheme();
});

describe("Phase 2 TUI: /diff overlay & f:/-f: glob filters", () => {
	it("parses f: include globs, -f: exclude globs, and plain substrings", () => {
		const filter = parseDiffFilterQuery("f:packages/tui/** -f:*.test.ts markdown");
		expect(filter.includeGlobs).toEqual(["packages/tui/**"]);
		expect(filter.excludeGlobs).toEqual(["*.test.ts"]);
		expect(filter.substrings).toEqual(["markdown"]);

		expect(matchesDiffFilter("packages/tui/src/components/markdown.ts", filter)).toBe(true);
		expect(matchesDiffFilter("packages/tui/test/markdown.test.ts", filter)).toBe(false);
		expect(matchesDiffFilter("packages/coding-agent/src/markdown.ts", filter)).toBe(false);
	});

	it("parses /diff command arguments cleanly", () => {
		expect(parseDiffCommandArgs("--staged f:src/** -f:*.spec.ts")).toEqual({
			staged: true,
			ref: undefined,
			filterQuery: "f:src/** -f:*.spec.ts",
		});
		expect(parseDiffCommandArgs("HEAD~1 f:packages/**")).toEqual({
			staged: false,
			ref: "HEAD~1",
			filterQuery: "f:packages/**",
		});
	});

	it("parses unified git diff into per-file sections with +/- stats", () => {
		const sample = [
			"diff --git a/src/a.ts b/src/a.ts",
			"index 1111111..2222222 100644",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1,2 +1,3 @@",
			" const x = 1;",
			"-const y = 2;",
			"+const y = 3;",
			"+const z = 4;",
			"diff --git a/src/b.ts b/src/b.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/src/b.ts",
			"@@ -0,0 +1 @@",
			"+export const hello = true;",
		].join("\n");

		const files = parseUnifiedGitDiff(sample);
		expect(files).toHaveLength(2);
		expect(files[0]).toMatchObject({ path: "src/a.ts", status: "modified", added: 2, removed: 1 });
		expect(files[1]).toMatchObject({ path: "src/b.ts", status: "added", added: 1, removed: 0 });
	});

	it("renders live DiffOverlayComponent and handles interactive / filter input", () => {
		let closed = false;
		let renders = 0;
		const overlay = new DiffOverlayComponent(
			process.cwd(),
			"f:packages/tui/**",
			() => {
				closed = true;
			},
			() => {
				renders += 1;
			},
		);

		const initial = stripAnsi(overlay.render(100).join("\n"));
		expect(initial).toContain("Diff · Working Tree (HEAD)");
		expect(initial).toContain("f:packages/tui/**");

		// Enter filter mode, clear filter, exit filter mode, close overlay
		overlay.handleInput("/");
		overlay.handleInput("\x15"); // Ctrl+U
		overlay.handleInput("\r"); // Enter
		expect(renders).toBeGreaterThanOrEqual(3);

		overlay.handleInput("q");
		expect(closed).toBe(true);
	});
});

describe("Phase 2 TUI: Inline Unicode LaTeX in Markdown", () => {
	it("converts Greek letters, fractions, radicals, superscripts, and subscripts", () => {
		expect(renderLatexUnicode("E = mc^2")).toBe("E = mc²");
		expect(renderLatexUnicode("\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}")).toBe("∑ᵢ₌₁ⁿ xᵢ = (n(n+1))/2");
		expect(renderLatexUnicode("\\alpha + \\beta \\leq \\infty")).toBe("α + β ≤ ∞");
		expect(renderLatexUnicode("\\sqrt{x^2 + y^2}")).toBe("√(x² + y²)");
		expect(renderLatexUnicode("x \\in \\mathbb{R}")).toBe("x ∈ ℝ");
	});

	it("renders inline & display LaTeX in Markdown while preserving currency strings", () => {
		const md = new Markdown(
			[
				"Einstein wrote $E = mc^2$ and $\\alpha_1 + \\beta_2 \\to \\infty$.",
				"",
				"$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$",
				"",
				"Tickets cost $10 to $20 each.",
			].join("\n"),
			0,
			0,
			getMarkdownTheme(),
		);
		const rendered = stripAnsi(md.render(100).join("\n"));
		expect(rendered).toContain("E = mc²");
		expect(rendered).toContain("α₁ + β₂ → ∞");
		expect(rendered).toContain("∑ᵢ₌₁ⁿ i = (n(n+1))/2");
		expect(rendered).toContain("Tickets cost $10 to $20 each.");
	});
});
