/**
 * CLI argument parsing and help display
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Effort } from "@aryee337/aery-ai";
import { APP_NAME, logger } from "@aryee337/aery-utils";
import { parseEffort } from "../thinking";
import { type ApprovalMode, normalizeApprovalMode, VALID_APPROVAL_MODES } from "../tools/approval";
import { BUILTIN_TOOL_NAMES, BUILTIN_TOOL_NAME_SET } from "../tools/builtin-manifest";
export { getExtraHelpText, printHelp } from "./help-text";

const BUILTIN_BOT_HANDLES = new Set(["mailbot", "geobot", "jobbot", "socialbot"]);
const BOT_MENTION_ARG_RE = /^@([a-zA-Z][a-zA-Z0-9_-]{1,31})(?:\s+[\s\S]*)?$/;

function isBotMentionArg(arg: string): boolean {
	if (!arg.startsWith("@")) return false;
	if (fs.existsSync(arg.slice(1))) return false;
	const match = BOT_MENTION_ARG_RE.exec(arg);
	if (!match) return false;
	const handle = match[1].toLowerCase();
	if (BUILTIN_BOT_HANDLES.has(handle)) return true;
	return fs.existsSync(path.join(os.homedir(), ".aery", "bots", handle, "BOT.md"));
}

const VALID_THINKING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;

export type Mode = "text" | "json" | "rpc" | "acp" | "rpc-ui" | "fas" | "ferment";

export interface Args {
	cwd?: string;
	allowHome?: boolean;
	provider?: string;
	model?: string;
	smol?: string;
	slow?: string;
	plan?: string;
	apiKey?: string;
	systemPrompt?: string;
	appendSystemPrompt?: string;
	thinking?: Effort;
	hideThinking?: boolean;
	continue?: boolean;
	resume?: string | true;
	help?: boolean;
	version?: boolean;
	mode?: Mode;
	noSession?: boolean;
	sessionDir?: string;
	providerSessionId?: string;
	fork?: string;
	models?: string[];
	tools?: string[];
	noTools?: boolean;
	noLsp?: boolean;
	noPty?: boolean;
	hooks?: string[];
	extensions?: string[];
	noExtensions?: boolean;
	pluginDirs?: string[];
	print?: boolean;
	export?: string;
	noSkills?: boolean;
	skills?: string[];
	noRules?: boolean;
	listModels?: string | true;
	noTitle?: boolean;
	autoApprove?: boolean;
	approvalMode?: ApprovalMode;
	inputFormat?: "text" | "stream-json";
	outputFormat?: "text" | "json" | "stream-json";
	jsonSchema?: string;
	hub?: boolean;
	remoteControl?: boolean;
	dangerouslySkipPermissions?: boolean;
	worktree?: string | true;
	tmux?: boolean;
	allowedTools?: string[];
	disallowedTools?: string[];
	bare?: boolean;
	bg?: boolean;
	settings?: string;
	messages: string[];
	fileArgs: string[];
	/** Unknown flags (potentially extension flags) - map of flag name to value */
	unknownFlags: Map<string, boolean | string>;
}

