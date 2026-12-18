import { beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import { createThinkingStepsExtension } from "../src/extensions/thinking-steps";
import { initTheme, theme } from "../src/modes/theme/theme";

beforeAll(async () => {
	await Settings.init();
	await initTheme();
});

describe("thinking-steps extension", () => {
	it("defaults to off so visible thinking text is not duplicated, while keeping /thinking-steps toggle working", async () => {
		let renderer: ((ctx: any, t: any) => any) | undefined;
		let commandHandler: ((args?: string, ctx?: any) => Promise<any>) | undefined;

		const fakeApi = {
			registerAssistantThinkingRenderer(fn: any) {
				renderer = fn;
			},
			registerCommand(_name: string, def: any) {
				commandHandler = def.handler;
			},
		};

		createThinkingStepsExtension()(fakeApi as any);
		expect(renderer).toBeDefined();
		expect(commandHandler).toBeDefined();

		const sampleCtx = { text: "Real empirical data across hundreds of interferograms." };
		// Default is off -> no duplicate 💭 summary
		expect(renderer!(sampleCtx, theme)).toBeUndefined();

		// Toggle on -> collapsed
		await commandHandler!("collapsed", { ui: { notify() {} } });
		const comp = renderer!(sampleCtx, theme);
		expect(comp).toBeDefined();
		expect(comp.render(80).join("\n")).toContain("Real empirical data");

		// Toggle off again -> undefined
		await commandHandler!("off", { ui: { notify() {} } });
		expect(renderer!(sampleCtx, theme)).toBeUndefined();
	});
});
