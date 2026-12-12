/**
 * Desktop Accessibility Diffing (axDiff) & Per-App Consent Policy (appPolicyStore).
 *
 * Modeled after Antigravity v2.40.0 `axDiff.js` and `appPolicyStore.js`:
 * - Diffs two OS accessibility snapshots so the model sees only added, removed,
 *   and changed UI elements rather than re-reading entire widget trees.
 * - Enforces persisted per-application consent policies (`allow`, `ask`, `deny`)
 *   with safe dev defaults and sensitive security/password/wallet defaults.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@aryee337/aery-utils";

export interface AxTreeNodeLike {
	ref?: string;
	ref_id?: string;
	role?: string;
	name?: string;
	value?: unknown;
	states?: string[];
	focused?: boolean;
	checked?: boolean;
	selected?: boolean;
	expanded?: boolean;
	children?: AxTreeNodeLike[];
}

export interface AxDiffNodeSummary {
	key: string;
	ref?: string;
	role: string;
	name: string;
	value?: string;
	states?: string[];
}

export interface AxDiffChange {
	key: string;
	ref?: string;
	role: string;
	name: string;
	before: { value?: string; states?: string[] };
	after: { value?: string; states?: string[] };
}

export interface AxTreeDiff {
	added: AxDiffNodeSummary[];
	removed: AxDiffNodeSummary[];
	changed: AxDiffChange[];
	unchangedCount: number;
	prevTotal: number;
	nextTotal: number;
}

interface FlatAxNode {
	key: string;
	ref?: string;
	role: string;
	name: string;
	value?: string;
	states: string[];
}

function normalizeStates(node: AxTreeNodeLike): string[] {
	const set = new Set<string>();
	if (Array.isArray(node.states)) {
		for (const s of node.states) {
			if (typeof s === "string" && s.trim()) set.add(s.trim().toLowerCase());
		}
	}
	if (node.focused) set.add("focused");
	if (node.checked) set.add("checked");
	if (node.selected) set.add("selected");
	if (node.expanded) set.add("expanded");
	return Array.from(set).sort();
}

function normalizeValue(raw: unknown): string | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	if (typeof raw === "string") return raw.slice(0, 200);
	try {
		return JSON.stringify(raw).slice(0, 200);
	} catch {
		return String(raw).slice(0, 200);
	}
}

function flattenAxTree(root: AxTreeNodeLike | null | undefined): Map<string, FlatAxNode> {
	const map = new Map<string, FlatAxNode>();
	if (!root) return map;
	const seenKeys = new Map<string, number>();

	const walk = (node: AxTreeNodeLike, parentPath: string, siblingIndex: number): void => {
		const role = (node.role || "unknown").trim().toLowerCase();
		const name = (node.name || "").replace(/\s+/g, " ").trim().slice(0, 120);
		const ref = typeof node.ref_id === "string" && node.ref_id ? node.ref_id : node.ref;
		const value = normalizeValue(node.value);
		const states = normalizeStates(node);

		const segment = name ? `${role}:${name}` : `${role}#${siblingIndex}`;
		const baseKey = parentPath ? `${parentPath}/${segment}` : segment;
		const dupCount = seenKeys.get(baseKey) ?? 0;
		seenKeys.set(baseKey, dupCount + 1);
		const key = dupCount === 0 ? baseKey : `${baseKey}[${dupCount}]`;

		const isEmptyContainer =
			!name && !ref && value === undefined && states.length === 0 && (role === "panel" || role === "group" || role === "filler");
		if (!isEmptyContainer) {
			map.set(key, {
				key,
				...(ref ? { ref } : {}),
				role,
				name,
				...(value !== undefined ? { value } : {}),
				states,
			});
		}

		if (Array.isArray(node.children)) {
			node.children.forEach((child, idx) => {
				if (child) walk(child, key, idx);
			});
		}
	};

	walk(root, "", 0);
	return map;
}

function arraysEqual(a: string[], b: string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

/** Diff two OS accessibility trees into added, removed, and changed nodes. */
export function diffAccessibilityTrees(
	prevTree: AxTreeNodeLike | null | undefined,
	nextTree: AxTreeNodeLike | null | undefined,
): AxTreeDiff {
	const prevMap = flattenAxTree(prevTree);
	const nextMap = flattenAxTree(nextTree);

	const added: AxDiffNodeSummary[] = [];
	const removed: AxDiffNodeSummary[] = [];
	const changed: AxDiffChange[] = [];
	let unchangedCount = 0;

	for (const [key, nextNode] of nextMap) {
		const prevNode = prevMap.get(key);
		if (!prevNode) {
			added.push({
				key,
				...(nextNode.ref ? { ref: nextNode.ref } : {}),
				role: nextNode.role,
				name: nextNode.name,
				...(nextNode.value !== undefined ? { value: nextNode.value } : {}),
				...(nextNode.states.length ? { states: nextNode.states } : {}),
			});
			continue;
		}
		if (prevNode.value !== nextNode.value || !arraysEqual(prevNode.states, nextNode.states)) {
			changed.push({
				key,
				...(nextNode.ref ? { ref: nextNode.ref } : {}),
				role: nextNode.role,
				name: nextNode.name,
				before: {
					...(prevNode.value !== undefined ? { value: prevNode.value } : {}),
					...(prevNode.states.length ? { states: prevNode.states } : {}),
				},
				after: {
					...(nextNode.value !== undefined ? { value: nextNode.value } : {}),
					...(nextNode.states.length ? { states: nextNode.states } : {}),
				},
			});
		} else {
			unchangedCount += 1;
		}
	}

	for (const [key, prevNode] of prevMap) {
		if (!nextMap.has(key)) {
			removed.push({
				key,
				...(prevNode.ref ? { ref: prevNode.ref } : {}),
				role: prevNode.role,
				name: prevNode.name,
				...(prevNode.value !== undefined ? { value: prevNode.value } : {}),
				...(prevNode.states.length ? { states: prevNode.states } : {}),
			});
		}
	}

	return {
		added,
		removed,
		changed,
		unchangedCount,
		prevTotal: prevMap.size,
		nextTotal: nextMap.size,
	};
}

