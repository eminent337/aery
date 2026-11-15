# Design Specification: Aery Unified Desktop Control Redesign

- **Date**: 2026-11-15
- **Author**: Antigravity & Aery Engineering
- **Status**: Approved for Implementation
- **Goal**: Re-architect Aery's desktop control from the ground up by synthesizing the proven architectures of Google Antigravity (AGY), OpenAI Codex / Operator (CUA), Claude Code, Claude Desktop, and Aery, delivering an ultra-fast, zero-friction, cross-compositor desktop automation engine.

---

## 1. Context & Motivation

### 1.1 Historical Deficiencies in Previous Implementations
1. **The Linux Daemon Blockade (`no-daemon` error)**:
   In previous builds, `desktop-control.ts` and `live-input.ts` depended on `ydotoold`. When the root uinput daemon was not running, the driver short-circuited to `"no-daemon"` and completely refused keyboard and pointer injection, even when native Wayland tools (`wtype`, `hyprctl`) were available.
2. **The "Live Mode Off" Roadblock (`D004`)**:
   Actions required an artificial `live_mode_on` prerequisite, failing model turns with `"mode_off"` errors and confusing automated workflows.
3. **Multi-Turn Latency Overhead**:
   Multi-step workflows (e.g., focus window -> click search bar -> type text -> submit) required 3-4 separate model round trips, taking 15-25 seconds for a task that should execute in 150ms.
4. **Coordinate Drift under Fractional Scaling**:
   Window cropping in `live_eye` failed to consistently apply window-offset translation back to global compositor space, leading to clicks missing targets by window coordinates `(win.x, win.y)`.
5. **Pixel Guessing vs Semantic Grounding**:
   Relying solely on visual OCR word resolution or raw pixel guessing resulted in targeting instability when layouts reflowed.

---

## 2. Multi-Platform Architectural Study

### 2.1 Google Antigravity (AGY)
- **Strengths Adopted**:
  - Normalized `0..1000` coordinate space for resolution and DPI scaling independence.
  - Granular application lifecycle discovery (`list_apps`, `close_app`).
  - Read vs write safety tier discrimination (`take_screenshot` is read; `click_at` is write).
  - Integration with AT-SPI accessibility trees for semantic node querying.

### 2.2 Claude Code & Claude Desktop (Anthropic)
- **Strengths Adopted**:
  - **`computer_batch` Execution**: Passing an array of actions in one tool call to execute multi-step sequences without model round trips.
  - **Window Halo Concept**: Visual indication of the targeted application window so the user sees which window is being controlled.
  - **Atomic Action Primitives**: Standardized mouse button events (`mouse_move`, `left_click`, `right_click`, `middle_click`, `double_click`, `left_click_drag`).

### 2.3 OpenAI Codex / Operator (CUA)
- **Strengths Adopted**:
  - Strict input validation before any injection fires.
  - Dual coordinate negotiation (accepting both normalized grid points and display pixels).
  - Precise key chord and text stream handling.

### 2.4 Aery Core Strengths Retained
- **`live_eye` Sub-Second Perception**: ~40ms capture latency with automatic vision model streaming (`isKnownVisionModel`) and bounded 3500ms OCR fallback.
- **Ephemeral History Sweeping**: Automatic asynchronous dropping of old image frames from conversation history to prevent context overflow.
- **Headless Virtual Execution & Security Handoff (`xvfb_*` and `xvfb_project`)**: In-memory private X display execution, with ~12fps streaming for human password/2FA entry where secrets are never exposed to the agent.
- **Continuous Bezier Motion (`live_move`)**: Multi-waypoint eased pointer sweeps with configurable pacing (`brisk`, `natural`, `deliberate`).

---

## 3. Subsystem Architecture

The new desktop control system is partitioned into four modular, decoupled components:

```
packages/coding-agent/src/desktop/
├── index.ts                     # Main entrypoint, schema exports, and factory
├── tool.ts                      # DesktopControlTool implementation & batch runner
├── perception.ts                # Visual capture, live_eye, OCR, and history sweeper
├── coordinates.ts               # Coordinate normalization, scaling, and window-offset math
├── grounding.ts                 # Hybrid AT-SPI Accessibility Tree + OCR word resolution
├── drivers/
│   ├── types.ts                 # DesktopDriver interface definition
│   ├── detector.ts              # Compositor and display server detection
│   ├── hyprland.ts              # Hyprland native IPC driver (hyprctl dispatch)
│   ├── sway.ts                  # Sway IPC driver (swaymsg)
│   ├── wayland-wtype.ts         # Zero-root Wayland virtual keyboard driver
│   ├── x11.ts                   # X11 xdotool / import driver with 3500ms timers
│   ├── macos.ts                 # macOS CoreGraphics / cliclick / osascript driver
│   └── windows.ts               # Windows Win32 SendInput / PowerShell driver
└── xvfb/
    ├── display.ts               # Private virtual display lifecycle
    └── projection.ts            # Live xvfb_project streaming and user input handoff
```

---

## 4. Technical Specifications

### 4.1 Tool Schema (`desktop_control`)