export function parseArgs(inputArgs: string[], extensionFlags?: Map<string, { type: "boolean" | "string" }>): Args {
	// Work on a copy: the `--option=value` handling below splices the value
	// into the array, and callers reuse the same argv (the post-extension
	// reparse in `runRootCommand` parses it a second time). Mutating the input
	// would corrupt that later parse, so never touch the caller's array.
	const args = [...inputArgs];
	const result: Args = {
		messages: [],
		fileArgs: [],
		unknownFlags: new Map(),
	};

	for (let i = 0; i < args.length; i++) {
		let arg = args[i];
		const flagIndex = i;

		// Support --flag=value syntax (e.g. --tools=ask,read). The value is
		// spliced in as the next token so value-consuming flags pick it up via
		// `args[++i]`; a non-consuming flag (e.g. a boolean) leaves it behind and
		// the post-loop guard drops it so it is not mistaken for a message.
		let equalsValueIndex = -1;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eqIdx = arg.indexOf("=");
			const value = arg.slice(eqIdx + 1);
			arg = arg.slice(0, eqIdx);
			args.splice(i + 1, 0, value);
			equalsValueIndex = i + 1;
		}

		// Extension-registered flags take precedence over built-ins: a flag an
		// extension owns (e.g. plan-mode's boolean `--plan`) is parsed with the
		// extension's semantics rather than falling into a built-in branch. For a
		// value-taking built-in (`--plan`, `--model`, …) that branch would consume
		// the following token - eating the user's message and setting the wrong
		// built-in field - so registered flags shadow same-named built-ins here.
		const extFlag = arg.startsWith("--") ? extensionFlags?.get(arg.slice(2)) : undefined;
		if (extFlag) {
			const flagName = arg.slice(2);
			if (extFlag.type === "boolean") {
				result.unknownFlags.set(flagName, true);
			} else if (extFlag.type === "string" && i + 1 < args.length) {
				// Consume the value in `--flag=value` form, or when the next token is
				// not flag-looking. A `-`-prefixed token in space form is left to be
				// its own flag; pass a flag-looking value as `--flag=value`.
				if (equalsValueIndex !== -1 || !args[i + 1].startsWith("-")) {
					result.unknownFlags.set(flagName, args[++i]);
				}
			}
		} else if (arg === "--help" || arg === "-h") {
			result.help = true;
		} else if (arg === "--version" || arg === "-v") {
			result.version = true;
		} else if (arg === "--allow-home") {
			result.allowHome = true;
		} else if (arg === "--mode" && i + 1 < args.length) {
			const mode = args[++i];
			if (
				mode === "text" ||
				mode === "json" ||
				mode === "rpc" ||
				mode === "acp" ||
				mode === "rpc-ui" ||
				mode === "fas" ||
				mode === "ferment"
			) {
				result.mode = mode;
			}
		} else if (arg === "--continue" || arg === "-c") {
			result.continue = true;
		} else if (arg === "--resume" || arg === "-r" || arg === "--session" || arg === "--conversation") {
			const next = args[i + 1];
			if (next && !next.startsWith("-")) {
				result.resume = args[++i];
			} else {
				result.resume = true;
			}
		} else if (arg === "--fork" && i + 1 < args.length) {
			result.fork = args[++i];
		} else if (arg === "--provider" && i + 1 < args.length) {
			result.provider = args[++i];
		} else if (arg === "--model" && i + 1 < args.length) {
			result.model = args[++i];
		} else if (arg === "--smol" && i + 1 < args.length) {
			result.smol = args[++i];
		} else if (arg === "--slow" && i + 1 < args.length) {
			result.slow = args[++i];
		} else if (arg === "--plan" && i + 1 < args.length) {
			result.plan = args[++i];
		} else if (arg === "--api-key" && i + 1 < args.length) {
			result.apiKey = args[++i];
		} else if (arg === "--system-prompt" && i + 1 < args.length) {
			result.systemPrompt = args[++i];
		} else if (arg === "--append-system-prompt" && i + 1 < args.length) {
			result.appendSystemPrompt = args[++i];
		} else if (arg === "--provider-session-id" && i + 1 < args.length) {
			result.providerSessionId = args[++i];
		} else if (arg === "--no-session") {
			result.noSession = true;
		} else if (arg === "--session-dir" && i + 1 < args.length) {
			result.sessionDir = args[++i];
		} else if (arg === "--models" && i + 1 < args.length) {
			result.models = args[++i].split(",").map(s => s.trim());
		} else if (arg === "--no-tools") {
			result.noTools = true;
		} else if (arg === "--no-lsp") {
			result.noLsp = true;
		} else if (arg === "--no-pty") {
			result.noPty = true;
		} else if (arg === "--tools" && i + 1 < args.length) {
			const toolNames = args[++i]
				.split(",")
				.map(s => s.trim().toLowerCase())
				.filter(Boolean);
			const validTools: string[] = [];
			for (const name of toolNames) {
				if (BUILTIN_TOOL_NAME_SET.has(name)) {
					validTools.push(name);
				} else {
					logger.warn("Unknown tool passed to --tools", {
						tool: name,
						validTools: [...BUILTIN_TOOL_NAMES],
					});
				}
			}
			result.tools = validTools;
		} else if (arg === "--thinking" && i + 1 < args.length) {
			const rawThinking = args[++i];
			const thinking = parseEffort(rawThinking);
			if (thinking !== undefined) {
				result.thinking = thinking;
			} else {
				logger.warn("Invalid thinking level passed to --thinking", {
					level: rawThinking,
					validThinkingLevels: VALID_THINKING_EFFORTS,
				});
			}
		} else if (arg === "--hide-thinking") {
			result.hideThinking = true;
		} else if (arg === "--print" || arg === "-p") {
			result.print = true;
		} else if (arg === "--export" && i + 1 < args.length) {
			result.export = args[++i];
		} else if (arg === "--hook" && i + 1 < args.length) {
			result.hooks = result.hooks ?? [];
			result.hooks.push(args[++i]);
		} else if ((arg === "--extension" || arg === "-e") && i + 1 < args.length) {
			result.extensions = result.extensions ?? [];
			result.extensions.push(args[++i]);
		} else if (arg === "--plugin-dir" && i + 1 < args.length) {
			result.pluginDirs = result.pluginDirs ?? [];
			result.pluginDirs.push(args[++i]);
		} else if (arg === "--worktree" || arg === "-w") {
			const next = args[i + 1];
			if (next && !next.startsWith("-") && !next.startsWith("@")) {
				result.worktree = args[++i];
			} else {
				result.worktree = true;
			}
		} else if (arg === "--tmux") {
			result.tmux = true;
		} else if ((arg === "--allowed-tools" || arg === "--allowedTools") && i + 1 < args.length) {
			result.allowedTools = args[++i].split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
		} else if ((arg === "--disallowed-tools" || arg === "--disallowedTools") && i + 1 < args.length) {
			result.disallowedTools = args[++i].split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
		} else if (arg === "--bare") {
			result.bare = true;
			result.noExtensions = true;
			result.noSkills = true;
			result.noRules = true;
			result.noLsp = true;
			process.env.AERY_SIMPLE = "1";
		} else if (arg === "--bg" || arg === "--background") {
			result.bg = true;
		} else if (arg === "--no-extensions") {
			result.noExtensions = true;
		} else if (arg === "--no-skills") {
			result.noSkills = true;
		} else if (arg === "--no-rules") {
			result.noRules = true;
		} else if (arg === "--no-title") {
			result.noTitle = true;
		} else if (arg === "--auto-approve" || arg === "--yolo") {
			result.autoApprove = true;
		} else if (arg === "--dangerously-skip-permissions") {
			result.autoApprove = true;
			result.dangerouslySkipPermissions = true;
		} else if (arg === "--input-format" && i + 1 < args.length) {
			result.inputFormat = args[++i] as "text" | "stream-json";
		} else if (arg === "--output-format" && i + 1 < args.length) {
			result.outputFormat = args[++i] as "text" | "json" | "stream-json";
		} else if (arg === "--json-schema" && i + 1 < args.length) {
			result.jsonSchema = args[++i];
		} else if (arg === "--hub") {
			result.hub = true;
		} else if (arg === "--remote-control") {
			result.remoteControl = true;
		} else if (arg === "--settings" && i + 1 < args.length) {
			result.settings = args[++i];
		} else if ((arg === "--approval-mode" || arg === "--permission-mode") && i + 1 < args.length) {
			const rawMode = args[++i];
			const normalized = normalizeApprovalMode(rawMode);
			if (normalized) {
				result.approvalMode = normalized;
				if (normalized === "bypassPermissions" || normalized === "yolo") {
					result.autoApprove = true;
				}
			} else {
				logger.warn("Invalid value passed to --approval-mode / --permission-mode", {
					value: rawMode,
					validValues: [...VALID_APPROVAL_MODES],
				});
			}
		} else if (arg === "--skills" && i + 1 < args.length) {
			// Comma-separated glob patterns for skill filtering
			result.skills = args[++i].split(",").map(s => s.trim());
		} else if (arg === "--list-models") {
			// Check if next arg is a search pattern (not a flag or file arg)
			if (i + 1 < args.length && !args[i + 1].startsWith("-") && !args[i + 1].startsWith("@")) {
				result.listModels = args[++i];
			} else {
				result.listModels = true;
			}
		} else if (arg.startsWith("@")) {
			if (isBotMentionArg(arg)) {
				result.messages.push(arg);
			} else {
				result.fileArgs.push(arg.slice(1)); // Remove @ prefix
			}
		} else if (!arg.startsWith("-")) {
			result.messages.push(arg);
		}
		// Drop an unconsumed `--flag=value` value (e.g. a boolean flag): when no
		// branch advanced past the spliced token, remove it so it does not fall
		// through to a later iteration and become a positional message.
		if (equalsValueIndex !== -1 && i === flagIndex) {
			args.splice(equalsValueIndex, 1);
		}
	}

	return result;
}
