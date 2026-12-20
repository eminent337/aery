/**
 * Gmail REST API v1 Connector.
 *
 * Provides authenticated read, search, draft, send, and label operations against
 * `https://gmail.googleapis.com/gmail/v1/users/me` with OAuth 2.0 token refresh
 * and secure local credential persistence (0600 permissions).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { GmailBrowserClient } from "./gmail-browser";
import { GmailImapClient } from "./gmail-imap";

export const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
export const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const DEFAULT_GMAIL_SCOPES = [
	"https://www.googleapis.com/auth/gmail.readonly",
	"https://www.googleapis.com/auth/gmail.send",
	"https://www.googleapis.com/auth/gmail.modify",
];

export interface GmailCredentials {
	accessToken?: string;
	refreshToken?: string;
	clientId?: string;
	clientSecret?: string;
	expiresAt?: number;
	email?: string;
	imapEmail?: string;
	imapAppPassword?: string;
	browserProfileDir?: string;
	browserEmail?: string;
}

export interface GmailProfile {
	emailAddress: string;
	messagesTotal: number;
	threadsTotal: number;
}

export interface GmailLabel {
	id: string;
	name: string;
	type?: string;
}

export interface GmailMessageSummary {
	id: string;
	threadId: string;
	from: string;
	to: string;
	subject: string;
	date: string;
	snippet: string;
	labelIds: string[];
}

export interface GmailFullMessage extends GmailMessageSummary {
	body: string;
	attachments: string[];
}

export type GmailMessageDetail = GmailFullMessage;

export interface GmailComposeInput {
	to: string;
	subject: string;
	body: string;
	cc?: string;
	bcc?: string;
	inReplyTo?: string;
	threadId?: string;
	attachments?: string[];
}

export function encodeBase64Url(input: string): string {
	return Buffer.from(input, "utf8")
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

export function decodeBase64Url(input: string): string {
	const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
	const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
	return Buffer.from(normalized + pad, "base64").toString("utf8");
}

function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

export function encodeMimeMessage(input: GmailComposeInput): string {
	const headers = [
		`To: ${sanitizeHeaderValue(input.to)}`,
		input.cc ? `Cc: ${sanitizeHeaderValue(input.cc)}` : undefined,
		input.bcc ? `Bcc: ${sanitizeHeaderValue(input.bcc)}` : undefined,
		`Subject: ${sanitizeHeaderValue(input.subject)}`,
		input.inReplyTo ? `In-Reply-To: ${sanitizeHeaderValue(input.inReplyTo)}` : undefined,
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
	].filter((h): h is string => Boolean(h));

	return encodeBase64Url(`${headers.join("\r\n")}\r\n\r\n${input.body}`);
}

function extractAddress(raw: string | undefined): string {
	if (!raw) return "";
	const match = raw.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
	return match ? match[0].toLowerCase() : "";
}

/**
 * Resolve the safest recipient address for a Gmail reply. Respects `explicitTo`
 * first; otherwise uses `messageFrom` when it isn't the user's own account, or
 * falls back to the first non-self recipient in `messageTo`. Throws rather than
 * replying exclusively to yourself.
 */
export function resolveGmailReplyRecipient(options: {
	explicitTo?: string;
	messageFrom?: string;
	messageTo?: string;
	selfEmail?: string;
}): string {
	if (options.explicitTo?.trim()) {
		return options.explicitTo.trim();
	}
	const selfAddr = extractAddress(options.selfEmail);
	const fromRaw = options.messageFrom?.trim() ?? "";
	const fromAddr = extractAddress(fromRaw);
	if (fromRaw && (!selfAddr || fromAddr !== selfAddr)) {
		return fromRaw;
	}
	const toCandidates = (options.messageTo ?? "")
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
	const externalTo = toCandidates.find(c => {
		const addr = extractAddress(c);
		return Boolean(addr) && addr !== selfAddr;
	});
	if (externalTo) {
		return externalTo;
	}
	throw new Error(
		`Refusing to send Gmail reply addressed only to your own account (${selfAddr || fromRaw}). Pass 'to' explicitly to specify the recipient.`,
	);
}

