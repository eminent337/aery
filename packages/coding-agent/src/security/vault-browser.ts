/**
 * Zero-LLM Browser Sign-In Autofill Bridge.
 *
 * Uses `ZeroLlmVault.useLogin()` to inject username, password, and live TOTP
 * directly into a browser tab's DOM inputs without ever exposing raw secrets
 * to the LLM context or tool return payload.
 */

import * as crypto from "node:crypto";
import type { DecryptedLoginSecret, VaultEntryMetadata, ZeroLlmVault } from "./vault";

interface EphemeralOtpEntry {
	id: string;
	code: string;
	origin: string;
	label: string;
	expiresAt: number;
}

const ONE_TIME_OTP_STORE = new Map<string, EphemeralOtpEntry>();
const ONE_TIME_OTP_TTL_MS = 3 * 60 * 1000;

export function isOneTimeOtpId(entryId: string): boolean {
	return entryId.startsWith("otp:");
}

function normalizeOriginSafe(rawUrl: string): string {
	try {
		return new URL(rawUrl).origin.toLowerCase();
	} catch {
		return rawUrl.trim().toLowerCase();
	}
}

/**
 * Store a temporary one-time verification code strictly in memory (never written to vault.db).
 * Auto-expires after 3 minutes and is deleted immediately on first use.
 */
export function storeOneTimeOtp(options: { code: string; origin: string; label?: string }): {
	id: string;
	origin: string;
	label: string;
} {
	const now = Date.now();
	for (const [k, v] of ONE_TIME_OTP_STORE.entries()) {
		if (v.expiresAt <= now) ONE_TIME_OTP_STORE.delete(k);
	}
	const origin = normalizeOriginSafe(options.origin);
	const label = options.label?.trim() || origin;
	const id = `otp:${crypto.randomUUID()}`;
	ONE_TIME_OTP_STORE.set(id, {
		id,
		code: options.code.trim(),
		origin,
		label,
		expiresAt: now + ONE_TIME_OTP_TTL_MS,
	});
	return { id, origin, label };
}

function consumeOneTimeOtp(otpId: string, currentUrl: string): EphemeralOtpEntry {
	const entry = ONE_TIME_OTP_STORE.get(otpId);
	if (!entry) {
		throw new Error(`One-time verification code "${otpId}" has expired or was already used.`);
	}
	if (entry.expiresAt <= Date.now()) {
		ONE_TIME_OTP_STORE.delete(otpId);
		throw new Error(`One-time verification code "${otpId}" has expired.`);
	}
	const currentOrigin = normalizeOriginSafe(currentUrl);
	if (entry.origin && currentOrigin && entry.origin !== currentOrigin) {
		throw new Error(
			`Origin mismatch for one-time code "${otpId}": expected ${entry.origin}, got ${currentOrigin}.`,
		);
	}
	ONE_TIME_OTP_STORE.delete(otpId);
	return entry;
}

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
const DEFAULT_TOTP_SELECTOR =
	'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="totp" i], input[name*="code" i]';

/**
 * Perform origin-verified, zero-LLM-exposure credential (or one-time OTP) injection into a browser tab.
 */
export async function executeVaultBrowserSignIn(
	vault: ZeroLlmVault,
	target: BrowserFillTarget,
	options: BrowserSignInOptions,
): Promise<BrowserSignInResult> {
	if (isOneTimeOtpId(options.entryId)) {
		const otp = consumeOneTimeOtp(options.entryId, target.currentUrl);
		const result = await target.fillFields({
			usernameSelector: options.usernameSelector ?? DEFAULT_USERNAME_SELECTOR,
			passwordSelector: options.passwordSelector ?? DEFAULT_PASSWORD_SELECTOR,
			totpSelector: options.totpSelector ?? DEFAULT_TOTP_SELECTOR,
			submitSelector: options.submitSelector,
			username: "",
			password: "",
			totpCode: otp.code,
		});
		const syntheticMeta: VaultEntryMetadata = {
			id: otp.id,
			kind: "secret",
			label: otp.label,
			origin: otp.origin,
			envVar: "ONE_TIME_OTP",
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		return {
			ok: true,
			entry: syntheticMeta,
			filledUsername: result.filledUsername,
			filledPassword: result.filledPassword,
			filledTotp: result.filledTotp,
			submitted: result.submitted,
		};
	}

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
