import { ProjectorBridge } from "../../hub/projector-bridge";
import { WebHubServer } from "../../hub/web-hub-server";
import { openPath } from "../../utils/open";

let activeServer: WebHubServer | undefined;
let activeUrl: string | undefined;

export interface BrowsercastCommandOptions {
	cwd?: string;
	session?: { subscribe?: (cb: (event: any) => void) => () => void };
	openBrowser?: boolean;
}

export async function stopActiveBrowsercast(): Promise<void> {
	if (activeServer) {
		await activeServer.stop();
		activeServer = undefined;
		activeUrl = undefined;
	}
}

export async function handleBrowsercastCommand(
	argsRaw: string,
	options: BrowsercastCommandOptions = {},
): Promise<string> {
	const sub = argsRaw.trim().toLowerCase() || "start";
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
		return `Browsercast Projector running at ${activeUrl} (${bridge.getViewerCount()} viewer(s), ${pages.length} browser page(s)).`;
	}

	if (!activeServer || !activeUrl) {
		const server = new WebHubServer({
			port: 8765,
			host: "127.0.0.1",
			cwd: options.cwd ?? process.cwd(),
		});
		const started = await server.start();
		activeServer = server;
		activeUrl = `${started.url}/projector`;
	}

	if (options.openBrowser !== false) {
		try {
			openPath(activeUrl);
		} catch {}
	}

	return `Browsercast Projector ready (read-only by default): ${activeUrl}`;
}
