/**
 * Sandboxed MCP App Views (`io.modelcontextprotocol/ui`).
 *
 * Modeled after Antigravity v2.40.0 MCP App Views: stores self-contained
 * MCP UI HTML bundles with per-server storage-partition hashes under
 * `<agentDir>/mcp-apps/` and serves them via `WebHubServer` inside a
 * sandboxed iframe + strict Content-Security-Policy with a postMessage
 * JSON-RPC 2.0 host bridge.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@aryee337/aery-utils";

export const MCP_APP_CSP =
	"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

export interface McpAppMeta {
	id: string;
	title: string;
	mcpServer: string;
	storagePartition: string;
	resourceUri?: string;
	createdAt: number;
}

export function getMcpAppsDir(agentDir = getAgentDir()): string {
	return path.join(agentDir, "mcp-apps");
}

export function sanitizeMcpAppSlug(raw: string): string {
	const slug = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return slug || `mcp-app-${Date.now()}`;
}

/** Deterministic per-server storage partition identifier for sandboxed MCP App state. */
export function deriveMcpAppStoragePartition(serverName: string): string {
	const normalized = serverName.trim().toLowerCase() || "default-mcp-server";
	const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
	return `mcp-app-${hash}`;
}

function isValidSlug(slug: string): boolean {
	return path.basename(slug) === slug && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug);
}

