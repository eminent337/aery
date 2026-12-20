import { CameraWatchLoop } from "./camera-control";
import { ProjectorBridge } from "../hub/projector-bridge";
import { type EmergencyStopController, getDefaultEmergencyStopController } from "./desktop-emergency-stop";
import { DesktopAppPolicyStore } from "./desktop-policy";
import {
	detectOutputScale,
	detectPlatformDriver,
	detectReservedArea,
	hyprFastMoveCursor,
	physicalToLogical,
} from "./desktop-drivers";
import { probePngDimensions, resizePngBuffer } from "./screen-buffer";
import {
	boundingBox,
	type FrameRect,
	frameRectToPhysical,
	type HighlightRect,
	highlightColor,
	highlightOverlayScript,
	layerGeometry,
	mergeBands,
	toBands,
} from "./eye-highlight";
import {
	attachContinuousEyeFrame,
	formatEyeFrameSummary,
	getContinuousEyeSession,
	shouldAttachContinuousEyeForDesktop,
} from "./continuous-eye";
import { buildEyeGeometry, describeEyeTarget, type EyeRegion, shouldUseFocusedFrame } from "./live-eye";
import { ObservationController, type ObservationSnapshot, type WindowRect } from "./live-observe";
import { type OcrWordBox, ocrFrame } from "./screen-ocr";
import { groundWindowWithAtspi } from "./grounding";
import { formatScrollReadDigest, normalizeOcrConfidence, scrollFrameQuality } from "./scroll-reading";
/**
 * Desktop Control & Screen Vision Tool.
 *
 * Provides desktop window awareness, screen capture, DPI-aware scaling,
 * window focus/lifecycle, and workspace management.
 *
 * Cross-platform (ferment D001): every OS/compositor-specific call lives in
 * the DesktopDriver behind detectPlatformDriver() (Hyprland native via grim
 * & hyprctl; X11 via import/scrot & xdotool; macOS/Windows report honest
 * capability gaps until implemented). Everything above the driver — verify
 * steers, fallback chains, preAuthorize, frame math — is driver-agnostic.
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback, ToolApprovalDecision } from "@aryee337/aery-core";
import * as z from "zod/v4";
import desktopControlDescription from "../prompts/tools/desktop-control.md" with { type: "text" };
import { executeAccessibilityBridgeAction, invokeMenuPath } from "../desktop/accessibility-bridge";
import { BackgroundDriverError, LinuxBackgroundDriver } from "../desktop/background-driver";
import { ForegroundLeaseManager } from "../desktop/fg-lease";
import { runDesktopScript } from "../desktop/script-mediator";
import { MpxCursorManager } from "../desktop/mpx-cursor";
import { tryClipboardFastType } from "../desktop/fast-type";
import { probeWaylandLibei } from "../desktop/libei-cursor";
import { DesktopMacroRecorder } from "../desktop/macro-recorder";
import { probeXdgDesktopPortal } from "../desktop/xdg-portal";
import { executeBatch, type BatchStep } from "../desktop/batch-runner";
import { resolveDriverChain } from "../desktop/drivers/detector";
import {
	CaptureTargetRegistry,
	runVerifyStateLoop,
	type VerifyStatePredicate,
} from "../desktop/exact-target";
import { assertDesktopActionSafe } from "../desktop/safety-guards";
import { execFileNiced, setGlideCaptureNice } from "./capture-priority";
import type { ToolSession } from "./index";
import {
	cliclickClick,
	cliclickDrag,
	cliclickKey,
	cliclickMove,
	cliclickType,
	ensureYdotoold,
	frameAlignedGap,
	frameMs,
	frameToPhysical,
	hyprGlidePaced,
	hyprMoveCursor,
	type InputFrame,
	type InputKind,
	isDirectTypeable,
	type LiveBackend,
	osascriptClick,
	osascriptDrag,
	osascriptKey,
	osascriptMove,
	osascriptType,
	powershellClick,
	powershellDrag,
	powershellKey,
	powershellMove,
	powershellType,
	powershellWheelScroll,
	probeBackends,
	resolveBackend,
	resolveBackendChain,
	specToXdotoolArgs,
	specToYdotoolEvents,
	splitForEnterTyping,
	wtypeChord,
	xdoClick,
	xdoGlideScript,
	xdoMove,
	xdoWheelScroll,
	YDO_CTRL_V,
	YDO_DOWN,
	YDO_LEFT,
	YDO_MIDDLE,
	YDO_RIGHT,
	YDO_UP,
	ydoClickButton,
	ydoKeyEvents,
	ydoMove,
	ydoMoveRelative,
	ydoPageScroll,
	ydoWheelScroll,
} from "./live-input";
import {
	resolveActiveLinuxBridge,
	resolveWlrootsBridge,
	runBridgeJson,
	bridgePointerMoveArgs,
	bridgePointerClickArgs,
	bridgePointerScrollArgs,
	bridgePointerDragArgs,
	bridgeKeySequenceArgs,
	bridgeTypeTextArgs,
} from "./native-bridge";

function resolveDesktopBridge(): string | null {
	return resolveActiveLinuxBridge()?.bin ?? resolveWlrootsBridge();
}
import {
	CLICK_CHOREOGRAPHY,
	clickPath,
	DEFAULT_MOTION_CONFIG,
	DRAG_CHOREOGRAPHY,
	dragPath,
	type MotionStep,
	windMousePath,
} from "./mouse-motion";

const execFileAsync = promisify(execFile);
const captureTargetRegistry = new CaptureTargetRegistry();
const mpxCursorManager = new MpxCursorManager();
const macroRecorder = new DesktopMacroRecorder();
const linuxBackgroundDriver = new LinuxBackgroundDriver();
const fgLeaseManager = new ForegroundLeaseManager();
export interface DesktopWindowInfo {
	address: string;
	title: string;
	class: string;
	workspace: number | string;
	at: [number, number];
	size: [number, number];
	focused: boolean;
	pid?: number;
	/** true when the client is an XWayland app (matters for input backend choice). */
	xwayland?: boolean;
}

export interface ScreenshotResultDetails {
	filePath: string;
	physicalDimensions: { width: number; height: number };
	scaledDimensions?: { width: number; height: number };
	target: string;
	targetWindow?: { title: string; class: string; address: string };
	ocrText?: string;
	ocrMode?: "native" | "upscaled";
	ocrMs?: number;
	ocrError?: string;
	base64?: string;
	image?: { bytesBase64Encoded: string; mimeType: string };
}

export type { InputFrame } from "./live-input";
export type { OcrWordBox } from "./screen-ocr";

export const desktopControlSchema = z
	.object({
		action: z
			.enum([
				// Unified Action Runner
				"run",
				"batch",
				// Visual Perception & Inspection
				"live_eye",
				"snapshot",
				"find_element",
				"verify_state",
				"click_mark",
				"type_mark",
				"screenshot",
				"list_windows",
				"cursor_pos",
				"display_info",
				"highlight",
				// Direct & Semantic Ref Actions
				"click",
				"live_click",
				"live_move",
				"live_drag",
				"type",
				"paste",
				"clipboard_paste",
				"set_value",
				"toggle",
				"select",
				"move",
				"wait",
				// Window & Workspace Lifecycle
				"focus_window",
				"set_window_frame",
				"close_window",
				"switch_workspace",
				"launch_app",
				"invoke_menu",
				"mpx_cursor",
				"record_macro",
				"replay_macro",
				"list_macros",
				// System Control
				"system_control",
				// Headless GUI Testing (xvfb)
				"xvfb_launch",
				"xvfb_screenshot",
				"xvfb_list_windows",
				"xvfb_click",
				"xvfb_drag",
				"xvfb_type",
				"xvfb_key",
				"xvfb_project",
				"xvfb_close",
				// Per-app Scoped Access Control
				"request_access",
				// AGY v2.40 Background-First Zero-Steal Engine & Script Mode
				"bind_app",
				"ax_snapshot",
				"ax_press",
				"ax_set_value",
				"ax_select",
				"ax_scroll",
				"ax_type",
				"ax_key",
				"ax_menu",
				"window_screenshot",
				"run_script",
				"fg_stage",
				"release_foreground",
			])
			.describe(
				"Desktop action to perform: unified action runner ('run' or 'batch' for high-speed multi-step execution), visual inspection ('live_eye', 'screenshot', 'list_windows', 'cursor_pos', 'display_info'), window lifecycle ('focus_window', 'close_window', 'switch_workspace', 'launch_app'), system control ('system_control'), or headless GUI testing ('xvfb_*').",
			),
		actions: z
			.array(
				z.object({
					action: z.string(),
					target: z.string().optional(),
					query: z.string().optional(),
					window: z.string().optional(),
					app: z.string().optional(),
					ref: z.string().optional(),
					root_ref: z.string().optional(),
					role: z.string().optional(),
					name: z.string().optional(),
					x: z.number().optional(),
					y: z.number().optional(),
					from_x: z.number().optional(),
					from_y: z.number().optional(),
					to_x: z.number().optional(),
					to_y: z.number().optional(),
					coordinate_system: z.enum(["normalized_1000", "frame", "physical"]).optional(),
					coordinate: z.array(z.number()).min(2).max(2).optional(),
					text: z.string().optional(),
					keys: z.string().optional(),
					press_enter: z.boolean().optional(),
					key: z.string().optional(),
					button: z.enum(["left", "right", "middle"]).optional(),
					count: z.number().optional(),
					direction: z.enum(["up", "down", "left", "right"]).optional(),
					wait_ms: z.number().optional(),
					fast: z.boolean().optional(),
					instant: z.boolean().optional(),
					verify: z.boolean().optional(),
				}),
			)
			.optional()
			.describe(
				"For action 'batch' / 'run': array of sequential action steps to execute in a single turn without roundtrip latency.",
			),
		fast: z
			.boolean()
			.optional()
			.describe("When true, bypasses artificial cursor easing and dispatches inputs at native compositor speed."),
		instant: z.boolean().optional().describe("Alias for 'fast': dispatch input events instantly."),
		region: z
			.object({
				x: z.number().int().min(0).describe("Physical-screen X (top-left of crop)."),
				y: z.number().int().min(0).describe("Physical-screen Y (top-left of crop)."),
				w: z.number().int().min(1).describe("Crop width in physical px."),
				h: z.number().int().min(1).describe("Crop height in physical px."),
			})
			.optional()
			.describe("Physical-pixel rectangle for 'live_eye' crop of desktop."),
		views: z
			.array(
				z
					.object({
						target: z
							.string()
							.optional()
							.describe("View target: 'fullscreen' (default), 'active_window', or window query."),
						region: z
							.object({
								x: z.number().int().min(0),
								y: z.number().int().min(0),
								w: z.number().int().min(1),
								h: z.number().int().min(1),
							})
							.optional()
							.describe("Physical-pixel crop for this view."),
						label: z.string().optional().describe("Short label for view reading header (e.g. 'fovea', 'nav')."),
					})
					.refine(v => v.target || v.region, { message: "each view needs 'target' or 'region'" }),
			)
			.max(4)
			.optional()
			.describe("Multi-focus glance: array of 1-4 view targets/regions captured concurrently in one call."),
		command: z
			.string()
			.optional()
			.describe("Application command or desktop binary to launch (e.g. 'firefox', 'code')."),
		url: z.string().optional().describe("URL to open with the launched application."),
		x: z.number().int().optional().describe("X coordinate in frame pixels or normalized grid."),
		y: z.number().int().optional().describe("Y coordinate in frame pixels or normalized grid."),
		x2: z.number().int().optional().describe("End X coordinate for drag."),
		y2: z.number().int().optional().describe("End Y coordinate for drag."),
		path: z
			.array(
				z.object({
					x: z.number().int(),
					y: z.number().int(),
				}),
			)
			.min(2)
			.max(64)
			.optional()
			.describe("For 'live_move': array of 2-64 waypoints traversed as one continuous paced glide."),
		pace: z
			.enum(["brisk", "natural", "deliberate"])
			.optional()
			.describe("Continuous glide pace for 'live_move' path: 'brisk', 'natural' (default), or 'deliberate'."),
		target2: z.string().optional().describe("Optional end-anchor word target for 'xvfb_drag'."),
		modifiers: z
			.array(z.enum(["shift"]))
			.max(1)
			.optional()
			.refine(modifiers => modifiers === undefined || modifiers.length > 0, {
				message: "modifiers must contain 'shift' when present; use undefined for no modifiers.",
			})
			.describe("For 'live_drag' only: optional ['shift'] held during drag."),
		keys: z.string().optional().describe("Text to type or space-separated key spec (e.g. 'Return', 'ctrl+l')."),
		text: z.string().optional().describe("Text string to type for 'type_text' (AGY Computer Use format)."),
		key: z.string().optional().describe("Key or combination to press for 'press_key' (AGY Computer Use format)."),
		click_count: z
			.number()
			.int()
			.min(1)
			.max(3)
			.optional()
			.describe("Click count for 'click_at' (AGY Computer Use format)."),
		from_x: z.number().optional().describe("Starting X for 'drag_and_drop_at' (AGY format)."),
		from_y: z.number().optional().describe("Starting Y for 'drag_and_drop_at' (AGY format)."),
		to_x: z.number().optional().describe("Ending X for 'drag_and_drop_at' (AGY format)."),
		to_y: z.number().optional().describe("Ending Y for 'drag_and_drop_at' (AGY format)."),
		coordinate: z
			.array(z.number())
			.min(2)
			.max(2)
			.optional()
			.describe("Anthropic-format [x, y] coordinate array (frame px or 0..1000 normalized grid)."),
		delta_x: z.number().optional().describe("Anthropic-format horizontal scroll delta in pixels."),
		delta_y: z.number().optional().describe("Anthropic-format vertical scroll delta in pixels."),
		coordinate_system: z
			.enum(["normalized_1000", "frame", "physical"])
			.optional()
			.describe("Coordinate system: 'normalized_1000' (default for AGY actions) or 'frame' px."),
		click_first: z
			.boolean()
			.optional()
			.describe("Whether to click at coordinates/target before typing, pasting, or dragging (default: true)."),
		click_to_focus: z
			.boolean()
			.optional()
			.describe("Whether to click at coordinates to focus before scrolling (default: true)."),
		include_base64: z
			.boolean()
			.optional()
			.describe("Whether to include base64 data for 'take_screenshot' (AGY format)."),
		press_enter: z.boolean().optional().describe("Whether to press Enter after typing."),
		button: z
			.enum(["left", "right", "middle"])
			.optional()
			.describe("Mouse button: 'left' (default), 'right', or 'middle'."),
		count: z
			.number()
			.int()
			.min(1)
			.max(20)
			.optional()
			.describe("Repeat count for clicks or scroll steps (default: 1)."),
		target: z.string().optional().describe("Target selector: OCR word text, window query, or display target."),
		steps: z
			.array(
				z.object({
					target: z.string().optional().describe("OCR word from last reading."),
					x: z.number().optional().describe("Frame pixel X coordinate."),
					y: z.number().optional().describe("Frame pixel Y coordinate."),
					button: z
						.enum(["left", "right", "middle"])
						.optional()
						.describe("Mouse button for this step (default: 'left')."),
					count: z.number().int().min(1).max(20).optional().describe("Repeat count for this step (default: 1)."),
					settleMs: z
						.number()
						.int()
						.min(0)
						.max(5000)
						.optional()
						.describe("Pause in ms after this step before next (default: 120ms)."),
				}),
			)
			.min(1)
			.max(12)
			.optional()
			.describe("For 'live_click': up to 12 sequential clicks executed in order within one call."),
		direction: z
			.enum(["up", "down", "left", "right"])
			.optional()
			.describe("Scroll direction: 'up', 'down' (default), 'left', or 'right'."),
		scrollSpeed: z
			.enum(["slow", "normal", "fast"])
			.optional()
			.describe("Reading cadence during scroll: 'slow', 'normal' (default), or 'fast'."),
		observeDuringScroll: z
			.boolean()
			.optional()
			.describe("Sample visual changes between scroll steps (default: true)."),
		verify: z
			.boolean()
			.optional()
			.describe("Take follow-up screenshot after live action for verification (default: true)."),
		preAuthorize: z
			.array(z.enum(["live_move", "live_click", "live_drag", "live_type", "live_key", "live_scroll"]))
			.optional()
			.describe("Pre-authorize live input types for live_mode_on."),
		query: z.string().optional().describe("Window address, title, or class query."),
		app: z.string().optional().describe("Application name, window title, or PID."),
		target_app: z
			.string()
			.optional()
			.describe("Target application name/wm_class for per-app scoped policy enforcement (e.g. 'code', 'firefox', '1password')."),
		access_decision: z
			.enum(["allow", "ask", "deny"])
			.optional()
			.describe("Policy decision when action='request_access'."),
		force: z
			.boolean()
			.optional()
			.describe("Force close/terminate (SIGKILL) if graceful window close does not finish."),
		mode: z
			.enum(["start", "stop", "status"])
			.optional()
			.describe("For 'xvfb_project': 'start' (default), 'stop', or 'status'."),
		workspace: z.string().optional().describe("Workspace identifier for switch_workspace."),
		subAction: z
			.enum([
				"volume_up",
				"volume_down",
				"set_volume",
				"mute",
				"unmute",
				"play_pause",
				"next_track",
				"prev_track",
				"lock_screen",
				"set_brightness",
				"web_search",
			])
			.optional()
			.describe("Sub-action for 'system_control'."),
		value: z.number().optional().describe("Numeric value for volume (0-100) or brightness (0-100)."),
		platform: z
			.enum(["google", "youtube", "github", "reddit", "stackoverflow", "wikipedia"])
			.optional()
			.describe("Search platform for 'web_search' sub-action (default: google)."),
		maxWidth: z.number().int().optional().describe("Max pixel width for vision downscaling (default: 1920)."),
		maxHeight: z.number().int().optional().describe("Max pixel height for vision downscaling (default: 1080)."),
		includeBase64: z
			.boolean()
			.optional()
			.describe("Whether to return base64 encoded image in result (default: true)."),
		ocr: z
			.boolean()
			.optional()
			.describe("Extract on-screen text with OCR (default: true on visionless models, false otherwise)."),
		ocrLang: z.string().optional().describe("Tesseract language code for OCR (default: 'eng')."),
		textOnly: z
			.boolean()
			.optional()
			.describe("For 'live_eye': return only OCR text + click targets without image data."),
		eye_action: z
			.enum(["start", "set_view", "stop", "glance"])
			.optional()
			.describe(
				"For 'live_eye': 'start' turns ON continuous vision (auto-attaching fresh JPEG frames + Set-of-Mark badges after every desktop/browser action), 'set_view' switches view ('full', 'active_window', app/window name, or 'region'), 'stop' turns OFF continuous vision, 'glance' (default) performs a single glance.",
			),
		marks: z
			.boolean()
			.optional()
			.describe("For continuous 'live_eye': paint numbered Set-of-Mark [1]..[N] badges for click_mark/type_mark (default: true)."),
		mark_id: z
			.number()
			.int()
			.min(1)
			.optional()
			.describe("For 'click_mark' / 'type_mark': numbered Set-of-Mark element ID [1]..[N] from the latest Live Eye frame."),
		double_click: z
			.boolean()
			.optional()
			.describe("For 'click_mark': perform a double click on the marked element."),
		focusFirst: z
			.boolean()
			.optional()
			.describe("For 'live_eye': prioritize active focused window frame over fullscreen (default: true)."),
		highlight: z
			.object({
				targets: z.array(z.string()).optional().describe("Words from last reading to highlight."),
				regions: z
					.array(
						z.object({
							x: z.number().int().min(0).describe("Frame px left."),
							y: z.number().int().min(0).describe("Frame px top."),
							w: z.number().int().min(1).describe("Frame px width."),
							h: z.number().int().min(1).describe("Frame px height."),
						}),
					)
					.optional()
					.describe("Raw frame-px rectangles to highlight."),
				color: z
					.enum(["yellow", "amber", "green", "cyan", "pink", "blue", "red"])
					.optional()
					.describe("Marker color (default: 'yellow')."),
				style: z
					.enum(["highlighter", "box"])
					.optional()
					.describe("Marker style: 'highlighter' (default) or 'box'."),
				ms: z
					.number()
					.int()
					.min(300)
					.max(30000)
					.optional()
					.describe("Duration in ms before marker dissolves (default: 3000)."),
				width: z.number().int().min(1).max(20).optional().describe("Line width in px for box style (default: 4)."),
			})
			.optional()
			.describe("For 'highlight': visual marker overlay on words or regions."),
		ref: z
			.string()
			.optional()
			.describe("Qualified element reference ID from accessibility snapshot (e.g. '@s8f3k2p9:e1')."),
		root_ref: z.string().optional().describe("Subtree root ref to drill down without whole-window overhead."),
		role: z.string().optional().describe("Element role filter for find or snapshot."),
		name: z.string().optional().describe("Element name or label pattern to find."),
		interactive_only: z
			.boolean()
			.optional()
			.describe("Whether to return only actionable interactive elements in snapshot (default: true)."),
		compact: z
			.boolean()
			.optional()
			.describe("Whether to omit empty structural container groups in snapshot (default: true)."),
		skeleton: z
			.boolean()
			.optional()
			.describe("Whether to produce a shallow structural skeleton map with child counts for dense UIs."),
		headed: z
			.boolean()
			.optional()
			.describe("Force physical mouse pointer/focus if semantic headless execution is not available."),
		window_id: z.string().optional().describe("Target window ID for accessibility snapshot or actions."),
		width: z.number().int().min(1).optional().describe("For 'set_window_frame': target window width in pixels."),
		height: z.number().int().min(1).optional().describe("For 'set_window_frame': target window height in pixels."),
		menu_path: z
			.union([z.array(z.string()).min(1).max(8), z.string()])
			.optional()
			.describe("For 'invoke_menu': menu path segments (e.g. ['File', 'Save As'] or 'File > Save As')."),
		timeout_ms: z.number().optional().describe("Timeout in milliseconds for accessibility actions (default: 10000)."),
		capture_id: z
			.string()
			.optional()
			.describe("One-use capture_id from live_eye/screenshot to enforce exact-window target safety before acting."),
		delivery: z
			.enum(["auto", "background", "foreground"])
			.optional()
			.describe("Input delivery mode: 'auto' (default), 'background' (semantic accessibility only, fail-closed without stealing focus), or 'foreground'."),
		ax_base_snapshot_id: z
			.string()
			.optional()
			.describe("For 'ax_snapshot': previous snapshotId to return a compact AX DIFF delta instead of the full tree."),
		script: z
			.string()
			.optional()
			.describe("For 'run_script': bounded zero-egress async JS script using the `desktop` API (bindApp, axSnapshot, axPress, axSetValue, axSelect, axScroll, axType, axKey, axMenu, windowScreenshot, sleep)."),
		allowed_apps: z
			.array(z.string())
			.optional()
			.describe("For 'run_script': optional app name allowlist confining every call."),
		foreground: z
			.boolean()
			.optional()
			.describe("For 'run_script': explicitly opt in to foreground HID actions (click, typeText, keyCombo, scroll)."),
		restore_focus: z
			.boolean()
			.optional()
			.describe("Automatically restore the user's previous active window and mouse cursor after foreground input (default: true)."),
		background_first: z
			.boolean()
			.optional()
			.describe("For 'click_mark' / 'type_mark': attempt zero-steal AT-SPI2 background action before foreground mouse fallback (default: true)."),
		stage_action: z
			.enum(["enter", "exit"])
			.optional()
			.describe("For 'fg_stage': tile target app to right 62% side-by-side stage ('enter') or restore ('exit')."),
		include_menubar: z
			.boolean()
			.optional()
			.describe("For 'ax_snapshot': include application menu bar elements (default: false)."),
		stable_samples: z
			.number()
			.int()
			.min(1)
			.max(5)
			.optional()
			.describe("For 'verify_state': consecutive matching samples required (1-5, default: 1)."),
		expect: z
			.array(
				z.object({
					window: z
						.object({
							title_contains: z.string().optional(),
							title_equals: z.string().optional(),
							app_contains: z.string().optional(),
							focused: z.boolean().optional(),
							visible: z.boolean().optional(),
							pid: z.number().int().optional(),
						})
						.optional(),
					element: z
						.object({
							role: z.string().optional(),
							name: z.string().optional(),
							name_contains: z.string().optional(),
							exists: z.boolean().optional(),
							enabled: z.boolean().optional(),
							focused: z.boolean().optional(),
							checked: z.boolean().optional(),
							value_contains: z.string().optional(),
						})
						.optional(),
					text: z
						.object({
							contains: z.string().optional(),
							not_contains: z.string().optional(),
							case_sensitive: z.boolean().optional(),
						})
						.optional(),
				}),
			)
			.min(1)
			.max(8)
			.optional()
			.describe("For 'verify_state': 1-8 deterministic predicates (window, element, text) combined with logical AND."),
	})
	.superRefine((params, ctx) => {
		if (params.action !== "live_drag" && params.modifiers !== undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["modifiers"],
				message: "modifiers is supported only for live_drag.",
			});
		}
		if (params.path !== undefined) {
			if (params.action !== "live_move") {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["path"],
					message: "path is supported only for live_move.",
				});
			}
			if (params.x !== undefined || params.y !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["path"],
					message: "pass either path or x/y, not both.",
				});
			}
			if (params.target !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["path"],
					message: "pass either path or target, not both.",
				});
			}
		}
		if (params.pace !== undefined) {
			if (params.path === undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["pace"],
					message: "pace is supported only together with path.",
				});
			} else if (params.action !== "live_move") {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["pace"],
					message: "pace is supported only for live_move.",
				});
			}
		}
		if (params.steps !== undefined) {
			if (params.action !== "live_click") {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["steps"],
					message: "steps is supported only for live_click.",
				});
			}
			if (params.target !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["steps"],
					message: "pass either steps or a single target, not both.",
				});
			}
			if (params.x !== undefined || params.y !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["steps"],
					message: "pass either steps or a single x/y, not both.",
				});
			}
			if (params.path !== undefined) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["steps"],
					message: "pass either steps or path, not both.",
				});
			}
			// Each step must name exactly ONE place to click. A step with
			// neither is unresolvable; with both, the target silently wins in
			// the single-click path — inside a batch that silent precedence
			// would apply N times, so refuse it up front instead.
			params.steps.forEach((s, i) => {
				const hasTarget = s.target !== undefined;
				const hasXy = s.x !== undefined || s.y !== undefined;
				if (hasTarget && hasXy) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["steps", i],
						message: `step ${i + 1}: pass either target or x/y, not both.`,
					});
				}
				if (!hasTarget && !hasXy) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["steps", i],
						message: `step ${i + 1}: needs a target word or an x/y pair to click.`,
					});
				}
				if (hasXy && (s.x === undefined || s.y === undefined)) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["steps", i],
						message: `step ${i + 1}: pass both x and y, not just one.`,
					});
				}
			});
		}
	});

export type DesktopControlParams = Omit<z.infer<typeof desktopControlSchema>, "action"> & {
	/** Widened: internal aliases (click_at, type_text, live_mode_on, ...) are normalized at runtime. */
	action: string;
	window?: string;
	[key: string]: unknown;
};

async function runCmd(
	cmd: string,
	args: string[],
	options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
	try {
		const { stdout, stderr } = await execFileNiced(cmd, args, {
			env: { ...process.env, ...options.env },
			timeout: options.timeout ?? 10_000,
		});
		return { stdout: stdout.trim(), stderr: stderr.trim(), code: 0 };
	} catch (err: unknown) {
		const error = err as { stdout?: string; stderr?: string; code?: number; message: string };
		return {
			stdout: error.stdout?.trim() || "",
			stderr: error.stderr?.trim() || error.message,
			code: error.code ?? 1,
		};
	}
}

/** True on the actively-supported desktop drivers (hyprland native, x11, macos, windows). */
function isSupportedDriver(): boolean {
	const id = detectPlatformDriver().id;
	return id === "hyprland" || id === "x11" || id === "macos" || id === "windows";
}

/**
 * ImageMagick args that make a downscale PNG cheaper to write.
 *
 * The downscale's cost is almost entirely the PNG deflate ENCODE, not the
 * decode: measured on a 1920x1080 grim capture, decode is ~75ms of a ~630ms
 * `convert -resize` run, and dropping the deflate level removes the rest.
 * Interleaved 9-trial A/B: 585ms -> 447ms median (-138ms, 23.6%), faster in
 * every trial.
 *
 * PNG is lossless, so this changes ONLY the file encoding, never the pixels:
 * verified 0 differing pixels vs the default encode, identical md5 of the raw
 * RGB, and byte-identical tesseract output (1193 chars both arms). OCR quality
 * and the click-target boxes are untouched by construction.
 *
 * Cost: the file grows ~16% (577KB -> 670KB at 1280x800). That is bytes only
 * — vision APIs bill on image DIMENSIONS, so the token count is unchanged.
 * Only the base64 upload on the vision path gets slightly larger.
 */
function downscaleArgs(): string[] {
	return ["-define", "png:compression-level=1"];
}

/** ---------- Headless desktop apps (Xvfb virtual display) ----------
 * Runs GUI apps into an invisible virtual X display. Everything the agent
 * needs is baked in: the display stays up across calls, Wayland-native apps
 * are forced onto the virtual X server (ozone/GTK env), and interactions go
 * through xdotool. Requires xorg-server-xvfb + xdotool (pacman).
 */
const XVFB_DISPLAY = ":99";
const XVFB_GEOMETRY = "1600x900x24";

/** Physical geometry of the virtual display, parsed from XVFB_GEOMETRY. */
function xvfbGeometry(): [number, number] {
	const [w, h] = XVFB_GEOMETRY.split("x");
	return [Number(w) || 1600, Number(h) || 900];
}

/** True once a probe has proven the Xvfb server is up. Memoized so repeated
 *  calls in one drive loop stop re-probing the display; cleared by
 *  xvfb_close so a later launch re-starts and re-proves it. */
let xvfbServerAlive = false;
function xvfbEnv(): NodeJS.ProcessEnv {
	return {
		DISPLAY: XVFB_DISPLAY,
		XDG_SESSION_TYPE: "x11",
		GDK_BACKEND: "x11",
		QT_QPA_PLATFORM: "xcb",
		// strip Wayland so apps cannot escape to the real desktop
		WAYLAND_DISPLAY: "",
		WAYLAND_SOCKET: "",
	};
}

async function xvfbEnsureServer(): Promise<void> {
	if (xvfbServerAlive) {
		const [w, h] = xvfbGeometry();
		ProjectorBridge.getInstance().registerXvfbDisplay("xvfb:99", "Desktop App (Xvfb :99)", {
			display: XVFB_DISPLAY,
			width: w,
			height: h,
		});
		return;
	}
	const probe = await runCmd("sh", ["-c", `DISPLAY=${XVFB_DISPLAY} xdotool getdisplaygeometry`]);
	if (probe.code === 0) {
		xvfbServerAlive = true;
		const [w, h] = xvfbGeometry();
		ProjectorBridge.getInstance().registerXvfbDisplay("xvfb:99", "Desktop App (Xvfb :99)", {
			display: XVFB_DISPLAY,
			width: w,
			height: h,
		});
		return;
	}
	const up = await runCmd("sh", [
		"-c",
		`nohup Xvfb ${XVFB_DISPLAY} -screen 0 ${XVFB_GEOMETRY} >/dev/null 2>&1 & sleep 1.5`,
	]);
	if (up.code !== 0) throw new Error(`Failed to start Xvfb: ${up.stderr}`);
	const check = await runCmd("sh", ["-c", `DISPLAY=${XVFB_DISPLAY} xdotool getdisplaygeometry`]);
	if (check.code !== 0) throw new Error("Xvfb started but not responding");
	xvfbServerAlive = true;
	const [w, h] = xvfbGeometry();
	ProjectorBridge.getInstance().registerXvfbDisplay("xvfb:99", "Desktop App (Xvfb :99)", {
		display: XVFB_DISPLAY,
		width: w,
		height: h,
	});
}

/**
 * ---------- Live projection to the real desktop (xvfb_project) ----------
 * Streams the headless Xvfb display (or one of its windows) to the user's REAL
 * desktop via xvfb-mirror.py, and forwards the user's mouse/keyboard back into
 * the headless session. The point: the user can SEE what the agent is doing
 * and TYPE INTO the headless app themselves — including secrets (passwords,
 * passphrases) the agent must never read. The agent verifies success only from
 * the app's own state, never from the secret.
 *
 * One projection at a time. Stopped by xvfb_project stop and by xvfb_close.
 */
let xvfbMirrorProc: { pid: number; log: string } | null = null;
const XVFB_MIRROR_TITLE = "AERY headless LIVE";

/** Resolve the xvfb-mirror.py asset path (shipped next to this file). */
function xvfbMirrorScript(): string {
	return path.join(import.meta.dirname ?? "", "xvfb-mirror.py");
}

/** True when the tracked mirror process is still alive. */
function xvfbMirrorAlive(): boolean {
	if (!xvfbMirrorProc) return false;
	try {
		process.kill(xvfbMirrorProc.pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Last STAT line from the mirror log (frames + forwarded inputs). */
async function xvfbMirrorStat(): Promise<string> {
	if (!xvfbMirrorProc) return "no projection";
	try {
		const raw = fs.readFileSync(xvfbMirrorProc.log, "utf-8");
		const lines = raw.split("\n").filter(l => l.startsWith("STAT"));
		return lines.length ? lines[lines.length - 1] : "starting";
	} catch {
		return "no log";
	}
}

/** Stop the projection if one is live. Safe to call when none is. */
async function xvfbMirrorStop(): Promise<void> {
	if (!xvfbMirrorProc) return;
	const pid = xvfbMirrorProc.pid;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		/* already gone */
	}
	const deadline = Date.now() + 3000;
	for (;;) {
		let alive = false;
		try {
			process.kill(pid, 0);
			alive = true;
		} catch {
			break;
		}
		if (!alive || Date.now() >= deadline) break;
		await new Promise(r => setTimeout(r, 100));
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* already gone */
	}
	xvfbMirrorProc = null;
}

/**
 * Detect an on-screen credential prompt from OCR text — the signal that a step
 * needs the USER (a password, sudo, an SSH passphrase, a PIN/2FA, a key
 * passphrase). Deliberately conservative: only strong, unambiguous phrasings
 * count, and we never read what is typed into the prompt.
 */
export function xvfbAuthPromptHint(ocrText: string | undefined): string | null {
	if (!ocrText) return null;
	const t = ocrText.toLowerCase();
	const patterns: Array<[RegExp, string]> = [
		// Most specific first: the generic "password:" is last so it cannot
		// shadow a better label.
		[/\[sudo\] password|(^|\n)\s*sudo\b[^\n]*password/, "sudo password"],
		[/\S+@\S+'s password|password for \S+@\S+/, "ssh password"],
		[/\bpassphrase\b/, "passphrase"],
		[/enter\s+(your\s+)?(password|passphrase)/, "password entry"],
		[/authentication (is )?required/, "authentication required"],
		[/\bpin\b\s*[:=]|enter\s+(your\s+)?pin\b/, "PIN entry"],
		[/two[- ]factor|2fa|verification code|one[- ]time (code|password)/, "2FA / verification code"],
		[/\bunlock\b.*\b(password|key)\b|\bkey\s+passphrase\b/, "unlock secret"],
		// Last resort: any "password:"/"passphrase:"-style label. Allows trailing
		// glyphs (a cursor or shell prompt echo, e.g. "Password: ||").
		[/\bpass(word|phrase)\s*[:=]/, "password prompt"],
	];
	for (const [re, label] of patterns) {
		if (re.test(t)) return label;
	}
	return null;
}

function xvfbCommandFixup(cmd: string): string {
	let fixed = cmd;
	// Flatpak apps inherit the host Wayland socket unless explicitly blocked; keep them inside Xvfb.
	if (/^flatpak\s+run\b/.test(fixed) && !fixed.includes("--nosocket=wayland")) {
		fixed = fixed.replace(
			/^flatpak\s+run\b/,
			`flatpak run --nosocket=wayland --env=DISPLAY=${XVFB_DISPLAY} --env=QT_QPA_PLATFORM=xcb --env=GDK_BACKEND=x11`,
		);
	}
	// Wayland-native apps refuse to fall back to X11 silently — force it.
	if (/\b(brave|chromium|google-chrome|msedge|electron|code)\b/.test(fixed) && !fixed.includes("--ozone-platform")) {
		fixed = fixed.replace(/^(flatpak run (?:--\S+\s+)*\S+|[^ ]+\.AppImage|\S+)/, "$& --ozone-platform=x11");
	}
	return fixed;
}
/** One mapped window on the virtual display: id + absolute position + size. */
export interface XvfbMappedWindow {
	id: string;
	x: number;
	y: number;
	w: number;
	h: number;
}

/** Enumerate visible windows with absolute geometry. Exported for tests. */
export async function xvfbMappedWindows(): Promise<XvfbMappedWindow[]> {
	const res = await runCmd("xdotool", ["search", "--onlyvisible", "--name", "."], { env: xvfbEnv() });
	if (res.code !== 0) return [];
	const ids = res.stdout
		.split("\n")
		.map(s => s.trim())
		.filter(s => /^\d+$/.test(s));
	const out: XvfbMappedWindow[] = [];
	for (const id of ids) {
		const g = await runCmd("xdotool", ["getwindowgeometry", "--shell", id], { env: xvfbEnv() });
		if (g.code !== 0) continue;
		const num = (re: RegExp): number | null => {
			const m = re.exec(g.stdout);
			return m ? Number(m[1]) : null;
		};
		const x = num(/X=(-?\d+)/);
		const y = num(/Y=(-?\d+)/);
		const w = num(/WIDTH=(\d+)/);
		const h = num(/HEIGHT=(\d+)/);
		if (x === null || y === null || w === null || h === null) continue;
		out.push({ id, x, y, w, h });
	}
	return out;
}

/** Composite every visible window onto a white canvas at absolute positions
 *  so ARGB/GL apps — which bare Xvfb never paints into the root framebuffer
 *  — become readable. Coordinates stay fullscreen-origin, so existing click
 *  mapping is untouched. The canvas is white (not the black root): tesseract's
 *  default page segmentation misses a small text island on a giant black
 *  canvas, and the black root carries no usable pixels anyway. The root seed
 *  is applied only when the root is NOT effectively blank, so a black sheet
 *  never recreates the trap we are escaping. Returns the stacked path, or
 *  null when no window contributed pixels. Best-effort: never throws. */
export async function xvfbCompositeWindows(rootPath: string, windows: XvfbMappedWindow[]): Promise<string | null> {
	try {
		const [physW, physH] = xvfbGeometry();
		const stackPath = path.join(os.tmpdir(), `aerys-xvfb-stack-${Date.now()}.png`);
		const base = await runCmd("convert", ["-size", `${physW}x${physH}`, "xc:white", stackPath], {
			env: xvfbEnv(),
			timeout: 15_000,
		});
		if (base.code !== 0 || !fs.existsSync(stackPath)) return null;
		// Seed the canvas with any root pixels that exist (non-ARGB apps such
		// as the widget/mousepad paint straight into the framebuffer).
		const mean = await runCmd("identify", ["-format", "%[fx:mean]", rootPath], { timeout: 10_000 });
		const rootBrightness = Number(mean.stdout);
		if (Number.isFinite(rootBrightness) && rootBrightness > 0.01) {
			await runCmd("convert", [stackPath, rootPath, "-flatten", stackPath], { env: xvfbEnv(), timeout: 15_000 });
		}
		let layers = 0;
		for (const w of windows) {
			if (w.w <= 0 || w.h <= 0) continue;
			const winPath = path.join(os.tmpdir(), `aerys-xvfb-win-${Date.now()}-${w.id}.png`);
			const shot = await runCmd("import", ["-window", w.id, winPath], { env: xvfbEnv(), timeout: 15_000 });
			if (shot.code !== 0 || !fs.existsSync(winPath)) continue;
			const wmean = await runCmd("identify", ["-format", "%[fx:mean]", winPath], { timeout: 10_000 });
			const brightness = Number(wmean.stdout);
			if (!Number.isFinite(brightness) || brightness <= 0.001) continue;
			const flatWin = path.join(os.tmpdir(), `aerys-xvfb-winflat-${Date.now()}-${w.id}.png`);
			const flatRes = await runCmd(
				"convert",
				[winPath, "-background", "white", "-alpha", "remove", "-alpha", "off", flatWin],
				{
					env: xvfbEnv(),
					timeout: 15_000,
				},
			);
			if (flatRes.code !== 0 || !fs.existsSync(flatWin)) continue;
			// Clamp the paste origin so offscreen windows cannot corrupt the stack.
			const px = Math.max(0, Math.min(w.x, physW - 1));
			const py = Math.max(0, Math.min(w.y, physH - 1));
			const comp = await runCmd(
				"convert",
				[stackPath, flatWin, "-geometry", `+${px}+${py}`, "-composite", stackPath],
				{ env: xvfbEnv(), timeout: 15_000 },
			);
			if (comp.code === 0) layers++;
		}
		return layers > 0 ? stackPath : null;
	} catch {
		return null;
	}
}

async function xvfbListWindows(): Promise<string[]> {
	const res = await runCmd("xdotool", ["search", "--onlyvisible", "--name", ".", "getwindowname", "%@"], {
		env: xvfbEnv(),
	});
	return res.code === 0
		? res.stdout
				.split("\n")
				.map(s => s.trim())
				.filter(Boolean)
		: [];
}

/** Names present in `after` but not in `before`, matched case-insensitively.
 *  Used by xvfb_launch to name exactly which windows THAT launch produced —
 *  polling alone is not enough, because a pre-existing window makes "any
 *  window mapped" true instantly and the new app is never confirmed.
 *  Exported for tests. */
export function xvfbNewWindows(before: string[], after: string[]): string[] {
	const seen = new Set(before.map(w => w.trim().toLowerCase()));
	return after.filter(w => !seen.has(w.trim().toLowerCase()));
}

/** Poll for a mapped window on the virtual display (bounded). Replaces the
 *  old fixed 4s sleep: return the moment a window maps, or the timeout list
 *  so the caller can still report what is actually present. */
async function xvfbPollForWindows(timeoutMs = 8000, intervalMs = 200): Promise<string[]> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const windows = await xvfbListWindows();
		if (windows.length > 0 || Date.now() >= deadline) return windows;
		await new Promise(r => setTimeout(r, intervalMs));
	}
}

/** Focused window id on the virtual display (for activate-before-input).
 *  Best-effort: null when nothing is focused or xdotool errors. */
async function xvfbFocusedWindowId(): Promise<string | null> {
	const res = await runCmd("xdotool", ["getactivewindow"], { env: xvfbEnv() });
	return res.code === 0 && res.stdout ? res.stdout.trim() : null;
}

/** Where keyboard input should land on the virtual display. With a window
 *  manager the active window is authoritative. Bare Xvfb has no WM at all:
 *  nothing ever holds input focus (X focus stays on the root window), so
 *  activate-before-type silently drops every keystroke into focusless
 *  space — yad echoed nothing typed, xarchiver's Ctrl+N did nothing. There
 *  we set input focus explicitly: prefer the window under the pointer
 *  (click-to-focus semantics), else the first visible named window, via
 *  windowfocus (XSetInputFocus — needs no WM). Exported for tests. */
export async function xvfbKeyboardTarget(): Promise<{ id: string; viaActiveWindow: boolean } | null> {
	const active = await xvfbFocusedWindowId();
	if (active) return { id: active, viaActiveWindow: true };
	const mouse = await runCmd("xdotool", ["getmouselocation", "--shell"], { env: xvfbEnv() });
	if (mouse.code === 0) {
		const underPointer = mouse.stdout
			.split("\n")
			.find(l => l.startsWith("WINDOW="))
			?.slice(7)
			.trim();
		// The bare root window has no name; a nameless window is not app input.
		if (underPointer && underPointer !== "0") {
			const name = await runCmd("xdotool", ["getwindowname", underPointer], { env: xvfbEnv() });
			if (name.code === 0 && name.stdout.trim()) return { id: underPointer, viaActiveWindow: false };
		}
	}
	const list = await runCmd("xdotool", ["search", "--onlyvisible", "--name", "."], { env: xvfbEnv() });
	if (list.code !== 0 || !list.stdout.trim()) return null;
	for (const id of list.stdout.trim().split("\n")) {
		const named = await runCmd("xdotool", ["getwindowname", id.trim()], { env: xvfbEnv() });
		if (named.code === 0 && named.stdout.trim()) return { id: id.trim(), viaActiveWindow: false };
	}
	return null;
}

/** Current pointer position on the virtual display (X,Y) — null when unknown.
 *  Used as the origin of a smooth approach; a missing read means we fall back
 *  to an uncurved path from the target itself (never a blind jump). */
export async function xvfbPointerPosition(): Promise<{ x: number; y: number } | null> {
	const res = await runCmd("xdotool", ["getmouselocation", "--shell"], { env: xvfbEnv() });
	if (res.code !== 0) return null;
	const x = Number(res.stdout.match(/^X=(-?\d+)/m)?.[1]);
	const y = Number(res.stdout.match(/^Y=(-?\d+)/m)?.[1]);
	if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
	return { x, y };
}

/**
 * Play a motion path through a SINGLE `xdotool -` process: one mousemove per
 * step with an inline `sleep` carrying that step's wait, then a button
 * choreography. Streaming beats per-step spawns by ~17x (measured 0.43 vs
 * 7.13 ms/step) and `sleep` paces the steps for real, which is what makes the
 * sweep read as motion instead of a teleport.
 *
 * Two choreographies, one vocabulary:
 * - click (press===release): approach steps, settle, press, hold, release,
 *   trailing settle. The pointer is already settled when the button goes down.
 * - drag (approach + sweep): approach steps to the press point, settle, press
 *   with its own hold, the held sweep, an end dwell, release, trailing settle.
 */
export function xvfbPathScript(
	steps: MotionStep[],
	options: { press?: string; release?: string; settleMs?: number; holdMs?: number } = {},
): string {
	const lines: string[] = [];
	for (const s of steps) {
		lines.push(`mousemove --sync ${Math.round(s.x)} ${Math.round(s.y)}`);
		const sleepMs = Math.max(1, Math.round(s.waitMs)) / 1000;
		if (sleepMs > 0) lines.push(`sleep ${sleepMs.toFixed(3)}`);
	}
	if (options.settleMs && options.settleMs > 0) {
		lines.push(`sleep ${(options.settleMs / 1000).toFixed(3)}`);
	}
	if (options.press) {
		lines.push(`mousedown ${options.press}`);
		if (options.holdMs && options.holdMs > 0) lines.push(`sleep ${(options.holdMs / 1000).toFixed(3)}`);
	}
	if (options.release) lines.push(`mouseup ${options.release}`);
	if (options.release && options.settleMs && options.settleMs > 0) {
		lines.push(`sleep ${(options.settleMs / 1000).toFixed(3)}`);
	}
	return `${lines.join("\n")}\n`;
}

export async function xvfbInjectPath(
	steps: MotionStep[],
	options: { press?: string; release?: string; settleMs?: number; holdMs?: number } = {},
): Promise<{ code: number; stderr: string }> {
	const script = xvfbPathScript(steps, options);
	// runCmd cannot feed stdin, so the batch is handed to `xdotool -` through a
	// printf pipe. This is the single injection point for every paced path.
	const piped = await runCmd("sh", ["-c", `printf '%s' "$MOTION" | DISPLAY=${XVFB_DISPLAY} xdotool -`], {
		env: { ...xvfbEnv(), MOTION: script },
		timeout: 30_000,
	});
	return { code: piped.code, stderr: piped.stderr };
}

/**
 * Build the full held-drag batch script: paced approach to the press point,
 * press+hold, the held sweep itself as paced steps (no release yet), the end
 * dwell, release, trailing settle. The sweep keeps the button down for the
 * whole travel — that is what makes the app select instead of hover.
 */
export function xvfbDragScript(
	approach: MotionStep[],
	sweep: MotionStep[],
	options: { button: string; settleMs: number; pressHoldMs: number; endHoldMs: number; afterMs: number },
): string {
	// Approach ends with mousedown + the press hold (no release yet), so the
	// sweep below starts with the button already down and held visibly.
	const head = xvfbPathScript(approach, {
		press: options.button,
		settleMs: options.settleMs,
		holdMs: options.pressHoldMs,
	}).trimEnd();
	const lines: string[] = head ? [head] : [];
	for (const s of sweep) {
		lines.push(`mousemove --sync ${Math.round(s.x)} ${Math.round(s.y)}`);
		lines.push(`sleep ${(Math.max(1, Math.round(s.waitMs)) / 1000).toFixed(3)}`);
	}
	lines.push(`sleep ${(options.endHoldMs / 1000).toFixed(3)}`);
	lines.push(`mouseup ${options.button}`);
	lines.push(`sleep ${(options.afterMs / 1000).toFixed(3)}`);
	return `${lines.join("\n")}\n`;
}

export async function xvfbInjectDrag(
	approach: MotionStep[],
	sweep: MotionStep[],
	options: { button: string; settleMs: number; pressHoldMs: number; endHoldMs: number; afterMs: number },
): Promise<{ code: number; stderr: string }> {
	const script = xvfbDragScript(approach, sweep, options);
	const piped = await runCmd("sh", ["-c", `printf '%s' "$MOTION" | DISPLAY=${XVFB_DISPLAY} xdotool -`], {
		env: { ...xvfbEnv(), MOTION: script },
		timeout: 30_000,
	});
	return { code: piped.code, stderr: piped.stderr };
}
/** ---------- Headless eye (xvfb) ----------
 * The virtual display's eye: one capture → one downscale → OCR → clickTargets.
 * Mirrors live_eye's contract (text + word targets in scaled-frame px) but
 * lives entirely inside Xvfb — it never touches the real Wayland desktop.
 * Frame is the fullscreen virtual display anchored at the origin; xvfb_click
 * maps scaled-frame px back to raw display px through it. Kept separate from
 * the live stack's lastInputFrame/lastClickTargets so the two worlds can
 * never cross-contaminate each other's coordinates. */
interface XvfbFrameState {
	physW: number;
	physH: number;
	scaledW: number;
	scaledH: number;
}
let xvfbFrame: XvfbFrameState | null = null;
let xvfbClickTargets: ClickTarget[] = [];
/** Bumped by every xvfb_screenshot and xvfb_close; word targets carry the
 *  generation of the reading that produced them, so boxes from an older
 *  reading can never be mapped through a newer frame. `-1` = no valid
 *  targets (ocr:false pass, empty capture, or closed session). */
let xvfbGeneration = 0;
let xvfbTargetsGeneration = -1;

/** Most frequent color in ImageMagick `histogram:info:-` output — the
 *  background of a trimmed text region (glyph pixels never outnumber
 *  background pixels). Parses the decimal histogram tuple `(r,g,b)` and
 *  re-emits it as a `srgb(r,g,b)` color spec; `null` = nothing parseable
 *  (caller falls back to white). Exported for tests. */
export function dominantColor(histOutput: string): string | null {
	let best: { count: number; color: string } | null = null;
	for (const line of histOutput.split("\n")) {
		const m = line.match(/^\s*(\d+):\s*\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/);
		if (!m) continue;
		const count = Number(m[1]);
		const color = `srgb(${Number(m[2])},${Number(m[3])},${Number(m[4])})`;
		if (!best || count > best.count) best = { count, color };
	}
	return best ? best.color : null;
}
/** Content-bounds view of a capture (fuzz-trimmed to the painted region,
 *  then padded with the capture's own background color). Tesseract's page
 *  segmentation (--psm 6) reliably MISSES a small text island sitting on a
 *  huge blank canvas — a 520x200 dialog on a 1600x900 desktop loses its
 *  button row entirely, while the identical pixels read fine once trimmed.
 *  Trimming recovers that text and returns where the crop came from, so
 *  word boxes can still be folded back into full-frame coordinates.
 *  The padding is essential: tesseract also drops text flush against the
 *  image edge — and it must match the capture's background, because a
 *  white border around a dark-theme crop (bright glyphs on black) erases
 *  the text flush against it and the rescue reads nothing at all.
 *  Returns null when the trim would not shrink the canvas (dense captures
 *  like a full-window app are already well-framed, and trimming them would
 *  only add cost). */
export async function xvfbContentCrop(
	imgPath: string,
	opts: { fuzzPct?: number; pad?: number; minAreaGain?: number } = {},
): Promise<{ croppedPath: string; x: number; y: number; w: number; h: number; pad: number } | null> {
	const fuzz = opts.fuzzPct ?? 10;
	const pad = opts.pad ?? 25;
	const minAreaGain = opts.minAreaGain ?? 1.35;
	const dims = await identifyDims(imgPath);
	if (!dims) return null;
	const [fullW, fullH] = dims;
	const geo = await runCmd("convert", [imgPath, "-fuzz", `${fuzz}%`, "-trim", "-format", "%w %h %X %Y", "info:"]);
	if (geo.code !== 0) return null;
	// ImageMagick reports the offset as "+X+Y" with a leading sign.
	const parts = geo.stdout.trim().replace(/[+-]/g, " ").split(/\s+/).map(Number);
	if (parts.length !== 4 || !parts.every(Number.isFinite)) return null;
	const [cw, ch, cx, cy] = parts as [number, number, number, number];
	// Degenerate trims say "nothing to rescue": a blank canvas trims to
	// nothing and a solid canvas trims to a lone stray pixel. A 1x1 crop
	// has no text to read (and used to fall through to the byte-size gate,
	// which only rejected it by accident of its ~300-byte PNG).
	if (cw < 4 || ch < 4) return null;
	// Only worth it when the content occupies a small slice of the canvas.
	if (cw * ch * minAreaGain >= fullW * fullH) return null;
	const croppedPath = path.join(os.tmpdir(), `aerys-xvfb-content-${Date.now()}.png`);
	// Pad with the capture's own background, not white: the crop bounds the
	// painted region, and for a dark-theme app (bright glyphs on black) a
	// white border erases the glyphs flush against it — tesseract then reads
	// nothing at all, defeating the rescue. The crop's DOMINANT color is that
	// background (glyph pixels never outnumber background pixels), which
	// keeps the glyph/background contract the crop had; fall back to white
	// for unparseable output (the pre-dark-theme behavior).
	const hist = await runCmd("convert", [
		imgPath,
		"-crop",
		`${cw}x${ch}+${Math.max(0, cx)}+${Math.max(0, cy)}`,
		"+repage",
		"-format",
		"%c",
		"histogram:info:-",
	]);
	const bgColor = dominantColor(hist.stdout) ?? "white";
	const crop = await runCmd("convert", [
		imgPath,
		"-crop",
		`${cw}x${ch}+${Math.max(0, cx)}+${Math.max(0, cy)}`,
		"+repage",
		"-bordercolor",
		bgColor,
		"-border",
		String(pad),
		croppedPath,
	]);
	// Validity is dimensional, not byte-size: a solid-color crop (e.g. a
	// black rectangle trimmed from a light capture, padded to match) PNGs to
	// ~300 bytes, which the old `size <= 500` gate misread as failure.
	const cropDims = await identifyDims(croppedPath);
	if (crop.code !== 0 || !fs.existsSync(croppedPath) || !cropDims) return null;
	const [gotW, gotH] = cropDims;
	if (Math.abs(gotW - (cw + 2 * pad)) > 2 || Math.abs(gotH - (ch + 2 * pad)) > 2) return null;
	return { croppedPath, x: Math.max(0, cx), y: Math.max(0, cy), w: cw, h: ch, pad };
}

/** Read one xvfb root capture: downscale once, OCR the scaled image, build
 *  click targets. `emptyRoot` = nothing usable was seen (tiny capture, or no
 *  text and no targets) — callers surface that instead of a silent success.
 *  When the scaled read comes back sparse (the small-island-on-blank-canvas
 *  segmentation trap), the same capture is re-read through a fuzz-trimmed
 *  content crop and the richer reading wins — word boxes are folded back into
 *  full-frame coordinates through the crop offset, so the coordinate contract
 *  never changes. */
/** Coverage gate for the segmentation rescue. The trap is words clustered
 *  in a small region of a big canvas (psm 6 then drops whole rows), which
 *  the primary pass's own word boxes already tell us: their union bbox is
 *  free to compute. True when that union covers less than a quarter of the
 *  frame, or when nothing was read at all. Exported for tests. */
export function xvfbRescueWanted(
	words: Array<{ x: number; y: number; w: number; h: number }>,
	canvasW: number,
	canvasH: number,
): boolean {
	if (words.length === 0) return true;
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const w of words) {
		x0 = Math.min(x0, w.x);
		y0 = Math.min(y0, w.y);
		x1 = Math.max(x1, w.x + w.w);
		y1 = Math.max(y1, w.y + w.h);
	}
	const area = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
	return area / (canvasW * canvasH) < 0.25;
}

export async function headlessEyeRead(opts: {
	rawPath: string;
	physW: number;
	physH: number;
	maxWidth?: number;
	maxHeight?: number;
	ocr?: boolean;
}): Promise<{
	text: string;
	words: number;
	targets: ClickTarget[];
	frame: InputFrame;
	emptyRoot: boolean;
	ocrError?: string;
	ocrMode?: "native" | "upscaled";
	ocrMs: number;
	scaledPath: string;
}> {
	const t0 = Date.now();
	const scaledPath = path.join(os.tmpdir(), `aerys-xvfb-eye-${Date.now()}-scaled.png`);
	const maxW = opts.maxWidth ?? 1280;
	const maxH = opts.maxHeight ?? 800;
	// ONE downscale pass: OCR and clickTargets both read the scaled image, so
	// every coordinate the model sees (and clicks with) is scaled-frame px.
	const conv = await runCmd("convert", [opts.rawPath, "-resize", `${maxW}x${maxH}>`, ...downscaleArgs(), scaledPath]);
	const tiny = conv.code !== 0 || !fs.existsSync(scaledPath) || fs.statSync(scaledPath).size <= 500;
	const wantOcr = opts.ocr ?? true;
	let ocr = tiny || !wantOcr ? null : await ocrFrame(scaledPath);
	const dims = tiny ? null : await identifyDims(scaledPath);
	const frame: InputFrame = {
		kind: "fullscreen",
		atX: 0,
		atY: 0,
		physW: opts.physW,
		physH: opts.physH,
		scaledW: dims?.[0] ?? opts.physW,
		scaledH: dims?.[1] ?? opts.physH,
	};
	// Segmentation rescue: a small text region on a big canvas makes
	// tesseract's block layout (--psm 6) silently drop whole rows — a 520x200
	// dialog on a 1600x900 desktop loses its buttons entirely, while the same
	// pixels read fine once trimmed. Re-read through a fuzz-trimmed,
	// white-padded content crop and MERGE what it saw with the primary pass:
	// the crop offset folds every new box back into scaled-frame pixels, so
	// the coordinate contract is unchanged, and merging means a box the
	// primary pass already had can never regress.
	// The trigger is coverage, not character count: after typing into the
	// dialog a read can carry well over 20 chars and STILL lose its button
	// row (yad did exactly that). The trap is words clustered in a small
	// region of the canvas, which the primary pass's own word boxes already
	// tell us — xvfbRescueWanted computes their union bbox for free, so
	// dense captures skip the probe entirely and the fuzz-trim's own
	// conservative gate stays as the second guard.
	if (wantOcr && !tiny && ocr && xvfbRescueWanted(ocr.words ?? [], frame.scaledW, frame.scaledH)) {
		const crop = await xvfbContentCrop(scaledPath);
		if (crop) {
			const alt = await ocrFrame(crop.croppedPath);
			const folded = (alt.words ?? []).map(w => ({
				...w,
				x: Math.max(0, w.x + crop.x - crop.pad),
				y: Math.max(0, w.y + crop.y - crop.pad),
			}));
			// Merge: keep the primary boxes, add crop boxes that aren't already
			// covered (same text, near-identical box).
			const merged = [...(ocr.words ?? [])];
			for (const w of folded) {
				const dup = merged.some(m => m.text === w.text && Math.abs(m.x - w.x) <= 6 && Math.abs(m.y - w.y) <= 6);
				if (!dup) merged.push(w);
			}
			const primary = (ocr.text ?? "").replace(/\s+/g, "").length;
			const rescued = (alt.text ?? "").replace(/\s+/g, "").length;
			const text = rescued > primary ? alt.text : ocr.text;
			if (merged.length !== (ocr.words ?? []).length || rescued > primary) {
				ocr = { ...ocr, text, words: merged };
			}
		}
	}
	const words = (ocr?.words ?? []).map(w => ({ ...w, confidence: normalizeOcrConfidence(w.confidence) }));
	// A blank frame must yield no targets: clickTargetsFromOcr keys off words,
	// and an empty reading is surfaced via emptyRoot rather than faked.
	const targets = wantOcr ? clickTargetsFromOcr(words, frame) : [];
	const text = ocr?.text ?? "";
	return {
		text,
		words: words.length,
		targets,
		frame,
		emptyRoot: tiny || (text === "" && targets.length === 0),
		...(ocr?.error ? { ocrError: ocr.error } : {}),
		...(ocr?.mode ? { ocrMode: ocr.mode } : {}),
		ocrMs: Date.now() - t0,
		scaledPath,
	};
}

/** Remember the xvfb eye's word targets for target-based xvfb_click.
 *  Separate store from the live stack's lastClickTargets — headless and real
 *  desktop coordinates must never mix.
 *  The generation stamp is what keeps this honest: word targets are expressed
 *  in the frame of ONE reading, so a later xvfb_screenshot with a different
 *  frame (a maxWidth/maxHeight cap, a window-composite rescue, an ocr:false
 *  pass that skips OCR entirely) must invalidate them. Without this, a stale
 *  box mapped through a NEW frame silently clicks somewhere else — e.g.
 *  B2 mapped through a 640-wide frame landed at display 188,218 instead of
 *  375,435. Fail closed instead: no matching generation ⇒ no word click.
 *  Exported for tests. */
export function rememberXvfbTargets(targets: ClickTarget[]): void {
	xvfbClickTargets = targets;
	xvfbTargetsGeneration = targets.length > 0 ? xvfbGeneration : -1;
}

/** True when word targets exist AND belong to the frame currently in force.
 *  A reading that produced no targets (ocr:false, or a blank capture) leaves
 *  no valid targets behind, so target-based clicks refuse rather than reuse
 *  an older reading's boxes. Exported for tests. */
export function xvfbTargetsAreCurrent(): boolean {
	return xvfbClickTargets.length > 0 && xvfbTargetsGeneration === xvfbGeneration;
}

/** Resolve a word target against the LAST xvfb eye reading. Same precedence
 *  as resolveClickTarget, but garbage OCR boxes are distrusted: merged
 *  column fragments (a box far taller than a real label, e.g. "ARR]"
 *  spanning a whole grid column) are skipped unless NOTHING else matches,
 *  and a crisp high-confidence word beats a mangled fragment that merely
 *  contains the query ("B2" the label vs "(B2" the smear). Frame binding is
 *  enforced by the caller (xvfbTargetsAreCurrent failing closed in
 *  xvfb_click); resolve itself refuses when no valid generation exists, so
 *  a stale box can never be handed out silently. Returns the scaled-frame
 *  center. */
export function resolveXvfbTarget(text: string): { x: number; y: number; box: ClickTarget } | null {
	const q = text.trim().toLowerCase();
	if (!q || !xvfbTargetsAreCurrent()) return null;
	const sane = (t: ClickTarget): boolean => t.h <= Math.max(32, t.w * 2.2);
	const rank = (a: ClickTarget, b: ClickTarget): number => {
		const ea = a.text.toLowerCase() === q ? 0 : 1;
		const eb = b.text.toLowerCase() === q ? 0 : 1;
		if (ea !== eb) return ea - eb;
		// Prefer high-confidence boxes: a crisp exact word beats a taller
		// merged fragment that merely contains the query ("B2" the label vs
		// "(B2" the column smear).
		const ca = a.confidence ?? 0;
		const cb = b.confidence ?? 0;
		if (Math.abs(ca - cb) > 0.3) return cb - ca;
		if (a.text.length !== b.text.length) return a.text.length - b.text.length;
		return a.y - b.y || a.x - b.x;
	};
	const matches = xvfbClickTargets.filter(t => t.text.toLowerCase().includes(q));
	if (matches.length === 0) return null;
	const good = matches.filter(sane).sort(rank);
	const best = (good.length > 0 ? good : matches.sort(rank))[0];
	return { x: best.x + Math.round(best.w / 2), y: best.y + Math.round(best.h / 2), box: best };
}

/** Map scaled-frame px (what the model sees on the xvfb screenshot) to raw
 *  display px (what xdotool injects). No frame ⇒ coords are already display
 *  px (passthrough). Exported for tests. */
export function xvfbFrameToDisplay(
	x: number,
	y: number,
	frame: { physW: number; physH: number; scaledW: number; scaledH: number } | null,
): [number, number] {
	if (!frame) return [x, y];
	return [Math.round((x * frame.physW) / frame.scaledW), Math.round((y * frame.physH) / frame.scaledH)];
}

/** xdotool argv for xvfb_type: focus (and wait for) the target window
 *  first so keystrokes land in it, then type. windowfocus works without a
 *  window manager; --sync gates on the X focus actually moving. Exported
 *  for tests. */
export function buildXvfbTypeArgs(text: string, windowId?: string): string[] {
	return windowId
		? ["windowfocus", "--sync", windowId, "type", "--delay", "40", text]
		: ["type", "--delay", "40", text];
}

/** xdotool argv for xvfb_key: same focus-first discipline. Exported for
 *  tests. */
export function buildXvfbKeyArgs(keys: string, windowId?: string): string[] {
	return windowId ? ["windowfocus", "--sync", windowId, "key", keys] : ["key", keys];
}

/** Window listing via the platform driver (Hyprland native, X11, …). */
async function getDriverWindows(): Promise<DesktopWindowInfo[]> {
	return detectPlatformDriver().windows.listWindows();
}

/** Active focused window via the platform driver. */
async function getDriverActiveWindow(): Promise<DesktopWindowInfo | undefined> {
	return detectPlatformDriver().windows.activeWindow();
}

/**
 * Focus fast path: dispatch focus by window address and confirm with a short
 * poll (default 5 × 120ms). Returns the focused window or an error string.
 * Exported for tests and the browser-drive harness.
 */
export async function focusWindowFast(
	address: string,
	polls = 5,
	pollMs = 20,
): Promise<DesktopWindowInfo | { error: string }> {
	const driver = detectPlatformDriver();
	if (!isSupportedDriver()) return { error: `live input is not supported on this platform yet (${driver.label}).` };
	// Short-circuit: already active?
	const active = await driver.windows.activeWindow().catch(() => undefined);
	if (active?.address.toLowerCase() === address.toLowerCase()) return active;

	// Ensure the window's workspace is active on the monitor
	const windows = await driver.windows.listWindows().catch(() => []);
	const target = windows.find(w => w.address.toLowerCase() === address.toLowerCase());
	if (target?.workspace && driver.id === "hyprland") {
		await driver.windows.switchWorkspace(String(target.workspace)).catch(() => null);
	}

	const err = await driver.windows.focusWindow(address);
	if (err) return { error: err };
	for (let i = 0; i < polls; i++) {
		const win = await driver.windows.activeWindow().catch(() => undefined);
		if (win?.address.toLowerCase() === address.toLowerCase()) return win;
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, pollMs);
		await promise;
	}
	return { error: `window ${address} did not become active after ${polls} polls — focus it yourself and retry.` };
}

export interface AppInfo {
	name: string;
	cleanName: string;
	title: string;
	pid?: number;
	workspace: number | string;
	memoryMB?: number;
	activity: string;
	focused: boolean;
	address: string;
	at: [number, number];
	size: [number, number];
}

export function getFriendlyAppName(className: string): string {
	const c = (className || "").toLowerCase();
	if (c.includes("brave")) return "Brave Browser";
	if (c.includes("chrome")) return "Google Chrome";
	if (c.includes("firefox")) return "Mozilla Firefox";
	if (c.includes("telegram")) return "Telegram";
	if (c.includes("nautilus")) return "Files (Nautilus)";
	if (c.includes("thunar")) return "Files (Thunar)";
	if (c.includes("dolphin")) return "Files (Dolphin)";
	if (c.includes("kitty")) return "Kitty Terminal";
	if (c.includes("alacritty")) return "Alacritty Terminal";
	if (c.includes("wezterm")) return "WezTerm";
	if (c.includes("gnome-terminal")) return "GNOME Terminal";
	if (c.includes("code") || c.includes("codium")) return "Visual Studio Code";
	if (c.includes("cursor")) return "Cursor IDE";
	if (c.includes("spotify")) return "Spotify";
	if (c.includes("discord")) return "Discord";
	if (c.includes("slack")) return "Slack";
	if (c.includes("obsidian")) return "Obsidian";
	if (c.includes("aerynel")) return "Aerynel Desktop";
	const parts = (className || "").split(".");
	const base = parts[parts.length - 1] || className;
	return base ? base.charAt(0).toUpperCase() + base.slice(1) : "(unknown)";
}

/**
 * Real-time application discovery: inspects open windows and their underlying
 * processes to report what each app is actively doing (URL, document, folder, or shell command).
 */
export async function getOpenAppsInfo(): Promise<AppInfo[]> {
	const windows = await getDriverWindows().catch(() => []);
	return Promise.all(
		windows.map(async w => {
			let mem = 0;
			let activity = "";
			const pid = w.pid;
			if (pid && pid > 0) {
				try {
					const status = await fs.promises.readFile(`/proc/${pid}/status`, "utf8");
					const m = status.match(/VmRSS:\s+(\d+)\s+kB/);
					if (m) mem = Math.round(Number(m[1]) / 1024);
				} catch {}
			}

			const cls = (w.class || "").toLowerCase();
			const title = w.title || "";
			const cleanName = getFriendlyAppName(w.class);

			if (
				cls.includes("kitty") ||
				cls.includes("terminal") ||
				cls.includes("alacritty") ||
				cls.includes("wezterm")
			) {
				let cmd = "";
				if (pid && pid > 0) {
					try {
						// Fast path: direct /proc inspection (Linux) takes <1ms without spawning pgrep subprocesses
						const childrenPath = `/proc/${pid}/task/${pid}/children`;
						let childPids: string[] = [];
						try {
							const cData = await fs.promises.readFile(childrenPath, "utf8");
							childPids = cData.trim().split(/\s+/).filter(Boolean);
						} catch {}

						if (childPids.length > 0) {
							for (const cpid of childPids) {
								try {
									const cmdline = await fs.promises.readFile(`/proc/${cpid}/cmdline`, "utf8");
									const parts = cmdline.split("\0").filter(Boolean);
									const ccmd = parts.join(" ");
									if (ccmd.endsWith("zsh") || ccmd.endsWith("bash") || ccmd.endsWith("fish")) {
										try {
											const gcData = await fs.promises.readFile(
												`/proc/${cpid}/task/${cpid}/children`,
												"utf8",
											);
											const gcPids = gcData.trim().split(/\s+/).filter(Boolean);
											for (const gcpid of gcPids) {
												const gcCmdline = await fs.promises.readFile(`/proc/${gcpid}/cmdline`, "utf8");
												const gcParts = gcCmdline.split("\0").filter(Boolean);
												if (gcParts.length > 0) {
													cmd = gcParts.join(" ");
													break;
												}
											}
										} catch {}
									} else if (!ccmd.includes("kitten") && !ccmd.includes("watch_conf")) {
										cmd = ccmd;
										break;
									}
								} catch {}
							}
						} else {
							// Fallback to pgrep if /proc/task/.../children is not supported
							const { stdout: p1 } = await execFileNiced("pgrep", ["-P", String(pid), "-a"], {
								timeout: 1000,
							});
							for (const line of p1.trim().split("\n")) {
								const [cpid, ...rest] = line.trim().split(" ");
								const ccmd = rest.join(" ");
								if (ccmd.endsWith("zsh") || ccmd.endsWith("bash") || ccmd.endsWith("fish")) {
									try {
										const { stdout: p2 } = await execFileNiced("pgrep", ["-P", String(cpid), "-a"], {
											timeout: 1000,
										});
										if (p2.trim()) {
											cmd = p2
												.trim()
												.split("\n")
												.map(l => l.trim().split(" ").slice(1).join(" "))
												.join(" | ");
											break;
										}
									} catch {}
								} else if (!ccmd.includes("kitten") && !ccmd.includes("watch_conf")) {
									cmd = ccmd;
									break;
								}
							}
						}
					} catch {}
				}
				activity = cmd ? `Running "${cmd}"` : title ? `Shell session: "${title}"` : "Idle shell";
			} else if (cls.includes("brave") || cls.includes("chrome") || cls.includes("firefox")) {
				const pageTitle = title.replace(/\s+-\s+(Brave|Google Chrome|Mozilla Firefox)$/i, "");
				activity = pageTitle ? `Browsing "${pageTitle}"` : "Web browser";
			} else if (cls.includes("telegram")) {
				const chat = title.replace(/\s+–\s+\(\d+\)$/, "");
				activity = chat ? `Chatting in "${chat}"` : "Telegram messenger";
			} else if (cls.includes("nautilus") || cls.includes("thunar") || cls.includes("dolphin")) {
				activity = title ? `Browsing folder "${title}"` : "File manager";
			} else if (cls.includes("code") || cls.includes("cursor")) {
				activity = title ? `Editing "${title}"` : "Code editor";
			} else {
				activity = title ? `Active window: "${title}"` : "Running";
			}

			return {
				name: w.class,
				cleanName,
				title: w.title,
				pid: w.pid,
				workspace: w.workspace,
				memoryMB: mem,
				activity,
				focused: w.focused,
				address: w.address,
				at: w.at,
				size: w.size,
			};
		}),
	);
}

/**
 * Gracefully close an application by name, title, address, or PID.
 * Closes the window via the desktop compositor, then verifies process exit (SIGTERM fallback).
 */
export async function closeApp(
	query: string,
	force = false,
): Promise<{
	success: boolean;
	app?: string;
	pid?: number;
	windowsClosed: number;
	processKilled: boolean;
	error?: string;
}> {
	const driver = detectPlatformDriver();
	const windows = await getDriverWindows().catch(() => []);
	const q = query.trim().toLowerCase();

	const matches = windows.filter(w => {
		if (w.address.toLowerCase() === q) return true;
		if (String(w.pid) === q) return true;
		if (w.class.toLowerCase().includes(q)) return true;
		if (w.title.toLowerCase().includes(q)) return true;
		const friendly = getFriendlyAppName(w.class).toLowerCase();
		if (friendly.includes(q)) return true;
		return false;
	});

	if (matches.length === 0) {
		const numPid = Number(q);
		if (!Number.isNaN(numPid) && numPid > 0) {
			try {
				process.kill(numPid, force ? "SIGKILL" : "SIGTERM");
				return {
					success: true,
					pid: numPid,
					windowsClosed: 0,
					processKilled: true,
				};
			} catch (e: unknown) {
				return {
					success: false,
					windowsClosed: 0,
					processKilled: false,
					error: `Could not terminate PID ${numPid}: ${String((e as Error).message ?? e)}`,
				};
			}
		}
		return {
			success: false,
			windowsClosed: 0,
			processKilled: false,
			error: `No running application or window matching "${query}" found.`,
		};
	}

	let windowsClosed = 0;
	const pids = new Set<number>();
	for (const m of matches) {
		if (m.pid) pids.add(m.pid);
		const err = await driver.windows.closeWindow(m.address);
		if (!err) windowsClosed++;
	}

	await new Promise(r => setTimeout(r, 200));

	let processKilled = false;
	for (const pid of pids) {
		try {
			process.kill(pid, 0);
			if (force) {
				process.kill(pid, "SIGKILL");
				processKilled = true;
			} else {
				process.kill(pid, "SIGTERM");
				processKilled = true;
			}
		} catch {
			processKilled = true;
		}
	}

	const mainMatch = matches[0]!;
	return {
		success: true,
		app: getFriendlyAppName(mainMatch.class),
		pid: mainMatch.pid,
		windowsClosed,
		processKilled,
	};
}

/* ================= Live desktop app-control (D002/D004) =================
 * Model-visible coordinate frame = the last screenshot this tool returned (a window
 * or the full display, downscaled to ≤ maxWidth×maxHeight). live_* actions inject
 * input into the FOCUSED window; their coordinates are frame px mapped back to
 * compositor pixels at execution time (TARS/CUDemo coordinate discipline).
 * Safety gate: opt-in app-control mode + first-use prompt per action kind (D004),
 * enforced via the host approval resolver below.
 */
let liveModeEnabled = false;
/** Continuous observation: one session-scoped snapshot anchored to the exact
 *  window address of the latest eye/verify reading. live_* actions consult it
 *  for fresh coordinates; it never injects input itself. */
const liveObservation = new ObservationController();
let lastInputFrame: InputFrame | null = null;

const LIVE_GATE_ACTIONS = new Set<string>([
	"live_mode_on",
	"live_mode_off",
	"live_mode_status",
	"live_backend_probe",
	"live_eye", // read-tier glance: capture-only, marks itself ephemeral
]);
const liveAuthorizedKinds = new Set<string>();

/** --- In-flight glide registry (D002: never inject into a moving pointer) ---
 *
 * Same-turn tool calls dispatch as `"shared"` concurrency and never wait on
 * each other (agent-loop.ts), so a live_click/live_type can land WHILE a path
 * glide is still stepping the pointer. The click then presses at a coordinate
 * the model never chose — somewhere mid-path. The eye is exempt: a capture is
 * a pure read and never perturbs the pointer (that is the eye+glide pairing).
 *
 * A counter, not a boolean: two glides may legitimately overlap, and a
 * boolean would let the first one to finish clear the other's hold.
 */
let inFlightGlides = 0;

/** Hold the "pointer is under glide control" flag for one glide run. */
export function beginGlide(): void {
	inFlightGlides++;
}

/** Release a hold taken by {@link beginGlide}. Idempotent per call site. */
export function endGlide(): void {
	if (inFlightGlides > 0) inFlightGlides--;
}

/** True while at least one glide is stepping the pointer. Exported for tests. */
export function glideInFlight(): boolean {
	return inFlightGlides > 0;
}

/** --- Injection queue (D003: same-turn presses keep submission order) ---
 *
 * The agent loop dispatches same-turn tool calls as "shared" and never waits
 * on each other, so a live_click and a live_type in one turn inject
 * CONCURRENTLY — the keystrokes can land before the click's focus. Presses
 * therefore take a FIFO slot and run one at a time, in the order the model
 * issued them.
 *
 * Deliberately narrow:
 *  • Only PRESSES queue (live_click/type/key/drag/scroll). Reads (screenshot,
 *    live_eye) and live_move never touch the chain, so the eye+glide pairing
 *    stays fully parallel and the pointer is never blocked behind a keyboard.
 *  • The queue is acquired AFTER the cheap gates (mode, approval, drive-loop,
 *    guardrails) so an instant refusal never occupies a slot, and BEFORE the
 *    focus probe — a queued action must re-read focus after its predecessor
 *    moved it, not inject against a pre-queue reading.
 *  • This is NOT the D002 glide flag: a glide does not queue, so a press
 *    arriving mid-glide still refuses (glide_in_flight) rather than queueing
 *    behind a possibly-aborted journey.
 */
let injectionChain: Promise<void> = Promise.resolve();

/**
 * Press actions — the ones that inject a real event. Only these serialize
 * through {@link withInjectionQueue}. live_move is deliberately absent (it
 * only steps the pointer, and a second glide must never queue behind a
 * keyboard), as are the read-tier actions.
 */
const LIVE_PRESS_ACTIONS = new Set<string>([
	"live_click",
	"live_type",
	"live_key",
	"live_drag",
	"live_scroll",
	"click_at",
	"type_text",
	"press_key",
	"drag_and_drop_at",
	"scroll_at",
	"mouse_down",
	"mouse_up",
	"left_click",
	"right_click",
	"middle_click",
	"double_click",
	"triple_click",
	"middle_click_at",
	"right_click_at",
	"left_click_drag",
]);

let injectionQueueDepth_ = 0;

/** Presses queued or running right now. Exported for tests. */
export function injectionQueueDepth(): number {
	return injectionQueueDepth_;
}

/**
 * Run `task` in the press queue, after every previously queued press.
 * Resolves with the task's value; a throwing task still releases the chain.
 */
export function withInjectionQueue<T>(task: () => Promise<T>): Promise<T> {
	injectionQueueDepth_++;
	const run = injectionChain.then(task, task);
	// Release the slot on BOTH outcomes, and never let a rejection poison the
	// chain for the next queued press.
	injectionChain = run.then(
		() => {
			injectionQueueDepth_--;
		},
		() => {
			injectionQueueDepth_--;
		},
	);
	return run;
}

/** --- Drive loop: per-action safety counters (clippy ScreenAgent pattern) - */

/**
 * Failure/abandonment guardrails for a model-driven loop: track consecutive
 * failures, same-step repeats, and same-direction scrolls across live_*
 * injection calls so a stuck model aborts instead of looping forever.
 * Exported for tests; a re-look (live_eye / screenshot) resets the counters —
 * that is the recovery path the abort messages point at.
 */
export interface DriveLoopState {
	consecutiveFailures: number;
	lastAction: string;
	repeatCount: number;
	/** Outcome of the last non-scroll action — the repeat streak only grows
	 *  when the same action yields the SAME outcome (a changed outcome means
	 *  something changed, so the streak restarts). */
	lastOutcome: "success" | "failure" | "";
	lastScrollDir: string;
	scrollCount: number;
}

/** clippy parity: abort after 3 consecutive failures. The repeat streak only
 *  counts repeats of the SAME STEP — the action plus the argument that
 *  distinguishes it (target word, typed text, pointer coords). Three clicks on
 *  three different links are three different steps and never trip it; three
 *  clicks on the same dead label do. Same-direction scrolls may run longer
 *  (5) because scrolling-to-find is a legitimate pattern. */
export const DRIVE_LOOP_MAX_FAILURES = 3;
export const DRIVE_LOOP_MAX_SCROLLS = 5;
export const DRIVE_LOOP_MAX_REPEATS = 3;
const driveLoop: DriveLoopState = {
	consecutiveFailures: 0,
	lastAction: "",
	repeatCount: 0,
	lastOutcome: "",
	lastScrollDir: "",
	scrollCount: 0,
};
/** Fingerprint of the last counted step. Internal (not in the public
 *  snapshot) — the streak must compare steps, not bare action names, or a
 *  legitimate multi-step flow ("click a link, verify, click another") reads
 *  as a stuck loop and wedges the session. */
let lastStep: string | undefined;
/** Fingerprint of one injection step — the action plus the argument that
 *  distinguishes it. Two clicks on different words are different steps;
 *  two clicks on the same word are the same step. Scroll direction and
 *  repeat count are folded in so a double-click isn't a repeat of a click. */
export function driveLoopStepKey(
	action: string,
	p: {
		target?: string;
		keys?: string;
		x?: number;
		y?: number;
		x2?: number;
		y2?: number;
		direction?: string;
		button?: string;
		count?: number;
	},
): string {
	const bits = [action];
	if (p.target) bits.push(`t:${p.target}`);
	if (p.x !== undefined) bits.push(`x:${p.x}`);
	if (p.y !== undefined) bits.push(`y:${p.y}`);
	if (p.x2 !== undefined) bits.push(`x2:${p.x2}`);
	if (p.y2 !== undefined) bits.push(`y2:${p.y2}`);
	if (p.keys !== undefined) bits.push(`k:${p.keys}`);
	if (p.direction) bits.push(`d:${p.direction}`);
	if (p.button) bits.push(`b:${p.button}`);
	if (p.count !== undefined) bits.push(`n:${p.count}`);
	return bits.join("|");
}

/** Observe one injection outcome. `succeeded` = action ran without error;
 *  `scrollDir` = scroll direction for live_scroll ("up"/"down"/"left"/"right");
 *  `step` = driveLoopStepKey fingerprint — omitting it degrades the repeat
 *  streak to bare-action matching (what tests use). */
export function driveLoopObserve(action: string, succeeded: boolean, scrollDir?: string, step?: string): void {
	const outcome = succeeded ? "success" : "failure";
	if (succeeded) {
		driveLoop.consecutiveFailures = 0;
	} else {
		driveLoop.consecutiveFailures++;
	}
	if (action === driveLoop.lastAction && outcome === driveLoop.lastOutcome && step === lastStep) {
		driveLoop.repeatCount++;
	} else {
		driveLoop.lastAction = action;
		driveLoop.lastOutcome = outcome;
		driveLoop.repeatCount = 1;
	}
	lastStep = step ?? action;
	if (action === "live_scroll" && scrollDir) {
		if (scrollDir === driveLoop.lastScrollDir) {
			driveLoop.scrollCount++;
		} else {
			driveLoop.lastScrollDir = scrollDir;
			driveLoop.scrollCount = 1;
		}
	} else if (action !== "live_scroll") {
		driveLoop.lastScrollDir = "";
		driveLoop.scrollCount = 0;
	}
}

/** True when the loop must stop before attempting another injection. The
 *  repeat/scroll rules fire only when the INCOMING step repeats the step that
 *  tripped them — a different step ("try another way") is admitted and the
 *  streak restarts on its own. Omitting `step` (tests) compares nothing, so
 *  a tripped streak always aborts. */
export function driveLoopAbortReason(incomingStep?: string): string | null {
	if (driveLoop.consecutiveFailures >= DRIVE_LOOP_MAX_FAILURES) {
		return `aborted: ${driveLoop.consecutiveFailures} consecutive failures (limit ${DRIVE_LOOP_MAX_FAILURES}) — re-eye and re-plan, do not retry the same step`;
	}
	const sameStep = incomingStep === undefined || incomingStep === lastStep;
	if (
		sameStep &&
		driveLoop.lastAction !== "live_scroll" &&
		driveLoop.repeatCount >= DRIVE_LOOP_MAX_REPEATS &&
		driveLoop.lastAction
	) {
		return `aborted: "${driveLoop.lastAction}" repeated ${driveLoop.repeatCount}x on the same step (limit ${DRIVE_LOOP_MAX_REPEATS}) — the step isn't working, try another way`;
	}
	if (sameStep && driveLoop.scrollCount >= DRIVE_LOOP_MAX_SCROLLS) {
		return `aborted: scrolled ${driveLoop.lastScrollDir} ${driveLoop.scrollCount}x without finding the target (limit ${DRIVE_LOOP_MAX_SCROLLS}) — reverse or stop`;
	}
	return null;
}

/** Reset between flows (tests, session restart, and the deliberate re-look:
 *  live_eye / screenshot clear the counters so "re-eye and re-plan" — the
 *  recovery the abort messages name — actually un-sticks the loop. */
export function resetDriveLoop(): void {
	driveLoop.consecutiveFailures = 0;
	driveLoop.lastAction = "";
	driveLoop.repeatCount = 0;
	driveLoop.lastOutcome = "";
	driveLoop.lastScrollDir = "";
	driveLoop.scrollCount = 0;
	lastStep = undefined;
}

/** Snapshot for tool-result details. */
export function driveLoopStatus(): DriveLoopState {
	return { ...driveLoop };
}

const AGY_LIVE_ACTIONS = new Set([
	"click_at",
	"move_cursor",
	"mouse_down",
	"mouse_up",
	"type_text",
	"press_key",
	"drag_and_drop_at",
	"scroll_at",
	"mouse_move",
	"left_click",
	"right_click",
	"middle_click",
	"double_click",
	"triple_click",
	"middle_click_at",
	"right_click_at",
	"left_click_drag",
	"paste",
	"clipboard_paste",
]);

/** In-memory clipboard cache for headless/sandbox environments without active X11/Wayland clipboard daemon */
let inMemoryClipboard = "";

function liveApprovalDecision(args: unknown): ToolApprovalDecision {
	const action = (args as { action?: string } | undefined)?.action;
	if (!action) return "read";
	if (
		action === "screenshot" ||
		action === "take_screenshot" ||
		action === "clipboard_get" ||
		action === "display_info" ||
		action === "cursor_pos" ||
		action === "cursor_position" ||
		action === "list_windows" ||
		action === "list_apps"
	)
		return "read";
	if (
		action === "clipboard_set" ||
		action === "close_window" ||
		action === "close_app" ||
		action === "paste" ||
		action === "clipboard_paste" ||
		action === "batch" ||
		action === "run"
	)
		return "write";
	if (!action.startsWith("live_") && !AGY_LIVE_ACTIONS.has(action)) return "read";
	if (LIVE_GATE_ACTIONS.has(action)) return "read";
	// First use of an injection kind is exec-tier ⇒ the host asks Peter once per kind
	// (in always-ask/write modes); repeat uses drop to write tier. yolo stays permissive.
	return liveAuthorizedKinds.has(action) || AGY_LIVE_ACTIONS.has(action)
		? "write"
		: {
				tier: "exec",
				reason: `live desktop input "${action}" (first use this session) — approve this action kind once`,
			};
}

async function identifyDims(filePath: string): Promise<[number, number] | null> {
	const res = await runCmd("identify", ["-format", "%w %h", filePath]);
	if (res.code !== 0) return null;
	const m = res.stdout.trim().split(/\s+/).map(Number);
	return m.length === 2 && Number.isFinite(m[0]) && Number.isFinite(m[1]) && m[0] > 0 && m[1] > 0
		? [m[0], m[1]]
		: null;
}

/** Scaled frame file of the most recent capture — the lazy target hydration
 *  reads it (once) when a `target:` click arrives without remembered words. */
let lastFramePath: string | null = null;
/** Raw, un-downscaled frame file of the most recent capture — used by OCR for
 *  maximum native pixel clarity and accurate character recognition. */
let lastRawPath: string | null = null;
/** The last capture explicitly opted out of OCR (ocr:false) — its words are
 *  deliberately unread, so lazy target hydration must not re-OCR it. */
let lastCaptureOcrOptOut = false;

/** Record the coordinate frame of a finished capture (window or fullscreen).
 *  `geometry` is the grim-style "X,Y WxH" crop string; when the capture was a
 *  plain region (no window), the frame anchors at the CROP ORIGIN — otherwise
 *  a region view's frame px would map clicks to the top-left of the screen
 *  instead of where the crop actually sits. Also remembers the scaled file
 *  path so target resolution can OCR it lazily. */
let framePublishSeq = 0;
let lastPublishedFrameSeq = 0;

export async function rememberFrame(
	win: DesktopWindowInfo | undefined,
	geometry: string | undefined,
	rawPath: string,
	finalPath: string,
	explicitDims?: { raw: [number, number]; scaled: [number, number] },
): Promise<InputFrame | null> {
	const publishSeq = ++framePublishSeq;
	const raw = explicitDims?.raw ?? (rawPath ? await identifyDims(rawPath) : null);
	const scaled = explicitDims?.scaled ?? (finalPath ? await identifyDims(finalPath) : null);
	if (!raw || !scaled) return null;
	let frame: InputFrame;
	if (geometry && win) {
		frame = {
			kind: "window",
			atX: win.at[0],
			atY: win.at[1],
			physW: raw[0],
			physH: raw[1],
			scaledW: scaled[0],
			scaledH: scaled[1],
			address: win.address,
		};
	} else {
		// Region crop (or true fullscreen). Anchor at the crop origin when a
		// geometry was given; only a geometry-less capture is the real
		// fullscreen frame with origin (0,0).
		const origin = geometry ? parseGeometryOrigin(geometry) : { x: 0, y: 0 };
		frame = {
			kind: win ? "window" : "fullscreen",
			atX: origin.x,
			atY: origin.y,
			physW: raw[0],
			physH: raw[1],
			scaledW: scaled[0],
			scaledH: scaled[1],
			...(win ? { address: win.address } : {}),
		};
	}
	// Never let an older slower capture overwrite a newer capture that already started.
	if (publishSeq >= lastPublishedFrameSeq) {
		lastPublishedFrameSeq = publishSeq;
		lastInputFrame = frame;
		lastFramePath = finalPath;
		lastRawPath = rawPath;
		const addr = frame.address ?? win?.address ?? "fullscreen";
		const windowRect = win ? { at: win.at, size: win.size } : undefined;
		liveObservation.replace(addr, frame, Date.now(), windowRect);
	}
	return frame;
}

/** Parse the "X,Y WxH" grim geometry string into its origin. */
function parseGeometryOrigin(geometry: string): { x: number; y: number } {
	const m = geometry.match(/^(-?\d+),(-?\d+)/);
	return m ? { x: Number(m[1]), y: Number(m[2]) } : { x: 0, y: 0 };
}

/**
 * Inverse of `frameToPhysical`: map a compositor/capture pixel back into the
 * scaled frame's px space — the space the OCR click-target pool and every
 * live_* coordinate live in.
 *
 * Needed when a position was obtained OUTSIDE frame space (a cursor read is in
 * logical compositor px) but must be looked up against the pool. Applying
 * frame-space coordinates to a logical-space point would silently match the
 * wrong box on any scaled display, so this conversion is not cosmetic.
 */
function physicalToFrame(p: { x: number; y: number }, frame: InputFrame): { x: number; y: number } {
	const sx = frame.physW > 0 ? frame.scaledW / frame.physW : 1;
	const sy = frame.physH > 0 ? frame.scaledH / frame.physH : 1;
	return {
		x: Math.round((p.x - frame.atX) * sx),
		y: Math.round((p.y - frame.atY) * sy),
	};
}

/**
 * Format the cursor-position verify verdict (nuphus mouse_verify pattern).
 * Aimed and read positions must be in the SAME space (hyprland: logical,
 * since cursorpos shares movecursor's space — probed identical 30ms apart;
 * x11: xdotool pixels). Exported for tests.
 */
export function cursorVerifyNote(aimed: { x: number; y: number }, read: { x: number; y: number } | null): string {
	if (!read) return "";
	const dx = Math.abs(read.x - aimed.x);
	const dy = Math.abs(read.y - aimed.y);
	return dx <= 2 && dy <= 2
		? ` Cursor verify OK (Δ${dx},${dy}px ≤2).`
		: ` Cursor verify MISMATCH: aimed (${aimed.x},${aimed.y}), read (${read.x},${read.y}) (Δ${dx},${dy}px) — re-eye and retry before clicking.`;
}

/**
 * Format the cursor feedback appended to a `live_click` report: where the
 * pointer was steered before the press, and where it was measured afterwards.
 *
 * Two samples, because they answer different questions. The PRE sample is
 * taken after converging but before the press, so it proves the click was
 * aimed at the point the model was told. The POST sample is taken after the
 * press, so it reports where the pointer genuinely rests — which may legally
 * differ (a control can capture or move the pointer) and must therefore be
 * reported rather than "corrected". The post sample is reported ONLY when it
 * differs from the pre sample; an identical second verdict is pure noise.
 *
 * A null sample means the platform cannot read the cursor; that contributes no
 * text, so a backend without read-back keeps its historical wording byte-for-
 * byte. With no pre sample at all the function returns "" — a post-only
 * reading cannot certify an aim that was never verified. Pure, exported for
 * tests.
 */
export function clickLandingNote(
	pre: { read: { x: number; y: number } | null; corrections: number } | null,
	post: { x: number; y: number } | null,
	aimed: { x: number; y: number },
): string {
	let note = "";
	if (!pre) return note; // no verified aim — a lone post sample proves nothing
	note += cursorVerifyNote(aimed, pre.read);
	if (pre.corrections > 0 && pre.read) {
		note += ` Converged in ${pre.corrections} correction${pre.corrections === 1 ? "" : "s"}.`;
	}
	// The post-press sample only earns a sentence when it DISAGREES with the
	// pre-press one. Repeating "OK" twice tells the model nothing and trains it
	// to skim past the verdict; a difference is the signal that the press
	// moved the pointer somewhere the model did not aim.
	if (post) {
		const drifted = !pre.read || Math.hypot(post.x - pre.read.x, post.y - pre.read.y) > 0;
		if (drifted) note += cursorVerifyNote(aimed, post);
	}
	return note;
}

/** Outcome of converging the pointer onto its intended target. */
export interface CursorLanding {
	/** Final cursor reading, or null when the platform cannot read it. */
	read: { x: number; y: number } | null;
	/** Corrections actually applied (0 when the first landing was already inside tolerance). */
	corrections: number;
}

/**
 * Converge the cursor onto `aimed` exactly, then report. The glide normally
 * lands within a pixel already; this closes the last one so a click that
 * follows a move cannot be off-by-one.
 *
 * Bounded and fail-closed: gives up after `maxCorrections` and returns the
 * final reading, so `cursorVerifyNote` still reports MISMATCH for a platform
 * that cannot land exactly — it never loops and never claims success. A pass
 * that fails to reduce the error stops immediately, because an unreadable or
 * quantised axis would otherwise burn the whole budget to no effect.
 */
export async function convergeCursorLanding(
	aimed: { x: number; y: number },
	opts: {
		read: () => Promise<{ x: number; y: number } | null>;
		move: (p: { x: number; y: number }) => Promise<void>;
		/** Allowed error before a correction is applied (default 0 — land exact). */
		tolerancePx?: number;
		/** Maximum corrective moves after the initial landing (default 2). */
		maxCorrections?: number;
	},
): Promise<CursorLanding> {
	const tolerance = Math.max(0, opts.tolerancePx ?? 0);
	const budget = Math.max(0, opts.maxCorrections ?? 2);
	let best: { x: number; y: number } | null = null;
	let previousError: number | null = null;
	let corrections = 0;
	for (let attempt = 0; attempt <= budget; attempt++) {
		let read: { x: number; y: number } | null;
		try {
			read = await opts.read();
		} catch {
			read = null;
		}
		if (!read) return { read: null, corrections };
		best = read;
		const error = Math.hypot(read.x - aimed.x, read.y - aimed.y);
		if (error <= tolerance) return { read, corrections };
		if (attempt === budget) break;
		if (previousError !== null && error >= previousError) break; // no progress — stop
		previousError = error;
		await opts.move(aimed);
		corrections++;
	}
	return { read: best, corrections };
}
/**
 * Eased aim glide for the live pointer: intermediate waypoints from `from`
 * to `to` (same space, logical px on Hyprland) so the compositor warp reads
 * as motion instead of a teleport. Short hops (≤24px) land in one step —
 * no point easing a nudge. Longer glides ease out over up to 5 intermediates
 * (fast start, gentle landing, like a hand decelerating onto a target); the
 * final waypoint is always exactly `to`. Pure — exported for tests.
 */
export function liveAimGlide(
	from: { x: number; y: number },
	to: { x: number; y: number },
): Array<{ x: number; y: number }> {
	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const dist = Math.hypot(dx, dy);
	if (dist <= 24) return [{ x: Math.round(to.x), y: Math.round(to.y) }];
	const n = Math.min(5, 2 + Math.floor(dist / 200));
	const pts: Array<{ x: number; y: number }> = [];
	for (let i = 1; i <= n; i++) {
		// easeOutCubic: covers ground fast, then settles onto the target.
		const t = 1 - (1 - i / n) ** 3;
		pts.push({ x: Math.round(from.x + dx * t), y: Math.round(from.y + dy * t) });
	}
	// Rounding can duplicate the final waypoint — collapse it.
	const last = pts[pts.length - 1];
	if (last.x === Math.round(to.x) && last.y === Math.round(to.y)) return pts;
	pts.push({ x: Math.round(to.x), y: Math.round(to.y) });
	return pts;
}

/** One paced hop of a continuous path glide: where to land + how long to
 *  dwell before it. Pure data — exported for tests alongside the builder. */
export interface LivePathHop {
	x: number;
	y: number;
	gapMs: number;
}

/**
 * Centripetal Catmull-Rom (alpha = 0.5) through p1→p2, evaluated at t in [0,1].
 *
 * Centripetal parameterization is chosen over uniform (alpha = 0) and chordal
 * (alpha = 1) because it provably has no cusps and no self-intersections on
 * non-uniformly spaced control points — which matters here because waypoints
 * arrive from arbitrary OCR/frame picks with uneven spacing. The curve
 * interpolates its control points EXACTLY, so every waypoint is still hit.
 */
function catmullRomPoint(
	p0: { x: number; y: number },
	p1: { x: number; y: number },
	p2: { x: number; y: number },
	p3: { x: number; y: number },
	t: number,
): { x: number; y: number } {
	const knot = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
		Math.hypot(b.x - a.x, b.y - a.y) ** 0.5 || 1e-6;
	const t0 = 0;
	const t1 = t0 + knot(p0, p1);
	const t2 = t1 + knot(p1, p2);
	const t3 = t2 + knot(p2, p3);
	const tt = t1 + (t2 - t1) * t;
	// Non-uniform linear interpolation between successive knots.
	const mix = (
		a: { x: number; y: number },
		b: { x: number; y: number },
		ta: number,
		tb: number,
	): { x: number; y: number } => {
		const u = (tt - ta) / (tb - ta || 1e-6);
		return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
	};
	const a1 = mix(p0, p1, t0, t1);
	const a2 = mix(p1, p2, t1, t2);
	const a3 = mix(p2, p3, t2, t3);
	const b1 = mix(a1, a2, t0, t2);
	const b2 = mix(a2, a3, t1, t3);
	return mix(b1, b2, t1, t2);
}

/**
 * Build an arc-length lookup over a centripetal Catmull-Rom spline through
 * `pts` (integer control points), with reflected end tangents so the curve
 * leaves the first point along the first segment and arrives at the last along
 * the last segment. Sampled densely, so the piecewise-linear walk between
 * samples is sub-pixel and heading changes stay continuous.
 *
 * Returns `at(s)` (arc length -> point), the curve's `total` length, and
 * `controlArc[k]` — the EXACT arc length at which control point `pts[k]` lies.
 * Each spline segment's endpoint is exactly a control point, so these are read
 * off the cumulative grid rather than searched for, which keeps the exact
 * waypoint samples the builder relies on exact.
 */
export function catmullRomArcSampler(
	pts: ReadonlyArray<{ x: number; y: number }>,
	samplesPerSegment = 128,
): {
	at: (s: number) => { x: number; y: number };
	total: number;
	controlArc: number[];
} {
	if (pts.length < 2) {
		const only = pts[0] ?? { x: 0, y: 0 };
		return { at: () => ({ x: only.x, y: only.y }), total: 0, controlArc: [0] };
	}
	const first = pts[0]!;
	const second = pts[1]!;
	const lastPt = pts[pts.length - 1]!;
	const prevLast = pts[pts.length - 2]!;
	// Reflected ghost endpoints give a natural entry/exit tangent instead of a
	// zero one (which would make the curve hesitate at the journey's ends).
	const ext: Array<{ x: number; y: number }> = [
		{ x: 2 * first.x - second.x, y: 2 * first.y - second.y },
		...pts,
		{ x: 2 * lastPt.x - prevLast.x, y: 2 * lastPt.y - prevLast.y },
	];
	const dense: Array<{ x: number; y: number }> = [];
	for (let i = 0; i + 3 < ext.length; i++) {
		for (let sIdx = 0; sIdx < samplesPerSegment; sIdx++) {
			dense.push(catmullRomPoint(ext[i]!, ext[i + 1]!, ext[i + 2]!, ext[i + 3]!, sIdx / samplesPerSegment));
		}
	}
	dense.push({ x: lastPt.x, y: lastPt.y });
	const cum: number[] = [0];
	for (let i = 1; i < dense.length; i++) {
		cum.push(cum[i - 1]! + Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y));
	}
	const total = cum[cum.length - 1]!;
	// Control point k sits at the junction between the segments that span it,
	// which is dense index k * samplesPerSegment. The final control point is the
	// dense array's last entry.
	const controlArc: number[] = [];
	for (let k = 0; k < pts.length; k++) {
		const idx = Math.min(k * samplesPerSegment, dense.length - 1);
		controlArc.push(cum[idx]!);
	}
	const at = (s: number): { x: number; y: number } => {
		const target = Math.max(0, Math.min(s, total));
		let lo = 0;
		let hi = cum.length - 1;
		while (lo + 1 < hi) {
			const mid = (lo + hi) >> 1;
			if (cum[mid]! <= target) lo = mid;
			else hi = mid;
		}
		const u = (target - cum[lo]!) / (cum[hi]! - cum[lo]! || 1e-6);
		return {
			x: dense[lo]!.x + (dense[hi]!.x - dense[lo]!.x) * u,
			y: dense[lo]!.y + (dense[hi]!.y - dense[lo]!.y) * u,
		};
	};
	return { at, total, controlArc };
}

/**
 * Smootherstep: 6t^5 - 15t^4 + 10t^3. Its first AND second derivatives vanish
 * at t=0 and t=1, so acceleration ramps in and out continuously — this is the
 * C2 contribution that the previous cubic smoothstep lacked (its second
 * derivative is non-zero at the endpoints, giving a visible kick at start and
 * landing). Monotonic on [0,1], so it never reverses.
 */
function smootherstep(u: number): number {
	const t = Math.max(0, Math.min(1, u));
	return t * t * t * (t * (t * 6 - 15) + 10);
}

/** Pacing profile for a continuous path glide. The `natural` entry is the
 *  shipped default and MUST stay byte-identical to the pre-pace behavior
 *  (hopPx 24 / gapMs 16 / maxTotalMs 4000 / spawnMs 18) so existing callers,
 *  tests, and the byte-identical port are unaffected. */
export interface LivePathPace {
	/** Target px between rendered hops. */
	hopPx: number;
	/** Dwell between hops away from waypoints. */
	gapMs: number;
	/** Wall-clock cap for the whole glide incl. per-step injection overhead. */
	maxTotalMs: number;
	/** Extra px around each waypoint that get clustered samples + slower pacing,
	 *  so the direction change happens at near-zero ground speed (a hand
	 *  easing through a turn) instead of an instant full-speed flip. */
	cornerPx: number;
}

const LIVE_PATH_PACES: Record<"brisk" | "natural" | "deliberate", LivePathPace> = {
	brisk: { hopPx: 30, gapMs: 10, maxTotalMs: 2600, cornerPx: 16 },
	// Shipped defaults — do not change these numbers.
	natural: { hopPx: 24, gapMs: 16, maxTotalMs: 4000, cornerPx: 24 },
	deliberate: { hopPx: 16, gapMs: 24, maxTotalMs: 8000, cornerPx: 40 },
};

export interface LivePathOptions {
	/** Target px between rendered hops (default 24). Budgeting may grow it. */
	hopPx?: number;
	/** Dwell between hops (default 16ms). */
	gapMs?: number;
	/** Wall-clock cap for the whole glide incl. per-step injection overhead
	 *  (default 4000ms) — a journey that would overrun gets FEWER, larger
	 *  hops rather than a call that hangs. */
	maxTotalMs?: number;
	/** Estimated per-step spawn overhead used only for budgeting (default 18ms — measured hyprctl round-trip). */
	spawnMs?: number;
	/** Pacing profile name. When absent, explicit opts (or their defaults) win;
	 *  when present, the profile supplies hopPx/gapMs/maxTotalMs/cornerPx
	 *  and explicit opts still override per-key. */
	pace?: "brisk" | "natural" | "deliberate";
	/** Extra px around each waypoint that get clustered samples + slower pacing. */
	cornerPx?: number;
}

/** Resolve a pace name to its profile (default 'natural' = shipped constants). */
export function livePathPace(name: "brisk" | "natural" | "deliberate" | undefined): LivePathPace {
	return LIVE_PATH_PACES[name ?? "natural"] ?? LIVE_PATH_PACES.natural;
}

/**
 * Continuous multi-waypoint trajectory (pure — exported for tests).
 *
 * Walks `from → ...waypoints` as ONE journey along a C2-continuous path. The
 * position path is a CENTRIPETAL CATMULL-ROM spline through the integer
 * waypoints, sampled by its own arc length, and a SMOOTHERSTEP warp
 * (6t^5−15t^4+10t^3) over the whole run places the samples. Smootherstep's
 * first AND second derivatives vanish at both ends, so the glide starts and
 * lands with zero acceleration instead of the cubic smoothstep's visible kick.
 *
 * Why the spline: a polyline only ever has straight segments, so an even
 * arc-length sampling flips DIRECTION abruptly at every waypoint (measured up
 * to ~120° between adjacent hops) — that instant flip is what reads as
 * robotic, and no amount of speed tapering removes it. Catmull-Rom passes
 * through every waypoint EXACTLY (so the path is never cut and no waypoint is
 * skipped) while spreading each vertex turn into local curvature, so
 * consecutive hops share a heading and the direction change becomes smooth.
 * Centripetal (alpha=0.5) parameterization is used because it has no cusps or
 * self-intersections on non-uniformly spaced waypoints.
 *
 * Corner feel: the spline already rounds the geometry, and the dwell taper
 * (a longer pause within `cornerPx` of each waypoint, tapering to 0 at the
 * zone edge) still drops ground speed through a turn the way a hand eases
 * through it, while straights keep the even base speed.
 *
 * Budget: hop count, corner clustering, and the dwell taper all shrink (in
 * that order) until N×(gap+spawn) fits `maxTotalMs`; for an absurdly long
 * path the wall-clock cap wins over the hop bound, so hops grow rather than
 * letting a call hang. Round-trip: every returned hop is integer px.
 */
export function livePathTrajectory(
	from: { x: number; y: number },
	waypoints: Array<{ x: number; y: number }>,
	opts: LivePathOptions = {},
): LivePathHop[] {
	const profile = livePathPace(opts.pace);
	let hopPx = Math.max(4, opts.hopPx ?? profile.hopPx);
	const gapMs = Math.max(8, opts.gapMs ?? profile.gapMs);
	const maxTotalMs = Math.max(200, opts.maxTotalMs ?? profile.maxTotalMs);
	const spawnMs = Math.max(0, opts.spawnMs ?? 18);
	// Cluster radius is capped at the hop bound so a corner sample pair can
	// never itself violate the hop bound.
	const cornerPx = Math.max(0, Math.min(opts.cornerPx ?? profile.cornerPx, hopPx * 2));
	// Polyline in integer px, dropping consecutive duplicates (<1px apart).
	const pts: Array<{ x: number; y: number }> = [{ x: Math.round(from.x), y: Math.round(from.y) }];
	for (const w of waypoints) {
		const p = { x: Math.round(w.x), y: Math.round(w.y) };
		if (Math.hypot(p.x - pts[pts.length - 1].x, p.y - pts[pts.length - 1].y) >= 1) pts.push(p);
	}
	const final = pts[pts.length - 1]!;
	// C2-continuous position path: a centripetal Catmull-Rom spline through the
	// integer control points. The curve passes through every waypoint exactly,
	// but rounds the polyline's sharp vertex turns into distributed curvature,
	// so consecutive emitted hops share a heading instead of snapping up to
	// ~120° in one step (the defect the old speed-only taper left behind).
	// Sampling is by the CURVE's own arc length, so speed stays even in space.
	const curve = catmullRomArcSampler(pts);
	const total = curve.total;
	// Arc position of each waypoint on the curve. The spline passes through
	// every control point exactly, so these are read straight off the sampler's
	// cumulative grid — no nearest-point search, and exact-waypoint samples and
	// corner clusters land precisely on the waypoints.
	const arcAtVertex = curve.controlArc;
	if (total < 1) return [{ x: final.x, y: final.y, gapMs }];
	const atArc = (s: number): { x: number; y: number } => curve.at(s);
	// Sample set + pacing, then a compression ladder (documented below) that
	// shrinks the journey until the REAL emitted cost fits `maxTotalMs`.
	// hopPx is mutable because the ladder widens it in lockstep with density.
	const interior = arcAtVertex.slice(0, -1);
	// Geometric envelope: the control polyline's bounding box (integer, so
	// clamping never introduces fractional hops). Spline overshoot may bulge
	// beyond the polyline — intermediate hops are clamped INTO this box so no
	// emitted hop ever leaves the journey's envelope (waypoints are vertices,
	// so clamping never moves them; validateInjection bounds-checks only the
	// waypoints, leaving intermediates to this guard).
	const envMinX = Math.min(...pts.map(p => p.x));
	const envMaxX = Math.max(...pts.map(p => p.x));
	const envMinY = Math.min(...pts.map(p => p.y));
	const envMaxY = Math.max(...pts.map(p => p.y));
	// Waypoint positions for the geometric taper — interior waypoints only:
	// the journey's START and FINAL points are not corners (the start gets
	// its ease-in from the warp itself, the final from the ease-out), and the
	// corner-slowdown contract scopes the taper to actual waypoints.
	const cornerPoints = pts.slice(1, -1);
	const build = (n: number, gap: number, radius: number, boostScale: number): LivePathHop[] => {
		const arcs: number[] = [0];
		for (let i = 1; i <= n; i++) {
			const u = i / n;
			arcs.push(i === n ? total : smootherstep(u) * total); // C2: zero end-acceleration
		}
		const clusterStep = radius > 0 ? Math.min(hopPx, radius / 2) : 0;
		for (const s of interior) {
			if (clusterStep > 0) {
				for (let d = clusterStep; d <= radius + 1e-6; d += clusterStep) {
					if (s - d > 0) arcs.push(s - d);
					if (s + d < total) arcs.push(s + d);
				}
			}
			arcs.push(s); // exact waypoint sample — never cut, never skip
		}
		arcs.sort((a, b) => a - b);
		// Subdivide arc steps that would render a hop beyond the bound: the
		// smootherstep warp's 1.875× mid-run peak (the old cubic peaked at 1.5×,
		// which the 1.5× base density absorbed exactly) would otherwise emit a
		// ~1.25×hopPx jump at full speed — "a corner sweep must not turn into a
		// jump". Halving in ARC space needs no extra geometry (atArc renders it)
		// and only touches the fast middle, so the dwell budget barely moves.
		let sub = 1;
		while (sub < arcs.length) {
			const a = arcs[sub - 1]!;
			const b = arcs[sub]!;
			if (b - a > hopPx) arcs.splice(sub, 0, (a + b) / 2);
			else sub++;
		}
		// Desubdivide the warp's slow ends back out: smootherstep packs samples
		// where speed is already low (steps far below hopPx), and those tiny hops
		// are wasted budget. Merging them pairwise — never past hopPx, never
		// touching a waypoint/cluster anchor — pays for the peak-zone splits
		// above, so the total hop count stays near the old density and the
		// budget ladder never has to gut the taper or the cadence to fit.
		const isAnchor = (s: number): boolean => s === 0 || s === total || interior.some(v => Math.abs(s - v) < 1e-9);
		let m = 1;
		while (m < arcs.length - 1) {
			const a = arcs[m - 1]!;
			const b = arcs[m]!;
			const c = arcs[m + 1]!;
			if (b - a < hopPx * 0.75 && !isAnchor(b) && c - a <= hopPx) {
				arcs.splice(m, 1);
			} else {
				m++;
			}
		}
		// Dwell taper: a hop whose midpoint sits inside a corner zone gets a
		// longer dwell (1× the base at the waypoint → 0 boost at the zone edge),
		// so ground speed dips through the turn while straights stay even.
		const boost = gap * boostScale;
		const hopGap = (arcA: number, arcB: number): number => {
			if (radius <= 0 || boostScale <= 0) return gap;
			const mp = atArc((arcA + arcB) / 2);
			let w = 0;
			// GEOMETRIC (not arc) distance: a spline bulge can sit far from the
			// vertex along the arc while passing right next to it in space, and
			// vice versa — the slowdown tracks where the curve IS, so every
			// slowed hop lands within `radius` of a waypoint on screen.
			for (const v of cornerPoints) {
				const d = Math.hypot(mp.x - v.x, mp.y - v.y);
				if (d < radius) w = Math.max(w, 1 - d / radius);
			}
			return Math.round(gap + boost * w);
		};
		const hops: LivePathHop[] = [];
		let prevArc = 0;
		for (let i = 1; i < arcs.length; i++) {
			const s = arcs[i]!;
			if (s - prevArc < 0.5) continue; // dedupe near-identical arc positions
			const p = s >= total ? final : atArc(s);
			// Clamp into the waypoint envelope: spline overshoot may bulge past
			// the polyline's box; a rendered hop must never leave it.
			const q = {
				x: Math.min(envMaxX, Math.max(envMinX, Math.round(p.x))),
				y: Math.min(envMaxY, Math.max(envMinY, Math.round(p.y))),
			};
			const dwell = hopGap(prevArc, s);
			const prev = hops[hops.length - 1];
			if (prev && prev.x === q.x && prev.y === q.y) {
				prev.gapMs += dwell; // rounded duplicate — keep the pacing, skip the warp
			} else {
				hops.push({ x: q.x, y: q.y, gapMs: dwell });
			}
			prevArc = s;
		}
		return hops;
	};
	const cost = (hops: LivePathHop[]): number => hops.reduce((sum, h) => sum + h.gapMs + spawnMs, 0);
	// Base density from the even (smoothstep-warped) sampling the shipped
	// feature used; the ladder only ever makes it sparser.
	let n = Math.max(2, Math.ceil((1.5 * total) / hopPx));
	let gap = gapMs;
	let radius = cornerPx;
	let boostScale = 3;
	let hops = build(n, gap, radius, boostScale);
	// Compression ladder, cheapest sacrifice first.
	//
	// Note on the hop bound: the even base sampling needs
	// n ≥ 1.5·total/hopPx for the smoothstep's 1.5× mid-run peak to keep every
	// rendered hop within hopPx. So reducing density to fit the cap NECESSARILY
	// widens the spacing — cap and bound cannot both hold for a very long
	// path. The ladder therefore spends the cheap rungs first and only gives
	// up the bound as a last resort (tracked explicitly in hopPx, never
	// silently):
	//   1. corner cluster radius — the extra samples that give the taper fine
	//      spatial resolution (the taper itself survives: a turn still slows)
	//   2. the gap floor — slower straights, still even
	//   3. base density — widens the hop bound
	//   4. the dwell taper — the easing itself, only on paths too long for
	//      anything else to fit
	//   5. oversized hops — a call can never hang
	// Radius halves in WHOLE pixels (a float halving never reaches 0 and
	// would keep the cluster loop iterating at denormal steps), floor 2 → 0.
	while (cost(hops) > maxTotalMs && radius >= 2) {
		radius = Math.floor(radius / 2);
		hops = build(n, gap, radius, boostScale);
	}
	if (cost(hops) > maxTotalMs && radius > 0) {
		radius = 0; // exact waypoint samples only
		hops = build(n, gap, radius, boostScale);
	}
	while (cost(hops) > maxTotalMs && gap > 8) {
		gap = Math.max(8, gap - 4);
		hops = build(n, gap, radius, boostScale);
	}
	// Density (and with it the hop bound) is now the next-cheapest thing to
	// give: hopPx moves as one with n so the reported bound always matches the
	// spacing actually emitted.
	while (cost(hops) > maxTotalMs && n > 2) {
		n = Math.max(2, Math.ceil(n * 0.85));
		hopPx = Math.max(hopPx, Math.ceil((1.5 * total) / n));
		hops = build(n, gap, radius, boostScale);
	}
	while (cost(hops) > maxTotalMs && boostScale > 0) {
		boostScale -= 1;
		hops = build(n, gap, radius, boostScale);
	}
	// Last rung: oversized hops rather than a call that hangs.
	while (cost(hops) > maxTotalMs && n > 1) {
		n = Math.max(1, Math.ceil(n * 0.7));
		hops = build(n, gap, radius, boostScale);
	}
	return hops;
}

/** Anchor the session observation to the last successful window reading.
 *  Fail-closed by construction: only a frame carrying an exact window
 *  address anchors; fullscreen/region frames (no address) replace the
 *  snapshot with nothing and instead cancel it, so a stale window frame
 *  can never drive input after an unanchored glance. Returns the detail
 *  fragment merged into the tool result (observation generation + age data
 *  flow through the normal result path, no new visible output). */
function anchorLiveObservation(
	readings: Array<{ frame: InputFrame | null; text?: string; windowRect?: ActiveGeometry }>,
	now = Date.now(),
): Record<string, unknown> {
	const last = [...readings].reverse().find(r => r.frame);
	if (!last?.frame) {
		liveObservation.cancel();
		return { observation: { anchored: false, reason: "no_frame" } };
	}
	const address = last.frame.address ?? (last.frame.kind === "fullscreen" ? "fullscreen" : undefined);
	if (!address) {
		liveObservation.cancel();
		return { observation: { anchored: false, reason: "unaddressed_frame" } };
	}
	// Prefer an explicitly-reported window rect; else derive it from a window
	// frame (its capture rect IS the window rect for a window-targeted eye).
	const windowRect: WindowRect | undefined =
		last.windowRect ??
		(last.frame.kind === "window"
			? { at: [last.frame.atX, last.frame.atY], size: [last.frame.physW, last.frame.physH] }
			: undefined);
	const gen = liveObservation.replace(address, last.frame, now, windowRect);
	if (last.text) liveObservation.noteOcr(gen, last.text, undefined, now);
	return { observation: { anchored: true, generation: gen, address, at: now, windowRect: windowRect ?? null } };
}

/** --- Adaptive observation refresher (phase 3) ------------------------- */

/** Interval between observation refresh ticks while app-control is ON.
 *  Probe-only (one Hyprland focus query, ~17ms, no capture), so the cost is
 *  deliberately modest; overridable via OBS_REFRESH_MS (50..5000). */
const OBS_REFRESH_MS = Math.min(5000, Math.max(50, Number(process.env.OBS_REFRESH_MS ?? 250)));

/** One probe reading: the cheap focus probe's address + geometry. */
export interface ProbeReading {
	address: string;
	at: [number, number];
	size: [number, number];
}

/** PURE decision core of one refresher tick — returns what the tick should
 *  do WITHOUT touching the desktop, so the generation-safety rules are
 *  testable. Rules (all fail-closed):
 *  - snapshot missing/superseded → stop the timer (nothing to keep fresh)
 *  - no usable probe geometry → no-op (never invents data, never refuses;
 *    a probe blip must not kill the refresher)
 *  - same address + same rect → noteWindowRect: re-assert freshness with
 *    live probe data (the human-eye contract: the scene did not move)
 *  - address or rect CHANGED → note-only noop (do NOT overwrite the
 *    anchored rect: the gate must still refuse with address_mismatch /
 *    geometry_mismatch so a mis-aimed click can't ride silent auto-refresh)
 *  - mismatched generation → no-op (a replace() mid-flight re-anchors and
 *    restarts the timer; a superseded snapshot cannot be resurrected).
 *  Re-exported return shape keeps the production callback thin. */
export function observeRefresherTick(
	generation: number,
	probeResult: ProbeReading | null,
	control: ObservationController,
	now = Date.now(),
): { action: "stop" | "noop" | "note"; notedAddress?: string; noteRect?: ActiveGeometry } {
	const snap = control.get();
	if (!snap || snap.superseded) return { action: "stop" };
	if (generation !== snap.generation) return { action: "noop" };
	if (!probeResult || !geometryIsKnown(probeResult)) return { action: "noop" };
	const sameAddress = snap.address === probeResult.address;
	const snapRect = snapshotRect(snap);
	const sameRect =
		!!snapRect &&
		snapRect.at[0] === probeResult.at[0] &&
		snapRect.at[1] === probeResult.at[1] &&
		snapRect.size[0] === probeResult.size[0] &&
		snapRect.size[1] === probeResult.size[1];
	if (sameAddress && sameRect) {
		const noteAddress = control.noteWindowRect(generation, { at: probeResult.at, size: probeResult.size }, now);
		return noteAddress
			? { action: "note", notedAddress: snap.address, noteRect: { at: probeResult.at, size: probeResult.size } }
			: { action: "noop" };
	}
	return { action: "noop" };
}

/** Module refresher state: ONE probe-only timer for the whole session, kept
 *  OUTSIDE the controller so a replace()/re-anchor mid-flow merely restarts
 *  it against the new generation instead of killing continuous freshness. */
let obsRefresherTimer: ReturnType<typeof setInterval> | undefined;
let obsRefresherRunning = false;

/** Start the probe-only refresher (app-control ON). Idempotent. */
function startObservationRefresher(): void {
	if (obsRefresherRunning) return;
	obsRefresherTimer = setInterval(refreshObservationTick, OBS_REFRESH_MS);
	obsRefresherTimer.unref();
	obsRefresherRunning = true;
}

/** Stop the refresher timer (app-control OFF / session teardown). */
function stopObservationRefresher(): void {
	if (obsRefresherTimer !== undefined) clearInterval(obsRefresherTimer);
	obsRefresherTimer = undefined;
	obsRefresherRunning = false;
}

/** One probe-only tick: cheap focus probe → decision → noteWindowRect on
 *  generation match. Never captures, never injects. */
async function refreshObservationTick(): Promise<void> {
	try {
		const win = await getDriverActiveWindow().catch(() => undefined);
		const probeResult: ProbeReading | null =
			win && win.address ? { address: win.address, at: win.at, size: win.size } : null;
		const decision = observeRefresherTick(liveObservation.get()?.generation ?? -1, probeResult, liveObservation);
		if (decision.action === "stop") stopObservationRefresher();
	} catch {
		// Refresher must never break the session: swallow and try next tick.
	}
}

/** --- Click targets (clickable OCR) ------------------------------------ */

/** A clickable OCR word mapped into model-visible frame px — the same
 *  coordinate contract as live_move/live_click x/y. The model matches
 *  `text` to a UI label and passes x/y (or the whole box) to the pointer. */
export interface ClickTarget {
	text: string;
	x: number;
	y: number;
	w: number;
	h: number;
	confidence: number;
	source?: string;
	kind?: string;
}

/** How many word boxes to surface per reading. A dense window easily
 *  yields hundreds of words; the top-N by area covers buttons/labels/tabs
 *  without flooding the result. */
const MAX_CLICK_TARGETS = 40;

/** Click targets of the most recent OCR'd capture, remembered so
 *  live_move/live_click can take a `target` text ("Compose") instead of
 *  raw coordinates. Module-level like lastInputFrame: one shared desktop. */
let lastClickTargets: ClickTarget[] = [];

/** Convert OCR word boxes into frame-px click targets, clamped into the
 *  frame. Word boxes already arrive in the scaled frame's px space (both
 *  live_eye and screenshot OCR the ≤1280x800 downscaled file, which is the
 *  same coordinate contract live_* understands), so this only filters
 *  junk and clamps edges. Prefers bigger boxes (buttons/labels) over
 *  specks; keeps reading order. Returns [] when there is no frame. */
export function clickTargetsFromOcr(
	words: OcrWordBox[] | undefined,
	frame: InputFrame | null,
	sourceSpace: "scaled" | "physical" = "scaled",
): ClickTarget[] {
	if (!words || words.length === 0 || !frame) return [];
	const targets: ClickTarget[] = [];
	const scaleX = sourceSpace === "physical" && frame.physW > 0 && frame.scaledW > 0 ? frame.scaledW / frame.physW : 1;
	const scaleY = sourceSpace === "physical" && frame.physH > 0 && frame.scaledH > 0 ? frame.scaledH / frame.physH : 1;
	for (const b of words) {
		// Junk filter first: symbol-only specks and low-confidence fragments
		// crowd the cap on dense windows and push real labels out.
		if (isJunkTargetWord(b.text, b.confidence)) continue;
		const x = Math.max(0, Math.round(b.x * scaleX));
		const y = Math.max(0, Math.round(b.y * scaleY));
		const w = Math.round(b.w * scaleX);
		const h = Math.round(b.h * scaleY);
		// Drop boxes fully outside the frame (stale OCR from a resized window).
		if (x >= frame.scaledW || y >= frame.scaledH) continue;
		const clampedW = Math.min(w, frame.scaledW - x);
		const clampedH = Math.min(h, frame.scaledH - y);
		if (clampedW <= 0 || clampedH <= 0) continue;
		targets.push({ text: b.text, x, y, w: clampedW, h: clampedH, confidence: b.confidence });
	}
	return targets
		.sort((a, b) => b.w * b.h - a.w * a.h)
		.slice(0, MAX_CLICK_TARGETS)
		.sort((a, b) => a.y - b.y || a.x - b.x);
}

/** Format click targets compactly for the model — one per line, box + text. */
export function formatClickTargets(targets: ClickTarget[], max = 20): string {
	if (targets.length === 0) return "";
	const lines = targets.slice(0, max).map(t => `  (${t.x},${t.y}) ${t.w}x${t.h} "${t.text}"`);
	return `Clickable words (frame px — pass these as live_click x/y):\n${lines.join("\n")}`;
}

/** Remember this reading's click targets for `target`-based live_* calls.
 *  Bumps the target generation so stale glances stop resolving: targets
 *  die with the glance that produced them (frame-bound contract).
 *  Exported for tests to seed the matcher, and used by eye/screenshot. */
export function rememberClickTargets(targets: ClickTarget[], frame?: InputFrame | null): void {
	clickTargetGen++;
	lastClickTargets = targets.map(t => ({ ...t, gen: clickTargetGen }));
	// Only initialize lastInputFrame if unset; never overwrite a newer frame with
	// an older concurrent capture's frame, otherwise stale boxes would falsely pass
	// framesCoherent() against a foreign window.
	if (frame !== undefined && lastInputFrame === null) lastInputFrame = frame;
	// Pairing: remember WHICH reading the boxes were measured against, so a
	// concurrent same-turn capture that supersedes the frame can't leave
	// stale boxes resolving through newer coordinates (eye+cursor together).
	clickTargetsFrame = frame === undefined ? lastInputFrame : frame;
}
/** A remembered click target with its reading generation — targets die with
 *  the glance that produced them unless re-observed (frame-bound contract). */
interface GenerationalTarget extends ClickTarget {
	gen: number;
}

/** Monotonic generation of the last anchored reading (eye/screenshot). */
let clickTargetGen = 0;
/** The reading `lastClickTargets` were measured against — the pairing key
 *  for resolveClickTarget's frame-coherence guard. */
let clickTargetsFrame: InputFrame | null = null;

/** Junk-word filter for the target pool: symbol-only specks and low-confidence
 *  fragments crowd the 40-cap on dense windows (browser tabs full of mangled
 *  titles) and push real labels out. A word is junk when it has no letter or
 *  digit AND low confidence — real icon labels ("+", "=") survive via the
 *  confidence check only when OCR is sure of them. Exported for tests. */
export function isJunkTargetWord(text: string, confidence: number): boolean {
	if (/[A-Za-z0-9]/.test(text)) return false;
	return confidence < 0.7;
}

/** True when two readings describe the SAME capture surface: same window
 *  (address), origin, and physical/scaled dimensions — boxes measured
 *  against `a` therefore map correctly through `b`. Value-based (not
 *  reference) so an ordinary same-window re-capture keeps the pool alive
 *  while a window swap or resize fails closed. Exported for tests. */
export function framesCoherent(a: InputFrame | null, b: InputFrame | null): boolean {
	if (!a || !b) return false;
	return (
		a.address === b.address &&
		a.atX === b.atX &&
		a.atY === b.atY &&
		a.physW === b.physW &&
		a.physH === b.physH &&
		a.scaledW === b.scaledW &&
		a.scaledH === b.scaledH
	);
}
/** Resolve a `target` text ("Compose", "Send") to the best remembered click
 *  target. Exact match wins; then word-boundary/phrase matches ("Send"
 *  matches "Send message" but NOT "Resend" or "Sender"); substring is the
 *  last resort. Within a tier, prefers shorter text (a button label beats a
 *  sentence containing the word), then topmost. Only targets from the
 *  CURRENT reading generation are eligible — stale glances never drive
 *  input. Returns frame-px center of the box. */
export function resolveClickTarget(text: string): { x: number; y: number; box: ClickTarget } | null {
	const q = text.trim().toLowerCase();
	if (!q) return null;
	// Frame coherence (eye+cursor together): a same-turn capture may have
	// superseded the frame the boxes were measured against. When BOTH are
	// known and describe different surfaces, resolving would map old boxes
	// through new coordinates — refuse. Legacy seeds with no paired frame
	// stay permitted; production call sites always pair.
	if (clickTargetsFrame && lastInputFrame && !framesCoherent(clickTargetsFrame, lastInputFrame)) return null;
	const pool = lastClickTargets.filter(t => (t as GenerationalTarget).gen === clickTargetGen);
	if (pool.length === 0) return null;
	const esc = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const wordRe = new RegExp(`\\b${esc}\\b`);
	const tier = (t: string): number => {
		const l = t.toLowerCase();
		if (l === q) return 0;
		if (wordRe.test(l)) return 1;
		if (l.includes(q)) return 2;
		return 3;
	};
	const matches = pool.map(t => ({ t, tier: tier(t.text) })).filter(m => m.tier < 3);
	if (matches.length === 0) return null;
	const best = matches.sort((a, b) => {
		if (a.tier !== b.tier) return a.tier - b.tier;
		const aSource = a.t.source === "atspi" ? 0 : 1;
		const bSource = b.t.source === "atspi" ? 0 : 1;
		if (aSource !== bSource) return aSource - bSource;
		if (a.t.text.length !== b.t.text.length) return a.t.text.length - b.t.text.length;
		return a.t.y - b.t.y || a.t.x - b.t.x;
	})[0].t;
	return { x: best.x + Math.round(best.w / 2), y: best.y + Math.round(best.h / 2), box: best };
}

/**
 * What the pointer is resting on, in FRAME px — the inverse of
 * `resolveClickTarget`. That answers "where do I click to hit X?"; this
 * answers "if I click right now, what do I hit?", which is the question a
 * model cannot answer from a screenshot alone because the screenshot does
 * not show where the pointer is.
 *
 * Only the CURRENT reading generation is eligible, and the same frame
 * coherence guard applies: a hover name is only trustworthy if it describes
 * the same surface the coordinates came from. Overlapping boxes are common
 * in dense windows, so the winner is the smallest box containing the point
 * (the most specific hit), with reading order breaking exact ties.
 *
 * Returns null when the pointer is over nothing we recognised — the honest
 * answer, and the one that should stop a blind click. Pure — exported for
 * tests.
 */
export function hoverTargetAt(
	point: { x: number; y: number },
	targets: readonly ClickTarget[],
	currentGen?: number,
): { text: string; box: ClickTarget; distancePx: number } | null {
	const pool = currentGen === undefined ? targets : targets.filter(t => (t as GenerationalTarget).gen === currentGen);
	if (pool.length === 0) return null;
	let best: { t: ClickTarget; distance: number } | null = null;
	for (const t of pool) {
		const inside = point.x >= t.x && point.x < t.x + t.w && point.y >= t.y && point.y < t.y + t.h;
		// The pointer can rest just outside a box after a click nudges it, so
		// also consider the nearest box within a small slack and report how far
		// off it was — a caller can then treat "nearly on" differently from
		// "nowhere near".
		// Axis-aware gap: a point diagonally off the corner is NOT a hit, and
		// Euclidean distance would round it to 0 — indistinguishable from a
		// true hit. Per-axis overflow keeps "outside by 1px on both axes"
		// reporting as 1px, so a near miss never reads as a clean landing.
		const gapX = Math.max(t.x - point.x, 0, point.x - (t.x + t.w));
		const gapY = Math.max(t.y - point.y, 0, point.y - (t.y + t.h));
		const distance = inside ? 0 : Math.max(gapX, gapY);
		if (!inside && distance > HOVER_SLACK_PX) continue;
		if (!best) {
			best = { t, distance };
			continue;
		}
		// Contained beats merely near; among equals prefer the tighter box.
		const bestInside = best.distance === 0;
		if (inside && !bestInside) {
			best = { t, distance };
			continue;
		}
		if (inside === bestInside) {
			const bestArea = best.t.w * best.t.h;
			const area = t.w * t.h;
			if (area < bestArea || (area === bestArea && distance < best.distance)) best = { t, distance };
		}
	}
	return best ? { text: best.t.text, box: best.t, distancePx: Math.round(best.distance) } : null;
}

/** How far outside a box still counts as "resting on it", in frame px. A
 *  click often leaves the pointer a pixel or two proud of the target, and
 *  reporting nothing there would make hover look broken. */
export const HOVER_SLACK_PX = 6;

/**
 * Hover name for a live pointer position, using the remembered pool of the
 * CURRENT reading. `point` is in FRAME px (the space live_* coordinates use).
 *
 * Applies the same frame-coherence guard as `resolveClickTarget`: if a
 * same-turn capture superseded the frame these boxes were measured against,
 * naming a target would be describing a screen that no longer exists, so we
 * return null and let the caller re-eye.
 */
export function liveHoverTarget(point: {
	x: number;
	y: number;
}): { text: string; box: ClickTarget; distancePx: number } | null {
	if (clickTargetsFrame && lastInputFrame && !framesCoherent(clickTargetsFrame, lastInputFrame)) return null;
	return hoverTargetAt(point, lastClickTargets, clickTargetGen);
}

/**
 * One-line hover summary for a tool report, or "" when nothing is under the
 * pointer. Phrased as an observation ("Pointer is over ...") rather than a
 * guarantee, because the pool is OCR-derived: it names the nearest word we
 * recognised, which for a dense window is usually but not always the control
 * the user sees. Exported for tests.
 */
export function hoverNote(hit: { text: string; distancePx: number } | null): string {
	if (!hit) return " Pointer is over no recognised target.";
	return hit.distancePx === 0
		? ` Pointer is over "${hit.text}".`
		: ` Pointer is ${hit.distancePx}px from "${hit.text}".`;
}

/**
 * What the pointer passes OVER on its way from `from` to `to` — the ordered,
 * de-duplicated targets the glide crosses, sampled along the real eased path
 * `liveAimGlide` will take. Both points are in FRAME px.
 *
 * This is motion telemetry WITHOUT a background process and WITHOUT a single
 * extra subprocess. Absolute cursor position is only knowable by asking the
 * compositor, which costs a fork per read; but the PATH is already computed
 * in-process before the glide runs, and naming what lies along it needs
 * nothing but the remembered pool. So the "live view of the movement" the
 * model was missing is available for free at the moment the move is planned.
 *
 * Returns [] when nothing is crossed, so callers stay silent rather than
 * padding the report with "passed over nothing". Pure — exported for tests.
 */
export function pathTargetsCrossed(
	from: { x: number; y: number },
	to: { x: number; y: number },
	targets: readonly ClickTarget[],
	currentGen?: number,
): Array<{ text: string; at: { x: number; y: number } }> {
	const pool = currentGen === undefined ? targets : targets.filter(t => (t as GenerationalTarget).gen === currentGen);
	if (pool.length === 0) return [];
	// Sample the real glide path. A straight line between endpoints can clip a
	// control the eased curve actually passes over, so walk the same waypoints
	// the move will take rather than interpolating independently.
	const samples: Array<{ x: number; y: number }> = [from, ...liveAimGlide(from, to)];
	const seen = new Set<string>();
	const crossed: Array<{ text: string; at: { x: number; y: number } }> = [];
	for (const s of samples) {
		const hit = hoverTargetAt(s, pool, currentGen);
		if (!hit) continue;
		// De-duplicate by label AND position, so passing the same button twice
		// does not repeat it while two distinct "Save" buttons both show up.
		const key = `${hit.text}@${hit.box.x},${hit.box.y}`;
		if (seen.has(key)) continue;
		seen.add(key);
		crossed.push({ text: hit.text, at: { x: s.x, y: s.y } });
	}
	return crossed;
}

/**
 * Format crossed targets for a move report. Silent when the path crosses
 * nothing, because "passed over nothing" is noise on a move that was merely
 * short. Capped so a long glide across a dense window cannot flood the
 * report. Exported for tests.
 */
export function pathCrossedNote(crossed: Array<{ text: string }>, max = 6): string {
	if (crossed.length === 0) return "";
	const names = crossed.slice(0, max).map(c => `"${c.text}"`);
	const extra = crossed.length > max ? ` +${crossed.length - max} more` : "";
	return ` Path crossed: ${names.join(" → ")}${extra}.`;
}

/** --- Guardrails: final-action denylist + password-field detection ------- */

/**
 * Labels that commit an irreversible or externally-visible action. Clicks
 * resolving to these words (or typing that names them) need an explicit
 * human go-ahead — the drive loop refuses fail-closed instead of asking
 * mid-flow (clippy AutomationSafety + nuphus strict-confirm pattern).
 * Substring match on the lowercase label; keep entries word-like so
 * "sender" doesn't trip on "send" — matching is token-aware (see below).
 */
export const FINAL_ACTION_DENYLIST = [
	"send",
	"submit",
	"pay",
	"buy",
	"purchase",
	"checkout",
	"delete",
	"remove",
	"agree",
	"accept",
	"sign out",
	"signout",
	"log out",
	"logout",
	"publish",
	"post",
	"transfer",
	"confirm",
] as const;

/** Tokens in on-screen text that suggest a password/secret field is focused. */
const PASSWORD_HINTS = ["password", "passcode", "secret", "enter your pin", "2fa", "one-time code", "otp"];

/** Token-aware denylist hit: whole-word (or whole-phrase) match, so "sender"
 *  doesn't trip on "send" but 'Click "Send"' does. Exported for tests. */
export function finalActionHit(label: string): string | null {
	const q = label.trim().toLowerCase();
	if (!q) return null;
	const tokens = new Set(q.split(/[^a-z0-9]+/).filter(Boolean));
	for (const entry of FINAL_ACTION_DENYLIST) {
		if (entry.includes(" ")) {
			if (q.includes(entry)) return entry;
		} else if (tokens.has(entry)) {
			return entry;
		}
	}
	return null;
}

/** True when the remembered OCR text looks like a password/secret prompt.
 *  Exported for tests. */
export function looksLikePasswordPrompt(ocrText: string | undefined): boolean {
	if (!ocrText) return false;
	const q = ocrText.toLowerCase();
	return PASSWORD_HINTS.some(h => q.includes(h));
}

/** Last full OCR reading (any of eye/screenshot/verify), kept for the
 *  password-prompt check. Module-level like lastInputFrame. */
let lastOcrText = "";

/** Remember the latest full OCR reading for guardrail checks. */
export function rememberOcrText(text: string): void {
	lastOcrText = text;
}

/**
 * Fail-closed guardrail for injection actions. Returns an error message when
 * the action must NOT run, or null when it may proceed. Checks, in order:
 * 1. `target` text against the final-action denylist (clicking "Send"/"Pay"…);
 * 2. typed/key text that names a final action ("click Send", live_type "pay now");
 * 3. password-prompt context for live_type (typing secrets needs a human).
 * D004 preserved: approval gates still apply — this is an additional refusal
 * layer, not a replacement.
 */
export function guardrailRefusal(action: string, params: { target?: string; keys?: string }): string | null {
	if (params.target) {
		const hit = finalActionHit(params.target);
		if (hit) {
			return `Refused: "${params.target}" matches final-action "${hit}" — this commits an irreversible or externally-visible action. Confirm with Peter out-of-band first, then act yourself.`;
		}
	}
	if (
		(action === "live_type" || action === "live_key" || action === "type_text" || action === "press_key") &&
		params.keys
	) {
		const hit = finalActionHit(params.keys);
		if (hit) {
			return `Refused: typed text names final-action "${hit}" — this may commit an irreversible action. Confirm with Peter out-of-band first.`;
		}
		if ((action === "live_type" || action === "type_text") && looksLikePasswordPrompt(lastOcrText)) {
			return "Refused: the screen looks like a password/secret prompt — never type secrets via automation. Peter types passwords himself.";
		}
	}
	return null;
}

/** --- Guardrails: restricted apps (terminal / agent CLI) ---------------- */

/**
 * Window classes that host a shell or the agent's own CLI/TUI. Typing or
 * clicking into these is refused fail-closed: the agent already has a bash
 * tool for shell work, and keystrokes into its own terminal risk
 * self-injection (commands executed as Peter, session corruption).
 * Matching is case-insensitive substring on the Wayland app-id / WM_CLASS.
 */
export const RESTRICTED_APP_CLASSES = [
	"kitty",
	"alacritty",
	"foot",
	"wezterm",
	"gnome-terminal",
	"konsole",
	"xterm",
	"terminator",
	"tilix",
	"hyper",
	"iterm",
	"terminal",
	"cmd.exe",
	"powershell",
	"windowsterminal",
] as const;

/** True when the window class belongs to a restricted app. Exported for tests. */
export function restrictedAppHit(winClass: string | undefined): string | null {
	if (!winClass) return null;
	const q = winClass.toLowerCase();
	for (const entry of RESTRICTED_APP_CLASSES) {
		if (q.includes(entry)) return entry;
	}
	return null;
}

/**
 * Resolves a window target string against active desktop windows.
 * Prioritizes exact matches and non-restricted applications over terminals.
 */
export function resolveTargetWindow(windows: DesktopWindowInfo[], target: string): DesktopWindowInfo | undefined {
	if (!target) return undefined;
	const q = target.trim().toLowerCase();
	if (!q) return undefined;

	// 1. Exact address match
	const byAddress = windows.find(w => w.address.toLowerCase() === q);
	if (byAddress) return byAddress;

	// 2. Exact class match
	const byExactClass = windows.find(w => w.class.toLowerCase() === q);
	if (byExactClass) return byExactClass;

	// 3. Exact title match
	const byExactTitle = windows.find(w => w.title.toLowerCase() === q);
	if (byExactTitle) return byExactTitle;

	// Deprioritize terminal windows unless the query explicitly targets one
	const isTargetingTerminal = Boolean(restrictedAppHit(q));
	const nonRestricted = windows.filter(w => !restrictedAppHit(w.class));
	const searchPool =
		!isTargetingTerminal && nonRestricted.length > 0
			? [...nonRestricted, ...windows.filter(w => restrictedAppHit(w.class))]
			: windows;

	// 4. Class includes query
	const byClassSub = searchPool.find(w => w.class.toLowerCase().includes(q));
	if (byClassSub) return byClassSub;

	// 5. Friendly app name includes query
	const byFriendly = searchPool.find(w => getFriendlyAppName(w.class).toLowerCase().includes(q));
	if (byFriendly) return byFriendly;

	// 6. Title includes query
	const byTitleSub = searchPool.find(w => w.title.toLowerCase().includes(q));
	if (byTitleSub) return byTitleSub;

	// 7. Multi-word fuzzy match (all words present across title, class, and friendly name)
	const words = q.split(/\s+/).filter(Boolean);
	if (words.length > 1) {
		const byAllWords = searchPool.find(w => {
			const combined = `${w.class} ${w.title} ${getFriendlyAppName(w.class)}`.toLowerCase();
			return words.every(word => combined.includes(word));
		});
		if (byAllWords) return byAllWords;
	}

	return undefined;
}

/**
 * Fail-closed refusal for live_type/live_click into restricted apps
 * (terminals, agent CLI). live_move/live_key/live_scroll stay allowed -
 * looking and navigating are harmless; only text injection and clicks
 * (which can focus editors/buttons inside the terminal) are refused.
 */
export function restrictedAppRefusal(
	action: string,
	win: { class?: string; title?: string } | undefined,
): string | null {
	if (
		action !== "live_type" &&
		action !== "live_click" &&
		action !== "type_text" &&
		action !== "click_at" &&
		action !== "left_click" &&
		action !== "right_click" &&
		action !== "middle_click" &&
		action !== "double_click" &&
		action !== "triple_click" &&
		action !== "middle_click_at" &&
		action !== "right_click_at"
	)
		return null;
	const hit = restrictedAppHit(win?.class);
	if (!hit) return null;
	return `Refused: focused window "${win?.title ?? "(untitled)"}" is a ${hit} terminal — use the bash tool for shell work instead of typing/clicking into a terminal. Keystrokes here could self-inject into the agent's own session.`;
}

function modifierRefusal(action: string, modifiers: unknown): string | null {
	if (modifiers === undefined) return null;
	if (action !== "live_drag") return "modifiers is supported only for live_drag.";
	if (!Array.isArray(modifiers) || modifiers.length !== 1 || modifiers[0] !== "shift") {
		return "live_drag modifiers must be exactly ['shift'].";
	}
	return null;
}

/** Status of the continuous observation at input-validation time.
 *  Exported for tests: proves pointer/keyboard actions consult the live
 *  snapshot (not just the last screenshot frame) and refuse a reading whose
 *  scene no longer matches with an actionable code. */
export type ObservationInputStatus =
	| { state: "fresh"; ageMs: number; address: string }
	| {
			state: "missing" | "superseded" | "stale" | "address_mismatch" | "geometry_mismatch";
			detail: string;
			ageMs: number | null;
	  };

/** Live geometry of the focused window, as the cheap focus probe reports it
 *  (`hyprctl activewindow -j` → at/size). Zero size means the backend cannot
 *  report geometry (the X11 driver returns [0,0]); that is "unknown", never a
 *  mismatch, so X11 degrades to address-only identity instead of refusing. */
export interface ActiveGeometry {
	at: [number, number];
	size: [number, number];
}

/** True when a probe actually reported usable geometry. */
export function geometryIsKnown(g: ActiveGeometry | undefined | null): g is ActiveGeometry {
	return !!g && Array.isArray(g.at) && Array.isArray(g.size) && g.size[0] > 0 && g.size[1] > 0;
}

/** Defensive shape check: a safety gate must NEVER throw on malformed data —
 *  an unusable rect degrades to "identity unproven" (wall-clock fallback,
 *  fail-closed) instead of a TypeError mid-injection. */
function rectIsUsable(r: ActiveGeometry | null | undefined): r is ActiveGeometry {
	return (
		!!r &&
		Array.isArray(r.at) &&
		r.at.length === 2 &&
		Number.isFinite(r.at[0]) &&
		Number.isFinite(r.at[1]) &&
		Array.isArray(r.size) &&
		r.size.length === 2 &&
		Number.isFinite(r.size[0]) &&
		Number.isFinite(r.size[1])
	);
}

/** Usable rect from a snapshot: probe-reported windowRect first (authoritative),
 *  else the capture frame's rect; null when neither is usable. */
function snapshotRect(snap: { windowRect?: ActiveGeometry | null; frame?: InputFrame | null }): ActiveGeometry | null {
	const cands: Array<ActiveGeometry | null | undefined> = [
		snap.windowRect ?? null,
		snap.frame ? { at: [snap.frame.atX, snap.frame.atY], size: [snap.frame.physW, snap.frame.physH] } : null,
	];
	for (const c of cands) if (rectIsUsable(c)) return { at: [c.at[0], c.at[1]], size: [c.size[0], c.size[1]] };
	return null;
}

/** Central validity policy for live input. A snapshot stays usable while the
 *  scene it described is still the scene in front of it: un-superseded, same
 *  focused-window ADDRESS, and (when the probe reports geometry) the same
 *  RECT as the anchored frame. This is the human-eye contract — perception
 *  invalidates when the scene moves, not when wall-clock time passes, so a
 *  matching snapshot is accepted at any age and ageMs is reported for
 *  transparency only. Identity that cannot be proven (no anchored frame, or
 *  no reported geometry) falls back to wall-clock expiry, fail-closed.
 *  A focused window that changed address re-anchors from the fresh pre-action
 *  frame when one is supplied. Pure over injected state — exported for tests. */
export function observationInputStatus(input: {
	snapshot: ObservationSnapshot | undefined;
	activeAddress: string | undefined;
	freshFrame: InputFrame | null;
	activeGeometry?: ActiveGeometry | null;
	now?: number;
	maxAgeMs?: number;
}): ObservationInputStatus {
	const now = input.now ?? Date.now();
	const maxAgeMs = input.maxAgeMs ?? 1500;
	const snap = input.snapshot;
	const freshFrameMatches = !!input.freshFrame?.address && input.freshFrame.address === input.activeAddress;
	if (!snap) {
		if (freshFrameMatches) return { state: "fresh", ageMs: 0, address: input.freshFrame!.address! };
		if (input.freshFrame?.kind === "fullscreen")
			return { state: "fresh", ageMs: 0, address: input.activeAddress || "fullscreen" };
		return { state: "missing", detail: "No continuous observation yet — take a live_eye glance first.", ageMs: null };
	}
	if (snap.superseded)
		return {
			state: "superseded",
			detail: "Observation was superseded by a focus change or cancel — re-anchor before driving input.",
			ageMs: Math.max(0, now - snap.capturedAt),
		};
	const ageMs = Math.max(0, now - snap.capturedAt);
	if (snap.address === "fullscreen" || input.freshFrame?.kind === "fullscreen") {
		return { state: "fresh", ageMs, address: snap.address };
	}
	if (snap.address !== input.activeAddress) {
		// Focus moved off the anchored window. A fresh pre-action frame for the
		// NEW address re-anchors cleanly; otherwise refuse (never redirect).
		if (freshFrameMatches) return { state: "fresh", ageMs: 0, address: input.freshFrame!.address! };
		return {
			state: "address_mismatch",
			detail: `Observation is anchored to ${snap.address} but the active window is ${input.activeAddress ?? "none"} — re-anchor before driving input.`,
			ageMs,
		};
	}
	// Same address. Compare scene identity when the probe reports geometry.
	// Prefer the snapshot's probe-reported window rect (authoritative) over the
	// frame's capture rect: a window larger than the monitor is clamped by the
	// compositor, so the capture rect can be smaller than the window itself.
	const geometryKnown = geometryIsKnown(input.activeGeometry);
	const snapRect = snapshotRect(snap);
	const identityUnproven = !snapRect || !geometryKnown;
	const live = geometryKnown ? { at: input.activeGeometry!.at, size: input.activeGeometry!.size } : null;
	const rectMatches =
		identityUnproven ||
		(!!live &&
			snapRect!.at[0] === live.at[0] &&
			snapRect!.at[1] === live.at[1] &&
			snapRect!.size[0] === live.size[0] &&
			snapRect!.size[1] === live.size[1]);
	if (identityUnproven) {
		// Cannot prove scene identity (no anchored rect, or the backend has
		// no usable geometry): fall back to wall-clock expiry — fail-closed.
		if (ageMs <= maxAgeMs) return { state: "fresh", ageMs, address: snap.address };
		if (freshFrameMatches) return { state: "fresh", ageMs: 0, address: input.freshFrame!.address! };
		return {
			state: "stale",
			detail: `Continuous observation is ${ageMs}ms old (limit ${maxAgeMs}ms) with no anchored rect to prove identity — refresh the glance before driving input.`,
			ageMs,
		};
	}
	if (!rectMatches) {
		const g = input.activeGeometry!;
		const wasAt = snapRect
			? `@ ${snapRect.at[0]},${snapRect.at[1]} ${snapRect.size[0]}x${snapRect.size[1]}`
			: "(no anchored rect)";
		return {
			state: "geometry_mismatch",
			detail: `Focused window ${snap.address} moved/resized since the observation (was ${wasAt}; now @ ${g.at[0]},${g.at[1]} ${g.size[0]}x${g.size[1]}) — re-eye before driving input.`,
			ageMs,
		};
	}
	// Identical rects prove the scene is unchanged — accept at any age and
	// report the age for transparency (the human-eye contract).
	return { state: "fresh", ageMs, address: snap.address };
}

/**
 * Validate-before-run (clippy validate-before-run pattern): every check that
 * can fail WITHOUT touching the desktop runs here, before any backend
 * subprocess. Bounds, target resolution, stale frame, and both guardrails.
 * Returns { ok } or { error, code }. Exported for tests.
 */
export function validateInjection(params: {
	action: string;
	x?: number;
	y?: number;
	x2?: number;
	y2?: number;
	path?: Array<{ x: number; y: number }>;
	pace?: "brisk" | "natural" | "deliberate";
	target?: string;
	keys?: string;
	modifiers?: unknown;
	frame: { scaledW: number; scaledH: number; kind: string; address?: string } | null;
	focusedAddress: string | undefined;
	observation?: ObservationInputStatus;
}): { ok: true; tx?: number; ty?: number } | { ok: false; error: string; code: string } {
	const isPointer =
		params.action === "live_move" ||
		params.action === "live_click" ||
		params.action === "live_drag" ||
		params.action === "click_at" ||
		params.action === "move_cursor" ||
		params.action === "drag_and_drop_at" ||
		params.action === "mouse_down" ||
		params.action === "mouse_up" ||
		params.action === "mouse_move" ||
		params.action === "left_click" ||
		params.action === "right_click" ||
		params.action === "middle_click" ||
		params.action === "double_click" ||
		params.action === "triple_click" ||
		params.action === "middle_click_at" ||
		params.action === "right_click_at" ||
		params.action === "left_click_drag";
	// 1. Guardrails first (cheapest, no frame needed).
	const refusal = guardrailRefusal(params.action, { target: params.target, keys: params.keys });
	if (refusal) return { ok: false, error: refusal, code: "guardrail_refusal" };
	const modifiersError = modifierRefusal(params.action, params.modifiers);
	if (modifiersError) return { ok: false, error: modifiersError, code: "invalid_modifiers" };
	// 1a. Never inject while a glide owns the pointer (D002). A same-turn
	// click/type is dispatched in parallel with a path glide; the press
	// would land at whatever mid-path coordinate the pointer occupied,
	// not where the model aimed. The eye is deliberately NOT blocked —
	// a capture is a read and the eye+glide pairing depends on it.
	if (glideInFlight() && params.action !== "live_move" && params.action !== "move_cursor") {
		return {
			ok: false,
			error: `A cursor glide is still in flight, so ${params.action} would press at a mid-path coordinate the model never chose. Wait for the glide to land, then re-issue — or drop the 'path' and use single-aim live_move.`,
			code: "glide_in_flight",
		};
	}
	// path is live_move-only, and mutually exclusive with single x/y and target.
	if (params.path !== undefined && params.action !== "live_move" && params.action !== "move_cursor") {
		return {
			ok: false,
			error: "'path' (continuous multi-waypoint glide) is only supported on live_move.",
			code: "path_wrong_action",
		};
	}
	if (params.path !== undefined && (params.x !== undefined || params.y !== undefined)) {
		return { ok: false, error: "Pass either path (waypoint glide) or a single x/y, not both.", code: "path_xor_xy" };
	}
	if (params.path !== undefined && params.target !== undefined) {
		return { ok: false, error: "Pass either path (waypoint glide) or target, not both.", code: "path_xor_target" };
	}
	// pace only means something for a live_move path glide.
	if (params.pace !== undefined) {
		if (params.path === undefined) {
			return {
				ok: false,
				error: "'pace' only applies to a continuous path glide — pass it with 'path'.",
				code: "pace_needs_path",
			};
		}
		if (params.action !== "live_move" && params.action !== "move_cursor") {
			return { ok: false, error: "'pace' is only supported on live_move.", code: "pace_wrong_action" };
		}
	}
	// Restricted-app check needs the window — represented here by class/title
	// passed via keys-free params; the live path re-checks with the real win.
	// 1b. Continuous-observation freshness: for pointer actions where coordinates
	// are anchored to the visual scene, a stale/superseded/mismatched reading refuses
	// with an actionable code instead of driving from an old frame.
	if (isPointer && params.observation && params.observation.state !== "fresh") {
		const obs = params.observation;
		const code =
			obs.state === "missing"
				? "no_observation"
				: obs.state === "stale"
					? "observation_stale"
					: obs.state === "superseded"
						? "observation_superseded"
						: obs.state === "geometry_mismatch"
							? "observation_geometry_mismatch"
							: "observation_mismatch";
		return { ok: false, error: obs.detail, code };
	}
	// 2. Pointer branches need a frame + coordinates.
	if (isPointer) {
		if (!params.frame) {
			return {
				ok: false,
				error: "No screenshot frame yet. Take a desktop_control screenshot of the target window (default active_window) first — live pointer coordinates are frame px of that image.",
				code: "no_frame",
			};
		}
		if (params.frame.kind === "window" && params.frame.address !== params.focusedAddress) {
			return {
				ok: false,
				error: "The focused window changed since the last screenshot. Retake a screenshot of the target window, then retry.",
				code: "frame_stale",
			};
		}
		let tx = params.x;
		let ty = params.y;
		if (params.target) {
			const hit = resolveClickTarget(params.target);
			if (!hit) {
				return {
					ok: false,
					error: `No remembered OCR word matches "${params.target}". Take an eye/screenshot of the window first (vision sessions: pass ocr:true so words are read), then match against its Clickable words list (e.g. "Compose", "Send").`,
					code: "target_not_found",
				};
			}
			tx = hit.x;
			ty = hit.y;
		}
		if (params.path) {
			// Path mode: bounds-check EVERY waypoint fail-closed. No single
			// tx/ty here — the executor glides the whole list, then verifies
			// the final landing itself.
			if (params.path.length < 2) {
				return { ok: false, error: "path needs at least 2 waypoints for a glide.", code: "path_too_short" };
			}
			for (let i = 0; i < params.path.length; i++) {
				const w = params.path[i]!;
				if (w.x < 0 || w.y < 0 || w.x >= params.frame.scaledW || w.y >= params.frame.scaledH) {
					return {
						ok: false,
						error: `Path waypoint ${i} (${w.x},${w.y}) is outside the ${params.frame.scaledW}x${params.frame.scaledH} frame — re-eye and re-aim. Refusing to inject blind.`,
						code: "out_of_bounds",
					};
				}
			}
			return { ok: true };
		}
		if (tx === undefined || ty === undefined) {
			return {
				ok: false,
				error: `${params.action} requires x and y (frame px from the last screenshot), target (OCR word from the last eye/screenshot), or — for a continuous multi-waypoint glide on live_move — path.`,
				code: "missing_xy",
			};
		}
		// 3. Out-of-bounds reject (fail-closed — never inject blind coords).
		if (tx < 0 || ty < 0 || tx >= params.frame.scaledW || ty >= params.frame.scaledH) {
			return {
				ok: false,
				error: `Coordinates (${tx},${ty}) are outside the ${params.frame.scaledW}x${params.frame.scaledH} frame — re-eye and re-aim. Refusing to inject blind.`,
				code: "out_of_bounds",
			};
		}
		if (
			(params.action === "live_drag" || params.action === "drag_and_drop_at") &&
			(params.x2 === undefined || params.y2 === undefined)
		) {
			return { ok: false, error: `${params.action} requires x,y and x2,y2 (frame px).`, code: "missing_xy2" };
		}
		if (
			(params.action === "live_drag" || params.action === "drag_and_drop_at") &&
			params.x2 !== undefined &&
			params.y2 !== undefined &&
			(params.x2 < 0 || params.y2 < 0 || params.x2 >= params.frame.scaledW || params.y2 >= params.frame.scaledH)
		) {
			return {
				ok: false,
				error: `Drag end (${params.x2},${params.y2}) is outside the ${params.frame.scaledW}x${params.frame.scaledH} frame — re-eye and re-aim.`,
				code: "out_of_bounds",
			};
		}
		return { ok: true, tx, ty };
	}
	// 3b. Keyboard branches need their payload.
	if ((params.action === "live_type" || params.action === "type_text") && !params.keys) {
		return {
			ok: false,
			error: `${params.action} requires 'keys' or 'text' (the text to type).`,
			code: "missing_text",
		};
	}
	if ((params.action === "live_key" || params.action === "press_key") && !params.keys) {
		return {
			ok: false,
			error: `${params.action} requires 'keys' or 'key' (e.g. Return, ctrl+l, super+Return, space).`,
			code: "missing_keys",
		};
	}
	return { ok: true };
}

/* --- Multi-click batches (live_click `steps`) ---------------------------- */

/**
 * Whether a batch failure is worth retrying unchanged.
 *
 * A batch stops at its first failing step, so the model has to know whether
 * re-issuing the same call can work. TRANSIENT failures are races with the
 * world (a glide still owns the pointer, the observation aged out, focus
 * moved) — the identical retry usually succeeds. PERMANENT ones are facts
 * about the request itself (that word is not on screen, those coordinates are
 * outside the frame) — retrying the same call fails identically forever, so
 * the model must re-aim instead of looping.
 *
 * Exported for tests: the classification is a contract the abort message
 * depends on, so it is asserted directly rather than only through a batch.
 */
export type BatchFailureKind = "transient" | "permanent";

const BATCH_TRANSIENT_CODES: ReadonlySet<string> = new Set([
	"glide_in_flight",
	"frame_stale",
	"observation_stale",
	"observation_superseded",
	"observation_mismatch",
	"observation_geometry_mismatch",
	"no_observation",
	"focus_lost",
	"input_failed",
]);

/** Classify a failure code from validateInjection or the injection step. */
export function batchFailureKind(code: string | undefined): BatchFailureKind {
	return code !== undefined && BATCH_TRANSIENT_CODES.has(code) ? "transient" : "permanent";
}

/** One planned click in a batch, fully resolved. */
export interface PlannedClickStep {
	/** Zero-based index into the caller's `steps` array. */
	index: number;
	/** Frame px of the click centre (what a single click would resolve to). */
	tx: number;
	ty: number;
	button: "left" | "right" | "middle";
	count: number;
	/** Pause AFTER this step, before the next one. */
	settleMs: number;
	/** The OCR word this step anchored to, when it was word-anchored. */
	target?: string;
}

export type ClickBatchPlan =
	| { ok: true; planned: PlannedClickStep[] }
	| {
			ok: false;
			/** Zero-based index of the step that failed, or -1 for a batch-level refusal. */
			failedAt: number;
			code: string;
			error: string;
			kind: BatchFailureKind;
			/** How many steps had already been validated before this one failed. */
			plannedBefore: number;
	  };

/** Default pause after a step. Long enough for a menu to paint, short enough
 *  that a 3-step batch still beats three round trips. */
export const BATCH_DEFAULT_SETTLE_MS = 120;
export const BATCH_MAX_STEPS = 12;

export interface ClickBatchStepInput {
	target?: string;
	x?: number;
	y?: number;
	button?: "left" | "right" | "middle";
	count?: number;
	settleMs?: number;
}

/**
 * Plan a whole click batch BEFORE injecting anything.
 *
 * Every step is validated up front and in order, so a batch whose step 3 is
 * refused (a final-action word, coordinates outside the frame) injects
 * NOTHING at all — not even step 1. That is the property the single-click
 * path cannot offer: there is no earlier step to have already fired.
 *
 * This function is deliberately PURE. It performs no injection, no I/O, and
 * reads no clock — `resolve` and the frame arrive as arguments, so the whole
 * planner is testable with no desktop, and its "validates before it acts"
 * property is structural rather than a promise.
 *
 * The executor re-queries each word target immediately before running its
 * step, so a target that DISAPPEARS under an earlier step is caught before
 * the press. Read that claim narrowly, though: re-querying is not the same as
 * re-observing. `resolve` answers from the click-target pool, and that pool is
 * written ONLY by `rememberClickTargets` (eye/screenshot). Nothing captures a
 * frame between batch steps, so the pool is frozen for the whole batch. A
 * target that step 1 REVEALS is therefore still unresolvable, and a target
 * that step 1 MOVES still resolves to its old box and clicks the wrong place.
 *
 * Consequence: batches are safe for steps aimed at ONE stable screen, and
 * unsafe for chains whose later steps depend on an earlier step's effect.
 * The single-click path shares the frozen pool but is immune in practice,
 * because one click changes nothing that the pool describes.
 */
export function planClickBatch(
	steps: readonly ClickBatchStepInput[],
	ctx: {
		frame: { scaledW: number; scaledH: number; kind: string; address?: string } | null;
		focusedAddress: string | undefined;
		/** Resolve an OCR word to its frame-px centre; null when it is gone. */
		resolve: (word: string) => { x: number; y: number } | null;
	},
): ClickBatchPlan {
	if (!ctx.frame) {
		return {
			ok: false,
			failedAt: -1,
			code: "no_frame",
			error: "No screenshot frame yet. Take a desktop_control screenshot of the target window (default active_window) first — batch steps are frame px of that image.",
			kind: "permanent",
			plannedBefore: 0,
		};
	}
	if (steps.length === 0) {
		return {
			ok: false,
			failedAt: -1,
			code: "empty_batch",
			error: "A click batch needs at least one step.",
			kind: "permanent",
			plannedBefore: 0,
		};
	}
	if (steps.length > BATCH_MAX_STEPS) {
		return {
			ok: false,
			failedAt: -1,
			code: "batch_too_long",
			error: `A click batch may hold at most ${BATCH_MAX_STEPS} steps (got ${steps.length}). Split it — a longer sequence should be re-eyed between batches anyway.`,
			kind: "permanent",
			plannedBefore: 0,
		};
	}
	// The single-click path refuses a frame that no longer belongs to the
	// focused window. A batch inherits that: every step maps through this
	// one frame, so a frame that went stale invalidates all of them.
	if (ctx.frame.kind === "window" && ctx.frame.address !== ctx.focusedAddress) {
		return {
			ok: false,
			failedAt: -1,
			code: "frame_stale",
			error: "The focused window changed since the last screenshot. Retake a screenshot of the target window, then retry the batch.",
			kind: "transient",
			plannedBefore: 0,
		};
	}

	const planned: PlannedClickStep[] = [];
	for (let i = 0; i < steps.length; i++) {
		const s = steps[i]!;
		// Guardrails BEFORE resolution and bounds, matching the single-click
		// order in validateInjection: a final-action word is refused even when
		// its coordinates would also be out of frame.
		const refusal = guardrailRefusal("live_click", { target: s.target });
		if (refusal) {
			return {
				ok: false,
				failedAt: i,
				code: "guardrail_refusal",
				error: refusal,
				kind: "permanent",
				plannedBefore: planned.length,
			};
		}
		let tx: number | undefined = s.x;
		let ty: number | undefined = s.y;
		if (s.target !== undefined) {
			if (tx !== undefined || ty !== undefined) {
				return {
					ok: false,
					failedAt: i,
					code: "step_target_xor_xy",
					error: `Step ${i + 1} names both a target word and x/y. Pass one or the other.`,
					kind: "permanent",
					plannedBefore: planned.length,
				};
			}
			const hit = ctx.resolve(s.target);
			if (!hit) {
				return {
					ok: false,
					failedAt: i,
					code: "target_not_found",
					error: `Step ${i + 1}: no remembered OCR word matches "${s.target}". Take an eye/screenshot of the window first (vision sessions: pass ocr:true so words are read), then match against its Clickable words list. Nothing was clicked.`,
					kind: "permanent",
					plannedBefore: planned.length,
				};
			}
			tx = hit.x;
			ty = hit.y;
		}
		if (tx === undefined || ty === undefined) {
			return {
				ok: false,
				failedAt: i,
				code: "missing_xy",
				error: `Step ${i + 1} needs a target word or an x/y pair to click. Nothing was clicked.`,
				kind: "permanent",
				plannedBefore: planned.length,
			};
		}
		if (tx < 0 || ty < 0 || tx >= ctx.frame.scaledW || ty >= ctx.frame.scaledH) {
			return {
				ok: false,
				failedAt: i,
				code: "out_of_bounds",
				error: `Step ${i + 1} resolves to (${tx},${ty}), outside the ${ctx.frame.scaledW}x${ctx.frame.scaledH} frame — re-eye and re-aim. Nothing was clicked.`,
				kind: "permanent",
				plannedBefore: planned.length,
			};
		}
		planned.push({
			index: i,
			tx,
			ty,
			button: s.button ?? "left",
			count: s.count ?? 1,
			settleMs: s.settleMs ?? BATCH_DEFAULT_SETTLE_MS,
			target: s.target,
		});
	}
	return { ok: true, planned };
}

export interface NormalizedBatchStep {
	action: string;
	query?: string;
	target?: string;
	window?: string;
	app?: string;
	title?: string;
	text?: string;
	keys?: string;
	key?: string;
	button?: "left" | "right" | "middle";
	count?: number;
	direction?: "up" | "down" | "left" | "right";
	wait_ms?: number;
	fast?: boolean;
	instant?: boolean;
	verify?: boolean;
	x?: number;
	y?: number;
	from_x?: number;
	from_y?: number;
	to_x?: number;
	to_y?: number;
	coordinate?: [number, number];
	coordinate_system?: "normalized_1000" | "frame" | "physical";
}

/**
 * Normalizes user-supplied step objects into canonical batch runner steps.
 * Handles action aliases (focus->focus_window, click->live_click, etc.),
 * parameter synonyms (window/app/target->query), and defaults for fast mode
 * and deferred verification.
 */
export function normalizeBatchStep(
	rawStep: Record<string, unknown>,
	isLast: boolean,
	batchFast = true,
	batchVerify = false,
): NormalizedBatchStep {
	const step: NormalizedBatchStep = {
		...(rawStep as unknown as NormalizedBatchStep),
	};

	// 1. Action aliases (preserve semantic accessibility ref actions directly)
	const hasRef =
		typeof (step as unknown as { ref?: unknown }).ref === "string" &&
		(step as unknown as { ref: string }).ref.trim().length > 0;
	if (step.action === "focus") step.action = "focus_window";
	else if (step.action === "click" && !hasRef) step.action = "live_click";
	else if (step.action === "type" && !hasRef) step.action = "live_type";
	else if (step.action === "key" || step.action === "press" || step.action === "hotkey") step.action = "live_key";
	else if (step.action === "scroll") step.action = "live_scroll";
	else if (step.action === "move") step.action = "live_move";
	else if (step.action === "drag") step.action = "live_drag";

	// 2. Focus window parameter normalization
	if (step.action === "focus_window") {
		step.query = step.query ?? step.target ?? step.window ?? step.app ?? step.title;
	}

	// 3. Type text parameter normalization
	if (step.action === "live_type" || step.action === "type_text") {
		if (step.keys === undefined && step.text !== undefined) step.keys = step.text;
		if (step.text === undefined && step.keys !== undefined) step.text = step.keys;
	}

	// 4. Key parameter normalization
	if (step.action === "live_key" || step.action === "press_key") {
		if (step.keys === undefined && step.key !== undefined) step.keys = step.key;
		if (step.key === undefined && step.keys !== undefined) step.key = step.keys;
	}

	// 5. Fast mode & verification
	if (batchFast) {
		if (step.fast === undefined) step.fast = true;
		if (step.instant === undefined) step.instant = true;
	}
	if (step.verify === undefined) {
		// Scrolling never attaches a screenshot image — it reads text on the fly
		step.verify = step.action === "live_scroll" ? false : isLast ? batchVerify : false;
	}

	return step;
}
type LiveImageBlock = Extract<AgentToolResult["content"][number], { type: "image" }>;

interface LiveCapture {
	text: string;
	image?: LiveImageBlock;
	frame: InputFrame | null;
	/** Scaled frame image on disk (for late OCR in hidden steers). */
	framePath: string;
}

/** Capture the focused window (or full display) and downscale to the vision frame. */
async function captureLiveFrame(lead: string, forceFullscreen = false): Promise<LiveCapture | { error: string }> {
	const driver = detectPlatformDriver();
	if (!isSupportedDriver()) return { error: `live input is not supported on this platform yet (${driver.label}).` };
	const win = forceFullscreen ? undefined : await getDriverActiveWindow();
	const geometry =
		win && win.size[0] > 0 && win.size[1] > 0 ? `${win.at[0]},${win.at[1]} ${win.size[0]}x${win.size[1]}` : undefined;
	const stamp = Date.now();
	const rawPath = path.join(os.tmpdir(), `aerys-live-${stamp}-raw.png`);
	const scaledPath = path.join(os.tmpdir(), `aerys-live-${stamp}.png`);
	const cap = await driver.capture.capture(rawPath, geometry);
	if (cap.code !== 0) return { error: `capture failed (${driver.id}): ${cap.stderr}` };
	const rawDims = await identifyDims(rawPath);
	let finalPath = rawPath;
	if (rawDims && (rawDims[0] > 1920 || rawDims[1] > 1080)) {
		const conv = await runCmd("convert", [
			rawPath,
			"-resize",
			"1920x1080>",
			"-filter",
			"LanczosSharp",
			...downscaleArgs(),
			scaledPath,
		]);
		if (conv.code === 0 && fs.existsSync(scaledPath)) {
			finalPath = scaledPath;
		}
	}
	const frame = await rememberFrame(win, geometry, rawPath, finalPath);
	let base64 = "";
	try {
		base64 = (await fs.promises.readFile(finalPath)).toString("base64");
	} catch {}
	const where = win
		? `focused window "${win.title}" (${win.class})`
		: geometry
			? `region ${geometry}`
			: "fullscreen display";
	return {
		text: `${lead} Screenshot of ${where}${frame ? ` — frame ${frame.scaledW}x${frame.scaledH} (from ${frame.physW}x${frame.physH}px) — subsequent live_* coordinates use this frame.` : ""}.`,
		image: base64 ? { type: "image" as const, data: base64, mimeType: "image/png" as const } : undefined,
		frame,
		framePath: finalPath,
	};
}

/** --- Drive loop: settle (wait-for-quiet) ------------------------------ */

/** A cheap UI-state fingerprint used to detect "the screen has stopped
 *  changing" after an action. Combines the active-window identity with a
 *  downscaled capture (hashed) so both layout shifts and content repaints
 *  are caught without full OCR on every poll. */
async function uiFingerprint(): Promise<string> {
	const win = isSupportedDriver() ? await getDriverActiveWindow().catch(() => undefined) : undefined;
	const stamp = Date.now();
	const rawPath = path.join(os.tmpdir(), `aerys-settle-${stamp}.png`);
	let img = "";
	try {
		const cap = await detectPlatformDriver()
			.capture.capture(rawPath)
			.catch(() => ({ code: 1, stderr: "capture threw" }));
		if (cap.code === 0 && fs.existsSync(rawPath)) {
			// Resize to a tiny grayscale-ish hash input so repaints dominate
			// the digest and absolute scale doesn't matter. Short timeout:
			// a wedged compositor (locked screen) must degrade to
			// window-identity, never hang the drive loop.
			const small = path.join(os.tmpdir(), `aerys-settle-${stamp}-small.png`);
			const conv = await runCmd("convert", [rawPath, "-resize", "160x100!", small], { timeout: 4000 });
			if (conv.code === 0 && fs.existsSync(small)) {
				const buf = await fs.promises.readFile(small);
				img = hashBytes(buf);
			}
			fs.rm(rawPath, { force: true }, () => {});
			fs.rm(small, { force: true }, () => {});
		}
	} catch {
		// best-effort; fingerprint degrades to window identity only
	}
	return `${win?.address ?? ""}|${win?.title ?? ""}|${img}`;
}

/** Tiny deterministic hash (FNV-1a) over a byte buffer. Exported for tests. */
export function hashBytes(buf: Uint8Array): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < buf.length; i++) {
		h ^= buf[i];
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0 ? h.toString(16) : "0";
}

/**
 * Wait for the interface to stop changing ("settle"), giving up after
 * `withinMs`. Polls every `intervalMs`; returns the number of polls that
 * showed a *change* (0 = already quiet). Used by the drive loop between
 * steps so the next eye/verify read sees the settled UI — clippy's
 * settle(within:) pattern.
 */
export async function settle(withinMs = 800, intervalMs = 120): Promise<number> {
	const t0 = Date.now();
	let prev = await uiFingerprint();
	let changes = 0;
	while (Date.now() - t0 < withinMs) {
		await new Promise(r => setTimeout(r, intervalMs));
		const cur = await uiFingerprint();
		if (cur !== prev) {
			changes++;
			prev = cur;
		} else {
			// One stable sample = quiet.
			break;
		}
	}
	return changes;
}

/** Identity used to guard desktop injection against a focus change. */
export type FocusedWindowIdentity = Pick<DesktopWindowInfo, "address" | "class" | "title">;

/** Return a fail-closed refusal unless the active window is exactly the expected client. */
export function focusGuardRefusal(
	expectedWindowAddress: string | undefined,
	actual: FocusedWindowIdentity | undefined,
): string | null {
	if (!expectedWindowAddress) return "Refused: no expected focused-window address is available for this input batch.";
	if (actual?.address === expectedWindowAddress) return null;
	if (expectedWindowAddress === "0xroot" && !actual) return null;
	const found = actual ? `"${actual.title}" (${actual.class}) @ ${actual.address}` : "no focused window";
	return `Refused: focused window changed before input injection — expected @ ${expectedWindowAddress}, found ${found}. Re-eye or refocus the target, then retry.`;
}

/** Check the compositor immediately before a command that emits desktop input. */
export async function assertInputFocus(
	expectedWindowAddress: string | undefined,
	activeWindow: () => Promise<FocusedWindowIdentity | undefined> = getDriverActiveWindow,
): Promise<string | null> {
	const actual = await activeWindow().catch(() => undefined);
	return focusGuardRefusal(expectedWindowAddress, actual);
}

/** Run argv steps sequentially with a small inter-step sleep and a fresh focus assertion before every input command. */
export async function runSteps(
	steps: string[][],
	interStepMs = 30,
	expectedWindowAddress?: string,
	assertFocus: (expectedWindowAddress: string | undefined) => Promise<string | null> = assertInputFocus,
): Promise<string | null> {
	for (let i = 0; i < steps.length; i++) {
		const argv = steps[i];
		// Fast IPC socket path for Hyprland movecursor
		if (argv[0] === "hyprctl" && argv[1] === "dispatch" && argv[2] === "movecursor" && argv.length >= 5) {
			const x = Number(argv[3]);
			const y = Number(argv[4]);
			if (Number.isFinite(x) && Number.isFinite(y)) {
				const focusError = await assertFocus(expectedWindowAddress);
				if (focusError) return focusError;
				const ok = await hyprFastMoveCursor(x, y);
				if (ok) {
					if (i < steps.length - 1 && interStepMs > 0) {
						await new Promise(r => setTimeout(r, interStepMs));
					}
					continue;
				}
			}
		}
		const focusError = await assertFocus(expectedWindowAddress);
		if (focusError) return focusError;
		const res = await runCmd(argv[0], argv.slice(1), { timeout: 8000 });
		if (res.code !== 0) return `"${argv[0]} ${argv.slice(1).join(" ")}" failed: ${res.stderr || res.stdout}`;
		if (i < steps.length - 1 && interStepMs > 0) await new Promise(r => setTimeout(r, interStepMs));
	}
	return null;
}
/** Emergency button/key release after a guarded drag aborts. Never use for a normal input step. */
async function runInputRelease(argv: string[]): Promise<string | null> {
	const res = await runCmd(argv[0], argv.slice(1), { timeout: 8000 });
	return res.code === 0 ? null : `"${argv[0]} ${argv.slice(1).join(" ")}" failed: ${res.stderr || res.stdout}`;
}

/** Drag sequencing with an injected runner for tests; cleanup never inherits cancellation. */
export async function runDragWithCleanup(
	options: { backend: "ydotool" | "xdotool"; shift: boolean; start: string[]; moves: string[][] },
	runStep: (argv: string[]) => Promise<string | null>,
	signal?: AbortSignal,
	releaseStep: (argv: string[]) => Promise<string | null> = runStep,
): Promise<string | null> {
	const ydo = options.backend === "ydotool";
	const shiftDown = ydo ? ydoKeyEvents(["42:1"]) : ["xdotool", "keydown", "Shift_L"];
	const shiftUp = ydo ? ydoKeyEvents(["42:0"]) : ["xdotool", "keyup", "Shift_L"];
	const mouseDown = ydo ? ydoClickButton(YDO_DOWN) : ["xdotool", "mousedown", "1"];
	const mouseUp = ydo ? ydoClickButton(YDO_UP) : ["xdotool", "mouseup", "1"];
	let releaseMouse = false;
	let releaseShift = false;
	let failure: string | null = null;
	const cleanupFailures: string[] = [];
	const checkAbort = () => {
		if (signal?.aborted) throw new Error("live_drag aborted.");
	};
	const step = async (argv: string[]) => {
		checkAbort();
		const error = await runStep(argv);
		if (error) throw new Error(error);
		checkAbort();
	};
	const release = async (label: string, argv: string[]) => {
		try {
			// Releases are the sole focus-guard exception: if focus changed after
			// a held button/key, failing closed would leave global input stuck.
			const error = await releaseStep(argv);
			if (error) cleanupFailures.push(`${label}: ${error}`);
		} catch (error) {
			cleanupFailures.push(`${label}: ${String(error)}`);
		}
	};
	try {
		// An empty start (ydotool path pre-aims via the compositor anchor) is
		// not a step — spawning an empty argv is a hard error, not a no-op.
		if (options.start.length) await step(options.start);
		if (options.shift) {
			// A failed command may still have injected its down event.
			releaseShift = true;
			await step(shiftDown);
		}
		releaseMouse = true;
		await step(mouseDown);
		for (const move of options.moves) await step(move);
	} catch (error) {
		failure = String(error);
	} finally {
		if (releaseMouse) await release("mouse up", mouseUp);
		if (releaseShift) await release("Shift up", shiftUp);
	}
	if (cleanupFailures.length) {
		return `${failure ? `${failure} ` : ""}live_drag cleanup failed: ${cleanupFailures.join("; ")}. Mouse or Shift may still be held; release them before retrying.`;
	}
	return failure ?? (signal?.aborted ? "live_drag aborted." : null);
}

/**
 * Type text trying backends in chain order until one succeeds.
 * ASCII goes direct (ydotool type / wtype text / xdotool type); non-ASCII
 * pastes via wl-copy + Ctrl+V (ydotool) or wl-copy + Ctrl+V via backend keys.
 * Returns null on success, else the last error.
 */
async function typeTextWith(chain: LiveBackend[], text: string, expectedWindowAddress: string): Promise<string | null> {
	let lastErr: string | null = null;
	for (const backend of chain) {
		if (backend === "wlroots-bridge" || backend === "native-bridge") {
			const bridge = resolveDesktopBridge();
			if (bridge) {
				try {
					await runBridgeJson(bridge, bridgeTypeTextArgs(text));
					return null;
				} catch (e) {
					lastErr = String(e);
					continue;
				}
			}
		}
		if (backend === "cliclick") {
			const fail = await runSteps([cliclickType(text)], 0, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "osascript") {
			const fail = await runSteps([osascriptType(text)], 0, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "powershell") {
			const fail = await runSteps([powershellType(text)], 0, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "ydotool") {
			if (isDirectTypeable(text)) {
				const fail = await runSteps([["ydotool", "type", text]], 0, expectedWindowAddress);
				if (!fail) return null;
				lastErr = fail;
				continue;
			}
			const copy = await runCmd("wl-copy", [text]);
			if (copy.code !== 0) {
				lastErr = `wl-copy failed: ${copy.stderr}`;
				continue;
			}
			const fail = await runSteps([["ydotool", "key", "-d", "24", ...YDO_CTRL_V]], 0, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		const lines = splitForEnterTyping(text);
		let ok = true;
		let err: string | null = null;
		for (let i = 0; i < lines.length && ok; i++) {
			if (lines[i]) {
				const argv = backend === "xdotool" ? ["xdotool", "type", "--delay", "40", lines[i]] : ["wtype", lines[i]];
				const fail = await runSteps([argv], 0, expectedWindowAddress);
				if (fail) {
					ok = false;
					err = fail;
				}
			}
			if (ok && i < lines.length - 1) {
				const argv =
					backend === "xdotool" ? ["xdotool", "key", "--clearmodifiers", "Return"] : ["wtype", "-k", "Return"];
				const fail = await runSteps([argv], 0, expectedWindowAddress);
				if (fail) {
					ok = false;
					err = fail;
				}
			}
		}
		if (ok) return null;
		lastErr = err;
	}
	return lastErr;
}

/**
 * Send a key chord spec ("Return", "ctrl+l", "super+Return") trying backends
 * in chain order until one succeeds. Returns null on success, else last error.
 */
async function keyTextWith(chain: LiveBackend[], spec: string, expectedWindowAddress: string): Promise<string | null> {
	let lastErr: string | null = null;
	for (const backend of chain) {
		if (backend === "wlroots-bridge" || backend === "native-bridge") {
			const bridge = resolveDesktopBridge();
			if (bridge) {
				try {
					await runBridgeJson(bridge, bridgeKeySequenceArgs(spec));
					return null;
				} catch (e) {
					lastErr = String(e);
					continue;
				}
			}
		}
		if (backend === "cliclick") {
			const argv = cliclickKey(spec);
			const fail = await runSteps([argv], 30, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "osascript") {
			const argv = osascriptKey(spec);
			const fail = await runSteps([argv], 30, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "powershell") {
			const argv = powershellKey(spec);
			const fail = await runSteps([argv], 30, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
			continue;
		}
		if (backend === "ydotool") {
			const events = specToYdotoolEvents(spec);
			if ("error" in events) {
				lastErr = events.error;
				continue;
			}
			const fail = await runSteps([ydoKeyEvents(events)], 30, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
		} else if (backend === "xdotool") {
			const names = specToXdotoolArgs(spec);
			if ("error" in names) {
				lastErr = names.error;
				continue;
			}
			const fail = await runSteps([["xdotool", "key", "--clearmodifiers", ...names]], 30, expectedWindowAddress);
			if (!fail) return null;
			lastErr = fail;
		} else {
			let ok = true;
			let err: string | null = null;
			for (const token of spec.trim().split(/\s+/)) {
				const chord = wtypeChord(token);
				if ("error" in chord) {
					ok = false;
					err = chord.error;
					break;
				}
				const fail = await runSteps([chord.argv], 30, expectedWindowAddress);
				if (fail) {
					ok = false;
					err = fail;
					break;
				}
			}
			if (ok) return null;
			lastErr = err;
		}
	}
	return lastErr;
}
/** Inter-step pause (ms) for a live_scroll burst by reading cadence.
 *  Exported for tests. The guard assertion before every step stays
 *  mandatory — speed only shortens the pause between guarded steps. */
export function scrollBurstIntervalMs(speed: "slow" | "normal" | "fast" | undefined): number {
	switch (speed) {
		case "slow":
			return 600;
		case "fast":
			return 80;
		default:
			return 250;
	}
}

/** Validated scroll-burst plan: clamped step count + cadence + sampling flag.
 *  Exported for tests. Invalid speeds fall back to normal (never refuse —
 *  the burst must stay fail-operational on the cadence axis; safety lives
 *  in the per-step focus guard, not the speed knob). */
export function scrollBurstPlan(input: { count?: number; scrollSpeed?: string; observeDuringScroll?: boolean }): {
	steps: number;
	intervalMs: number;
	speed: "slow" | "normal" | "fast";
	sample: boolean;
} {
	const steps = Math.max(1, Math.min(input.count ?? 1, 20));
	const speed = input.scrollSpeed === "slow" || input.scrollSpeed === "fast" ? input.scrollSpeed : "normal";
	return { steps, intervalMs: scrollBurstIntervalMs(speed), speed, sample: input.observeDuringScroll ?? true };
}

/** One per-step progress sample in a scroll burst: cheap change fingerprint
 *  taken between guarded steps so the eye reads WHILE the view moves. */
export interface ScrollBurstSample {
	step: number;
	at: number;
	/** Fingerprint of the window right after this step (null when uncaptured). */
	fingerprint: string | null;
	/** True when the fingerprint differs from the previous sample. */
	changed: boolean;
}

/** Run a scroll burst one guarded step at a time with an adjustable cadence.
 *  Each step re-asserts the exact focused-window address BEFORE injecting
 *  (fail-closed); between steps an optional cheap fingerprint samples visual
 *  progress without forcing a full settle. Aborts on focus loss, backend
 *  failure, or cancellation — never emits input after a mismatch. Exported
 *  for tests via injectable step/sample/assert hooks (no desktop I/O). */
export async function runScrollBurst(
	steps: string[][],
	options: {
		intervalMs: number;
		sample: boolean;
		expectedWindowAddress: string;
		signal?: AbortSignal;
		run?: (argv: string[]) => Promise<string | null>;
		sampleFrame?: () => Promise<string | null>;
		assertFocus?: (expected: string | undefined) => Promise<string | null>;
	},
): Promise<{ failure: string | null; completedSteps: number; samples: ScrollBurstSample[] }> {
	const run =
		options.run ??
		(async argv => {
			const res = await runCmd(argv[0], argv.slice(1), { timeout: 8000 });
			return res.code === 0 ? null : `"${argv[0]} ${argv.slice(1).join(" ")}" failed: ${res.stderr || res.stdout}`;
		});
	const assertFocus = options.assertFocus ?? assertInputFocus;
	const samples: ScrollBurstSample[] = [];
	let prev: string | null | undefined;
	let completedSteps = 0;
	for (let i = 0; i < steps.length; i++) {
		if (options.signal?.aborted)
			return { failure: `Scroll burst aborted before step ${i + 1}.`, completedSteps, samples };
		const focusError = await assertFocus(options.expectedWindowAddress);
		if (focusError) return { failure: focusError, completedSteps, samples };
		const stepFailure = await run(steps[i]);
		if (stepFailure) return { failure: stepFailure, completedSteps, samples };
		completedSteps++;
		if (options.sample && options.sampleFrame) {
			let fp: string | null = null;
			try {
				fp = await options.sampleFrame();
			} catch {
				fp = null;
			}
			samples.push({ step: i + 1, at: Date.now(), fingerprint: fp, changed: prev !== undefined && fp !== prev });
			prev = fp;
		}
		if (i < steps.length - 1 && options.intervalMs > 0) {
			await new Promise(r => setTimeout(r, options.intervalMs));
		}
	}
	return { failure: null, completedSteps, samples };
}

/**
 * Run a planned click batch, one guarded step at a time.
 *
 * Mirrors {@link runScrollBurst}: the per-step mechanics (abort check, focus
 * re-assertion, execute, settle) are exported and injectable so they can be
 * tested with no desktop, while the caller wires in the real aim/press.
 *
 * Two rules make a batch safe, and both live here rather than in the caller:
 *
 * 1. RE-QUERY before every step. The plan was computed against the screen as
 *     it was READ, and this batch's own earlier steps have changed it — so
 *     each step re-resolves its word against the live pool and re-asserts
 *     focus immediately before it fires. Trusting the plan's snapshot would
 *     mean clicking a place the model never re-chose.
 *
 *     KNOWN LIMIT, not a bug in this function: the pool is frozen for the
 *     batch (only `rememberClickTargets` writes it, and nothing captures a
 *     frame mid-batch), so re-querying catches a target that VANISHED but
 *     cannot catch one that APPEARED or MOVED. See the note on
 *     {@link planClickBatch}. A caller that needs chains whose later steps
 *     depend on an earlier step's effect must re-capture itself.
 * 2. HALT on the first failure. Later steps assumed a screen state an
 *     earlier step never produced, so pressing them anyway is a blind press
 *     at a stale location. The failure names how many steps DID run, because
 *     "stopped at 0 of 3" and "stopped at 2 of 3" need different recoveries.
 */
export async function runClickBatch(
	planned: readonly PlannedClickStep[],
	options: {
		expectedWindowAddress: string | undefined;
		signal?: AbortSignal;
		/** Perform one step at frame px. Resolves null on success, or an error string. */
		click: (step: PlannedClickStep) => Promise<string | null>;
		/** Re-resolve a word target against the CURRENT target pool. */
		resolve?: (word: string) => { x: number; y: number } | null;
		assertFocus?: (expected: string | undefined) => Promise<string | null>;
		sleep?: (ms: number) => Promise<void>;
	},
): Promise<{
	failure: { code: string; error: string; at: number } | null;
	completedSteps: number;
	applied: Array<{ index: number; target?: string; frame: [number, number] }>;
}> {
	const assertFocus = options.assertFocus ?? assertInputFocus;
	const sleep = options.sleep ?? (async (ms: number) => void (await new Promise(r => setTimeout(r, ms))));
	const applied: Array<{ index: number; target?: string; frame: [number, number] }> = [];
	for (let i = 0; i < planned.length; i++) {
		const step = planned[i]!;
		if (options.signal?.aborted) {
			return {
				failure: { code: "aborted", error: `Cancelled before step ${i + 1} of ${planned.length}.`, at: i },
				completedSteps: i,
				applied,
			};
		}
		const focusError = await assertFocus(options.expectedWindowAddress);
		if (focusError) {
			return { failure: { code: "focus_lost", error: focusError, at: i }, completedSteps: i, applied };
		}
		// Re-resolve against the live pool so a word that moved (or vanished
		// under an earlier step's click) is caught BEFORE the press.
		let live = step;
		if (step.target !== undefined && options.resolve) {
			const hit = options.resolve(step.target);
			if (!hit) {
				return {
					failure: {
						code: "target_not_found",
						error: `Step ${i + 1}: "${step.target}" is not on screen any more${i > 0 ? ` — the ${i} earlier step${i === 1 ? "" : "s"} changed the screen` : ""}.`,
						at: i,
					},
					completedSteps: i,
					applied,
				};
			}
			live = { ...step, tx: hit.x, ty: hit.y };
		}
		const stepFailure = await options.click(live);
		if (stepFailure) {
			return {
				failure: { code: "input_failed", error: `Step ${i + 1}: ${stepFailure}`, at: i },
				completedSteps: i,
				applied,
			};
		}
		applied.push({ index: step.index, target: step.target, frame: [live.tx, live.ty] });
		// Settle before the NEXT step only — never after the last (nothing
		// waits on it) and never on the way to a failure.
		if (i < planned.length - 1 && step.settleMs > 0) {
			await sleep(step.settleMs);
		}
	}
	return { failure: null, completedSteps: planned.length, applied };
}
/** Execute one live_* action (module-level so the execute() switch stays tiny). */
async function executeLiveAction(
	action: string,
	params: DesktopControlParams,
	session?: ToolSession,
	signal?: AbortSignal,
	onUpdate?: AgentToolUpdateCallback,
	/**
	 * Internal re-entrancy flag: a queued press re-enters this function to
	 * run its body once the queue hands over. Not part of the tool contract.
	 */
	queued = false,
): Promise<AgentToolResult> {
	const originalAction = params.action ?? action;
	// Parameter aliasing for AGY (Google Antigravity) & Anthropic Computer Use actions
	if (params.coordinate && params.coordinate.length >= 2) {
		if (params.x === undefined) params.x = params.coordinate[0];
		if (params.y === undefined) params.y = params.coordinate[1];
		if (!params.coordinate_system) params.coordinate_system = "frame";
	}
	const ANTHROPIC_PIXEL_ACTIONS = new Set([
		"mouse_move",
		"left_click",
		"right_click",
		"double_click",
		"triple_click",
		"middle_click",
		"left_click_drag",
		"drag",
	]);
	if (ANTHROPIC_PIXEL_ACTIONS.has(action) && !params.coordinate_system) {
		params.coordinate_system = "frame";
	}
	if (params.delta_y !== undefined && params.delta_y !== 0) {
		params.direction = params.delta_y > 0 ? "down" : "up";
		params.count = Math.max(1, Math.min(20, Math.round(Math.abs(params.delta_y) / 100)));
	} else if (params.delta_x !== undefined && params.delta_x !== 0) {
		params.direction = params.delta_x > 0 ? "right" : "left";
		params.count = Math.max(1, Math.min(20, Math.round(Math.abs(params.delta_x) / 100)));
	}
	if (params.text !== undefined && params.keys === undefined) {
		params.keys = params.text;
	}
	if (params.key !== undefined && params.keys === undefined) {
		params.keys = params.key;
	}
	const KEYSTROKE_ACTIONS = new Set(["type_text", "type", "press_key", "press", "key", "hotkey"]);
	if (KEYSTROKE_ACTIONS.has(action)) {
		assertDesktopActionSafe({
			action,
			windowTitle: typeof params.window === "string" ? params.window : undefined,
			appClass: typeof params.app === "string" ? params.app : undefined,
		});
	}
	if (params.click_count !== undefined && params.count === undefined) {
		params.count = params.click_count;
	}
	if (params.from_x !== undefined && params.x === undefined) {
		params.x = params.from_x;
	}
	if (params.from_y !== undefined && params.y === undefined) {
		params.y = params.from_y;
	}
	if (params.to_x !== undefined && params.x2 === undefined) {
		params.x2 = params.to_x;
	}
	if (params.to_y !== undefined && params.y2 === undefined) {
		params.y2 = params.to_y;
	}

	// Auto-enable live mode for all desktop injection actions
	liveModeEnabled = true;

	// Auto-capture reference frame if missing for pointer actions
	if (
		!lastInputFrame &&
		(action === "click_at" ||
			action === "click" ||
			action === "move_cursor" ||
			action === "move" ||
			action === "drag_and_drop_at" ||
			action === "drag" ||
			action === "scroll_at" ||
			action === "scroll" ||
			action === "paste" ||
			action === "clipboard_paste" ||
			((action === "type_text" || action === "live_type" || action === "type") &&
				(params.x !== undefined || params.target !== undefined)) ||
			action === "mouse_down" ||
			action === "mouse_up" ||
			action === "mouse_move" ||
			action === "left_click" ||
			action === "right_click" ||
			action === "middle_click" ||
			action === "double_click" ||
			action === "triple_click" ||
			action === "middle_click_at" ||
			action === "right_click_at" ||
			action === "left_click_drag")
	) {
		await captureLiveFrame("Auto reference snapshot for computer use", true).catch(() => null);
		if (!lastInputFrame) {
			lastInputFrame = {
				scaledW: 1920,
				scaledH: 1080,
				physW: 1920,
				physH: 1080,
				atX: 0,
				atY: 0,
				kind: "fullscreen",
				address: "0xroot",
			};
			liveObservation.replace("0xroot", lastInputFrame, Date.now());
		}
	}

	// Fall back to current cursor position if click action has no coordinates or target
	if (
		(action === "left_click" ||
			action === "right_click" ||
			action === "middle_click" ||
			action === "double_click" ||
			action === "triple_click") &&
		params.x === undefined &&
		params.y === undefined &&
		!params.target &&
		!params.steps
	) {
		const cur = await detectPlatformDriver()
			.capture.cursorPos()
			.catch(() => null);
		if (cur && lastInputFrame) {
			const f = physicalToFrame(cur, lastInputFrame);
			params.x = f.x;
			params.y = f.y;
		}
	}
	if (
		action === "left_click_drag" &&
		params.x2 === undefined &&
		params.y2 === undefined &&
		params.x !== undefined &&
		params.y !== undefined
	) {
		const cur = await detectPlatformDriver()
			.capture.cursorPos()
			.catch(() => null);
		if (cur && lastInputFrame) {
			const f = physicalToFrame(cur, lastInputFrame);
			params.x2 = params.x;
			params.y2 = params.y;
			params.x = f.x;
			params.y = f.y;
		}
	}

	// Translate AGY 0..1000 normalized coordinates or physical coordinates to frame coordinates
	if (lastInputFrame) {
		const isAgyAction =
			AGY_LIVE_ACTIONS.has(action) ||
			action === "click_at" ||
			action === "move_cursor" ||
			action === "drag_and_drop_at" ||
			action === "scroll_at" ||
			action === "click";
		const isNormalized =
			(params.coordinate_system === "normalized_1000" || (params.coordinate_system === undefined && isAgyAction)) &&
			(params.x === undefined || params.x <= 1000) &&
			(params.y === undefined || params.y <= 1000) &&
			(params.x2 === undefined || params.x2 <= 1000) &&
			(params.y2 === undefined || params.y2 <= 1000);

		if (isNormalized && lastInputFrame.scaledW > 0 && lastInputFrame.scaledH > 0) {
			if (params.x !== undefined) {
				params.x = Math.round((params.x / 1000) * lastInputFrame.scaledW);
			}
			if (params.y !== undefined) {
				params.y = Math.round((params.y / 1000) * lastInputFrame.scaledH);
			}
			if (params.x2 !== undefined) {
				params.x2 = Math.round((params.x2 / 1000) * lastInputFrame.scaledW);
			}
			if (params.y2 !== undefined) {
				params.y2 = Math.round((params.y2 / 1000) * lastInputFrame.scaledH);
			}
		} else if (
			params.coordinate_system === "physical" ||
			(!params.coordinate_system &&
				lastInputFrame.physW > 0 &&
				lastInputFrame.scaledW > 0 &&
				((params.x !== undefined && params.x > lastInputFrame.scaledW) ||
					(params.y !== undefined && params.y > lastInputFrame.scaledH)))
		) {
			if (params.x !== undefined && params.y !== undefined) {
				const f = physicalToFrame({ x: params.x, y: params.y }, lastInputFrame);
				params.x = f.x;
				params.y = f.y;
			}
			if (params.x2 !== undefined && params.y2 !== undefined) {
				const f = physicalToFrame({ x: params.x2, y: params.y2 }, lastInputFrame);
				params.x2 = f.x;
				params.y2 = f.y;
			}
		}
	}

	// Map AGY and Anthropic actions to internal live_* actions
	if (action === "click_at" || action === "click") action = "live_click";
	else if (action === "move_cursor" || action === "mouse_move" || action === "move") action = "live_move";
	else if (action === "left_click") {
		action = "live_click";
		if (!params.button) params.button = "left";
	} else if (action === "right_click" || action === "right_click_at") {
		action = "live_click";
		params.button = "right";
	} else if (action === "middle_click" || action === "middle_click_at") {
		action = "live_click";
		params.button = "middle";
	} else if (action === "double_click") {
		action = "live_click";
		if (!params.button) params.button = "left";
		params.count = 2;
	} else if (action === "triple_click") {
		action = "live_click";
		if (!params.button) params.button = "left";
		params.count = 3;
	} else if (action === "left_click_drag") action = "live_drag";
	else if (action === "type_text" || action === "type") action = "live_type";
	else if (action === "press_key" || action === "press" || action === "key" || action === "hotkey")
		action = "live_key";
	else if (action === "drag_and_drop_at" || action === "drag") action = "live_drag";
	else if (action === "scroll_at" || action === "scroll") action = "live_scroll";
	else if (action === "paste" || action === "clipboard_paste") action = "live_paste";

	// Identity of THIS injection step — used both by the abort gate (does the
	// incoming attempt repeat the stuck step?) and by the observers (does the
	// streak count this step or restart?).
	const stepKey = driveLoopStepKey(action, params);
	const okText = (text: string, extra?: Record<string, unknown>): AgentToolResult => ({
		content: [{ type: "text", text }],
		details: { driveLoop: driveLoopStatus(), ...(extra ?? {}) },
	});
	const okObserve = (actionName: string, text: string, extra?: Record<string, unknown>): AgentToolResult => {
		driveLoopObserve(
			actionName,
			true,
			actionName === "live_scroll" ? (params.direction ?? undefined) : undefined,
			stepKey,
		);
		return okText(text, extra);
	};
	const errText = (text: string, code?: string): AgentToolResult => ({
		content: [{ type: "text", text }],
		details: code ? { error: code, driveLoop: driveLoopStatus() } : { driveLoop: driveLoopStatus() },
	});
	const errObserve = (actionName: string, text: string, code?: string): AgentToolResult => {
		driveLoopObserve(
			actionName,
			false,
			actionName === "live_scroll" ? (params.direction ?? undefined) : undefined,
			stepKey,
		);
		return errText(text, code);
	};
	const batchAbort = (
		actionName: string,
		completed: number,
		total: number,
		applied: Array<{ index: number; target?: string; frame: [number, number] }>,
		fail: { code: string; error: string },
	): AgentToolResult => {
		driveLoopObserve(actionName, false, undefined, stepKey);
		const kind = batchFailureKind(fail.code);
		const advice =
			kind === "transient"
				? "Re-issue the batch once the race clears."
				: "Re-eye to see what the earlier steps actually did, then re-aim — retrying unchanged will fail the same way.";
		return {
			content: [
				{
					type: "text",
					text: `Batch stopped after ${completed}/${total} step${total === 1 ? "" : "s"}. ${fail.error} [${kind}] ${advice}`,
				},
			],
			details: {
				error: fail.code,
				batchFailureKind: kind,
				stepsCompleted: completed,
				stepsTotal: total,
				batch: { steps: applied, total },
				driveLoop: driveLoopStatus(),
			},
		};
	};

	if (action === "live_mode_on") {
		liveModeEnabled = true;
		// Preauthorization: the model may ask to have specific injection kinds
		// approved up-front (D004 per-kind gate, satisfied in advance) so a
		// multi-step automation flow doesn't deadlock on a mid-flow prompt.
		// Only the six injection kinds are accepted — mode toggles, probe and
		// live_eye stay read-tier and unrelated.
		if (params.preAuthorize?.length) {
			for (const k of params.preAuthorize) liveAuthorizedKinds.add(k);
		}
		// Enabling app-control is the natural moment to make sure the input
		// daemon is actually up — otherwise every live_* action fails with a
		// "no-daemon" error until someone starts ydotoold by hand. Best-effort:
		// if it can't start (no uinput/udev), the probe/actions will say so.
		const daemonUp = await ensureYdotoold();
		// Phase 3: adaptive observation refresher — while app-control is ON,
		// cheap probe-only ticks keep the continuous observation current so
		// agent turn latency no longer expires the human-eye freshness gate.
		startObservationRefresher();
		const pre = params.preAuthorize?.length ? ` Pre-authorized: ${params.preAuthorize.join(", ")}.` : "";
		return okText(
			`App-control mode is ON. live_* actions may drive the focused window on your real desktop. Peter stays in control: the first use of each action kind prompts for approval.${pre}${daemonUp ? "" : " Warning: ydotool input daemon could not be started — injection may fail (see live_backend_probe)."}`,
			{ liveMode: true, ydotoold: daemonUp, preAuthorized: params.preAuthorize ?? [] },
		);
	}
	if (action === "live_mode_off") {
		liveModeEnabled = false;
		stopObservationRefresher();
		return okText("App-control mode OFF — live input disabled.", { liveMode: false });
	}
	if (action === "live_mode_status" || action === "live_backend_probe") {
		const probe = await probeBackends();
		const driver = detectPlatformDriver();
		const win = await getDriverActiveWindow().catch(() => undefined);
		const xdgPortal = await probeXdgDesktopPortal().catch(() => null);
		const libei = await probeWaylandLibei().catch(() => null);
		const pointer = resolveBackend(probe, win?.xwayland, "pointer");
		const keyboard = resolveBackend(probe, win?.xwayland, "keyboard");
		const frame = lastInputFrame;
		const lines = [
			`App-control mode: ${liveModeEnabled ? "ON" : "OFF"}${obsRefresherRunning ? " (observation refresher running)" : ""}`,
			`Platform: ${driver.label} (driver: ${driver.id})`,
			`Backends: ydotool=${probe.ydotool} (daemon: ${probe.ydotoold ? "up" : "DOWN"}) | xdotool=${probe.xdotool} | wtype=${probe.wtype} | cliclick=${!!probe.cliclick} | osascript=${!!probe.osascript} | powershell=${!!probe.powershell}`,
			...(xdgPortal ? [`XDG Portal (${xdgPortal.desktopSession}): ${xdgPortal.note}`] : []),
			...(libei ? [`Wayland libei: ${libei.note}`] : []),
			`Focused window: ${win ? `"${win.title}" (${win.class}) — ${win.xwayland ? "XWayland" : "native Wayland"}` : "none (focus one first)"}`,
			`Resolved backend → pointer: ${pointer}${pointer === "no-daemon" ? " — start ydotoold / add the uinput udev rule" : ""}; keyboard/type: ${keyboard}`,
			`Authorized kinds: ${liveAuthorizedKinds.size ? [...liveAuthorizedKinds].join(", ") : "(none — first use of each kind prompts Peter)"}`,
			`Last screenshot frame: ${frame ? `${frame.kind} ${frame.scaledW}x${frame.scaledH}${frame.address ? ` @ ${frame.address}` : ""}` : "none — screenshot the target window first"}`,
		];
		return okText(lines.join("\n"), {
			liveMode: liveModeEnabled,
			platform: driver.id,
			probe,
			xdgPortal,
			libei,
			focused: win,
			resolvedPointer: pointer,
			resolvedKeyboard: keyboard,
			frame,
		});
	}

	// ---- injection actions: opt-in gate + drive-loop abort gate ----
	if (!liveModeEnabled) {
		return errText(
			'App-control mode is OFF (D004 safety gate). Enable it with action "live_mode_on" first — live input drives your real desktop.',
			"mode_off",
		);
	}
	const abort = driveLoopAbortReason(stepKey);
	if (abort) {
		return errText(`Drive-loop guardrail tripped before "${action}": ${abort}.`, "drive_loop_abort");
	}
	// Fail-closed final-action / password guardrail (phase-3): refuse before
	// any backend work. Applies to live_click (target), live_type/live_key
	// (keys naming a final action, or secrets into a password prompt).
	const refusal = guardrailRefusal(action, { target: params.target, keys: params.keys });
	if (refusal) {
		return errText(refusal, "guardrail_refusal");
	}
	// D003 — press queue. Same-turn presses arrive in submission order but
	// are dispatched in parallel; take a FIFO slot so "click the field, then
	// type" behaves as written. Reads and live_move skip the queue entirely.
	// The wait is abort-aware: a cancelled press leaves the queue instead of
	// blocking every press behind it until the turn is torn down.
	if (!queued && LIVE_PRESS_ACTIONS.has(action)) {
		if (signal?.aborted) {
			return errText("Cancelled while waiting for the injection queue — nothing was injected.", "aborted");
		}
		return withInjectionQueue(() => executeLiveAction(action, params, session, signal, onUpdate, true));
	}
	const probe = await probeBackends();
	let activeWin = await getDriverActiveWindow();
	// If the focused window is a terminal/CLI where input is restricted, but the action
	// targets an application window previously captured in lastInputFrame, auto-focus that app.
	if (
		lastInputFrame?.address &&
		activeWin?.address &&
		lastInputFrame.address !== activeWin.address &&
		restrictedAppHit(activeWin.class)
	) {
		const driver = detectPlatformDriver();
		await driver.windows.focusWindow(lastInputFrame.address).catch(() => null);
		const refocused = await getDriverActiveWindow().catch(() => null);
		if (refocused) activeWin = refocused;
	}
	const win: DesktopWindowInfo =
		activeWin && activeWin.address
			? activeWin
			: {
					address: "0xroot",
					title: "Desktop",
					class: "desktop",
					focused: true,
					at: [0, 0],
					size: [1920, 1080],
					workspace: 1,
					xwayland: false,
				};
	// Restricted-app guardrail: never type/click into a terminal or the
	// agent's own CLI — the bash tool covers shell work, and keystrokes here
	// risk self-injection. Checked after focus so the refusal names the app.
	const appRefusal = restrictedAppRefusal(action, win);
	if (appRefusal) {
		return errText(appRefusal, "guardrail_refusal");
	}
	const isPointer = action === "live_move" || action === "live_click" || action === "live_drag";
	const kind: InputKind =
		isPointer || action === "live_scroll"
			? "pointer"
			: action === "live_type" || action === "live_paste"
				? "type"
				: "keyboard";
	let backend = resolveBackend(probe, win.xwayland, kind);
	let chain = resolveBackendChain(probe, win.xwayland, kind);
	if (backend === "no-daemon") {
		// One-shot recovery: bring the daemon up on demand so the first
		// injection works without Peter having to start ydotoold by hand.
		const daemonUp = await ensureYdotoold();
		if (!daemonUp) {
			return errText(
				"ydotool is installed but ydotoold (its daemon) could not be started. Check the uinput udev rule and that you're in the 'input' group, then retry.",
				"no_daemon",
			);
		}
		// Daemon came up: re-resolve the backend with fresh probe data.
		const reProbe = await probeBackends();
		backend = resolveBackend(reProbe, win.xwayland, kind);
		chain = resolveBackendChain(reProbe, win.xwayland, kind);
		if (backend === "no-daemon" || backend === "none") {
			return errText("Input backend unavailable even after starting ydotoold.", "no_daemon");
		}
	}
	if (backend === "none") {
		const liveDriver = detectPlatformDriver();
		return errText(
			`No input backend for ${liveDriver.id} (${win.xwayland ? "XWayland" : "native"} window): install ydotool + ydotoold (Linux), cliclick/osascript (macOS), or PowerShell (Windows). Run live_backend_probe for the full picture.`,
			"no_backend",
		);
	}

	const isComputerUseAction =
		AGY_LIVE_ACTIONS.has(originalAction) ||
		AGY_LIVE_ACTIONS.has(action) ||
		action === "live_move" ||
		action === "live_click" ||
		action === "move_cursor" ||
		action === "click_at";
	const verify = params.verify !== undefined ? params.verify : !isComputerUseAction;
	const verifyStartedAt = Date.now();
	const withVerify = async (
		lead: string,
		extra?: Record<string, unknown>,
		expectedInsertion?: string,
	): Promise<AgentToolResult> => {
		// Drive-loop bookkeeping: reaching verify means the injection ran.
		// Central success observation for every live_* branch (clippy pattern).
		driveLoopObserve(action, true, action === "live_scroll" ? (params.direction ?? undefined) : undefined, stepKey);
		if (!verify) return okText(lead, extra);
		// Drive loop: let the interface settle after the action before the
		// verify read. For scrolling, motion is continuous so settle is brisk (60ms);
		// for key/type/click, settle takes up to 800ms.
		const defaultSettle = action === "live_scroll" ? 60 : 800;
		const settleMs = Number(process.env.LIVE_SETTLE_MS ?? defaultSettle);
		const settleChanges = await settle(settleMs, 250);
		// Sweep the previous verify frame first (same ephemerality contract as
		// the eye glance — context keeps ~1 verify frame across a flow).
		const swept = (await session?.dropLiveVerifyImages?.()) ?? 0;
		const cap = await captureLiveFrame(lead);
		if ("error" in cap) return okText(`${lead} (verify screenshot failed: ${cap.error})`, extra);

		// Continuous scroll view update: automatically extract and register
		// click targets from the newly visible view after scrolling so the agent
		// has immediate access to new buttons/links without needing a screenshot.
		let scrolledTargetsCount = 0;
		if (action === "live_scroll" && cap.framePath && cap.frame) {
			try {
				const ocr = await ocrFrame(cap.framePath, {});
				let words = ocr.words ?? [];
				if (win.pid) {
					words = await groundWindowWithAtspi(
						words,
						{ pid: win.pid, at: win.at, size: win.size },
						cap.frame,
					);
				}
				const newTargets = clickTargetsFromOcr(words, cap.frame, "physical");
				if (newTargets.length > 0) {
					rememberClickTargets(newTargets, cap.frame);
					scrolledTargetsCount = newTargets.length;
				}
				if (ocr.text) {
					rememberOcrText(ocr.text);
				}
			} catch {
				// best effort
			}
		}
		let insertion: Record<string, unknown> | undefined;
		if (expectedInsertion !== undefined) {
			const normalize = (value: string) => value.replace(/\s+/g, " ").trim().toLocaleLowerCase();
			const wanted = normalize(expectedInsertion);
			const token = wanted.replace(/\s+/g, "");
			// A field value can wrap and re-read in the downscaled verify frame, so
			// its OCR is unreliable exactly when the value is long enough to matter.
			// The verdict therefore comes from a NATIVE-resolution read of the field
			// row; the frame reading is corroborating evidence only. Locate the row
			// by the token's frame word box, falling back to the pointer (which is
			// not the text caret) only when no word box can be found.
			let frameText = "";
			let frameWords: OcrWordBox[] | undefined;
			if (cap.framePath) {
				const ocr = await ocrFrame(cap.framePath, {});
				frameText = ocr.text;
				frameWords = ocr.words;
			}
			const frameSeen = normalize(frameText).replace(/\s+/g, "").includes(token);
			let nativeText: string | null = null;
			let nativeAnchor: "frame_word" | "pointer" | "none" = "none";
			try {
				if (lastInputFrame && lastInputFrame.scaledW > 0) {
					const fx = lastInputFrame.physW / lastInputFrame.scaledW;
					const fy = lastInputFrame.physH / lastInputFrame.scaledH;
					const hit = (frameWords ?? []).find(w => normalize(w.text).replace(/\s+/g, "").includes(token));
					let screen: { x: number; y: number } | null = null;
					let boxLeft = 460;
					let boxAbove = 20;
					if (hit) {
						screen = { x: lastInputFrame.atX + hit.x * fx, y: lastInputFrame.atY + hit.y * fy };
						boxLeft = 16;
						boxAbove = Math.round(hit.h * fy) + 12;
						nativeAnchor = "frame_word";
					} else {
						const caret = await detectPlatformDriver().capture.cursorPos();
						if (caret) {
							screen = caret;
							nativeAnchor = "pointer";
						}
					}
					if (screen) {
						nativeText = await ocrRegionNative(
							insertionProbeRegion(lastInputFrame, screen, {
								left: boxLeft,
								right: lastInputFrame.physW,
								above: boxAbove,
								below: 30,
							}),
						);
					}
				}
			} catch {
				// Native confirmation is best-effort; the frame reading still stands.
			}
			const nativeSeen = nativeText !== null && normalize(nativeText).replace(/\s+/g, "").includes(token);
			const verdict = insertionVerdict({
				nativeSeen,
				frameSeen,
				rowLocated: nativeText !== null && nativeAnchor === "frame_word",
			});
			insertion = {
				expectedText: expectedInsertion,
				verified: verdict,
				nativeVerified: nativeText !== null ? nativeSeen : null,
				frameSeen,
				nativeAnchor,
				detectedText: nativeText ?? frameText,
				nativeText,
				frameText,
				method: nativeText !== null ? "native_field_row_ocr" : "settled_frame_ocr",
				windowAddress: win.address,
			};
		}
		// Like live_eye: deliver the full verify capture (OCR text for a
		// visionless model, pixels+OCR for a vision-capable one) as a hidden
		// steer; the tool result stays a tiny one-liner.
		const steerParts: string[] = [
			cap.text,
			`Verify frame after the live input action (ephemeral — replaced next verify;${swept > 0 ? ` swept ${swept} older verify frame(s)` : " no older verify frames in context"}${settleChanges > 0 ? `; settled after ${settleChanges} change(s)` : " (UI was already quiet)"}).`,
		];
		const modelSeesImages = session?.supportsVision?.() ?? true;
		if (!modelSeesImages) {
			// The visionless model can't see pixels at all — give it the OCR
			// text layer so it can still confirm the effect of the action.
			const ocrPath = cap.framePath;
			if (ocrPath) {
				const ocr = await ocrFrame(ocrPath, {});
				steerParts.unshift(
					ocr.text
						? `On-screen text after the action (${ocr.text.length} chars, tesseract ${ocr.mode ?? "native"}):`
						: "OCR produced no text after the action (frame may contain no readable text).",
				);
				if (ocr.text) {
					steerParts.push(ocr.text.length > 8000 ? `${ocr.text.slice(0, 8000)}\n…[truncated]` : ocr.text);
					// Durable copy: live-verify steers are swept like eye glances.
					CameraWatchLoop.recordExternalOcr(ocr.text, "verify");
					rememberOcrText(ocr.text);
				}
			}
		}
		const steerContent: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
			{ type: "text", text: steerParts.join("\n") },
		];
		if (modelSeesImages && cap.image) {
			steerContent.push({ type: "image", data: cap.image.data, mimeType: cap.image.mimeType });
		}
		let attached = false;
		if (session && "sendCustomMessage" in session) {
			try {
				await session.sendCustomMessage?.(
					{
						// Same mechanism as eye-glance: hidden steer, no turn trigger.
						customType: "live-verify",
						content: steerContent,
						display: false,
						details: { liveVerify: { at: Date.now() }, frame: cap.frame },
						attribution: "agent",
					},
					{ deliverAs: "nextTurn", triggerTurn: false },
				);
				attached = true;
			} catch {
				// Fire-and-forget; fall back to inline below if the session is
				// shutting down.
			}
		}
		// The verify capture re-anchors the observation (it is the freshest
		// address-exact reading); hidden-steer ephemerality is unchanged.
		// win already carries the probe-reported live rect, so the anchor is
		// crop-independent exactly like the eye/screenshot sites.
		const reanchor: Record<string, unknown> = cap.frame?.address
			? anchorLiveObservation([
					{
						frame: cap.frame,
						windowRect: win.size[0] > 0 && win.size[1] > 0 ? { at: win.at, size: win.size } : undefined,
					},
				])
			: {};
		// Structured verification (continuous control): freshness, focus
		// identity, capture timing, and settle result ride in details so a
		// caller can PROVE the observation was fresh, not just assume it.
		const snapshot = liveObservation.get();
		const verification = {
			observationAgeMs: snapshot ? Math.max(0, Date.now() - snapshot.capturedAt) : null,
			observationAddress: snapshot?.address ?? null,
			observationGeneration: snapshot?.generation ?? null,
			ocrConfidence: snapshot?.ocrConfidence ?? null,
			focusedAddress: win.address,
			focusedTitle: win.title,
			focusedClass: win.class,
			settleChanges,
			verifyMs: Date.now() - verifyStartedAt,
		};
		const targetNotice =
			scrolledTargetsCount > 0
				? ` — live view updated with ${scrolledTargetsCount} click targets registered. No need to take a screenshot; click targets are active.`
				: attached
					? " — verify frame attached for the model."
					: " (verify frame could not be attached; verify:false to skip)";
		return okText(
			`${lead}${targetNotice}`,
			{
				success: true,
				frame: cap.frame,
				steerAttached: attached,
				swept,
				verification,
				...(extra ?? {}),
				...(insertion ? { insertion } : {}),
				...reanchor,
			},
		);
	};

	// Validate-before-run: every fail-without-touching check (guardrails,
	// frame presence/staleness, target resolution, bounds) runs BEFORE any
	// backend subprocess. Failures stop and ask — nothing is injected.
	// Continuous observation joins validation: the session snapshot must be
	// fresh and anchored to THIS window, or the action refuses (fail-closed)
	// with an actionable code instead of driving from a stale reading.
	// The cheap focus probe (win) already carries the live geometry
	// (at/size) AND the exact address, so identity is proven for free on
	// every action — no extra capture. lastInputFrame is reused as the
	// pre-action frame when it belongs to the currently focused window.
	// No extra capture: the cheap focus probe (win) already reports the live
	// window rect. When it matches the anchor, noteWindowRect keeps the
	// observation's identity current for this generation — the eye stays
	// continuous while the scene holds still. Focus loss is caught by the
	// address branch inside observationInputStatus (never redirected).
	const snap0 = liveObservation.get();
	if (
		snap0 &&
		!snap0.superseded &&
		snap0.address === win.address &&
		snap0.frame &&
		snap0.frame.kind === "window" &&
		snap0.frame.address === win.address &&
		win.size[0] > 0 &&
		win.size[1] > 0
	) {
		liveObservation.noteWindowRect(snap0.generation, { at: win.at, size: win.size });
	}
	const obsStatus = observationInputStatus({
		snapshot: liveObservation.get(),
		activeAddress: win.address,
		freshFrame:
			lastInputFrame && (lastInputFrame.kind === "fullscreen" || lastInputFrame.address === win.address)
				? lastInputFrame
				: null,
		activeGeometry: { at: win.at, size: win.size },
	});
	// Lazy click-target hydration (cursor fix): vision callers skip OCR on
	// screenshots for latency, so a target: click can arrive with an EMPTY
	// pool — the old refusal looped ("re-eye" → screenshot → still no words).
	// OCR the already-saved scaled frame ONCE here; later clicks hit the pool.
	// Skipped when words already exist (a miss then means the word is truly
	// absent), when the capture opted out via ocr:false, or when the
	// observation isn't fresh (validation will refuse anyway).
	if (
		isPointer &&
		params.target &&
		lastClickTargets.length === 0 &&
		lastFramePath &&
		lastInputFrame &&
		!lastCaptureOcrOptOut &&
		obsStatus.state === "fresh"
	) {
		try {
			// Pin the pairing frame BEFORE the await: a concurrent same-turn
			// capture may swap lastInputFrame while OCR runs, and boxes must
			// stay paired to the file they were read from.
			const readingFrame = lastInputFrame;
			const targetOcrPath = lastRawPath && fs.existsSync(lastRawPath) ? lastRawPath : lastFramePath;
			const ocr = await ocrFrame(targetOcrPath, {});
			const targets = clickTargetsFromOcr(
				ocr.words,
				readingFrame,
				targetOcrPath === lastRawPath ? "physical" : "scaled",
			);
			if (targets.length > 0) rememberClickTargets(targets, readingFrame);
		} catch {
			// hydration is best-effort — the refusal below still lands
		}
	}
	// ---- Click batches: plan the WHOLE sequence before injecting any of it.
	// A batch is the one input shape where a refusal can arrive AFTER steps
	// that would already have fired, so the plan is built and fully validated
	// here — before the single-click validator, before the aim, before any
	// press. If any step is bad, NOTHING is injected (not even step 1).
	const batchPlan = params.steps
		? planClickBatch(params.steps, {
				frame: lastInputFrame,
				focusedAddress: win.address,
				resolve: word => {
					const hit = resolveClickTarget(word);
					return hit ? { x: hit.x, y: hit.y } : null;
				},
			})
		: null;
	if (batchPlan && !batchPlan.ok) {
		const where =
			batchPlan.failedAt >= 0
				? `Step ${batchPlan.failedAt + 1} of ${params.steps!.length} refused; no clicks were injected.`
				: "The batch was refused; no clicks were injected.";
		return errText(
			`${where} ${batchPlan.error} [${batchPlan.kind === "transient" ? "transient" : "permanent"}] ${
				batchPlan.kind === "transient"
					? "Re-issue the same batch once the race clears."
					: "Re-eye and re-aim — the same batch will fail identically."
			}`,
			batchPlan.code,
		);
	}
	const validation = validateInjection({
		action,
		x: params.x,
		y: params.y,
		x2: params.x2,
		y2: params.y2,
		path: params.path,
		pace: params.pace,
		target: params.target,
		keys: params.keys,
		modifiers: params.modifiers,
		frame: lastInputFrame,
		focusedAddress: win.address,
		observation: obsStatus,
	});
	if (!validation.ok) {
		return errText(validation.error, validation.code);
	}
	if (isPointer) {
		const frame = lastInputFrame!;
		if (params.path) {
			// Continuous multi-waypoint glide (path xor x/y, enforced by
			// validateInjection): ONE focus-guarded run with per-hop pacing
			// from livePathTrajectory — no stop-and-start between segments —
			// a single cursor verify and one verify frame at the landing.
			const path = params.path;
			const pathScale = await detectOutputScale();
			const hypr = detectPlatformDriver().id === "hyprland";
			// LOGICAL space on hyprland (hyprctl movecursor); PHYSICAL capture
			// px elsewhere (ydoMove/xdoMove absolute) — same mapping as the
			// single-aim path below.
			const targets = path.map(w => {
				const phys = frameToPhysical(frame, w.x, w.y);
				return hypr ? physicalToLogical(phys.x, phys.y, pathScale) : phys;
			});
			// Start at the live cursor so pacing and entry edges stay
			// continuous; fall back to waypoint 0 when the cursor is unreadable
			// (still an in-bounds start — validateInjection checked all hops).
			let start = targets[0]!;
			try {
				const cur = await detectPlatformDriver().capture.cursorPos();
				if (cur) start = { x: cur.x, y: cur.y };
			} catch {
				// cursor read unsupported — begin at waypoint 0
			}
			const hops = livePathTrajectory(start, targets, { pace: params.pace });
			// ONE focus guard for the whole journey (per spec) — hops are pure
			// pointer moves (hyprctl movecursor / absolute warp), so no input can
			// leak even if focus changes mid-run; the landing is still grounded
			// by the cursor verify + address-exact verify frame below. Re-assert
			// once after the run: a changed focus then FAILS the report.
			const focusError = await assertInputFocus(win.address);
			if (focusError) return errObserve(action, focusError);
			// Emit the WHOLE journey as one operation per backend instead of
			// spawning a process per hop. Measured cost per hop: hyprctl spawn
			// 11.6-15.0 ms, hyprland IPC socket 0.82 ms, chained xdotool
			// 0.66 ms — spawn was ~half of every glide's wall clock and its
			// variance was what made the cadence uneven.
			// Mid-flight observation (eye+cursor together): bounded captures
			// launched CONCURRENTLY with the glide — never awaited inside the
			// hop loop, so a capture can never stall the cadence. Milestones are
			// hop counts (the pointer is genuinely in motion when they fire).
			// Paths only in details; the single image block stays the
			// post-landing verify frame.
			const MID_CAPTURE_MAX = 4;
			const midCapturePromises: Array<Promise<LiveCapture | { error: string }>> = [];
			const midAt = new Set<number>();
			for (let k = 1; k <= MID_CAPTURE_MAX; k++) {
				midAt.add(Math.ceil((hops.length * k) / (MID_CAPTURE_MAX + 1)));
			}
			let midApplied = 0;
			let glideAborted = false;
			let glideApplied = hops.length;
			const onMidHop = (applied: number): void => {
				if (!midAt.has(applied) || midCapturePromises.length >= MID_CAPTURE_MAX) return;
				midCapturePromises.push(
					captureLiveFrame(`Mid-flight: hop ${applied}/${hops.length}.`).catch(() => ({
						error: "mid-flight capture failed",
					})),
				);
			};
			// Streaming progress partial (stream-only — the final result replaces
			// it, so nothing lands in model context). First hop emits immediately;
			// after that at most one update per 500ms. The xdotool backend below
			// has no per-hop hook, so it reports no partials.
			let lastProgressAt = 0;
			const reportProgress = (applied: number): void => {
				if (!onUpdate) return;
				const now = performance.now();
				if (applied > 1 && now - lastProgressAt < 500) return;
				lastProgressAt = now;
				const pace = params.pace ?? "natural";
				onUpdate({
					content: [{ type: "text", text: `Gliding… ${applied}/${hops.length} hops (${pace} pace).` }],
					details: { glideProgress: { applied, total: hops.length, pace } },
				});
			};
			// Capture children run niced while the pointer moves (capture-priority):
			// our own convert/tesseract/grim churn otherwise starves the compositor
			// and inflates every hop's IPC ack (measured 78ms → 16ms median). Every
			// exit — abort, glide failure, throw — disarms via finally.
			setGlideCaptureNice(true);
			// Hold the in-flight flag for the whole pointer run (D002): a
			// same-turn click/type must refuse rather than press at a mid-path
			// coordinate. Same try/finally as the capture-nice arm, so abort
			// and failure both release it.
			beginGlide();
			try {
				if (hypr) {
					// Socket, not `hyprctl --batch`: the batch runs every hop in one
					// compositor tick, which teleports instead of gliding.
					const outcome = await hyprGlidePaced(hops, {
						timeoutMs: 8000,
						frameMs: await frameMs(),
						signal,
						onHop: applied => {
							midApplied = applied;
							onMidHop(applied);
							reportProgress(applied);
						},
					});
					if (outcome.aborted) {
						glideAborted = true;
						glideApplied = outcome.applied;
					} else if (!outcome.ok) {
						return errText(
							`Glide failed after ${outcome.applied}/${hops.length} hops: ${outcome.error ?? "unknown error"}`,
							"glide_failed",
						);
					}
				} else if (backend === "ydotool") {
					// ydoMove is an absolute mapped move; ydotoold has no ABS cap, so
					// these stay sequential spawns (correctness over speed here).
					// Dwell is frame-aligned so each hop lands on a display frame.
					const frame = await frameMs();
					let ydoAborted = false;
					for (const hop of hops) {
						if (signal?.aborted) {
							ydoAborted = true;
							break;
						}
						const cmd = ydoMove(hop.x, hop.y);
						const res = await runCmd(cmd[0]!, cmd.slice(1), { timeout: 8000 });
						if (res.code !== 0)
							return errText(
								`Glide step ${cmd.slice(1).join(" ")} failed: ${res.stderr || res.stdout}`,
								"glide_failed",
							);
						midApplied++;
						onMidHop(midApplied);
						reportProgress(midApplied);
						const gap = frameAlignedGap(hop.gapMs, frame);
						if (gap > 0) await new Promise(r => setTimeout(r, gap));
					}
					if (ydoAborted) {
						glideAborted = true;
						glideApplied = midApplied;
					}
				} else {
					// X11 fallback: the whole journey is ONE xdotool script (its
					// inline sleeps carry the dwell), so there is no per-hop hook —
					// mid-flight captures, progress partials, and abort are NOT supported on this
					// backend; the script runs to completion (30s timeout bound).
					// One `xdotool -` process for the entire journey; the inline
					// sleeps carry each hop's dwell exactly, frame-aligned so every
					// hop is revealed on a display frame boundary.
					const script = xdoGlideScript(hops, await frameMs());
					const res = await runCmd("sh", ["-c", `printf '%s' "$GLIDE" | xdotool -`], {
						env: { GLIDE: script },
						timeout: 30_000,
					});
					if (res.code !== 0) {
						return errText(`Glide failed: ${res.stderr || res.stdout || `exit ${res.code}`}`, "glide_failed");
					}
				}
			} finally {
				setGlideCaptureNice(false);
				endGlide();
			}
			// Mid-flight captures ran concurrently with the glide; collect them
			// now (bounded ≤4, each already settled or failed by this point).
			const midResults = await Promise.all(midCapturePromises);
			const midPaths = midResults.flatMap(c => ("error" in c ? [] : [c.framePath]));
			const midNote =
				midPaths.length > 0
					? ` Captured ${midPaths.length} mid-flight frame${midPaths.length === 1 ? "" : "s"}.`
					: "";
			const focusAfter = await assertInputFocus(win.address);
			if (focusAfter) return errObserve(action, focusAfter);
			if (glideAborted) {
				// Cancelled mid-run: fail-closed but graceful — focus is already
				// re-asserted above, the landing warp is skipped (the pointer is
				// wherever the last acknowledged hop left it), and the collected
				// mid-flight frames still ship so the model can see the journey.
				return okText(
					`Glide aborted after ${glideApplied}/${hops.length} hops (cancel signal); focus re-asserted, landing warp skipped.${midNote}`,
					{ aborted: true, applied: glideApplied, total: hops.length, midFlightFrames: midPaths },
				);
			}
			liveAuthorizedKinds.add(action);
			const lastW = path[path.length - 1]!;
			const physLast = frameToPhysical(frame, lastW.x, lastW.y);
			const lastT = targets[targets.length - 1]!;
			// Land EXACT: read the cursor, then nudge the residual out so the
			// landing reports Δ0,0 instead of a 1px near-miss. Bounded and
			// fail-closed — an unreadable or unmoving cursor falls through to
			// cursorVerifyNote, which still reports MISMATCH.
			const warpTo = async (p: { x: number; y: number }): Promise<void> => {
				const cmd = hypr ? hyprMoveCursor(p.x, p.y) : backend === "ydotool" ? ydoMove(p.x, p.y) : xdoMove(p.x, p.y);
				await runCmd(cmd[0]!, cmd.slice(1), { timeout: 8000 });
			};
			let posNote = "";
			try {
				const landing = await convergeCursorLanding(lastT, {
					read: () => detectPlatformDriver().capture.cursorPos(),
					move: warpTo,
				});
				posNote = cursorVerifyNote(lastT, landing.read);
				if (landing.corrections > 0 && landing.read) {
					posNote += ` Landing converged in ${landing.corrections} correction${landing.corrections === 1 ? "" : "s"}.`;
				}
			} catch {
				// reads unsupported — verify frame still covers us
			}
			return withVerify(
				`Glided through ${path.length} waypoints (${hops.length} eased hops) landing frame (${lastW.x},${lastW.y}) → physical (${physLast.x},${physLast.y}).${posNote}${midNote}`,
				{ midFlightFrames: midPaths },
			);
		}
		const tx = validation.ok ? (validation.tx ?? params.x) : params.x;
		const ty = validation.ok ? (validation.ty ?? params.y) : params.y;
		const pt = frameToPhysical(frame, tx as number, ty as number);
		// Aiming happens in LOGICAL units on Wayland (hyprctl movecursor and
		// ydotool's mapped absolute moves), while frameToPhysical yields
		// PHYSICAL capture pixels — convert by the monitor scale (no-op at
		// scale 1, which is the common case).
		const scale = await detectOutputScale();
		const logical = physicalToLogical(pt.x, pt.y, scale);
		// Aim with the compositor (exact); ydotool absolute moves are unreliable on
		// Hyprland (no ABS cap on the virtual device — relative deltas + accel skew).
		// Glide, don't teleport: step the warp through eased intermediates so the
		// motion is visible in verify frames (agents can see the cursor travel
		// instead of jumping). Short hops land in one step; long ones ease.
		const aimSteps: string[][] = [];
		// Where the glide starts, in FRAME px, so the path it takes can be
		// sampled against the OCR pool when the move reports. Captured here
		// because this is the only place the start point is read — asking again
		// later would cost another fork for a value we already had.
		let glideFromFrame: { x: number; y: number } | null = null;
		if (detectPlatformDriver().id === "hyprland") {
			try {
				const from = await detectPlatformDriver().capture.cursorPos();
				if (from) {
					glideFromFrame = physicalToFrame(from, frame);
					for (const s of liveAimGlide(from, logical)) aimSteps.push(hyprMoveCursor(s.x, s.y));
				}
			} catch {
				// cursor read failed — fall back to a single warp below
			}
			if (aimSteps.length === 0) aimSteps.push(hyprMoveCursor(logical.x, logical.y));
		}
		const aim = aimSteps.length > 0 ? aimSteps[aimSteps.length - 1] : null;
		const clickAt = async (
			fx: number,
			fy: number,
			button: "left" | "right" | "middle",
			count: number,
		): Promise<string | null> => {
			const phys = frameToPhysical(frame, fx, fy);
			const outScale = await detectOutputScale();
			const point = physicalToLogical(phys.x, phys.y, outScale);
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					try {
						await runBridgeJson(bridge, bridgePointerClickArgs(point.x, point.y, button, count));
						return null;
					} catch (e) {
						// fall through
					}
				}
			}
			if (detectPlatformDriver().id === "hyprland") {
				const ok = await hyprFastMoveCursor(point.x, point.y);
				if (!ok) {
					await runSteps([hyprMoveCursor(point.x, point.y)], 0, win.address);
				}
			}
			const code = button === "right" ? YDO_RIGHT : button === "middle" ? YDO_MIDDLE : YDO_LEFT;
			const seq =
				backend === "ydotool" ? [ydoClickButton(code, count, 15)] : [xdoClick(phys.x, phys.y, button, count)];
			return runSteps(seq, 0, win.address);
		};
		// ---- Multi-click batch (live_click with `steps`) ------------------
		// The whole plan was already validated and refused-if-bad BEFORE this
		// point (see the steps handling above validateInjection), so reaching
		// here means no step is known-bad. That is the property that lets a
		// batch be safe: a late refusal never leaves earlier steps injected.
		if (action === "live_click" && params.steps && batchPlan?.ok) {
			const planned = batchPlan.planned;
			// Drive-loop: a batch counts as ONE step for repeat-streak purposes
			// (re-issuing the same batch is a model stuck on one plan), and
			// per-step accounting would let a 12-step batch trip the streak
			// inside a single call, aborting a legitimate flow as a false
			// "stuck" verdict. A batch that fails still observes once, as a
			// failure, so a repeatedly-failing batch does trip the guard.
			const run = await runClickBatch(batchPlan.planned, {
				expectedWindowAddress: win.address,
				signal,
				click: step => clickAt(step.tx, step.ty, step.button, step.count),
				resolve: word => {
					const hit = resolveClickTarget(word);
					return hit ? { x: hit.x, y: hit.y } : null;
				},
				// Frame-aligned so the next step lands on a display frame,
				// the same reason the glide hops align.
				sleep: async ms => {
					const framePeriod = await frameMs();
					await new Promise(r => setTimeout(r, frameAlignedGap(ms, framePeriod)));
				},
			});
			if (run.failure) {
				return batchAbort(
					action,
					run.completedSteps,
					run.applied.length || planned.length,
					run.applied,
					run.failure,
				);
			}
			liveAuthorizedKinds.add(action);
			driveLoopObserve(action, true, undefined, stepKey);
			const summary = run.applied
				.map(a => `${a.target ? `"${a.target}" ` : ""}@${a.frame[0]},${a.frame[1]}`)
				.join(" → ");
			return withVerify(
				`${planned.length} clicks in order on "${win.title}": ${summary}. Intermediate screens were not observed — re-eye to confirm the result.`,
				{ batch: { steps: run.applied, total: planned.length } },
			);
		}
		if (action === "live_move") {
			const hyprAim = detectPlatformDriver().id === "hyprland";
			let moveError: string | null = null;
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					try {
						await runBridgeJson(bridge, bridgePointerMoveArgs(logical.x, logical.y));
					} catch (e) {
						moveError = String(e);
					}
				}
			} else if (hyprAim) {
				const focusError = await assertInputFocus(win.address);
				if (focusError) return errObserve(action, focusError);
				const from = await detectPlatformDriver()
					.capture.cursorPos()
					.catch(() => null);
				if (from && Math.hypot(logical.x - from.x, logical.y - from.y) > 20) {
					const pts = liveAimGlide(from, logical);
					const gapMs = params.pace === "deliberate" ? 20 : params.pace === "natural" ? 12 : 8;
					const hops = pts.map(p => ({ x: p.x, y: p.y, gapMs }));
					const glideRes = await hyprGlidePaced(hops, { timeoutMs: 2000 });
					if (!glideRes.ok && !glideRes.aborted) {
						await hyprFastMoveCursor(logical.x, logical.y);
					}
				} else {
					const moved = await hyprFastMoveCursor(logical.x, logical.y);
					if (!moved) {
						moveError = await runSteps([hyprMoveCursor(logical.x, logical.y)], 0, win.address);
					}
				}
			} else {
				let steps: string[][];
				if (aimSteps.length > 0) {
					steps = aimSteps;
				} else if (backend === "ydotool") {
					steps = [ydoMove(pt.x, pt.y)];
				} else if (backend === "cliclick") {
					steps = [cliclickMove(pt.x, pt.y)];
				} else if (backend === "osascript") {
					steps = [osascriptMove(pt.x, pt.y)];
				} else if (backend === "powershell") {
					steps = [powershellMove(pt.x, pt.y)];
				} else {
					steps = [xdoMove(pt.x, pt.y)];
				}
				moveError = await runSteps(steps, aimSteps.length > 1 ? 15 : 0, win.address);
			}
			if (moveError) return errObserve(action, moveError);
			liveAuthorizedKinds.add(action);
			// Cursor-position verify (nuphus mouse_verify pattern): read the
			// cursor back and demand ≤2px error vs the aim point (same space:
			// hyprland logical, x11 pixels). Null/throw → reads unsupported,
			// skip silently — the verify frame still covers us.
			const warpTo = async (p: { x: number; y: number }): Promise<void> => {
				if (backend === "wlroots-bridge" || backend === "native-bridge") {
					const bridge = resolveDesktopBridge();
					if (bridge) {
						try {
							await runBridgeJson(bridge, bridgePointerMoveArgs(p.x, p.y));
							return;
						} catch {
							// fall through
						}
					}
				}
				if (hyprAim) {
					const ok = await hyprFastMoveCursor(p.x, p.y);
					if (ok) return;
				}
				let cmd: string[];
				if (hyprAim) {
					cmd = hyprMoveCursor(p.x, p.y);
				} else if (backend === "ydotool") {
					cmd = ydoMove(p.x, p.y);
				} else if (backend === "cliclick") {
					cmd = cliclickMove(p.x, p.y);
				} else if (backend === "osascript") {
					cmd = osascriptMove(p.x, p.y);
				} else if (backend === "powershell") {
					cmd = powershellMove(p.x, p.y);
				} else {
					cmd = xdoMove(p.x, p.y);
				}
				await runCmd(cmd[0]!, cmd.slice(1), { timeout: 8000 });
			};
			let posNote = "";
			try {
				const landing = await convergeCursorLanding(logical, {
					read: () => detectPlatformDriver().capture.cursorPos(),
					move: warpTo,
				});
				posNote = cursorVerifyNote(logical, landing.read);
				if (landing.corrections > 0 && landing.read) {
					posNote += ` Landing converged in ${landing.corrections} correction${landing.corrections === 1 ? "" : "s"}.`;
				}
			} catch {
				// reads unsupported — verify frame still covers us
			}
			// A move is the cheapest moment to learn what the pointer is now
			// over: nothing is pressed, so the answer is pure information and
			// the model can re-aim BEFORE committing to a click. This is the
			// hover-awareness path — the model sees the destination named
			// instead of inferring it from pixels.
			//
			// The CROSSED list answers "what did it travel over", sampled along
			// the same eased path the glide takes. It costs nothing: that path is
			// already computed above and the pool lookup is pure, so this is
			// motion telemetry with no background process and no extra fork.
			const crossed = glideFromFrame
				? pathTargetsCrossed(glideFromFrame, { x: tx as number, y: ty as number }, lastClickTargets, clickTargetGen)
				: [];
			return withVerify(
				`Moved pointer to ${params.target ? `"${params.target}" ` : ""}frame (${tx},${ty}) → physical (${pt.x},${pt.y}).${posNote}${pathCrossedNote(crossed)}${hoverNote(liveHoverTarget({ x: tx as number, y: ty as number }))}`,
			);
		}
		if (action === "live_click") {
			const button = params.button ?? "left";
			const count = params.count ?? 1;
			const code = button === "right" ? YDO_RIGHT : button === "middle" ? YDO_MIDDLE : YDO_LEFT;
			const hyprAim = detectPlatformDriver().id === "hyprland";
			// Close the loop BEFORE the click. The click steps already glide the
			// pointer onto the aim point, but a glide is a request, not a fact:
			// the compositor may clamp at a screen edge, a window may have moved
			// since the frame was captured, and the xdotool branch warps blind.
			// Reading back and converging here means the press lands where the
			// model was told — instead of the click being *reported* at a point
			// the pointer never reached. Unreadable cursors fall through to the
			// historical behaviour (no note) rather than failing a real click.
			const readCursor = async (): Promise<{ x: number; y: number } | null> => {
				try {
					return await detectPlatformDriver().capture.cursorPos();
				} catch {
					return null;
				}
			};

			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					try {
						await runBridgeJson(bridge, bridgePointerClickArgs(logical.x, logical.y, button, count));
						liveAuthorizedKinds.add(action);
						let post: { x: number; y: number } | null = null;
						try {
							post = await readCursor();
						} catch {
							// reads unsupported — verify frame still covers us
						}
						const hoverHit = liveHoverTarget({ x: tx as number, y: ty as number });
						return withVerify(
							`${count > 1 ? `${count}× ` : ""}${button} click ${params.target ? `"${params.target}" ` : ""}frame (${tx},${ty}) → logical (${logical.x},${logical.y}) on "${win.title}".${hoverNote(hoverHit)}`,
						);
					} catch {
						// fall through to fallback
					}
				}
			}

			const paramsRecord = params as unknown as Record<string, unknown>;
			const isFast = Boolean(paramsRecord.fast) || Boolean(paramsRecord.instant) || paramsRecord.speed === "fast";

			// Smooth, visible glide to target so the user sees the pointer move and land
			if (hyprAim) {
				if (isFast) {
					await hyprFastMoveCursor(logical.x, logical.y);
				} else {
					const from = await readCursor();
					if (from && Math.hypot(logical.x - from.x, logical.y - from.y) > 20) {
						const pts = liveAimGlide(from, logical);
						const hops = pts.map(p => ({ x: p.x, y: p.y, gapMs: 8 }));
						await hyprGlidePaced(hops, { timeoutMs: 1000 });
					} else {
						await hyprFastMoveCursor(logical.x, logical.y);
					}
				}
			}

			let pre: { read: { x: number; y: number } | null; corrections: number } | null = null;
			if (!isFast) {
				try {
					pre = await convergeCursorLanding(logical, {
						read: readCursor,
						move: async p => {
							if (hyprAim) {
								const ok = await hyprFastMoveCursor(p.x, p.y);
								if (ok) return;
							}
							let cmd: string[];
							if (hyprAim) {
								cmd = hyprMoveCursor(p.x, p.y);
							} else if (backend === "ydotool") {
								cmd = ydoMove(p.x, p.y);
							} else if (backend === "cliclick") {
								cmd = cliclickMove(p.x, p.y);
							} else if (backend === "osascript") {
								cmd = osascriptMove(p.x, p.y);
							} else if (backend === "powershell") {
								cmd = powershellMove(p.x, p.y);
							} else {
								cmd = xdoMove(p.x, p.y);
							}
							await runCmd(cmd[0]!, cmd.slice(1), { timeout: 8000 });
						},
					});
				} catch {
					// reads unsupported — verify frame still covers us
				}
			}
			// When cursor landing already converged onto target, execute the click button press directly!
			// Avoids re-executing historical aimSteps which rewinds cursor back to the start!
			let steps: string[][];
			if (backend === "ydotool") {
				steps =
					pre?.read || (isFast && hyprAim)
						? [ydoClickButton(code, count, 15)]
						: aim
							? [...aimSteps, ydoClickButton(code, count, 15)]
							: [ydoMove(pt.x, pt.y), ydoClickButton(code, count, 15)];
			} else if (backend === "cliclick") {
				steps = [cliclickClick(pt.x, pt.y, button, count)];
			} else if (backend === "osascript") {
				steps = [osascriptClick(pt.x, pt.y, button, count)];
			} else if (backend === "powershell") {
				steps = [powershellClick(pt.x, pt.y, button, count)];
			} else {
				steps = [xdoClick(pt.x, pt.y, button, count)];
			}
			const fail = await runSteps(steps, 0, win.address);
			if (fail) return errObserve(action, fail);
			liveAuthorizedKinds.add(action);
			// One read-back after the press: sample the pointer where it now
			// actually rests. A single sample is the honest measurement — the
			// click may legally have moved the cursor (a control can capture
			// the pointer), and re-converging here would "fix" a position the
			// user may be looking at. We report what we measured and let the
			// caller re-aim.
			let post: { x: number; y: number } | null = null;
			if (!isFast) {
				try {
					post = await readCursor();
				} catch {
					// reads unsupported — verify frame still covers us
				}
			}
			// Name what the press actually landed on. The OCR pool is in FRAME
			// px, and `tx/ty` are the frame coordinates of the aim, so they can
			// be looked up directly — the logical/physical cursor read above is
			// a different space and must NOT be used here. The AIM point is
			// used rather than the post-press sample because the press may have
			// moved the pointer; the question is "what did I hit", and the aim
			// is what the press was aimed at.
			const hoverHit = liveHoverTarget({ x: tx as number, y: ty as number });
			return withVerify(
				`${count > 1 ? `${count}× ` : ""}${button} click ${params.target ? `"${params.target}" ` : ""}frame (${tx},${ty}) → physical (${pt.x},${pt.y}) on "${win.title}".${clickLandingNote(pre, post, logical)}${hoverNote(hoverHit)}`,
			);
		}
		if (action === "live_drag") {
			const before = verify ? await captureLiveFrame("Before drag") : null;
			const end = frameToPhysical(frame, params.x2!, params.y2!);
			const endLogical = physicalToLogical(end.x, end.y, scale);
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					try {
						if (params.click_first) {
							await runBridgeJson(bridge, bridgePointerClickArgs(logical.x, logical.y, "left", 1));
							await new Promise(r => setTimeout(r, 40));
						}
						await runBridgeJson(bridge, bridgePointerDragArgs(logical.x, logical.y, endLogical.x, endLogical.y));
						liveAuthorizedKinds.add(action);
						let readEnd: { x: number; y: number } | null = null;
						try {
							readEnd = await detectPlatformDriver().capture.cursorPos();
						} catch {
							// skip
						}
						const endNote = cursorVerifyNote(endLogical, readEnd);
						return withVerify(
							`Dragged frame (${params.x},${params.y}) → (${params.x2},${params.y2}).${endNote}`,
							{
								drag: {
									expectedEnd: endLogical,
									readEnd,
									beforeFrame: before && !("error" in before) ? before.frame : null,
									beforeCaptureError: before && "error" in before ? before.error : undefined,
								},
							},
						);
					} catch (err) {
						return errObserve(action, String(err));
					}
				}
			}
			if (params.click_first) {
				const clickSeq =
					backend === "ydotool" ? [ydoClickButton(YDO_LEFT, 1, 15)] : [xdoClick(pt.x, pt.y, "left", 1)];
				await runSteps(clickSeq, 40, win.address);
			}
			if (backend === "cliclick") {
				const fail = await runSteps([cliclickDrag(pt.x, pt.y, end.x, end.y)], 0, win.address);
				if (fail) return errObserve(action, fail);
			} else if (backend === "osascript") {
				const fail = await runSteps([osascriptDrag(pt.x, pt.y, end.x, end.y)], 0, win.address);
				if (fail) return errObserve(action, fail);
			} else if (backend === "powershell") {
				const fail = await runSteps([powershellDrag(pt.x, pt.y, end.x, end.y)], 0, win.address);
				if (fail) return errObserve(action, fail);
			} else {
				const moves: string[][] = [];
				if (backend === "ydotool") {
					// Warp to the start with the compositor (button still up), then
					// read the pointer back — the sweep must be RELATIVE from the
					// real anchor because compositor warps deliver no held-button
					// motion events, and ydotool absolute is delta+accel skewed.
					const anchor = aim
						? (await runSteps(aimSteps, 0, win.address)) === null
							? await detectPlatformDriver().capture.cursorPos()
							: null
						: null;
					if (!anchor) {
						return errText(
							"Could not anchor the drag start (aim or cursor read failed) — refusing to inject a blind sweep.",
							"drag_anchor_failed",
						);
					}
					const dx = endLogical.x - anchor.x;
					const dy = endLogical.y - anchor.y;
					const stepCount = 8;
					for (let i = 1; i <= stepCount; i++) {
						// Interpolate in logical px; emit per-step REL deltas. Steps
						// stay ≤600 because the whole drag is clamped to the screen.
						const stepDx = (dx * i) / stepCount - (dx * (i - 1)) / stepCount;
						const stepDy = (dy * i) / stepCount - (dy * (i - 1)) / stepCount;
						moves.push(ydoMoveRelative(stepDx, stepDy));
					}
				} else {
					const start = xdoMove(pt.x, pt.y);
					moves.push(xdoMove(end.x, end.y));
					const fail = await runSteps([start], 0, win.address);
					if (fail) return errObserve(action, fail);
				}
				const fail = await runDragWithCleanup(
					{
						backend: backend === "ydotool" ? "ydotool" : "xdotool",
						shift: params.modifiers?.includes("shift") ?? false,
						start: [],
						moves,
					},
					argv => runSteps([argv], 24, win.address),
					signal,
					runInputRelease,
				);
				if (fail) return errObserve(action, fail);
			}
			liveAuthorizedKinds.add(action);
			let endNote = "";
			let readEnd: { x: number; y: number } | null = null;
			try {
				readEnd = await detectPlatformDriver().capture.cursorPos();
				endNote = cursorVerifyNote(endLogical, readEnd);
			} catch {
				// Endpoint reads are optional; the post-gesture verify frame remains available.
			}
			return withVerify(`Dragged frame (${params.x},${params.y}) → (${params.x2},${params.y2}).${endNote}`, {
				drag: {
					expectedEnd: endLogical,
					readEnd,
					beforeFrame: before && !("error" in before) ? before.frame : null,
					beforeCaptureError: before && "error" in before ? before.error : undefined,
				},
			});
		}
	}

	if (action === "live_type" || action === "live_paste") {
		if (chain.length === 0) {
			return errText(
				`No typing backend available (need ydotool+daemon, wtype, or xdotool on XWayland). Probe: ydotool=${probe.ydotool}/${probe.ydotoold ? "up" : "down"}, wtype=${probe.wtype}, xdotool=${probe.xdotool}.`,
				"no_backend",
			);
		}
		if (params.target && params.x === undefined) {
			const hit = resolveClickTarget(params.target);
			if (hit) {
				params.x = hit.x;
				params.y = hit.y;
			}
		}
		let focusedFirst = false;
		const shouldClickFirst = params.click_first !== false;
		if (params.x !== undefined && params.y !== undefined && lastInputFrame) {
			const pt = frameToPhysical(lastInputFrame, params.x, params.y);
			const scale = await detectOutputScale();
			const logical = physicalToLogical(pt.x, pt.y, scale);
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					await runBridgeJson(bridge, bridgePointerMoveArgs(logical.x, logical.y)).catch(() => {});
				}
			} else if (detectPlatformDriver().id === "hyprland") {
				const fastMoved = await hyprFastMoveCursor(logical.x, logical.y);
				if (!fastMoved) {
					await runCmd("hyprctl", ["dispatch", "movecursor", `${Math.round(logical.x)} ${Math.round(logical.y)}`]);
				}
			} else if (backend === "ydotool") {
				await runCmd("ydotool", [
					"mousemove",
					"--absolute",
					"-x",
					String(Math.round(pt.x)),
					"-y",
					String(Math.round(pt.y)),
				]);
			} else if (backend === "cliclick") {
				await runCmd("cliclick", [`m:${Math.round(pt.x)},${Math.round(pt.y)}`]);
			} else if (backend === "osascript") {
				const cmd = osascriptMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else if (backend === "powershell") {
				const cmd = powershellMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else {
				await runCmd("xdotool", ["mousemove", String(Math.round(pt.x)), String(Math.round(pt.y))]);
			}
			if (shouldClickFirst) {
				if (backend === "wlroots-bridge") {
					const bridge = resolveWlrootsBridge();
					if (bridge) {
						await runBridgeJson(bridge, bridgePointerClickArgs(logical.x, logical.y, "left", 1)).catch(() => {});
					}
				} else {
					const clickSeq =
						backend === "ydotool"
							? [ydoClickButton(YDO_LEFT, 1, 15)]
							: backend === "cliclick"
								? [["cliclick", `c:${Math.round(pt.x)},${Math.round(pt.y)}`]]
								: backend === "osascript"
									? [osascriptClick(pt.x, pt.y, "left", 1)]
									: backend === "powershell"
										? [powershellClick(pt.x, pt.y, "left", 1)]
										: [xdoClick(pt.x, pt.y, "left", 1)];
					await runSteps(clickSeq, 50, win.address);
				}
				focusedFirst = true;
			}
		} else if (params.click_first === true) {
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					const pos = (await detectPlatformDriver()
						.capture.cursorPos()
						.catch(() => null)) ?? { x: 500, y: 500 };
					await runBridgeJson(bridge, bridgePointerClickArgs(pos.x, pos.y, "left", 1)).catch(() => {});
					focusedFirst = true;
				}
			} else {
				const clickSeq = backend === "ydotool" ? [ydoClickButton(YDO_LEFT, 1, 15)] : [["xdotool", "click", "1"]];
				await runSteps(clickSeq, 50, win.address);
				focusedFirst = true;
			}
		}

		if (action === "live_paste") {
			const pasteText = params.text ?? params.keys;
			if (pasteText) {
				const isWayland = detectPlatformDriver().id === "hyprland" || Boolean(process.env.WAYLAND_DISPLAY);
				if (isWayland) {
					await runCmd("wl-copy", ["--", pasteText]);
				} else {
					const child = spawn("xclip", ["-selection", "clipboard"], {
						stdio: ["pipe", "ignore", "ignore"],
						detached: true,
					});
					child.stdin?.write(pasteText);
					child.stdin?.end();
					child.unref();
				}
			}
			const fail = await keyTextWith(chain, "ctrl+v", win.address);
			if (fail) return errObserve(action, fail);
			liveAuthorizedKinds.add(action);
			return withVerify(
				`Pasted into "${win.title}"${focusedFirst ? " (after focus click)" : ""}.`,
				undefined,
				pasteText,
			);
		}

		const text = params.keys ?? "";
		const isWayland = detectPlatformDriver().id === "hyprland" || Boolean(process.env.WAYLAND_DISPLAY);
		const fastRes = await tryClipboardFastType({
			text,
			windowClass: win.class,
			isWayland,
			sendChord: async chord => {
				const err = await keyTextWith(chain, chord, win.address);
				return !err;
			},
		});
		if (!fastRes.usedFast) {
			const fail = await typeTextWith(chain, text, win.address);
			if (fail) return errObserve(action, fail);
		}
		liveAuthorizedKinds.add(action);
		if (params.press_enter) {
			await keyTextWith(chain, "Return", win.address);
		}
		return withVerify(
			`Typed ${text.length} chars into "${win.title}"${focusedFirst ? " (after focus click)" : ""}${params.press_enter ? " (followed by Return)" : ""}${fastRes.usedFast ? ` (fast_type via ${fastRes.chord})` : chain[0] !== "ydotool" ? ` (backend: ${chain[0]})` : ""}.`,
			undefined,
			text,
		);
	}

	if (action === "live_key") {
		const spec = params.keys ?? "";
		if (chain.length === 0) {
			return errText(
				`No keyboard backend available (need ydotool+daemon, wtype, or xdotool on XWayland). Probe: ydotool=${probe.ydotool}/${probe.ydotoold ? "up" : "down"}, wtype=${probe.wtype}, xdotool=${probe.xdotool}.`,
				"no_backend",
			);
		}
		const fail = await keyTextWith(chain, spec, win.address);
		if (fail) return errObserve(action, fail);
		liveAuthorizedKinds.add(action);
		return withVerify(
			`Sent keys "${spec}" to "${win.title}"${chain[0] !== "ydotool" ? ` (backend: ${chain[0]})` : ""}.`,
		);
	}

	if (action === "live_scroll") {
		const dir = params.direction ?? "down";
		if (params.target && params.x === undefined) {
			const hit = resolveClickTarget(params.target);
			if (hit) {
				params.x = hit.x;
				params.y = hit.y;
			}
		}
		if (params.x === undefined && params.y === undefined && win.size) {
			params.x = Math.round(win.size[0] / 2);
			params.y = Math.round(win.size[1] / 2);
		}
		if (params.x !== undefined && params.y !== undefined && lastInputFrame) {
			const pt = frameToPhysical(lastInputFrame, params.x, params.y);
			const scale = await detectOutputScale();
			const logical = physicalToLogical(pt.x, pt.y, scale);
			if (backend === "wlroots-bridge" || backend === "native-bridge") {
				const bridge = resolveDesktopBridge();
				if (bridge) {
					await runBridgeJson(bridge, bridgePointerMoveArgs(logical.x, logical.y)).catch(() => {});
				}
			} else if (detectPlatformDriver().id === "hyprland") {
				const fastMoved = await hyprFastMoveCursor(logical.x, logical.y);
				if (!fastMoved) {
					await runCmd("hyprctl", ["dispatch", "movecursor", `${Math.round(logical.x)} ${Math.round(logical.y)}`]);
				}
			} else if (backend === "ydotool") {
				await runCmd("ydotool", [
					"mousemove",
					"--absolute",
					"-x",
					String(Math.round(pt.x)),
					"-y",
					String(Math.round(pt.y)),
				]);
			} else if (backend === "cliclick") {
				await runCmd("cliclick", [`m:${Math.round(pt.x)},${Math.round(pt.y)}`]);
			} else if (backend === "osascript") {
				const cmd = osascriptMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else if (backend === "powershell") {
				const cmd = powershellMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else {
				await runCmd("xdotool", ["mousemove", String(Math.round(pt.x)), String(Math.round(pt.y))]);
			}
			if (params.click_to_focus !== false) {
				if (backend === "wlroots-bridge") {
					const bridge = resolveWlrootsBridge();
					if (bridge) {
						await runBridgeJson(bridge, bridgePointerClickArgs(logical.x, logical.y, "left", 1)).catch(() => {});
					}
				} else {
					const clickSeq =
						backend === "ydotool"
							? [ydoClickButton(YDO_LEFT, 1, 15)]
							: backend === "cliclick"
								? [["cliclick", `c:${Math.round(pt.x)},${Math.round(pt.y)}`]]
								: backend === "osascript"
									? [osascriptClick(pt.x, pt.y, "left", 1)]
									: backend === "powershell"
										? [powershellClick(pt.x, pt.y, "left", 1)]
										: [xdoClick(pt.x, pt.y, "left", 1)];
					await runSteps(clickSeq, 40, win.address);
				}
			}
		}
		const before = null;
		const x11Plan = scrollBurstPlan({
			count: params.count,
			scrollSpeed: params.scrollSpeed,
			observeDuringScroll: params.observeDuringScroll,
		});
		if (backend === "wlroots-bridge" || backend === "native-bridge") {
			const bridge = resolveDesktopBridge();
			if (bridge) {
				const outScale = await detectOutputScale();
				const curPos = (await detectPlatformDriver()
					.capture.cursorPos()
					.catch(() => null)) ?? { x: 500, y: 500 };
				const scrollX =
					params.x !== undefined && params.y !== undefined && lastInputFrame
						? physicalToLogical(frameToPhysical(lastInputFrame, params.x, params.y).x, 0, outScale).x
						: curPos.x;
				const scrollY =
					params.x !== undefined && params.y !== undefined && lastInputFrame
						? physicalToLogical(0, frameToPhysical(lastInputFrame, params.x, params.y).y, outScale).y
						: curPos.y;
				const dx = dir === "left" ? -x11Plan.steps * 15 : dir === "right" ? x11Plan.steps * 15 : 0;
				const dy = dir === "up" ? -x11Plan.steps * 15 : dir === "down" ? x11Plan.steps * 15 : 0;
				try {
					await runBridgeJson(bridge, bridgePointerScrollArgs(scrollX, scrollY, dx, dy));
					liveAuthorizedKinds.add(action);
					return withVerify(
						`Native bridge scrolled ${dir} ${x11Plan.steps} notch${x11Plan.steps === 1 ? "" : "es"} on "${win.title}".`,
						{
							scroll: {
								direction: dir,
								requestedSteps: x11Plan.steps,
								completedSteps: x11Plan.steps,
								speed: x11Plan.speed,
								intervalMs: x11Plan.intervalMs,
							},
						},
					);
				} catch {
					// fall through
				}
			}
		}
		if (backend === "powershell") {
			const fail = await runSteps([powershellWheelScroll(dir, x11Plan.steps)], x11Plan.intervalMs, win.address);
			if (fail) return errObserve(action, fail);
			liveAuthorizedKinds.add(action);
			return withVerify(
				`Wheel-scrolled ${dir} ${x11Plan.steps} notch${x11Plan.steps === 1 ? "" : "es"} on Windows "${win.title}".`,
				{
					scroll: {
						direction: dir,
						requestedSteps: x11Plan.steps,
						completedSteps: x11Plan.steps,
						speed: x11Plan.speed,
						intervalMs: x11Plan.intervalMs,
					},
				},
			);
		}
		if (backend === "cliclick" || backend === "osascript") {
			const delta = dir === "up" ? x11Plan.steps * 3 : -x11Plan.steps * 3;
			const script = `ObjC.import("CoreGraphics");
var event = $.CGEventCreateScrollWheelEvent2(null, 1, 1, ${delta}, 0);
$.CGEventPost($.kCGHIDEventTap, event);`;
			const fail = await runSteps(
				[["osascript", "-l", "JavaScript", "-e", script]],
				x11Plan.intervalMs,
				win.address,
			);
			if (fail) return errObserve(action, fail);
			liveAuthorizedKinds.add(action);
			return withVerify(
				`Wheel-scrolled ${dir} ${x11Plan.steps} notch${x11Plan.steps === 1 ? "" : "es"} on macOS "${win.title}".`,
				{
					scroll: {
						direction: dir,
						requestedSteps: x11Plan.steps,
						completedSteps: x11Plan.steps,
						speed: x11Plan.speed,
						intervalMs: x11Plan.intervalMs,
					},
				},
			);
		}
		if (backend === "xdotool") {
			const fail = await runSteps(xdoWheelScroll(dir, x11Plan.steps), x11Plan.intervalMs, win.address);
			if (fail) return errObserve(action, fail);
			liveAuthorizedKinds.add(action);
			driveLoopObserve(action, true, dir, stepKey);

			// Live scroll text extraction: stream text and register targets without screenshot images
			let digest = "";
			try {
				const cap = await captureLiveFrame("Post-scroll reading");
				if (!("error" in cap) && cap.framePath && cap.frame) {
					const ocr = await ocrFrame(cap.framePath, {});
					let words = ocr.words ?? [];
					if (win.pid) {
						words = await groundWindowWithAtspi(
							words,
							{ pid: win.pid, at: win.at, size: win.size },
							cap.frame,
						);
					}
					const newTargets = clickTargetsFromOcr(words, cap.frame, win.xwayland ? "scaled" : "physical");
					if (newTargets.length > 0) {
						rememberClickTargets(newTargets, cap.frame);
					}
					if (ocr.text) {
						rememberOcrText(ocr.text);
						digest = ocr.text.trim();
					}
					fs.rm(cap.framePath, { force: true }, () => {});
				}
			} catch {
				// best effort
			}

			return okText(
				`Wheel-scrolled ${dir} ${x11Plan.steps} notch${x11Plan.steps === 1 ? "" : "es"} at ${x11Plan.speed} cadence on "${win.title}" (live text read without screenshot).${digest ? `\n\nWhat was read while scrolling:\n${digest}` : ""}`,
				{
					scroll: {
						direction: dir,
						requestedSteps: x11Plan.steps,
						completedSteps: x11Plan.steps,
						speed: x11Plan.speed,
						intervalMs: x11Plan.intervalMs,
					},
				},
			);
		}
		if (backend === "wtype")
			return errText(
				"wtype is keyboard-only and cannot scroll. Use live_key Page_Up/Page_Down on a native window, or install a true uinput wheel backend.",
				"no_scroll",
			);
		// ydotool has no REL_WHEEL CLI path: run separate PageUp/PageDown
		// steps as a burst — one exact-address focus assertion per step, an
		// adjustable reading cadence between steps, and cheap progress
		// samples instead of a full settle after every step. This is
		// intentionally not described as a wheel notch because it scrolls
		// the focused viewport.
		const plan = scrollBurstPlan({
			count: params.count,
			scrollSpeed: params.scrollSpeed,
			observeDuringScroll: params.observeDuringScroll,
		});
		// Read during the burst instead of only after it settles. Capture/OCR is
		// intentionally best-effort: focus guarding still owns safety, while a
		// bad/blurred frame is reported as untrusted rather than used to drive.
		const scrollReadings: Array<{ words: number; chars: number; trustworthy: boolean; ocrMs: number; text: string }> =
			[];
		const readWhileScrolling = async (): Promise<string> => {
			const cap = await captureLiveFrame("Reading while scrolling");
			if ("error" in cap || !cap.framePath) return "read-capture-error";
			const ocr = await ocrFrame(cap.framePath);
			// ocrFrame words already carry 0..1 fractions — normalize instead of
			// scaling, so a percent-scale producer can never smuggle past (and a
			// fraction can never be divided twice into mush). Live news-site bug.
			const words = (ocr.words ?? []).map(word => ({
				...word,
				confidence: normalizeOcrConfidence(word.confidence),
			}));
			const quality = scrollFrameQuality(words);
			scrollReadings.push({
				words: words.length,
				chars: ocr.text.length,
				trustworthy: quality.trustworthy,
				ocrMs: ocr.ms,
				text: ocr.text.slice(0, 600),
			});
			return `read:${words.length}:${quality.trustworthy ? "trusted" : "untrusted"}`;
		};
		let usedWheel = true;
		let burst = await runScrollBurst(ydoWheelScroll(dir, plan.steps), {
			intervalMs: plan.intervalMs,
			sample: plan.sample,
			expectedWindowAddress: win.address,
			signal,
			sampleFrame: plan.sample ? readWhileScrolling : undefined,
		});
		if (burst.failure) {
			usedWheel = false;
			burst = await runScrollBurst(ydoWheelScroll(dir, plan.steps), {
				intervalMs: plan.intervalMs,
				sample: plan.sample,
				expectedWindowAddress: win.address,
				signal,
				sampleFrame: plan.sample ? readWhileScrolling : undefined,
			});
		}
		if (burst.failure) return errObserve(action, burst.failure);
		liveAuthorizedKinds.add(action);
		// The reads must reach the MODEL, not just the UI: `details` is
		// metadata the agent loop never forwards, so the words go in the
		// visible text as a bounded digest while full readings stay in
		// details for the interface.
		const digest = formatScrollReadDigest(scrollReadings);
		const scrollMethod = usedWheel ? "Wheel-scrolled" : "Scrolled";
		const scrollUnit = usedWheel ? "notch" : "page step";
		const scrollBackend = usedWheel ? "native Wayland wheel" : "native Wayland page fallback";
		driveLoopObserve(action, true, dir, stepKey);
		return okText(
			`${scrollMethod} ${dir} ${burst.completedSteps} ${scrollUnit}${burst.completedSteps === 1 ? "" : "es"} at ${plan.speed} cadence (${scrollBackend}). Read ${scrollReadings.length} frames on the fly without screenshot.${digest ? `\n\nWhat was read while scrolling:\n${digest}` : ""}`,
			{
				scroll: {
					direction: dir,
					requestedSteps: plan.steps,
					completedSteps: burst.completedSteps,
					speed: plan.speed,
					intervalMs: plan.intervalMs,
					samples: burst.samples,
					readings: scrollReadings,
				},
			},
		);
	}

	if (action === "mouse_down") {
		const button = params.button ?? "left";
		if (params.x !== undefined && params.y !== undefined && lastInputFrame) {
			const pt = frameToPhysical(lastInputFrame, params.x, params.y);
			const scale = await detectOutputScale();
			const logical = physicalToLogical(pt.x, pt.y, scale);
			if (detectPlatformDriver().id === "hyprland") {
				const fastMoved = await hyprFastMoveCursor(logical.x, logical.y);
				if (!fastMoved) {
					await runCmd("hyprctl", ["dispatch", "movecursor", `${Math.round(logical.x)} ${Math.round(logical.y)}`]);
				}
			} else if (backend === "ydotool") {
				await runCmd("ydotool", [
					"mousemove",
					"--absolute",
					"-x",
					String(Math.round(pt.x)),
					"-y",
					String(Math.round(pt.y)),
				]);
			} else if (backend === "cliclick") {
				await runCmd("cliclick", [`m:${Math.round(pt.x)},${Math.round(pt.y)}`]);
			} else if (backend === "osascript") {
				const cmd = osascriptMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else if (backend === "powershell") {
				const cmd = powershellMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else {
				await runCmd("xdotool", ["mousemove", String(Math.round(pt.x)), String(Math.round(pt.y))]);
			}
		}
		let steps: string[][];
		if (backend === "ydotool") {
			const code = button === "right" ? "0x41" : button === "middle" ? "0x42" : YDO_DOWN;
			steps = [["ydotool", "click", code]];
		} else if (backend === "cliclick") {
			steps = [["cliclick", button === "right" ? "rc:." : "c:."]];
		} else if (backend === "osascript") {
			const script = `ObjC.import("CoreGraphics");
var loc = $.CGEventGetLocation($.CGEventCreate(null));
var down = $.CGEventCreateMouseEvent(null, ${button === "right" ? "$.kCGEventRightMouseDown" : "$.kCGEventLeftMouseDown"}, loc, ${button === "right" ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft"});
$.CGEventPost($.kCGHIDEventTap, down);`;
			steps = [["osascript", "-l", "JavaScript", "-e", script]];
		} else if (backend === "powershell") {
			const flag = button === "right" ? "0x08" : button === "middle" ? "0x20" : "0x02";
			const cmd = `$sig = @'
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
'@
Add-Type -MemberDefinition $sig -Name MouseDown -Namespace Win32API
[Win32API.MouseDown]::mouse_event(${flag}, 0, 0, 0, 0)`;
			steps = [["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd]];
		} else {
			steps = [["xdotool", "mousedown", button === "right" ? "3" : button === "middle" ? "2" : "1"]];
		}
		const fail = await runSteps(steps, 20, win.address);
		if (fail) return errObserve(action, fail);
		liveAuthorizedKinds.add(action);
		return withVerify(`Mouse button ${button} down on "${win.title}".`);
	}

	if (action === "mouse_up") {
		const button = params.button ?? "left";
		if (params.x !== undefined && params.y !== undefined && lastInputFrame) {
			const pt = frameToPhysical(lastInputFrame, params.x, params.y);
			const scale = await detectOutputScale();
			const logical = physicalToLogical(pt.x, pt.y, scale);
			if (detectPlatformDriver().id === "hyprland") {
				const fastMoved = await hyprFastMoveCursor(logical.x, logical.y);
				if (!fastMoved) {
					await runCmd("hyprctl", ["dispatch", "movecursor", `${Math.round(logical.x)} ${Math.round(logical.y)}`]);
				}
			} else if (backend === "ydotool") {
				await runCmd("ydotool", [
					"mousemove",
					"--absolute",
					"-x",
					String(Math.round(pt.x)),
					"-y",
					String(Math.round(pt.y)),
				]);
			} else if (backend === "cliclick") {
				await runCmd("cliclick", [`m:${Math.round(pt.x)},${Math.round(pt.y)}`]);
			} else if (backend === "osascript") {
				const cmd = osascriptMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else if (backend === "powershell") {
				const cmd = powershellMove(pt.x, pt.y);
				await runCmd(cmd[0]!, cmd.slice(1));
			} else {
				await runCmd("xdotool", ["mousemove", String(Math.round(pt.x)), String(Math.round(pt.y))]);
			}
		}
		let steps: string[][];
		if (backend === "ydotool") {
			const code = button === "right" ? "0x81" : button === "middle" ? "0x82" : YDO_UP;
			steps = [["ydotool", "click", code]];
		} else if (backend === "cliclick") {
			steps = [["cliclick", button === "right" ? "rc:." : "c:."]];
		} else if (backend === "osascript") {
			const script = `ObjC.import("CoreGraphics");
var loc = $.CGEventGetLocation($.CGEventCreate(null));
var up = $.CGEventCreateMouseEvent(null, ${button === "right" ? "$.kCGEventRightMouseUp" : "$.kCGEventLeftMouseUp"}, loc, ${button === "right" ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft"});
$.CGEventPost($.kCGHIDEventTap, up);`;
			steps = [["osascript", "-l", "JavaScript", "-e", script]];
		} else if (backend === "powershell") {
			const flag = button === "right" ? "0x10" : button === "middle" ? "0x40" : "0x04";
			const cmd = `$sig = @'
[DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);
'@
Add-Type -MemberDefinition $sig -Name MouseUp -Namespace Win32API
[Win32API.MouseUp]::mouse_event(${flag}, 0, 0, 0, 0)`;
			steps = [["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd]];
		} else {
			steps = [["xdotool", "mouseup", button === "right" ? "3" : button === "middle" ? "2" : "1"]];
		}
		const fail = await runSteps(steps, 20, win.address);
		if (fail) return errObserve(action, fail);
		liveAuthorizedKinds.add(action);
		return withVerify(`Mouse button ${button} up on "${win.title}".`);
	}

	return errText(`Unhandled live action "${action}".`, "unhandled");
}

/** OCR one screen region at native resolution for insertion verification.
 *  A field row is a single line inside a bordered box, and `--psm 7`
 *  (single-line) mis-segments that band; block mode (`--psm 6`) reads it
 *  reliably. Two upscales are tried and the richer reading wins, since which
 *  scale resolves the glyphs depends on font size. */
async function ocrRegionNative(region: { x: number; y: number; w: number; h: number }): Promise<string | null> {
	if (region.w < 8 || region.h < 6) return null;
	const stamp = Date.now();
	const rawPath = path.join(os.tmpdir(), `aerys-insert-${stamp}-raw.png`);
	const cap = await detectPlatformDriver().capture.capture(rawPath, `${region.x},${region.y} ${region.w}x${region.h}`);
	if (cap.code !== 0) return null;
	let best = "";
	for (const scale of ["200%", "300%"]) {
		const upPath = path.join(os.tmpdir(), `aerys-insert-${stamp}-${scale.replace("%", "")}.png`);
		const conv = await runCmd("convert", [rawPath, "-resize", scale, upPath]);
		if (conv.code !== 0 || !fs.existsSync(upPath)) continue;
		const res = await runCmd("tesseract", [upPath, "stdout", "--oem", "1", "-l", "eng", "--psm", "6"], {
			timeout: 8000,
		});
		const text = res.code === 0 ? res.stdout.replace(/\s+/g, " ").trim() : "";
		if (text.replace(/\s+/g, "").length > best.replace(/\s+/g, "").length) best = text;
		fs.rm(upPath, { force: true }, () => {});
	}
	fs.rm(rawPath, { force: true }, () => {});
	return best || null;
}

/** Screen region (logical px) covering the text row where the insertion
 *  landed, clamped to the captured window so a probe can never sample a
 *  neighbouring window. */
export function insertionProbeRegion(
	frame: { atX: number; atY: number; physW: number; physH: number },
	anchorLogical: { x: number; y: number },
	pad: { left?: number; right?: number; above?: number; below?: number } = {},
): { x: number; y: number; w: number; h: number } {
	const left = pad.left ?? 420;
	const right = pad.right ?? 260;
	const above = pad.above ?? 20;
	const below = pad.below ?? 20;
	const x = Math.max(frame.atX, Math.round(anchorLogical.x - left));
	const y = Math.max(frame.atY, Math.round(anchorLogical.y - above));
	const w = Math.max(0, Math.min(Math.round(left + right), Math.round(frame.atX + frame.physW - x)));
	const h = Math.max(0, Math.min(Math.round(above + below), Math.round(frame.atY + frame.physH - y)));
	return { x, y, w, h };
}

/** Tri-state insertion verdict. `true` = confirmed present; `false` = the
 *  field row was positively read at native resolution and the text is NOT
 *  there; `null` = the row could not be localized, so the result is unknown —
 *  never report a failure that was only an unverified guess. A frame hit is
 *  positive evidence on its own (the token appeared in OCR, even if mangled). */
export function insertionVerdict(input: {
	nativeSeen: boolean;
	frameSeen: boolean;
	rowLocated: boolean;
}): boolean | null {
	if (input.nativeSeen || input.frameSeen) return true;
	return input.rowLocated ? false : null;
}

export class DesktopControlTool implements AgentTool<typeof desktopControlSchema> {
	readonly name = "desktop_control";
	readonly approval = liveApprovalDecision;
	readonly label = "Desktop Control";
	readonly description = desktopControlDescription;
	readonly parameters = desktopControlSchema;
	readonly strict = true;
	readonly loadMode = "essential";
	readonly summary =
		"Desktop vision + live app-control (screenshots, window mgmt, and live_* click/type/key/drag/scroll on the focused window via ydotool/wtype/xdotool; opt-in app-control mode)";

	static createIf(session: ToolSession): DesktopControlTool | null {
		return new DesktopControlTool(session);
	}

	/** Host session — optional so probes/tests can construct the tool standalone. */
	private readonly session?: ToolSession;
	private readonly policyStore: DesktopAppPolicyStore;
	private readonly emergencyStop: EmergencyStopController;

	constructor(
		session?: ToolSession,
		options?: { policyStore?: DesktopAppPolicyStore; emergencyStop?: EmergencyStopController },
	) {
		this.session = session;
		this.policyStore = options?.policyStore ?? new DesktopAppPolicyStore();
		this.emergencyStop = options?.emergencyStop ?? getDefaultEmergencyStopController();
	}

	async execute(
		_id: string,
		params: DesktopControlParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
	): Promise<AgentToolResult> {
		const result = await this.#executeInternal(_id, params, signal, onUpdate);
		if (!result.details?.error) {
			macroRecorder.recordIfActive(params.action, params as unknown as Record<string, unknown>);
		}
		if (shouldAttachContinuousEyeForDesktop(params.action)) {
			const eye = getContinuousEyeSession(this.session);
			if (eye?.isActive) {
				return attachContinuousEyeFrame(
					result as AgentToolResult<Record<string, unknown> | undefined>,
					eye,
				);
			}
		}
		return result;
	}

	async #executeInternal(
		_id: string,
		params: DesktopControlParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
	): Promise<AgentToolResult> {
		const readOnlyActions = new Set([
			"live_eye",
			"snapshot",
			"find_element",
			"screenshot",
			"list_windows",
			"cursor_pos",
			"display_info",
			"highlight",
			"wait",
			"xvfb_screenshot",
			"xvfb_list_windows",
			"live_mode_status",
			"live_backend_probe",
			"request_access",
			"bind_app",
			"ax_snapshot",
			"window_screenshot",
		]);

		if (params.action === "request_access") {
			const appName = (params.target_app || params.app || "").trim();
			if (appName && params.access_decision) {
				const entry = this.policyStore.setPolicy(appName, params.access_decision);
				return {
					content: [{ type: "text", text: `Updated desktop access policy for "${entry.app}" -> ${entry.decision}.` }],
					details: { app: entry.app, decision: entry.decision, entry },
				};
			}
			if (appName) {
				const resolved = this.policyStore.getPolicy(appName);
				return {
					content: [
						{
							type: "text",
							text: `Desktop access policy for "${resolved.app}": ${resolved.decision} (source: ${resolved.source}).`,
						},
					],
					details: resolved,
				};
			}
			const policies = this.policyStore.listPolicies();
			return {
				content: [
					{
						type: "text",
						text:
							policies.length === 0
								? "No explicit desktop app policy overrides configured."
								: policies.map(p => `- ${p.app}: ${p.decision}`).join("\n"),
					},
				],
				details: { policies },
			};
		}

		if (!readOnlyActions.has(params.action) && this.emergencyStop.isHalted()) {
			return {
				content: [
					{
						type: "text",
						text: `Desktop automation halted by emergency stop (${this.emergencyStop.getReason() ?? "halted"}). Reset desktop_emergency_stop before continuing.`,
					},
				],
				details: { error: "emergency_stop_active", reason: this.emergencyStop.getReason() },
			};
		}

		const scopedApp = (params.target_app || params.app || "").trim();
		if (!readOnlyActions.has(params.action) && scopedApp) {
			const check = await this.policyStore.checkAction(scopedApp, params.action, { signal });
			if (!check.allowed) {
				return {
					content: [{ type: "text", text: check.reason ?? `Blocked by per-app policy for "${scopedApp}" (${check.decision}).` }],
					details: {
						error: check.decision === "deny" ? "app_policy_denied" : "app_policy_ask_required",
						app: scopedApp,
						decision: check.decision,
					},
				};
			}
		}

		const modifiersError = modifierRefusal(params.action, params.modifiers);
		if (modifiersError) {
			return { content: [{ type: "text", text: modifiersError }], details: { error: "invalid_modifiers" } };
		}

		// AGY v2.40 Background-First Zero-Steal Engine & Zero-Egress Script Mode
		if (
			params.action === "bind_app" ||
			params.action === "ax_snapshot" ||
			params.action === "ax_press" ||
			params.action === "ax_set_value" ||
			params.action === "ax_select" ||
			params.action === "ax_scroll" ||
			params.action === "ax_type" ||
			params.action === "ax_key" ||
			params.action === "ax_menu" ||
			params.action === "window_screenshot" ||
			params.action === "run_script" ||
			params.action === "fg_stage" ||
			params.action === "release_foreground"
		) {
			try {
				switch (params.action) {
					case "bind_app": {
						const appQ = (params.target_app || params.app || params.window || params.target || "").trim();
						const info = await linuxBackgroundDriver.bindApp(appQ);
						return {
							content: [
								{
									type: "text",
									text: `Bound "${info.appName}" in background (window=${info.windowId}, AT-SPI2=${info.supportsAtspi}, X11-bg=${info.supportsX11Bg}). Zero focus/cursor stolen.`,
								},
							],
							details: info as unknown as Record<string, unknown>,
						};
					}
					case "ax_snapshot": {
						const appQ = (params.target_app || params.app || params.window || params.target || "").trim();
						const snap = await linuxBackgroundDriver.axSnapshot(appQ, {
							actorId: this.session?.getSessionId?.() ?? "default",
							windowId: params.window_id,
							baseSnapshotId: params.ax_base_snapshot_id,
							interactiveOnly: params.interactive_only,
							includeMenubar: params.include_menubar,
						});
						const modeLabel = snap.isDiff ? `DIFF (${snap.opsCount} ops)` : `FULL (${snap.elementCount} nodes)`;
						return {
							content: [
								{
									type: "text",
									text: `[ax_snapshot id=${snap.snapshotId} app="${snap.appName}" ${modeLabel}${snap.truncated ? " TRUNCATED" : ""}]\n${snap.text}`,
								},
							],
							details: snap as unknown as Record<string, unknown>,
						};
					}
					case "ax_press": {
						if (!params.ref) throw new BackgroundDriverError("INVALID_ARGUMENT", "ax_press requires 'ref'.");
						const res = await linuxBackgroundDriver.axPress(params.ref);
						return {
							content: [{ type: "text", text: `Pressed ${res.ref} via background AT-SPI2 (${res.action}). Zero focus/cursor stolen.` }],
							details: res,
						};
					}
					case "ax_set_value": {
						if (!params.ref) throw new BackgroundDriverError("INVALID_ARGUMENT", "ax_set_value requires 'ref'.");
						const res = await linuxBackgroundDriver.axSetValue(params.ref, String(params.text ?? params.value ?? ""));
						return {
							content: [{ type: "text", text: `Set value on ${res.ref} via background AT-SPI2 ("${res.value}").` }],
							details: res,
						};
					}
					case "ax_select": {
						if (!params.ref) throw new BackgroundDriverError("INVALID_ARGUMENT", "ax_select requires 'ref'.");
						const res = await linuxBackgroundDriver.axSelect(params.ref);
						return {
							content: [{ type: "text", text: `Selected ${res.ref} via background AT-SPI2.` }],
							details: res,
						};
					}
					case "ax_scroll": {
						const appQ = (params.target_app || params.app || params.window || "").trim() || undefined;
						const rawAmount = Number(params.amount ?? 3) || 3;
						const dy = params.direction === "up" ? -rawAmount : rawAmount;
						const res = await linuxBackgroundDriver.axScroll(params.ref ?? "", dy, appQ);
						return {
							content: [{ type: "text", text: `Scrolled in background via ${res.method}.` }],
							details: res,
						};
					}
					case "ax_type": {
						const appQ = (params.target_app || params.app || params.window || "").trim() || undefined;
						const res = await linuxBackgroundDriver.axType({ ref: params.ref, app: appQ }, String(params.text ?? ""));
						return {
							content: [{ type: "text", text: `Typed text in background via ${res.method}. Zero focus/cursor stolen.` }],
							details: res,
						};
					}
					case "ax_key": {
						const appQ = (params.target_app || params.app || params.window || "").trim() || undefined;
						const keys = String(params.key ?? params.keys ?? "");
						const res = await linuxBackgroundDriver.axKey({ ref: params.ref, app: appQ }, keys);
						return {
							content: [{ type: "text", text: `Sent key "${keys}" in background via ${res.method}. Zero focus/cursor stolen.` }],
							details: res,
						};
					}
					case "ax_menu": {
						const appQ = (params.target_app || params.app || params.window || "").trim();
						const rawMenu = params.menu_path;
						const menuArr = Array.isArray(rawMenu)
							? rawMenu
							: typeof rawMenu === "string"
								? rawMenu.split(">").map(s => s.trim()).filter(Boolean)
								: [];
						const res = await linuxBackgroundDriver.axMenu(appQ, menuArr);
						return {
							content: [{ type: "text", text: `Invoked menu ${res.menuPath.join(" > ")} on "${res.appName}" in background.` }],
							details: res,
						};
					}
					case "window_screenshot": {
						const appQ = (params.target_app || params.app || params.window || params.target || "").trim();
						const maxLongEdge = params.maxWidth || params.maxHeight ? Math.max(params.maxWidth ?? 0, params.maxHeight ?? 0) : undefined;
						const shot = await linuxBackgroundDriver.windowScreenshot(appQ, { maxLongEdge });
						return {
							content: [
								{
									type: "text",
									text: `Captured "${shot.appName}" in background (${shot.widthPoints}x${shot.heightPoints}px, method=${shot.captureMethod}, scale=${shot.scaleFactor}). Zero focus/cursor stolen.`,
								},
								{ type: "image", data: shot.base64Png, mimeType: shot.mimeType },
							],
							details: {
								appName: shot.appName,
								windowId: shot.windowId,
								widthPoints: shot.widthPoints,
								heightPoints: shot.heightPoints,
								scaleFactor: shot.scaleFactor,
								captureMethod: shot.captureMethod,
							},
						};
					}
					case "run_script": {
						const source = String(params.script ?? "");
						const out = await runDesktopScript({
							source,
							driver: linuxBackgroundDriver,
							lease: fgLeaseManager,
							allowedApps: params.allowed_apps,
							foreground: Boolean(params.foreground),
							timeoutMs: params.timeout_ms,
							assertSafe: async (app, method) => {
								if (this.emergencyStop.isHalted()) {
									throw new BackgroundDriverError("EMERGENCY_STOP", "Desktop automation halted by emergency stop.");
								}
								if (app && method !== "axSnapshot" && method !== "windowScreenshot") {
									const check = await this.policyStore.checkAction(app, method, { signal });
									if (!check.allowed) {
										throw new BackgroundDriverError(
											"APP_POLICY_DENIED",
											check.reason ?? `Blocked by policy for "${app}".`,
										);
									}
								}
							},
							fgCallbacks: params.foreground
								? {
										click: async (x, y) =>
											fgLeaseManager.withAtomicRestore({ restore: params.restore_focus !== false }, async ctx => {
												await ctx.assertNoTakeover();
												return executeLiveAction("click_at", { ...params, action: "click_at", x, y, fast: true } as DesktopControlParams, this.session, signal, onUpdate);
											}),
										typeText: async text =>
											fgLeaseManager.withAtomicRestore({ restore: params.restore_focus !== false }, async ctx => {
												await ctx.assertNoTakeover();
												return executeLiveAction("type_text", { ...params, action: "type_text", text, fast: true } as DesktopControlParams, this.session, signal, onUpdate);
											}),
										keyCombo: async keys =>
											fgLeaseManager.withAtomicRestore({ restore: params.restore_focus !== false }, async ctx => {
												await ctx.assertNoTakeover();
												return executeLiveAction("press_key", { ...params, action: "press_key", key: keys, fast: true } as DesktopControlParams, this.session, signal, onUpdate);
											}),
										scroll: async dy =>
											fgLeaseManager.withAtomicRestore({ restore: params.restore_focus !== false }, async ctx => {
												await ctx.assertNoTakeover();
												return executeLiveAction("scroll", { ...params, action: "scroll", direction: dy < 0 ? "up" : "down", amount: Math.abs(dy), fast: true } as DesktopControlParams, this.session, signal, onUpdate);
											}),
									}
								: undefined,
						});
						const content: AgentToolResult["content"] = [
							{
								type: "text",
								text: out.ok
									? `Script completed (${out.stats.mutatingOps} mutating, ${out.stats.readOps} reads, ${out.stats.screenshots} shots, ${out.stats.elapsedMs}ms). Result: ${JSON.stringify(out.result ?? null)}`
									: `Script stopped (${out.errorCode}): ${out.errorMessage}`,
							},
						];
						for (const shot of out.screenshots.slice(-4)) {
							content.push({ type: "image", data: shot.base64Png, mimeType: "image/png" });
						}
						return {
							content,
							details: {
								ok: out.ok,
								result: out.result,
								errorCode: out.errorCode,
								errorMessage: out.errorMessage,
								ledger: out.ledger,
								stats: out.stats,
							},
						};
					}
					case "fg_stage": {
						if (params.stage_action === "exit") {
							const res = await fgLeaseManager.exitStageMode();
							return { content: [{ type: "text", text: res.message }], details: res };
						}
						const appQ = (params.target_app || params.app || params.window || "").trim();
						const res = await fgLeaseManager.enterStageMode(appQ);
						return { content: [{ type: "text", text: res.message }], details: res };
					}
					case "release_foreground": {
						const res = await fgLeaseManager.exitStageMode();
						linuxBackgroundDriver.clearBaselines();
						return {
							content: [{ type: "text", text: `Released foreground stage & reset AX baselines. ${res.message}` }],
							details: res,
						};
					}
				}
			} catch (err: any) {
				const code = err instanceof BackgroundDriverError ? err.code : "ACTION_FAILED";
				const fallback = err instanceof BackgroundDriverError ? err.fallback : "NONE";
				return {
					content: [{ type: "text", text: err?.message ?? String(err) }],
					details: { action: params.action, error: code, fallback },
				};
			}
		}

		if (
			params.ref ||
			params.action === "snapshot" ||
			params.action === "accessibility_snapshot" ||
			params.action === "set_value" ||
			params.action === "toggle" ||
			params.action === "select" ||
			params.action === "find_element"
		) {
			return executeAccessibilityBridgeAction(params as any, signal);
		}
		switch (params.action) {
			case "live_mode_on":
			case "live_mode_off":
			case "live_mode_status":
			case "live_backend_probe":
			case "live_move":
			case "live_click":
			case "live_drag":
			case "live_type":
			case "live_key":
			case "live_scroll":
			case "paste":
			case "clipboard_paste":
			case "click_at":
			case "click":
			case "move_cursor":
			case "move":
			case "mouse_down":
			case "mouse_up":
			case "type_text":
			case "type":
			case "press_key":
			case "press":
			case "key":
			case "hotkey":
			case "drag_and_drop_at":
			case "drag":
			case "scroll_at":
			case "scroll":
			case "mouse_move":
			case "left_click":
			case "right_click":
			case "middle_click":
			case "double_click":
			case "triple_click":
			case "middle_click_at":
			case "right_click_at":
			case "left_click_drag": {
				if (params.delivery === "background" && !params.ref) {
					return {
						content: [
							{
								type: "text",
								text: "Refused: delivery='background' requires a semantic accessibility 'ref' (from ax_snapshot/snapshot/find_element) so the physical cursor and focus are not stolen.",
							},
						],
						details: { error: "background_route_unavailable" },
					};
				}
				if (params.capture_id) {
					const activeWin = await detectPlatformDriver()
						.windows.activeWindow()
						.catch(() => null);
					const consumed = captureTargetRegistry.consumeCapture(
						params.capture_id,
						activeWin
							? {
									windowAddress: activeWin.address,
									windowTitle: activeWin.title,
									appName: activeWin.class,
									pid: activeWin.pid,
								}
							: undefined,
					);
					if (!consumed.ok) {
						return {
							content: [{ type: "text", text: `Refused (${consumed.reason}): ${consumed.message}` }],
							details: { error: consumed.reason, captureId: params.capture_id },
						};
					}
				}
				const isForegroundInput =
					params.action === "click" ||
					params.action === "click_at" ||
					params.action === "left_click" ||
					params.action === "right_click" ||
					params.action === "middle_click" ||
					params.action === "double_click" ||
					params.action === "triple_click" ||
					params.action === "type" ||
					params.action === "type_text" ||
					params.action === "press" ||
					params.action === "press_key" ||
					params.action === "key" ||
					params.action === "hotkey" ||
					params.action === "scroll" ||
					params.action === "scroll_at";
				const shouldRestoreFocus =
					isForegroundInput && (params.restore_focus === true || (params.restore_focus !== false && Boolean(scopedApp)));
				if (shouldRestoreFocus) {
					try {
						const leased = await fgLeaseManager.withAtomicRestore({ restore: true }, async ctx => {
							await ctx.assertNoTakeover();
							return executeLiveAction(params.action, params, this.session, signal, onUpdate);
						});
						return leased.value;
					} catch (err: any) {
						if (err?.code === "USER_TAKEOVER") {
							linuxBackgroundDriver.clearBaselines();
							return {
								content: [{ type: "text", text: err.message }],
								details: { action: params.action, error: "USER_TAKEOVER" },
							};
						}
						throw err;
					}
				}
				return executeLiveAction(params.action, params, this.session, signal, onUpdate);
			}
			case "run":
			case "batch": {
				const paramsRecord = params as unknown as Record<string, unknown>;
				const rawActions = (paramsRecord.actions ?? paramsRecord.steps) as unknown;
				const rawSteps = Array.isArray(rawActions) ? (rawActions as Record<string, unknown>[]) : [];
				const batchFast = paramsRecord.fast !== false;
				const batchVerify = paramsRecord.verify === true;

				const completed: Array<Record<string, unknown>> = [];
				const stepOutputs: string[] = [];
				for (let i = 0; i < rawSteps.length; i++) {
					const rawStep = rawSteps[i];
					if (!rawStep || typeof rawStep !== "object") continue;

					if (rawStep.action === "wait") {
						const waitMs = typeof rawStep.wait_ms === "number" ? rawStep.wait_ms : 50;
						const { promise, resolve } = Promise.withResolvers<void>();
						setTimeout(resolve, waitMs);
						await promise;
						completed.push(rawStep);
						continue;
					}

					const isLast = i === rawSteps.length - 1;
					const step = normalizeBatchStep(rawStep, isLast, batchFast, batchVerify);

					if ((step.action === "type_text" || step.action === "live_type") && !step.text && !step.keys) {
						completed.push(step as unknown as Record<string, unknown>);
						continue;
					}

					const stepResult = await this.execute(
						`${_id}-step-${i}`,
						step as unknown as DesktopControlParams,
						signal,
						onUpdate,
					);
					if (!stepResult || (stepResult.details?.error && stepResult.details.error !== "none")) {
						const errDetail = stepResult?.details?.error ?? "execution_failed";
						const firstContent = stepResult?.content?.[0];
						const errText =
							(firstContent && "text" in firstContent && typeof firstContent.text === "string"
								? firstContent.text
								: undefined) || String(errDetail);
						return {
							content: [
								{
									type: "text",
									text: `Batch failed at step ${i + 1} (${String(step.action)}): ${errText}`,
								},
							],
							details: {
								success: false,
								failedStepIndex: i,
								failedStep: step,
								stepsCompleted: completed.length,
								stepsTotal: rawSteps.length,
								error: errDetail,
							},
						};
					}
					if (stepResult?.content) {
						for (const block of stepResult.content) {
							if (block.type === "text" && block.text.trim()) {
								stepOutputs.push(block.text.trim());
							}
						}
					}
					completed.push(step as unknown as Record<string, unknown>);
				}

				const resultDetails: Record<string, unknown> = {
					success: true,
					batch: {
						ok: true,
						stepsCompleted: completed.length,
						stepsTotal: rawSteps.length,
					},
				};

				const summaryText = `Batch execution succeeded: ${completed.length}/${rawSteps.length} steps completed.`;
				const fullText =
					stepOutputs.length > 0 ? `${summaryText}\n\n${stepOutputs.join("\n\n")}` : summaryText;
				const contentBlocks: Array<
					{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
				> = [
					{
						type: "text",
						text: fullText,
					},
				];

				if (batchVerify) {
					const finalFrame = await captureLiveFrame("Post-batch verification glance").catch(() => null);
					if (finalFrame && !("error" in finalFrame) && finalFrame.framePath) {
						resultDetails.verifyFrame = finalFrame.framePath;
						if (finalFrame.framePath.endsWith(".png")) {
							try {
								const buf = await fs.promises.readFile(finalFrame.framePath);
								contentBlocks.push({
									type: "image",
									data: buf.toString("base64"),
									mimeType: "image/png",
								});
							} catch {
								// skip image attach
							}
						}
					}
				}

				return {
					content: contentBlocks,
					details: resultDetails,
				};
			}
			case "verify_state": {
				const predicates = (params.expect ?? []) as VerifyStatePredicate[];
				if (predicates.length === 0) {
					return {
						content: [{ type: "text", text: "Error: verify_state requires 1-8 predicates in 'expect'." }],
						details: { error: "invalid_predicates" },
					};
				}
				const needsElement = predicates.some(p => p.element !== undefined);
				const needsText = predicates.some(p => p.text !== undefined);
				const result = await runVerifyStateLoop({
					expect: predicates,
					timeoutMs: params.timeout_ms ?? 2500,
					stableSamples: params.stable_samples ?? 1,
					sampleFn: async () => {
						const driver = detectPlatformDriver();
						const windows = await driver.windows.listWindows().catch(() => []);
						const targetQuery = (params.window_id ?? params.query ?? params.app ?? "").toLowerCase();
						const matchedWin = targetQuery
							? windows.find(
									w =>
										w.address.toLowerCase() === targetQuery ||
										w.title.toLowerCase().includes(targetQuery) ||
										w.class.toLowerCase().includes(targetQuery),
								)
							: windows.find(w => w.focused) ?? windows[0];

						let accessibilityRoot: any = null;
						let accessibilityAvailable = false;
						if (needsElement) {
							try {
								const snap = await executeAccessibilityBridgeAction(
									{
										action: "snapshot",
										window_id: params.window_id ?? matchedWin?.address,
										app: params.app ?? matchedWin?.class,
										interactive_only: false,
										compact: true,
									} as any,
									signal,
								);
								const data = snap.details as Record<string, unknown> | undefined;
								if (data && !data.error && (data.tree || data.root || data.elements)) {
									accessibilityRoot = (data.tree ?? data.root ?? { role: "window", children: data.elements }) as any;
									accessibilityAvailable = true;
								}
							} catch {
								accessibilityAvailable = false;
							}
						}

						let ocrText: string | null = null;
						if (needsText) {
							try {
								const tmpVerify = path.join(os.tmpdir(), `aery-verify-${Date.now()}.png`);
								const geom =
									matchedWin && matchedWin.size[0] > 0 && matchedWin.size[1] > 0
										? `${matchedWin.at[0]},${matchedWin.at[1]} ${matchedWin.size[0]}x${matchedWin.size[1]}`
										: undefined;
								await driver.capture.capture(tmpVerify, geom);
								const ocr = await ocrFrame(tmpVerify, { lang: params.ocrLang ?? "eng" }).catch(() => null);
								fs.promises.unlink(tmpVerify).catch(() => {});
								if (ocr && typeof ocr.text === "string") {
									ocrText = ocr.text;
								}
							} catch {
								ocrText = null;
							}
						}

						return {
							window: matchedWin
								? {
										title: matchedWin.title,
										app: matchedWin.class,
										pid: matchedWin.pid,
										focused: matchedWin.focused,
										visible: matchedWin.size[0] > 0 && matchedWin.size[1] > 0,
									}
								: null,
							accessibilityRoot,
							accessibilityAvailable,
							ocrText,
						};
					},
				});

				const summaryLines = [
					`verify_state: ${result.status} (${result.samplesChecked} sample(s), ${result.consecutiveSatisfied} consecutive, ${result.elapsedMs}ms)`,
					...result.predicates.map(p => `  [${p.index}] ${p.status}: ${p.detail}`),
				];
				return {
					content: [{ type: "text", text: summaryLines.join("\n") }],
					details: { ...result, error: result.satisfied ? undefined : result.status },
				};
			}

			case "list_windows":
			case "list_apps": {
				const listDriver = detectPlatformDriver();
				if (!isSupportedDriver()) {
					return {
						content: [
							{
								type: "text",
								text: `Window listing is not supported on this platform yet (${listDriver.label}).`,
							},
						],
						details: { windows: [], apps: [], driver: listDriver.id },
					};
				}
				const apps = await getOpenAppsInfo();
				if (apps.length === 0) {
					return {
						content: [{ type: "text", text: "No open GUI applications found." }],
						details: { windows: [], apps: [] },
					};
				}
				const formatted = apps
					.map(
						(a, i) =>
							`${i + 1}. ${a.cleanName} [Workspace ${a.workspace}, PID ${a.pid || "?"}]${a.focused ? " (FOCUSED)" : ""}\n   • Activity: ${a.activity}${a.memoryMB ? ` | Memory: ${a.memoryMB} MB` : ""}`,
					)
					.join("\n");
				return {
					content: [{ type: "text", text: `Open Applications (${apps.length}):\n\n${formatted}` }],
					details: { windows: apps, apps },
				};
			}

			case "record_macro": {
				const mode = params.mode ?? "status";
				if (mode === "start") {
					const macroName = params.name ?? params.query;
					if (!macroName) {
						return {
							content: [{ type: "text", text: "Error: 'name' is required for record_macro mode='start'." }],
							details: { error: "missing_name" },
						};
					}
					const started = macroRecorder.start(macroName);
					if (!started.ok) {
						return {
							content: [{ type: "text", text: `Error: ${started.error}` }],
							details: { error: "invalid_name" },
						};
					}
					return {
						content: [{ type: "text", text: `Macro recording started: "${started.name}".` }],
						details: { recording: true, name: started.name },
					};
				}
				if (mode === "stop") {
					const saved = await macroRecorder.stopAndSave();
					if (!saved.ok) {
						return {
							content: [{ type: "text", text: `Error: ${saved.error}` }],
							details: { error: "not_recording" },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `Saved macro "${saved.macro.name}" (${saved.macro.steps.length} step(s)) → ${saved.filePath}`,
							},
						],
						details: { recording: false, macro: saved.macro, filePath: saved.filePath },
					};
				}
				const st = macroRecorder.status;
				return {
					content: [
						{
							type: "text",
							text: st.recording
								? `Recording macro "${st.name}" (${st.stepCount} step(s) captured).`
								: "Macro recorder is idle.",
						},
					],
					details: st,
				};
			}

			case "list_macros": {
				const macros = await macroRecorder.listMacros();
				return {
					content: [
						{
							type: "text",
							text: macros.length > 0
								? `Saved desktop macros (${macros.length}):\n${macros.map(m => `- ${m.name} (${m.stepCount} steps)`).join("\n")}`
								: "No saved desktop macros found.",
						},
					],
					details: { macros },
				};
			}

			case "replay_macro": {
				const macroName = params.name ?? params.query;
				if (!macroName) {
					return {
						content: [{ type: "text", text: "Error: 'name' is required for replay_macro." }],
						details: { error: "missing_name" },
					};
				}
				const macro = await macroRecorder.loadMacro(macroName);
				if (!macro) {
					return {
						content: [{ type: "text", text: `Macro "${macroName}" not found.` }],
						details: { error: "macro_not_found", name: macroName },
					};
				}
				const stepSummaries: string[] = [];
				for (let i = 0; i < macro.steps.length; i++) {
					const step = macro.steps[i];
					const res = await this.execute(
						`${_id}-macro-${i}`,
						step.params as unknown as DesktopControlParams,
						signal,
						onUpdate,
					);
					if (!res || (res.details?.error && res.details.error !== "none")) {
						return {
							content: [
								{
									type: "text",
									text: `Macro "${macro.name}" stopped at step ${i + 1}/${macro.steps.length} (${step.action}): ${String(res?.details?.error ?? "failed")}`,
								},
							],
							details: {
								error: "macro_step_failed",
								failedStep: i,
								action: step.action,
								completedSteps: stepSummaries,
							},
						};
					}
					stepSummaries.push(step.action);
				}
				return {
					content: [
						{
							type: "text",
							text: `Replayed macro "${macro.name}" (${macro.steps.length} step(s)): ${stepSummaries.join(" -> ")}`,
						},
					],
					details: { macro: macro.name, stepsExecuted: stepSummaries.length, steps: stepSummaries },
				};
			}

			case "mpx_cursor": {
				const mode = params.mode ?? "status";
				if (mode === "start") {
					const started = await mpxCursorManager.start();
					if (!started.ok) {
						return {
							content: [{ type: "text", text: `MPX dual-cursor unavailable (${started.error}): ${started.message}` }],
							details: { error: started.error, message: started.message },
						};
					}
					return {
						content: [
							{
								type: "text",
								text: `MPX agent cursor active: "${started.master.name}" (pointer id=${started.master.pointerId}${started.master.keyboardId ? `, keyboard id=${started.master.keyboardId}` : ""}).`,
							},
						],
						details: { active: true, master: started.master },
					};
				}
				if (mode === "stop") {
					const stopped = await mpxCursorManager.stop();
					return {
						content: [{ type: "text", text: stopped.message }],
						details: { active: false, ok: stopped.ok, removed: stopped.removed },
					};
				}
				const st = mpxCursorManager.status;
				return {
					content: [
						{
							type: "text",
							text: st.active && st.master
								? `MPX agent cursor active: "${st.master.name}" (pointer id=${st.master.pointerId}).`
								: "MPX agent cursor is inactive.",
						},
					],
					details: st,
				};
			}

			case "invoke_menu": {
				if (!params.menu_path) {
					return {
						content: [
							{
								type: "text",
								text: "Error: 'menu_path' is required for invoke_menu (e.g. ['File', 'Save As'] or 'File > Save As').",
							},
						],
						details: { error: "invalid_menu_path" },
					};
				}
				return invokeMenuPath(
					{
						menu_path: params.menu_path,
						app: params.app ?? params.query,
						window_id: params.window_id,
						headed: params.headed,
						timeout_ms: params.timeout_ms,
					},
					signal,
				);
			}

			case "set_window_frame": {
				const driver = detectPlatformDriver();
				if (!isSupportedDriver() || !driver.windows.setWindowFrame) {
					return {
						content: [
							{
								type: "text",
								text: `set_window_frame is not supported on this platform (${driver.label}).`,
							},
						],
						details: { error: "unsupported_platform", driver: driver.id },
					};
				}
				if (
					(params.x === undefined || params.y === undefined) &&
					(params.width === undefined || params.height === undefined)
				) {
					return {
						content: [
							{
								type: "text",
								text: "Error: set_window_frame requires (x, y) and/or (width, height).",
							},
						],
						details: { error: "invalid_frame" },
					};
				}
				const target = params.window_id ?? params.app ?? params.query;
				const windows = await getDriverWindows();
				const matched = target
					? resolveTargetWindow(windows, target)
					: windows.find(w => w.focused) ?? windows[0];
				const targetAddress = target?.startsWith("0x") ? target : matched?.address;
				if (!targetAddress) {
					return {
						content: [{ type: "text", text: `No window matching "${target ?? "active"}" found.` }],
						details: { error: "not_found", query: target },
					};
				}
				const err = await driver.windows.setWindowFrame(targetAddress, {
					x: params.x,
					y: params.y,
					width: params.width,
					height: params.height,
				});
				if (err) {
					return {
						content: [{ type: "text", text: `set_window_frame failed: ${err}` }],
						details: { error: "set_window_frame_failed", message: err },
					};
				}
				return {
					content: [
						{
							type: "text",
							text: `Updated window frame for ${matched?.title ?? targetAddress} (${targetAddress}).`,
						},
					],
					details: {
						address: targetAddress,
						title: matched?.title,
						x: params.x,
						y: params.y,
						width: params.width,
						height: params.height,
					},
				};
			}

			case "focus_window": {
				const paramsObj = params as unknown as Record<string, unknown>;
				const target =
					params.app ??
					params.query ??
					(typeof paramsObj.target === "string" ? paramsObj.target : undefined) ??
					(typeof paramsObj.window === "string" ? paramsObj.window : undefined) ??
					(typeof paramsObj.title === "string" ? paramsObj.title : undefined);
				if (!target) {
					return {
						content: [
							{
								type: "text",
								text: "Error: 'query' or 'app' (window title, class, or address) is required for focus_window.",
							},
						],
						details: { error: "missing_query" },
					};
				}
				const driver = detectPlatformDriver();
				if (!isSupportedDriver()) {
					return {
						content: [
							{ type: "text", text: `Window focus is not supported on this platform yet (${driver.label}).` },
						],
						details: { error: "unsupported_platform", driver: driver.id },
					};
				}
				let targetAddress: string | undefined;
				let matchedTitle = target;

				if (target.startsWith("0x")) {
					targetAddress = target;
				} else {
					const windows = await getDriverWindows();
					const match = resolveTargetWindow(windows, target);

					if (!match) {
						return {
							content: [{ type: "text", text: `No window matching "${target}" found.` }],
							details: { error: "not_found", query: target },
						};
					}
					targetAddress = match.address;
					matchedTitle = match.title;
				}

				const pollInterval = params.fast ? 10 : 20;
				const confirmed = await focusWindowFast(targetAddress, 5, pollInterval);
				if ("error" in confirmed) {
					return {
						content: [{ type: "text", text: `Focus dispatched to "${matchedTitle}" but ${confirmed.error}` }],
						details: { error: "focus_unconfirmed", address: targetAddress },
					};
				}
				return {
					content: [{ type: "text", text: `Focused window: "${confirmed.title}" (class: ${confirmed.class})` }],
					details: { focused: confirmed },
				};
			}

			case "close_window":
			case "close_app": {
				const target = params.app ?? params.query;
				if (!target) {
					return {
						content: [
							{
								type: "text",
								text: "Error: 'query' or 'app' (application name, window title, or PID) is required for close_window.",
							},
						],
						details: { error: "missing_query" },
					};
				}
				const closeDriver = detectPlatformDriver();
				if (!isSupportedDriver()) {
					return {
						content: [
							{
								type: "text",
								text: `Window close is not supported on this platform yet (${closeDriver.label}).`,
							},
						],
						details: { error: "unsupported_platform", driver: closeDriver.id },
					};
				}
				const res = await closeApp(target, params.force ?? false);
				if (!res.success) {
					return {
						content: [{ type: "text", text: res.error || `No window matching "${target}" found.` }],
						details: { error: res.error || "not_found", query: target },
					};
				}
				const appLabel = res.app ? `"${res.app}"` : `"${target}"`;
				const pidLabel = res.pid ? ` (PID ${res.pid})` : "";
				const winLabel = res.windowsClosed ? `closed ${res.windowsClosed} window(s)` : "process terminated";
				return {
					content: [{ type: "text", text: `Closed ${appLabel}${pidLabel}: ${winLabel}.` }],
					details: { closed: res, query: target },
				};
			}

			case "switch_workspace": {
				if (!params.workspace) {
					return {
						content: [{ type: "text", text: "Error: 'workspace' is required for switch_workspace." }],
						details: { error: "missing_workspace" },
					};
				}
				const wsDriver = detectPlatformDriver();
				if (wsDriver.id !== "hyprland" && wsDriver.id !== "x11") {
					return {
						content: [
							{
								type: "text",
								text: `Workspace switching is not supported on this platform yet (${wsDriver.label}).`,
							},
						],
						details: { error: "unsupported_platform", driver: wsDriver.id },
					};
				}
				const wsFail = await wsDriver.windows.switchWorkspace(params.workspace);
				if (wsFail) {
					return {
						content: [{ type: "text", text: `Failed to switch workspace: ${wsFail}` }],
						details: { error: wsFail },
					};
				}
				return {
					content: [{ type: "text", text: `Switched to workspace: ${params.workspace}` }],
					details: { workspace: params.workspace, success: true },
				};
			}

			case "launch_app": {
				if (!params.command) {
					return {
						content: [{ type: "text", text: "Error: 'command' is required for launch_app." }],
						details: { error: "missing_command" },
					};
				}
				assertDesktopActionSafe({ action: "launch_app", appClass: params.command });
				const launchDriver = detectPlatformDriver();
				if (launchDriver.id === "hyprland") {
					await launchDriver.run("hyprctl", ["dispatch", "exec", params.command]);
				} else {
					await runCmd("sh", ["-c", `${params.command} &`]);
				}
				return {
					content: [{ type: "text", text: `Launched application: ${params.command}` }],
					details: { command: params.command, success: true },
				};
			}

			// ---- headless desktop app actions (Xvfb virtual display) ----
			case "xvfb_launch": {
				if (!params.command) {
					return {
						content: [{ type: "text", text: "Error: 'command' is required for xvfb_launch." }],
						details: { error: "missing_command" },
					};
				}
				try {
					await xvfbEnsureServer();
					let cmd = xvfbCommandFixup(params.command);
					if (params.url) cmd += ` ${params.url}`;
					// detached so the app outlives this call
					await runCmd("sh", ["-c", `nohup ${cmd} >/tmp/aerys-xvfb-app.log 2>&1 &`], {
						env: xvfbEnv(),
						timeout: 12_000,
					});
					// Poll for the window to map instead of sleeping a fixed 4s.
					// Also diff against the pre-launch window set: with another
					// app already on screen, "any window mapped" returns
					// instantly and this launch's own window is never named.
					const t0 = Date.now();
					const before = await xvfbListWindows();
					const after_ = await xvfbPollForWindows();
					const fresh = xvfbNewWindows(before, after_);
					const appLabel = params.command.trim().split(/\s+/)[0]?.split("/").pop() || "App";
					const [xw, xh] = xvfbGeometry();
					// On bare Xvfb (no WM), raise, focus, and fit newly mapped windows so Qt/CEF/GTK apps accept input.
					const mappedNow = await xvfbMappedWindows();
					const topWin = mappedNow[mappedNow.length - 1];
					if (topWin) {
						await runCmd(
							"xdotool",
							[
								"windowmove",
								topWin.id,
								"0",
								"0",
								"windowsize",
								topWin.id,
								String(xw),
								String(xh),
								"windowraise",
								topWin.id,
								"windowfocus",
								topWin.id,
							],
							{ env: xvfbEnv(), timeout: 2_500 },
						).catch(() => {});
					}
					ProjectorBridge.getInstance().registerXvfbDisplay("xvfb:99", `Desktop: ${appLabel} (:99)`, {
						display: XVFB_DISPLAY,
						width: xw,
						height: xh,
						select: true,
					});
					const note = fresh.length
						? ` New windows from this launch: ${fresh.join(" | ")}.`
						: after_.length
							? " No new window named this launch (may still be loading) — verify with xvfb_screenshot."
							: " No window mapped yet (may still be loading) — check with xvfb_list_windows or xvfb_screenshot.";
					return {
						content: [
							{
								type: "text",
								text: `Launched '${params.command}' invisibly on the virtual display.${note}`,
							},
						],
						details: {
							command: params.command,
							headless: true,
							windows: after_,
							newWindows: fresh,
							waitMs: Date.now() - t0,
						},
					};
				} catch (err) {
					return {
						content: [
							{ type: "text", text: `xvfb_launch failed: ${String(err)}. Is xorg-server-xvfb installed?` },
						],
						details: { error: "xvfb_launch_failed" },
					};
				}
			}

			case "xvfb_screenshot": {
				try {
					await xvfbEnsureServer();
					const outPath = `/tmp/aerys-xvfb-shot-${Date.now()}.png`;
					const shot = await runCmd("import", ["-window", "root", outPath], { env: xvfbEnv(), timeout: 15_000 });
					if (shot.code !== 0 || !fs.existsSync(outPath)) {
						return { content: [{ type: "text", text: `xvfb_screenshot failed: ${shot.stderr}` }] };
					}
					const [physW, physH] = xvfbGeometry();
					const wantOcr = params.ocr ?? true;
					let eye = await headlessEyeRead({
						rawPath: outPath,
						physW,
						physH,
						maxWidth: params.maxWidth,
						maxHeight: params.maxHeight,
						ocr: wantOcr,
					});
					// Bare Xvfb has no compositor: ARGB/GL windows map but never
					// paint into the root capture, so a blank root with visible
					// windows means "uncomposited", not "empty". Re-read from a
					// white-flattened stack of the windows at their absolute
					// positions — coordinates stay fullscreen-origin.
					let composited = false;
					if (wantOcr && eye.emptyRoot) {
						const mapped = await xvfbMappedWindows();
						if (mapped.length > 0) {
							const stack = await xvfbCompositeWindows(outPath, mapped);
							if (stack) {
								eye = await headlessEyeRead({
									rawPath: stack,
									physW,
									physH,
									maxWidth: params.maxWidth,
									maxHeight: params.maxHeight,
									ocr: wantOcr,
								});
								composited = !eye.emptyRoot;
							}
						}
					}
					// Bind frame and targets to ONE generation. A later reading
					// with a different frame (a maxWidth cap, a composite rescue,
					// an ocr:false pass) must not be able to reuse these boxes:
					// mapping stale boxes through a new frame silently clicks
					// somewhere else (B2 landed at display 188,218 instead of
					// 375,435). An ocr:false pass records NO targets, so word
					// clicks refuse until a real reading happens again.
					xvfbFrame = eye.frame;
					xvfbGeneration = ++xvfbGeneration;
					if (wantOcr) rememberXvfbTargets(eye.targets);
					else rememberXvfbTargets([]);
					const buf = fs.readFileSync(eye.scaledPath);
					const size = buf.length;
					const lines = [
						`Captured the headless virtual display (${XVFB_GEOMETRY}) → ${eye.scaledPath}${composited ? " (window-composited: no compositor on bare Xvfb, so mapped windows were stacked at their positions)." : ""}.`,
					];
					if (wantOcr && eye.text) {
						lines.push(
							`On-screen text (${eye.text.length} chars, tesseract ${eye.ocrMode ?? "native"}):`,
							eye.text.length > 8000 ? `${eye.text.slice(0, 8000)}\n…[truncated]` : eye.text,
						);
						const ct = formatClickTargets(eye.targets);
						if (ct) lines.push(ct.replace("live_click", "xvfb_click"));
					} else if (wantOcr && eye.ocrError) {
						lines.push(`OCR failed: ${eye.ocrError}`);
					} else if (wantOcr && eye.emptyRoot) {
						lines.push("Note: capture looks empty (no windows on the virtual display?).");
					} else if (!wantOcr) {
						lines.push("OCR skipped (ocr:false).");
					}
					// Auth trigger: a credential prompt on screen means the next
					// step is the USER's to do. Tell the agent to offer the
					// projection rather than guessing or asking for the secret.
					const authHint = wantOcr ? xvfbAuthPromptHint(eye.text) : null;
					if (authHint) {
						lines.push(
							`Auth needed (${authHint}): this step is the user's to do. Offer to project the session — xvfb_project {} — so they can type it themselves. Never ask them to tell you the secret; verify success from the app's own state afterwards.`,
						);
					}
					return {
						content: [
							{ type: "text", text: lines.join("\n") },
							...(size > 500 && !(params.textOnly ?? false) && (params.includeBase64 ?? true)
								? [{ type: "image" as const, data: buf.toString("base64"), mimeType: "image/png" }]
								: []),
						],
						details: {
							file: eye.scaledPath,
							rawFile: outPath,
							bytes: size,
							headless: true,
							frame: eye.frame,
							emptyRoot: eye.emptyRoot,
							...(wantOcr
								? {
										ocrText: eye.text,
										ocrMs: eye.ocrMs,
										...(eye.ocrMode ? { ocrMode: eye.ocrMode } : {}),
										...(eye.ocrError ? { ocrError: eye.ocrError } : {}),
									}
								: {}),
							...(eye.targets.length > 0 ? { clickTargets: eye.targets } : {}),
							...(authHint ? { authPrompt: authHint } : {}),
						},
					};
				} catch (err) {
					return { content: [{ type: "text", text: `xvfb_screenshot failed: ${String(err)}` }] };
				}
			}

			case "xvfb_list_windows": {
				await xvfbEnsureServer();
				const windows = await xvfbListWindows();
				return {
					content: [
						{
							type: "text",
							text: windows.length
								? `Windows on the headless virtual display:\n${windows.map(w => `- ${w}`).join("\n")}`
								: "No windows on the headless virtual display. Launch one with 'xvfb_launch'.",
						},
					],
					details: { windows, headless: true },
				};
			}

			case "xvfb_click": {
				// Word-anchored click wins: a target resolves against the LAST
				// xvfb eye reading (fail-closed on unknown words). Raw x/y is the
				// fallback and is mapped from the scaled eye frame to raw display.
				await xvfbEnsureServer();
				let sx: number | undefined = params.x;
				let sy: number | undefined = params.y;
				let anchor = "";
				if (params.target) {
					// A word target is only meaningful in the frame of the reading
					// that produced it. If the last screenshot changed the frame
					// (or skipped OCR entirely), refuse instead of mapping an old
					// box through a new frame.
					if (!xvfbTargetsAreCurrent()) {
						return {
							content: [
								{
									type: "text",
									text: `Error: no current word targets — the last reading did not produce any (ocr:false or an empty capture). Take xvfb_screenshot again before clicking '${params.target}'.`,
								},
							],
							details: { error: "stale_targets", target: params.target },
						};
					}
					const hit = resolveXvfbTarget(params.target);
					if (!hit) {
						return {
							content: [
								{
									type: "text",
									text: `Error: '${params.target}' was not found in the last xvfb eye reading — take xvfb_screenshot first (no blind click).`,
								},
							],
							details: { error: "unknown_target", target: params.target },
						};
					}
					sx = hit.x;
					sy = hit.y;
					anchor = `"${hit.box.text}" `;
				}
				if (sx === undefined || sy === undefined) {
					return {
						content: [
							{
								type: "text",
								text: "Error: pass 'target' (a word from the last xvfb_screenshot) or 'x' and 'y' pixel coordinates for xvfb_click.",
							},
						],
						details: { error: "missing_coordinates" },
					};
				}
				const [dx, dy] = xvfbFrameToDisplay(sx, sy, xvfbFrame);
				const [physW, physH] = xvfbGeometry();
				if (dx < 0 || dy < 0 || dx >= physW || dy >= physH) {
					return {
						content: [
							{
								type: "text",
								text: `Error: mapped click (${dx},${dy}) is outside the virtual display ${physW}x${physH} — refusing out-of-bounds injection.`,
							},
						],
						details: { error: "out_of_bounds", mapped: [dx, dy] },
					};
				}
				// XTEST buttons are numeric: named buttons fail with BadValue.
				const btnName = params.button ?? "left";
				const btn = btnName === "right" ? "3" : btnName === "middle" ? "2" : "1";
				// Human-like approach: curve and ease from wherever the pointer is
				// to the target, settle, then press/hold/release — instead of a
				// teleport-and-fire. A missing origin read still yields a real
				// (uncurved) path from the target itself, never a blind jump.
				const origin = await xvfbPointerPosition();
				const path = clickPath(origin?.x ?? dx, origin?.y ?? dy, dx, dy, DEFAULT_MOTION_CONFIG);
				const injected = await xvfbInjectPath(path.steps, {
					press: btn,
					release: btn,
					settleMs: CLICK_CHOREOGRAPHY.settleMs,
					holdMs: CLICK_CHOREOGRAPHY.holdMs,
				});
				if (injected.code !== 0) {
					return { content: [{ type: "text", text: `xvfb_click failed: ${injected.stderr}` }] };
				}
				const motionNote =
					path.steps.length > 1 ? ` (${path.steps.length}-step eased approach, ${path.totalMs}ms)` : "";
				return {
					content: [
						{
							type: "text",
							text: `Clicked ${btnName} ${anchor}at display ${dx},${dy} (frame ${sx},${sy}) on the headless display${motionNote}.`,
						},
					],
					details: {
						button: btnName,
						frame: [sx, sy],
						display: [dx, dy],
						headless: true,
						motion: { steps: path.steps.length, totalMs: path.totalMs, origin },
					},
				};
			}

			case "xvfb_drag": {
				// Word-anchored drag wins for the start, target2 for the end; raw
				// x/y/x2/y2 is the fallback. Anchors resolve against the LAST
				// xvfb eye reading (fail-closed, same as xvfb_click).
				await xvfbEnsureServer();
				let sx: number | undefined = params.x;
				let sy: number | undefined = params.y;
				let ex: number | undefined = params.x2;
				let ey: number | undefined = params.y2;
				let startAnchor = "";
				let endAnchor = "";
				if (!xvfbTargetsAreCurrent() && (params.target || params.target2)) {
					return {
						content: [
							{
								type: "text",
								text: `Error: no current word targets — the last reading did not produce any (ocr:false or an empty capture). Take xvfb_screenshot again before dragging '${params.target ?? ""}'→'${params.target2 ?? ""}'.`,
							},
						],
						details: { error: "stale_targets", target: params.target, target2: params.target2 },
					};
				}
				if (params.target) {
					const hit = resolveXvfbTarget(params.target);
					if (!hit) {
						return {
							content: [
								{
									type: "text",
									text: `Error: '${params.target}' was not found in the last xvfb eye reading — take xvfb_screenshot first (no blind drag).`,
								},
							],
							details: { error: "unknown_target", target: params.target },
						};
					}
					sx = hit.x;
					sy = hit.y;
					startAnchor = `"${hit.box.text}" `;
				}
				if (params.target2) {
					const hit = resolveXvfbTarget(params.target2);
					if (!hit) {
						return {
							content: [
								{
									type: "text",
									text: `Error: '${params.target2}' was not found in the last xvfb eye reading — take xvfb_screenshot first (no blind drag).`,
								},
							],
							details: { error: "unknown_target", target2: params.target2 },
						};
					}
					ex = hit.x;
					ey = hit.y;
					endAnchor = `"${hit.box.text}" `;
				}
				if (sx === undefined || sy === undefined) {
					return {
						content: [
							{
								type: "text",
								text: "Error: pass 'target' (a word from the last xvfb_screenshot) or 'x' and 'y' pixel coordinates for the xvfb_drag start point.",
							},
						],
						details: { error: "missing_coordinates" },
					};
				}
				if (ex === undefined || ey === undefined) {
					return {
						content: [
							{
								type: "text",
								text: "Error: pass 'target2' (a word from the last xvfb_screenshot) or 'x2' and 'y2' pixel coordinates for the xvfb_drag end point.",
							},
						],
						details: { error: "missing_xy2" },
					};
				}
				const [sdx, sdy] = xvfbFrameToDisplay(sx, sy, xvfbFrame);
				const [edx, edy] = xvfbFrameToDisplay(ex, ey, xvfbFrame);
				const [physW, physH] = xvfbGeometry();
				const inside = (x: number, y: number): boolean => x >= 0 && y >= 0 && x < physW && y < physH;
				if (!inside(sdx, sdy) || !inside(edx, edy)) {
					return {
						content: [
							{
								type: "text",
								text: `Error: mapped drag (${sdx},${sdy})→(${edx},${edy}) is outside the virtual display ${physW}x${physH} — refusing out-of-bounds injection.`,
							},
						],
						details: { error: "out_of_bounds", start: [sdx, sdy], end: [edx, edy] },
					};
				}
				// Human-like drag: eased approach from the current pointer to the
				// press point, settle, press+hold, then the held sweep itself at
				// full (steady) pacing — never a yank. A missing origin read still
				// yields a real path from the start anchor, never a blind jump.
				// XTEST buttons are numeric: named buttons fail with BadValue.
				const dragBtnName = params.button ?? "left";
				const dragBtn = dragBtnName === "right" ? "3" : dragBtnName === "middle" ? "2" : "1";
				const origin = await xvfbPointerPosition();
				const approach = clickPath(origin?.x ?? sdx, origin?.y ?? sdy, sdx, sdy, DEFAULT_MOTION_CONFIG);
				const sweep = dragPath(sdx, sdy, edx, edy, DEFAULT_MOTION_CONFIG);
				const injected = await xvfbInjectDrag(approach.steps, sweep.steps, {
					button: dragBtn,
					settleMs: DRAG_CHOREOGRAPHY.settleMs,
					pressHoldMs: DRAG_CHOREOGRAPHY.pressHoldMs,
					endHoldMs: DRAG_CHOREOGRAPHY.endHoldMs,
					afterMs: DRAG_CHOREOGRAPHY.afterMs,
				});
				if (injected.code !== 0) {
					return { content: [{ type: "text", text: `xvfb_drag failed: ${injected.stderr}` }] };
				}
				return {
					content: [
						{
							type: "text",
							text: `Dragged ${startAnchor}frame (${sx},${sy}) → ${endAnchor}frame (${ex},${ey}) on the headless display (${approach.steps.length}+${sweep.steps.length}-step eased sweep, ${approach.totalMs + sweep.totalMs}ms).`,
						},
					],
					details: {
						button: dragBtnName,
						start: { frame: [sx, sy], display: [sdx, sdy] },
						end: { frame: [ex, ey], display: [edx, edy] },
						headless: true,
						motion: {
							approachSteps: approach.steps.length,
							sweepSteps: sweep.steps.length,
							totalMs: approach.totalMs + sweep.totalMs,
							origin,
						},
					},
				};
			}

			case "xvfb_type": {
				if (!params.keys) {
					return {
						content: [{ type: "text", text: "Error: 'keys' (the text to type) is required for xvfb_type." }],
					};
				}
				await xvfbEnsureServer();
				const kb = await xvfbKeyboardTarget();
				if (!kb) {
					return {
						content: [
							{
								type: "text",
								text: "Error: no window to type into — the virtual display has no focusable app window. Launch one with xvfb_launch (or take xvfb_screenshot to see what is on screen).",
							},
						],
						details: { error: "no_keyboard_target" },
					};
				}
				const res = await runCmd("xdotool", buildXvfbTypeArgs(params.keys, kb.id), { env: xvfbEnv() });
				return res.code === 0
					? {
							content: [
								{
									type: "text",
									text: `Typed text into the headless window ${kb.id}${kb.viaActiveWindow ? " (active window)" : " (focused for input; no window manager on this display)"}.`,
								},
							],
							details: { window: kb.id, viaActiveWindow: kb.viaActiveWindow, headless: true },
						}
					: { content: [{ type: "text", text: `xvfb_type failed: ${res.stderr}` }] };
			}

			case "xvfb_key": {
				if (!params.keys) {
					return {
						content: [
							{
								type: "text",
								text: "Error: 'keys' (key names like Return, Tab, ctrl+l) is required for xvfb_key.",
							},
						],
					};
				}
				await xvfbEnsureServer();
				const kb = await xvfbKeyboardTarget();
				if (!kb) {
					return {
						content: [
							{
								type: "text",
								text: "Error: no window to send keys to — the virtual display has no focusable app window. Launch one with xvfb_launch (or take xvfb_screenshot to see what is on screen).",
							},
						],
						details: { error: "no_keyboard_target" },
					};
				}
				const res = await runCmd("xdotool", buildXvfbKeyArgs(params.keys, kb.id), { env: xvfbEnv() });
				return res.code === 0
					? {
							content: [
								{
									type: "text",
									text: `Sent keys '${params.keys}' to the headless window ${kb.id}${kb.viaActiveWindow ? " (active window)" : " (focused for input; no window manager on this display)"}.`,
								},
							],
							details: { window: kb.id, viaActiveWindow: kb.viaActiveWindow, keys: params.keys, headless: true },
						}
					: { content: [{ type: "text", text: `xvfb_key failed: ${res.stderr}` }] };
			}

			case "xvfb_project": {
				const mode = params.mode ?? "start";
				if (mode === "status") {
					const stat = await xvfbMirrorStat();
					const alive = xvfbMirrorAlive();
					return {
						content: [{ type: "text", text: alive ? `Projection live (${stat}).` : "No projection running." }],
						details: { running: alive, stat, headless: true },
					};
				}
				if (mode === "stop") {
					const wasAlive = xvfbMirrorAlive();
					await xvfbMirrorStop();
					return {
						content: [{ type: "text", text: wasAlive ? "Projection stopped." : "No projection was running." }],
						details: { wasRunning: wasAlive, headless: true },
					};
				}
				// ---- start ----
				await xvfbEnsureServer();
				if (xvfbMirrorAlive()) {
					return {
						content: [
							{
								type: "text",
								text: "A projection is already live. Stop it first (mode 'stop') or check status.",
							},
						],
						details: { error: "already_running", headless: true },
					};
				}
				// Resolve the target: a specific window by name, or the whole
				// workspace when no target given.
				let windowId = "";
				if (params.target) {
					const wanted = params.target.toLowerCase();
					const wins = await xvfbListWindows();
					const match = wins.find(w => w.toLowerCase().includes(wanted));
					if (!match) {
						return {
							content: [
								{
									type: "text",
									text: `No headless window matches '${params.target}'. Visible windows: ${wins.join(" | ") || "none"}.`,
								},
							],
							details: { error: "unknown_target", headless: true },
						};
					}
					const idRes = await runCmd("xdotool", ["search", "--name", match], { env: xvfbEnv() });
					windowId = idRes.stdout.split("\n").pop() ?? "";
				}
				const script = xvfbMirrorScript();
				if (!fs.existsSync(script)) {
					return {
						content: [{ type: "text", text: `xvfb-mirror.py not found at ${script}.` }],
						details: { error: "mirror_missing", headless: true },
					};
				}
				const logPath = `/tmp/aerys-xvfb-mirror-${Date.now()}.log`;
				const out = fs.openSync(logPath, "a");
				const child = spawn(
					"python3",
					[
						script,
						"--target",
						XVFB_DISPLAY,
						...(windowId ? ["--window", windowId] : []),
						"--width",
						"960",
						"--fps",
						"12",
						"--title",
						XVFB_MIRROR_TITLE,
					],
					{ detached: true, stdio: ["ignore", out, out] },
				);
				child.unref();
				// Gate on the painted frame signal (FRAME1), never a fixed sleep.
				const deadline = Date.now() + 15000;
				let ready = false;
				for (;;) {
					if (child.pid === undefined) break;
					try {
						process.kill(child.pid, 0);
					} catch {
						break;
					}
					try {
						if (fs.readFileSync(logPath, "utf-8").includes("FRAME1")) {
							ready = true;
							break;
						}
					} catch {
						/* log not yet written */
					}
					if (Date.now() >= deadline) break;
					await new Promise(r => setTimeout(r, 200));
				}
				if (!ready) {
					await xvfbMirrorStop();
					return {
						content: [
							{
								type: "text",
								text: "Projection failed to start (mirror never painted a frame). Check the log.",
							},
						],
						details: { error: "mirror_timeout", log: logPath, headless: true },
					};
				}
				xvfbMirrorProc = { pid: child.pid ?? 0, log: logPath };
				return {
					content: [
						{
							type: "text",
							text: `Projection live: the user can see the headless session in real time (window titled '${XVFB_MIRROR_TITLE}') and type into it. Never read or log anything the user types there — verify outcomes from the app's own state instead.`,
						},
					],
					details: { pid: child.pid, log: logPath, window: windowId || "workspace", headless: true },
				};
			}

			case "xvfb_close": {
				ProjectorBridge.getInstance().unregisterXvfbDisplay("xvfb:99");
				// Close all windows, kill the server, then WAIT for it to be
				// actually gone. Returning while Xvfb is still dying races the
				// next xvfbEnsureServer probe: a half-dead display answers just
				// long enough to look alive, and the restart never happens.
				await xvfbMirrorStop();
				const wins = await xvfbListWindows();
				const env = xvfbEnv();
				for (const w of wins) {
					await runCmd("xdotool", ["search", "--name", w, "windowclose"], { env });
				}
				await runCmd("sh", ["-c", `pkill -f "DISPLAY=${XVFB_DISPLAY}" 2>/dev/null; true`]);
				await runCmd("pkill", ["Xvfb"]).catch?.(() => {});
				xvfbServerAlive = false;
				xvfbFrame = null;
				++xvfbGeneration;
				rememberXvfbTargets([]);
				const goneDeadline = Date.now() + 5000;
				for (;;) {
					const probe = await runCmd("sh", ["-c", `DISPLAY=${XVFB_DISPLAY} xdotool getdisplaygeometry`]);
					if (probe.code !== 0) break;
					if (Date.now() >= goneDeadline) break;
					await new Promise(r => setTimeout(r, 150));
				}
				return {
					content: [
						{
							type: "text",
							text: `Headless session closed (${wins.length} window(s) closed, virtual display stopped).`,
						},
					],
					details: { closed: wins.length, headless: true },
				};
			}

			case "system_control": {
				const sub = params.subAction;
				if (!sub) {
					return {
						content: [{ type: "text", text: "Error: 'subAction' is required for system_control." }],
						details: { error: "missing_sub_action" },
					};
				}

				switch (sub) {
					case "volume_up": {
						await runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", "5%+"]);
						return {
							content: [{ type: "text", text: "Volume increased by 5%, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "volume_down": {
						await runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", "5%-"]);
						return {
							content: [{ type: "text", text: "Volume decreased by 5%, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "set_volume": {
						const val = Math.max(0, Math.min(100, Math.round(params.value ?? 50)));
						const frac = (val / 100).toFixed(2);
						await runCmd("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", frac]);
						return {
							content: [{ type: "text", text: `Volume set to ${val} percent, Peter.` }],
							details: { action: sub, value: val, success: true },
						};
					}
					case "mute":
					case "unmute": {
						await runCmd("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"]);
						return {
							content: [{ type: "text", text: "Audio mute toggled, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "play_pause": {
						await runCmd("playerctl", ["play-pause"]);
						return {
							content: [{ type: "text", text: "Media playback toggled, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "next_track": {
						await runCmd("playerctl", ["next"]);
						return {
							content: [{ type: "text", text: "Playing next track, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "prev_track": {
						await runCmd("playerctl", ["previous"]);
						return {
							content: [{ type: "text", text: "Playing previous track, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "set_brightness": {
						const val = Math.max(5, Math.min(100, Math.round(params.value ?? 50)));
						await runCmd("brightnessctl", ["set", `${val}%`]);
						return {
							content: [{ type: "text", text: `Screen brightness set to ${val} percent, Peter.` }],
							details: { action: sub, value: val, success: true },
						};
					}
					case "lock_screen": {
						await runCmd("hyprctl", ["dispatch", "exec", "hyprlock"]);
						return {
							content: [{ type: "text", text: "Screen locked, Peter." }],
							details: { action: sub, success: true },
						};
					}
					case "web_search": {
						const q = (params.query || "").trim();
						if (!q) {
							return {
								content: [{ type: "text", text: "Error: 'query' is required for web_search." }],
								details: { error: "missing_query" },
							};
						}
						const platform = params.platform || "google";
						const urls: Record<string, string> = {
							youtube: `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
							github: `https://github.com/search?q=${encodeURIComponent(q)}`,
							reddit: `https://www.reddit.com/search/?q=${encodeURIComponent(q)}`,
							stackoverflow: `https://stackoverflow.com/search?q=${encodeURIComponent(q)}`,
							wikipedia: `https://en.wikipedia.org/wiki/Special:Search?search=${encodeURIComponent(q)}`,
							google: `https://www.google.com/search?q=${encodeURIComponent(q)}`,
						};
						const targetUrl = urls[platform] || urls.google;
						await runCmd("xdg-open", [targetUrl]);
						return {
							content: [{ type: "text", text: `Searching ${platform} for "${q}" in your browser, Peter.` }],
							details: { action: sub, platform, query: q, url: targetUrl, success: true },
						};
					}
				}
				return {
					content: [{ type: "text", text: "Unhandled system_control sub-action." }],
					details: { error: "unhandled_sub_action" },
				};
			}

			case "cursor_pos":
			case "cursor_position": {
				const pos = await detectPlatformDriver()
					.capture.cursorPos()
					.catch(() => null);
				if (pos) {
					return {
						content: [{ type: "text", text: `Cursor position: X=${pos.x}, Y=${pos.y}` }],
						details: { ...pos, coordinate: [pos.x, pos.y] },
					};
				}
				return {
					content: [{ type: "text", text: "Could not retrieve cursor position." }],
					details: { error: "unsupported" },
				};
			}

			case "clipboard_get": {
				const isWayland = detectPlatformDriver().id === "hyprland" || Boolean(process.env.WAYLAND_DISPLAY);
				let res: { code: number; stdout: string; stderr: string };
				if (isWayland) {
					res = await runCmd("wl-paste", ["--no-newline"]).catch(async () => {
						return await runCmd("xclip", ["-selection", "clipboard", "-o"]);
					});
				} else {
					res = await runCmd("xclip", ["-selection", "clipboard", "-o"]).catch(async () => {
						return await runCmd("wl-paste", ["--no-newline"]);
					});
				}
				let text = res.code === 0 ? res.stdout : "";
				if (!text && inMemoryClipboard) {
					text = inMemoryClipboard;
				}
				const success = res.code === 0 || Boolean(text);
				return {
					content: [
						{
							type: "text",
							text: success
								? text
									? `Clipboard content:\n${text}`
									: "(clipboard is empty)"
								: `Failed to get clipboard: ${res.stderr}`,
						},
					],
					details: { text, success, error: !success ? res.stderr : undefined },
				};
			}

			case "clipboard_set": {
				const textToCopy = params.text ?? params.keys ?? "";
				inMemoryClipboard = textToCopy;
				const isWayland = detectPlatformDriver().id === "hyprland" || Boolean(process.env.WAYLAND_DISPLAY);
				try {
					if (isWayland) {
						const child = spawn("wl-copy", ["--", textToCopy], { stdio: "ignore", detached: true });
						child.unref();
					} else {
						const child = spawn("xclip", ["-selection", "clipboard"], {
							stdio: ["pipe", "ignore", "ignore"],
							detached: true,
						});
						child.stdin?.write(textToCopy);
						child.stdin?.end();
						child.unref();
					}
					return {
						content: [
							{
								type: "text",
								text: `Copied ${textToCopy.length} characters to clipboard.`,
							},
						],
						details: { length: textToCopy.length, success: true },
					};
				} catch (err: unknown) {
					const errorMsg = String((err as { message?: string }).message ?? err);
					return {
						content: [
							{
								type: "text",
								text: `Failed to set clipboard: ${errorMsg}`,
							},
						],
						details: { length: textToCopy.length, success: false, error: errorMsg },
					};
				}
			}

			case "display_info": {
				const driver = detectPlatformDriver();
				const scale = await detectOutputScale().catch(() => 1);
				const reserved = await detectReservedArea().catch(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));
				const curPos = await driver.capture.cursorPos().catch(() => null);
				let monitors: unknown[] = [];
				if (driver.id === "hyprland") {
					const monRes = await runCmd("hyprctl", ["-j", "monitors"]);
					if (monRes.code === 0) {
						try {
							monitors = JSON.parse(monRes.stdout);
						} catch {}
					}
				}
				const activeWin = await getDriverActiveWindow().catch(() => undefined);
				return {
					content: [
						{
							type: "text",
							text: `Display Configuration (${driver.label}):\n- Scale: ${scale}\n- Monitors: ${monitors.length || 1}\n- Cursor: X=${curPos?.x ?? "?"}, Y=${curPos?.y ?? "?"}\n- Active Window: ${activeWin ? `"${activeWin.title}" (${activeWin.class}) at [${activeWin.at[0]},${activeWin.at[1]}] ${activeWin.size[0]}x${activeWin.size[1]}` : "none"}`,
						},
					],
					details: {
						driver: driver.id,
						label: driver.label,
						scale,
						reserved,
						cursor: curPos,
						monitors,
						activeWindow: activeWin,
					},
				};
			}

			case "screenshot":
			case "take_screenshot": {
				// A deliberate re-look is the drive loop's recovery path ("re-eye
				// and re-plan"): clear the counters so the model can act on what
				// it sees instead of staying locked out.
				resetDriveLoop();
				const target = params.target ?? (params.action === "take_screenshot" ? "fullscreen" : "active_window");
				const timestamp = Date.now();
				const tmpRaw = path.join(os.tmpdir(), `aerys-shot-${timestamp}-raw.png`);
				const tmpScaled = path.join(os.tmpdir(), `aerys-shot-${timestamp}.png`);

				let geometry: string | undefined;
				let targetWindow: DesktopWindowInfo | undefined;

				if (isSupportedDriver()) {
					if (target === "active_window") {
						targetWindow = await getDriverActiveWindow();
						if (targetWindow && targetWindow.size[0] > 0 && targetWindow.size[1] > 0) {
							geometry = `${targetWindow.at[0]},${targetWindow.at[1]} ${targetWindow.size[0]}x${targetWindow.size[1]}`;
						}
					} else if (target !== "fullscreen") {
						const windows = await getDriverWindows();
						targetWindow = resolveTargetWindow(windows, target);
						if (targetWindow && targetWindow.size[0] > 0 && targetWindow.size[1] > 0) {
							geometry = `${targetWindow.at[0]},${targetWindow.at[1]} ${targetWindow.size[0]}x${targetWindow.size[1]}`;
						}
					}
				}
				// Capture via the platform driver (grim on Hyprland, import/scrot on X11).
				const shotDriver = detectPlatformDriver();
				const capRes = await shotDriver.capture
					.capture(tmpRaw, geometry)
					.catch((e: unknown) => ({ code: 1, stderr: String(e) }));
				if (capRes.code !== 0) {
					return {
						content: [
							{ type: "text", text: `Failed to capture screenshot (${shotDriver.id}): ${capRes.stderr}` },
						],
						details: { error: capRes.stderr, driver: shotDriver.id },
					};
				}

				// Downscale for vision model using ImageMagick convert if available
				const maxWidth = params.maxWidth ?? 1920;
				const maxHeight = params.maxHeight ?? 1080;

				let finalPath = tmpRaw;
				const rawDims = await identifyDims(tmpRaw);
				if (rawDims && (rawDims[0] > maxWidth || rawDims[1] > maxHeight)) {
					const resizeRes = await runCmd("convert", [
						tmpRaw,
						"-resize",
						`${maxWidth}x${maxHeight}>`,
						"-filter",
						"LanczosSharp",
						...downscaleArgs(),
						tmpScaled,
					]);
					if (resizeRes.code === 0 && fs.existsSync(tmpScaled)) {
						finalPath = tmpScaled;
					}
				}

				// Record the model-visible coordinate frame for live_* mapping (D002/D004).
				let frameSize: { width: number; height: number } | undefined;
				let frameNote = "";
				let remembered: InputFrame | null = null;
				if (isSupportedDriver()) {
					try {
						remembered = await rememberFrame(targetWindow, geometry, tmpRaw, finalPath);
						if (remembered) {
							frameSize = { width: remembered.scaledW, height: remembered.scaledH };
							frameNote = ` Frame ${remembered.scaledW}x${remembered.scaledH}${remembered.kind === "window" ? ` (window @ ${remembered.atX},${remembered.atY})` : " (fullscreen)"} — live_* pointer coordinates are frame px of this image.`;
						}
					} catch {}
				}

				const includeBase64 = params.include_base64 ?? params.includeBase64 ?? true;
				let base64 = "";
				if (includeBase64) {
					try {
						const buf = await fs.promises.readFile(finalPath);
						base64 = buf.toString("base64");
					} catch {}
				}
				// OCR layer (mirrors live_eye): automatic for a visionless model so
				// a captured screenshot reads as text instead of dead pixels;
				// opt-out via ocr:false. Vision-capable callers keep the
				// pixel-first FAST result (a tesseract pass costs 4-5s here);
				// their click targets hydrate LAZILY on the first target: click
				// (executeLiveAction OCRs lastFramePath once) instead of making
				// every screenshot pay OCR. Visionless callers OCR as before.
				const shotModelSeesImages = this.session?.supportsVision?.() ?? true;
				const shotWantOcr = params.ocr ?? !shotModelSeesImages;
				// Explicit ocr:false = "words deliberately unread" → block lazy
				// target hydration for this capture (the documented contract:
				// ocr:false clears targets, a click then refuses).
				lastCaptureOcrOptOut = params.ocr === false;
				let shotOcrText = "";
				let shotOcrError: string | undefined;
				let shotOcrMode: "native" | "upscaled" | undefined;
				let shotOcrMs0 = 0;
				let shotClickTargets: ClickTarget[] = [];
				if (shotWantOcr) {
					shotOcrMs0 = Date.now();
					const shotOcr = await ocrFrame(tmpRaw, { lang: params.ocrLang });
					shotOcrText = shotOcr.text;
					shotOcrError = shotOcr.error;
					shotOcrMode = shotOcr.mode;
					// Durable copy: screenshot tool results are prunable, so the
					// full reading also lands in the watch transcript (the book).
					if (shotOcrText) CameraWatchLoop.recordExternalOcr(shotOcrText, "screenshot");
					if (shotOcrText) rememberOcrText(shotOcrText);
					// Clickable-OCR + AT-SPI: word boxes → frame-px click targets the model
					// can pass to live_move/live_click (or target: "Compose").
					let words = shotOcr.words;
					if (targetWindow?.pid) {
						words = await groundWindowWithAtspi(
							words ?? [],
							{ pid: targetWindow.pid, at: targetWindow.at, size: targetWindow.size },
							remembered,
						);
					}
					shotClickTargets = clickTargetsFromOcr(words, remembered, "physical");
					if (shotClickTargets.length > 0) rememberClickTargets(shotClickTargets, remembered);
				}
				const shotTargetDesc = targetWindow
					? `window "${targetWindow.title}" (${targetWindow.class}) [${targetWindow.size[0]}x${targetWindow.size[1]}]`
					: geometry
						? `geometry ${geometry}`
						: "fullscreen display";
				const shotTextParts = [`Captured screenshot of ${shotTargetDesc} (saved to ${finalPath}).${frameNote}`];
				if (shotOcrText) {
					shotTextParts.push(
						`On-screen text (${shotOcrText.length} chars, tesseract ${shotOcrMode ?? "native"}):`,
						shotOcrText.length > 8000 ? `${shotOcrText.slice(0, 8000)}\n…[truncated]` : shotOcrText,
					);
				}
				if (shotOcrText || shotClickTargets.length > 0) {
					const ct = formatClickTargets(shotClickTargets);
					if (ct) shotTextParts.push(ct);
				} else if (shotWantOcr && shotOcrError) {
					shotTextParts.push(`OCR failed: ${shotOcrError}`);
				} else if (shotWantOcr) {
					shotTextParts.push("OCR produced no text (frame may contain no readable text).");
				}
				// Screenshot keeps its pixels: the user asked to SEE the frame, so
				// the image block always rides along (OCR text sits beside it for
				// visionless readers). Only the eye's ambient glances go text-only.
				const shotTextOnly = false;

				const details: ScreenshotResultDetails = {
					filePath: finalPath,
					physicalDimensions: targetWindow
						? { width: targetWindow.size[0], height: targetWindow.size[1] }
						: { width: 1920, height: 1080 },
					...(frameSize ? { scaledDimensions: frameSize } : {}),
					target,
					targetWindow: targetWindow
						? { title: targetWindow.title, class: targetWindow.class, address: targetWindow.address }
						: undefined,
					...anchorLiveObservation([
						{
							frame: remembered,
							text: shotOcrText || undefined,
							windowRect:
								targetWindow && targetWindow.size[0] > 0 && targetWindow.size[1] > 0
									? { at: targetWindow.at, size: targetWindow.size }
									: undefined,
						},
					]),
					...(shotWantOcr
						? {
								ocrText: shotOcrText,
								ocrMode: shotOcrMode,
								ocrMs: Date.now() - shotOcrMs0,
								...(shotOcrError ? { ocrError: shotOcrError } : {}),
							}
						: {}),
					...(shotClickTargets.length > 0 ? { clickTargets: shotClickTargets } : {}),
				};

				return {
					content: [
						{
							type: "text",
							text: shotTextParts.join("\n"),
						},
						...(shotTextOnly
							? []
							: base64
								? [
										{
											type: "image" as const,
											data: base64,
											mimeType: "image/png",
										},
									]
								: []),
					],
					details: details as unknown as Record<string, unknown>,
				};
			}

			case "click_mark":
			case "type_mark": {
				const markId = Number(params.mark_id);
				if (!Number.isFinite(markId) || markId < 1) {
					return {
						content: [{ type: "text", text: "Provide a valid numeric mark_id (1..N) from the latest Live Eye frame." }],
						details: { action: params.action, error: "missing_mark_id" },
					};
				}
				const eye = getContinuousEyeSession(this.session);
				if (!eye) {
					return {
						content: [{ type: "text", text: "No active tool session for click_mark/type_mark." }],
						details: { action: params.action, error: "no_session" },
					};
				}
				const resolved = await eye.resolveMark(markId);
				if (!resolved.ok) {
					return {
						content: [{ type: "text", text: resolved.message }],
						details: { action: params.action, error: resolved.error },
					};
				}
				const el = resolved.element;
				const markAppHint = (params.target_app || params.app || "").trim();
				const tryBgFirst = params.delivery === "background" || (params.background_first !== false && Boolean(markAppHint));
				if (tryBgFirst && markAppHint) {
					const bgRes = await linuxBackgroundDriver.tryBackgroundAtPoint(
						markAppHint,
						el.centerX,
						el.centerY,
						params.action === "type_mark" ? "type" : "click",
						typeof params.text === "string" ? params.text : undefined,
					);
					if (bgRes.ok) {
						return {
							content: [
								{
									type: "text",
									text:
										params.action === "type_mark"
											? `Typed into [${markId}] "${el.label}" via zero-steal ${bgRes.method} (cursor & focus untouched).`
											: `Clicked [${markId}] "${el.label}" via zero-steal ${bgRes.method} (cursor & focus untouched).`,
								},
							],
							details: { action: params.action, mark_id: markId, label: el.label, delivery: "background", method: bgRes.method },
						};
					}
					if (params.delivery === "background") {
						return {
							content: [{ type: "text", text: `Background-only ${params.action} refused (${bgRes.code}): ${bgRes.message}` }],
							details: { action: params.action, mark_id: markId, error: bgRes.code },
						};
					}
				}
				const clickAction = params.double_click
					? "double_click"
					: params.button === "right"
						? "right_click"
						: "click_at";
				const markLease = await fgLeaseManager.withAtomicRestore({ restore: params.restore_focus !== false }, async ctx => {
					await ctx.assertNoTakeover();
					const clickRes = await executeLiveAction(
						clickAction,
						{
							...params,
							action: clickAction,
							x: el.centerX,
							y: el.centerY,
							fast: true,
						} as DesktopControlParams,
						this.session,
						signal,
						onUpdate,
					);
					const clickErr =
						clickRes.details && typeof clickRes.details === "object" && "error" in clickRes.details && clickRes.details.error
							? String(clickRes.details.error)
							: null;
					if (clickErr && clickErr !== "none") {
						return {
							content: [{ type: "text" as const, text: `Failed to click [${markId}] "${el.label}": ${clickErr}` }],
							details: { action: params.action, mark_id: markId, error: clickErr },
						};
					}
					if (params.action === "type_mark" && typeof params.text === "string" && params.text.length > 0) {
						await Bun.sleep(80);
						const typeRes = await executeLiveAction(
							"type_text",
							{
								...params,
								action: "type_text",
								text: params.text,
								press_enter: Boolean(params.press_enter),
								fast: true,
							} as DesktopControlParams,
							this.session,
							signal,
							onUpdate,
						);
						const typeErr =
							typeRes.details && typeof typeRes.details === "object" && "error" in typeRes.details && typeRes.details.error
								? String(typeRes.details.error)
								: null;
						if (typeErr && typeErr !== "none") {
							return {
								content: [{ type: "text" as const, text: `Clicked [${markId}] "${el.label}" but typing failed: ${typeErr}` }],
								details: { action: params.action, mark_id: markId, error: typeErr },
							};
						}
					}
					return null;
				});
				if (markLease.value) return markLease.value;
				return {
					content: [
						{
							type: "text",
							text:
								params.action === "type_mark"
									? `Clicked [${markId}] "${el.label}" at (${el.centerX}, ${el.centerY}) and typed "${params.text ?? ""}"${params.press_enter ? " + Enter" : ""}${markLease.restore.restoredPointer ? " (cursor & focus restored)" : ""}.`
									: `Clicked [${markId}] "${el.label}" at (${el.centerX}, ${el.centerY})${markLease.restore.restoredPointer ? " (cursor & focus restored)" : ""}.`,
						},
					],
					details: {
						action: params.action,
						mark_id: markId,
						label: el.label,
						x: el.centerX,
						y: el.centerY,
						restore: markLease.restore,
					},
				};
			}

			case "live_eye": {
				// Fast glance or continuous live eye session (powered by LiveScreenFeeder).
				resetDriveLoop();
				const eyeAction = params.eye_action;
				if (eyeAction === "start" || eyeAction === "set_view" || eyeAction === "stop") {
					const eye = getContinuousEyeSession(this.session);
					if (!eye) {
						return {
							content: [{ type: "text", text: "Continuous live eye unavailable: no active tool session." }],
							details: { action: "live_eye", eye_action: eyeAction, error: "no_session" },
						};
					}
					if (eyeAction === "stop") {
						eye.stop();
						return {
							content: [{ type: "text", text: "Continuous Live Eye turned OFF." }],
							details: { action: "live_eye", eye_action: "stop", active: false },
						};
					}
					const view = {
						target: params.target ?? params.window ?? "full",
						region: params.region,
						marks: params.marks,
					};
					const frame = eyeAction === "start" ? await eye.start(view) : await eye.setView(view);
					const verb = eyeAction === "start" ? "Continuous Live Eye turned ON" : "Continuous Live Eye view updated";
					if (!frame) {
						return {
							content: [
								{
									type: "text",
									text: `${verb} (${eye.currentViewDesc}), but initial frame capture returned empty.`,
								},
							],
							details: { action: "live_eye", eye_action: eyeAction, active: eye.isActive },
						};
					}
					const summary = formatEyeFrameSummary(frame);
					return {
						content: [
							{
								type: "text",
								text: `${verb} (${frame.viewDesc}). Fresh visual frames will now attach automatically after every desktop and browser action until you call live_eye with eye_action="stop".\n\n${summary}`,
							},
							frame.image,
						],
						details: {
							action: "live_eye",
							eye_action: eyeAction,
							active: true,
							liveEye: {
								at: frame.timestamp,
								continuous: true,
								viewDesc: frame.viewDesc,
								...(frame.marksCount !== undefined ? { marksCount: frame.marksCount } : {}),
							},
						},
					};
				}

				const includeBase64 = params.include_base64 ?? params.includeBase64 ?? true;
				const textOnly = params.textOnly ?? false;
				const focusFirst = params.focusFirst ?? true;
				const timestamp = Date.now();
				const maxWidth = params.maxWidth ?? 1920;
				const maxHeight = params.maxHeight ?? 1080;

				// ---- Resolve the view list (multi-focus vs single-glance) ----
				// views[] is the human-eye path: 1-4 focus points in one glance
				// (wide context + a fovea crop, or several windows). No views[]
				// means the classic single view built from top-level params —
				// byte-for-byte the old behavior.
				interface EyeViewSpec {
					label: string;
					target?: string;
					region?: EyeRegion;
				}
				const viewSpecs: EyeViewSpec[] = params.views?.length
					? params.views.map((v, i) => ({
							label: v.label || `view ${i + 1}`,
							target: v.target,
							region: v.region,
						}))
					: [{ label: "", target: params.target, region: params.region }];

				// Ephemeral sweep: trigger drop of previous eye images asynchronously so
				// screen capture starts immediately without waiting on history rewrite.
				let swept = 0;
				if (this.session?.dropLiveEyeImages) {
					void this.session.dropLiveEyeImages().catch(() => {});
				}

				const eyeDriver = detectPlatformDriver();
				if (!isSupportedDriver() && viewSpecs.length > 1) {
					return {
						content: [
							{
								type: "text",
								text: `Multi-view eye is not supported on this platform yet (${eyeDriver.label}).`,
							},
						],
						details: { error: "unsupported_platform", driver: eyeDriver.id },
					};
				}

				// ---- Resolve each view's geometry/window concurrently ----
				const resolved = await Promise.all(
					viewSpecs.map(
						async (
							spec,
						): Promise<EyeViewSpec & { geometry?: string; window?: DesktopWindowInfo; desc: string }> => {
							if (spec.region) {
								const geometry = buildEyeGeometry(spec.region, undefined);
								return { ...spec, geometry, desc: `region ${geometry}` };
							}
							const target = spec.target ?? "fullscreen";
							let window: DesktopWindowInfo | undefined;
							let geometry: string | undefined;
							if (isSupportedDriver()) {
								if (target === "active_window") {
									window = await getDriverActiveWindow();
								} else if (target !== "fullscreen") {
									const windows = await getDriverWindows();
									const q = target.toLowerCase();
									window =
										windows.find(w => w.address.toLowerCase() === q) ||
										windows.find(w => w.class.toLowerCase().includes(q)) ||
										windows.find(w => w.title.toLowerCase().includes(q));
								} else {
									// Opt-in framing upgrade: a fullscreen glance with a
									// focused window reads THAT window's frame instead, so
									// its text survives the downscale at native scale. Only
									// the implicit fullscreen default is upgradeable — an
									// explicit region/window query is never rewritten.
									// Only pay for the active-window probe when it can be used.
									if (focusFirst) {
										const active = await getDriverActiveWindow();
										if (shouldUseFocusedFrame(target, focusFirst, active)) window = active;
									}
								}
								geometry = buildEyeGeometry(undefined, window);
							}
							return { ...spec, geometry, window, desc: describeEyeTarget(window, geometry, target) };
						},
					),
				);

				// ---- Capture all views concurrently (the eye saccades in parallel) ----
				const captures = await Promise.all(
					resolved.map(async (v, i) => {
						// Fast zero-disk in-memory capture
						if (eyeDriver.capture.captureBuffer) {
							const capRes = await eyeDriver.capture.captureBuffer(v.geometry).catch((e: unknown) => ({
								code: 1,
								buffer: undefined as Buffer | undefined,
								stderr: String(e),
							}));
							if (capRes.code === 0 && capRes.buffer) {
								const rawBuffer = capRes.buffer;
								const rawDims = probePngDimensions(rawBuffer);
								let finalBuffer = rawBuffer;
								let finalDims = rawDims;
								if (rawDims && (rawDims[0] > maxWidth || rawDims[1] > maxHeight)) {
									try {
										const resized = await resizePngBuffer(rawBuffer, maxWidth, maxHeight);
										finalBuffer = resized.buffer;
										finalDims = [resized.width, resized.height];
									} catch {}
								}
								let frame: InputFrame | null = null;
								try {
									if (rawDims && finalDims) {
										frame = await rememberFrame(v.window, v.geometry, "", "", {
											raw: rawDims,
											scaled: finalDims,
										});
									}
								} catch {}
								return {
									spec: v,
									buffer: finalBuffer,
									rawBuffer,
									rawDims,
									finalDims,
									finalPath: "",
									rawPath: "",
									frame,
								};
							}
						}
						const rawPath = path.join(os.tmpdir(), `aerys-eye-${timestamp}-${i}-raw.png`);
						const finalPath = path.join(os.tmpdir(), `aerys-eye-${timestamp}-${i}.png`);
						const capRes = await eyeDriver.capture
							.capture(rawPath, v.geometry)
							.catch((e: unknown) => ({ code: 1, buffer: undefined as Buffer | undefined, stderr: String(e) }));
						if (capRes.code !== 0)
							return {
								spec: v,
								rawPath,
								finalPath,
								error: `capture failed (${eyeDriver.id}): ${capRes.stderr}`,
							};
						let out = rawPath;
						const rawDims = await identifyDims(rawPath);
						if (rawDims && (rawDims[0] > maxWidth || rawDims[1] > maxHeight)) {
							const resizeRes = await runCmd("convert", [
								rawPath,
								"-resize",
								`${maxWidth}x${maxHeight}>`,
								"-filter",
								"LanczosSharp",
								...downscaleArgs(),
								finalPath,
							]);
							if (resizeRes.code === 0 && fs.existsSync(finalPath)) {
								out = finalPath;
							}
						}
						let frame: InputFrame | null = null;
						try {
							// Per-view frame anchor: each view's clickTargets map to ITS
							// own crop/window, so a word read in a fovea crop clicks at
							// the right physical spot even though the wide view was
							// captured separately. The LAST successful view becomes
							// lastInputFrame (matches the single-view contract).
							frame = await rememberFrame(v.window, v.geometry, rawPath, out);
						} catch {}
						return { spec: v, rawPath, finalPath: out, frame };
					}),
				);

				const okViews = captures.filter(c => !("error" in c) || !c.error);
				if (okViews.length === 0) {
					const firstErr = captures.find(c => "error" in c && c.error) as { error: string } | undefined;
					return {
						content: [
							{
								type: "text",
								text: `live_eye capture failed (${eyeDriver.id}): ${firstErr?.error ?? "unknown"}`,
							},
						],
						details: { error: firstErr?.error ?? "unknown", swept, driver: eyeDriver.id },
					};
				}

				const modelSeesImages = this.session?.supportsVision?.() ?? true;
				// textOnly means "words, not pixels" — it must imply OCR, otherwise a
				// vision-default caller asking textOnly gets neither pixels nor text.
				const wantOcr = params.ocr ?? (!modelSeesImages || textOnly);
				// Explicit ocr:false on the eye = words deliberately unread →
				// block lazy target hydration for this reading (contract: ocr:false
				// clears targets, a click then refuses).
				lastCaptureOcrOptOut = params.ocr === false;
				const ocrMs0 = Date.now();

				// ---- OCR every view concurrently; per-view text + click targets ----
				const readings = await Promise.all(
					captures.map(
						async (
							c,
						): Promise<{
							label: string;
							desc: string;
							window?: { address: string; title: string; class: string; pid?: number };
							text: string;
							ocrError?: string;
							ocrMode?: "native" | "upscaled";
							targets: ClickTarget[];
							frame: InputFrame | null;
							windowRect?: ActiveGeometry;
							base64: string;
							filePath?: string;
							error?: unknown;
						}> => {
							if ("error" in c && c.error) {
								// Window rect travels with the reading so the continuous
								// observation can prove scene identity from the cheap focus
								// probe instead of demanding a fresh glance per action.
								const w = c.spec.window;
								const windowRect = w && w.size[0] > 0 && w.size[1] > 0 ? { at: w.at, size: w.size } : undefined;
								return {
									label: c.spec.label,
									desc: c.spec.desc,
									windowRect,
									error: c.error,
									text: "",
									targets: [],
									frame: null as InputFrame | null,
									base64: "",
									filePath: undefined,
								};
							}
							let ocrText = "";
							let ocrError: string | undefined;
							let ocrMode: "native" | "upscaled" | undefined;
							let targets: ClickTarget[] = [];
							const hasBuf = "buffer" in c && Buffer.isBuffer(c.buffer);
							if (wantOcr && (hasBuf || c.finalPath)) {
								const ocrTarget = hasBuf
									? c.buffer || c.rawBuffer
									: c.finalPath && fs.existsSync(c.finalPath)
										? c.finalPath
										: c.rawPath;
								const ocr = await ocrFrame(ocrTarget!, { lang: params.ocrLang, timeoutMs: 3500 });
								ocrText = ocr.text;
								ocrError = ocr.error;
								ocrMode = ocr.mode;
								if (ocrText) {
									// Durable copy: the eye-glance steer is swept by the next
									// glance, so record the full reading in the watch
									// transcript (the book). Multi-view lines carry the view
									// label so the book stays legible.
									CameraWatchLoop.recordExternalOcr(ocrText, "eye");
									rememberOcrText(ocrText);
								}
								targets = clickTargetsFromOcr(
									ocr.words,
									c.frame ?? null,
									hasBuf
										? ocrTarget === c.rawBuffer
											? "physical"
											: "scaled"
										: ocrTarget === c.rawPath
											? "physical"
											: "scaled",
								);
							}
							let base64 = "";
							if (includeBase64 && !textOnly) {
								if (hasBuf && c.buffer) {
									base64 = c.buffer.toString("base64");
								} else if (c.finalPath) {
									try {
										base64 = (await fs.promises.readFile(c.finalPath)).toString("base64");
									} catch {}
								}
							}
							const wOk = c.spec.window;
							const windowRectOk =
								wOk && wOk.size[0] > 0 && wOk.size[1] > 0 ? { at: wOk.at, size: wOk.size } : undefined;
							return {
								label: c.spec.label,
								desc: c.spec.desc,
								window: wOk,
								text: ocrText,
								ocrError,
								ocrMode,
								targets,
								frame: c.frame ?? null,
								windowRect: windowRectOk,
								base64,
								filePath: hasBuf ? undefined : c.finalPath,
							};
						},
					),
				);

				// rememberClickTargets: merge every view's targets so a word seen in
				// ANY view is clickable (each target is already in its own frame's
				// px space; resolveClickTarget only needs text → frame px of the
				// anchored lastInputFrame, which is the last view's frame — when
				// views differ, the reading header says which frame each word
				// belongs to via per-view click-target lists).
				const allTargets = readings.flatMap(r => r.targets);
				if (allTargets.length > 0) rememberClickTargets(allTargets, readings[readings.length - 1]?.frame ?? null);
				if (wantOcr) {
					for (const r of readings) {
						if (r.text) rememberOcrText(r.text);
					}
				}

				// ---- Build the combined reading (one steer, N sections) ----
				const multi = viewSpecs.length > 1;
				const sections: string[] = [];
				const steerContent: Array<
					{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
				> = [];
				const sweepNote = swept > 0 ? ` swept ${swept} older eye image(s)` : " no older eye images in context";
				for (const r of readings) {
					const header = multi
						? `── Eye view [${r.label}] ${r.desc} (ephemeral — replaced next glance;${sweepNote})${r.frame ? ` Frame ${r.frame.scaledW}x${r.frame.scaledH} (window @ ${r.frame.atX},${r.frame.atY})` : ""} — this view's clickTargets are frame px of THIS crop.`
						: `Eye view of ${r.desc} (ephemeral — replaced next glance;${sweepNote}).${r.frame ? ` Frame ${r.frame.scaledW}x${r.frame.scaledH}${r.frame.kind === "window" ? ` (window @ ${r.frame.atX},${r.frame.atY})` : " (fullscreen)"} — clickTargets and live_* pointer coordinates are frame px of this glance.` : ""}`;
					const lines: string[] = [header];
					if (r.error) lines.push(`Capture failed: ${r.error}`);
					else if (r.text) {
						lines.push(
							`On-screen text (${r.text.length} chars, tesseract ${r.ocrMode ?? "native"}):`,
							r.text.length > 8000 ? `${r.text.slice(0, 8000)}\n…[truncated]` : r.text,
						);
						const ct = formatClickTargets(r.targets);
						if (ct) lines.push(ct);
					} else if (wantOcr && r.ocrError) lines.push(`OCR failed: ${r.ocrError}`);
					else if (wantOcr) lines.push("OCR produced no text (frame may contain no readable text).");
					const section = lines.join("\n");
					sections.push(section);
					steerContent.push({ type: "text", text: section });
					// Pixels ride ONLY for vision-capable models (see single-view note).
					if (modelSeesImages && r.base64) {
						steerContent.push({ type: "image", data: r.base64, mimeType: "image/png" });
					}
				}
				const reading = sections.join("\n\n");

				// Return the captured reading and image(s) directly inside the tool result so the
				// model immediately sees the pixels and OCR text on THIS turn (instead of queuing
				// a deferred nextTurn custom message). `details.liveEye` still marks the result
				// ephemeral so AgentSession.sweepLiveEyeImages() prunes older eye frames.
				const primaryWin = readings[0]?.window;
				const captureId = captureTargetRegistry.registerCapture({
					windowAddress: primaryWin?.address,
					windowTitle: primaryWin?.title,
					appName: primaryWin?.class,
					pid: primaryWin?.pid,
				});

				return {
					content:
						steerContent.length > 0
							? steerContent
							: [
									{
										type: "text",
										text: reading || `Eye glance at ${readings[0]?.desc ?? "display"} completed.`,
									},
								],
					details: {
						action: "live_eye",
						captureId,
						liveEye: { at: timestamp },
						filePath: readings.find(r => r.filePath)?.filePath,
						targetDesc: multi ? `${readings.length} views` : readings[0]?.desc,
						swept,
						...(multi
							? {
									views: readings.map(r => ({
										label: r.label,
										desc: r.desc,
										filePath: r.filePath,
										frame: r.frame,
										...(r.windowRect ? { windowRect: r.windowRect } : {}),
										error: r.error ?? undefined,
									})),
								}
							: {}),
						...(wantOcr
							? {
									ocrText: readings.map(r => r.text).join("\n\n"),
									ocrMode: readings[0]?.ocrMode,
									ocrMs: Date.now() - ocrMs0,
									...(readings.find(r => r.ocrError)
										? { ocrError: readings.find(r => r.ocrError)?.ocrError }
										: {}),
								}
							: {}),
						...(allTargets.length > 0 ? { clickTargets: allTargets } : {}),
						// Continuous observation anchor: the LAST successful view's
						// window frame becomes the session snapshot (address-exact,
						// fail-closed). Multi-view glances anchor the last view so
						// input always uses one unambiguous coordinate space.
						...anchorLiveObservation(readings),
					} as unknown as Record<string, unknown>,
				};
			}

			case "highlight": {
				// The eye's laser pointer: point at what was just read. Pure
				// visual draw on a layer-shell OVERLAY surface — click-through,
				// unfocusable, auto-fades. Read-tier (no D004 gate): it changes
				// nothing, injects nothing, and must work over terminals too
				// (the restricted-app refusal applies to live_type/live_click
				// only, not to drawing above a window).
				const hl = params.highlight ?? {};
				const ms = hl.ms ?? 3000;
				const width = hl.width ?? 4;
				const style = hl.style ?? "highlighter";
				const pad = style === "highlighter" ? 5 : 6;

				// Resolve words → frame-px boxes from the last reading (same
				// matcher as live_click target), plus any raw regions.
				const wantWords = hl.targets ?? [];
				const wordRects: FrameRect[] = [];
				const missing: string[] = [];
				for (const t of wantWords) {
					const hit = resolveClickTarget(t);
					if (hit) {
						const b = hit.box;
						wordRects.push({ x: b.x, y: b.y, w: b.w, h: b.h });
					} else {
						missing.push(t);
					}
				}
				const rawRects: FrameRect[] = (hl.regions ?? []).map(r => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
				const allRects = [...wordRects, ...rawRects];
				if (allRects.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: `Nothing to highlight.${missing.length ? ` No remembered OCR word matches: ${missing.map(m => `"${m}"`).join(", ")}.` : ""} Take a live_eye reading first (words come from its clickTargets), or pass frame-px regions.`,
							},
						],
						details: { error: "nothing_to_highlight", missing },
					};
				}

				// Frame-px → physical px. Each rect uses the frame it was read
				// in; the module-level lastInputFrame is the anchored frame of
				// the most recent capture (multi-view readings anchor per view,
				// and merged click targets carry their own view's frame space —
				// for cross-view word sets re-eye with those views first).
				const frame = lastInputFrame;
				if (!frame) {
					return {
						content: [
							{
								type: "text",
								text: "No frame anchored yet — take a live_eye glance first so the highlight has a coordinate space.",
							},
						],
						details: { error: "no_frame" },
					};
				}
				const physical: HighlightRect[] = [];
				for (const r of allRects) {
					const p = frameRectToPhysical(frame, r);
					if (p) physical.push(p);
				}
				if (physical.length === 0) {
					return {
						content: [
							{ type: "text", text: "All highlight rects fell outside the anchored frame — re-eye and retry." },
						],
						details: { error: "out_of_bounds" },
					};
				}

				// Spawn the overlay: self-contained python/gtk-layer-shell script
				// that paints the bands for `ms`, dissolves, and exits.
				// Fire-and-forget with a completion log; errors surface in the
				// result but never block the session.
				//
				// Physical bands → layer-shell surface geometry. Reserved zones
				// (waybar) shrink the usable area the surface gets positioned in
				// and margins are LOGICAL — compensate for both, or every mark
				// lands ~68px low on a waybar box.
				const scale = await detectOutputScale();
				const reservedArea = await detectReservedArea();
				// Neighbouring bands merge into continuous marker strokes, so a
				// whole painted line reads as one clean stroke, not a lumpy blob.
				const bands = mergeBands(toBands(physical, { pad, style }));
				const geom = layerGeometry(bands, { reserved: reservedArea, scale });
				if (!geom) {
					return {
						content: [{ type: "text", text: "Highlight geometry collapsed — nothing to draw." }],
						details: { error: "no_geometry" },
					};
				}
				const script = highlightOverlayScript(geom, { color: hl.color, ms, width, style });
				const scriptPath = path.join(os.tmpdir(), `aerys-hl-${Date.now()}.py`);
				await fs.promises.writeFile(scriptPath, script, "utf8");
				const drawP = execFileAsync("python3", [scriptPath], { timeout: ms + 10_000 })
					.then(() => fs.promises.unlink(scriptPath).catch(() => {}))
					.catch((e: unknown) => {
						fs.promises.unlink(scriptPath).catch(() => {});
						return { error: String((e as { message?: string }).message ?? e) };
					});

				const bb = boundingBox(physical);
				const mark = style === "box" ? "boxes" : "bands";
				const drew = `${physical.length} ${mark} at frame ${frame.scaledW}x${frame.scaledH}${frame.kind === "window" ? ` (window @ ${frame.atX},${frame.atY})` : ` @ ${frame.atX},${frame.atY}`} — dissolves after ${ms}ms${missing.length ? ` (no match for: ${missing.map(m => `"${m}"`).join(", ")})` : ""}`;
				const lead = `Highlighted ${drew}`;

				// Hidden steer carries what was pointed at (the visible result
				// stays a one-liner, same contract as the eye glance).
				const steerText = `Highlight drawn: ${drew}\nRects (physical px): ${physical.map(r => `(${r.x},${r.y} ${r.w}x${r.h})`).join(" ")}${bb ? `\nBounds: ${bb.x},${bb.y} ${bb.w}x${bb.h}` : ""}\nOverlay surface: ${geom.marginLeft},${geom.marginTop} ${geom.width}x${geom.height} (reserved ${reservedArea.top}px top, scale ${scale})`;
				if (this.session && "sendCustomMessage" in this.session) {
					try {
						await this.session.sendCustomMessage?.(
							{
								customType: "eye-highlight",
								content: [{ type: "text", text: steerText }],
								display: false,
								details: {
									highlight: {
										at: Date.now(),
										ms,
										style,
										color: highlightColor(hl.color),
										rects: physical,
										geometry: geom,
									},
								},
								attribution: "agent",
							},
							{ deliverAs: "nextTurn", triggerTurn: false },
						);
					} catch {
						// fire-and-forget
					}
				}
				// Don't await the full fade — report immediately (overlay is
				// independent); keep the promise alive so errors are logged.
				void drawP;
				return {
					content: [{ type: "text", text: lead }],
					details: {
						highlight: {
							at: Date.now(),
							ms,
							style,
							color: highlightColor(hl.color),
							count: physical.length,
							rects: physical,
							geometry: geom,
							missing,
						},
					},
				};
			}
		}
		return {
			content: [{ type: "text", text: `Unknown or unsupported desktop control action: ${(params as any).action}` }],
			details: { error: "unsupported_action", action: (params as any).action },
		};
	}
}
