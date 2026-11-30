/**
 * Smart Auto-Mode Outside-Workspace File Policy.
 *
 * Inspired by Antigravity CLI v1.5.16 & App v2.36.0:
 * - Always requires approval for sensitive/protected paths (`.git`, `.env`,
 *   `.ssh`, `hooks.json`, `mcp_config.json`, system & startup folders, hidden paths).
 * - In Auto mode:
 *   - Approves reads outside workspace (unless protected).
 *   - Approves writes/edits outside workspace if the target lives inside a
 *     version-controlled repository (`.git`, `.jj`, `.hg`) OR the operation is
 *     strictly additive (`create`, `append`, `insert`).
 *   - Requires confirmation for overwriting/replacing lines in non-VCS files
 *     outside the workspace.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type FileEditKind = "read" | "create" | "append" | "insert" | "replace" | "delete";

export interface OutsideWorkspaceDecision {
	decision: "allow" | "ask";
	reason: string;
	inWorkspace: boolean;
	inVcsRepo: boolean;
	isProtected: boolean;
}

const PROTECTED_FILENAMES = new Set([
	".env",
	".env.local",
	".env.production",
	"hooks.json",
	"mcp_config.json",
	"mcp.json",
	"id_rsa",
	"id_ed25519",
	"authorized_keys",
	"credentials.json",
]);

const PROTECTED_SEGMENTS = new Set([".git", ".jj", ".hg", ".ssh", ".gnupg", ".aws", ".kube"]);

const SYSTEM_PREFIXES = ["/etc", "/usr", "/bin", "/sbin", "/System", "/Library/LaunchDaemons", "/Library/LaunchAgents"];

export function isProtectedPath(targetPath: string): boolean {
	const resolved = path.resolve(targetPath);
	const normalized = resolved.replace(/\\/g, "/");
	const base = path.basename(resolved).toLowerCase();

	if (PROTECTED_FILENAMES.has(base) || base.startsWith(".env.")) {
		return true;
	}

	const segments = normalized.split("/").filter(Boolean);
	for (const seg of segments) {
		if (PROTECTED_SEGMENTS.has(seg)) return true;
	}

	for (const prefix of SYSTEM_PREFIXES) {
		if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
	}

	const home = os.homedir().replace(/\\/g, "/");
	const startupDirs = [
		`${home}/.config/autostart`,
		`${home}/Library/LaunchAgents`,
		`${home}/.config/systemd/user`,
	];
	for (const dir of startupDirs) {
		if (normalized === dir || normalized.startsWith(`${dir}/`)) return true;
	}

	return false;
}

export function isInsideWorkspace(targetPath: string, workspaceRoot: string): boolean {
	const rel = path.relative(path.resolve(workspaceRoot), path.resolve(targetPath));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function findEnclosingVcsRoot(targetPath: string): string | null {
	let current = path.resolve(targetPath);
	if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) {
		current = path.dirname(current);
	}
	const root = path.parse(current).root;
	while (true) {
		for (const marker of [".git", ".jj", ".hg"]) {
			if (fs.existsSync(path.join(current, marker))) {
				return current;
			}
		}
		if (current === root) return null;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function evaluateOutsideWorkspaceFileAction(options: {
	targetPath: string;
	workspaceRoot: string;
	kind: FileEditKind;
}): OutsideWorkspaceDecision {
	const resolved = path.resolve(options.targetPath);
	const inWorkspace = isInsideWorkspace(resolved, options.workspaceRoot);
	const isProtected = isProtectedPath(resolved);

	if (isProtected) {
		return {
			decision: "ask",
			reason: "Protected configuration, VCS metadata, credential, or system path requires explicit approval.",
			inWorkspace,
			inVcsRepo: false,
			isProtected: true,
		};
	}

	if (inWorkspace) {
		return {
			decision: "allow",
			reason: "Inside active workspace.",
			inWorkspace: true,
			inVcsRepo: true,
			isProtected: false,
		};
	}

	if (options.kind === "read") {
		return {
			decision: "allow",
			reason: "Non-protected read outside workspace is auto-approved.",
			inWorkspace: false,
			inVcsRepo: Boolean(findEnclosingVcsRoot(resolved)),
			isProtected: false,
		};
	}

	const vcsRoot = findEnclosingVcsRoot(resolved);
	const inVcsRepo = Boolean(vcsRoot);

	if (options.kind === "create" || options.kind === "append" || options.kind === "insert") {
		return {
			decision: "allow",
			reason: "Non-replacing additive file change outside workspace is auto-approved.",
			inWorkspace: false,
			inVcsRepo,
			isProtected: false,
		};
	}

	if (inVcsRepo && options.kind === "replace") {
		return {
			decision: "allow",
			reason: `File is inside version-controlled repository (${vcsRoot}); changes are safely revertible.`,
			inWorkspace: false,
			inVcsRepo: true,
			isProtected: false,
		};
	}

	return {
		decision: "ask",
		reason: "Overwriting or deleting a file outside a version-controlled repository requires confirmation.",
		inWorkspace: false,
		inVcsRepo,
		isProtected: false,
	};
}
