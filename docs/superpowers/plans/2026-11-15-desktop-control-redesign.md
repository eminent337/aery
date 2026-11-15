# Unified Desktop Control Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a clean-slate, ultra-fast, zero-friction desktop automation engine for Aery that combines the best architectural patterns from Google Antigravity, OpenAI Codex/Operator, Claude Code, and Claude Desktop, eliminating daemon deadlocks, multi-turn latency, and coordinate drift.

**Architecture:** Decomposes desktop control into modular subsystems: direct compositor drivers (Hyprland `hyprctl`, Sway, zero-root `wtype`, and X11 fallback), dual coordinate transformation engine (`0..1000` normalized and physical display pixels), single-turn multi-action batch runner, hybrid vision/accessibility grounding, and headless virtual execution with human password projection.

**Tech Stack:** TypeScript, Bun, Wayland protocols (`wtype`), Hyprland IPC (`hyprctl`), X11 (`xdotool`), ImageMagick (`import`), Tesseract OCR, Zod.

---

### Task 1: Zero-Daemon Platform Driver Architecture

**Files:**
- Create: `packages/coding-agent/src/desktop/drivers/types.ts`
- Create: `packages/coding-agent/src/desktop/drivers/detector.ts`
- Create: `packages/coding-agent/src/desktop/drivers/wayland-wtype.ts`
- Create: `packages/coding-agent/src/desktop/drivers/hyprland.ts`
- Create: `packages/coding-agent/src/desktop/drivers/x11.ts`
- Test: `packages/coding-agent/test/desktop-drivers-zero-daemon.test.ts`

- [ ] **Step 1: Write failing test for zero-daemon driver selection and fallback**

```ts
import { describe, expect, it } from "bun:test";
import { resolveDriverChain } from "../src/desktop/drivers/detector";

describe("Desktop Driver Detection & Zero-Daemon Fallback", () => {
  it("resolves wayland-wtype and hyprland when ydotoold is down on Hyprland", () => {
    const chain = resolveDriverChain("linux", {
      WAYLAND_DISPLAY: "wayland-1",
      HYPRLAND_INSTANCE_SIGNATURE: "mock_signature",
    });
    expect(chain.some(d => d.name === "hyprland")).toBe(true);
    expect(chain.some(d => d.name === "wayland-wtype")).toBe(true);
    // Must never return no-daemon when usable drivers exist
    expect(chain.length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-drivers-zero-daemon.test.ts`
Expected: FAIL (modules not found).

- [ ] **Step 3: Implement driver types and zero-daemon drivers**

Implement `DesktopDriver` interface in `types.ts`, `detector.ts`, `wayland-wtype.ts` (using `wtype` for keyboard chords/typing without root/uinput daemons), `hyprland.ts` (using `hyprctl dispatch` for pointer/clicks/focus), and `x11.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-drivers-zero-daemon.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit changes**

```bash
git -C aery add packages/coding-agent/src/desktop/drivers packages/coding-agent/test/desktop-drivers-zero-daemon.test.ts
git -C aery commit -m "feat(desktop): implement zero-daemon driver architecture"
```

---

### Task 2: Dual Coordinate & Window-Offset Math Engine

**Files:**
- Create: `packages/coding-agent/src/desktop/coordinates.ts`
- Test: `packages/coding-agent/test/desktop-coordinates.test.ts`

- [ ] **Step 1: Write failing test for coordinate normalization and window offset translation**

```ts
import { describe, expect, it } from "bun:test";
import { resolveTargetCoordinates } from "../src/desktop/coordinates";

