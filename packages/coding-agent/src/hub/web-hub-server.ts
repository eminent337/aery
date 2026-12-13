/**
 * High-Performance Native Bun Web Hub Server.
 *
 * Serves an interactive browser dashboard on localhost:8765 for multi-agent orchestration,
 * sidecar daemon monitoring, and speculative worktree battle inspection.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@aryee337/aery-utils";
import type { Server, ServerWebSocket } from "bun";
import { AgentRegistry } from "../registry/agent-registry";
import { SidecarManager } from "../sidecars/sidecar-manager";
import { NativeSwarmRuntime } from "../swarm/native-swarm-runtime";
import { EventLoopStallMonitor } from "../utils/stall-monitor";
import { formatElementAnnotationContext, ProjectorBridge, type ProjectorInputEvent } from "./projector-bridge";
import { renderProjectorHtml } from "./projector-ui";
import { buildSwarmView } from "./swarm-narrator";
import {
	dispatchMcpAppToolCall,
	listMcpAppBundles,
	MCP_APP_CSP,
	readMcpAppBundle,
	renderMcpAppHostShell,
} from "./mcp-app-host";
import type { BrowsercastSessionInfo, HubConfig, HubEventMessage } from "./types";

export type { BrowsercastSessionInfo };

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as { code?: string })?.code;
		return code === "EPERM";
	}
}

export class WebHubServer {
	private static activeBaseUrl: string | undefined;

	public static getActiveBaseUrl(): string | undefined {
		return WebHubServer.activeBaseUrl;
	}

	private server?: Server<unknown>;
	private clients = new Set<ServerWebSocket<unknown>>();
	private projectorViewers = new Map<ServerWebSocket<unknown>, string>();
	private hubViewers = new Set<ServerWebSocket<unknown>>();
	private projectorSessions = new Map<string, BrowsercastSessionInfo>();
	private localSessionId: string;
	private localSessionLabel: string;
	private pruneTimer?: ReturnType<typeof setInterval>;
	private bridgeUnsubscribe?: () => void;
	private stallMonitor = new EventLoopStallMonitor();
	private startedAt = Date.now();
	private config: HubConfig;

	constructor(config?: Partial<HubConfig>) {
		const cwd = config?.cwd ?? process.cwd();
		this.config = {
			port: config?.port ?? 8765,
			host: config?.host ?? "127.0.0.1",
			cwd,
			agentDir: config?.agentDir,
			sessionId: config?.sessionId,
			sessionLabel: config?.sessionLabel,
			getMcpManager: config?.getMcpManager,
		};
		this.localSessionId = config?.sessionId?.trim() || `session-${process.pid}-${Date.now().toString(36)}`;
		this.localSessionLabel = config?.sessionLabel?.trim() || path.basename(cwd) || "Session";
	}

	public getLocalSessionId(): string {
		return this.localSessionId;
	}

	public getOpenWindowCount(): number {
		return this.hubViewers.size > 0 ? this.hubViewers.size : this.projectorViewers.size;
	}

	public listProjectorSessions(): BrowsercastSessionInfo[] {
		const now = Date.now();
		for (const [id, session] of this.projectorSessions) {
			if (id === this.localSessionId) continue;
			if (now - session.lastSeenAt > 45_000 || !isPidAlive(session.pid)) {
				this.projectorSessions.delete(id);
			}
		}
		return Array.from(this.projectorSessions.values()).sort((a, b) => {
			if (Boolean(a.isPrimary) !== Boolean(b.isPrimary)) return a.isPrimary ? -1 : 1;
			return a.registeredAt - b.registeredAt;
		});
	}

	private broadcastProjectorSessions(): void {
		const encoded = JSON.stringify({
			type: "projector_sessions",
			payload: {
				sessions: this.listProjectorSessions(),
				viewerCount: this.getOpenWindowCount(),
			},
			timestamp: Date.now(),
		});
		const viewers = new Set([...this.hubViewers, ...this.projectorViewers.keys()]);
		for (const viewer of viewers) {
			try {
				viewer.send(encoded);
			} catch {}
		}
	}

	public async start(): Promise<{ port: number; url: string }> {
		this.stallMonitor.start();
		const sidecarManager = SidecarManager.getInstance();
		await sidecarManager.discover(this.config.cwd);
		const bridge = ProjectorBridge.getInstance();
		bridge.setCwd(this.config.cwd);
		this.bridgeUnsubscribe ??= bridge.subscribe((type, payload) => {
			if (this.projectorViewers.size === 0) return;
			const encoded = JSON.stringify({ type, payload, timestamp: Date.now() });
			for (const viewer of this.projectorViewers.keys()) {
				try {
					viewer.send(encoded);
				} catch {}
			}
		});

		const serveOptions = (port: number) => ({
			port,
			hostname: this.config.host,
			fetch: async (req: Request, server: Server<unknown>) => {
				const url = new URL(req.url);

				// WebSocket upgrade
				if (url.pathname === "/ws") {
					const success = server.upgrade(req, { data: { createdAt: Date.now() } });
					if (success) return undefined;
					return new Response("WebSocket upgrade failed", { status: 400 });
				}

				// API Endpoints
				if (url.pathname === "/api/health") {
					return Response.json({
						status: "ok",
						timestamp: Date.now(),
						uptimeMs: Date.now() - this.startedAt,
						eventLoop: this.stallMonitor.getSnapshot(),
					});
				}

				if (url.pathname === "/api/status") {
					const agentList = AgentRegistry.global().list();
					const sidecarList = sidecarManager.list();
					return Response.json({
						status: "running",
						uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
						cwd: this.config.cwd,
						hostname: os.hostname(),
						port: this.server?.port ?? this.config.port,
						agentsCount: agentList.length,
						sidecarsCount: sidecarList.length,
					});
				}

				if (url.pathname === "/api/agents") {
					const agents = AgentRegistry.global().list();
					return Response.json(agents);
				}

				if (url.pathname === "/api/swarm") {
					const view = buildSwarmView(AgentRegistry.global().list());
					const nativeSwarm = NativeSwarmRuntime.getActive()?.getSnapshot() ?? null;
					return Response.json({ ...view, nativeSwarm });
				}

				if (url.pathname === "/api/swarm/board") {
					const runtime = NativeSwarmRuntime.getActive();
					if (!runtime) {
						return Response.json({ active: false, snapshot: null });
					}
					const sinceRaw = url.searchParams.get("since");
					const channel = url.searchParams.get("channel") ?? undefined;
					const since = sinceRaw !== null ? Number(sinceRaw) : undefined;
					const snapshot = runtime.getSnapshot();
					const board = runtime.readBoard("coordinator", {
						since: since !== undefined && Number.isFinite(since) ? since : undefined,
						channel,
					});
					return Response.json({ active: true, snapshot, ...board });
				}

				if (url.pathname === "/api/sidecars") {
					const sidecars = sidecarManager.list();
					return Response.json(sidecars);
				}

				if (url.pathname.startsWith("/api/sidecars/") && url.pathname.endsWith("/start") && req.method === "POST") {
					const parts = url.pathname.split("/");
					const id = parts[3];
					try {
						const info = await sidecarManager.start(id);
						this.broadcast("sidecar_update", info);
						return Response.json({ success: true, sidecar: info });
					} catch (err: unknown) {
						return Response.json(
							{ success: false, error: err instanceof Error ? err.message : String(err) },
							{ status: 400 },
						);
					}
				}

				if (url.pathname.startsWith("/api/sidecars/") && url.pathname.endsWith("/stop") && req.method === "POST") {
					const parts = url.pathname.split("/");
					const id = parts[3];
					try {
						await sidecarManager.stop(id);
						const info = sidecarManager.getStatus(id);
						this.broadcast("sidecar_update", info);
						return Response.json({ success: true, sidecar: info });
					} catch (err: unknown) {
						return Response.json(
							{ success: false, error: err instanceof Error ? err.message : String(err) },
							{ status: 400 },
						);
					}
				}

				if (url.pathname.startsWith("/api/sidecars/") && url.pathname.endsWith("/logs")) {
					const parts = url.pathname.split("/");
					const id = parts[3];
					const logs = await sidecarManager.getLogs(id, 100);
					return new Response(logs, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
				}

				if (url.pathname === "/projector") {
					return new Response(renderProjectorHtml(), {
						headers: { "Content-Type": "text/html; charset=utf-8" },
					});
				}

				if (url.pathname === "/api/projector/sessions" && req.method === "GET") {
					const port = this.server?.port ?? this.config.port;
					return Response.json({
						sessions: this.listProjectorSessions(),
						viewerCount: this.getOpenWindowCount(),
						hubUrl: `http://${this.config.host}:${port}`,
					});
				}

				if (url.pathname === "/api/projector/sessions/register" && req.method === "POST") {
					try {
						const body = (await req.json()) as Partial<BrowsercastSessionInfo>;
						const id = typeof body.id === "string" ? body.id.trim() : "";
						const wsUrl = typeof body.wsUrl === "string" ? body.wsUrl.trim() : "";
						if (!id || !/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\/ws$/.test(wsUrl)) {
							return Response.json({ ok: false, error: "Invalid session id or localhost wsUrl" }, { status: 400 });
						}
						const now = Date.now();
						const existing = this.projectorSessions.get(id);
						const sessionCwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : this.config.cwd;
						const label =
							typeof body.label === "string" && body.label.trim()
								? body.label.trim()
								: path.basename(sessionCwd) || "Session";
						const port = this.server?.port ?? this.config.port;
						const fallbackUrl = `http://${this.config.host}:${port}/projector?session=${encodeURIComponent(id)}`;
						this.projectorSessions.set(id, {
							id,
							label,
							cwd: sessionCwd,
							url: typeof body.url === "string" && body.url.trim() ? body.url.trim() : fallbackUrl,
							wsUrl,
							pid: typeof body.pid === "number" && body.pid > 0 ? body.pid : process.pid,
							isPrimary: existing?.isPrimary ?? id === this.localSessionId,
							registeredAt: existing?.registeredAt ?? now,
							lastSeenAt: now,
						});
						this.broadcastProjectorSessions();
						return Response.json({
							ok: true,
							viewerCount: this.getOpenWindowCount(),
							sessions: this.listProjectorSessions(),
						});
					} catch {
						return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
					}
				}

				if (url.pathname === "/api/projector/sessions/unregister" && req.method === "POST") {
					try {
						const body = (await req.json()) as { id?: unknown };
						const id = typeof body.id === "string" ? body.id.trim() : "";
						if (id && this.projectorSessions.delete(id)) {
							this.broadcastProjectorSessions();
						}
						return Response.json({ ok: true, sessions: this.listProjectorSessions() });
					} catch {
						return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
					}
				}

				if (url.pathname === "/api/projector/inspect" && req.method === "POST") {
					try {
						const body = (await req.json()) as { x?: unknown; y?: unknown };
						const x = typeof body.x === "number" ? body.x : NaN;
						const y = typeof body.y === "number" ? body.y : NaN;
						if (!Number.isFinite(x) || !Number.isFinite(y)) {
							return Response.json({ ok: false, error: "Numeric x and y are required" }, { status: 400 });
						}
						const element = await bridge.inspectElementAt(x, y);
						if (!element) {
							return Response.json({ ok: false, error: "No browser page element matched coordinates" }, { status: 404 });
						}
						return Response.json({
							ok: true,
							element,
							annotation: formatElementAnnotationContext(element),
						});
					} catch {
						return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
					}
				}

				if (url.pathname === "/widgets" || url.pathname === "/widgets/") {
					const widgetsDir = path.join(getAgentDir(), "widgets");
					const files = fs.existsSync(widgetsDir)
						? fs.readdirSync(widgetsDir).filter(f => f.endsWith(".html"))
						: [];
					const items = files
						.map(f => `<li><a href="/widgets/${encodeURIComponent(f)}">${f}</a></li>`)
						.join("");
					return new Response(
						`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Aery Widgets</title></head><body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:24px"><h1>Aery Generative UI Widgets</h1>${items ? `<ul>${items}</ul>` : "<p>No widgets rendered yet.</p>"}</body></html>`,
						{ headers: { "Content-Type": "text/html; charset=utf-8" } },
					);
				}

				if (url.pathname.startsWith("/widgets/")) {
					const rawName = decodeURIComponent(url.pathname.slice("/widgets/".length));
					const safeName = path.basename(rawName);
					if (safeName && safeName.endsWith(".html") && safeName === rawName) {
						const widgetPath = path.join(this.config.agentDir ?? getAgentDir(), "widgets", safeName);
						if (fs.existsSync(widgetPath)) {
							return new Response(fs.readFileSync(widgetPath, "utf8"), {
								headers: { "Content-Type": "text/html; charset=utf-8" },
							});
						}
					}
					return new Response("Widget Not Found", { status: 404 });
				}

				if (url.pathname === "/mcp-apps" || url.pathname === "/mcp-apps/") {
					const apps = listMcpAppBundles(this.config.agentDir ?? getAgentDir());
					const items = apps
						.map(
							app =>
								`<li><a href="/mcp-apps/${encodeURIComponent(app.id)}">${app.title}</a> <code>${app.mcpServer}</code> (${app.storagePartition})</li>`,
						)
						.join("");
					return new Response(
						`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Aery MCP Apps</title></head><body style="font-family:sans-serif;background:#0d1117;color:#e6edf3;padding:24px"><h1>Aery Sandboxed MCP App Views</h1>${items ? `<ul>${items}</ul>` : "<p>No MCP Apps rendered yet.</p>"}</body></html>`,
						{ headers: { "Content-Type": "text/html; charset=utf-8" } },
					);
				}

				if (url.pathname.startsWith("/mcp-apps/")) {
					const rest = url.pathname.slice("/mcp-apps/".length);
					const agentDir = this.config.agentDir ?? getAgentDir();
					if (rest.endsWith("/content")) {
						const rawSlug = decodeURIComponent(rest.slice(0, -"/content".length));
						const bundle = readMcpAppBundle(rawSlug, agentDir);
						if (!bundle) {
							return new Response("MCP App Not Found", { status: 404 });
						}
						return new Response(bundle.html, {
							headers: {
								"Content-Type": "text/html; charset=utf-8",
								"Content-Security-Policy": MCP_APP_CSP,
								"X-Content-Type-Options": "nosniff",
								"Referrer-Policy": "no-referrer",
								"Cross-Origin-Resource-Policy": "same-origin",
							},
						});
					}
					const rawSlug = decodeURIComponent(rest.replace(/\/+$/, ""));
					const bundle = readMcpAppBundle(rawSlug, agentDir);
					if (!bundle) {
						return new Response("MCP App Not Found", { status: 404 });
					}
					return new Response(renderMcpAppHostShell(bundle.meta), {
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"X-Content-Type-Options": "nosniff",
							"Referrer-Policy": "no-referrer",
						},
					});
				}

				if (req.method === "POST" && url.pathname.startsWith("/api/mcp-apps/") && url.pathname.endsWith("/tools/call")) {
					const rawSlug = decodeURIComponent(
						url.pathname.slice("/api/mcp-apps/".length, -"/tools/call".length).replace(/\/+$/, ""),
					);
					try {
						const body = (await req.json()) as {
							toolName?: unknown;
							args?: unknown;
							approved?: unknown;
						};
						const res = await dispatchMcpAppToolCall({
							appId: rawSlug,
							toolName: typeof body.toolName === "string" ? body.toolName : "",
							args:
								body.args && typeof body.args === "object" && !Array.isArray(body.args)
									? (body.args as Record<string, unknown>)
									: {},
							approved: Boolean(body.approved),
							agentDir: this.config.agentDir ?? getAgentDir(),
							getMcpManager: this.config.getMcpManager,
						});
						return Response.json(res, { status: res.ok ? 200 : 400 });
					} catch {
						return Response.json({ ok: false, code: "INVALID_JSON", error: "Invalid JSON body" }, { status: 400 });
					}
				}

				// Dashboard HTML
				if (url.pathname === "/" || url.pathname === "/index.html") {
					return new Response(this.renderDashboardHtml(), {
						headers: { "Content-Type": "text/html; charset=utf-8" },
					});
				}

				return new Response("Not Found", { status: 404 });
			},
			websocket: {
				open: (ws: ServerWebSocket<unknown>) => {
					this.clients.add(ws);
					ws.send(
						JSON.stringify({
							type: "connected",
							payload: { server: "aery-web-hub", version: "1.0.0" },
							timestamp: Date.now(),
						}),
					);
				},
				message: async (ws: ServerWebSocket<unknown>, message: string | Buffer) => {
					try {
						const parsed = JSON.parse(String(message));
						if (parsed.type === "ping") {
							ws.send(JSON.stringify({ type: "pong", timestamp: Date.now() }));
						} else if (parsed.type === "subscribe_projector_hub") {
							this.hubViewers.add(ws);
							ws.send(
								JSON.stringify({
									type: "projector_sessions",
									payload: {
										sessions: this.listProjectorSessions(),
										viewerCount: this.getOpenWindowCount(),
									},
									timestamp: Date.now(),
								}),
							);
						} else if (parsed.type === "subscribe_projector") {
							if (!this.projectorViewers.has(ws)) {
								const viewerId = `viewer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
								this.projectorViewers.set(ws, viewerId);
								await bridge.addViewer(viewerId);
							}
							ws.send(
								JSON.stringify({
									type: "projector_sessions",
									payload: {
										sessions: this.listProjectorSessions(),
										viewerCount: this.getOpenWindowCount(),
									},
									timestamp: Date.now(),
								}),
							);
							ws.send(JSON.stringify({ type: "projector_pages", payload: bridge.getPagesState(), timestamp: Date.now() }));
							const cachedFrame = bridge.getLastFrame();
							if (cachedFrame) {
								ws.send(JSON.stringify({ type: "projector_frame", payload: cachedFrame, timestamp: Date.now() }));
							}
							ws.send(JSON.stringify({ type: "projector_cursor", payload: bridge.getAgentCursor(), timestamp: Date.now() }));
							ws.send(
								JSON.stringify({
									type: "projector_activity",
									payload: { items: bridge.getActivity() },
									timestamp: Date.now(),
								}),
							);
							const files = await bridge.refreshChanges();
							ws.send(
								JSON.stringify({
									type: "projector_changes",
									payload: { files, cwd: this.config.cwd },
									timestamp: Date.now(),
								}),
							);
						} else if (parsed.type === "select_page" && typeof parsed.pageId === "string") {
							await bridge.selectPage(parsed.pageId);
						} else if (parsed.type === "close_page" && typeof parsed.pageId === "string") {
							await bridge.closePage(parsed.pageId);
						} else if (parsed.type === "set_control_mode") {
							bridge.setControlMode(Boolean(parsed.enabled));
						} else if (parsed.type === "input_event" && parsed.event) {
							await bridge.dispatchInput(parsed.event as ProjectorInputEvent);
						} else if (parsed.type === "refresh_diff") {
							await bridge.refreshChanges();
						} else if (
							parsed.type === "inspect_element" &&
							typeof parsed.x === "number" &&
							typeof parsed.y === "number"
						) {
							const element = await bridge.inspectElementAt(parsed.x, parsed.y);
							if (element) {
								ws.send(
									JSON.stringify({
										type: "projector_element_selected",
										payload: {
											element,
											annotation: formatElementAnnotationContext(element),
										},
										timestamp: Date.now(),
									}),
								);
							}
						} else if (parsed.type === "mcp_app_tool_call") {
							const res = await dispatchMcpAppToolCall({
								appId: typeof parsed.appId === "string" ? parsed.appId : "",
								toolName: typeof parsed.toolName === "string" ? parsed.toolName : "",
								args:
									parsed.args && typeof parsed.args === "object" && !Array.isArray(parsed.args)
										? (parsed.args as Record<string, unknown>)
										: {},
								approved: Boolean(parsed.approved),
								agentDir: this.config.agentDir ?? getAgentDir(),
								getMcpManager: this.config.getMcpManager,
							});
							ws.send(
								JSON.stringify({
									type: "mcp_app_tool_result",
									requestId: parsed.requestId,
									...res,
									timestamp: Date.now(),
								}),
							);
						}
					} catch {}
				},
				close: async (ws: ServerWebSocket<unknown>) => {
					this.clients.delete(ws);
					this.hubViewers.delete(ws);
					const viewerId = this.projectorViewers.get(ws);
					if (viewerId) {
						this.projectorViewers.delete(ws);
						await bridge.removeViewer(viewerId);
					}
				},
			},
		});

		try {
			this.server = Bun.serve(serveOptions(this.config.port));
		} catch (err) {
			if (this.config.port === 0) throw err;
			this.server = Bun.serve(serveOptions(0));
		}

		const actualPort = this.server.port ?? this.config.port;
		const url = `http://${this.config.host}:${actualPort}`;
		WebHubServer.activeBaseUrl = url;
		const now = Date.now();
		this.projectorSessions.set(this.localSessionId, {
			id: this.localSessionId,
			label: this.localSessionLabel,
			cwd: this.config.cwd,
			url: `${url}/projector?session=${encodeURIComponent(this.localSessionId)}`,
			wsUrl: `ws://${this.config.host}:${actualPort}/ws`,
			pid: process.pid,
			isPrimary: true,
			registeredAt: now,
			lastSeenAt: now,
		});
		if (!this.pruneTimer) {
			this.pruneTimer = setInterval(() => {
				const before = this.projectorSessions.size;
				this.listProjectorSessions();
				if (this.projectorSessions.size !== before) {
					this.broadcastProjectorSessions();
				}
			}, 20_000);
			this.pruneTimer.unref?.();
		}
		return {
			port: actualPort,
			url,
		};
	}

	public broadcast(type: HubEventMessage["type"], payload: unknown): void {
		const message: HubEventMessage = {
			type,
			payload,
			timestamp: Date.now(),
		};
		const encoded = JSON.stringify(message);
		for (const client of this.clients) {
			try {
				client.send(encoded);
			} catch {}
		}
	}

	public async stop(): Promise<void> {
		this.stallMonitor.stop();
		if (this.pruneTimer) {
			clearInterval(this.pruneTimer);
			this.pruneTimer = undefined;
		}
		this.hubViewers.clear();
		this.projectorSessions.clear();
		const bridge = ProjectorBridge.getInstance();
		for (const viewerId of this.projectorViewers.values()) {
			await bridge.removeViewer(viewerId);
		}
		this.projectorViewers.clear();
		this.bridgeUnsubscribe?.();
		this.bridgeUnsubscribe = undefined;
		for (const client of this.clients) {
			try {
				client.close();
			} catch {}
		}
		this.clients.clear();
		if (this.server) {
			this.server.stop(true);
			this.server = undefined;
		}
	}

	private renderDashboardHtml(): string {
		return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Aery Interactive Web Hub</title>
  <style>
    :root {
      --bg: #090a0f;
      --card-bg: #12151e;
      --border: #232936;
      --text: #e1e7ec;
      --text-muted: #8b949e;
      --accent: #58a6ff;
      --accent-glow: rgba(88, 166, 255, 0.15);
      --success: #3fb950;
      --warning: #d29922;
      --danger: #f85149;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
    }
    header {
      background: var(--card-bg);
      border-bottom: 1px solid var(--border);
      padding: 12px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .logo {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 1.15rem;
      letter-spacing: -0.5px;
    }
    .logo-badge {
      background: linear-gradient(135deg, #1f6feb, #8957e5);
      color: white;
      padding: 3px 8px;
      border-radius: 6px;
      font-size: 0.75rem;
      font-weight: 600;
    }
    .status-pill {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 0.8rem;
      background: rgba(63, 185, 80, 0.1);
      color: var(--success);
      padding: 4px 10px;
      border-radius: 20px;
      border: 1px solid rgba(63, 185, 80, 0.2);
    }
    .nav-tabs {
      display: flex;
      gap: 8px;
      padding: 12px 24px;
      background: rgba(18, 21, 30, 0.6);
      border-bottom: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--text-muted);
      padding: 6px 14px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.85rem;
      font-weight: 500;
      transition: all 0.15s ease;
    }
    .tab-btn:hover {
      color: var(--text);
      background: var(--border);
    }
    .tab-btn.active {
      color: var(--text);
      background: var(--card-bg);
      border-color: var(--border);
      box-shadow: 0 2px 4px rgba(0,0,0,0.2);
    }
    main {
      flex: 1;
      padding: 24px;
      overflow-y: auto;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 16px;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    }
    .card-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .card-title {
      font-weight: 600;
      font-size: 0.95rem;
    }
    .badge {
      font-size: 0.7rem;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      text-transform: uppercase;
    }
    .badge-running { background: rgba(63, 185, 80, 0.2); color: var(--success); }
    .badge-stopped { background: rgba(139, 148, 158, 0.2); color: var(--text-muted); }
    .badge-crashed { background: rgba(248, 81, 73, 0.2); color: var(--danger); }
    .btn {
      background: #21262d;
      color: #c9d1d9;
      border: 1px solid var(--border);
      padding: 5px 12px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 0.8rem;
    }
    .btn:hover { background: #30363d; color: white; }
    .btn-primary { background: #238636; color: white; border-color: #2ea043; }
    .btn-primary:hover { background: #2ea043; }
    .log-container {
      background: #050608;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.75rem;
      color: #8b949e;
      height: 240px;
      overflow-y: auto;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <header>
    <div class="logo">
      <span>🦅 Aery Studio</span>
      <span class="logo-badge">WEB HUB</span>
    </div>
    <div style="display: flex; gap: 12px; align-items: center;">
      <span style="font-size: 0.8rem; color: var(--text-muted);" id="workspace-label">Loading...</span>
      <div class="status-pill">
        <span style="width: 7px; height: 7px; background: var(--success); border-radius: 50%;"></span>
        <span id="uptime-label">Active</span>
      </div>
    </div>
  </header>

  <div class="nav-tabs">
    <button class="tab-btn active" onclick="switchTab('agents')">🤖 Subagents (<span id="agents-count">0</span>)</button>
    <button class="tab-btn" onclick="switchTab('sidecars')">⚙️ Sidecar Daemons (<span id="sidecars-count">0</span>)</button>
    <button class="tab-btn" onclick="switchTab('system')">📊 System Health</button>
  </div>

  <main id="content-pane">
    <div id="tab-agents" class="grid"></div>
    <div id="tab-sidecars" class="grid" style="display: none;"></div>
    <div id="tab-system" style="display: none;"></div>
  </main>

  <script>
    let activeTab = 'agents';

    async function loadData() {
      try {
        const [statusRes, agentsRes, sidecarsRes] = await Promise.all([
          fetch('/api/status').then(r => r.json()),
          fetch('/api/agents').then(r => r.json()),
          fetch('/api/sidecars').then(r => r.json()),
        ]);

        document.getElementById('workspace-label').textContent = statusRes.cwd;
        document.getElementById('uptime-label').textContent = statusRes.uptimeSec + 's uptime';
        document.getElementById('agents-count').textContent = agentsRes.length;
        document.getElementById('sidecars-count').textContent = sidecarsRes.length;

        renderAgents(agentsRes);
        renderSidecars(sidecarsRes);
      } catch (err) {
        console.error('Failed to fetch hub state:', err);
      }
    }

    function renderAgents(agents) {
      const el = document.getElementById('tab-agents');
      if (agents.length === 0) {
        el.innerHTML = '<div style="color: var(--text-muted); font-size: 0.9rem; grid-column: 1/-1;">No subagents currently spawned in AgentRegistry.</div>';
        return;
      }
      el.innerHTML = agents.map(a => \`
        <div class="card">
          <div class="card-header">
            <span class="card-title">\${a.displayName || a.id}</span>
            <span class="badge badge-\${a.status}">\${a.status}</span>
          </div>
          <div style="font-size: 0.8rem; color: var(--text-muted);">
            <div><strong>Kind:</strong> \${a.kind}</div>
            <div><strong>ID:</strong> \${a.id}</div>
          </div>
        </div>
      \`).join('');
    }

    function renderSidecars(sidecars) {
      const el = document.getElementById('tab-sidecars');
      if (sidecars.length === 0) {
        el.innerHTML = '<div style="color: var(--text-muted); font-size: 0.9rem; grid-column: 1/-1;">No sidecars registered in ~/.aery/sidecars/ or .agents/sidecars/.</div>';
        return;
      }
      el.innerHTML = sidecars.map(s => \`
        <div class="card">
          <div class="card-header">
            <span class="card-title">\${s.name}</span>
            <span class="badge badge-\${s.status}">\${s.status}</span>
          </div>
          <div style="font-size: 0.8rem; color: var(--text-muted);">
            <div><strong>PID:</strong> \${s.pid || '-'}</div>
            <div><strong>Restarts:</strong> \${s.restartCount}</div>
            <div style="margin-top: 4px;"><code>\${s.config.command} \${(s.config.args || []).join(' ')}</code></div>
          </div>
          <div style="display: flex; gap: 8px; margin-top: 8px;">
            <button class="btn btn-primary" onclick="controlSidecar('\${s.id}', 'start')">Start</button>
            <button class="btn" onclick="controlSidecar('\${s.id}', 'stop')">Stop</button>
          </div>
        </div>
      \`).join('');
    }

    async function controlSidecar(id, action) {
      await fetch('/api/sidecars/' + id + '/' + action, { method: 'POST' });
      await loadData();
    }

    function switchTab(tab) {
      activeTab = tab;
      document.querySelectorAll('.tab-btn').forEach((b, i) => {
        b.classList.toggle('active', (i === 0 && tab === 'agents') || (i === 1 && tab === 'sidecars') || (i === 2 && tab === 'system'));
      });
      document.getElementById('tab-agents').style.display = tab === 'agents' ? 'grid' : 'none';
      document.getElementById('tab-sidecars').style.display = tab === 'sidecars' ? 'grid' : 'none';
      document.getElementById('tab-system').style.display = tab === 'system' ? 'block' : 'none';
    }

    // Connect WebSocket
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.onmessage = () => loadData();

    loadData();
    setInterval(loadData, 3000);
  </script>
</body>
</html>`;
	}
}
