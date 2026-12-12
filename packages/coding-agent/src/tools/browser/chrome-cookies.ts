/**
 * Selective Chrome Cookie Importer (modeled after Antigravity v2.40.0 chromeCookieImporter).
 *
 * Reads cookies from local Chrome/Chromium/Brave profile SQLite databases via
 * safe temp-file copies, explicitly excludes Google and corporate auth domains,
 * decrypts v10/v11 values locally without exposing raw cookie secrets to the LLM,
 * and formats them for direct Puppeteer `page.setCookie` injection.
 */

import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Google and corporate auth domains strictly excluded from cookie listing/import. */
export const EXCLUDED_COOKIE_SITES: readonly string[] = [
	"gmail.com",
	"googlemail.com",
	"google.com",
	"google",
	"googleplex.com",
	"googlers.com",
	"goog",
	"googleprod.com",
	"googlesource.com",
	"youtu.be",
	"youtube.com",
	"accounts.google.com",
];

const TWO_LEVEL_PUBLIC_SUFFIXES = new Set([
	"co.uk",
	"org.uk",
	"ac.uk",
	"gov.uk",
	"com.au",
	"net.au",
	"org.au",
	"com.br",
	"co.jp",
	"ne.jp",
	"or.jp",
	"com.gh",
	"co.nz",
	"co.za",
	"com.sg",
	"com.in",
	"co.in",
	"com.mx",
	"com.ng",
	"com.tr",
	"co.kr",
	"com.ar",
	"com.cn",
	"com.hk",
	"com.tw",
]);

const CHROME_EPOCH_OFFSET_SECONDS = 11_644_473_600n;

export interface ChromeProfileInfo {
	name: string;
	displayName: string;
	profileDir: string;
	cookieDbPath: string;
}

export interface ChromeCookieSiteSummary {
	site: string;
	cookieCount: number;
	lastAccessUtc: number;
}

export interface ImportedBrowserCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	expires?: number;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: "Strict" | "Lax" | "None";
}

function normalizeDomainInput(raw: string): string {
	let s = raw.trim().toLowerCase();
	if (!s) return "";
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
		try {
			s = new URL(s).hostname.toLowerCase();
		} catch {
			// Fall through to string cleanup
		}
	} else {
		const slashIdx = s.indexOf("/");
		if (slashIdx >= 0) s = s.slice(0, slashIdx);
	}
	if (s.startsWith("[") && s.endsWith("]")) {
		s = s.slice(1, -1);
	} else if (s.includes(":") && !/:\d+$/.test(s)) {
		// Bare IPv6 address - keep as-is
	} else if (/:\d+$/.test(s)) {
		s = s.replace(/:\d+$/, "");
	}
	return s.replace(/^\.+|\.+$/g, "");
}

/**
 * Derive the registrable eTLD+1 site for a cookie `host_key` or hostname.
 * Returns `null` for localhost, IPv4/IPv6 addresses, and single-label hosts.
 */
export function getCookieSiteForDomain(hostKey: string): string | null {
	const host = normalizeDomainInput(hostKey);
	if (!host) return null;
	if (host === "localhost" || host.endsWith(".localhost")) return null;
	if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
	if (host.includes(":")) return null;

	const parts = host.split(".").filter(Boolean);
	if (parts.length < 2) return null;

	const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
	if (TWO_LEVEL_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
		return `${parts[parts.length - 3]}.${lastTwo}`;
	}
	return lastTwo;
}

/** Returns true when a site or host belongs to Google or excluded corporate auth domains. */
export function isExcludedGoogleAuthSite(siteOrHost: string): boolean {
	const host = normalizeDomainInput(siteOrHost);
	if (!host) return false;
	for (const entry of EXCLUDED_COOKIE_SITES) {
		if (host === entry || host.endsWith(`.${entry}`)) {
			return true;
		}
	}
	if (/^(?:.*\.)?google(?:\.[a-z]{2,3}){1,2}$/i.test(host)) {
		return true;
	}
	return false;
}

