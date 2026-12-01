/**
 * Zero-LLM-Exposure Encrypted Vault (Logins, TOTP 2FA, & Payment Cards).
 *
 * Inspired by n8n Nod's `src/server/vault.ts` + `vault-crypto.ts`:
 * - Stores encrypted site logins (origin, username, password, TOTP secret)
 *   and payment cards in a local SQLite database using AES-256-GCM.
 * - Master key is derived from a local 32-byte key file (0600 permissions) or
 *   injected key bytes (for tests / OS keychain integration).
 * - Public listing APIs return metadata ONLY (id, kind, label, origin, username,
 *   hasTotp, last4) - NEVER raw passwords, TOTP codes, or full card numbers.
 * - Injection APIs (`useLogin`, `useTotp`, `useCard`) pass decrypted values ONLY
 *   to an executor callback (browser/desktop filler) and return a sanitized
 *   status object so raw secrets never enter the LLM context or transcripts.
 */

import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type VaultEntryKind = "login" | "card" | "secret";

export interface VaultEntryMetadata {
	id: string;
	kind: VaultEntryKind;
	label: string;
	origin?: string;
	username?: string;
	envVar?: string;
	hasTotp?: boolean;
	cardholder?: string;
	last4?: string;
	expiryMonth?: number;
	expiryYear?: number;
	createdAt: number;
	updatedAt: number;
}

export interface AddSecretInput {
	label: string;
	envVar: string;
	value: string;
	scope?: string;
}

export interface AddLoginInput {
	label: string;
	origin: string;
	username: string;
	password: string;
	totpSecret?: string;
}

export interface AddCardInput {
	label: string;
	cardholder: string;
	cardNumber: string;
	expiryMonth: number;
	expiryYear: number;
	cvv?: string;
}

export interface DecryptedLoginSecret {
	origin: string;
	username: string;
	password: string;
	totpCode?: string;
}

export interface DecryptedCardSecret {
	cardholder: string;
	cardNumber: string;
	expiryMonth: number;
	expiryYear: number;
	cvv?: string;
}

interface StoredVaultRow {
	id: string;
	kind: VaultEntryKind;
	label: string;
	origin: string | null;
	username: string | null;
	has_totp: number;
	cardholder: string | null;
	last4: string | null;
	expiry_month: number | null;
	expiry_year: number | null;
	ciphertext: Buffer;
	iv: Buffer;
	auth_tag: Buffer;
	created_at: number;
	updated_at: number;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer {
	const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const ch of cleaned) {
		const idx = BASE32_ALPHABET.indexOf(ch);
		if (idx < 0) continue;
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Buffer.from(bytes);
}

/**
 * Generate a standard RFC 6238 6-digit TOTP code (SHA-1, 30s period).
 */
export function generateTotpCode(secretBase32: string, timestampMs = Date.now(), periodSec = 30, digits = 6): string {
	const key = decodeBase32(secretBase32);
	if (key.length === 0) {
		throw new Error("Invalid Base32 TOTP secret");
	}
	const counter = Math.floor(timestampMs / 1000 / periodSec);
	const counterBuf = Buffer.alloc(8);
	counterBuf.writeBigUInt64BE(BigInt(counter));
	const hmac = crypto.createHmac("sha1", key).update(counterBuf).digest();
	const offset = hmac[hmac.length - 1]! & 0x0f;
	const binary =
		((hmac[offset]! & 0x7f) << 24) |
		((hmac[offset + 1]! & 0xff) << 16) |
		((hmac[offset + 2]! & 0xff) << 8) |
		(hmac[offset + 3]! & 0xff);
	const otp = binary % 10 ** digits;
	return String(otp).padStart(digits, "0");
}

function normalizeOrigin(raw: string): string {
	const trimmed = raw.trim();
	try {
		const url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
		return url.origin.toLowerCase();
	} catch {
		return trimmed.toLowerCase();
	}
}

function loadOrCreateKey(keyPath: string): Buffer {
	if (fs.existsSync(keyPath)) {
		const raw = fs.readFileSync(keyPath);
		if (raw.length === 32) return raw;
		return crypto.createHash("sha256").update(raw).digest();
	}
	fs.mkdirSync(path.dirname(keyPath), { recursive: true });
	const key = crypto.randomBytes(32);
	fs.writeFileSync(keyPath, key, { mode: 0o600 });
	return key;
}

export class ZeroLlmVault {
	readonly #db: Database;
	readonly #masterKey: Buffer;
	#closed = false;

