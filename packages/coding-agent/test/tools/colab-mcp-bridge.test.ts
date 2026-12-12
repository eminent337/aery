import { afterEach, describe, expect, test } from "bun:test";
import {
	buildColabMcpAttachUrl,
	COLAB_MCP_ALLOWED_ORIGINS,
	COLAB_ORIGIN,
	COLAB_SCRATCH_PATH,
	ColabMcpBridge,
	isAllowedColabMcpOrigin,
	validateColabMcpAuth,
} from "../../src/connectors/colab-mcp-bridge";

const activeBridges: ColabMcpBridge[] = [];
const activeSockets: WebSocket[] = [];

afterEach(() => {
	while (activeSockets.length > 0) {
		try {
			activeSockets.pop()!.close();
		} catch {
			// Ignore close errors
		}
	}
	while (activeBridges.length > 0) {
		try {
			activeBridges.pop()!.close();
		} catch {
			// Ignore close errors
		}
	}
});

describe("Colab MCP helpers", () => {
	test("isAllowedColabMcpOrigin accepts only Colab origins", () => {
		expect(COLAB_MCP_ALLOWED_ORIGINS).toEqual([
			"https://colab.research.google.com",
			"https://colab.google.com",
		]);
		expect(isAllowedColabMcpOrigin("https://colab.research.google.com")).toBe(true);
		expect(isAllowedColabMcpOrigin("https://colab.google.com")).toBe(true);
		expect(isAllowedColabMcpOrigin("https://evil.example.com")).toBe(false);
		expect(isAllowedColabMcpOrigin(null)).toBe(false);
		expect(isAllowedColabMcpOrigin("")).toBe(false);
	});

	test("validateColabMcpAuth validates query token and Bearer header", () => {
		const token = "secret-token-123";
		expect(validateColabMcpAuth(new Request(`http://127.0.0.1:9000/?access_token=${token}`), token)).toEqual({
			ok: true,
		});
		expect(
			validateColabMcpAuth(new Request("http://127.0.0.1:9000/?access_token=wrong-token"), token),
		).toMatchObject({ ok: false, status: 403 });
		expect(
			validateColabMcpAuth(
				new Request("http://127.0.0.1:9000/", {
					headers: { Authorization: `Bearer ${token}` },
				}),
				token,
			),
		).toEqual({ ok: true });
		expect(validateColabMcpAuth(new Request("http://127.0.0.1:9000/"), token)).toMatchObject({
			ok: false,
			status: 401,
		});
		expect(
			validateColabMcpAuth(
				new Request("http://127.0.0.1:9000/", {
					headers: { Authorization: `Basic ${token}` },
				}),
				token,
			),
		).toMatchObject({ ok: false, status: 400 });
		expect(
			validateColabMcpAuth(
				new Request("http://127.0.0.1:9000/", {
					headers: { Authorization: "Bearer wrong-token" },
				}),
				token,
			),
		).toMatchObject({ ok: false, status: 403 });
	});

	test("buildColabMcpAttachUrl injects mcpProxyToken and mcpProxyPort in fragment", () => {
		expect(buildColabMcpAttachUrl(undefined, 8123, "tok_abc")).toBe(
			`${COLAB_ORIGIN}${COLAB_SCRATCH_PATH}#mcpProxyToken=tok_abc&mcpProxyPort=8123`,
		);
		expect(buildColabMcpAttachUrl("https://colab.research.google.com/drive/1XYZ", 9444, "tok_1")).toBe(
			"https://colab.research.google.com/drive/1XYZ#mcpProxyToken=tok_1&mcpProxyPort=9444",
		);
		const withHash = buildColabMcpAttachUrl(
			"https://colab.research.google.com/drive/1XYZ#scrollTo=abc123&mcpProxyPort=1111",
			5555,
			"tok_2",
		);
		expect(withHash).toContain("scrollTo=abc123");
		expect(withHash).toContain("mcpProxyToken=tok_2");
		expect(withHash).toContain("mcpProxyPort=5555");
		expect(withHash).not.toContain("mcpProxyPort=1111");
	});
});