export function buildGmailOAuthUrl(options: {
	clientId: string;
	redirectUri?: string;
	scopes?: string[];
	state?: string;
}): string {
	const params = new URLSearchParams({
		client_id: options.clientId,
		redirect_uri: options.redirectUri ?? "http://localhost:8765/oauth2callback",
		response_type: "code",
		access_type: "offline",
		prompt: "consent",
		scope: (options.scopes ?? DEFAULT_GMAIL_SCOPES).join(" "),
	});
	if (options.state) params.set("state", options.state);
	return `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`;
}

export async function exchangeGmailOAuthCode(
	options: {
		clientId: string;
		clientSecret: string;
		code: string;
		redirectUri?: string;
	},
	fetchImpl: typeof fetch = fetch,
): Promise<GmailCredentials> {
	const body = new URLSearchParams({
		code: options.code,
		client_id: options.clientId,
		client_secret: options.clientSecret,
		redirect_uri: options.redirectUri ?? "http://localhost:8765/oauth2callback",
		grant_type: "authorization_code",
	});
	const res = await fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});
	if (!res.ok) {
		throw new Error(`Gmail OAuth code exchange failed (${res.status}): ${await res.text()}`);
	}
	const data = (await res.json()) as {
		access_token: string;
		refresh_token?: string;
		expires_in?: number;
	};
	return {
		clientId: options.clientId,
		clientSecret: options.clientSecret,
		accessToken: data.access_token,
		refreshToken: data.refresh_token,
		expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
	};
}

export interface GmailAccountSummary {
	email: string;
	active: boolean;
	mode: "browser" | "imap" | "oauth";
	creds: GmailCredentials;
}

interface StoredGmailFile extends GmailCredentials {
	activeAccount?: string;
	accounts?: Record<string, GmailCredentials>;
}

function inferGmailMode(creds: GmailCredentials): "browser" | "imap" | "oauth" {
	if (creds.browserProfileDir) return "browser";
	if (creds.imapEmail && creds.imapAppPassword) return "imap";
	return "oauth";
}

function inferGmailKey(creds: GmailCredentials): string {
	return (creds.email || creds.browserEmail || creds.imapEmail || "default").trim().toLowerCase();
}

export class GmailCredentialStore {
	readonly #filePath: string;

	constructor(filePath: string) {
		this.#filePath = filePath;
	}

	get path(): string {
		return this.#filePath;
	}

