/**
 * Zero-LLM Browser Sign-In Autofill Bridge.
 *
 * Uses `ZeroLlmVault.useLogin()` to inject username, password, and live TOTP
 * directly into a browser tab's DOM inputs without ever exposing raw secrets
 * to the LLM context or tool return payload.
 */

import type { DecryptedLoginSecret, VaultEntryMetadata, ZeroLlmVault } from "./vault";

export interface BrowserFillTarget {
	currentUrl: string;
	/** Execute a trusted DOM fill script inside the browser tab without returning secret values. */
	fillFields: (fields: {
		usernameSelector: string;
		passwordSelector: string;
		totpSelector?: string;
		submitSelector?: string;
		username: string;
		password: string;
		totpCode?: string;
	}) => Promise<{ filledUsername: boolean; filledPassword: boolean; filledTotp: boolean; submitted: boolean }>;
}

export interface BrowserSignInOptions {
	entryId: string;
	usernameSelector?: string;
	passwordSelector?: string;
	totpSelector?: string;
	submitSelector?: string;
}

export interface BrowserSignInResult {
	ok: true;
	entry: VaultEntryMetadata;
	filledUsername: boolean;
	filledPassword: boolean;
	filledTotp: boolean;
	submitted: boolean;
}

const DEFAULT_USERNAME_SELECTOR =
	'input[type="email"], input[name*="user" i], input[name*="email" i], input[autocomplete="username"]';
const DEFAULT_PASSWORD_SELECTOR = 'input[type="password"], input[autocomplete="current-password"]';
const DEFAULT_TOTP_SELECTOR = 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i]';

/**
 * Perform origin-verified, zero-LLM-exposure credential injection into a browser tab.
 */
export async function executeVaultBrowserSignIn(
	vault: ZeroLlmVault,
	target: BrowserFillTarget,
	options: BrowserSignInOptions,
): Promise<BrowserSignInResult> {
	const used = await vault.useLogin(options.entryId, target.currentUrl, async (secret: DecryptedLoginSecret) => {
		return target.fillFields({
			usernameSelector: options.usernameSelector ?? DEFAULT_USERNAME_SELECTOR,
			passwordSelector: options.passwordSelector ?? DEFAULT_PASSWORD_SELECTOR,
			totpSelector: secret.totpCode ? (options.totpSelector ?? DEFAULT_TOTP_SELECTOR) : undefined,
			submitSelector: options.submitSelector,
			username: secret.username,
			password: secret.password,
			totpCode: secret.totpCode,
		});
	});

	return {
		ok: true,
		entry: used.entry,
		filledUsername: used.result.filledUsername,
		filledPassword: used.result.filledPassword,
		filledTotp: used.result.filledTotp,
		submitted: used.result.submitted,
	};
}
