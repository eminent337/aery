import crypto from "node:crypto";
import type { Server, ServerWebSocket } from "bun";

export const COLAB_ORIGIN = "https://colab.research.google.com";
export const COLAB_ALT_ORIGIN = "https://colab.google.com";
export const COLAB_SCRATCH_PATH = "/notebooks/empty.ipynb";
export const COLAB_MCP_ALLOWED_ORIGINS = [COLAB_ORIGIN, COLAB_ALT_ORIGIN] as const;

export interface ColabMcpToolDefinition {
	name: string;
	title?: string;
	description?: string;
	inputSchema?: Record<string, unknown>;
}

export interface ColabMcpInitializeResult {
	protocolVersion: string;
	capabilities?: Record<string, unknown>;
	serverInfo?: {
		name?: string;
		version?: string;
	};
	instructions?: string;
}

export interface ColabMcpContentBlock {
	type: string;
	text?: string;
	data?: string;
	mimeType?: string;
	[key: string]: unknown;
}

export interface ColabMcpCallToolResult {
	content: ColabMcpContentBlock[];
	isError?: boolean;
	structuredContent?: unknown;
}

export interface ColabMcpAuthResult {
	ok: boolean;
	status?: number;
	reason?: string;
}

export interface ColabMcpBridgeOptions {
	token?: string;
	allowedOrigins?: readonly string[];
	requestTimeoutMs?: number;
	onToolsListChanged?: () => void;
}

interface PendingJsonRpc {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface WsSocketData {
	rejectedBusy?: boolean;
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Checks whether an HTTP Origin header matches one of the allowed Colab origins.
 */
export function isAllowedColabMcpOrigin(
	origin: string | null | undefined,
	allowedOrigins: readonly string[] = COLAB_MCP_ALLOWED_ORIGINS,
): boolean {
	if (!origin) return false;
	const trimmed = origin.trim();
	return allowedOrigins.includes(trimmed);
}

/**
 * Validates Colab MCP reverse-WebSocket authorization using either the
 * `access_token` query parameter or an `Authorization: Bearer <token>` header.
 */
export function validateColabMcpAuth(request: Request, expectedToken: string): ColabMcpAuthResult {
	let queryToken: string | null = null;
	try {
		const url = new URL(request.url, "http://127.0.0.1");
		queryToken = url.searchParams.get("access_token");
	} catch {
		return { ok: false, status: 400, reason: "Malformed request URL" };
	}

	if (queryToken !== null) {
		if (constantTimeEquals(queryToken, expectedToken)) {
			return { ok: true };
		}
		return { ok: false, status: 403, reason: "Invalid access token" };
	}

	const authHeader = request.headers.get("authorization") ?? request.headers.get("Authorization");
	if (!authHeader) {
		return { ok: false, status: 401, reason: "Authorization header required" };
	}

	const parts = authHeader.trim().split(/\s+/);
	if (parts.length !== 2) {
		return { ok: false, status: 400, reason: "Invalid Authorization header format" };
	}

	const [scheme, creds] = parts;
	if (scheme.toLowerCase() !== "bearer") {
		return { ok: false, status: 400, reason: "Authorization scheme must be Bearer" };
	}

	if (!constantTimeEquals(creds, expectedToken)) {
		return { ok: false, status: 403, reason: "Invalid access token" };
	}

	return { ok: true };
}

/**
 * Builds the Colab notebook URL with `#mcpProxyToken=<token>&mcpProxyPort=<port>`
 * fragment parameters so Colab's frontend opens a reverse WebSocket to the local bridge.
 */
export function buildColabMcpAttachUrl(notebookUrl: string | undefined, port: number, token: string): string {
	const raw = notebookUrl && notebookUrl.trim().length > 0 ? notebookUrl.trim() : `${COLAB_ORIGIN}${COLAB_SCRATCH_PATH}`;
	const url = new URL(raw);
	const rawHash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
	const fragmentParams = new URLSearchParams(rawHash);
	fragmentParams.set("mcpProxyToken", token);
	fragmentParams.set("mcpProxyPort", String(port));
	url.hash = fragmentParams.toString();
	return url.toString();
}

function parseNegotiatedSubprotocol(headerValue: string | null): string | undefined {
	if (!headerValue) return undefined;
	const offers = headerValue
		.split(",")
		.map(part => part.trim())
		.filter(Boolean);
	return offers.includes("mcp") ? "mcp" : undefined;
}

/**
 * Localhost reverse-WebSocket server speaking MCP JSON-RPC 2.0 to Google Colab's
 * browser frontend (`mcp` WebSocket subprotocol).
 */
export class ColabMcpBridge {
	readonly token: string;
	private readonly allowedOrigins: readonly string[];
	private readonly defaultTimeoutMs: number;
	private readonly onToolsListChanged?: () => void;

