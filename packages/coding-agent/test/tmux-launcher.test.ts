import { describe, expect, it } from "bun:test";
import { parseArgs } from "../src/cli/args";
import { isTmuxAvailable } from "../src/cli/tmux-launcher";

describe("Tmux Launcher & CLI flags", () => {
	it("parses --tmux flag correctly", () => {
		const args = parseArgs(["--tmux", "--worktree", "feature-x"]);
		expect(args.tmux).toBe(true);
		expect(args.worktree).toBe("feature-x");
	});

	it("leaves tmux undefined when not provided", () => {
		const args = parseArgs(["--worktree"]);
		expect(args.tmux).toBeUndefined();
		expect(args.worktree).toBe(true);
	});

	it("isTmuxAvailable returns boolean without throwing", () => {
		const available = isTmuxAvailable();
		expect(typeof available).toBe("boolean");
	});
});