/** Format an `AxTreeDiff` into compact Markdown suitable for LLM context. */
export function formatAccessibilityDiffMarkdown(
	diff: AxTreeDiff,
	opts?: { app?: string; snapshotId?: string; maxItems?: number },
): string {
	const maxItems = opts?.maxItems ?? 40;
	const header = `### Accessibility Diff: ${opts?.app || "Desktop"}${opts?.snapshotId ? ` (Snapshot: \`${opts.snapshotId}\`)` : ""}`;
	const summary = `Summary: +${diff.added.length} added, -${diff.removed.length} removed, ~${diff.changed.length} changed, ${diff.unchangedCount} unchanged (${diff.prevTotal} -> ${diff.nextTotal} nodes)`;

	if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
		return `${header}\n\n${summary}\n\nNo UI changes detected.`;
	}

	const lines: string[] = [header, "", summary];

	const fmtNode = (n: AxDiffNodeSummary, sign: string) => {
		const refTag = n.ref ? ` [${n.ref}]` : "";
		const label = n.name ? `"${n.name}"` : "(unnamed)";
		const valTag = n.value !== undefined ? ` = "${n.value}"` : "";
		const stTag = n.states?.length ? ` (${n.states.join(", ")})` : "";
		return `- ${sign} **${n.role}** ${label}${refTag}${valTag}${stTag}`;
	};

	if (diff.added.length > 0) {
		lines.push("", "#### Added");
		for (const item of diff.added.slice(0, maxItems)) lines.push(fmtNode(item, "+"));
		if (diff.added.length > maxItems) lines.push(`- ... and ${diff.added.length - maxItems} more added`);
	}

	if (diff.changed.length > 0) {
		lines.push("", "#### Changed");
		for (const item of diff.changed.slice(0, maxItems)) {
			const refTag = item.ref ? ` [${item.ref}]` : "";
			const label = item.name ? `"${item.name}"` : "(unnamed)";
			lines.push(
				`- ~ **${item.role}** ${label}${refTag}: ${JSON.stringify(item.before)} -> ${JSON.stringify(item.after)}`,
			);
		}
		if (diff.changed.length > maxItems) lines.push(`- ... and ${diff.changed.length - maxItems} more changed`);
	}

	if (diff.removed.length > 0) {
		lines.push("", "#### Removed");
		for (const item of diff.removed.slice(0, maxItems)) lines.push(fmtNode(item, "-"));
		if (diff.removed.length > maxItems) lines.push(`- ... and ${diff.removed.length - maxItems} more removed`);
	}

	return lines.join("\n");
}

export type DesktopAppPolicyDecision = "allow" | "ask" | "deny";

export interface DesktopAppPolicyEntry {
	app: string;
	decision: DesktopAppPolicyDecision;
	updatedAt: number;
}

export const DEFAULT_SENSITIVE_APP_PATTERNS: readonly string[] = [
	"1password",
	"bitwarden",
	"keepass",
	"keepassxc",
	"gnome-keyring",
	"seahorse",
	"polkit",
	"gcr-prompter",
	"ssh-askpass",
	"ledger",
	"electrum",
	"metamask",
	"exodus",
	"trezor",
	"gnome-control-center",
	"systemsettings",
];

export const DEFAULT_SAFE_DEV_APP_PATTERNS: readonly string[] = [
	"kitty",
	"alacritty",
	"wezterm",
	"foot",
	"gnome-terminal",
	"konsole",
	"code",
	"cursor",
	"zed",
	"nvim",
	"vim",
	"tmux",
];

export const READ_ONLY_DESKTOP_AX_ACTIONS = new Set([
	"status",
	"snapshot",
	"list_windows",
	"list_apps",
	"find",
	"wait",
	"app_policy",
]);

function normalizeAppKey(appName: string): string {
	return appName.trim().toLowerCase();
}

/**
 * Persisted per-app consent policy store (`allow` | `ask` | `deny`) for
 * desktop automation actions.
 */
export class DesktopAppPolicyStore {
	readonly filePath: string;

	constructor(filePath = path.join(getAgentDir(), "desktop-app-policy.json")) {
		this.filePath = filePath;
	}

	#readOverrides(): Record<string, DesktopAppPolicyEntry> {
		try {
			if (!fs.existsSync(this.filePath)) return {};
			const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
				policies?: Record<string, DesktopAppPolicyEntry>;
			};
			return parsed?.policies && typeof parsed.policies === "object" ? parsed.policies : {};
		} catch {
			return {};
		}
	}

	#writeOverrides(policies: Record<string, DesktopAppPolicyEntry>): void {
		fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
		fs.writeFileSync(this.filePath, JSON.stringify({ policies }, null, 2), { encoding: "utf8", mode: 0o600 });
	}

	getPolicy(appName: string): {
		app: string;
		decision: DesktopAppPolicyDecision;
		source: "override" | "sensitive_default" | "dev_default" | "default";
	} {
		const key = normalizeAppKey(appName);
		const overrides = this.#readOverrides();
		if (key && overrides[key]) {
			return { app: key, decision: overrides[key].decision, source: "override" };
		}
		if (key && DEFAULT_SENSITIVE_APP_PATTERNS.some(pat => key === pat || key.includes(pat))) {
			return { app: key, decision: "ask", source: "sensitive_default" };
		}
		if (key && DEFAULT_SAFE_DEV_APP_PATTERNS.some(pat => key === pat || key.includes(pat))) {
			return { app: key, decision: "allow", source: "dev_default" };
		}
		return { app: key, decision: "allow", source: "default" };
	}

	setPolicy(appName: string, decision: DesktopAppPolicyDecision): DesktopAppPolicyEntry {
		const key = normalizeAppKey(appName);
		if (!key) throw new Error("App name must not be empty.");
		const overrides = this.#readOverrides();
		const entry: DesktopAppPolicyEntry = { app: key, decision, updatedAt: Date.now() };
		overrides[key] = entry;
		this.#writeOverrides(overrides);
		return entry;
	}

	removePolicy(appName: string): boolean {
		const key = normalizeAppKey(appName);
		const overrides = this.#readOverrides();
		if (!(key in overrides)) return false;
		delete overrides[key];
		this.#writeOverrides(overrides);
		return true;
	}

	listPolicies(): DesktopAppPolicyEntry[] {
		return Object.values(this.#readOverrides()).sort((a, b) => a.app.localeCompare(b.app));
	}

	async checkAction(
		appName: string | undefined,
		action: string,
		opts?: {
			ui?: {
				select(prompt: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
			};
			signal?: AbortSignal;
		},
	): Promise<{ allowed: boolean; decision: DesktopAppPolicyDecision; reason?: string }> {
		if (!appName || !appName.trim()) {
			return { allowed: true, decision: "allow" };
		}
		const resolved = this.getPolicy(appName);
		if (resolved.decision === "deny") {
			return {
				allowed: false,
				decision: "deny",
				reason: `Desktop automation is denied for app "${resolved.app}" by per-app policy.`,
			};
		}
		if (READ_ONLY_DESKTOP_AX_ACTIONS.has(action)) {
			return { allowed: true, decision: resolved.decision };
		}
		if (resolved.decision === "ask") {
			if (opts?.ui?.select) {
				const allowOnce = "Allow once";
				const alwaysAllow = `Always allow ${resolved.app}`;
				const deny = "Deny";
				const choice = await opts.ui.select(
					`Allow Aery to run desktop action "${action}" on sensitive app "${resolved.app}"?`,
					[allowOnce, alwaysAllow, deny],
					{ signal: opts.signal },
				);
				if (choice === alwaysAllow) {
					this.setPolicy(resolved.app, "allow");
					return { allowed: true, decision: "allow" };
				}
				if (choice === allowOnce) {
					return { allowed: true, decision: "ask" };
				}
				return {
					allowed: false,
					decision: "deny",
					reason: `User denied desktop action "${action}" for app "${resolved.app}".`,
				};
			}
			return {
				allowed: false,
				decision: "ask",
				reason: `App "${resolved.app}" requires explicit user consent before mutating desktop action "${action}". Run action="app_policy" with policy_action="set" after user approval.`,
			};
		}
		return { allowed: true, decision: resolved.decision };
	}
}
