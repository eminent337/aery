import * as path from "node:path";
import { ProjectorBridge } from "../../hub/projector-bridge";
import { type BrowsercastSessionInfo, WebHubServer } from "../../hub/web-hub-server";
import { openPath } from "../../utils/open";

let activeServer: WebHubServer | undefined;
let activeUrl: string | undefined;
let activeSessionId: string | undefined;
let registeredHubBaseUrl: string | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let exitHookRegistered = false;

export interface BrowsercastCommandOptions {
	cwd?: string;
	session?: { subscribe?: (cb: (event: any) => void) => () => void };
	sessionId?: string;
	sessionLabel?: string;
	openBrowser?: boolean;
	primaryPort?: number;
	openUrlImpl?: (url: string) => void;
}

interface HubProbeResult {
	sessions: BrowsercastSessionInfo[];
	viewerCount: number;
}

async function probePrimaryHub(baseUrl: string): Promise<HubProbeResult | null> {
	try {
		const res = await fetch(`${baseUrl}/api/projector/sessions`, {
			signal: AbortSignal.timeout(500),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as Partial<HubProbeResult>;
		if (!Array.isArray(data.sessions)) return null;
		return {
			sessions: data.sessions,
			viewerCount: typeof data.viewerCount === "number" ? data.viewerCount : 0,
		};
	} catch {
		return null;
	}
}

async function registerWithPrimaryHub(
	baseUrl: string,
	payload: { id: string; label: string; cwd: string; url: string; wsUrl: string; pid: number },
): Promise<HubProbeResult | null> {
	try {
		const res = await fetch(`${baseUrl}/api/projector/sessions/register`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(800),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as Partial<HubProbeResult>;
		return {
			sessions: Array.isArray(data.sessions) ? data.sessions : [],
			viewerCount: typeof data.viewerCount === "number" ? data.viewerCount : 0,
		};
	} catch {
		return null;
	}
}

async function unregisterFromPrimaryHub(baseUrl: string, sessionId: string): Promise<void> {
	try {
		await fetch(`${baseUrl}/api/projector/sessions/unregister`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: sessionId }),
			signal: AbortSignal.timeout(500),
		});
	} catch {}
}

export async function stopActiveBrowsercast(): Promise<void> {
	if (heartbeatTimer) {
		clearInterval(heartbeatTimer);
		heartbeatTimer = undefined;
	}
	if (registeredHubBaseUrl && activeSessionId) {
		await unregisterFromPrimaryHub(registeredHubBaseUrl, activeSessionId);
	}
	registeredHubBaseUrl = undefined;
	activeSessionId = undefined;
	if (activeServer) {
		await activeServer.stop();
		activeServer = undefined;
	}
	activeUrl = undefined;
}

export async function handleBrowsercastCommand(
	argsRaw: string,
	options: BrowsercastCommandOptions = {},
): Promise<string> {
	const sub = argsRaw.trim().toLowerCase() || "start";
	const cwd = options.cwd ?? process.cwd();
	const bridge = ProjectorBridge.getInstance();
	if (options.cwd) bridge.setCwd(options.cwd);
	if (options.session) bridge.bindSession(options.session);

	if (sub === "stop") {
		if (!activeServer) {
			return "Browsercast Projector is not running.";
		}
		await stopActiveBrowsercast();
		return "Stopped Browsercast Projector.";
	}

	if (sub === "status") {
		if (!activeServer || !activeUrl) {
			return "Browsercast Projector is not running. Run /browsercast to start it.";
		}
		const pages = bridge.listPages();
		const hubInfo = registeredHubBaseUrl ? await probePrimaryHub(registeredHubBaseUrl) : null;
		const viewerCount = hubInfo ? hubInfo.viewerCount : activeServer.getOpenWindowCount();
		const sessionCount = hubInfo ? hubInfo.sessions.length : activeServer.listProjectorSessions().length;
		return `Browsercast Projector running at ${activeUrl} (${viewerCount} viewer(s), ${sessionCount} session(s), ${pages.length} browser page(s)).`;
	}

	const primaryPort = options.primaryPort ?? 8765;
	const primaryBase = `http://127.0.0.1:${primaryPort}`;
	const sessionId =
		activeSessionId ??
		options.sessionId?.trim() ??
		`session-${process.pid}-${Date.now().toString(36)}`;
	const label = options.sessionLabel?.trim() || path.basename(cwd) || "Session";

	let openWindowCount = 0;

	if (!activeServer || !activeUrl) {
		const primaryState = await probePrimaryHub(primaryBase);
		if (primaryState) {
			const server = new WebHubServer({
				port: 0,
				host: "127.0.0.1",
				cwd,
				sessionId,
				sessionLabel: label,
			});
			const started = await server.start();
			activeServer = server;
			activeSessionId = server.getLocalSessionId();
			registeredHubBaseUrl = primaryBase;
			const localWsUrl = `ws://127.0.0.1:${started.port}/ws`;
			const tabUrl = `${primaryBase}/projector?session=${encodeURIComponent(activeSessionId)}`;
			activeUrl = tabUrl;

			const reg = await registerWithPrimaryHub(primaryBase, {
				id: activeSessionId,
				label,
				cwd,
				url: `${started.url}/projector`,
				wsUrl: localWsUrl,
				pid: process.pid,
			});
			openWindowCount = reg ? reg.viewerCount : primaryState.viewerCount;

			if (!heartbeatTimer) {
				const regId = activeSessionId;
				const hubBase = primaryBase;
				const localHttpUrl = `${started.url}/projector`;
				heartbeatTimer = setInterval(() => {
					void registerWithPrimaryHub(hubBase, {
						id: regId,
						label,
						cwd,
						url: localHttpUrl,
						wsUrl: localWsUrl,
						pid: process.pid,
					});
				}, 15_000);
				heartbeatTimer.unref?.();
			}

			if (!exitHookRegistered) {
				exitHookRegistered = true;
				process.once("exit", () => {
					if (registeredHubBaseUrl && activeSessionId) {
						void unregisterFromPrimaryHub(registeredHubBaseUrl, activeSessionId);
					}
				});
			}
		} else {
			const server = new WebHubServer({
				port: primaryPort,
				host: "127.0.0.1",
				cwd,
				sessionId,
				sessionLabel: label,
			});
			const started = await server.start();
			activeServer = server;
			activeSessionId = server.getLocalSessionId();
			registeredHubBaseUrl = undefined;
			activeUrl = `${started.url}/projector`;
			openWindowCount = server.getOpenWindowCount();
		}
	} else if (registeredHubBaseUrl && activeSessionId) {
		const hubState = await probePrimaryHub(registeredHubBaseUrl);
		openWindowCount = hubState ? hubState.viewerCount : activeServer.getOpenWindowCount();
	} else {
		openWindowCount = activeServer.getOpenWindowCount();
	}

	const reusedWindow = openWindowCount > 0;
	if (options.openBrowser !== false && !reusedWindow) {
		try {
			(options.openUrlImpl ?? openPath)(activeUrl);
		} catch {}
	}

	if (reusedWindow) {
		return `Browsercast tab ready in existing window (read-only by default): ${activeUrl}`;
	}
	return `Browsercast Projector ready (read-only by default): ${activeUrl}`;
}
