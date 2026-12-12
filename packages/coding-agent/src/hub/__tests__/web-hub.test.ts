import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AgentRegistry } from "../../registry/agent-registry";
import { WebHubServer } from "../web-hub-server";

describe("Interactive Web Hub Server (aery hub / --hub)", () => {
	let hub: WebHubServer;
	let hubUrl: string;

	beforeEach(async () => {
		hub = new WebHubServer({ port: 0, host: "127.0.0.1" });
		const res = await hub.start();
		hubUrl = res.url;
	});

	afterEach(async () => {
		await hub.stop();
	});

	it("serves HTML dashboard on root GET /", async () => {
		const res = await fetch(`${hubUrl}/`);
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain("Aery Interactive Web Hub");
		expect(text).toContain("Subagents");
		expect(text).toContain("Sidecar Daemons");
	});

	it("returns status JSON from /api/status", async () => {
		const res = await fetch(`${hubUrl}/api/status`);
		expect(res.status).toBe(200);
		const json = (await res.json()) as { status: string; hostname: string; cwd: string };
		expect(json.status).toBe("running");
		expect(json.hostname).toBeDefined();
		expect(json.cwd).toBeDefined();
	});

	it("lists agents from /api/agents", async () => {
		const registry = AgentRegistry.global();
		registry.register({
			id: "hub-tester",
			displayName: "Hub QA Tester",
			kind: "sub",
			status: "idle",
			session: null,
		});

		const res = await fetch(`${hubUrl}/api/agents`);
		expect(res.status).toBe(200);
		const agents = (await res.json()) as Array<{ id: string; displayName: string }>;
		expect(Array.isArray(agents)).toBe(true);
		const found = agents.find(a => a.id === "hub-tester");
		expect(found).toBeDefined();
		expect(found?.displayName).toBe("Hub QA Tester");
	});

	it("connects over WebSocket to /ws and receives initial handshake", async () => {
		const wsUrl = `${hubUrl.replace("http://", "ws://")}/ws`;
		const ws = new WebSocket(wsUrl);

		const messageReceived = await new Promise<any>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("WebSocket timeout")), 2000);
			ws.onmessage = event => {
				clearTimeout(timeout);
				resolve(JSON.parse(String(event.data)));
			};
			ws.onerror = err => {
				clearTimeout(timeout);
				reject(err);
			};
		});

		expect(messageReceived.type).toBe("connected");
		expect(messageReceived.payload.server).toBe("aery-web-hub");
		ws.close();
	});

	it("serves Browsercast Projector UI on GET /projector", async () => {
		const res = await fetch(`${hubUrl}/projector`);
		expect(res.status).toBe(200);
		const html = await res.text();
		expect(html).toContain("Aery Browsercast Projector");
		expect(html).toContain("session-bar");
		expect(html).toContain("subscribe_projector_hub");
		expect(html).toContain("Take Control");
		expect(html).toContain("Activity");
		expect(html).toContain("Changes");
		expect(html).toContain("collapse-btn");
		expect(html).toContain("collapse-strip");
		expect(html).not.toContain("fullscreen-btn");
	});

	it("handles subscribe_projector over /ws and falls back when port is in use", async () => {
		const wsUrl = `${hubUrl.replace("http://", "ws://")}/ws`;
		const ws = new WebSocket(wsUrl);
		const types: string[] = [];

		await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("Projector WS timeout")), 3000);
			ws.onopen = () => {
				ws.send(JSON.stringify({ type: "subscribe_projector" }));
			};
			ws.onmessage = event => {
				const msg = JSON.parse(String(event.data));
				types.push(msg.type);
				if (types.includes("projector_pages") && types.includes("projector_activity") && types.includes("projector_changes")) {
					clearTimeout(timeout);
					resolve();
				}
			};
			ws.onerror = err => {
				clearTimeout(timeout);
				reject(err);
			};
		});

		expect(types).toContain("projector_pages");
		expect(types).toContain("projector_activity");
		expect(types).toContain("projector_changes");

		const controlUpdated = await new Promise<boolean>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("Control mode timeout")), 2000);
			const prev = ws.onmessage;
			ws.onmessage = event => {
				const msg = JSON.parse(String(event.data));
				if (msg.type === "projector_pages" && msg.payload?.controlEnabled === true) {
					clearTimeout(timeout);
					ws.onmessage = prev;
					resolve(true);
				}
			};
			ws.send(JSON.stringify({ type: "set_control_mode", enabled: true }));
		});
		expect(controlUpdated).toBe(true);
		ws.close();

		const occupiedPort = Number(new URL(hubUrl).port);
		const secondHub = new WebHubServer({ port: occupiedPort, host: "127.0.0.1" });
		const started = await secondHub.start();
		expect(started.port).not.toBe(occupiedPort);
		await secondHub.stop();
	});

	it("tracks multi-session tabs over /api/projector/sessions and subscribe_projector_hub", async () => {
		const wsUrl = `${hubUrl.replace("http://", "ws://")}/ws`;
		const ws = new WebSocket(wsUrl);

		const initialPayload = await new Promise<{ sessions: Array<{ id: string }>; viewerCount: number }>(
			(resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("Hub WS timeout")), 3000);
				ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe_projector_hub" }));
				ws.onmessage = event => {
					const msg = JSON.parse(String(event.data));
					if (msg.type === "projector_sessions") {
						clearTimeout(timeout);
						resolve(msg.payload);
					}
				};
				ws.onerror = err => {
					clearTimeout(timeout);
					reject(err);
				};
			},
		);
		expect(initialPayload.sessions.length).toBeGreaterThanOrEqual(1);
		expect(initialPayload.viewerCount).toBe(1);

		const broadcastPromise = new Promise<{ sessions: Array<{ id: string; label: string }> }>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("Session register broadcast timeout")), 3000);
			ws.onmessage = event => {
				const msg = JSON.parse(String(event.data));
				if (msg.type === "projector_sessions") {
					clearTimeout(timeout);
					resolve(msg.payload);
				}
			};
		});

		const regRes = await fetch(`${hubUrl}/api/projector/sessions/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "sec-session-1",
				label: "SecondaryRepo",
				cwd: "/tmp/SecondaryRepo",
				url: "http://127.0.0.1:9999/projector",
				wsUrl: "ws://127.0.0.1:9999/ws",
				pid: process.pid,
			}),
		});
		expect(regRes.status).toBe(200);
		const broadcast = await broadcastPromise;
		expect(broadcast.sessions.some(s => s.id === "sec-session-1" && s.label === "SecondaryRepo")).toBe(true);

		const listRes = await fetch(`${hubUrl}/api/projector/sessions`);
		const listJson = (await listRes.json()) as { sessions: Array<{ id: string }>; viewerCount: number };
		expect(listJson.sessions.some(s => s.id === "sec-session-1")).toBe(true);
		expect(listJson.viewerCount).toBe(1);

		const unregRes = await fetch(`${hubUrl}/api/projector/sessions/unregister`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: "sec-session-1" }),
		});
		const unregJson = (await unregRes.json()) as { sessions: Array<{ id: string }> };
		expect(unregJson.sessions.some(s => s.id === "sec-session-1")).toBe(false);
		ws.close();
	});
});