/** Resolve candidate Chrome/Chromium/Brave user-data directories for the host OS. */
export function resolveChromeUserDataDirs(
	homeDir = os.homedir(),
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === "linux") {
		return [
			path.join(homeDir, ".config", "google-chrome"),
			path.join(homeDir, ".config", "chromium"),
			path.join(homeDir, ".config", "BraveSoftware", "Brave-Browser"),
			path.join(homeDir, ".config", "google-chrome-beta"),
			path.join(homeDir, ".config", "vivaldi"),
		];
	}
	if (platform === "darwin") {
		return [
			path.join(homeDir, "Library", "Application Support", "Google", "Chrome"),
			path.join(homeDir, "Library", "Application Support", "Chromium"),
			path.join(homeDir, "Library", "Application Support", "BraveSoftware", "Brave-Browser"),
		];
	}
	const localAppData = process.env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
	return [
		path.join(localAppData, "Google", "Chrome", "User Data"),
		path.join(localAppData, "Chromium", "User Data"),
		path.join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
	];
}

function findProfileCookieDb(profileDir: string): string | null {
	const direct = path.join(profileDir, "Cookies");
	if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
	const network = path.join(profileDir, "Network", "Cookies");
	if (fs.existsSync(network) && fs.statSync(network).isFile()) return network;
	return null;
}

function readProfileDisplayName(profileDir: string, fallback: string): string {
	const prefsPath = path.join(profileDir, "Preferences");
	try {
		if (!fs.existsSync(prefsPath)) return fallback;
		const parsed = JSON.parse(fs.readFileSync(prefsPath, "utf8")) as {
			profile?: { name?: unknown };
		};
		const name = parsed?.profile?.name;
		return typeof name === "string" && name.trim() ? name.trim() : fallback;
	} catch {
		return fallback;
	}
}

/** Discover Chrome/Chromium/Brave profiles that contain a Cookies SQLite DB. */
export function listChromeProfiles(userDataDirs = resolveChromeUserDataDirs()): ChromeProfileInfo[] {
	const profiles: ChromeProfileInfo[] = [];
	const seenDirs = new Set<string>();

	for (const root of userDataDirs) {
		if (!fs.existsSync(root)) continue;
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(root, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (entry.name !== "Default" && !/^Profile \d+$/i.test(entry.name)) continue;
			const profileDir = path.join(root, entry.name);
			if (seenDirs.has(profileDir)) continue;
			const cookieDbPath = findProfileCookieDb(profileDir);
			if (!cookieDbPath) continue;
			seenDirs.add(profileDir);
			profiles.push({
				name: entry.name,
				displayName: readProfileDisplayName(profileDir, entry.name),
				profileDir,
				cookieDbPath,
			});
		}
	}

	profiles.sort((a, b) => {
		if (a.name === "Default" && b.name !== "Default") return -1;
		if (b.name === "Default" && a.name !== "Default") return 1;
		return a.name.localeCompare(b.name);
	});
	return profiles;
}

function resolveTargetProfile(opts?: {
	profile?: string;
	profileDir?: string;
	dbPath?: string;
	userDataDirs?: string[];
}): ChromeProfileInfo {
	if (opts?.dbPath) {
		if (!fs.existsSync(opts.dbPath)) {
			throw new Error(`Cookie database not found: ${opts.dbPath}`);
		}
		const dir = path.dirname(opts.dbPath);
		return {
			name: path.basename(dir),
			displayName: path.basename(dir),
			profileDir: dir,
			cookieDbPath: opts.dbPath,
		};
	}

	if (opts?.profileDir) {
		const cookieDbPath = findProfileCookieDb(opts.profileDir);
		if (!cookieDbPath) {
			throw new Error(`No Chrome Cookies database found in ${opts.profileDir}`);
		}
		const name = path.basename(opts.profileDir);
		return {
			name,
			displayName: readProfileDisplayName(opts.profileDir, name),
			profileDir: opts.profileDir,
			cookieDbPath,
		};
	}

	const profiles = listChromeProfiles(opts?.userDataDirs);
	if (!profiles.length) {
		throw new Error(
			"No Chrome/Chromium/Brave cookie database found. Specify a profile directory or open a Chrome profile first.",
		);
	}

	if (opts?.profile?.trim()) {
		const query = opts.profile.trim().toLowerCase();
		const match =
			profiles.find(p => p.name.toLowerCase() === query || p.displayName.toLowerCase() === query) ??
			profiles.find(p => p.profileDir.toLowerCase() === query);
		if (!match) {
			throw new Error(
				`Chrome profile ${JSON.stringify(opts.profile)} not found. Available: ${profiles.map(p => p.name).join(", ")}`,
			);
		}
		return match;
	}

	return profiles[0];
}

