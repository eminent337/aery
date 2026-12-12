import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
	decryptChromeCookieValue,
	extractChromeCookiesForSite,
	getCookieSiteForDomain,
	isExcludedGoogleAuthSite,
	listChromeCookieSites,
} from "../../src/tools/browser/chrome-cookies";

function encryptMockChromeCookie(
	plainValue: string,
	hostKey: string,
	opts?: { prefix?: "v10" | "v11"; password?: string; includeDb24Hash?: boolean },
): Buffer {
	const password = opts?.password ?? "peanuts";
	const prefix = opts?.prefix ?? "v10";
	const key = crypto.pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");
	const iv = Buffer.alloc(16, 0x20);
	const valueBuf = Buffer.from(plainValue, "utf8");
	const body =
		opts?.includeDb24Hash === false
			? valueBuf
			: Buffer.concat([crypto.createHash("sha256").update(hostKey).digest(), valueBuf]);
	const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
	const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
	return Buffer.concat([Buffer.from(prefix, "ascii"), encrypted]);
}

describe("selective Chrome cookie importer", () => {
	const tmpDirs: string[] = [];

	afterEach(() => {
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("getCookieSiteForDomain normalizes hosts and rejects localhost/IPs", () => {
		expect(getCookieSiteForDomain(".github.com")).toBe("github.com");
		expect(getCookieSiteForDomain("gist.github.com")).toBe("github.com");
		expect(getCookieSiteForDomain("app.sub.example.co.uk")).toBe("example.co.uk");
		expect(getCookieSiteForDomain("https://docs.linear.app/teams")).toBe("linear.app");
		expect(getCookieSiteForDomain("localhost")).toBeNull();
		expect(getCookieSiteForDomain("127.0.0.1")).toBeNull();
		expect(getCookieSiteForDomain("::1")).toBeNull();
	});

	test("isExcludedGoogleAuthSite blocks Google & corp domains while allowing third-party sites", () => {
		expect(isExcludedGoogleAuthSite("gmail.com")).toBe(true);
		expect(isExcludedGoogleAuthSite("accounts.google.com")).toBe(true);
		expect(isExcludedGoogleAuthSite(".google.com")).toBe(true);
		expect(isExcludedGoogleAuthSite("mail.google.co.uk")).toBe(true);
		expect(isExcludedGoogleAuthSite("google.com.gh")).toBe(true);
		expect(isExcludedGoogleAuthSite("corp.googleplex.com")).toBe(true);
		expect(isExcludedGoogleAuthSite("googlers.com")).toBe(true);
		expect(isExcludedGoogleAuthSite("youtu.be")).toBe(true);
		expect(isExcludedGoogleAuthSite("youtube.com")).toBe(true);

		expect(isExcludedGoogleAuthSite("github.com")).toBe(false);
		expect(isExcludedGoogleAuthSite("linear.app")).toBe(false);
		expect(isExcludedGoogleAuthSite("notion.so")).toBe(false);
	});

	test("decryptChromeCookieValue handles v10/v11 and Chromium v24+ 32-byte host digest prefix", () => {
		const v10Enc = encryptMockChromeCookie("secret_token_123", ".github.com", {
			prefix: "v10",
			includeDb24Hash: true,
		});
		expect(decryptChromeCookieValue(v10Enc, { dbVersion: 24 })).toBe("secret_token_123");

		const v11Enc = encryptMockChromeCookie("linear_sess_abc", ".linear.app", {
			prefix: "v11",
			password: "custom-keyring-secret",
			includeDb24Hash: false,
		});
		expect(
			decryptChromeCookieValue(v11Enc, { password: "custom-keyring-secret", dbVersion: 20 }),
		).toBe("linear_sess_abc");
	});

	test("lists non-Google sites and extracts/decrypts a single site from Chrome Cookies SQLite DB", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-cookie-test-"));
		tmpDirs.push(tmpDir);
		const dbPath = path.join(tmpDir, "Cookies");

		const db = new Database(dbPath);
		db.exec(`
      CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
      CREATE TABLE cookies (
        creation_utc INTEGER NOT NULL,
        host_key TEXT NOT NULL,
        top_frame_site_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        encrypted_value BLOB NOT NULL,
        path TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL,
        last_access_utc INTEGER NOT NULL,
        has_expires INTEGER NOT NULL,
        is_persistent INTEGER NOT NULL,
        priority INTEGER NOT NULL,
        samesite INTEGER NOT NULL,
        source_scheme INTEGER NOT NULL,
        source_port INTEGER NOT NULL,
        last_update_utc INTEGER NOT NULL
      );
    `);
		db.query("INSERT INTO meta (key, value) VALUES ('version', '24')").run();

		const insertCookie = db.query(`
      INSERT INTO cookies (
        creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
        path, expires_utc, is_secure, is_httponly, last_access_utc,
        has_expires, is_persistent, priority, samesite, source_scheme, source_port, last_update_utc
      ) VALUES (?, ?, '', ?, ?, ?, '/', ?, 1, 1, ?, 1, 1, 1, ?, 2, 443, 0)
    `);

		const ghEnc = encryptMockChromeCookie("gho_mock_session_value", ".github.com", {
			prefix: "v10",
			includeDb24Hash: true,
		});
		const googleEnc = encryptMockChromeCookie("SID_SHOULD_BE_EXCLUDED", ".google.com", {
			prefix: "v10",
			includeDb24Hash: true,
		});
		// 2030-01-01T00:00:00Z in Chrome microseconds since 1601-01-01
		const expires2030Utc = (11_644_473_600n + 1_893_456_000n) * 1_000_000n;

		insertCookie.run(1, ".github.com", "user_session", "", ghEnc, Number(expires2030Utc), 500, 1);
		insertCookie.run(2, ".google.com", "SID", "", googleEnc, Number(expires2030Utc), 999, 0);
		insertCookie.run(3, "app.linear.app", "lin_sid", "plain_lin_val", Buffer.alloc(0), 0, 300, 2);
		db.close();

		const listed = listChromeCookieSites({ dbPath });
		expect(listed.sites.map(s => s.site)).toEqual(["github.com", "linear.app"]);

		const extracted = extractChromeCookiesForSite("github.com", { dbPath });
		expect(extracted.site).toBe("github.com");
		expect(extracted.skipped).toBe(0);
		expect(extracted.cookies).toEqual([
			{
				name: "user_session",
				value: "gho_mock_session_value",
				domain: ".github.com",
				path: "/",
				expires: 1_893_456_000,
				httpOnly: true,
				secure: true,
				sameSite: "Lax",
			},
		]);

		expect(() => extractChromeCookiesForSite("gmail.com", { dbPath })).toThrow(/excluded/i);
		expect(() => extractChromeCookiesForSite("accounts.google.com", { dbPath })).toThrow(/excluded/i);
	});
});