function escapeHtml(raw: string): string {
	return raw.replace(
		/[<>&"']/g,
		ch => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
	);
}

export function writeMcpAppBundle(input: {
	agentDir?: string;
	id?: string;
	title: string;
	html: string;
	mcpServer?: string;
	resourceUri?: string;
}): { meta: McpAppMeta; htmlPath: string; metaPath: string } {
	const agentDir = input.agentDir ?? getAgentDir();
	const dir = getMcpAppsDir(agentDir);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

	const slug = sanitizeMcpAppSlug(input.id?.trim() || input.title);
	const mcpServer = input.mcpServer?.trim() || "aery-mcp";
	const meta: McpAppMeta = {
		id: slug,
		title: input.title.trim(),
		mcpServer,
		storagePartition: deriveMcpAppStoragePartition(mcpServer),
		...(input.resourceUri?.trim() ? { resourceUri: input.resourceUri.trim() } : {}),
		createdAt: Date.now(),
	};

	const trimmedHtml = input.html.trim();
	const finalHtml =
		/<!doctype\s+html/i.test(trimmedHtml) || /<html[\s>]/i.test(trimmedHtml)
			? trimmedHtml
			: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(meta.title)}</title>
</head>
<body>
${trimmedHtml}
</body>
</html>
`;

	const htmlPath = path.join(dir, `${slug}.html`);
	const metaPath = path.join(dir, `${slug}.meta.json`);
	fs.writeFileSync(htmlPath, finalHtml, { encoding: "utf8", mode: 0o600 });
	fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { encoding: "utf8", mode: 0o600 });
	return { meta, htmlPath, metaPath };
}

export function readMcpAppBundle(
	slug: string,
	agentDir = getAgentDir(),
): { meta: McpAppMeta; html: string } | null {
	if (!isValidSlug(slug)) return null;
	const dir = getMcpAppsDir(agentDir);
	const htmlPath = path.join(dir, `${slug}.html`);
	if (!fs.existsSync(htmlPath)) return null;
	const html = fs.readFileSync(htmlPath, "utf8");
	const metaPath = path.join(dir, `${slug}.meta.json`);
	let meta: McpAppMeta = {
		id: slug,
		title: slug,
		mcpServer: "aery-mcp",
		storagePartition: deriveMcpAppStoragePartition("aery-mcp"),
		createdAt: 0,
	};
	if (fs.existsSync(metaPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<McpAppMeta>;
			meta = {
				id: slug,
				title: typeof parsed.title === "string" && parsed.title ? parsed.title : slug,
				mcpServer: typeof parsed.mcpServer === "string" && parsed.mcpServer ? parsed.mcpServer : "aery-mcp",
				storagePartition:
					typeof parsed.storagePartition === "string" && parsed.storagePartition
						? parsed.storagePartition
						: deriveMcpAppStoragePartition(typeof parsed.mcpServer === "string" ? parsed.mcpServer : "aery-mcp"),
				...(typeof parsed.resourceUri === "string" ? { resourceUri: parsed.resourceUri } : {}),
				createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
			};
		} catch {
			// Fall back to defaults if metadata JSON is malformed
		}
	}
	return { meta, html };
}

export function listMcpAppBundles(agentDir = getAgentDir()): McpAppMeta[] {
	const dir = getMcpAppsDir(agentDir);
	if (!fs.existsSync(dir)) return [];
	const files = fs.readdirSync(dir).filter(f => f.endsWith(".html"));
	const apps: McpAppMeta[] = [];
	for (const file of files) {
		const slug = file.slice(0, -".html".length);
		const bundle = readMcpAppBundle(slug, agentDir);
		if (bundle) apps.push(bundle.meta);
	}
	return apps.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

export function renderMcpAppHostShell(meta: McpAppMeta): string {
	const safeTitle = escapeHtml(meta.title);
	const safeServer = escapeHtml(meta.mcpServer);
	const safePartition = escapeHtml(meta.storagePartition);
	const contentUrl = `/mcp-apps/${encodeURIComponent(meta.id)}/content`;
	const bridgeConfigJson = JSON.stringify({
		id: meta.id,
		title: meta.title,
		mcpServer: meta.mcpServer,
		storagePartition: meta.storagePartition,
		resourceUri: meta.resourceUri ?? null,
	});

	return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} - Aery MCP App</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: #0d1117;
      color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .mcp-shell {
      max-width: 1180px;
      margin: 0 auto;
      border: 1px solid #30363d;
      border-radius: 12px;
      background: #161b22;
      overflow: hidden;
    }
    .mcp-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid #30363d;
      font-size: 13px;
    }
    .mcp-title { font-weight: 600; font-size: 15px; }
    .mcp-meta { color: #8b949e; font-family: monospace; font-size: 12px; }
    iframe {
      display: block;
      width: 100%;
      height: 620px;
      border: 0;
      background: #0d1117;
    }
    .mcp-status {
      padding: 8px 16px;
      border-top: 1px solid #30363d;
      color: #8b949e;
      font-family: monospace;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="mcp-shell">
    <div class="mcp-header">
      <div class="mcp-title">${safeTitle}</div>
      <div class="mcp-meta">server=${safeServer} | partition=${safePartition}</div>
    </div>
    <iframe
      id="mcp-app-frame"
      sandbox="allow-scripts"
      src="${contentUrl}"
      title="${safeTitle}"
    ></iframe>
    <div id="mcp-status" class="mcp-status">io.modelcontextprotocol/ui sandbox ready</div>
  </div>
  <script>
    (function () {
      const cfg = ${bridgeConfigJson};
      const frame = document.getElementById("mcp-app-frame");
      const status = document.getElementById("mcp-status");
      const storageKey = "aery:" + cfg.storagePartition + ":state";

      function reply(id, result, error) {
        if (!frame || !frame.contentWindow || id === undefined) return;
        const msg = error
          ? { jsonrpc: "2.0", id: id, error: error }
          : { jsonrpc: "2.0", id: id, result: result };
        frame.contentWindow.postMessage(msg, "*");
      }

      window.addEventListener("message", function (event) {
        if (!frame || event.source !== frame.contentWindow) return;
        const data = event.data;
        if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;

        if (data.method === "ui/initialize") {
          reply(data.id, {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "Aery WebHub", version: "1.0.0" },
            hostCapabilities: {
              openLinks: false,
              serverTools: false,
              storagePartition: cfg.storagePartition
            },
            appInfo: {
              id: cfg.id,
              mcpServer: cfg.mcpServer,
              resourceUri: cfg.resourceUri
            }
          });
          if (status) status.textContent = "MCP App initialized (" + cfg.storagePartition + ")";
          return;
        }

        if (data.method === "ui/notifications/size-changed") {
          const h = Number(data.params && data.params.height);
          if (Number.isFinite(h)) {
            frame.style.height = Math.min(Math.max(Math.round(h), 160), 4000) + "px";
          }
          return;
        }

        if (data.method === "ui/storage/get") {
          let stored = null;
          try { stored = JSON.parse(localStorage.getItem(storageKey) || "null"); } catch {}
          reply(data.id, { value: stored });
          return;
        }

        if (data.method === "ui/storage/set") {
          try {
            localStorage.setItem(storageKey, JSON.stringify((data.params && data.params.value) ?? null));
            reply(data.id, { ok: true });
          } catch (err) {
            reply(data.id, undefined, { code: -32000, message: String(err) });
          }
          return;
        }

        if (data.method === "ui/message" || data.method === "tools/call") {
          if (status) {
            status.textContent = "Relayed " + data.method + " (" + cfg.mcpServer + ")";
          }
          reply(data.id, { acknowledged: true, queued: true });
          return;
        }

        if (data.id !== undefined) {
          reply(data.id, undefined, { code: -32601, message: "Unsupported method: " + String(data.method) });
        }
      });
    })();
  </script>
</body>
</html>
`;
}
