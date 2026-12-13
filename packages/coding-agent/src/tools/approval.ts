/**
 * Tool approval resolution.
 *
 * Approval policy is declared by each tool. This module only knows how to:
 * - normalize user `tools.approval.<tool>: allow | deny | prompt` overrides,
 * - compare a tool capability tier against the active approval mode,
 * - format the generic approval prompt body.
 */
import type { AgentTool, ToolApprovalDecision, ToolTier } from "@aryee337/aery-core";
import { evaluateOutsideWorkspaceFileAction, type FileEditKind } from "../security/outside-workspace-policy";

export type { ToolApproval, ToolApprovalDecision, ToolTier } from "@aryee337/aery-core";

export type ApprovalPolicy = "allow" | "deny" | "prompt";
export type ApprovalMode =
	| "always-ask"
	| "write"
	| "yolo"
	| "proceed-in-sandbox"
	| "default"
	| "acceptEdits"
	| "plan"
	| "dontAsk"
	| "bypassPermissions";

export const VALID_APPROVAL_MODES: readonly ApprovalMode[] = [
	"always-ask",
	"write",
	"yolo",
	"proceed-in-sandbox",
	"default",
	"acceptEdits",
	"plan",
	"dontAsk",
	"bypassPermissions",
] as const;

const MODE_ALIAS_MAP = new Map<string, ApprovalMode>(
	VALID_APPROVAL_MODES.map(mode => [mode.toLowerCase(), mode]),
);

/**
 * Normalize a CLI or config approval/permission mode string into a canonical ApprovalMode.
 */
export function normalizeApprovalMode(raw: string | undefined): ApprovalMode | undefined {
	if (!raw) return undefined;
	return MODE_ALIAS_MAP.get(raw.trim().toLowerCase());
}

type ApprovalSubject = Pick<AgentTool, "name" | "approval" | "formatApprovalDetails">;

export interface ResolvedApproval {
	policy: ApprovalPolicy;
	tier: ToolTier;
	reason?: string;
	override: boolean;
}

const POLICY_VALUES: ReadonlySet<ApprovalPolicy> = new Set(["allow", "deny", "prompt"]);
const TIER_VALUES: ReadonlySet<ToolTier> = new Set(["read", "write", "exec"]);

const TIER_RANK: Record<ToolTier, number> = {
	read: 0,
	write: 1,
	exec: 2,
};

const APPROVAL_MODE_MAX_TIER: Record<ApprovalMode, ToolTier> = {
	"always-ask": "read",
	default: "read",
	dontAsk: "read",
	plan: "read",
	write: "write",
	acceptEdits: "write",
	yolo: "exec",
	"proceed-in-sandbox": "exec",
	bypassPermissions: "exec",
};

const DEFAULT_PROMPT_TRUNCATE_CHARS = 2000;

/** Best-effort conversion of an arbitrary user-supplied value to a policy. */
function normalizePolicy(value: unknown): ApprovalPolicy | undefined {
	if (typeof value !== "string") return undefined;
	const lowered = value.trim().toLowerCase();
	return POLICY_VALUES.has(lowered as ApprovalPolicy) ? (lowered as ApprovalPolicy) : undefined;
}

function isToolTier(value: unknown): value is ToolTier {
	return typeof value === "string" && TIER_VALUES.has(value as ToolTier);
}

function normalizeDecision(value: unknown): Omit<ResolvedApproval, "policy"> {
	if (isToolTier(value)) {
		return { tier: value, override: false };
	}

	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const tier = isToolTier(record.tier) ? record.tier : "exec";
		const reason = typeof record.reason === "string" && record.reason.length > 0 ? record.reason : undefined;
		return {
			tier,
			override: record.override === true,
			...(reason ? { reason } : {}),
		};
	}

	return { tier: "exec", override: false };
}

function getToolDecision(tool: ApprovalSubject, args: unknown): Omit<ResolvedApproval, "policy"> {
	const approval = tool.approval;
	const decision: ToolApprovalDecision | undefined = typeof approval === "function" ? approval(args) : approval;
	return normalizeDecision(decision);
}

function modeApprovesTier(mode: ApprovalMode, tier: ToolTier): boolean {
	return TIER_RANK[tier] <= TIER_RANK[APPROVAL_MODE_MAX_TIER[mode]];
}

/**
 * Resolve approval policy for a tool call.
 *
 * Resolution order:
 *  1. Tool `approval(args)` decision, defaulting to tier "exec" when omitted.
 *  2. User per-tool override, if set and valid.
 *  3. Active mode tier comparison.
 *
 * In yolo mode, override-based tool prompts are ignored; user `tools.approval`
 * settings remain authoritative.
 */
const FILE_TOOL_KINDS: Record<string, FileEditKind> = {
	read: "read",
	read_file: "read",
	write: "create",
	write_file: "create",
	edit: "replace",
	edit_file: "replace",
	ast_edit: "replace",
};

