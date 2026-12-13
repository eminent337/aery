/**
 * Pure-TLS Gmail IMAP4rev1 & SMTPS Client (App Password Auth).
 *
 * Connects directly to `imap.gmail.com:993` and `smtp.gmail.com:465` using
 * Node's built-in `tls` module (zero external dependencies) so users can
 * connect Gmail permanently using a single 16-character Google App Password
 * without setting up a Google Cloud OAuth project.
 */

import * as tls from "node:tls";
import type { GmailComposeInput, GmailFullMessage, GmailMessageSummary } from "./gmail";

export interface GmailImapConfig {
	email: string;
	appPassword: string;
	imapHost?: string;
	imapPort?: number;
	smtpHost?: string;
	smtpPort?: number;
	timeoutMs?: number;
}

function escapeImapQuoted(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function sanitizeHeader(value: string): string {
	return value.replace(/[\r\n]+/g, " ").trim();
}

export function parseRawEmailHeaders(rawHeaders: string): Record<string, string> {
	const result: Record<string, string> = {};
	const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, " ");
	for (const line of unfolded.split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim().toLowerCase();
		const val = line.slice(idx + 1).trim();
		if (!(key in result)) {
			result[key] = val;
		}
	}
	return result;
}

export function extractPlainTextFromRfc822(rawMessage: string): string {
	const splitIdx = rawMessage.indexOf("\r\n\r\n");
	const altSplitIdx = rawMessage.indexOf("\n\n");
	const bodyStart = splitIdx >= 0 ? splitIdx + 4 : altSplitIdx >= 0 ? altSplitIdx + 2 : 0;
	const headerBlock = bodyStart > 0 ? rawMessage.slice(0, bodyStart) : "";
	const body = rawMessage.slice(bodyStart);

	const boundaryMatch = /boundary="?([^"\r\n;]+)"?/i.exec(headerBlock);
	if (boundaryMatch?.[1]) {
		const parts = body.split(`--${boundaryMatch[1]}`);
		for (const part of parts) {
			if (/content-type:\s*text\/plain/i.test(part)) {
				const pSplit = part.indexOf("\r\n\r\n");
				const pAlt = part.indexOf("\n\n");
				const start = pSplit >= 0 ? pSplit + 4 : pAlt >= 0 ? pAlt + 2 : -1;
				if (start >= 0) {
					const content = part.slice(start).trim();
					if (/content-transfer-encoding:\s*base64/i.test(part.slice(0, start))) {
						return Buffer.from(content.replace(/\s+/g, ""), "base64").toString("utf8").trim();
					}
					return content;
				}
			}
		}
	}
	return body.trim();
}

class SimpleImapSession {
	readonly #socket: tls.TLSSocket;
	#buffer = "";
	#tagCounter = 0;

	constructor(socket: tls.TLSSocket) {
		this.#socket = socket;
	}

	static async connect(host: string, port: number, timeoutMs: number): Promise<SimpleImapSession> {
		return new Promise((resolve, reject) => {
			const socket = tls.connect({ host, port, servername: host });
			socket.setEncoding("utf8");
			socket.setTimeout(timeoutMs, () => {
				socket.destroy(new Error(`IMAP connection timed out after ${timeoutMs}ms`));
			});
			const onError = (err: Error) => reject(err);
			socket.once("error", onError);
			const session = new SimpleImapSession(socket);
			socket.once("data", (chunk: string) => {
				socket.off("error", onError);
				if (!chunk.startsWith("* OK")) {
					socket.destroy();
					reject(new Error(`Unexpected IMAP greeting: ${chunk.trim()}`));
					return;
				}
				resolve(session);
			});
		});
	}

	async command(cmd: string): Promise<string> {
		const tag = `A${++this.#tagCounter}`;
		return new Promise((resolve, reject) => {
			let response = "";
			const onData = (chunk: string) => {
				this.#buffer += chunk;
				response += chunk;
				const doneRe = new RegExp(`(?:^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`);
				const match = doneRe.exec(response);
				if (match) {
					cleanup();
					if (match[1] !== "OK") {
						reject(new Error(`IMAP command failed (${tag} ${match[1]}): ${match[0].trim()}`));
						return;
					}
					resolve(response);
				}
			};
			const onError = (err: Error) => {
				cleanup();
				reject(err);
			};
			const onClose = () => {
				cleanup();
				reject(new Error("IMAP connection closed unexpectedly"));
			};
			const cleanup = () => {
				this.#socket.off("data", onData);
				this.#socket.off("error", onError);
				this.#socket.off("close", onClose);
			};
			this.#socket.on("data", onData);
			this.#socket.once("error", onError);
			this.#socket.once("close", onClose);
			this.#socket.write(`${tag} ${cmd}\r\n`);
		});
	}

