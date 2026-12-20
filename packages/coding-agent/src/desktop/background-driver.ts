/**
 * Native Linux ComputerBackgroundDriver (AT-SPI2 + Hyprland grim + X11 background).
 *
 * Direct architectural port of Google Antigravity Desktop v2.40.0's Layer 3
 * `ComputerBackgroundDriver` + `macComputerDriver.js` error/fallback contracts,
 * implemented natively for Linux (where AGY v2.40.0 does not run at all!):
 * - Attaches to running apps without focusing or activating them.
 * - Reads accessibility trees with epoch-scoped refs (`s<epoch>:e<N>`) and
 *   compact `AxBaselineStore` diffs.
 * - Presses buttons, edits fields, selects items, invokes menus, types text,
 *   and captures obscured/background windows with ZERO mouse movement and ZERO
 *   keyboard focus steal so the user keeps working uninterrupted.
 */

import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
	AxBaselineStore,
	MAX_AX_SNAPSHOT_BYTES,
	truncateSnapshot,
} from "./ax-diff";
import { probePngDimensions, resizePngBuffer } from "../tools/screen-buffer";

const execFileAsync = promisify(execFile);

export const MAX_AX_TYPE_RUNES = 1500;
export const MIN_MENU_PATH_ITEMS = 2;
export const MAX_MENU_PATH_ITEMS = 8;
export const MAX_MENU_ITEM_BYTES = 128;
export const MAX_SNAPSHOT_EPOCHS_PER_APP = 8;
export const DEFAULT_LONG_EDGE_PX = 1440;
export const MIN_LONG_EDGE_PX = 256;
export const MAX_LONG_EDGE_PX = 2048;

export type BackgroundErrorCode =
	| "STALE_REF"
	| "ELEMENT_NOT_FOUND"
	| "AX_ACTION_FAILED"
	| "ACTION_NOT_SUPPORTED"
	| "VALUE_NOT_APPLIED"
	| "NO_AX_ACTION"
	| "SELECTION_UNCHANGED"
	| "NO_WINDOW"
	| "WINDOW_NOT_FOUND"
	| "WINDOW_GEOMETRY_CHANGED"
	| "HOVER_OCCLUDED"
	| "SECURE_FIELD_REFUSED"
	| "APP_POLICY_DENIED"
	| "EMERGENCY_STOP"
	| "USER_TAKEOVER"
	| "INVALID_ARGUMENT";

export type BackgroundFallback = "NONE" | "RESNAPSHOT" | "FOREGROUND_STEP" | "ASK_USER";

/**
 * Positive allowlist of pre-post errors where a caller MAY safely fall back to
 * foreground HID input. NEVER includes SECURE_FIELD_REFUSED, APP_POLICY_DENIED,
 * EMERGENCY_STOP, or USER_TAKEOVER.
 */
export const BG_POINTER_FALLBACK_REASONS = new Set<string>([
	"NO_AX_ACTION",
	"ACTION_NOT_SUPPORTED",
	"NO_WINDOW",
	"WINDOW_NOT_FOUND",
	"HOVER_OCCLUDED",
	"ELEMENT_NOT_FOUND",
	"STALE_REF",
]);

export function canFallbackToForeground(code: string): boolean {
	return BG_POINTER_FALLBACK_REASONS.has(code);
}

export class BackgroundDriverError extends Error {
	readonly code: BackgroundErrorCode;
	readonly fallback: BackgroundFallback;
	readonly appId?: string;
	constructor(
		code: BackgroundErrorCode,
		message: string,
		opts: { fallback?: BackgroundFallback; appId?: string } = {},
	) {
		super(`${code}: ${message}`);
		this.name = "BackgroundDriverError";
		this.code = code;
		this.fallback = opts.fallback ?? (canFallbackToForeground(code) ? "FOREGROUND_STEP" : "NONE");
		this.appId = opts.appId;
	}
}

export interface BoundAppInfo {
	appName: string;
	windowId: string;
	title?: string;
	class?: string;
	address?: string;
	pid?: number;
	x11WindowId?: string;
	bounds?: { x: number; y: number; width: number; height: number };
	supportsAtspi: boolean;
	supportsX11Bg: boolean;
}

export interface AxSnapshotResult {
	snapshotId: string;
	appName: string;
	windowId: string;
	text: string;
	truncated: boolean;
	isDiff: boolean;
	opsCount: number;
	elementCount: number;
	fallbackReason?: string;
}

export interface WindowScreenshotResult {
	base64Png: string;
	mimeType: "image/png";
	widthPoints: number;
	heightPoints: number;
	scaleFactor: number;
	windowId: string;
	appName: string;
	captureMethod: "x11_import" | "hyprland_grim";
}

interface StoredRefEntry {
	appName: string;
	path: number[];
	role: string;
	name: string;
	idKey: string;
}

interface StoredEpoch {
	epoch: number;
	appName: string;
	refs: Map<string, StoredRefEntry>;
	idKeyToRef: Map<string, string>;
}

const utf8 = new TextEncoder();

/** Validates `menuPath` (2..8 non-empty trimmed items, <= 128 UTF-8 bytes, no control chars). */
export function normalizeMenuPath(menuPath: string[]): { path: string[] } | { error: string } {
	if (!Array.isArray(menuPath) || menuPath.length < MIN_MENU_PATH_ITEMS || menuPath.length > MAX_MENU_PATH_ITEMS) {
		return { error: `ax_menu menu_path must contain ${MIN_MENU_PATH_ITEMS}..${MAX_MENU_PATH_ITEMS} items` };
	}
	const path: string[] = [];
	for (let i = 0; i < menuPath.length; i++) {
		const raw = menuPath[i];
		if (typeof raw !== "string") return { error: `ax_menu menu_path[${i}] must be a string` };
		for (let j = 0; j < raw.length; j++) {
			const cu = raw.charCodeAt(j);
			if (cu < 0x20 || cu === 0x7f) {
				return { error: `ax_menu menu_path[${i}] must not contain NUL or control characters` };
			}
		}
		const trimmed = raw.trim();
		if (!trimmed) return { error: `ax_menu menu_path[${i}] must be non-empty` };
		if (utf8.encode(trimmed).length > MAX_MENU_ITEM_BYTES) {
			return { error: `ax_menu menu_path[${i}] exceeds ${MAX_MENU_ITEM_BYTES} UTF-8 bytes` };
		}
		path.push(trimmed);
	}
	return { path };
}