	#readRawFile(): StoredGmailFile | null {
		if (!fs.existsSync(this.#filePath)) return null;
		try {
			return JSON.parse(fs.readFileSync(this.#filePath, "utf8")) as StoredGmailFile;
		} catch {
			return null;
		}
	}

	#writeRawFile(data: StoredGmailFile): void {
		fs.mkdirSync(path.dirname(this.#filePath), { recursive: true });
		fs.writeFileSync(this.#filePath, JSON.stringify(data, null, 2), { mode: 0o600 });
	}

	#normalizeAccounts(raw: StoredGmailFile | null): { activeAccount: string | null; accounts: Record<string, GmailCredentials> } {
		if (!raw) return { activeAccount: null, accounts: {} };
		const accounts: Record<string, GmailCredentials> = {};
		if (raw.accounts && typeof raw.accounts === "object") {
			for (const [k, v] of Object.entries(raw.accounts)) {
				if (v && typeof v === "object") {
					accounts[k.toLowerCase()] = v;
				}
			}
		}
		// Backward-compatibility: migrate legacy top-level single-account fields
		const hasLegacy = Boolean(raw.browserProfileDir || raw.imapEmail || raw.accessToken || raw.refreshToken);
		if (hasLegacy && Object.keys(accounts).length === 0) {
			const key = inferGmailKey(raw);
			const { activeAccount: _a, accounts: _ac, ...legacyCreds } = raw;
			accounts[key] = legacyCreds;
		}
		const keys = Object.keys(accounts);
		let activeAccount = raw.activeAccount?.toLowerCase() ?? null;
		if (!activeAccount || !accounts[activeAccount]) {
			activeAccount = keys[0] ?? null;
		}
		return { activeAccount, accounts };
	}

	listAccounts(): GmailAccountSummary[] {
		const { activeAccount, accounts } = this.#normalizeAccounts(this.#readRawFile());
		return Object.entries(accounts).map(([email, creds]) => ({
			email,
			active: email === activeAccount,
			mode: inferGmailMode(creds),
			creds,
		}));
	}

	getActiveAccountEmail(): string | null {
		return this.#normalizeAccounts(this.#readRawFile()).activeAccount;
	}

	#resolveAccountKey(accounts: Record<string, GmailCredentials>, query: string): string | null {
		const q = query.trim().toLowerCase();
		if (accounts[q]) return q;
		const partial = Object.keys(accounts).find(k => k.includes(q));
		return partial ?? null;
	}

	load(accountQuery?: string): GmailCredentials | null {
		// Environment variables take precedence for headless/CI usage when no specific account is requested.
		if (
			!accountQuery &&
			(process.env.AERY_GMAIL_ACCESS_TOKEN ||
				process.env.AERY_GMAIL_REFRESH_TOKEN ||
				(process.env.AERY_GMAIL_EMAIL && process.env.AERY_GMAIL_APP_PASSWORD))
		) {
			return {
				accessToken: process.env.AERY_GMAIL_ACCESS_TOKEN,
				refreshToken: process.env.AERY_GMAIL_REFRESH_TOKEN,
				clientId: process.env.AERY_GMAIL_CLIENT_ID,
				clientSecret: process.env.AERY_GMAIL_CLIENT_SECRET,
				imapEmail: process.env.AERY_GMAIL_EMAIL,
				imapAppPassword: process.env.AERY_GMAIL_APP_PASSWORD,
			};
		}
		const { activeAccount, accounts } = this.#normalizeAccounts(this.#readRawFile());
		if (accountQuery) {
			const key = this.#resolveAccountKey(accounts, accountQuery);
			return key ? (accounts[key] ?? null) : null;
		}
		return activeAccount ? (accounts[activeAccount] ?? null) : null;
	}

	save(creds: GmailCredentials): void {
		const key = inferGmailKey(creds);
		this.saveAccount(key, creds, true);
	}

	saveAccount(email: string, creds: GmailCredentials, makeActive = true): string {
		const key = email.trim().toLowerCase();
		const normalizedCreds: GmailCredentials = {
			...creds,
			email: creds.email ?? key,
		};
		const { activeAccount, accounts } = this.#normalizeAccounts(this.#readRawFile());
		accounts[key] = normalizedCreds;
		const nextActive = makeActive || !activeAccount ? key : activeAccount;
		const activeCreds = accounts[nextActive] ?? normalizedCreds;
		this.#writeRawFile({
			...activeCreds,
			activeAccount: nextActive,
			accounts,
		});
		return key;
	}

	setActiveAccount(accountQuery: string): string {
		const { accounts } = this.#normalizeAccounts(this.#readRawFile());
		const key = this.#resolveAccountKey(accounts, accountQuery);
		if (!key) {
			const available = Object.keys(accounts);
			throw new Error(
				available.length > 0
					? `Gmail account "${accountQuery}" not found. Connected accounts: ${available.join(", ")}`
					: "No Gmail accounts connected.",
			);
		}
		const activeCreds = accounts[key]!;
		this.#writeRawFile({
			...activeCreds,
			activeAccount: key,
			accounts,
		});
		return key;
	}

	removeAccount(accountQuery?: string): string | null {
		const { activeAccount, accounts } = this.#normalizeAccounts(this.#readRawFile());
		const target = accountQuery ? this.#resolveAccountKey(accounts, accountQuery) : activeAccount;
		if (!target || !accounts[target]) return null;
		delete accounts[target];
		const remaining = Object.keys(accounts);
		if (remaining.length === 0) {
			this.clear();
			return target;
		}
		const nextActive = target === activeAccount ? remaining[0]! : activeAccount!;
		this.#writeRawFile({
			...accounts[nextActive]!,
			activeAccount: nextActive,
			accounts,
		});
		return target;
	}

	clear(): boolean {
		if (!fs.existsSync(this.#filePath)) return false;
		fs.unlinkSync(this.#filePath);
		return true;
	}
}

interface RawGmailHeader {
	name?: string;
	value?: string;
}

interface RawGmailPart {
	mimeType?: string;
	filename?: string;
	body?: { data?: string };
	parts?: RawGmailPart[];
}

interface RawGmailMessage {
	id: string;
	threadId: string;
	snippet?: string;
	labelIds?: string[];
	payload?: {
		headers?: RawGmailHeader[];
		mimeType?: string;
		body?: { data?: string };
		parts?: RawGmailPart[];
	};
}

function getHeader(headers: RawGmailHeader[] | undefined, name: string): string {
	if (!headers) return "";
	const lower = name.toLowerCase();
	return headers.find(h => h.name?.toLowerCase() === lower)?.value ?? "";
}

function extractBodyAndAttachments(payload: RawGmailMessage["payload"]): { body: string; attachments: string[] } {
	const attachments: string[] = [];
	let plainText = "";
	let htmlText = "";

	const walk = (part: RawGmailPart | undefined): void => {
		if (!part) return;
		if (part.filename) {
			attachments.push(part.filename);
		}
		if (part.body?.data) {
			const decoded = decodeBase64Url(part.body.data);
			if (part.mimeType === "text/plain" && !plainText) {
				plainText = decoded;
			} else if (part.mimeType === "text/html" && !htmlText) {
				htmlText = decoded;
			} else if (!part.mimeType && !plainText) {
				plainText = decoded;
			}
		}
		if (Array.isArray(part.parts)) {
			for (const child of part.parts) walk(child);
		}
	};

	walk(payload);
	const body =
		plainText ||
		htmlText
			.replace(/<style[\s\S]*?<\/style>/gi, " ")
			.replace(/<script[\s\S]*?<\/script>/gi, " ")
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+/g, " ")
			.trim();
	return { body, attachments };
}

export class GmailClient {
	readonly #store: GmailCredentialStore;
	readonly #fetch: typeof fetch;
	readonly #account?: string;

	constructor(store: GmailCredentialStore, fetchImpl: typeof fetch = fetch, account?: string) {
		this.#store = store;
		this.#fetch = fetchImpl;
		this.#account = account;
	}

	#getImapClient(): GmailImapClient | null {
		const creds = this.#store.load(this.#account);
		if (creds?.imapEmail && creds?.imapAppPassword) {
			return new GmailImapClient({
				email: creds.imapEmail,
				appPassword: creds.imapAppPassword,
			});
		}
		return null;
	}

	#getBrowserClient(): GmailBrowserClient | null {
		const creds = this.#store.load(this.#account);
		if (creds?.browserProfileDir) {
			return new GmailBrowserClient({
				profileDir: creds.browserProfileDir,
				email: creds.browserEmail ?? creds.email,
			});
		}
		return null;
	}

	async #getValidAccessToken(): Promise<string> {
		const creds = this.#store.load(this.#account);
		if (!creds) {
			throw new Error("Gmail is not connected. Open /settings -> Connect -> Gmail to sign in.");
		}
		const stillValid = creds.accessToken && (!creds.expiresAt || creds.expiresAt > Date.now() + 60_000);
		if (stillValid && creds.accessToken) {
			return creds.accessToken;
		}
		if (creds.refreshToken && creds.clientId && creds.clientSecret) {
			const body = new URLSearchParams({
				client_id: creds.clientId,
				client_secret: creds.clientSecret,
				refresh_token: creds.refreshToken,
				grant_type: "refresh_token",
			});
			const res = await this.#fetch(GOOGLE_OAUTH_TOKEN_URL, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				body: body.toString(),
			});
			if (!res.ok) {
				throw new Error(`Gmail token refresh failed (${res.status}): ${await res.text()}`);
			}
			const data = (await res.json()) as { access_token: string; expires_in?: number };
			const updated: GmailCredentials = {
				...creds,
				accessToken: data.access_token,
				expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
			};
			if (!process.env.AERY_GMAIL_ACCESS_TOKEN && !process.env.AERY_GMAIL_REFRESH_TOKEN) {
				this.#store.save(updated);
			}
			return data.access_token;
		}
		if (creds.accessToken) return creds.accessToken;
		throw new Error("Gmail credentials lack both a valid access token and OAuth refresh token.");
	}

	async #request<T>(endpoint: string, init?: RequestInit): Promise<T> {
		const token = await this.#getValidAccessToken();
		const res = await this.#fetch(`${GMAIL_API_BASE}${endpoint}`, {
			...init,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				...(init?.headers ?? {}),
			},
		});
		if (!res.ok) {
			throw new Error(`Gmail API error (${res.status}): ${await res.text()}`);
		}
		if (res.status === 204) {
			return undefined as T;
		}
		const text = await res.text();
		return (text ? JSON.parse(text) : undefined) as T;
	}

	async getProfile(): Promise<GmailProfile> {
		const imap = this.#getImapClient();
		if (imap) return imap.getProfile();
		const browser = this.#getBrowserClient();
		if (browser) return browser.getProfile();
		return this.#request("/profile");
	}

	async listLabels(): Promise<GmailLabel[]> {
		const imap = this.#getImapClient();
		if (imap) return imap.listLabels();
		const browser = this.#getBrowserClient();
		if (browser) return browser.listLabels();
		const data = await this.#request<{ labels?: Array<{ id: string; name: string; type?: string }> }>("/labels");
		return data.labels ?? [];
	}

	async searchMessages(options?: {
		query?: string;
		maxResults?: number;
		labelIds?: string[];
	}): Promise<GmailMessageSummary[]> {
		const imap = this.#getImapClient();
		if (imap) return imap.searchMessages(options);
		const browser = this.#getBrowserClient();
		if (browser) return browser.searchMessages(options);
		const params = new URLSearchParams();
		if (options?.query) params.set("q", options.query);
		params.set("maxResults", String(Math.min(Math.max(options?.maxResults ?? 10, 1), 50)));
		if (options?.labelIds) {
			for (const id of options.labelIds) params.append("labelIds", id);
		}
		const listed = await this.#request<{ messages?: Array<{ id: string; threadId: string }> }>(
			`/messages?${params.toString()}`,
		);
		const ids = listed.messages ?? [];
		const summaries: GmailMessageSummary[] = [];
		for (const item of ids) {
			const msg = await this.#request<RawGmailMessage>(
				`/messages/${encodeURIComponent(item.id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
			);
			summaries.push({
				id: msg.id,
				threadId: msg.threadId,
				from: getHeader(msg.payload?.headers, "From"),
				to: getHeader(msg.payload?.headers, "To"),
				subject: getHeader(msg.payload?.headers, "Subject"),
				date: getHeader(msg.payload?.headers, "Date"),
				snippet: msg.snippet ?? "",
				labelIds: msg.labelIds ?? [],
			});
		}
		return summaries;
	}

	async readMessage(messageId: string): Promise<GmailFullMessage> {
		const imap = this.#getImapClient();
		if (imap) return imap.readMessage(messageId);
		const browser = this.#getBrowserClient();
		if (browser) return browser.getMessage(messageId);
		const msg = await this.#request<RawGmailMessage>(`/messages/${encodeURIComponent(messageId)}?format=full`);
		const { body, attachments } = extractBodyAndAttachments(msg.payload);
		return {
			id: msg.id,
			threadId: msg.threadId,
			from: getHeader(msg.payload?.headers, "From"),
			to: getHeader(msg.payload?.headers, "To"),
			subject: getHeader(msg.payload?.headers, "Subject"),
			date: getHeader(msg.payload?.headers, "Date"),
			snippet: msg.snippet ?? "",
			labelIds: msg.labelIds ?? [],
			body,
			attachments,
		};
	}

	async createDraft(input: GmailComposeInput): Promise<{ id: string; messageId: string }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.createDraft(input);
		const raw = encodeMimeMessage(input);
		const data = await this.#request<{ id: string; message?: { id: string } }>("/drafts", {
			method: "POST",
			body: JSON.stringify({
				message: {
					raw,
					...(input.threadId ? { threadId: input.threadId } : {}),
				},
			}),
		});
		return { id: data.id, messageId: data.message?.id ?? "" };
	}

	async listDrafts(maxResults = 15): Promise<GmailMessageSummary[]> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.listDrafts(maxResults);
		return this.searchMessages({ query: "in:drafts", maxResults });
	}

	async deleteDraft(draftOrMessageId: string): Promise<{ id: string; deleted: boolean }> {
		const cleanId = draftOrMessageId.trim();
		const browser = this.#getBrowserClient();
		if (browser) return browser.deleteDraft(cleanId);
		try {
			await this.#request<void>(`/drafts/${encodeURIComponent(cleanId)}`, { method: "DELETE" });
			return { id: cleanId, deleted: true };
		} catch (err) {
			const list = await this.#request<{ drafts?: Array<{ id: string; message?: { id?: string; threadId?: string } }> }>(
				"/drafts?maxResults=100",
			);
			const match = (list.drafts ?? []).find(
				d => d.id === cleanId || d.message?.id === cleanId || d.message?.threadId === cleanId,
			);
			if (!match) throw err;
			await this.#request<void>(`/drafts/${encodeURIComponent(match.id)}`, { method: "DELETE" });
			return { id: cleanId, deleted: true };
		}
	}

	async editDraft(options: {
		messageId: string;
		to?: string;
		subject?: string;
		body?: string;
	}): Promise<{ id: string; updated: boolean }> {
		const cleanId = options.messageId.trim();
		const browser = this.#getBrowserClient();
		if (browser) return browser.editDraft(options);
		const list = await this.#request<{ drafts?: Array<{ id: string; message?: { id?: string; threadId?: string } }> }>(
			"/drafts?maxResults=100",
		);
		const match = (list.drafts ?? []).find(
			d => d.id === cleanId || d.message?.id === cleanId || d.message?.threadId === cleanId,
		);
		const draftId = match?.id ?? cleanId;
		const existingMsgId = match?.message?.id ?? cleanId;
		const current = await this.readMessage(existingMsgId);
		const raw = encodeMimeMessage({
			to: options.to ?? current.to,
			subject: options.subject ?? current.subject,
			body: options.body ?? current.body,
			threadId: current.threadId,
		});
		await this.#request<{ id: string }>(`/drafts/${encodeURIComponent(draftId)}`, {
			method: "PUT",
			body: JSON.stringify({
				message: {
					raw,
					...(current.threadId ? { threadId: current.threadId } : {}),
				},
			}),
		});
		return { id: cleanId, updated: true };
	}

	async sendMessage(input: GmailComposeInput): Promise<{ id: string; threadId: string }> {
		const imap = this.#getImapClient();
		if (imap) return imap.sendMessage(input);
		const browser = this.#getBrowserClient();
		if (browser) return browser.sendMessage(input);
		const raw = encodeMimeMessage(input);
		return this.#request<{ id: string; threadId: string }>("/messages/send", {
			method: "POST",
			body: JSON.stringify({
				raw,
				...(input.threadId ? { threadId: input.threadId } : {}),
			}),
		});
	}

	async scheduleSend(
		input: GmailComposeInput & { sendAt: string },
	): Promise<{ id: string; scheduledFor: string }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.scheduleSend(input);
		throw new Error("Native Gmail Schedule Send requires Browser Sign-In mode (/settings -> Connect -> Gmail).");
	}

	async listScheduled(maxResults = 15): Promise<GmailMessageSummary[]> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.listScheduled(maxResults);
		return this.searchMessages({ query: "in:scheduled", maxResults });
	}

	async cancelScheduled(messageId: string): Promise<{ id: string; convertedToDraft: boolean }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.cancelScheduled(messageId);
		throw new Error("Action 'cancel_scheduled' requires a connected Gmail Browser session (/settings -> Connect -> Gmail).");
	}

	async editScheduled(options: {
		messageId: string;
		to?: string;
		cc?: string;
		bcc?: string;
		subject?: string;
		body?: string;
		attachments?: string[];
		sendAt?: string;
	}): Promise<{ id: string; scheduledFor?: string; mode: "scheduled" | "draft" }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.editScheduled(options);
		throw new Error("Action 'edit_scheduled' requires a connected Gmail Browser session (/settings -> Connect -> Gmail).");
	}

	async replyMessage(options: {
		messageId: string;
		body: string;
		to?: string;
		replyAll?: boolean;
		attachments?: string[];
		draftOnly?: boolean;
	}): Promise<{ id: string; mode: "sent" | "draft"; to: string }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.replyMessage(options);
		// REST API fallback: read original message and send/draft with threadId & safe recipient resolution
		const orig = await this.readMessage(options.messageId);
		const creds = this.#store.load(this.#account);
		const selfEmail = creds?.email || creds?.browserEmail || creds?.imapEmail;
		const recipient = resolveGmailReplyRecipient({
			explicitTo: options.to,
			messageFrom: orig.from,
			messageTo: orig.to,
			selfEmail,
		});
		const subject = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject}`;
		const compose: GmailComposeInput = {
			to: recipient,
			subject,
			body: options.body,
			threadId: orig.threadId,
		};
		if (options.draftOnly) {
			const res = await this.createDraft(compose);
			return { id: res.id, mode: "draft", to: recipient };
		}
		const res = await this.sendMessage(compose);
		return { id: res.id, mode: "sent", to: recipient };
	}

	async forwardMessage(options: {
		messageId: string;
		to: string;
		body?: string;
		attachments?: string[];
		draftOnly?: boolean;
	}): Promise<{ id: string; mode: "sent" | "draft" }> {
		const browser = this.#getBrowserClient();
		if (browser) return browser.forwardMessage(options);
		const orig = await this.readMessage(options.messageId);
		const subject = /^fwd:/i.test(orig.subject) ? orig.subject : `Fwd: ${orig.subject}`;
		const forwardedBody = `${options.body ? `${options.body}\n\n` : ""}---------- Forwarded message ---------\nFrom: ${orig.from}\nDate: ${orig.date}\nSubject: ${orig.subject}\n\n${orig.body}`;
		const compose: GmailComposeInput = { to: options.to, subject, body: forwardedBody };
		if (options.draftOnly) {
			const res = await this.createDraft(compose);
			return { id: res.id, mode: "draft" };
		}
		const res = await this.sendMessage(compose);
		return { id: res.id, mode: "sent" };
	}

	async manageMessage(
		messageId: string,
		action: "archive" | "mark_read" | "mark_unread" | "star" | "unstar" | "trash",
	): Promise<void> {
		const browser = this.#getBrowserClient();
		if (browser) {
			await browser.manageMessage(messageId, action);
			return;
		}
		if (action === "archive") {
			await this.modifyLabels(messageId, { removeLabelIds: ["INBOX"] });
		} else if (action === "mark_read") {
			await this.modifyLabels(messageId, { removeLabelIds: ["UNREAD"] });
		} else if (action === "mark_unread") {
			await this.modifyLabels(messageId, { addLabelIds: ["UNREAD"] });
		} else if (action === "star") {
			await this.modifyLabels(messageId, { addLabelIds: ["STARRED"] });
		} else if (action === "unstar") {
			await this.modifyLabels(messageId, { removeLabelIds: ["STARRED"] });
		} else if (action === "trash") {
			const draftsList = await this.#request<{
				drafts?: Array<{ id: string; message?: { id?: string; threadId?: string } }>;
			}>("/drafts?maxResults=100").catch(() => ({ drafts: [] }));
			const draftMatch = (draftsList.drafts ?? []).find(
				d => d.id === messageId || d.message?.id === messageId || d.message?.threadId === messageId,
			);
			if (draftMatch) {
				await this.#request<void>(`/drafts/${encodeURIComponent(draftMatch.id)}`, { method: "DELETE" });
				return;
			}
			await this.#request<void>(`/messages/${encodeURIComponent(messageId)}/trash`, { method: "POST" });
		}
	}

	async modifyLabels(
		messageId: string,
		options: { addLabelIds?: string[]; removeLabelIds?: string[] },
	): Promise<{ id: string; labelIds: string[] }> {
		const browser = this.#getBrowserClient();
		if (browser) {
			await browser.modifyLabels(messageId, options.addLabelIds, options.removeLabelIds);
			return { id: messageId, labelIds: options.addLabelIds ?? [] };
		}
		return this.#request<{ id: string; labelIds: string[] }>(
			`/messages/${encodeURIComponent(messageId)}/modify`,
			{
				method: "POST",
				body: JSON.stringify({
					addLabelIds: options.addLabelIds ?? [],
					removeLabelIds: options.removeLabelIds ?? [],
				}),
			},
		);
	}
}