	private server: Server<WsSocketData> | null = null;
	private ipv6Server: Server<WsSocketData> | null = null;
	private activeSocket: ServerWebSocket<WsSocketData> | null = null;
	private nextRequestId = 1;
	private pendingRequests = new Map<number, PendingJsonRpc>();
	private connectionWaiters: Array<{
		resolve: () => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}> = [];
	private initializedInfo: ColabMcpInitializeResult | null = null;
	private cachedTools: ColabMcpToolDefinition[] | null = null;
	private closed = false;

	constructor(options: ColabMcpBridgeOptions = {}) {
		this.token = options.token ?? crypto.randomBytes(16).toString("base64url");
		this.allowedOrigins = options.allowedOrigins ?? COLAB_MCP_ALLOWED_ORIGINS;
		this.defaultTimeoutMs = options.requestTimeoutMs ?? 30_000;
		this.onToolsListChanged = options.onToolsListChanged;
	}

	get port(): number {
		if (!this.server) {
			throw new Error("ColabMcpBridge has not been started");
		}
		return this.server.port ?? 0;
	}

	get isRunning(): boolean {
		return this.server !== null && !this.closed;
	}

	get isConnected(): boolean {
		return this.activeSocket !== null && this.activeSocket.readyState === 1;
	}

	get isInitialized(): boolean {
		return this.initializedInfo !== null && this.isConnected;
	}

	get serverInfo(): ColabMcpInitializeResult | null {
		return this.initializedInfo;
	}

	get tools(): ColabMcpToolDefinition[] {
		return this.cachedTools ? [...this.cachedTools] : [];
	}

	start(): { port: number; token: string } {
		if (this.closed) {
			throw new Error("ColabMcpBridge is already closed");
		}
		if (this.server) {
			return { port: this.port, token: this.token };
		}

		const bridge = this;
		const fetchHandler = (req: Request, server: Server<WsSocketData>) => {
			const origin = req.headers.get("origin");
			if (!isAllowedColabMcpOrigin(origin, bridge.allowedOrigins)) {
				return new Response(`Forbidden Origin: ${origin ?? "(none)"}`, { status: 403 });
			}

			const auth = validateColabMcpAuth(req, bridge.token);
			if (!auth.ok) {
				return new Response(auth.reason ?? "Unauthorized", { status: auth.status ?? 403 });
			}

			const negotiatedProtocol = parseNegotiatedSubprotocol(req.headers.get("sec-websocket-protocol"));
			const headers: Record<string, string> = {};
			if (negotiatedProtocol) {
				headers["Sec-WebSocket-Protocol"] = negotiatedProtocol;
			}

			const rejectedBusy = bridge.activeSocket !== null;
			const upgraded = server.upgrade(req, {
				headers,
				data: { rejectedBusy },
			});
			if (!upgraded) {
				return new Response("Expected WebSocket upgrade", { status: 400 });
			}
			return undefined;
		};
		const websocketHandlers = {
			open(ws: ServerWebSocket<WsSocketData>) {
				if (ws.data?.rejectedBusy || bridge.activeSocket !== null) {
					ws.close(1013, "Server is busy");
					return;
				}
				bridge.handleSocketOpen(ws);
			},
			message(ws: ServerWebSocket<WsSocketData>, message: string | Buffer) {
				if (ws !== bridge.activeSocket) return;
				const text = typeof message === "string" ? message : Buffer.from(message).toString("utf8");
				bridge.handleIncomingMessage(text);
			},
			close(ws: ServerWebSocket<WsSocketData>) {
				if (ws === bridge.activeSocket) {
					bridge.handleSocketClose(new Error("Colab MCP WebSocket disconnected"));
				}
			},
		};

		this.server = Bun.serve<WsSocketData>({
			hostname: "127.0.0.1",
			port: 0,
			fetch: fetchHandler,
			websocket: websocketHandlers,
		});

		try {
			this.ipv6Server = Bun.serve<WsSocketData>({
				hostname: "::1",
				port: this.port,
				fetch: fetchHandler,
				websocket: websocketHandlers,
			});
		} catch {
			this.ipv6Server = null;
		}

		return { port: this.port, token: this.token };
	}