	async close(): Promise<void> {
		try {
			await this.command("LOGOUT");
		} catch {
			// Ignore logout errors
		} finally {
			this.#socket.destroy();
		}
	}
}

export class GmailImapClient {
	readonly #email: string;
	readonly #appPassword: string;
	readonly #imapHost: string;
	readonly #imapPort: number;
	readonly #smtpHost: string;
	readonly #smtpPort: number;
	readonly #timeoutMs: number;

	constructor(config: GmailImapConfig) {
		this.#email = config.email.trim();
		this.#appPassword = config.appPassword.replace(/\s+/g, "");
		this.#imapHost = config.imapHost ?? "imap.gmail.com";
		this.#imapPort = config.imapPort ?? 993;
		this.#smtpHost = config.smtpHost ?? "smtp.gmail.com";
		this.#smtpPort = config.smtpPort ?? 465;
		this.#timeoutMs = config.timeoutMs ?? 15_000;
	}

	async #withImap<T>(fn: (imap: SimpleImapSession) => Promise<T>): Promise<T> {
		const imap = await SimpleImapSession.connect(this.#imapHost, this.#imapPort, this.#timeoutMs);
		try {
			await imap.command(`LOGIN ${escapeImapQuoted(this.#email)} ${escapeImapQuoted(this.#appPassword)}`);
			return await fn(imap);
		} finally {
			await imap.close();
		}
	}