describe("ColabMcpBridge reverse WebSocket server", () => {
	test("rejects unauthorized origins and invalid tokens over HTTP/WebSocket", async () => {
		const bridge = new ColabMcpBridge({ token: "test-token-1" });
		activeBridges.push(bridge);
		const { port } = bridge.start();

		const badOriginRes = await fetch(`http://127.0.0.1:${port}/?access_token=test-token-1`, {
			headers: { Origin: "https://evil.example.com" },
		});
		expect(badOriginRes.status).toBe(403);

		const missingAuthRes = await fetch(`http://127.0.0.1:${port}/`, {
			headers: { Origin: "https://colab.research.google.com" },
		});
		expect(missingAuthRes.status).toBe(401);

		const badTokenRes = await fetch(`http://127.0.0.1:${port}/?access_token=nope`, {
			headers: { Origin: "https://colab.google.com" },
		});
		expect(badTokenRes.status).toBe(403);
	});

	test("handles MCP handshake, tools/list, tools/call, list_changed, and 1013 busy lock", async () => {
		let changedCount = 0;
		const bridge = new ColabMcpBridge({
			token: "test-token-2",
			onToolsListChanged: () => {
				changedCount += 1;
			},
		});
		activeBridges.push(bridge);
		const { port, token } = bridge.start();

		let listVersion = 1;
		const receivedMethods: string[] = [];

		const client = new WebSocket(`ws://127.0.0.1:${port}/?access_token=${token}`, {
			protocols: ["mcp"],
			headers: { Origin: "https://colab.research.google.com" },
		} as unknown as string[]);
		activeSockets.push(client);

		await new Promise<void>((resolve, reject) => {
			client.onopen = () => resolve();
			client.onerror = () => reject(new Error("Mock Colab WebSocket failed to connect"));
		});
		expect(client.protocol).toBe("mcp");

		client.onmessage = event => {
			const msg = JSON.parse(String(event.data)) as {
				id?: number;
				method: string;
				params?: Record<string, unknown>;
			};
			receivedMethods.push(msg.method);
			if (msg.method === "initialize") {
				client.send(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							protocolVersion: "2024-11-05",
							capabilities: { tools: { listChanged: true } },
							serverInfo: { name: "mock-colab-mcp", version: "0.1.0" },
						},
					}),
				);
			} else if (msg.method === "tools/list") {
				const tools =
					listVersion === 1
						? [{ name: "list_cells", description: "List cells" }]
						: [
								{ name: "list_cells", description: "List cells" },
								{ name: "run_cell", description: "Run a cell" },
							];
				client.send(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: { tools },
					}),
				);
			} else if (msg.method === "tools/call") {
				client.send(
					JSON.stringify({
						jsonrpc: "2.0",
						id: msg.id,
						result: {
							content: [{ type: "text", text: JSON.stringify(msg.params) }],
						},
					}),
				);
			}
		};

		await bridge.waitForConnection(2_000);
		expect(bridge.isConnected).toBe(true);

		// Second concurrent client should be closed with 1013 Server is busy
		const secondClient = new WebSocket(`ws://127.0.0.1:${port}/`, {
			protocols: ["mcp"],
			headers: {
				Origin: "https://colab.google.com",
				Authorization: `Bearer ${token}`,
			},
		} as unknown as string[]);
		activeSockets.push(secondClient);
		const secondCloseCode = await new Promise<number>(resolve => {
			secondClient.onclose = ev => resolve(ev.code);
		});
		expect(secondCloseCode).toBe(1013);

		const initRes = await bridge.initialize(2_000);
		expect(initRes.serverInfo?.name).toBe("mock-colab-mcp");
		expect(bridge.isInitialized).toBe(true);

		const tools1 = await bridge.listTools();
		expect(tools1.map(t => t.name)).toEqual(["list_cells"]);

		// Trigger list_changed notification from mock Colab server
		listVersion = 2;
		client.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} }));
		await new Promise(resolve => setTimeout(resolve, 30));
		expect(changedCount).toBe(1);

		const tools2 = await bridge.listTools();
		expect(tools2.map(t => t.name)).toEqual(["list_cells", "run_cell"]);

		const callRes = await bridge.callTool("run_cell", { index: 0 });
		expect(callRes.content[0]?.text).toContain('"name":"run_cell"');
		expect(receivedMethods).toEqual([
			"initialize",
			"notifications/initialized",
			"tools/list",
			"tools/list",
			"tools/call",
		]);
	});

	test("accepts WebSocket connection via localhost hostname (IPv4/IPv6 dual-stack)", async () => {
		const bridge = new ColabMcpBridge({ token: "test-token-localhost" });
		activeBridges.push(bridge);
		const { port, token } = bridge.start();

		const client = new WebSocket(`ws://localhost:${port}/?access_token=${token}`, {
			protocols: ["mcp"],
			headers: { Origin: "https://colab.research.google.com" },
		} as unknown as string[]);
		activeSockets.push(client);

		await Promise.all([
			bridge.waitForConnection(2_000),
			new Promise<void>((resolve, reject) => {
				client.onopen = () => resolve();
				client.onerror = () => reject(new Error("Localhost WebSocket failed to open"));
			}),
		]);
		expect(bridge.isConnected).toBe(true);
		expect(client.protocol).toBe("mcp");
	});
});
