/**
 * Tmux Multiplexer Launcher for Aery.
 *
 * Spawns an isolated tmux session with split panes:
 * - Left pane: Aery session running in the active workspace or git worktree
 * - Right pane: Interactive user shell opened in the target directory
 */
import { spawnSync } from "node:child_process";

export interface TmuxLaunchOptions {
	sessionName?: string;
	cwd: string;
	argv: string[];
}

export function isTmuxAvailable(): boolean {
	try {
		return Boolean(Bun.which("tmux"));
	} catch {
		return false;
	}
}

export function launchTmuxSession(options: TmuxLaunchOptions): boolean {
	if (!isTmuxAvailable()) {
		return false;
	}

	const sessionName = options.sessionName ?? `aery-${Date.now().toString(36)}`;
	const cwd = options.cwd;
	// Strip --tmux to prevent infinite respawn loops
	const filteredArgv = options.argv.filter(arg => arg !== "--tmux");
	const command = filteredArgv.map(arg => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ");

	// 1. Create detached tmux session running Aery in the worktree directory
	const newSession = spawnSync(
		"tmux",
		["new-session", "-d", "-s", sessionName, "-c", cwd, `AERY_TMUX_ACTIVE=1 ${command}`],
		{ stdio: "inherit" },
	);
	if (newSession.status !== 0) {
		return false;
	}

	// 2. Split window horizontally with an interactive shell in the worktree
	const userShell = process.env.SHELL || "/bin/bash";
	spawnSync("tmux", ["split-window", "-h", "-t", `${sessionName}:0`, "-c", cwd, userShell], {
		stdio: "ignore",
	});

	// 3. Focus back on the Aery pane (pane 0)
	spawnSync("tmux", ["select-pane", "-t", `${sessionName}:0.0`], { stdio: "ignore" });

	// 4. Attach to the session in the current terminal
	const attach = spawnSync("tmux", ["attach-session", "-t", sessionName], {
		stdio: "inherit",
	});

	return attach.status === 0;
}