```ts
export const desktopControlActionSchema = z.enum([
  // Batch Execution
  "batch",
  // Navigation & Mouse Input
  "click_at",
  "move_cursor",
  "double_click_at",
  "right_click_at",
  "middle_click_at",
  "drag_and_drop_at",
  "scroll_at",
  // Keyboard Input
  "type_text",
  "press_key",
  // Observation & Perception
  "live_eye",
  "take_screenshot",
  "display_info",
  // Clipboard
  "clipboard_get",
  "clipboard_set",
  // Window & App Management
  "list_apps",
  "focus_window",
  "close_app",
  // Headless Virtual Display
  "xvfb_launch",
  "xvfb_screenshot",
  "xvfb_click",
  "xvfb_type",
  "xvfb_key",
  "xvfb_close",
  "xvfb_project"
]);
```

### 4.2 Single-Turn Action Batching (`batch`)

The `batch` action takes an array of atomic steps:

```ts
export const batchStepSchema = z.object({
  action: z.enum([
    "focus_window",
    "click_at",
    "double_click_at",
    "right_click_at",
    "move_cursor",
    "type_text",
    "press_key",
    "drag_and_drop_at",
    "scroll_at",
    "wait"
  ]),
  target: z.string().optional().describe("Semantic accessibility label or OCR text target"),
  x: z.number().optional(),
  y: z.number().optional(),
  coordinate_system: z.enum(["normalized_1000", "frame", "physical"]).optional(),
  text: z.string().optional(),
  press_enter: z.boolean().optional(),
  key: z.string().optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  count: z.number().optional(),
  wait_ms: z.number().min(0).max(5000).optional(),
});
```

**Batch Execution Guarantees**:
1. All steps in a batch are validated upfront before any injection begins.
2. If any step fails, execution halts immediately and returns:
   - `stepsCompleted`: Number of successful steps.
   - `failedStep`: Index and parameters of the failing step.
   - `failureReason`: Detailed diagnostic and whether the failure is transient or permanent.
   - An instant verification screenshot of the screen at the moment of failure.

### 4.3 Driver Selection & Fallback Priority

```ts
export function resolveDriverChain(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): DesktopDriver[] {
  if (platform === "darwin") return [macosDriver];
  if (platform === "win32") return [windowsDriver];
  
  const drivers: DesktopDriver[] = [];
  
  // Wayland Compositor Priority
  if (env.HYPRLAND_INSTANCE_SIGNATURE || env.WAYLAND_DISPLAY?.includes("hypr")) {
    drivers.push(hyprlandDriver);
  } else if (env.SWAYSOCK) {
    drivers.push(swayDriver);
  }
  
  // Wayland Zero-Daemon Input (wtype for typing)
  if (env.WAYLAND_DISPLAY && hasBinary("wtype")) {
    drivers.push(waylandWtypeDriver);
  }
  
  // Hardware uinput daemon (if active)
  if (hasBinary("ydotool") && isYdotooldRunning()) {
    drivers.push(ydotoolDriver);
  }
  
  // Standard X11 / XWayland fallback
  if (env.DISPLAY && hasBinary("xdotool")) {
    drivers.push(x11Driver);
  }
  
  // Headless mock fallback for CI / testing
  drivers.push(headlessFallbackDriver);
  
  return drivers;
}
```

### 4.4 Coordinate Transformation Discipline

```ts
export function resolveTargetCoordinates(
  params: { x?: number; y?: number; coordinate_system?: string },
  frame: FrameGeometry,
  windowOffset?: { x: number; y: number }
): { physX: number; physY: number } {
  const coordSys = params.coordinate_system ?? (params.x !== undefined && params.x <= 1000 && params.y !== undefined && params.y <= 1000 ? "normalized_1000" : "physical");
  
  let frameX = params.x ?? 0;
  let frameY = params.y ?? 0;
  
  if (coordSys === "normalized_1000") {
    frameX = Math.round((frameX / 1000) * frame.width);
    frameY = Math.round((frameY / 1000) * frame.height);
  }
  
  const offsetX = windowOffset?.x ?? 0;
  const offsetY = windowOffset?.y ?? 0;
  
  return {
    physX: offsetX + frameX,
    physY: offsetY + frameY,
  };
}
```

---

## 5. Security & Human Credential Handoff

1. **Direct Secrets Prohibition**:
   Aery strictly forbids requesting passwords, 2FA codes, or cryptographic passphrases via LLM prompts.
2. **`xvfb_project` Protection**:
   Whenever an authentication modal or credential challenge appears, Aery enters projection mode. The user interacts directly with the window. All OCR, visual capture, and input logging are suspended until the user indicates completion.
3. **Audit Trail**:
   All actions executed in batch mode or single mode emit structured events to Aery's telemetry with sanitized parameters.

---

## 6. Verification & Test Plan

1. **Unit Tests**:
   - Coordinate normalization tests verifying `0..1000` to physical pixel conversions across 1080p, 1440p, and 4K displays.
   - Driver chain fallback tests verifying that missing `ydotoold` gracefully routes to `wtype` and `hyprctl` with 0 failures.
   - Batch runner tests verifying sequential execution and atomic abort on invalid steps.
2. **Integration Benchmarks**:
   - `live_eye` latency benchmark (<50ms mean across 10 iterations).
   - Batch runner benchmark: `[focus, click, type, press_key]` executing in <150ms.
   - Clipboard roundtrip benchmark in headless CI environment.
3. **Compilation**:
   - Zero TypeScript diagnostics via `tsgo -p tsconfig.json --noEmit`.