	constructor(dbPath: string, options?: { masterKey?: Buffer; keyPath?: string }) {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		this.#masterKey =
			options?.masterKey ??
			loadOrCreateKey(options?.keyPath ?? path.join(path.dirname(dbPath), ".vault.key"));
		if (this.#masterKey.length !== 32) {
			throw new Error("ZeroLlmVault masterKey must be exactly 32 bytes");
		}
		this.#db = new Database(dbPath);
		this.#db.exec(`
			CREATE TABLE IF NOT EXISTS vault_entries (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				label TEXT NOT NULL,
				origin TEXT,
				username TEXT,
				has_totp INTEGER NOT NULL DEFAULT 0,
				cardholder TEXT,
				last4 TEXT,
				expiry_month INTEGER,
				expiry_year INTEGER,
				ciphertext BLOB NOT NULL,
				iv BLOB NOT NULL,
				auth_tag BLOB NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_vault_origin ON vault_entries(origin);
		`);
	}

	#seal(payload: unknown): { ciphertext: Buffer; iv: Buffer; authTag: Buffer } {
		const iv = crypto.randomBytes(12);
		const cipher = crypto.createCipheriv("aes-256-gcm", this.#masterKey, iv);
		const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
		const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
		const authTag = cipher.getAuthTag();
		return { ciphertext, iv, authTag };
	}

	#open<T>(row: StoredVaultRow): T {
		const decipher = crypto.createDecipheriv("aes-256-gcm", this.#masterKey, row.iv);
		decipher.setAuthTag(row.auth_tag);
		const plaintext = Buffer.concat([decipher.update(row.ciphertext), decipher.final()]).toString("utf8");
		return JSON.parse(plaintext) as T;
	}

	#toMetadata(row: StoredVaultRow): VaultEntryMetadata {
		return {
			id: row.id,
			kind: row.kind,
			label: row.label,
			...(row.origin ? { origin: row.origin } : {}),
			...(row.kind === "secret" && row.username ? { envVar: row.username } : {}),
			...(row.kind !== "secret" && row.username ? { username: row.username } : {}),
			...(row.kind === "login" ? { hasTotp: row.has_totp === 1 } : {}),
			...(row.cardholder ? { cardholder: row.cardholder } : {}),
			...(row.last4 ? { last4: row.last4 } : {}),
			...(row.expiry_month !== null ? { expiryMonth: row.expiry_month } : {}),
			...(row.expiry_year !== null ? { expiryYear: row.expiry_year } : {}),
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		};
	}

	addLogin(input: AddLoginInput): VaultEntryMetadata {
		const id = crypto.randomUUID();
		const now = Date.now();
		const origin = normalizeOrigin(input.origin);
		const sealed = this.#seal({
			origin,
			username: input.username,
			password: input.password,
			totpSecret: input.totpSecret || undefined,
		});
		this.#db
			.query(
				`INSERT INTO vault_entries (id, kind, label, origin, username, has_totp, ciphertext, iv, auth_tag, created_at, updated_at)
				 VALUES (?, 'login', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.label.trim(),
				origin,
				input.username.trim(),
				input.totpSecret ? 1 : 0,
				sealed.ciphertext,
				sealed.iv,
				sealed.authTag,
				now,
				now,
			);
		return this.getMetadata(id)!;
	}

	addCard(input: AddCardInput): VaultEntryMetadata {
		const digits = input.cardNumber.replace(/\D/g, "");
		if (digits.length < 12 || digits.length > 19) {
			throw new Error("Card number must be between 12 and 19 digits");
		}
		const id = crypto.randomUUID();
		const now = Date.now();
		const last4 = digits.slice(-4);
		const sealed = this.#seal({
			cardholder: input.cardholder.trim(),
			cardNumber: digits,
			expiryMonth: input.expiryMonth,
			expiryYear: input.expiryYear,
			cvv: input.cvv || undefined,
		});
		this.#db
			.query(
				`INSERT INTO vault_entries (id, kind, label, cardholder, last4, expiry_month, expiry_year, ciphertext, iv, auth_tag, created_at, updated_at)
				 VALUES (?, 'card', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				input.label.trim(),
				input.cardholder.trim(),
				last4,
				input.expiryMonth,
				input.expiryYear,
				sealed.ciphertext,
				sealed.iv,
				sealed.authTag,
				now,
				now,
			);
		return this.getMetadata(id)!;
	}

	getMetadata(id: string): VaultEntryMetadata | undefined {
		const row = this.#db.query("SELECT * FROM vault_entries WHERE id = ?").get(id) as StoredVaultRow | null;
		return row ? this.#toMetadata(row) : undefined;
	}

	/**
	 * List entries returning ONLY non-secret metadata safe for the LLM context.
	 */
	listMetadata(filter?: { kind?: VaultEntryKind; origin?: string }): VaultEntryMetadata[] {
		const rows = this.#db.query("SELECT * FROM vault_entries ORDER BY updated_at DESC").all() as StoredVaultRow[];
		const targetOrigin = filter?.origin ? normalizeOrigin(filter.origin) : undefined;
		return rows
			.filter(row => {
				if (filter?.kind && row.kind !== filter.kind) return false;
				if (targetOrigin && row.origin !== targetOrigin) return false;
				return true;
			})
			.map(row => this.#toMetadata(row));
	}

	remove(id: string): boolean {
		const res = this.#db.query("DELETE FROM vault_entries WHERE id = ?").run(id);
		return res.changes > 0;
	}

	/**
	 * Inject a decrypted login into a trusted executor callback (e.g. browser filler).
	 * The executor receives the secret; the caller receives only non-secret status.
	 */
	async useLogin<TResult>(
		id: string,
		expectedOrigin: string,
		executor: (secret: DecryptedLoginSecret) => Promise<TResult>,
	): Promise<{ ok: true; entry: VaultEntryMetadata; result: TResult }> {
		const row = this.#db
			.query("SELECT * FROM vault_entries WHERE id = ? AND kind = 'login'")
			.get(id) as StoredVaultRow | null;
		if (!row) {
			throw new Error(`Vault login entry "${id}" not found`);
		}
		const normalizedExpected = normalizeOrigin(expectedOrigin);
		if (row.origin && row.origin !== normalizedExpected) {
			throw new Error(
				`Vault origin mismatch: entry "${row.label}" is bound to ${row.origin}, refusing use on ${normalizedExpected}`,
			);
		}
		const payload = this.#open<{ origin: string; username: string; password: string; totpSecret?: string }>(row);
		const totpCode = payload.totpSecret ? generateTotpCode(payload.totpSecret) : undefined;
		const result = await executor({
			origin: payload.origin,
			username: payload.username,
			password: payload.password,
			...(totpCode ? { totpCode } : {}),
		});
		return { ok: true, entry: this.#toMetadata(row), result };
	}

	/**
	 * Inject a decrypted payment card into a trusted checkout executor callback.
	 */
	async useCard<TResult>(
		id: string,
		executor: (secret: DecryptedCardSecret) => Promise<TResult>,
	): Promise<{ ok: true; entry: VaultEntryMetadata; result: TResult }> {
		const row = this.#db
			.query("SELECT * FROM vault_entries WHERE id = ? AND kind = 'card'")
			.get(id) as StoredVaultRow | null;
		if (!row) {
			throw new Error(`Vault card entry "${id}" not found`);
		}
		const payload = this.#open<DecryptedCardSecret>(row);
		const result = await executor(payload);
		return { ok: true, entry: this.#toMetadata(row), result };
	}

	/**
	 * Store an encrypted API key, token, or arbitrary secret bound to an
	 * environment variable name (e.g. `STRIPE_API_KEY`). Replaces any existing
	 * secret with the same `envVar`.
	 */
	addSecret(input: AddSecretInput): VaultEntryMetadata {
		const envVar = input.envVar
			.trim()
			.toUpperCase()
			.replace(/[^A-Z0-9_]+/g, "_");
		if (!envVar || !/^[A-Z_][A-Z0-9_]*$/.test(envVar)) {
			throw new Error(`Invalid secret envVar "${input.envVar}". Use e.g. STRIPE_API_KEY.`);
		}
		if (!input.value) {
			throw new Error("Secret value cannot be empty.");
		}
		const now = Date.now();
		const existing = this.#db
			.query("SELECT id, created_at FROM vault_entries WHERE kind = 'secret' AND username = ?")
			.get(envVar) as { id: string; created_at: number } | null;
		const id = existing?.id ?? crypto.randomUUID();
		const createdAt = existing?.created_at ?? now;
		const sealed = this.#seal({
			envVar,
			value: input.value,
			scope: input.scope?.trim() || undefined,
		});
		if (existing) {
			this.#db
				.query(
					`UPDATE vault_entries SET label = ?, origin = ?, ciphertext = ?, iv = ?, auth_tag = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.run(
					input.label.trim() || envVar,
					input.scope?.trim() || null,
					sealed.ciphertext,
					sealed.iv,
					sealed.authTag,
					now,
					id,
				);
		} else {
			this.#db
				.query(
					`INSERT INTO vault_entries (id, kind, label, origin, username, has_totp, ciphertext, iv, auth_tag, created_at, updated_at)
					 VALUES (?, 'secret', ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					input.label.trim() || envVar,
					input.scope?.trim() || null,
					envVar,
					sealed.ciphertext,
					sealed.iv,
					sealed.authTag,
					createdAt,
					now,
				);
		}
		return this.getMetadata(id)!;
	}

	/**
	 * Decrypt one or more secrets ONLY into an executor callback's env map, and
	 * return a `redact(text)` scrubber that strips any accidental echo of the
	 * secret values before output is returned to the LLM.
	 */
	async useSecrets<TResult>(
		identifiers: string[],
		executor: (env: Record<string, string>, redact: (text: string) => string) => Promise<TResult>,
	): Promise<{ ok: true; envVars: string[]; result: TResult }> {
		const env: Record<string, string> = {};
		const secretsList: Array<{ envVar: string; value: string }> = [];
		for (const rawId of identifiers) {
			const clean = rawId.trim();
			if (!clean) continue;
			const upper = clean.toUpperCase();
			const row = this.#db
				.query("SELECT * FROM vault_entries WHERE kind = 'secret' AND (id = ? OR username = ?)")
				.get(clean, upper) as StoredVaultRow | null;
			if (!row) {
				throw new Error(
					`Vault secret "${rawId}" not found. Ask the user for it using vault(action="request_secret", env_var="${upper}", label="...").`,
				);
			}
			const payload = this.#open<{ envVar: string; value: string }>(row);
			env[payload.envVar] = payload.value;
			secretsList.push({ envVar: payload.envVar, value: payload.value });
		}

		const redact = (text: string): string => {
			let out = text;
			for (const s of secretsList) {
				if (!s.value) continue;
				const replacement = `[REDACTED:${s.envVar}]`;
				out = out.split(s.value).join(replacement);
				if (s.value.length >= 6) {
					const encoded = encodeURIComponent(s.value);
					if (encoded !== s.value) {
						out = out.split(encoded).join(replacement);
					}
				}
			}
			return out;
		};

		const result = await executor(env, redact);
		return { ok: true, envVars: Object.keys(env), result };
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}
}
