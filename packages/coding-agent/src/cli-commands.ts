/**
 * Top-level CLI command table.
 *
 * Lives in its own module (importable without side effects) so that tests can
 * inspect the registered subcommands without triggering the side-effectful
 * top-level await in `cli.ts`. Adding a new subcommand here is enough to make
 * `runCli` route to it instead of forwarding the argv as a prompt to
 * `launch` - see #1496 for the original "args silently leak to the LLM"
 * regression that motivated the split.
 */
import type { CommandEntry } from "@aryee337/aery-utils/cli";

export const commands: CommandEntry[] = [
	{ name: "launch", load: () => import("./commands/launch").then(m => m.default), hidden: true, defaultCommand: true, description: "AI coding assistant" },
	{ name: "acp", load: () => import("./commands/acp").then(m => m.default), description: "Run Aery as an ACP (Agent Client Protocol) server over stdio" },
	{ name: "auth-broker", load: () => import("./commands/auth-broker").then(m => m.default), description: "Manage the aery auth-broker (credential vault)" },
	{ name: "auth-gateway", load: () => import("./commands/auth-gateway").then(m => m.default), description: "Run an auth-gateway forward proxy backed by the configured broker" },
	{ name: "agents", load: () => import("./commands/agents").then(m => m.default), description: "Manage bundled task agents" },
	{ name: "agentapi", load: () => import("./commands/agentapi").then(m => m.default), description: "Inter-agent IPC API bridge for session metadata and messaging" },
	{ name: "commit", load: () => import("./commands/commit").then(m => m.default), description: "Generate a commit message and update changelogs" },
	{ name: "completions", load: () => import("./commands/completions").then(m => m.default), description: "Print a shell completion script (bash, zsh, or fish)" },
	{ name: "__complete", load: () => import("./commands/complete").then(m => m.default), hidden: true, description: "" },
	{ name: "config", load: () => import("./commands/config").then(m => m.default), description: "Manage configuration settings" },
	{ name: "grep", load: () => import("./commands/grep").then(m => m.default), description: "Test grep tool" },
	{ name: "grpc-server", load: () => import("./commands/grpc-server").then(m => m.default), description: "Start the headless gRPC server interface for Aery" },
	{ name: "grievances", load: () => import("./commands/grievances").then(m => m.default), description: "View, clean, or push reported tool issues (auto-QA grievances)" },
	{ name: "install", load: () => import("./commands/install").then(m => m.default), description: "Install or link an extension package (alias of `plugin install`/`plugin link`)" },
	{ name: "plugin", load: () => import("./commands/plugin").then(m => m.default), description: "Manage plugins (install, uninstall, list, etc.)" },
	{ name: "setup", load: () => import("./commands/setup").then(m => m.default), description: "Run onboarding setup or install dependencies for optional features" },
	{ name: "shell", load: () => import("./commands/shell").then(m => m.default), description: "Interactive shell console" },
	{ name: "read", load: () => import("./commands/read").then(m => m.default), description: "Show what the read tool will return for a path or URL" },
	{ name: "ssh", load: () => import("./commands/ssh").then(m => m.default), description: "Manage SSH host configurations" },
	{ name: "stats", load: () => import("./commands/stats").then(m => m.default), description: "View usage statistics" },
	{ name: "update", load: () => import("./commands/update").then(m => m.default), description: "Check for and install updates" },
	{ name: "tiny-models", load: () => import("./commands/tiny-models").then(m => m.default), description: "Download tiny local models (session titles + memory)" },
	{ name: "models", load: () => import("./commands/models").then(m => m.default), description: "List available models across configured providers" },
	{ name: "mcp", load: () => import("./commands/mcp").then(m => m.default), description: "Manage Model Context Protocol (MCP) server configurations" },
	{ name: "changelog", load: () => import("./commands/changelog").then(m => m.default), description: "Show changelog and release notes" },
	{ name: "remote-control", load: () => import("./commands/remote-control").then(m => m.default), description: "Manage the remote-control background daemon (start, status, stop)" },
	{ name: "hub", load: () => import("./commands/hub").then(m => m.default), description: "Launch the interactive browser-based Web Hub dashboard" },
	{ name: "heal", load: () => import("./commands/heal").then(m => m.default), description: "Autonomously heal failing build or test commands in an isolated worktree" },
	{ name: "live", load: () => import("./commands/live").then(m => m.default), description: "Start a real-time Gemini Multimodal Live screen sharing, voice, and PC control session" },
	{ name: "mic-serve", load: () => import("./commands/mic-serve").then(m => m.default), description: "Serve real-time audio stream server for remote microphone companion input" },
	{ name: "sidecar", load: () => import("./commands/sidecar").then(m => m.default), description: "Manage persistent background sidecar companion processes" },
	{ name: "worktree", load: () => import("./commands/worktree").then(m => m.default), aliases: ["wt"], description: "List or clear agent-managed git worktrees (~/.aery/wt)" },
	{ name: "search", load: () => import("./commands/web-search").then(m => m.default), aliases: ["q"], description: "Test web search providers" },
	{ name: "features", load: () => import("./commands/features").then(m => m.default), description: "Inspect and manage Aery platform runtime feature flags" },
	{ name: "doctor", load: () => import("./commands/doctor").then(m => m.default), description: "Diagnose local Aery installation, config, auth, and runtime health" },
	{ name: "apply", load: () => import("./commands/apply").then(m => m.default), aliases: ["a"], description: "Apply code changes from a previous agent session to current workspace" },
	{ name: "review", load: () => import("./commands/review").then(m => m.default), description: "Review code changes non-interactively across working tree, branches, or commits" },
	{ name: "exec", load: () => import("./commands/exec").then(m => m.default), aliases: ["e"], description: "Run non-interactive headless agent execution matching codex exec" },
	{ name: "ultrareview", load: () => import("./commands/ultrareview").then(m => m.default), aliases: ["ur"], description: "Run an autonomous multi-agent code review of the current branch or target" },
	{ name: "import", load: () => import("./commands/import").then(m => m.default), description: "Import config, rules, and MCP servers from another AI coding agent into Aery" },
	{ name: "attach", load: () => import("./commands/attach").then(m => m.default), description: "Attach to a background agent session or view its current activity" },
	{ name: "logs", load: () => import("./commands/logs").then(m => m.default), description: "Print a background session's recent terminal output" },
	{ name: "stop", load: () => import("./commands/stop").then(m => m.default), aliases: ["kill"], description: "Stop a running background agent session" },
	{ name: "rm", load: () => import("./commands/rm").then(m => m.default), description: "Remove a background agent session from the registry" },
];

/**
 * Return true when `first` matches a registered subcommand name or alias.
 *
 * Flags (`-…`) and `@file` arguments are never subcommands; for those the CLI
 * runner skips ahead to the default `launch` command.
 */
export function isSubcommand(first: string | undefined): boolean {
	if (!first || first.startsWith("-") || first.startsWith("@")) return false;
	return commands.some(entry => entry.name === first || entry.aliases?.includes(first));
}
