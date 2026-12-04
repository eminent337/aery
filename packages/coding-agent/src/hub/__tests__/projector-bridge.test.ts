import { beforeEach, describe, expect, it, vi } from "bun:test";
import { ProjectorBridge } from "../projector-bridge";

function createMockCdp() {
	const handlers = new Map<string, Array<(payload: any) => void>>();
	return {
		send: vi.fn(async () => ({})),
		detach: vi.fn(async () => {}),
		on(event: string, cb: (payload: any) => void) {
			const list = handlers.get(event) ?? [];
			list.push(cb);
			handlers.set(event, list);
		},
		off(event: string, cb: (payload: any) => void) {
			const list = handlers.get(event) ?? [];
			handlers.set(
				event,
				list.filter(item => item !== cb),
			);
		},
		emit(event: string, payload: any) {
			for (const cb of handlers.get(event) ?? []) {
				cb(payload);
			}
		},
	};
}

function createMockPage(url = "https://example.com", title = "Example") {
	const cdp = createMockCdp();
	const closeHandlers: Array<() => void> = [];
	const page = {
		url: () => url,
		title: async () => title,
		isClosed: () => false,
		createCDPSession: vi.fn(async () => cdp),
		on: vi.fn((event: string, cb: () => void) => {
			if (event === "close") closeHandlers.push(cb);
		}),
		mouse: {
			click: vi.fn(async () => {}),
			move: vi.fn(async () => {}),
			wheel: vi.fn(async () => {}),
		},
		keyboard: {
			down: vi.fn(async () => {}),
			up: vi.fn(async () => {}),
			type: vi.fn(async () => {}),
			press: vi.fn(async () => {}),
		},
		_cdp: cdp,
		_triggerClose: () => {
			for (const cb of closeHandlers) cb();
		},
	};
	return page;
}

describe("ProjectorBridge", () => {
	beforeEach(() => {
		ProjectorBridge.resetForTest();
	});

	it("tracks registered pages and starts CDP screencast lazily only while viewers are connected", async () => {
		const bridge = ProjectorBridge.getInstance();
		const events: Array<{ type: string; payload: any }> = [];
		const unsubscribe = bridge.subscribe((type, payload) => events.push({ type, payload }));

		const page = createMockPage("https://facebook.com/login", "Facebook");
		bridge.registerPage("tab:main", "Tab: main", page as any);

		expect(bridge.listPages()).toHaveLength(1);
		expect(page.createCDPSession).not.toHaveBeenCalled();

		await bridge.addViewer("v1");
		expect(page.createCDPSession).toHaveBeenCalledTimes(1);
		expect(page._cdp.send).toHaveBeenCalledWith("Page.startScreencast", {
			format: "jpeg",
			quality: 75,
			maxWidth: 1920,
			maxHeight: 1080,
			everyNthFrame: 1,
		});

		page._cdp.emit("Page.screencastFrame", {
			data: "base64frame==",
			sessionId: 42,
			metadata: { deviceWidth: 1280, deviceHeight: 720 },
		});
		await new Promise(r => setTimeout(r, 10));

		expect(page._cdp.send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 42 });
		const frameEvent = events.find(e => e.type === "projector_frame");
		expect(frameEvent?.payload.pageId).toBe("tab:main");
		expect(frameEvent?.payload.data).toBe("base64frame==");

		await bridge.removeViewer("v1");
		expect(page._cdp.send).toHaveBeenCalledWith("Page.stopScreencast");
		expect(page._cdp.detach).toHaveBeenCalledTimes(1);
		unsubscribe();
	});

	it("ignores viewer input while read-only and forwards input only when Take Control is enabled", async () => {
		const bridge = ProjectorBridge.getInstance();
		const page = createMockPage();
		bridge.registerPage("tab:main", "Tab: main", page as any);
		await bridge.addViewer("v1");

		await bridge.dispatchInput({ kind: "click", x: 120, y: 240 });
		expect(page.mouse.click).not.toHaveBeenCalled();

		bridge.setControlMode(true);
		await bridge.dispatchInput({ kind: "click", x: 120, y: 240 });
		expect(page.mouse.click).toHaveBeenCalledWith(120, 240);

		await bridge.dispatchInput({ kind: "key", text: "hello" });
		expect(page.keyboard.type).toHaveBeenCalledWith("hello");

		await bridge.dispatchInput({ kind: "wheel", deltaX: 0, deltaY: 120 });
		expect(page.mouse.wheel).toHaveBeenCalledWith({ deltaX: 0, deltaY: 120 });

		await bridge.dispatchInput({ kind: "key", key: "a", modifiers: ["Control"] });
		expect(page.keyboard.down).toHaveBeenCalledWith("Control");
		expect(page.keyboard.press).toHaveBeenCalledWith("a");
		expect(page.keyboard.up).toHaveBeenCalledWith("Control");

		await bridge.dispatchInput({ kind: "key", text: "pasted p@ss word" });
		expect(page.keyboard.type).toHaveBeenCalledWith("pasted p@ss word");
	});

	it("caps activity history at 200 items and redacts sensitive vault tool arguments", () => {
		const bridge = ProjectorBridge.getInstance();
		let listener: ((event: any) => void) | undefined;
		bridge.bindSession({
			subscribe(cb: (event: any) => void) {
				listener = cb;
				return () => {};
			},
		} as any);

		listener?.({
			type: "tool_execution_start",
			toolCallId: "tc-vault",
			toolName: "vault",
			args: { action: "request_secret", env_var: "STRIPE_API_KEY", password: "leaked" },
		});

		for (let i = 0; i < 205; i++) {
			listener?.({
				type: "tool_execution_end",
				toolCallId: `tc-${i}`,
				toolName: "read",
				isError: false,
			});
		}

		const activity = bridge.getActivity();
		expect(activity).toHaveLength(200);
		expect(JSON.stringify(activity)).not.toContain("leaked");
	});
});