describe("Coordinate Math Engine", () => {
  const mockFrame = { width: 1920, height: 1080 };
  const mockWindowOffset = { x: 300, y: 150 };

  it("scales normalized 0..1000 coordinates to physical screen coordinates", () => {
    const coords = resolveTargetCoordinates({ x: 500, y: 500, coordinate_system: "normalized_1000" }, mockFrame);
    expect(coords.physX).toBe(960);
    expect(coords.physY).toBe(540);
  });

  it("correctly offsets window-relative coordinates to global compositor coordinates", () => {
    const coords = resolveTargetCoordinates({ x: 100, y: 50, coordinate_system: "frame" }, mockFrame, mockWindowOffset);
    expect(coords.physX).toBe(400);
    expect(coords.physY).toBe(200);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-coordinates.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement coordinate translation functions**

Implement `resolveTargetCoordinates`, `normalizeToGrid`, and window offset bounding box intersection in `coordinates.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-coordinates.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit changes**

```bash
git -C aery add packages/coding-agent/src/desktop/coordinates.ts packages/coding-agent/test/desktop-coordinates.test.ts
git -C aery commit -m "feat(desktop): implement dual coordinate and window-offset math engine"
```

---

### Task 3: Single-Turn Multi-Action Batch Runner

**Files:**
- Create: `packages/coding-agent/src/desktop/batch-runner.ts`
- Test: `packages/coding-agent/test/desktop-batch-runner.test.ts`

- [ ] **Step 1: Write failing test for batch runner**

```ts
import { describe, expect, it } from "bun:test";
import { executeBatch } from "../src/desktop/batch-runner";

describe("Desktop Batch Runner", () => {
  it("executes a sequence of actions in order in a single turn", async () => {
    const executed: string[] = [];
    const mockDriver = {
      focusWindow: async (target: string) => { executed.push(`focus:${target}`); return { ok: true }; },
      click: async (x: number, y: number) => { executed.push(`click:${x},${y}`); return { ok: true }; },
      typeText: async (text: string) => { executed.push(`type:${text}`); return { ok: true }; },
    };

    const res = await executeBatch([
      { action: "focus_window", target: "Terminal" },
      { action: "click_at", x: 100, y: 100 },
      { action: "type_text", text: "ls -la", press_enter: true }
    ], mockDriver as any);

    expect(res.ok).toBe(true);
    expect(res.stepsCompleted).toBe(3);
    expect(executed).toEqual(["focus:Terminal", "click:100,100", "type:ls -la"]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-batch-runner.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement batch execution logic**

Implement `executeBatch` in `batch-runner.ts`, with upfront validation, sequential injection, inter-step settling, and instant failure attribution.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-batch-runner.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit changes**

```bash
git -C aery add packages/coding-agent/src/desktop/batch-runner.ts packages/coding-agent/test/desktop-batch-runner.test.ts
git -C aery commit -m "feat(desktop): implement single-turn multi-action batch runner"
```

---

### Task 4: Hybrid Semantic Grounding & Accessibility Bridge

**Files:**
- Create: `packages/coding-agent/src/desktop/grounding.ts`
- Test: `packages/coding-agent/test/desktop-grounding.test.ts`

- [ ] **Step 1: Write failing test for hybrid target resolution**

```ts
import { describe, expect, it } from "bun:test";
import { resolveSemanticTarget } from "../src/desktop/grounding";

describe("Semantic Grounding Engine", () => {
  it("resolves target by exact OCR word boundary or accessibility node", async () => {
    const mockOcrWords = [{ text: "Save", x: 120, y: 45, width: 40, height: 20 }];
    const target = resolveSemanticTarget("Save", { ocrWords: mockOcrWords });
    expect(target).not.toBeNull();
    expect(target?.centerX).toBe(140);
    expect(target?.centerY).toBe(55);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-grounding.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement semantic target resolution**

Implement `resolveSemanticTarget` in `grounding.ts` linking OCR word boxes and AT-SPI accessibility tree nodes.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-grounding.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit changes**

```bash
git -C aery add packages/coding-agent/src/desktop/grounding.ts packages/coding-agent/test/desktop-grounding.test.ts
git -C aery commit -m "feat(desktop): implement hybrid semantic grounding engine"
```

---

### Task 5: Refactor DesktopControlTool & Integrate Batch Support

**Files:**
- Modify: `packages/coding-agent/src/tools/desktop-control.ts`
- Modify: `packages/coding-agent/src/tools/agy-computer-use.ts`
- Test: `packages/coding-agent/test/desktop-control-redesign.test.ts`

- [ ] **Step 1: Write integration test for redesigned DesktopControlTool**

Verify:
- `desktop_control` with `action: "batch"` executes multi-step sequences.
- `desktop_control` executes without requiring `live_mode_on`.
- Standalone AGY wrappers delegate cleanly and work without `no-daemon` failures.

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-control-redesign.test.ts`
Expected: FAIL.

- [ ] **Step 3: Integrate new desktop modules into DesktopControlTool**

Connect `batch-runner.ts`, `detector.ts`, `coordinates.ts`, and `grounding.ts` into `DesktopControlTool`. Eliminate the `mode_off` block and integrate the zero-daemon driver chain.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd packages/coding-agent && HOME=/tmp bun test test/desktop-control-redesign.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit changes**

```bash
git -C aery add packages/coding-agent/src/tools/desktop-control.ts packages/coding-agent/src/tools/agy-computer-use.ts packages/coding-agent/test/desktop-control-redesign.test.ts
git -C aery commit -m "refactor(desktop): integrate unified zero-daemon engine and batch runner into DesktopControlTool"
```

---

### Task 6: Full Verification, Performance Benchmarks & Type Check

**Files:**
- Run all test suites
- Run TypeScript compiler verification

- [ ] **Step 1: Run comprehensive desktop test suites**

Run:
```bash
cd packages/coding-agent && HOME=/tmp bun test test/desktop-*.test.ts test/agy-computer-use.test.ts test/live-eye-fast.test.ts test/live-eye-enhancements.test.ts
```
Expected: All tests pass.

- [ ] **Step 2: Run performance benchmark**

Run:
```bash
cd packages/coding-agent && HOME=/tmp bun run /home/aryee/.gemini/antigravity-cli/brain/e4185412-56a5-4c26-9dbd-c06d442ad56c/scratch/desktop-perf-benchmark.ts
```
Expected: All operations pass with sub-second latencies.

- [ ] **Step 3: Run TypeScript typecheck**

Run:
```bash
cd packages/coding-agent && bun run check:types
```
Expected: 0 errors.

- [ ] **Step 4: Final commit and submodule update**

```bash
git -C aery commit --allow-empty -m "chore(desktop): verify unified desktop control redesign passing all tests"
```
