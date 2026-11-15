import { describe, expect, it } from "bun:test";
import {
	resolveAgentDesktopBinary,
	normalizeRole,
	compactAccessibilityTree,
	formatTreeMarkdown,
} from "../src/desktop/accessibility-bridge";

describe("Accessibility Bridge Module", () => {
	it("resolves the bundled or system agent-desktop binary", () => {
		const binary = resolveAgentDesktopBinary();
		expect(binary).not.toBeNull();
		expect(typeof binary).toBe("string");
	});

	it("normalizes common role aliases to canonical names", () => {
		expect(normalizeRole("btn")).toBe("button");
		expect(normalizeRole("entry")).toBe("textfield");
		expect(normalizeRole("chk")).toBe("checkbox");
		expect(normalizeRole("win")).toBe("window");
		expect(normalizeRole("slider")).toBe("slider");
	});

	it("prunes empty intermediate container wrappers in compactAccessibilityTree", () => {
		const rawTree = {
			role: "window",
			name: "App Window",
			ref_id: "@s1:e1",
			children: [
				{
					role: "panel", // anonymous wrapper
					children: [
						{
							role: "button",
							name: "Submit",
							ref_id: "@s1:e2",
						},
					],
				},
			],
		};

		const compacted = compactAccessibilityTree(rawTree);
		expect(compacted.role).toBe("window");
		expect(compacted.children.length).toBe(1);
		expect(compacted.children[0].ref_id).toBe("@s1:e2");
	});

	it("formats an accessibility tree into markdown", () => {
		const tree = {
			role: "window",
			name: "Main",
			ref_id: "@s1:e1",
			children: [
				{
					role: "button",
					name: "Save",
					ref_id: "@s1:e2",
					states: ["enabled", "focusable"],
				},
			],
		};

		const md = formatTreeMarkdown(tree);
		expect(md).toContain('**[@s1:e1]** `window` "Main"');
		expect(md).toContain('**[@s1:e2]** `button` "Save"');
	});
});