	waitForConnection(timeoutMs = 30_000): Promise<void> {
		if (this.closed) {
			return Promise.reject(new Error("ColabMcpBridge is closed"));
		}
		if (this.isConnected) {
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.connectionWaiters = this.connectionWaiters.filter(w => w.timer !== timer);
				reject(new Error(`Timed out after ${timeoutMs}ms waiting for Colab MCP browser connection`));
			}, timeoutMs);
			this.connectionWaiters.push({ resolve, reject, timer });
		});
	}

	async initialize(timeoutMs = this.defaultTimeoutMs): Promise<ColabMcpInitializeResult> {
		if (!this.isConnected) {
			throw new Error("Colab MCP WebSocket is not connected");
		}
		if (this.initializedInfo) {
			return this.initializedInfo;
		}
		const result = (await this.sendRequest(
			"initialize",
			{
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: {
					name: "aery-colab-mcp",
					version: "1.0.0",
				},
			},
			timeoutMs,
		)) as ColabMcpInitializeResult;
		this.initializedInfo = result;
		this.sendNotification("notifications/initialized", {});
		return result;
	}

	async ensureReady(timeoutMs = this.defaultTimeoutMs): Promise<ColabMcpInitializeResult> {
		if (!this.isRunning) {
			this.start();
		}
		if (!this.isConnected) {
			await this.waitForConnection(timeoutMs);
		}
		return this.initialize(timeoutMs);
	}

	async listTools(forceRefresh = false, timeoutMs = this.defaultTimeoutMs): Promise<ColabMcpToolDefinition[]> {
		await this.ensureReady(timeoutMs);
		if (!forceRefresh && this.cachedTools !== null) {
			return [...this.cachedTools];
		}

		const tools: ColabMcpToolDefinition[] = [];
		let cursor: string | undefined;
		do {
			const params = cursor ? { cursor } : {};
			const response = (await this.sendRequest("tools/list", params, timeoutMs)) as {
				tools?: ColabMcpToolDefinition[];
				nextCursor?: string;
			};
			if (Array.isArray(response?.tools)) {
				tools.push(...response.tools);
			}
			cursor = response?.nextCursor;
		} while (cursor);

		this.cachedTools = tools;
		return [...tools];
	}

	async callTool(
		name: string,
		args: Record<string, unknown> = {},
		timeoutMs = this.defaultTimeoutMs,
	): Promise<ColabMcpCallToolResult> {
		await this.ensureReady(timeoutMs);
		const result = (await this.sendRequest(
			"tools/call",
			{
				name,
				arguments: args,
			},
			timeoutMs,
		)) as ColabMcpCallToolResult;
		return result;
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;

		for (const waiter of this.connectionWaiters) {
			clearTimeout(waiter.timer);
			waiter.reject(new Error("ColabMcpBridge closed"));
		}
		this.connectionWaiters = [];

		this.rejectPendingRequests(new Error("ColabMcpBridge closed"));

		if (this.activeSocket) {
			try {
				this.activeSocket.close(1000, "Bridge closing");
			} catch {
				// Ignore close errors
			}
			this.activeSocket = null;
		}

		this.initializedInfo = null;
		this.cachedTools = null;

		if (this.ipv6Server) {
			try {
				this.ipv6Server.stop(true);
			} catch {
				// Ignore stop errors
			}
			this.ipv6Server = null;
		}

		if (this.server) {
			try {
				this.server.stop(true);
			} catch {
				// Ignore stop errors
			}
			this.server = null;
		}
	}

	private handleSocketOpen(ws: ServerWebSocket<WsSocketData>): void {
		this.activeSocket = ws;
		this.initializedInfo = null;
		this.cachedTools = null;
		const waiters = this.connectionWaiters;
		this.connectionWaiters = [];
		for (const waiter of waiters) {
			clearTimeout(waiter.timer);
			waiter.resolve();
		}
	}

	private handleSocketClose(error: Error): void {
		this.activeSocket = null;
		this.initializedInfo = null;
		this.cachedTools = null;
		this.rejectPendingRequests(error);
	}

	private rejectPendingRequests(error: Error): void {
		for (const [, pending] of this.pendingRequests) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pendingRequests.clear();
	}

	private sendRequest(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
		const socket = this.activeSocket;
		if (!socket || socket.readyState !== 1) {
			return Promise.reject(new Error(`Cannot send MCP request '${method}': WebSocket is not connected`));
		}

		const id = this.nextRequestId++;
		const payload = JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params,
		});

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pendingRequests.delete(id);
				reject(new Error(`MCP request '${method}' (id=${id}) timed out after ${timeoutMs}ms`));
			}, timeoutMs);

			this.pendingRequests.set(id, { method, resolve, reject, timer });
			try {
				socket.send(payload);
			} catch (err) {
				clearTimeout(timer);
				this.pendingRequests.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private sendNotification(method: string, params: Record<string, unknown>): void {
		const socket = this.activeSocket;
		if (!socket || socket.readyState !== 1) return;
		socket.send(
			JSON.stringify({
				jsonrpc: "2.0",
				method,
				params,
			}),
		);
	}

	private handleIncomingMessage(raw: string): void {
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}

		if (typeof parsed.id === "number" && this.pendingRequests.has(parsed.id)) {
			const pending = this.pendingRequests.get(parsed.id)!;
			this.pendingRequests.delete(parsed.id);
			clearTimeout(pending.timer);

			const rpcError = parsed.error as { code?: number; message?: string; data?: unknown } | undefined;
			if (rpcError) {
				const msg = rpcError.message ?? "Unknown MCP error";
				const code = typeof rpcError.code === "number" ? ` (${rpcError.code})` : "";
				pending.reject(new Error(`MCP '${pending.method}' error${code}: ${msg}`));
				return;
			}

			pending.resolve(parsed.result);
			return;
		}

		// Handle server-to-client notifications (e.g. tools/list_changed)
		if (typeof parsed.method === "string") {
			if (parsed.method === "notifications/tools/list_changed") {
				this.cachedTools = null;
				this.onToolsListChanged?.();
			}
			// If the Colab server ever sends a JSON-RPC request (like ping) with an id, respond cleanly
			if (parsed.id !== undefined && parsed.id !== null) {
				const socket = this.activeSocket;
				if (socket && socket.readyState === 1) {
					if (parsed.method === "ping") {
						socket.send(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }));
					} else {
						socket.send(
							JSON.stringify({
								jsonrpc: "2.0",
								id: parsed.id,
								error: { code: -32601, message: `Method not implemented: ${parsed.method}` },
							}),
						);
					}
				}
			}
		}
	}
}
