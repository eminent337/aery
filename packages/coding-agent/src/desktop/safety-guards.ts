/**
 * Desktop Safety Guards (`secureFocus` & Sensitive OS Category Blocklist).
 *
 * Inspired by n8n Nod's `desktop/main/computer-helper.mjs`:
 * - Detects focused password/secure accessibility nodes (`secureFocus`) so
 *   automated typing, clicking, or screenshot capture never leaks or tampers
 *   with password dialogs, keychain prompts, or auth forms.
 * - Blocks automated launch/control of sensitive OS categories (Settings,
 *   System, FileManager, Security, polkit/keyring dialogs) unless explicitly
 *   authorized by the user.
 */

export interface AccessibilityTreeNode {
	role?: string;
	name?: string;
	states?: string[];
	children?: AccessibilityTreeNode[];
}

const SECURE_ROLE_RE = /(?:password|secure|secret|pin[-_ ]?entry)/i;
const BLOCKED_CATEGORIES_RE = /(?:^|;)(?:Settings|System|FileManager|Security)(?:;|$)/i;
const SENSITIVE_WINDOW_RE =
	/(?:polkit|pinentry|seahorse|kwallet|gnome-keyring|1password|bitwarden|keepass|keychain access|system settings|control panel|sudo password|authentication required)/i;

export class DesktopSafetyGuardError extends Error {
	readonly reason: "SECURE_FOCUS" | "BLOCKED_CATEGORY" | "SENSITIVE_WINDOW";

	constructor(reason: "SECURE_FOCUS" | "BLOCKED_CATEGORY" | "SENSITIVE_WINDOW", message: string) {
		super(`Desktop safety guard (${reason}): ${message}`);
		this.name = "DesktopSafetyGuardError";
		this.reason = reason;
	}
}

/**
 * Returns true if an accessibility node represents a password or secure input.
 */
export function isSecurePasswordNode(node: AccessibilityTreeNode | null | undefined): boolean {
	if (!node) return false;
	if (node.states?.some(s => s.toLowerCase() === "secure" || s.toLowerCase() === "protected")) {
		return true;
	}
	return typeof node.role === "string" && SECURE_ROLE_RE.test(node.role);
}

/**
 * Recursively checks whether any focused node in an accessibility tree is a
 * password or secure input field.
 */
export function hasSecureFocus(node: AccessibilityTreeNode | null | undefined): boolean {
	if (!node) return false;
	const isFocused = node.states?.some(s => s.toLowerCase() === "focused") === true;
	if (isFocused && isSecurePasswordNode(node)) {
		return true;
	}
	if (Array.isArray(node.children)) {
		return node.children.some(child => hasSecureFocus(child));
	}
	return false;
}

/**
 * Returns true if a Linux `.desktop` Categories string includes a sensitive OS category.
 */
export function isBlockedDesktopCategory(categories: string | undefined): boolean {
	if (!categories) return false;
	return BLOCKED_CATEGORIES_RE.test(categories);
}

/**
 * Returns true if a window title or application class matches a sensitive
 * credential/security dialog or system settings surface.
 */
export function isSensitiveWindow(windowTitle?: string, appClass?: string): boolean {
	if (windowTitle && SENSITIVE_WINDOW_RE.test(windowTitle)) return true;
	if (appClass && SENSITIVE_WINDOW_RE.test(appClass)) return true;
	return false;
}

export interface DesktopSafetyCheckInput {
	action: string;
	windowTitle?: string;
	appClass?: string;
	desktopCategories?: string;
	accessibilityTree?: AccessibilityTreeNode | null;
	allowSensitive?: boolean;
}

/**
 * Enforce desktop safety guards before executing a mutating desktop action
 * (typing, clicking, key presses, app launch).
 */
export function assertDesktopActionSafe(input: DesktopSafetyCheckInput): void {
	if (input.allowSensitive) return;

	if (input.desktopCategories && isBlockedDesktopCategory(input.desktopCategories)) {
		throw new DesktopSafetyGuardError(
			"BLOCKED_CATEGORY",
			`Refusing "${input.action}" on blocked OS category (${input.desktopCategories}).`,
		);
	}

	if (isSensitiveWindow(input.windowTitle, input.appClass)) {
		throw new DesktopSafetyGuardError(
			"SENSITIVE_WINDOW",
			`Refusing "${input.action}" on sensitive security/system window "${input.windowTitle ?? input.appClass}". Use the Zero-LLM Vault or complete authentication manually.`,
		);
	}

	if (input.accessibilityTree && hasSecureFocus(input.accessibilityTree)) {
		throw new DesktopSafetyGuardError(
			"SECURE_FOCUS",
			`Refusing "${input.action}" while a password or secure input field has focus.`,
		);
	}
}
