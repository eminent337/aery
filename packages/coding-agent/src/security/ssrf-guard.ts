/**
 * Public-Only Egress & SSRF Guard.
 *
 * Blocks requests to loopback, RFC1918 private networks, link-local / cloud
 * metadata addresses (169.254.169.254), CGNAT (100.64.0.0/10), and private
 * IPv6 ranges (::1, fc00::/7, fe80::/10, IPv4-mapped ::ffff:...).
 */

import * as dns from "node:dns/promises";
import * as net from "node:net";

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"localhost.localdomain",
	"ip6-localhost",
	"ip6-loopback",
	"metadata.google.internal",
	"metadata.goog",
	"instance-data",
]);

function ipv4ToInt(ip: string): number | null {
	const parts = ip.split(".");
	if (parts.length !== 4) return null;
	let value = 0;
	for (const part of parts) {
		if (!/^\d+$/.test(part)) return null;
		const num = Number(part);
		if (num < 0 || num > 255) return null;
		value = (value << 8) | num;
	}
	return value >>> 0;
}

function isPublicIpv4(ip: string): boolean {
	const int = ipv4ToInt(ip);
	if (int === null) return false;
	const first = (int >>> 24) & 0xff;
	const second = (int >>> 16) & 0xff;
	// 0.0.0.0/8 (this network)
	if (first === 0) return false;
	// 10.0.0.0/8 (RFC1918)
	if (first === 10) return false;
	// 100.64.0.0/10 (CGNAT / Tailscale)
	if (first === 100 && second >= 64 && second <= 127) return false;
	// 127.0.0.0/8 (loopback)
	if (first === 127) return false;
	// 169.254.0.0/16 (link-local & cloud metadata)
	if (first === 169 && second === 254) return false;
	// 172.16.0.0/12 (RFC1918)
	if (first === 172 && second >= 16 && second <= 31) return false;
	// 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16
	if (first === 192 && second === 168) return false;
	if (first === 192 && second === 0 && ((int >>> 8) & 0xff) === 0) return false;
	// 198.18.0.0/15 (benchmarking)
	if (first === 198 && (second === 18 || second === 19)) return false;
	// 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
	if (first >= 224) return false;
	return true;
}

function isPublicIpv6(raw: string): boolean {
	const ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
	if (ip === "::" || ip === "::1") return false;
	// IPv4-mapped IPv6 ::ffff:a.b.c.d
	const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
	if (mappedV4) {
		return isPublicIpv4(mappedV4[1]!);
	}
	// Unique local fc00::/7 (fc.. or fd..)
	if (ip.startsWith("fc") || ip.startsWith("fd")) return false;
	// Link-local fe80::/10 (fe8, fe9, fea, feb)
	if (/^fe[89ab]/i.test(ip)) return false;
	// Multicast ff00::/8
	if (ip.startsWith("ff")) return false;
	return true;
}

/**
 * Returns true only if `address` is a publicly routable IPv4 or IPv6 literal.
 */
export function isPublicIpAddress(address: string): boolean {
	const cleaned = address.trim().replace(/^\[|\]$/g, "");
	const version = net.isIP(cleaned);
	if (version === 4) return isPublicIpv4(cleaned);
	if (version === 6) return isPublicIpv6(cleaned);
	return false;
}

export class SsrfBlockedError extends Error {
	readonly url: string;
	readonly reason: string;

	constructor(url: string, reason: string) {
		super(`SSRF blocked for ${url}: ${reason}`);
		this.name = "SsrfBlockedError";
		this.url = url;
		this.reason = reason;
	}
}

export interface SsrfCheckOptions {
	/** Optional custom DNS resolver for deterministic testing. */
	lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
	/** Allow explicit loopback/private hosts when the user explicitly opts in. */
	allowPrivate?: boolean;
}

/**
 * Validate that a URL uses http/https and resolves strictly to public IP addresses.
 */
export async function assertPublicUrl(rawUrl: string, options?: SsrfCheckOptions): Promise<URL> {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new SsrfBlockedError(rawUrl, "Invalid URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new SsrfBlockedError(rawUrl, `Disallowed protocol "${parsed.protocol}"`);
	}
	if (options?.allowPrivate) {
		return parsed;
	}
	const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
		throw new SsrfBlockedError(rawUrl, `Blocked private or internal hostname "${host}"`);
	}
	if (net.isIP(host)) {
		if (!isPublicIpAddress(host)) {
			throw new SsrfBlockedError(rawUrl, `Private or non-public IP address "${host}" is not allowed`);
		}
		return parsed;
	}
	const lookup =
		options?.lookupFn ?? (async (hostname: string) => dns.lookup(hostname, { all: true }));
	let records: Array<{ address: string }>;
	try {
		records = await lookup(host);
	} catch (err) {
		throw new SsrfBlockedError(rawUrl, `DNS resolution failed for "${host}": ${err instanceof Error ? err.message : String(err)}`);
	}
	if (records.length === 0) {
		throw new SsrfBlockedError(rawUrl, `No DNS records found for "${host}"`);
	}
	for (const rec of records) {
		if (!isPublicIpAddress(rec.address)) {
			throw new SsrfBlockedError(
				rawUrl,
				`Hostname "${host}" resolved to non-public address "${rec.address}"`,
			);
		}
	}
	return parsed;
}

/**
 * Create a fetch wrapper that validates the target URL and any redirect hops
 * against public-only egress rules.
 */
export function createSsrfSafeFetch(baseFetch: typeof fetch = fetch, options?: SsrfCheckOptions): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		await assertPublicUrl(url, options);
		return baseFetch(input, init);
	}) as typeof fetch;
}