export interface LocalhostOAuthLoginOptions {
	clientId: string;
	clientSecret: string;
	store: GmailCredentialStore;
	timeoutMs?: number;
	onAuthUrl?: (url: string, redirectUri: string) => void;
	fetchImpl?: typeof fetch;
}

/**
 * Start a temporary localhost callback server (`127.0.0.1:0`), return the
 * authorization URL via `onAuthUrl`, wait for Google's redirect with CSRF
 * state validation, exchange the code, and persist the credentials.
 */
export async function runGmailLocalhostOAuthLogin(options: LocalhostOAuthLoginOptions): Promise<GmailCredentials> {
	const state = crypto.randomBytes(16).toString("hex");
	const timeoutMs = options.timeoutMs ?? 120_000;

	let resolveCode!: (code: string) => void;
	let rejectCode!: (err: Error) => void;
	const codePromise = new Promise<string>((resolve, reject) => {
		resolveCode = resolve;
		rejectCode = reject;
	});

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (url.pathname !== "/oauth2callback") {
				return new Response("Not Found", { status: 404 });
			}
			const errParam = url.searchParams.get("error");
			if (errParam) {
				rejectCode(new Error(`Google OAuth denied: ${errParam}`));
				return new Response("<h1>Authorization denied</h1><p>You may close this tab.</p>", {
					status: 400,
					headers: { "Content-Type": "text/html" },
				});
			}
			const returnedState = url.searchParams.get("state");
			const code = url.searchParams.get("code");
			if (!code || returnedState !== state) {
				rejectCode(new Error("Invalid OAuth callback state or missing authorization code."));
				return new Response("<h1>Invalid OAuth state</h1>", {
					status: 400,
					headers: { "Content-Type": "text/html" },
				});
			}
			resolveCode(code);
			return new Response(
				"<h1>Aery Gmail Connected</h1><p>Authorization complete. You may close this tab and return to Aery.</p>",
				{ status: 200, headers: { "Content-Type": "text/html" } },
			);
		},
	});

	const redirectUri = `http://127.0.0.1:${server.port}/oauth2callback`;
	const authUrl = buildGmailOAuthUrl({
		clientId: options.clientId,
		redirectUri,
		state,
	});
	options.onAuthUrl?.(authUrl, redirectUri);

	const timer = setTimeout(() => {
		rejectCode(new Error(`Gmail OAuth login timed out after ${Math.round(timeoutMs / 1000)}s`));
	}, timeoutMs);

	try {
		const code = await codePromise;
		const creds = await exchangeGmailOAuthCode(
			{
				clientId: options.clientId,
				clientSecret: options.clientSecret,
				code,
				redirectUri,
			},
			options.fetchImpl ?? fetch,
		);
		options.store.save(creds);
		return creds;
	} finally {
		clearTimeout(timer);
		void server.stop();
	}
}