/** Validates `text` for background `ax_type` (1..1500 valid Unicode scalars, no control chars). */
export function validateAxTypeText(text: string): string | undefined {
	if (!text) return "ax_type requires non-empty text";
	let count = 0;
	for (const ch of text) {
		count++;
		if (count > MAX_AX_TYPE_RUNES) {
			return `ax_type text exceeds ${MAX_AX_TYPE_RUNES} characters`;
		}
		const cp = ch.codePointAt(0);
		if (cp === undefined || (cp >= 0xd800 && cp <= 0xdfff)) {
			return "ax_type text must contain valid Unicode scalars";
		}
		if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
			return "ax_type text must not contain control characters (use ax_key for Return, Tab, or Escape)";
		}
	}
	return undefined;
}

const PYTHON_BG_ATSPI = String.raw`
import json, sys, time, warnings
warnings.filterwarnings("ignore")
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

INTERACTIVE_ROLES = {
    "push button", "button", "menu", "menu item", "check menu item",
    "radio menu item", "toggle button", "check box", "radio button",
    "text", "entry", "password text", "combo box", "link", "page tab",
    "list item", "tree item", "slider", "spin button", "tab", "switch",
    "document web", "search box",
}
SKIP_EMPTY_ROLES = {"panel", "filler", "section", "grouping", "unknown", "scroll pane", "viewport", "layered pane"}

def role_of(acc):
    try: return (acc.get_role_name() or "").strip()
    except Exception: return ""

def name_of(acc):
    try: return (acc.get_name() or "").strip().replace("\n", " ").replace("\r", " ")[:120]
    except Exception: return ""

def is_password(role):
    return "password" in role.lower()

def value_of(acc, role):
    if is_password(role):
        return "[REDACTED:PASSWORD]"
    try:
        t = acc.get_text_iface()
        if t is not None:
            try:
                txt = t.get_text(0, -1)
            except Exception:
                cnt = min(t.get_character_count(), 256)
                txt = t.get_text(0, cnt) if cnt > 0 else ""
            if txt:
                return txt.replace("\n", " ").replace("\r", " ")[:256]
    except Exception:
        pass
    try:
        v = acc.get_value_iface()
        if v is not None:
            return str(v.get_current_value())
    except Exception:
        pass
    return ""

def states_of(acc):
    out = []
    try:
        ss = acc.get_state_set()
        for label, st in (
            ("focused", Atspi.StateType.FOCUSED),
            ("checked", Atspi.StateType.CHECKED),
            ("selected", Atspi.StateType.SELECTED),
            ("disabled", Atspi.StateType.ENABLED),
            ("editable", Atspi.StateType.EDITABLE),
            ("expanded", Atspi.StateType.EXPANDED),
        ):
            has = ss.contains(st)
            if label == "disabled":
                if not has:
                    out.append("disabled")
            elif has:
                out.append(label)
    except Exception:
        pass
    return out

def actions_of(acc):
    try:
        ai = acc.get_action_iface()
        if ai is None:
            return []
        n = min(ai.get_n_actions(), 5)
        return [ai.get_action_name(i) or f"act{i}" for i in range(n)]
    except Exception:
        return []

def bounds_of(acc):
    try:
        ci = acc.get_component_iface()
        if ci is None:
            return None
        r = ci.get_extents(Atspi.CoordType.WINDOW)
        if r.width > 0 and r.height > 0:
            return [int(r.x), int(r.y), int(r.width), int(r.height)]
    except Exception:
        pass
    return None

def find_app(desktop, q):
    n = min(desktop.get_child_count(), 60)
    apps = []
    for i in range(n):
        try:
            a = desktop.get_child_at_index(i)
            if a is None:
                continue
            an = name_of(a)
            if an:
                apps.append((an, a))
        except Exception:
            continue
    if not q:
        return apps[0] if apps else (None, None)
    for an, a in apps:
        if an.lower() == q:
            return (an, a)
    for an, a in apps:
        if q in an.lower() or an.lower() in q:
            return (an, a)
    toks = [t for t in q.replace("-", " ").replace("_", " ").split() if t]
    for an, a in apps:
        al = an.lower()
        if toks and any(t in al for t in toks):
            return (an, a)
    return (None, None)

def resolve_path(desktop, app_name, path):
    an, app = find_app(desktop, app_name.lower())
    if app is None:
        return None
    cur = app
    for idx in path:
        try:
            cur = cur.get_child_at_index(int(idx))
            if cur is None:
                return None
        except Exception:
            return None
    return cur

desktop = Atspi.get_desktop(0)

def handle_request(cmd):
    op = cmd.get("op")
    app_filter = (cmd.get("app") or "").lower().strip()
    max_depth = int(cmd.get("max_depth") or 8)
    max_nodes = int(cmd.get("max_nodes") or 380)
    interactive_only = bool(cmd.get("interactive_only", False))
    include_menubar = bool(cmd.get("include_menubar", False))

    if op == "ping":
        return {"ok": True}

    if op == "list_apps":
        names = []
        for i in range(min(desktop.get_child_count(), 60)):
            try:
                a = desktop.get_child_at_index(i)
                an = name_of(a) if a else ""
                if an:
                    pid = 0
                    try: pid = int(a.get_process_id())
                    except Exception: pass
                    names.append({"name": an, "pid": pid})
            except Exception:
                continue
        return {"ok": True, "apps": names}

    if op == "snapshot":
        an, app = find_app(desktop, app_filter)
        if app is None:
            return {"ok": False, "code": "NO_WINDOW", "message": f"No AT-SPI2 app matched '{app_filter}'"}
        lines = []
        def walk(acc, path, depth, visual_indent):
            if acc is None or depth > max_depth or len(lines) >= max_nodes:
                return
            r = role_of(acc)
            rl = r.lower()
            if not include_menubar and rl == "menu bar" and depth > 0:
                return
            n = name_of(acc)
            st = states_of(acc)
            acts = actions_of(acc)
            val = value_of(acc, r)
            is_inter = rl in INTERACTIVE_ROLES or bool(acts)
            skip_self = (
                (interactive_only and not is_inter)
                or (rl in SKIP_EMPTY_ROLES and not n and not val and not acts and depth > 0)
            )
            next_indent = visual_indent
            if not skip_self:
                parts = [r or "node"]
                if n:
                    parts.append(f'"{n}"')
                if val and val != n:
                    parts.append(f'val="{val[:60]}"')
                if st:
                    parts.append(f'[{",".join(st)}]')
                b = bounds_of(acc)
                if b:
                    parts.append(f"@{b[0]},{b[1]},{b[2]}x{b[3]}")
                id_key = f"{an}|{'/'.join(str(p) for p in path)}|{rl}"
                lines.append({
                    "indent": visual_indent * 2,
                    "role": r,
                    "name": n,
                    "desc": " ".join(parts),
                    "path": path,
                    "idKey": id_key,
                })
                next_indent = visual_indent + 1
            try:
                cnt = min(acc.get_child_count(), 120)
                for i in range(cnt):
                    if len(lines) >= max_nodes:
                        break
                    ch = acc.get_child_at_index(i)
                    if ch is not None:
                        walk(ch, path + [i], depth + 1, next_indent)
            except Exception:
                pass
        walk(app, [], 0, 0)
        return {"ok": True, "appName": an, "lines": lines}

    if op == "press":
        acc = resolve_path(desktop, cmd["appName"], cmd["path"])
        if acc is None:
            return {"ok": False, "code": "STALE_REF", "message": "Element no longer exists in app tree"}
        r = role_of(acc)
        if is_password(r):
            return {"ok": False, "code": "SECURE_FIELD_REFUSED", "message": "Refused to act on password/secure field"}
        ai = acc.get_action_iface()
        if ai is None or ai.get_n_actions() == 0:
            return {"ok": False, "code": "NO_AX_ACTION", "message": f"Role '{r}' exposes no AtspiAction"}
        chosen = 0
        prefer = ("click", "press", "activate", "toggle", "open", "select")
        for i in range(ai.get_n_actions()):
            aname = (ai.get_action_name(i) or "").lower()
            if any(p in aname for p in prefer):
                chosen = i
                break
        ok = bool(ai.do_action(chosen))
        return {"ok": ok, "code": None if ok else "AX_ACTION_FAILED", "action": ai.get_action_name(chosen) or str(chosen)}

    if op == "set_value":
        acc = resolve_path(desktop, cmd["appName"], cmd["path"])
        if acc is None:
            return {"ok": False, "code": "STALE_REF", "message": "Element no longer exists"}
        r = role_of(acc)
        if is_password(r):
            return {"ok": False, "code": "SECURE_FIELD_REFUSED", "message": "Refused to write to password/secure field"}
        val = str(cmd.get("value", ""))
        ed = acc.get_editable_text_iface()
        if ed is not None:
            ok = bool(ed.set_text_contents(val))
            if not ok:
                return {"ok": False, "code": "VALUE_NOT_APPLIED", "message": "set_text_contents returned False"}
            after = value_of(acc, r)
            if val and not after:
                time.sleep(0.03)
                after = value_of(acc, r)
            # GTK TextView can transiently return empty string on get_text after succeeding;
            # only reject if readback returns non-empty mismatched text.
            if val and after and (val not in after and after != val):
                return {"ok": False, "code": "VALUE_NOT_APPLIED", "message": f"Value did not stick (got '{after[:40]}')"}
            return {"ok": True, "value": (after or val)[:120]}
        vi = acc.get_value_iface()
        if vi is not None:
            try:
                num = float(val)
                ok = bool(vi.set_current_value(num))
                return {"ok": ok, "code": None if ok else "VALUE_NOT_APPLIED", "value": str(vi.get_current_value())}
            except ValueError:
                pass
        return {"ok": False, "code": "ACTION_NOT_SUPPORTED", "message": f"Role '{r}' is not editable"}

    if op == "type":
        acc = resolve_path(desktop, cmd["appName"], cmd["path"])
        if acc is None:
            return {"ok": False, "code": "STALE_REF", "message": "Element no longer exists"}
        r = role_of(acc)
        if is_password(r):
            return {"ok": False, "code": "SECURE_FIELD_REFUSED", "message": "Refused to type into password/secure field"}
        ed = acc.get_editable_text_iface()
        if ed is None:
            return {"ok": False, "code": "ACTION_NOT_SUPPORTED", "message": f"Role '{r}' exposes no EditableText"}
        txt = str(cmd.get("text", ""))
        pos = 0
        try:
            ti = acc.get_text_iface()
            if ti is not None:
                pos = max(0, ti.get_character_count())
        except Exception:
            pass
        ok = bool(ed.insert_text(pos, txt, len(txt.encode("utf-8"))))
        return {"ok": ok, "code": None if ok else "AX_ACTION_FAILED"}

    if op == "select":
        acc = resolve_path(desktop, cmd["appName"], cmd["path"])
        if acc is None:
            return {"ok": False, "code": "STALE_REF", "message": "Element no longer exists"}
        r = role_of(acc)
        if is_password(r):
            return {"ok": False, "code": "SECURE_FIELD_REFUSED", "message": "Refused on secure field"}
        path = cmd["path"]
        if path:
            try:
                parent = acc.get_parent()
                si = parent.get_selection_iface() if parent is not None else None
                if si is not None:
                    ok = bool(si.select_child(int(path[-1])))
                    return {"ok": ok, "code": None if ok else "SELECTION_UNCHANGED"}
            except Exception:
                pass
        ai = acc.get_action_iface()
        if ai is not None and ai.get_n_actions() > 0:
            ok = bool(ai.do_action(0))
            return {"ok": ok, "code": None if ok else "SELECTION_UNCHANGED"}
        return {"ok": False, "code": "ACTION_NOT_SUPPORTED", "message": f"Cannot select role '{r}'"}

    if op == "scroll":
        acc = resolve_path(desktop, cmd["appName"], cmd["path"])
        if acc is None:
            return {"ok": False, "code": "STALE_REF", "message": "Element no longer exists"}
        ci = acc.get_component_iface()
        if ci is None:
            return {"ok": False, "code": "ACTION_NOT_SUPPORTED", "message": "No Component interface"}
        ok = bool(ci.scroll_to(Atspi.ScrollType.ANYWHERE))
        return {"ok": ok, "code": None if ok else "AX_ACTION_FAILED"}

    if op == "menu":
        an, app = find_app(desktop, app_filter)
        if app is None:
            return {"ok": False, "code": "NO_WINDOW", "message": f"No AT-SPI2 app matched '{app_filter}'"}
        segs = [s.lower() for s in cmd.get("menu_path", [])]
        def find_named(node, target, depth=0):
            if node is None or depth > 6:
                return None
            if name_of(node).lower() == target and role_of(node).lower() in ("menu", "menu item", "check menu item", "radio menu item", "push button"):
                return node
            try:
                for i in range(min(node.get_child_count(), 120)):
                    ch = node.get_child_at_index(i)
                    found = find_named(ch, target, depth + 1)
                    if found is not None:
                        return found
            except Exception:
                pass
            return None
        cur = app
        for seg in segs:
            nxt = find_named(cur, seg)
            if nxt is None:
                return {"ok": False, "code": "ELEMENT_NOT_FOUND", "message": f"Menu item '{seg}' not found in '{an}'"}
            ai = nxt.get_action_iface()
            if ai is not None and ai.get_n_actions() > 0:
                ai.do_action(0)
            cur = nxt
        return {"ok": True, "appName": an, "menuPath": cmd.get("menu_path", [])}

    if op == "hit_point":
        an, app = find_app(desktop, app_filter)
        if app is None:
            return {"ok": False, "code": "NO_WINDOW", "message": f"No AT-SPI2 app matched '{app_filter}'"}
        tx, ty = float(cmd["winX"]), float(cmd["winY"])
        best = None
        best_area = float("inf")
        def scan(node, path, depth=0):
            nonlocal best, best_area
            if node is None or depth > 12:
                return
            r = role_of(node)
            rl = r.lower()
            b = bounds_of(node)
            if b and b[0] <= tx <= b[0] + b[2] and b[1] <= ty <= b[1] + b[3]:
                ai = node.get_action_iface()
                ed = node.get_editable_text_iface()
                area = b[2] * b[3]
                if (rl in INTERACTIVE_ROLES or (ai is not None and ai.get_n_actions() > 0) or ed is not None) and area <= best_area:
                    best_area = area
                    best = {"appName": an, "path": path, "role": r, "name": name_of(node), "hasAction": bool(ai and ai.get_n_actions() > 0), "hasEditable": ed is not None}
            try:
                for i in range(min(node.get_child_count(), 100)):
                    scan(node.get_child_at_index(i), path + [i], depth + 1)
            except Exception:
                pass
        scan(app, [], 0)
        if best is None:
            return {"ok": False, "code": "NO_AX_ACTION", "message": "No interactive AT-SPI2 element at that coordinate"}
        return {"ok": True, "hit": best}

    return {"ok": False, "code": "INVALID_ARGUMENT", "message": f"Unknown op '{op}'"}

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req_id = None
    try:
        req = json.loads(line)
        req_id = req.get("id")
        res = handle_request(req)
    except Exception as exc:
        res = {"ok": False, "code": "AX_ACTION_FAILED", "message": str(exc)}
    res["id"] = req_id
    sys.stdout.write(json.dumps(res) + "\n")
    sys.stdout.flush()
`;