function extractFileToolPath(args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const rec = args as Record<string, unknown>;
	const raw = rec.path ?? rec.Path ?? rec.file_path ?? rec.filePath;
	return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function resolveApproval(
	tool: ApprovalSubject,
	args: unknown,
	mode: ApprovalMode,
	userConfig: Record<string, unknown> = {},
	workspaceRoot?: string,
): ResolvedApproval {
	const decision = getToolDecision(tool, args);
	const userPolicy = Object.hasOwn(userConfig, tool.name) ? normalizePolicy(userConfig[tool.name]) : undefined;

	if (mode === "yolo" || mode === "proceed-in-sandbox" || mode === "bypassPermissions") {
		return { policy: userPolicy ?? "allow", tier: decision.tier, override: false };
	}

	if (decision.override) {
		if (userPolicy === "deny") {
			return { policy: "deny", tier: decision.tier, override: true };
		}
		if (mode === "dontAsk") {
			return {
				policy: "deny",
				tier: decision.tier,
				override: true,
				reason: decision.reason ?? `Blocked by permission mode "dontAsk" (non-interactive).`,
			};
		}
		if (mode === "plan" && decision.tier !== "read") {
			return {
				policy: "deny",
				tier: decision.tier,
				override: true,
				reason: `Blocked by permission mode "plan" (read-only).`,
			};
		}
		return {
			policy: "prompt",
			tier: decision.tier,
			override: true,
			...(decision.reason ? { reason: decision.reason } : {}),
		};
	}

	if (userPolicy) {
		if (mode === "dontAsk" && userPolicy === "prompt") {
			return {
				policy: "deny",
				tier: decision.tier,
				override: false,
				reason: `Blocked by permission mode "dontAsk" (non-interactive).`,
			};
		}
		return { policy: userPolicy, tier: decision.tier, override: false };
	}

	// Smart Auto-Mode outside-workspace & protected-path guard
	if (mode === "write" || mode === "acceptEdits") {
		const fileKind = FILE_TOOL_KINDS[tool.name];
		const targetPath = fileKind ? extractFileToolPath(args) : undefined;
		if (fileKind && targetPath) {
			const effectiveKind: FileEditKind =
				fileKind === "create" &&
				typeof args === "object" &&
				args !== null &&
				(args as Record<string, unknown>).overwrite === true
					? "replace"
					: fileKind;
			const policyCheck = evaluateOutsideWorkspaceFileAction({
				targetPath,
				workspaceRoot: workspaceRoot ?? process.cwd(),
				kind: effectiveKind,
			});
			if (policyCheck.decision === "ask") {
				return {
					policy: "prompt",
					tier: decision.tier,
					override: true,
					reason: policyCheck.reason,
				};
			}
		}
	}

	if (modeApprovesTier(mode, decision.tier)) {
		return { policy: "allow", tier: decision.tier, override: false };
	}

	if (mode === "plan") {
		return {
			policy: "deny",
			tier: decision.tier,
			override: false,
			reason: decision.reason ?? `Blocked by permission mode "plan" (read-only).`,
		};
	}

	if (mode === "dontAsk") {
		return {
			policy: "deny",
			tier: decision.tier,
			override: false,
			reason: decision.reason ?? `Blocked by permission mode "dontAsk" (non-interactive).`,
		};
	}

	return {
		policy: "prompt",
		tier: decision.tier,
		override: false,
		...(decision.reason ? { reason: decision.reason } : {}),
	};
}

/**
 * Check if a tool call requires user approval.
 *
 * @throws Error if policy is 'deny'
 * @returns Object with required flag and optional reason for the prompt
 */
export function requiresApproval(
	tool: ApprovalSubject,
	args: unknown,
	mode: ApprovalMode,
	userConfig: Record<string, unknown> = {},
	workspaceRoot?: string,
): { required: boolean; reason?: string } {
	const { policy, reason } = resolveApproval(tool, args, mode, userConfig, workspaceRoot);

	if (policy === "deny") {
		const reasonSuffix = reason ? `\nReason: ${reason}` : "";
		throw new Error(
			`Tool "${tool.name}" is blocked by policy.${reasonSuffix}\n` +
				`To allow: set an allow override under "tools.approval.${tool.name}: allow" or change tools.approvalMode.`,
		);
	}

	if (policy === "prompt") return { required: true, reason };
	return { required: false };
}

export function truncateForPrompt(value: string, maxChars = DEFAULT_PROMPT_TRUNCATE_CHARS): string {
	if (value.length <= maxChars) return value;
	const omitted = value.length - maxChars;
	return `${value.slice(0, maxChars)}… (${omitted} chars truncated)`;
}

/**
 * Format the approval prompt body shown to the user.
 */
export function formatApprovalPrompt(tool: ApprovalSubject, args: unknown, reason?: string): string {
	const lines = [`Allow tool: ${tool.name}`];

	if (tool.name.startsWith("mcp__") && tool.approval === undefined) {
		lines.push("Origin: MCP server tool");
	}

	if (reason) {
		lines.push(`Reason: ${reason}`);
	}

	const details = tool.formatApprovalDetails?.(args);
	if (typeof details === "string") {
		if (details.length > 0) lines.push(details);
	} else if (Array.isArray(details)) {
		for (const detail of details) {
			if (detail.length > 0) lines.push(detail);
		}
	}

	return lines.join("\n");
}
