import { beforeEach, describe, expect, it, vi } from "bun:test";
import { extractJpegFrames, mapBrowserKeyToX11, ProjectorBridge } from "../projector-bridge";
import { renderProjectorHtml } from "../projector-ui";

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
		close: vi.fn(async () => {}),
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

	it("extracts back-to-back and split JPEG frames cleanly from MJPEG byte streams", () => {
		const f1 = Buffer.from([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]);
		const f2 = Buffer.from([0xff, 0xd8, 0x33, 0x44, 0x55, 0xff, 0xd9]);
		const garbage = Buffer.from([0x00, 0x01, 0x02]);
		const partialHead = Buffer.from([0xff, 0xd8, 0xaa, 0xbb]);
		const partialTail = Buffer.from([0xcc, 0xff, 0xd9]);

		const pass1 = extractJpegFrames(Buffer.concat([garbage, f1, f2, partialHead]));
		expect(pass1.frames).toEqual([f1, f2]);
		expect(pass1.remainder).toEqual(partialHead);

		const pass2 = extractJpegFrames(Buffer.concat([pass1.remainder, partialTail]));
		expect(pass2.frames).toEqual([Buffer.concat([partialHead, partialTail])]);
		expect(pass2.remainder.length).toBe(0);
	});

	it("translates browser keys and modifiers into X11 xdotool chords", () => {
		expect(mapBrowserKeyToX11("Enter")).toBe("Return");
		expect(mapBrowserKeyToX11("Backspace")).toBe("BackSpace");
		expect(mapBrowserKeyToX11("ArrowUp")).toBe("Up");
		expect(mapBrowserKeyToX11(" ")).toBe("space");
		expect(mapBrowserKeyToX11("c", ["Control"])).toBe("ctrl+c");
		expect(mapBrowserKeyToX11("T", ["Control", "Shift"])).toBe("ctrl+shift+t");
		expect(mapBrowserKeyToX11("F5")).toBe("F5");
	});

	it("registers and lists Xvfb desktop sources alongside browser sources", () => {
		const bridge = ProjectorBridge.getInstance();
		bridge.registerXvfbDisplay("xvfb:99", "Desktop: qgis (:99)", {
			display: ":99",
			width: 1600,
			height: 900,
			select: true,
		});
		expect(bridge.listPages()).toEqual([
			{
				id: "xvfb:99",
				label: "Desktop: qgis (:99)",
				url: "xvfb://:99 (1600x900)",
				title: "Desktop: qgis (:99)",
			},
		]);
		expect(bridge.getPagesState().selectedPageId).toBe("xvfb:99");
		bridge.unregisterXvfbDisplay("xvfb:99");
		expect(bridge.listPages()).toHaveLength(0);
	});

	it("closes tabs via closePage (calling onClose or page.close) and switches to next remaining tab", async () => {
		const bridge = ProjectorBridge.getInstance();
		const page1 = createMockPage("https://one.example.com", "One");
		const page2 = createMockPage("https://two.example.com", "Two");
		const onClose1 = vi.fn(async () => {});

		bridge.registerPage("browser:one", "Browser (one)", page1 as any, onClose1);
		bridge.registerPage("browser:two", "Browser (two)", page2 as any);
		expect(bridge.getPagesState().selectedPageId).toBe("browser:one");

		const closed1 = await bridge.closePage("browser:one");
		expect(closed1).toBe(true);
		expect(onClose1).toHaveBeenCalledTimes(1);
		expect(page1.close).not.toHaveBeenCalled();
		expect(bridge.listPages().map(p => p.id)).toEqual(["browser:two"]);
		expect(bridge.getPagesState().selectedPageId).toBe("browser:two");

		const closed2 = await bridge.closePage("browser:two");
		expect(closed2).toBe(true);
		expect(page2.close).toHaveBeenCalledTimes(1);
		expect(bridge.listPages()).toHaveLength(0);
		expect(bridge.getPagesState().selectedPageId).toBeNull();

		expect(await bridge.closePage("nonexistent")).toBe(false);

		const html = renderProjectorHtml();
		expect(html).toContain('id="page-select"');
		expect(html).not.toContain('id="page-tab-bar"');
		expect(html).toContain("session-tab-close");
		expect(html).toContain('id="stage-max-btn"');
		expect(html).toContain('id="stage-close-btn"');
		expect(html).toContain('id="split-btn"');
		expect(html).toContain('id="split-grid"');
		expect(html).toContain("close_page");
	});
});