	async getProfile(): Promise<{ emailAddress: string; messagesTotal: number; threadsTotal: number }> {
		return this.#withImap(async imap => {
			const res = await imap.command("STATUS INBOX (MESSAGES)");
			const countMatch = /MESSAGES\s+(\d+)/i.exec(res);
			const total = countMatch ? Number(countMatch[1]) : 0;
			return { emailAddress: this.#email, messagesTotal: total, threadsTotal: total };
		});
	}

	async listLabels(): Promise<Array<{ id: string; name: string; type?: string }>> {
		return this.#withImap(async imap => {
			const res = await imap.command('LIST "" "*"');
			const labels: Array<{ id: string; name: string; type?: string }> = [];
			for (const line of res.split(/\r?\n/)) {
				const match = /^\* LIST \([^)]*\) "[^"]*" (?:"([^"]+)"|(\S+))/.exec(line);
				const name = match?.[1] ?? match?.[2];
				if (name) {
					labels.push({ id: name, name, type: "imap" });
				}
			}
			return labels;
		});
	}

	async searchMessages(options?: { query?: string; maxResults?: number }): Promise<GmailMessageSummary[]> {
		const max = Math.min(Math.max(options?.maxResults ?? 10, 1), 50);
		return this.#withImap(async imap => {
			await imap.command("SELECT INBOX");
			const query = options?.query?.trim();
			let searchCmd = "UID SEARCH ALL";
			if (query && query !== "in:inbox") {
				if (/is:unread/i.test(query)) {
					searchCmd = "UID SEARCH UNSEEN";
				} else {
					searchCmd = `UID SEARCH X-GM-RAW ${escapeImapQuoted(query)}`;
				}
			}
			const searchRes = await imap.command(searchCmd);
			const uidLine = searchRes.split(/\r?\n/).find(l => l.startsWith("* SEARCH"));
			const uids = uidLine
				? uidLine
						.replace(/^\* SEARCH\s*/, "")
						.trim()
						.split(/\s+/)
						.filter(Boolean)
				: [];
			const recentUids = uids.slice(-max).reverse();
			const summaries: GmailMessageSummary[] = [];
			for (const uid of recentUids) {
				const fetched = await imap.command(
					`UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)] FLAGS)`,
				);
				const headers = parseRawEmailHeaders(fetched);
				const isUnread = !/\\Seen/i.test(fetched);
				summaries.push({
					id: uid,
					threadId: uid,
					from: headers.from ?? "",
					to: headers.to ?? "",
					subject: headers.subject ?? "(no subject)",
					date: headers.date ?? "",
					snippet: "",
					labelIds: isUnread ? ["INBOX", "UNREAD"] : ["INBOX"],
				});
			}
			return summaries;
		});
	}

	async readMessage(uid: string): Promise<GmailFullMessage> {
		if (!/^\d+$/.test(uid.trim())) {
			throw new Error(`Invalid IMAP UID: ${uid}`);
		}
		return this.#withImap(async imap => {
			await imap.command("SELECT INBOX");
			const fetched = await imap.command(`UID FETCH ${uid.trim()} (BODY.PEEK[])`);
			const literalStart = fetched.indexOf("\r\n");
			const raw = literalStart >= 0 ? fetched.slice(literalStart + 2) : fetched;
			const headerEnd = raw.indexOf("\r\n\r\n");
			const headers = parseRawEmailHeaders(headerEnd >= 0 ? raw.slice(0, headerEnd) : raw);
			const body = extractPlainTextFromRfc822(raw);
			return {
				id: uid.trim(),
				threadId: uid.trim(),
				from: headers.from ?? "",
				to: headers.to ?? "",
				subject: headers.subject ?? "(no subject)",
				date: headers.date ?? "",
				snippet: body.slice(0, 140),
				labelIds: ["INBOX"],
				body,
				attachments: [],
			};
		});
	}

	async sendMessage(input: GmailComposeInput): Promise<{ id: string; threadId: string }> {
		const messageId = `<aery-${Date.now()}-${Math.random().toString(36).slice(2)}@gmail.com>`;
		const headers = [
			`From: ${sanitizeHeader(this.#email)}`,
			`To: ${sanitizeHeader(input.to)}`,
			input.cc ? `Cc: ${sanitizeHeader(input.cc)}` : undefined,
			`Subject: ${sanitizeHeader(input.subject)}`,
			`Message-ID: ${messageId}`,
			input.inReplyTo ? `In-Reply-To: ${sanitizeHeader(input.inReplyTo)}` : undefined,
			"MIME-Version: 1.0",
			'Content-Type: text/plain; charset="UTF-8"',
		].filter((h): h is string => Boolean(h));
		const payload = `${headers.join("\r\n")}\r\n\r\n${input.body.replace(/\r?\n\./g, "\r\n..")}\r\n.\r\n`;

		const recipients = [input.to, input.cc, input.bcc]
			.filter((v): v is string => Boolean(v))
			.flatMap(v => v.split(","))
			.map(v => v.trim())
			.filter(Boolean);

		await new Promise<void>((resolve, reject) => {
			const socket = tls.connect({ host: this.#smtpHost, port: this.#smtpPort, servername: this.#smtpHost });
			socket.setEncoding("utf8");
			socket.setTimeout(this.#timeoutMs, () => {
				socket.destroy(new Error(`SMTPS connection timed out after ${this.#timeoutMs}ms`));
			});

			const authPlain = Buffer.from(`\0${this.#email}\0${this.#appPassword}`, "utf8").toString("base64");
			const steps: Array<{ expectCode: string; send?: string }> = [
				{ expectCode: "220", send: `EHLO aery.local\r\n` },
				{ expectCode: "250", send: `AUTH PLAIN ${authPlain}\r\n` },
				{ expectCode: "235", send: `MAIL FROM:<${this.#email}>\r\n` },
				...recipients.map(rcpt => ({ expectCode: "250", send: `RCPT TO:<${rcpt}>\r\n` })),
				{ expectCode: "250", send: "DATA\r\n" },
				{ expectCode: "354", send: payload },
				{ expectCode: "250", send: "QUIT\r\n" },
			];

			let stepIndex = 0;
			let buffer = "";
			socket.on("error", (err: unknown) => reject(err));
			socket.on("data", (chunk: string) => {
				buffer += chunk;
				const lines = buffer.split("\r\n");
				buffer = lines.pop() ?? "";
				for (const line of lines) {
					if (!line || line[3] === "-") continue; // Multi-line SMTP continuation
					const step = steps[stepIndex];
					if (!step) {
						socket.end();
						resolve();
						return;
					}
					if (!line.startsWith(step.expectCode)) {
						socket.destroy();
						reject(new Error(`SMTPS error at step ${stepIndex}: ${line}`));
						return;
					}
					stepIndex += 1;
					if (step.send) {
						socket.write(step.send);
					}
					if (stepIndex >= steps.length) {
						socket.end();
						resolve();
						return;
					}
				}
			});
		});

		return { id: messageId, threadId: messageId };
	}
}