interface PendingAtspiReq {
	resolve: (val: any) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class LinuxBackgroundDriver {
	#baselines = new AxBaselineStore();
	#epochsByApp = new Map<string, StoredEpoch[]>();
	#refToEntry = new Map<string, StoredRefEntry>();
	#nextEpoch = 1;
	#worker: ChildProcessWithoutNullStreams | null = null;
	#workerBuf = "";
	#workerReqSeq = 1;
	#pending = new Map<number, PendingAtspiReq>();
	#exitHooked = false;

	clearBaselines(): void {
		this.#baselines.clear();
		this.#epochsByApp.clear();
		this.#refToEntry.clear();
	}

	dispose(): void {
		const w = this.#worker;
		this.#worker = null;
		this.#workerBuf = "";
		for (const [, p] of this.#pending) {
			clearTimeout(p.timer);
			p.reject(new BackgroundDriverError("ACTION_NOT_SUPPORTED", "AT-SPI2 worker disposed.", { fallback: "FOREGROUND_STEP" }));
		}
		this.#pending.clear();
		if (w) {
			try {
				w.stdin.end();
				w.kill("SIGTERM");
			} catch {
				// best effort cleanup
			}
		}
	}

	#ensureWorker(): ChildProcessWithoutNullStreams {
		if (this.#worker && !this.#worker.killed && this.#worker.exitCode === null) {
			return this.#worker;
		}
		const child = spawn("python3", ["-u", "-c", PYTHON_BG_ATSPI], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		child.unref();
		this.#worker = child;
		this.#workerBuf = "";

		if (!this.#exitHooked) {
			this.#exitHooked = true;
			process.once("exit", () => this.dispose());
		}

		child.stdout.on("data", (chunk: Buffer) => {
			this.#workerBuf += chunk.toString("utf8");
			let nl = this.#workerBuf.indexOf("\n");
			while (nl !== -1) {
				const raw = this.#workerBuf.slice(0, nl).trim();
				this.#workerBuf = this.#workerBuf.slice(nl + 1);
				nl = this.#workerBuf.indexOf("\n");
				if (!raw) continue;
				try {
					const msg = JSON.parse(raw) as { id?: number } & Record<string, unknown>;
					const entry = typeof msg.id === "number" ? this.#pending.get(msg.id) : undefined;
					if (entry) {
						this.#pending.delete(msg.id!);
						clearTimeout(entry.timer);
						entry.resolve(msg);
					}
				} catch {
					// ignore stray non-JSON stdout lines
				}
			}
		});

		const onDown = (reason: string) => {
			if (this.#worker === child) {
				this.#worker = null;
				this.#workerBuf = "";
			}
			for (const [, p] of this.#pending) {
				clearTimeout(p.timer);
				p.reject(
					new BackgroundDriverError("ACTION_NOT_SUPPORTED", `AT-SPI2 worker exited: ${reason}`, {
						fallback: "FOREGROUND_STEP",
					}),
				);
			}
			this.#pending.clear();
		};
		child.once("error", err => onDown(err.message));
		child.once("exit", (code, sig) => onDown(`code=${code ?? "null"} sig=${sig ?? "null"}`));
		return child;
	}

	async #runAtspi(payload: Record<string, unknown>, timeoutMs = 10_000): Promise<any> {
		const worker = this.#ensureWorker();
		const id = this.#workerReqSeq++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(
					new BackgroundDriverError("ACTION_NOT_SUPPORTED", `AT-SPI2 worker timed out after ${timeoutMs}ms`, {
						fallback: "FOREGROUND_STEP",
					}),
				);
			}, timeoutMs);
			this.#pending.set(id, { resolve, reject, timer });
			try {
				worker.stdin.write(`${JSON.stringify({ ...payload, id })}\n`);
			} catch (err: any) {
				this.#pending.delete(id);
				clearTimeout(timer);
				reject(
					new BackgroundDriverError(
						"ACTION_NOT_SUPPORTED",
						`AT-SPI2 worker write failed: ${err?.message ?? String(err)}`,
						{ fallback: "FOREGROUND_STEP" },
					),
				);
			}
		});
	}

	#resolveRef(ref: string): StoredRefEntry {
		const trimmed = ref.trim();
		const entry = this.#refToEntry.get(trimmed);
		if (!entry) {
			throw new BackgroundDriverError(
				"STALE_REF",
				`Ref "${trimmed}" is unknown or expired. Call ax_snapshot to refresh refs.`,
				{ fallback: "RESNAPSHOT" },
			);
		}
		return entry;
	}

	async #queryHyprlandClient(appQuery: string): Promise<{
		address: string;
		title: string;
		class: string;
		pid?: number;
		at: [number, number];
		size: [number, number];
		xwayland?: boolean;
	} | null> {
		if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return null;
		try {
			const { stdout } = await execFileAsync("hyprctl", ["clients", "-j"], { timeout: 2500 });
			const clients = JSON.parse(stdout) as Array<{
				address: string;
				title: string;
				class: string;
				pid?: number;
				at: [number, number];
				size: [number, number];
				xwayland?: boolean;
				mapped?: boolean;
			}>;
			const q = appQuery.trim().toLowerCase();
			if (!q) return null;
			return (
				clients.find(
					c =>
						(c.class ?? "").toLowerCase() === q ||
						(c.title ?? "").toLowerCase() === q,
				) ??
				clients.find(
					c =>
						(c.class ?? "").toLowerCase().includes(q) ||
						(c.title ?? "").toLowerCase().includes(q),
				) ??
				null
			);
		} catch {
			return null;
		}
	}

	async #queryX11WindowId(appQuery: string, pid?: number): Promise<string | undefined> {
		if (!process.env.DISPLAY) return undefined;
		try {
			if (pid) {
				const { stdout } = await execFileAsync("xdotool", ["search", "--onlyvisible", "--pid", String(pid)], {
					timeout: 2000,
				});
				const id = stdout.trim().split(/\s+/)[0];
				if (id && /^\d+$/.test(id)) return id;
			}
			const { stdout } = await execFileAsync("xdotool", ["search", "--onlyvisible", "--name", appQuery], {
				timeout: 2000,
			});
			const id = stdout.trim().split(/\s+/)[0];
			if (id && /^\d+$/.test(id)) return id;
		} catch {
			// X11 match optional on native Wayland windows
		}
		return undefined;
	}

	async bindApp(appQuery: string): Promise<BoundAppInfo> {
		const q = appQuery.trim();
		if (!q) {
			throw new BackgroundDriverError("INVALID_ARGUMENT", "bind_app requires a non-empty app name.", {
				fallback: "NONE",
			});
		}
		const [hyprWin, atspiList] = await Promise.all([
			this.#queryHyprlandClient(q),
			this.#runAtspi({ op: "list_apps" }).catch(() => ({ ok: false, apps: [] })),
		]);
		const apps: Array<{ name: string; pid: number }> = Array.isArray(atspiList?.apps) ? atspiList.apps : [];
		const ql = q.toLowerCase();
		const atspiMatch =
			(hyprWin?.pid ? apps.find(a => a.pid === hyprWin.pid) : undefined) ??
			apps.find(a => a.name.toLowerCase() === ql) ??
			apps.find(a => a.name.toLowerCase().includes(ql) || ql.includes(a.name.toLowerCase()));

		const pid = hyprWin?.pid ?? atspiMatch?.pid;
		const x11WindowId = await this.#queryX11WindowId(hyprWin?.title || q, pid);
		if (!hyprWin && !atspiMatch && !x11WindowId) {
			throw new BackgroundDriverError("NO_WINDOW", `No running app or window matched "${q}".`, {
				fallback: "NONE",
			});
		}
		return {
			appName: atspiMatch?.name ?? hyprWin?.class ?? q,
			windowId: hyprWin?.address ?? x11WindowId ?? `atspi:${atspiMatch?.name ?? q}`,
			...(hyprWin?.title ? { title: hyprWin.title } : {}),
			...(hyprWin?.class ? { class: hyprWin.class } : {}),
			...(hyprWin?.address ? { address: hyprWin.address } : {}),
			...(pid ? { pid } : {}),
			...(x11WindowId ? { x11WindowId } : {}),
			...(hyprWin
				? {
						bounds: {
							x: hyprWin.at[0],
							y: hyprWin.at[1],
							width: hyprWin.size[0],
							height: hyprWin.size[1],
						},
					}
				: {}),
			supportsAtspi: Boolean(atspiMatch),
			supportsX11Bg: Boolean(x11WindowId),
		};
	}

	async axSnapshot(
		appQuery: string,
		opts: {
			actorId?: string;
			windowId?: string;
			baseSnapshotId?: string;
			maxDepth?: number;
			interactiveOnly?: boolean;
			includeMenubar?: boolean;
		} = {},
	): Promise<AxSnapshotResult> {
		const q = appQuery.trim();
		const actorId = opts.actorId ?? "default";
		const includeMenubar = Boolean(opts.includeMenubar);
		const usableBase = this.#baselines.usable(opts.baseSnapshotId, actorId);

		const res = await this.#runAtspi({
			op: "snapshot",
			app: q,
			max_depth: opts.maxDepth ?? 8,
			interactive_only: opts.interactiveOnly ?? false,
			include_menubar: includeMenubar,
		});
		if (!res?.ok) {
			throw new BackgroundDriverError(res?.code ?? "NO_WINDOW", res?.message ?? `AT-SPI2 snapshot failed for "${q}".`, {
				appId: q,
			});
		}

		const appName: string = res.appName ?? q;
		const windowId = opts.windowId ?? appName;
		const epoch = this.#nextEpoch++;
		const rawLines: Array<{ indent: number; role: string; name: string; desc: string; path: number[]; idKey: string }> =
			Array.isArray(res.lines) ? res.lines : [];

		const refs = new Map<string, StoredRefEntry>();
		const idKeyToRef = new Map<string, string>();
		const formattedLines: string[] = [];

		for (let i = 0; i < rawLines.length; i++) {
			const l = rawLines[i]!;
			const ref = `s${epoch}:e${i + 1}`;
			const entry: StoredRefEntry = {
				appName,
				path: l.path,
				role: l.role,
				name: l.name,
				idKey: l.idKey,
			};
			refs.set(ref, entry);
			idKeyToRef.set(l.idKey, ref);
			this.#refToEntry.set(ref, entry);
			formattedLines.push(`${" ".repeat(l.indent)}${ref} ${l.desc}`);
		}

		// Retain last MAX_SNAPSHOT_EPOCHS_PER_APP epochs per app and evict older refs
		const appKey = appName.toLowerCase();
		const history = this.#epochsByApp.get(appKey) ?? [];
		history.push({ epoch, appName, refs, idKeyToRef });
		while (history.length > MAX_SNAPSHOT_EPOCHS_PER_APP) {
			const evicted = history.shift();
			if (evicted) {
				for (const oldRef of evicted.refs.keys()) {
					this.#refToEntry.delete(oldRef);
				}
			}
		}
		this.#epochsByApp.set(appKey, history);

		// Build alias array against baseSnapshotId if valid
		let aliases: string[] | undefined;
		if (usableBase) {
			const prevIdKeyByRef = new Map<string, string>();
			for (const ep of history) {
				for (const [r, entry] of ep.refs.entries()) {
					prevIdKeyByRef.set(r, entry.idKey);
				}
			}
			aliases = usableBase.refs.map(oldRef => {
				const key = prevIdKeyByRef.get(oldRef);
				return key ? (idKeyToRef.get(key) ?? "") : "";
			});
		}

		const fullTextRaw = formattedLines.join("\n");
		const { text: cappedText, truncated } = truncateSnapshot(fullTextRaw, MAX_AX_SNAPSHOT_BYTES);
		const stored = this.#baselines.finish(
			{ actorId, appId: appName, windowId, includeMenubar },
			cappedText,
			{ baseId: usableBase?.id, aliases, truncated },
		);
		return {
			snapshotId: stored.snapshotId,
			appName,
			windowId,
			text: stored.text,
			truncated,
			isDiff: stored.isDiff,
			opsCount: stored.opsCount,
			elementCount: rawLines.length,
			...(stored.fallbackReason ? { fallbackReason: stored.fallbackReason } : {}),
		};
	}

	async axPress(ref: string): Promise<{ ok: true; ref: string; action: string }> {
		const entry = this.#resolveRef(ref);
		const res = await this.#runAtspi({ op: "press", appName: entry.appName, path: entry.path });
		if (!res?.ok) {
			throw new BackgroundDriverError(
				res?.code ?? "AX_ACTION_FAILED",
				res?.message ?? `Could not press ref ${ref}.`,
				{ appId: entry.appName },
			);
		}
		return { ok: true, ref, action: String(res.action ?? "press") };
	}

	async axSetValue(ref: string, value: string): Promise<{ ok: true; ref: string; value: string }> {
		const entry = this.#resolveRef(ref);
		const res = await this.#runAtspi({ op: "set_value", appName: entry.appName, path: entry.path, value });
		if (!res?.ok) {
			throw new BackgroundDriverError(
				res?.code ?? "VALUE_NOT_APPLIED",
				res?.message ?? `Could not set value on ref ${ref}.`,
				{ appId: entry.appName },
			);
		}
		return { ok: true, ref, value: String(res.value ?? value) };
	}

	async axSelect(ref: string): Promise<{ ok: true; ref: string }> {
		const entry = this.#resolveRef(ref);
		const res = await this.#runAtspi({ op: "select", appName: entry.appName, path: entry.path });
		if (!res?.ok) {
			throw new BackgroundDriverError(
				res?.code ?? "SELECTION_UNCHANGED",
				res?.message ?? `Could not select ref ${ref}.`,
				{ appId: entry.appName },
			);
		}
		return { ok: true, ref };
	}

	async axScroll(ref: string, dy = 3, appHint?: string): Promise<{ ok: true; method: string }> {
		const entry = ref ? this.#refToEntry.get(ref.trim()) : undefined;
		if (entry) {
			const res = await this.#runAtspi({ op: "scroll", appName: entry.appName, path: entry.path }).catch(() => null);
			if (res?.ok) return { ok: true, method: "atspi_scroll_to" };
		}
		const targetApp = entry?.appName ?? appHint;
		if (targetApp) {
			const bound = await this.bindApp(targetApp).catch(() => null);
			if (bound?.x11WindowId) {
				const btn = dy >= 0 ? "5" : "4";
				const count = Math.min(20, Math.max(1, Math.abs(Math.round(dy))));
				await execFileAsync(
					"xdotool",
					["click", "--window", bound.x11WindowId, "--repeat", String(count), "--delay", "25", btn],
					{ timeout: 3000 },
				);
				return { ok: true, method: "x11_bg_wheel" };
			}
		}
		throw new BackgroundDriverError(
			"ACTION_NOT_SUPPORTED",
			"Target exposes neither AT-SPI2 scroll nor X11 window handle for background scroll.",
			{ fallback: "FOREGROUND_STEP" },
		);
	}

	async axType(target: { ref?: string; app?: string }, text: string): Promise<{ ok: true; method: string }> {
		const textErr = validateAxTypeText(text);
		if (textErr) {
			throw new BackgroundDriverError("INVALID_ARGUMENT", textErr, { fallback: "NONE" });
		}
		if (target.ref) {
			const entry = this.#resolveRef(target.ref);
			const res = await this.#runAtspi({ op: "type", appName: entry.appName, path: entry.path, text });
			if (!res?.ok) {
				throw new BackgroundDriverError(
					res?.code ?? "AX_ACTION_FAILED",
					res?.message ?? `Background ax_type failed on ${target.ref}.`,
					{ appId: entry.appName },
				);
			}
			return { ok: true, method: "atspi_insert_text" };
		}
		if (target.app) {
			const bound = await this.bindApp(target.app);
			if (bound.x11WindowId) {
				await execFileAsync(
					"xdotool",
					["type", "--window", bound.x11WindowId, "--clearmodifiers", "--delay", "5", "--", text],
					{ timeout: Math.max(10_000, 40 * [...text].length) },
				);
				return { ok: true, method: "x11_bg_type" };
			}
		}
		throw new BackgroundDriverError(
			"ACTION_NOT_SUPPORTED",
			"ax_type requires either an editable AT-SPI2 'ref' or an X11/XWayland window.",
			{ fallback: "FOREGROUND_STEP" },
		);
	}

	async axKey(target: { ref?: string; app?: string }, keys: string): Promise<{ ok: true; method: string }> {
		const cleanKeys = keys.trim();
		if (!cleanKeys) {
			throw new BackgroundDriverError("INVALID_ARGUMENT", "ax_key requires non-empty 'keys'.", { fallback: "NONE" });
		}
		const appName = target.ref ? this.#resolveRef(target.ref).appName : target.app?.trim();
		if (!appName) {
			throw new BackgroundDriverError("INVALID_ARGUMENT", "ax_key requires 'ref' or 'app'.", { fallback: "NONE" });
		}
		const bound = await this.bindApp(appName);
		if (bound.x11WindowId) {
			await execFileAsync("xdotool", ["key", "--window", bound.x11WindowId, "--clearmodifiers", cleanKeys], {
				timeout: 5_000,
			});
			return { ok: true, method: "x11_bg_key" };
		}
		throw new BackgroundDriverError(
			"ACTION_NOT_SUPPORTED",
			`App "${appName}" has no X11 window ID for background key injection.`,
			{ fallback: "FOREGROUND_STEP", appId: appName },
		);
	}

	async axMenu(appQuery: string, menuPath: string[]): Promise<{ ok: true; appName: string; menuPath: string[] }> {
		const norm = normalizeMenuPath(menuPath);
		if ("error" in norm) {
			throw new BackgroundDriverError("INVALID_ARGUMENT", norm.error, { fallback: "NONE" });
		}
		const res = await this.#runAtspi({ op: "menu", app: appQuery, menu_path: norm.path });
		if (!res?.ok) {
			throw new BackgroundDriverError(
				res?.code ?? "ELEMENT_NOT_FOUND",
				res?.message ?? `Menu path failed on "${appQuery}".`,
				{ appId: appQuery },
			);
		}
		return { ok: true, appName: String(res.appName ?? appQuery), menuPath: norm.path };
	}

	async windowScreenshot(
		appQuery: string,
		opts: { maxLongEdge?: number } = {},
	): Promise<WindowScreenshotResult> {
		const bound = await this.bindApp(appQuery);
		const longEdge = Math.max(
			MIN_LONG_EDGE_PX,
			Math.min(MAX_LONG_EDGE_PX, Math.round(opts.maxLongEdge ?? DEFAULT_LONG_EDGE_PX)),
		);
		let rawPng: Buffer | null = null;
		let captureMethod: "x11_import" | "hyprland_grim" = "hyprland_grim";

		// 1. Prefer X11 `import -window <wid>` (captures even obscured/background windows with zero focus change)
		if (bound.x11WindowId) {
			try {
				const { stdout } = await execFileAsync("import", ["-window", bound.x11WindowId, "png:-"], {
					encoding: "buffer",
					maxBuffer: 20 * 1024 * 1024,
					timeout: 8_000,
				});
				if (Buffer.isBuffer(stdout) && stdout.length > 24) {
					rawPng = stdout;
					captureMethod = "x11_import";
				}
			} catch {
				// fall through to Hyprland grim region capture
			}
		}

		// 2. Hyprland grim region capture (zero focus steal, zero cursor move)
		if (!rawPng && bound.bounds && process.env.HYPRLAND_INSTANCE_SIGNATURE) {
			const { x, y, width, height } = bound.bounds;
			const geom = `${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`;
			const { stdout } = await execFileAsync("grim", ["-g", geom, "-"], {
				encoding: "buffer",
				maxBuffer: 20 * 1024 * 1024,
				timeout: 8_000,
			});
			rawPng = stdout;
			captureMethod = "hyprland_grim";
		}

		if (!rawPng || rawPng.length < 24) {
			throw new BackgroundDriverError(
				"NO_WINDOW",
				`Could not capture window "${bound.appName}" in background.`,
				{ fallback: "FOREGROUND_STEP", appId: bound.appName },
			);
		}
		const origDims = probePngDimensions(rawPng) ?? [bound.bounds?.width ?? 1280, bound.bounds?.height ?? 720];
		const resized = await resizePngBuffer(rawPng, longEdge, longEdge);
		const scaleFactor = resized.width > 0 ? origDims[0] / resized.width : 1;
		return {
			base64Png: resized.buffer.toString("base64"),
			mimeType: "image/png",
			widthPoints: bound.bounds?.width ?? origDims[0],
			heightPoints: bound.bounds?.height ?? origDims[1],
			scaleFactor: Number(scaleFactor.toFixed(3)),
			windowId: bound.windowId,
			appName: bound.appName,
			captureMethod,
		};
	}

	/**
	 * Attempts a zero-steal AT-SPI2 action at screen coordinates `(screenX, screenY)`
	 * before falling back to foreground mouse clicks/typing.
	 */
	async tryBackgroundAtPoint(
		appQuery: string,
		screenX: number,
		screenY: number,
		action: "click" | "type",
		text?: string,
	): Promise<{ ok: true; method: string; role: string; name: string } | { ok: false; code: string; message: string }> {
		let bound: BoundAppInfo;
		try {
			bound = await this.bindApp(appQuery);
		} catch (err: any) {
			return { ok: false, code: err?.code ?? "NO_WINDOW", message: err?.message ?? String(err) };
		}
		if (!bound.supportsAtspi || !bound.bounds) {
			return { ok: false, code: "ACTION_NOT_SUPPORTED", message: `App "${appQuery}" lacks AT-SPI2 bounds.` };
		}
		const winX = screenX - bound.bounds.x;
		const winY = screenY - bound.bounds.y;
		const hitRes = await this.#runAtspi({ op: "hit_point", app: bound.appName, winX, winY }).catch(() => null);
		if (!hitRes?.ok || !hitRes?.hit) {
			return {
				ok: false,
				code: hitRes?.code ?? "NO_AX_ACTION",
				message: hitRes?.message ?? "No AT-SPI2 element at coordinate.",
			};
		}
		const hit = hitRes.hit as { appName: string; path: number[]; role: string; name: string; hasAction: boolean; hasEditable: boolean };
		if (action === "click") {
			if (!hit.hasAction) {
				return { ok: false, code: "NO_AX_ACTION", message: `Element "${hit.name}" (${hit.role}) has no AtspiAction.` };
			}
			const pressRes = await this.#runAtspi({ op: "press", appName: hit.appName, path: hit.path }).catch(() => null);
			if (!pressRes?.ok) {
				return { ok: false, code: pressRes?.code ?? "AX_ACTION_FAILED", message: pressRes?.message ?? "do_action failed" };
			}
			return { ok: true, method: "atspi_bg_click", role: hit.role, name: hit.name };
		}
		if (!hit.hasEditable || !text) {
			return { ok: false, code: "ACTION_NOT_SUPPORTED", message: `Element "${hit.name}" is not AT-SPI2 editable.` };
		}
		const typeRes = await this.#runAtspi({ op: "type", appName: hit.appName, path: hit.path, text }).catch(() => null);
		if (!typeRes?.ok) {
			return { ok: false, code: typeRes?.code ?? "AX_ACTION_FAILED", message: typeRes?.message ?? "insert_text failed" };
		}
		return { ok: true, method: "atspi_bg_type", role: hit.role, name: hit.name };
	}
}
