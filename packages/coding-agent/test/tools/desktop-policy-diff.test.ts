import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
	DesktopAppPolicyStore,
	diffAccessibilityTrees,
	formatAccessibilityDiffMarkdown,
} from "../../src/tools/desktop-policy";
import { DesktopAccessibilityTool } from "../../src/tools/desktop-accessibility";

describe("desktop AX diff and per-app consent policy", () => {
	const tmpDirs: string[] = [];

	afterEach(() => {
		for (const dir of tmpDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("diffAccessibilityTrees detects added, removed, and changed UI nodes", () => {
		const prev = {
			role: "window",
			name: "Settings",
			children: [
				{ role: "button", name: "Save", ref_id: "@s1:e1" },
				{ role: "textfield", name: "Username", value: "alice", ref_id: "@s1:e2" },
				{ role: "checkbox", name: "Auto-sync", checked: false, ref_id: "@s1:e3" },
				{ role: "button", name: "Old Reset", ref_id: "@s1:e4" },
			],
		};
		const next = {
			role: "window",
			name: "Settings",
			children: [
				{ role: "button", name: "Save", ref_id: "@s2:e1" },
				{ role: "textfield", name: "Username", value: "alice_dev", focused: true, ref_id: "@s2:e2" },
				{ role: "checkbox", name: "Auto-sync", checked: false, ref_id: "@s2:e3" },
				{ role: "label", name: "Saved!", ref_id: "@s2:e5" },
			],
		};

		const diff = diffAccessibilityTrees(prev, next);
		expect(diff.added.map(n => n.name)).toEqual(["Saved!"]);
		expect(diff.removed.map(n => n.name)).toEqual(["Old Reset"]);
		expect(diff.changed.map(c => c.name)).toEqual(["Username"]);
		expect(diff.changed[0]?.before.value).toBe("alice");
		expect(diff.changed[0]?.after.value).toBe("alice_dev");
		expect(diff.unchangedCount).toBe(3);

		const md = formatAccessibilityDiffMarkdown(diff, { app: "Settings", snapshotId: "s2" });
		expect(md).toContain("+1 added, -1 removed, ~1 changed");
		expect(md).toContain('"Saved!"');
		expect(md).toContain('"Old Reset"');
	});

	test("DesktopAppPolicyStore enforces sensitive/dev defaults and persists overrides", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-policy-test-"));
		tmpDirs.push(tmpDir);
		const policyFile = path.join(tmpDir, "desktop-app-policy.json");

		const store = new DesktopAppPolicyStore(policyFile);
		expect(store.getPolicy("1Password")).toEqual({
			app: "1password",
			decision: "ask",
			source: "sensitive_default",
		});
		expect(store.getPolicy("kitty")).toEqual({
			app: "kitty",
			decision: "allow",
			source: "dev_default",
		});

		// Read-only allowed even on sensitive app, mutation blocked without interactive approval
		const snapSens = await store.checkAction("bitwarden", "snapshot");
		expect(snapSens.allowed).toBe(true);
		const clickSens = await store.checkAction("bitwarden", "click");
		expect(clickSens.allowed).toBe(false);
		expect(clickSens.decision).toBe("ask");

		// Persist explicit deny -> blocks even read-only actions across reload
		store.setPolicy("Slack", "deny");
		const reloaded = new DesktopAppPolicyStore(policyFile);
		expect(reloaded.getPolicy("slack")).toEqual({
			app: "slack",
			decision: "deny",
			source: "override",
		});
		const deniedSnap = await reloaded.checkAction("slack", "snapshot");
		expect(deniedSnap.allowed).toBe(false);
		expect(deniedSnap.decision).toBe("deny");

		// Interactive UI 'Always allow' persists override
		const approved = await reloaded.checkAction("bitwarden", "click", {
			ui: {
				select: async (_prompt: string, options: string[]) => options.find(o => o.startsWith("Always allow")),
			},
		});
		expect(approved.allowed).toBe(true);
		expect(reloaded.getPolicy("bitwarden").decision).toBe("allow");
	});

	test("DesktopAccessibilityTool manages app_policy and enforces deny before execution", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-ax-tool-test-"));
		tmpDirs.push(tmpDir);
		const policyFile = path.join(tmpDir, "desktop-app-policy.json");
		const tool = new DesktopAccessibilityTool(undefined, policyFile);

		const setRes = await tool.execute("c1", {
			action: "app_policy",
			app: "SecretApp",
			policy_action: "set",
			policy_decision: "deny",
		});
		expect(setRes.isError).toBe(false);
		expect((setRes.content[0] as { text: string }).text).toContain('"decision": "deny"');

		const listRes = await tool.execute("c2", {
			action: "app_policy",
			policy_action: "list",
		});
		expect((listRes.content[0] as { text: string }).text).toContain("secretapp");

		const blockedClick = await tool.execute("c3", {
			action: "click",
			app: "SecretApp",
			ref: "@s1:e1",
		});
		expect(blockedClick.isError).toBe(true);
		expect((blockedClick.content[0] as { text: string }).text).toMatch(/denied for app "secretapp"/i);

		const removeRes = await tool.execute("c4", {
			action: "app_policy",
			app: "SecretApp",
			policy_action: "remove",
		});
		expect((removeRes.content[0] as { text: string }).text).toContain('"removed": true');
	});
});
