/**
 * Interactive Zero-LLM Vault Prompt (One-Shot Localhost Form).
 *
 * When Aery encounters a site that requires credentials not yet in `ZeroLlmVault`,
 * it opens a one-shot localhost form (`127.0.0.1:<ephemeral-port>`) protected by
 * a per-request CSRF token and `no-store` headers.
 *
 * The user enters their username, masked password, and optional 2FA TOTP secret
 * directly into the local form. Credentials go straight into AES-256-GCM SQLite
 * storage and NEVER enter the LLM context, tool output, or chat history.
 */

import * as crypto from "node:crypto";
import type { VaultEntryMetadata, ZeroLlmVault } from "./vault";

export interface RequestVaultLoginOptions {
	label: string;
	origin: string;
	usernameHint?: string;
	reason?: string;
	timeoutMs?: number;
	openBrowser?: boolean;
	signal?: AbortSignal;
	onUrl?: (url: string) => void;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function renderVaultFormHtml(params: {
	token: string;
	label: string;
	origin: string;
	usernameHint?: string;
	reason?: string;
}): string {
	const safeLabel = escapeHtml(params.label);
	const safeOrigin = escapeHtml(params.origin);
	const safeUser = escapeHtml(params.usernameHint ?? "");
	const safeReason = escapeHtml(params.reason ?? "Aery requested credentials to sign in on your behalf.");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Aery Zero-LLM Vault - ${safeLabel}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px; width: 100%; max-width: 440px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); }
  h1 { font-size: 1.25rem; margin: 0 0 8px 0; color: #f8fafc; }
  .meta { font-size: 0.875rem; color: #94a3b8; margin-bottom: 16px; line-height: 1.4; }
  .badge { display: inline-block; background: #064e3b; color: #6ee7b7; font-size: 0.75rem; padding: 3px 8px; border-radius: 999px; margin-bottom: 12px; }
  label { display: block; font-size: 0.85rem; margin: 12px 0 4px 0; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
  input[readonly] { opacity: 0.75; }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: none; font-size: 0.95rem; font-weight: 600; cursor: pointer; }
  .primary { background: #2563eb; color: #ffffff; }
  .secondary { background: #334155; color: #e2e8f0; }
</style>
</head>
<body>
  <div class="card">
    <div class="badge">Zero-LLM Encrypted Vault (AES-256-GCM)</div>
    <h1>Enter Login for ${safeLabel}</h1>
    <div class="meta">${safeReason}<br/>Your password is encrypted locally and never sent to the AI model.</div>
    <form method="POST" action="/submit">
      <input type="hidden" name="token" value="${escapeHtml(params.token)}" />
      <label for="origin">Origin (locked)</label>
      <input id="origin" name="origin" type="text" value="${safeOrigin}" readonly />
      <label for="label">Label</label>
      <input id="label" name="label" type="text" value="${safeLabel}" required />
      <label for="username">Username / Email</label>
      <input id="username" name="username" type="text" value="${safeUser}" autocomplete="username" required autofocus />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <label for="totpSecret">2FA TOTP Secret (optional, Base32)</label>
      <input id="totpSecret" name="totpSecret" type="password" placeholder="Optional e.g. JBSWY3DPEHPK3PXP" />
      <div class="actions">
        <button class="primary" type="submit">Save &amp; Continue</button>
        <button class="secondary" type="submit" formaction="/cancel" formnovalidate>Cancel</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

/**
 * Open a one-shot local secure Vault entry form, wait for the user to submit
 * or cancel, save directly into `ZeroLlmVault`, and return ONLY safe metadata.
 */
export async function requestVaultLoginViaLocalForm(
	vault: ZeroLlmVault,
	options: RequestVaultLoginOptions,
): Promise<VaultEntryMetadata> {
	const token = crypto.randomBytes(24).toString("hex");
	const timeoutMs = options.timeoutMs ?? 180_000;
	const normalizedOrigin = new URL(options.origin).origin;

	let resolveEntry!: (meta: VaultEntryMetadata) => void;
	let rejectEntry!: (err: Error) => void;
	const entryPromise = new Promise<VaultEntryMetadata>((resolve, reject) => {
		resolveEntry = resolve;
		rejectEntry = reject;
	});

	const securityHeaders = {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-store, max-age=0",
		"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
		"X-Frame-Options": "DENY",
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method === "GET" && url.pathname === "/vault-entry") {
				if (url.searchParams.get("token") !== token) {
					return new Response("Forbidden", { status: 403 });
				}
				return new Response(
					renderVaultFormHtml({
						token,
						label: options.label,
						origin: normalizedOrigin,
						usernameHint: options.usernameHint,
						reason: options.reason,
					}),
					{ status: 200, headers: securityHeaders },
				);
			}

			if (req.method === "POST" && url.pathname === "/cancel") {
				const form = await req.formData();
				if (form.get("token") !== token) {
					return new Response("Forbidden", { status: 403 });
				}
				rejectEntry(new Error("User cancelled the Vault login request."));
				return new Response("<h1>Cancelled</h1><p>No credentials were saved. You may close this tab.</p>", {
					status: 200,
					headers: securityHeaders,
				});
			}

			if (req.method === "POST" && url.pathname === "/submit") {
				const form = await req.formData();
				if (form.get("token") !== token) {
					return new Response("Forbidden", { status: 403 });
				}
				const label = String(form.get("label") ?? options.label).trim() || options.label;
				const username = String(form.get("username") ?? "").trim();
				const password = String(form.get("password") ?? "");
				const totpSecret = String(form.get("totpSecret") ?? "").trim() || undefined;
				if (!username || !password) {
					return new Response("<h1>Missing username or password</h1><p>Go back and try again.</p>", {
						status: 400,
						headers: securityHeaders,
					});
				}
				try {
					const meta = vault.addLogin({
						label,
						origin: normalizedOrigin,
						username,
						password,
						totpSecret,
					});
					resolveEntry(meta);
					return new Response(
						`<h1>Saved to Aery Vault</h1><p>Credentials for <strong>${escapeHtml(label)}</strong> (${escapeHtml(normalizedOrigin)}) are encrypted locally. You may close this tab and return to Aery.</p>`,
						{ status: 200, headers: securityHeaders },
					);
				} catch (err) {
					rejectEntry(err instanceof Error ? err : new Error(String(err)));
					return new Response("<h1>Failed to save credentials</h1>", {
						status: 500,
						headers: securityHeaders,
					});
				}
			}

			return new Response("Not Found", { status: 404 });
		},
	});

	const formUrl = `http://127.0.0.1:${server.port}/vault-entry?token=${token}`;
	options.onUrl?.(formUrl);

	if (options.openBrowser !== false) {
		const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
		const openerArgs = process.platform === "win32" ? ["/c", "start", "", formUrl] : [formUrl];
		try {
			Bun.spawn([opener, ...openerArgs], { stdout: "ignore", stderr: "ignore" });
		} catch {
			// Headless host; caller can display formUrl.
		}
	}

	const timer = setTimeout(() => {
		rejectEntry(new Error(`Timed out waiting for Vault login entry after ${Math.round(timeoutMs / 1000)}s.`));
	}, timeoutMs);
	const onAbort = () => rejectEntry(new Error("Vault login entry cancelled."));
	options.signal?.addEventListener("abort", onAbort, { once: true });

	try {
		return await entryPromise;
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
		void server.stop();
	}
}
