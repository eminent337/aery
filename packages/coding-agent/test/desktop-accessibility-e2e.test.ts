import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DesktopControlTool } from "../src/tools/desktop-control";

describe("Desktop Accessibility End-to-End Execution Verification", () => {
	const tempDir = path.join(os.tmpdir(), `agent-desktop-mock-${Date.now()}`);
	const mockBinary = path.join(tempDir, "mock-agent-desktop");
	let originalEnv: string | undefined;

	beforeAll(() => {
		fs.mkdirSync(tempDir, { recursive: true });
		originalEnv = process.env.AGENT_DESKTOP_PATH;

		// Mock script that returns valid agent-desktop protocol JSON envelopes
		const scriptContent = `#!/usr/bin/env node
const args = process.argv.slice(2);
const cmd = args[0];

if (cmd === "status") {
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "status",
    data: {
      platform: "linux",
      permissions: { accessibility: { state: "granted" } },
      snapshot_id: "s99mock",
    }
  }));
  process.exit(0);
}

if (cmd === "snapshot") {
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "snapshot",
    data: {
      snapshot_id: "s99mock",
      tree: {
        role: "window",
        name: "Test App",
        ref_id: "@s99mock:e1",
        children: [
          {
            role: "textfield",
            name: "Search Input",
            ref_id: "@s99mock:e2",
            value: ""
          },
          {
            role: "button",
            name: "Submit",
            ref_id: "@s99mock:e3",
            states: ["enabled", "focusable"]
          },
          {
            role: "checkbox",
            name: "Remember me",
            ref_id: "@s99mock:e4",
            states: ["enabled", "checked"]
          },
          {
            role: "combobox",
            name: "Language",
            ref_id: "@s99mock:e5",
            value: "English"
          }
        ]
      }
    }
  }));
  process.exit(0);
}

if (cmd === "click") {
  const ref = args[1];
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "click",
    data: { target: ref, activated: true, disposition: { delivery: "semantic", retry: "none" } }
  }));
  process.exit(0);
}

if (cmd === "type") {
  const ref = args[1];
  const text = args[2] || "";
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "type",
    data: { target: ref, textInserted: text, disposition: { delivery: "semantic", retry: "none" } }
  }));
  process.exit(0);
}

if (cmd === "set-value") {
  const ref = args[1];
  const val = args[2] || "";
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "set-value",
    data: { target: ref, value: val, disposition: { delivery: "semantic", retry: "none" } }
  }));
  process.exit(0);
}

if (cmd === "toggle") {
  const ref = args[1];
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "toggle",
    data: { target: ref, toggled: true, disposition: { delivery: "semantic", retry: "none" } }
  }));
  process.exit(0);
}

if (cmd === "select") {
  const ref = args[1];
  const text = args[2] || "";
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "select",
    data: { target: ref, selected: text, disposition: { delivery: "semantic", retry: "none" } }
  }));
  process.exit(0);
}

if (cmd === "find") {
  console.log(JSON.stringify({
    ok: true,
    version: "2.6",
    command: "find",
    data: {
      matches: [
        { role: "button", name: "Submit", ref_id: "@s99mock:e3" }
      ]
    }
  }));
  process.exit(0);
}

console.log(JSON.stringify({ ok: true, command: cmd, data: {} }));
`;

		fs.writeFileSync(mockBinary, scriptContent, { mode: 0o755 });
		process.env.AGENT_DESKTOP_PATH = mockBinary;
	});

	afterAll(() => {
		if (originalEnv !== undefined) {
			process.env.AGENT_DESKTOP_PATH = originalEnv;
		} else {
			delete process.env.AGENT_DESKTOP_PATH;
		}
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {}
	});

	const tool = new DesktopControlTool({
		cwd: "/tmp",
		supportsVision: () => true,
		dropLiveEyeImages: async () => 0,
	} as any);

	it("executes snapshot and renders markdown tree with qualified refs", async () => {
		const res = await tool.execute("t-snap", {
			action: "snapshot",
			compact: true,
		});

		expect(res).toBeDefined();
		expect(res.details?.snapshot_id).toBe("s99mock");
		expect(res.details?.tree).toBeDefined();

		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility Snapshot [s99mock]:");
		expect(text).toContain('**[@s99mock:e1]** `window` "Test App"');
		expect(text).toContain('**[@s99mock:e2]** `textfield` "Search Input"');
		expect(text).toContain('**[@s99mock:e3]** `button` "Submit"');
		expect(text).toContain('**[@s99mock:e4]** `checkbox` "Remember me"');
	});

	it("executes semantic ref click", async () => {
		const res = await tool.execute("t-click-ref", {
			action: "click",
			ref: "@s99mock:e3",
		});

		expect(res).toBeDefined();
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility action 'click' succeeded");
		expect(res.details?.activated).toBe(true);
	});

	it("executes semantic ref typing", async () => {
		const res = await tool.execute("t-type-ref", {
			action: "type",
			ref: "@s99mock:e2",
			text: "aery accessibility query",
		});

		expect(res).toBeDefined();
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility action 'type' succeeded");
		expect(res.details?.textInserted).toBe("aery accessibility query");
	});

	it("executes set_value action", async () => {
		const res = await tool.execute("t-set-val", {
			action: "set_value",
			ref: "@s99mock:e2",
			text: "new-token-value",
		});

		expect(res).toBeDefined();
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility action 'set_value' succeeded");
		expect(res.details?.value).toBe("new-token-value");
	});

	it("executes toggle action on checkbox", async () => {
		const res = await tool.execute("t-toggle", {
			action: "toggle",
			ref: "@s99mock:e4",
		});

		expect(res).toBeDefined();
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility action 'toggle' succeeded");
		expect(res.details?.toggled).toBe(true);
	});

	it("executes select action on combobox", async () => {
		const res = await tool.execute("t-select", {
			action: "select",
			ref: "@s99mock:e5",
			text: "Spanish",
		});

		expect(res).toBeDefined();
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Accessibility action 'select' succeeded");
		expect(res.details?.selected).toBe("Spanish");
	});

	it("executes find_element action", async () => {
		const res = await tool.execute("t-find", {
			action: "find_element",
			role: "button",
			name: "Submit",
		});

		expect(res).toBeDefined();
		expect(res.details?.matches).toBeDefined();
		expect(res.details.matches.length).toBe(1);
		expect(res.details.matches[0].ref_id).toBe("@s99mock:e3");
	});

	it("executes multi-action mixed batch with visual click + ref actions in 1 turn", async () => {
		const { rememberFrame } = await import("../src/tools/desktop-control");
		await rememberFrame(undefined, undefined, "", "", { raw: [1920, 1080], scaled: [1000, 1000] });
		const res = await tool.execute("t-batch-all", {
			action: "batch",
			actions: [
				{ action: "move", x: 500, y: 500 },
				{ action: "wait", wait_ms: 10 },
				{ action: "click", ref: "@s99mock:e3" },
				{ action: "type", ref: "@s99mock:e2", text: "hello world" },
				{ action: "toggle", ref: "@s99mock:e4" },
			],
		});

		expect(res).toBeDefined();
		expect(res.details?.batch?.ok).toBe(true);
		expect(res.details?.batch?.stepsCompleted).toBe(5);
		expect(res.details?.batch?.stepsTotal).toBe(5);
		const text = res.content?.[0]?.type === "text" ? res.content[0].text : "";
		expect(text).toContain("Batch execution succeeded: 5/5 steps completed.");
	});
});
