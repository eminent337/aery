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
import { MCPManager } from "../mcp/manager";
import { createMCPToolName } from "../mcp/tool-bridge";

export const MAX_MCP_APP_TOOL_ARGS_BYTES = 64 * 1024;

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
    .mcp-approval-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 16px;
      background: rgba(251, 191, 36, 0.12);
      border-bottom: 1px solid #d29922;
      font-size: 13px;
    }
    .mcp-approval-bar.open { display: flex; }
    .mcp-approval-text { font-family: monospace; word-break: break-word; }
    .mcp-approval-actions { display: flex; gap: 8px; flex-shrink: 0; }
    .mcp-btn {
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      color: #e6edf3;
      background: #21262d;
    }
    .mcp-btn.allow { border-color: #3fb950; color: #3fb950; }
    .mcp-btn.deny { border-color: #f85149; color: #f85149; }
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
    <div id="mcp-approval-bar" class="mcp-approval-bar" role="dialog" aria-label="MCP Tool Approval">
      <div id="mcp-approval-text" class="mcp-approval-text"></div>
      <div class="mcp-approval-actions">
        <button id="mcp-approve-once" class="mcp-btn allow" type="button">Allow Once</button>
        <button id="mcp-approve-session" class="mcp-btn allow" type="button">Allow for Session</button>
        <button id="mcp-deny" class="mcp-btn deny" type="button">Deny</button>
      </div>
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
      const approvalBar = document.getElementById("mcp-approval-bar");
      const approvalText = document.getElementById("mcp-approval-text");
      const approveOnceBtn = document.getElementById("mcp-approve-once");
      const approveSessionBtn = document.getElementById("mcp-approve-session");
      const denyBtn = document.getElementById("mcp-deny");
      const storageKey = "aery:" + cfg.storagePartition + ":state";

      let ws = null;
      let sessionApproved = false;
      let nextReqSeq = 1;
      const pendingRpc = new Map();
      const approvalQueue = [];
      let activeApproval = null;

      function ensureWs(onReady) {
        if (ws && ws.readyState === WebSocket.OPEN) {
          onReady();
          return;
        }
        if (ws && ws.readyState === WebSocket.CONNECTING) {
          ws.addEventListener("open", onReady, { once: true });
          return;
        }
        const proto = location.protocol === "https:" ? "wss://" : "ws://";
        ws = new WebSocket(proto + location.host + "/ws");
        ws.addEventListener("open", onReady, { once: true });
        ws.addEventListener("message", function (ev) {
          let msg = null;
          try { msg = JSON.parse(ev.data); } catch { return; }
          if (!msg || msg.type !== "mcp_app_tool_result") return;
          const entry = pendingRpc.get(msg.requestId);
          if (!entry) return;
          pendingRpc.delete(msg.requestId);
          if (msg.ok) {
            if (status) status.textContent = "Executed " + cfg.mcpServer + "." + msg.tool;
            reply(entry.origId, { ok: true, server: msg.server, tool: msg.tool, text: msg.text, result: msg.result });
          } else {
            if (status) status.textContent = "MCP tool error [" + (msg.code || "ERR") + "]: " + (msg.error || "failed");
            reply(entry.origId, undefined, { code: -32000, message: String(msg.error || "MCP tool failed") });
          }
        });
      }

      function dispatchToolCall(origId, toolName, args) {
        const requestId = "mcp-req-" + (nextReqSeq++);
        pendingRpc.set(requestId, { origId: origId });
        ensureWs(function () {
          try {
            ws.send(JSON.stringify({
              type: "mcp_app_tool_call",
              requestId: requestId,
              appId: cfg.id,
              toolName: toolName,
              args: args,
              approved: true
            }));
          } catch (err) {
            pendingRpc.delete(requestId);
            reply(origId, undefined, { code: -32000, message: String(err) });
          }
        });
      }

      function showNextApproval() {
        if (activeApproval || approvalQueue.length === 0) return;
        activeApproval = approvalQueue.shift();
        const preview = JSON.stringify(activeApproval.args || {}).slice(0, 120);
        if (approvalText) {
          approvalText.textContent = "Allow " + cfg.mcpServer + "." + activeApproval.toolName + "(" + preview + ")?";
        }
        if (approvalBar) approvalBar.classList.add("open");
      }

      function finishApproval(action) {
        const current = activeApproval;
        activeApproval = null;
        if (approvalBar) approvalBar.classList.remove("open");
        if (!current) return;
        if (action === "session") sessionApproved = true;
        if (action === "once" || action === "session") {
          dispatchToolCall(current.origId, current.toolName, current.args);
        } else {
          if (status) status.textContent = "Denied MCP tool call: " + current.toolName;
          reply(current.origId, undefined, { code: -32001, message: "User denied MCP tool call." });
        }
        showNextApproval();
      }

      approveOnceBtn && approveOnceBtn.addEventListener("click", function () { finishApproval("once"); });
      approveSessionBtn && approveSessionBtn.addEventListener("click", function () { finishApproval("session"); });
      denyBtn && denyBtn.addEventListener("click", function () { finishApproval("deny"); });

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
          ensureWs(function () {});
          reply(data.id, {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "Aery WebHub", version: "1.0.0" },
            hostCapabilities: {
              openLinks: false,
              serverTools: true,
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

        if (data.method === "tools/call") {
          const p = (data.params && typeof data.params === "object") ? data.params : {};
          const toolName = typeof p.name === "string" ? p.name : (typeof p.toolName === "string" ? p.toolName : "");
          const toolArgs = (p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)) ? p.arguments : {};
          if (!toolName) {
            reply(data.id, undefined, { code: -32602, message: "Missing params.name for tools/call" });
            return;
          }
          if (sessionApproved) {
            dispatchToolCall(data.id, toolName, toolArgs);
          } else {
            approvalQueue.push({ origId: data.id, toolName: toolName, args: toolArgs });
            showNextApproval();
          }
          return;
        }

        if (data.method === "ui/message") {
          if (status) {
            status.textContent = "Relayed ui/message (" + cfg.mcpServer + ")";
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

export type McpAppToolRelayResult =
	| { ok: true; server: string; tool: string; result: unknown; text: string }
	| { ok: false; code: string; error: string };

interface RelayMcpToolRecord {
	name: string;
	mcpToolName?: string;
	mcpServerName?: string;
	execute(
		toolCallId: string,
		params: unknown,
		onUpdate: undefined,
		ctx: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<{ content?: Array<{ type: string; text?: string }>; details?: unknown }>;
}

/**
 * Dispatch a sandboxed MCP App `tools/call` strictly scoped to the app's own
 * bound `mcpServer` and guarded by explicit host approval + argument size cap.
 */
export async function dispatchMcpAppToolCall(input: {
	appId: string;
	toolName: string;
	args?: Record<string, unknown>;
	approved?: boolean;
	agentDir?: string;
	getMcpManager?: () => MCPManager | undefined;
}): Promise<McpAppToolRelayResult> {
	const bundle = readMcpAppBundle(input.appId, input.agentDir);
	if (!bundle) {
		return { ok: false, code: "APP_NOT_FOUND", error: `MCP App ${JSON.stringify(input.appId)} not found.` };
	}

	const toolName = (input.toolName ?? "").trim();
	if (!toolName || toolName.length > 128) {
		return { ok: false, code: "INVALID_TOOL_NAME", error: "MCP tool name must be 1-128 characters." };
	}

	const args = input.args ?? {};
	if (typeof args !== "object" || Array.isArray(args)) {
		return { ok: false, code: "INVALID_ARGS", error: "MCP tool arguments must be a plain object." };
	}
	let argsBytes = 0;
	try {
		argsBytes = Buffer.byteLength(JSON.stringify(args), "utf8");
	} catch {
		return { ok: false, code: "INVALID_ARGS", error: "MCP tool arguments must be JSON-serializable." };
	}
	if (argsBytes > MAX_MCP_APP_TOOL_ARGS_BYTES) {
		return {
			ok: false,
			code: "ARGS_TOO_LARGE",
			error: `MCP tool arguments (${argsBytes} bytes) exceed ${MAX_MCP_APP_TOOL_ARGS_BYTES} bytes.`,
		};
	}

	// Reject cross-server prefixed calls (`mcp__otherServer__tool`)
	const boundServer = bundle.meta.mcpServer;
	const prefixMatch = /^mcp__([^_]+(?:_[^_]+)*)__/.exec(toolName);
	if (prefixMatch && prefixMatch[1].toLowerCase() !== boundServer.toLowerCase()) {
		return {
			ok: false,
			code: "CROSS_SERVER_DENIED",
			error: `MCP App "${bundle.meta.id}" is bound to server "${boundServer}" and cannot call tools on "${prefixMatch[1]}".`,
		};
	}

	if (!input.approved) {
		return {
			ok: false,
			code: "APPROVAL_REQUIRED",
			error: "User approval required in MCP App host before executing MCP tool calls.",
		};
	}

	const manager = input.getMcpManager?.() ?? MCPManager.instance();
	if (!manager) {
		return {
			ok: false,
			code: "MCP_UNAVAILABLE",
			error: "MCPManager is not initialized in this session.",
		};
	}

	const managedTools = manager.getTools() as unknown as RelayMcpToolRecord[];
	const expectedPrefixed = createMCPToolName(boundServer, toolName);
	const found = managedTools.find(t => {
		const srv = (t.mcpServerName ?? "").trim();
		if (srv.toLowerCase() !== boundServer.toLowerCase()) return false;
		return (
			t.mcpToolName === toolName ||
			t.name === toolName ||
			t.name === expectedPrefixed ||
			(t.mcpToolName ?? "").toLowerCase() === toolName.toLowerCase()
		);
	});

	if (!found) {
		return {
			ok: false,
			code: "TOOL_NOT_FOUND",
			error: `Tool "${toolName}" is not registered on MCP server "${boundServer}".`,
		};
	}

	try {
		const execRes = await found.execute(`mcp-app-${Date.now()}`, args, undefined, {});
		const text = (execRes?.content ?? [])
			.filter(c => c.type === "text" && typeof c.text === "string")
			.map(c => c.text)
			.join("\n");
		return {
			ok: true,
			server: boundServer,
			tool: found.mcpToolName || found.name,
			result: execRes,
			text,
		};
	} catch (err) {
		return {
			ok: false,
			code: "EXECUTION_ERROR",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}
