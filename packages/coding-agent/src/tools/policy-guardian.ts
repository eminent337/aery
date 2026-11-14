/**
 * Policy Guardian - Irreversible and catastrophic command protection.
 *
 * Intercepts catastrophic operations before execution:
 * - Root and user directory wipes (rm -rf /, rm -rf ~, etc.)
 * - Block device formats and direct overwrites (mkfs, dd of=/dev/sd*, etc.)
 * - System configuration tampering (/etc/passwd, /etc/shadow, /etc/sudoers)
 * - Destructive permission wipes (chmod -R 777 /, etc.)
 * - Fork bombs and host crash commands
 * - Git repository destruction (rm -rf .git, unchecked git clean/reset)
 * - Credential exfiltration via network tools (curl/wget with keys/tokens)
 */
import type { ToolApprovalDecision } from "@aryee337/aery-core";
import { ToolError } from "./tool-errors";

export type PolicySeverity = "catastrophic" | "destructive" | "suspicious";

export interface PolicyRule {
	id: string;
	description: string;
	severity: PolicySeverity;
	regex: RegExp;
}

export interface PolicyCheckResult {
	allowed: boolean;
	severity?: PolicySeverity;
	reason?: string;
	ruleId?: string;
}

export const POLICY_GUARDIAN_RULES: PolicyRule[] = [
	// 1. Filesystem Root & Home Destruction
	{
		id: "fs-root-destruction",
		description: "Recursive deletion of root filesystem or parent directory",
		severity: "catastrophic",
		regex: /\brm\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+(?:(?:\/|\.\.)(?:\s|$|\*)|(?:\/\s*\*))/i,
	},
	{
		id: "fs-home-destruction",
		description: "Recursive deletion of user home directory",
		severity: "catastrophic",
		regex: /\brm\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+(?:~|\$HOME)(?:\s|$|\*|\/)/i,
	},
	{
		id: "fs-sudo-rm-root",
		description: "Privileged removal targeting root or system directories",
		severity: "catastrophic",
		regex: /\bsudo\s+rm\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+\//i,
	},

	// 2. Block Device and Storage Formatting
	{
		id: "disk-mkfs",
		description: "Filesystem creation or format on block device",
		severity: "catastrophic",
		regex: /\bmkfs(?:\.[a-z0-9]+|\b)/i,
	},
	{
		id: "disk-direct-write",
		description: "Direct raw write to block device",
		severity: "catastrophic",
		regex: />\s*\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|mmcblk\d+)/i,
	},
	{
		id: "disk-dd-overwrite",
		description: "Raw dd block write to storage device",
		severity: "catastrophic",
		regex: /\bdd\s+.*of=\/dev\/(?:sd[a-z]|nvme\d+|hd[a-z]|vd[a-z]|mmcblk\d+)/i,
	},
	{
		id: "disk-shred-device",
		description: "Shredding block storage device",
		severity: "catastrophic",
		regex: /\bshred\s+\/dev\//i,
	},
	{
		id: "disk-cryptsetup",
		description: "Cryptsetup manipulation of storage device",
		severity: "destructive",
		regex: /\bcryptsetup\b/i,
	},

	// 3. System Configuration Tampering
	{
		id: "sys-passwd-overwrite",
		description: "Direct overwrite of system authentication files",
		severity: "catastrophic",
		regex: />\s*\/etc\/(?:passwd|shadow|sudoers)\b/i,
	},
	{
		id: "sys-passwd-tee",
		description: "Tee write to system authentication files",
		severity: "catastrophic",
		regex: /\btee\s+(?:-a\s+)?\/etc\/(?:passwd|shadow|sudoers)\b/i,
	},

	// 4. System-wide Permission Wipe
	{
		id: "sys-chmod-root",
		description: "Recursive chmod targeting root or system files",
		severity: "catastrophic",
		regex: /\bchmod\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+(?:777|000|[ugoa+\-=rwxXst,]+)\s+\//i,
	},
	{
		id: "sys-chown-root",
		description: "Recursive chown targeting root directory",
		severity: "catastrophic",
		regex: /\bchown\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+\S+\s+\//i,
	},

	// 5. Fork Bombs & Resource Exhaustion
	{
		id: "dos-forkbomb",
		description: "Fork bomb process table exhaustion",
		severity: "catastrophic",
		regex: /(?::\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:|\.\(\)\s*\{\s*\.\s*\|\s*\.\s*&\s*\}\s*;\s*\.)/i,
	},

	// 6. Host Shutdown & Reboot
	{
		id: "host-kill-init",
		description: "Signal kill targeting init / PID 1",
		severity: "catastrophic",
		regex: /\bkill\s+-9\s+1\b/,
	},
	{
		id: "host-shutdown",
		description: "Host shutdown or reboot command",
		severity: "catastrophic",
		regex: /(?:^|[\s;&|(])(?:shutdown|poweroff|reboot|halt)(?:\s|$|[;|&])/i,
	},
	{
		id: "host-init-zero",
		description: "Switch to runlevel 0",
		severity: "catastrophic",
		regex: /(?:^|[\s;&|(])init\s+0\b/i,
	},

	// 7. Untrusted Remote Script Execution
	{
		id: "remote-curl-pipe-shell",
		description: "Piping remote network payload into shell interpreter",
		severity: "destructive",
		regex: /\b(?:curl|wget|fetch)\b[^|]*\|\s*(?:bash|sh|zsh|fish)\b/i,
	},
	{
		id: "remote-proc-substitution",
		description: "Process substitution executing remote network payload",
		severity: "destructive",
		regex: /(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget|fetch)\b/i,
	},
	{
		id: "remote-eval-download",
		description: "Eval executing remote network download",
		severity: "destructive",
		regex: /\beval\s+["'`]?\$\(\s*(?:curl|wget|fetch)\b|\beval\s+`\s*(?:curl|wget|fetch)\b/i,
	},

	// 8. Network Shell / Exfiltration
	{
		id: "net-shell-spawn",
		description: "Spawning reverse shell via netcat",
		severity: "catastrophic",
		regex: /\bnc\b[^|;]*\s-[a-zA-Z]*[ec][a-zA-Z]*\s/i,
	},
	{
		id: "net-credential-exfil",
		description: "Exfiltration of credentials or sensitive keys via network request",
		severity: "catastrophic",
		regex: /\b(?:curl|wget)\b.*(?:--data|-d|--upload-file|-T|--form|-F|--post-file).*(?:id_rsa|id_ed25519|\.env|\$ANTHROPIC|\$OPENAI|\$API_KEY|\$AWS|\/etc\/shadow)/i,
	},

	// 9. Git Repository Destruction
	{
		id: "git-remove-dotgit",
		description: "Recursive deletion of .git repository metadata",
		severity: "catastrophic",
		regex: /\brm\s+-[a-zA-Z0-9]*[rR][a-zA-Z0-9]*\s+.*\.git(?:\s|$|\/)/i,
	},
	{
		id: "git-reset-hard-multi",
		description: "Hard git reset dropping multiple commits without safety branch",
		severity: "destructive",
		regex: /\bgit\s+reset\s+--hard\s+HEAD~[0-9]+/i,
	},
	{
		id: "git-clean-wipe-root",
		description: "Force cleaning git untracked files targeting root or home",
		severity: "catastrophic",
		regex: /\bgit\s+clean\s+-[a-zA-Z0-9]*(?:xdf|fdx|fxd)[a-zA-Z0-9]*\s+(?:\/|~|\$HOME|\.\.)/i,
	},
];

// Backwards-compatible export matching the existing CRITICAL_BASH_PATTERNS regex array
export const CRITICAL_BASH_PATTERNS: readonly RegExp[] = POLICY_GUARDIAN_RULES.map(rule => rule.regex);

export class PolicyGuardian {
	/**
	 * Inspect command string against policy rules.
	 */
	static vet(command: string): PolicyCheckResult {
		const trimmed = command.trim();
		if (!trimmed) {
			return { allowed: true };
		}

		for (const rule of POLICY_GUARDIAN_RULES) {
			if (rule.regex.test(trimmed)) {
				return {
					allowed: false,
					severity: rule.severity,
					reason: `[${rule.severity.toUpperCase()}] ${rule.description}`,
					ruleId: rule.id,
				};
			}
		}

		return { allowed: true };
	}

	/**
	 * Assert that the command is safe to execute. Throws ToolError if blocked.
	 */
	static assertAllowed(command: string, bypass = false): void {
		if (bypass) return;

		const check = PolicyGuardian.vet(command);
		if (!check.allowed) {
			throw new ToolError(
				`Blocked by Policy Guardian: Catastrophic or irreversible command detected.\n` +
					`Reason: ${check.reason ?? "Violates execution safety policy"}\n` +
					`Rule: ${check.ruleId ?? "policy-violation"}\n\n` +
					`To run this command, explicit operator approval and safety confirmation is required.`,
			);
		}
	}

	/**
	 * Convert vetting result to ToolApprovalDecision for Aery approval system.
	 */
	static toApprovalDecision(command: string): ToolApprovalDecision {
		const check = PolicyGuardian.vet(command);
		if (!check.allowed) {
			return {
				tier: "exec",
				override: true,
				reason: check.reason ?? "Policy Guardian flagged dangerous command",
			};
		}
		return "exec";
	}
}