function withTempCookieDb<T>(cookieDbPath: string, fn: (db: Database) => T): T {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-chrome-cookies-"));
	try {
		const tmpDb = path.join(tmpDir, "Cookies");
		fs.copyFileSync(cookieDbPath, tmpDb);
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			const sidecar = `${cookieDbPath}${suffix}`;
			if (fs.existsSync(sidecar)) {
				try {
					fs.copyFileSync(sidecar, `${tmpDb}${suffix}`);
				} catch {
					// Optional WAL/SHM sidecar copy failure is non-fatal
				}
			}
		}
		const db = new Database(tmpDb, { readonly: true });
		try {
			return fn(db);
		} finally {
			db.close();
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function lookupLinuxKeyringPassword(profileDir?: string): string | undefined {
	if (process.platform !== "linux") return undefined;
	const lowerDir = (profileDir ?? "").toLowerCase();
	const apps = lowerDir.includes("brave")
		? ["brave", "chrome", "chromium"]
		: lowerDir.includes("chromium")
			? ["chromium", "chrome", "brave"]
			: ["chrome", "chromium", "brave"];

	for (const app of apps) {
		try {
			const out = execFileSync("secret-tool", ["lookup", "application", app], {
				encoding: "utf8",
				timeout: 1500,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			if (out) return out;
		} catch {
			// secret-tool missing or entry absent
		}
	}
	return undefined;
}

/**
 * Decrypt a Chrome Linux `v10` / `v11` encrypted cookie buffer using PBKDF2-HMAC-SHA1
 * and AES-128-CBC. Strips the 32-byte host-key SHA-256 digest added in DB v24+.
 */
export function decryptChromeCookieValue(
	encryptedValue: Uint8Array | Buffer | null | undefined,
	opts?: { password?: string; dbVersion?: number; profileDir?: string },
): string | null {
	if (!encryptedValue || encryptedValue.length === 0) return null;
	const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue);
	if (buf.length <= 3) return null;

	const prefix = buf.subarray(0, 3).toString("ascii");
	if (prefix !== "v10" && prefix !== "v11") {
		return null;
	}

	const password =
		opts?.password ??
		(prefix === "v10"
			? "peanuts"
			: lookupLinuxKeyringPassword(opts?.profileDir) ?? "peanuts");

	try {
		const key = crypto.pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
		const iv = Buffer.alloc(16, 0x20);
		const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
		const decrypted = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
		const payload =
			(opts?.dbVersion ?? 0) >= 24 && decrypted.length >= 32
				? decrypted.subarray(32)
				: decrypted;
		return payload.toString("utf8");
	} catch {
		return null;
	}
}

function readCookieDbVersion(db: Database): number {
	try {
		const row = db
			.query("SELECT value FROM meta WHERE key = 'version' LIMIT 1")
			.get() as { value?: string | number } | null;
		const parsed = Number(row?.value ?? 0);
		return Number.isFinite(parsed) ? parsed : 0;
	} catch {
		return 0;
	}
}

/** List non-Google registrable sites and cookie counts from a Chrome profile. */
export function listChromeCookieSites(opts?: {
	profile?: string;
	profileDir?: string;
	dbPath?: string;
	userDataDirs?: string[];
}): { profile: ChromeProfileInfo; sites: ChromeCookieSiteSummary[] } {
	const profile = resolveTargetProfile(opts);
	const sites = withTempCookieDb(profile.cookieDbPath, db => {
		const rows = db
			.query(
				"SELECT host_key, COUNT(*) AS cnt, MAX(last_access_utc) AS last_access FROM cookies GROUP BY host_key",
			)
			.all() as Array<{ host_key: string; cnt: number; last_access: number }>;

		const bySite = new Map<string, ChromeCookieSiteSummary>();
		for (const row of rows) {
			const site = getCookieSiteForDomain(row.host_key);
			if (!site || isExcludedGoogleAuthSite(site) || isExcludedGoogleAuthSite(row.host_key)) {
				continue;
			}
			const existing = bySite.get(site);
			const cnt = Number(row.cnt ?? 0);
			const lastAccess = Number(row.last_access ?? 0);
			if (existing) {
				existing.cookieCount += cnt;
				if (lastAccess > existing.lastAccessUtc) {
					existing.lastAccessUtc = lastAccess;
				}
			} else {
				bySite.set(site, {
					site,
					cookieCount: cnt,
					lastAccessUtc: lastAccess,
				});
			}
		}

		return Array.from(bySite.values()).sort((a, b) => {
			if (b.lastAccessUtc !== a.lastAccessUtc) return b.lastAccessUtc - a.lastAccessUtc;
			if (b.cookieCount !== a.cookieCount) return b.cookieCount - a.cookieCount;
			return a.site.localeCompare(b.site);
		});
	});

	return { profile, sites };
}

function mapSameSite(raw: unknown): ImportedBrowserCookie["sameSite"] | undefined {
	const num = Number(raw);
	if (num === 0) return "None";
	if (num === 1) return "Lax";
	if (num === 2) return "Strict";
	return undefined;
}

function convertChromeExpiresUtc(rawExpiresUtc: unknown): number | undefined {
	if (typeof rawExpiresUtc !== "bigint" && typeof rawExpiresUtc !== "number") return undefined;
	const us = typeof rawExpiresUtc === "bigint" ? rawExpiresUtc : BigInt(Math.trunc(rawExpiresUtc));
	if (us <= 0n) return undefined;
	const unixSeconds = us / 1_000_000n - CHROME_EPOCH_OFFSET_SECONDS;
	if (unixSeconds <= 0n) return undefined;
	const asNum = Number(unixSeconds);
	return Number.isFinite(asNum) ? asNum : undefined;
}

/** Extract and decrypt cookies for a single non-Google site, ready for `page.setCookie`. */
export function extractChromeCookiesForSite(
	rawSite: string,
	opts?: {
		profile?: string;
		profileDir?: string;
		dbPath?: string;
		password?: string;
		userDataDirs?: string[];
	},
): {
	profile: ChromeProfileInfo;
	site: string;
	cookies: ImportedBrowserCookie[];
	skipped: number;
} {
	if (!rawSite?.trim()) {
		throw new Error("Missing required parameter 'site' for Chrome cookie import.");
	}
	if (isExcludedGoogleAuthSite(rawSite)) {
		throw new Error(
			`Refused to import Chrome cookies for excluded Google/corporate domain "${rawSite}". Use browser(action="human_login") instead.`,
		);
	}
	const targetSite = getCookieSiteForDomain(rawSite) ?? normalizeDomainInput(rawSite);
	if (!targetSite || isExcludedGoogleAuthSite(targetSite)) {
		throw new Error(
			`Refused to import Chrome cookies for excluded domain "${rawSite}". Use browser(action="human_login") instead.`,
		);
	}

	const profile = resolveTargetProfile(opts);
	const extracted = withTempCookieDb(profile.cookieDbPath, db => {
		const dbVersion = readCookieDbVersion(db);
		const suffixPattern = `%${targetSite}`;
		const rows = db
			.query(
				`SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite
         FROM cookies
         WHERE LOWER(host_key) LIKE LOWER(?)`,
			)
			.all(suffixPattern) as Array<{
			host_key: string;
			name: string;
			value: string;
			encrypted_value: Uint8Array | null;
			path: string;
			expires_utc: number | bigint;
			is_secure: number;
			is_httponly: number;
			samesite: number;
		}>;

		const cookies: ImportedBrowserCookie[] = [];
		let skipped = 0;

		for (const row of rows) {
			if (isExcludedGoogleAuthSite(row.host_key)) {
				skipped += 1;
				continue;
			}
			const rowSite = getCookieSiteForDomain(row.host_key);
			if (rowSite !== targetSite) {
				continue;
			}

			let decryptedValue: string | null = null;
			if (row.encrypted_value && row.encrypted_value.length > 0) {
				decryptedValue = decryptChromeCookieValue(row.encrypted_value, {
					password: opts?.password,
					dbVersion,
					profileDir: profile.profileDir,
				});
			} else if (typeof row.value === "string" && row.value.length > 0) {
				decryptedValue = row.value;
			}

			if (decryptedValue === null) {
				skipped += 1;
				continue;
			}

			const expires = convertChromeExpiresUtc(row.expires_utc);
			const sameSite = mapSameSite(row.samesite);
			cookies.push({
				name: row.name,
				value: decryptedValue,
				domain: row.host_key,
				path: row.path || "/",
				...(expires !== undefined ? { expires } : {}),
				httpOnly: Boolean(row.is_httponly),
				secure: Boolean(row.is_secure),
				...(sameSite ? { sameSite } : {}),
			});
		}

		return { cookies, skipped };
	});

	return {
		profile,
		site: targetSite,
		cookies: extracted.cookies,
		skipped: extracted.skipped,
	};
}
