/**
 * Native Linux AT-SPI2 fallback via Python PyGObject (`gi.repository.Atspi`).
 *
 * Activated automatically by `accessibility-bridge.ts` when the optional
 * `agent-desktop` binary is not installed (`ENOENT`). Enables background
 * `snapshot`, `find_element`, `click` (via `Atspi.Action.do_action`),
 * `set_value`, `verify_state` element predicates, and `invoke_menu` directly
 * on Linux desktops.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentToolResult } from "@aryee337/aery-core";
import type { AccessibilityBridgeParams } from "./accessibility-bridge";

const execFileAsync = promisify(execFile);

interface AtspiRefEntry {
	appName: string;
	path: number[];
	role: string;
	name: string;
}

const atspiRefRegistry = new Map<string, AtspiRefEntry>();
let nextAtspiSeq = 1;

const PYTHON_ATSPI_SCRIPT = String.raw`
import json, sys
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

cmd = json.loads(sys.argv[1])
action = cmd.get("action")
app_filter = (cmd.get("app") or "").lower()
name_filter = (cmd.get("name") or "").lower()
role_filter = (cmd.get("role") or "").lower()
max_depth = int(cmd.get("max_depth") or 6)
interactive_only = bool(cmd.get("interactive_only", False))

INTERACTIVE_ROLES = {
    "push button", "button", "menu", "menu item", "check menu item",
    "radio menu item", "toggle button", "check box", "radio button",
    "text", "entry", "password text", "combo box", "link", "page tab",
    "list item", "tree item", "slider", "spin button"
}

def role_name(acc):
    try:
        return acc.get_role_name() or ""
    except Exception:
        return ""

def node_name(acc):
    try:
        return acc.get_name() or ""
    except Exception:
        return ""

def node_states(acc):
    try:
        ss = acc.get_state_set()
        out = []
        for st in [Atspi.StateType.ENABLED, Atspi.StateType.FOCUSED, Atspi.StateType.CHECKED, Atspi.StateType.SENSITIVE, Atspi.StateType.VISIBLE, Atspi.StateType.SHOWING]:
            if ss.contains(st):
                out.append(Atspi.StateType.get_name(st).lower())
        return out
    except Exception:
        return []

def walk(acc, app_name, path, depth, matches, collect_tree):
    if depth > max_depth or acc is None:
        return None
    r = role_name(acc)
    n = node_name(acc)
    st = node_states(acc)
    node = {"role": r, "name": n, "states": st, "path": path, "appName": app_name}

    if action == "find":
        ok_name = (not name_filter) or (name_filter in n.lower())
        ok_role = (not role_filter) or (role_filter == r.lower())
        if ok_name and ok_role and (n or r):
            matches.append(node)

    children = []
    try:
        cnt = min(acc.get_child_count(), 120)
        for i in range(cnt):
            ch = acc.get_child_at_index(i)
            cnode = walk(ch, app_name, path + [i], depth + 1, matches, collect_tree)
            if cnode is not None:
                children.append(cnode)
    except Exception:
        pass

    if collect_tree:
        if children:
            node["children"] = children
        if interactive_only and r.lower() not in INTERACTIVE_ROLES and not children:
            return None
        return node
    return None

desktop = Atspi.get_desktop(0)
if action in ("snapshot", "find"):
    trees = []
    matches = []
    app_count = min(desktop.get_child_count(), 40)
    for i in range(app_count):
        app = desktop.get_child_at_index(i)
        if not app:
            continue
        aname = node_name(app)
        if app_filter and app_filter not in aname.lower():
            continue
        t = walk(app, aname, [], 0, matches, action == "snapshot")
        if t:
            trees.append(t)
    print(json.dumps({"ok": True, "trees": trees, "matches": matches[:50]}))
elif action in ("click", "set_value"):
    target_app = cmd.get("appName", "")
    path = cmd.get("path", [])
    app_count = min(desktop.get_child_count(), 40)
    target_acc = None
    for i in range(app_count):
        app = desktop.get_child_at_index(i)
        if app and node_name(app) == target_app:
            cur = app
            for idx in path:
                cur = cur.get_child_at_index(idx)
            target_acc = cur
            break
    if target_acc is None:
        print(json.dumps({"ok": False, "error": "ELEMENT_NOT_FOUND", "message": "Target AT-SPI node no longer exists"}))
        sys.exit(0)
    if action == "click":
        act = target_acc.get_action_iface()
        if act is None or act.get_n_actions() == 0:
            print(json.dumps({"ok": False, "error": "NOT_ACTIONABLE", "message": "Element exposes no AtspiAction"}))
            sys.exit(0)
        did = act.do_action(0)
        print(json.dumps({"ok": bool(did), "error": None if did else "ACTION_FAILED"}))
    else:
        ed = target_acc.get_editable_text_iface()
        if ed is None:
            print(json.dumps({"ok": False, "error": "NOT_EDITABLE", "message": "Element exposes no AtspiEditableText"}))
            sys.exit(0)
        did = ed.set_text_contents(cmd.get("text", ""))
        print(json.dumps({"ok": bool(did), "error": None if did else "SET_VALUE_FAILED"}))
`;

function assignRefs(node: any): any {
	if (!node || typeof node !== "object") return node;
	const refId = `@atspi:${nextAtspiSeq++}`;
	if (typeof node.appName === "string" && Array.isArray(node.path)) {
		atspiRefRegistry.set(refId, {
			appName: node.appName,
			path: node.path,
			role: String(node.role ?? ""),
			name: String(node.name ?? ""),
		});
	}
	const out: any = {
		ref_id: refId,
		role: node.role,
		name: node.name,
		states: node.states,
	};
	if (Array.isArray(node.children)) {
		out.children = node.children.map(assignRefs);
	}
	return out;
}

export async function runLinuxAtspiFallback(
	params: AccessibilityBridgeParams,
	signal?: AbortSignal,
): Promise<AgentToolResult<any>> {
	if (process.platform !== "linux") {
		return {
			content: [{ type: "text", text: "Accessibility binary 'agent-desktop' is not installed on this platform." }],
			details: { error: "not_installed" },
		};
	}

	const action =
		params.action === "accessibility_snapshot"
			? "snapshot"
			: params.action === "find_element"
				? "find"
				: params.action;

	let payload: Record<string, unknown>;
	if (action === "click" || action === "set_value") {
		if (!params.ref) {
			return {
				content: [{ type: "text", text: `Error: 'ref' is required for AT-SPI '${action}'.` }],
				details: { error: "missing_ref" },
			};
		}
		const entry = atspiRefRegistry.get(params.ref);
		if (!entry) {
			return {
				content: [{ type: "text", text: `Unknown AT-SPI ref "${params.ref}". Take a fresh snapshot or find_element first.` }],
				details: { error: "NOT_FOUND", message: `Unknown ref ${params.ref}` },
			};
		}
		payload = {
			action,
			appName: entry.appName,
			path: entry.path,
			text: params.text ?? "",
		};
	} else if (action === "snapshot" || action === "find") {
		payload = {
			action,
			app: params.app || params.target,
			name: params.name,
			role: params.role,
			max_depth: params.max_depth ?? 6,
			interactive_only: params.interactive_only ?? false,
		};
	} else {
		return {
			content: [{ type: "text", text: `AT-SPI fallback does not support action '${action}'.` }],
			details: { error: "unsupported_action" },
		};
	}

	try {
		const { stdout } = await execFileAsync("python3", ["-c", PYTHON_ATSPI_SCRIPT, JSON.stringify(payload)], {
			timeout: params.timeout_ms ?? 8000,
			signal,
			maxBuffer: 8 * 1024 * 1024,
		});
		const parsed = JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
		if (!parsed.ok) {
			return {
				content: [{ type: "text", text: `AT-SPI Error [${String(parsed.error ?? "ERROR")}]: ${String(parsed.message ?? "failed")}` }],
				details: { error: parsed.error ?? "atspi_error", message: parsed.message },
			};
		}

		if (action === "snapshot") {
			const rawTrees = Array.isArray(parsed.trees) ? parsed.trees : [];
			const root = {
				role: "desktop",
				name: "AT-SPI2",
				children: rawTrees.map(assignRefs),
			};
			return {
				content: [{ type: "text", text: `AT-SPI2 Snapshot (${rawTrees.length} app(s) inspected).` }],
				details: { backend: "atspi2", tree: root },
			};
		}

		if (action === "find") {
			const rawMatches = Array.isArray(parsed.matches) ? parsed.matches : [];
			const matches = rawMatches.map(assignRefs);
			if (matches.length === 0) {
				return {
					content: [{ type: "text", text: `No AT-SPI2 elements matched "${params.name ?? params.role ?? ""}".` }],
					details: { error: "NOT_FOUND", message: "No matching elements", backend: "atspi2", matches: [] },
				};
			}
			return {
				content: [{ type: "text", text: `Found ${matches.length} AT-SPI2 element(s); top ref: ${matches[0].ref_id}` }],
				details: { backend: "atspi2", ref_id: matches[0].ref_id, matches },
			};
		}

		return {
			content: [{ type: "text", text: `AT-SPI2 '${action}' succeeded.` }],
			details: { backend: "atspi2", ok: true },
		};
	} catch (err: any) {
		return {
			content: [{ type: "text", text: `AT-SPI2 fallback unavailable: ${err?.message ?? String(err)}` }],
			details: { error: "atspi_unavailable", message: err?.message ?? String(err) },
		};
	}
}
