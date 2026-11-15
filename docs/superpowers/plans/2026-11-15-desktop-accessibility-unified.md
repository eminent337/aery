# Unified Desktop Accessibility & Dual-Engine Control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Merge native OS accessibility inspection, element reference indexing, and semantic interactions into `DesktopControlTool` to deliver a unified dual-engine desktop automation tool.

**Architecture:** Extend `DesktopControlTool` schema and execution engine to natively route qualified element references (`@ref:e<N>`) and accessibility tree snapshots through `agent-desktop`, allowing single-turn multi-action batches to mix visual coordinate actions and semantic ref actions seamlessly.

**Tech Stack:** TypeScript, Bun, Bun Test, Zod v4, agent-desktop (Rust / AT-SPI / AX / UI Automation).

---

## Proposed Changes

### `packages/coding-agent`

#### [NEW] `src/desktop/accessibility-bridge.ts`
- Encapsulates interaction with the `agent-desktop` binary.
- Resolves binary path across bundled and system locations.
- Executes `snapshot`, `click`, `type`, `set-value`, `toggle`, `select`, `find`, and `press` on qualified refs.
- Handles envelope JSON parsing, STALE_REF diagnostics, and D-Bus permission errors.

#### `src/tools/desktop-control.ts`
- Extend `desktopControlSchema` with actions: `"snapshot"`, `"accessibility_snapshot"`, `"set_value"`, `"toggle"`, `"select"`, `"find"`.
- Extend parameters with: `ref`, `root_ref`, `role`, `interactive_only`, `compact`, `skeleton`.
- Route actions with `params.ref` or accessibility actions directly through `executeAccessibilityBridgeAction`.
- Allow `action: "batch"` steps to contain `ref` actions alongside coordinate actions.

#### `src/desktop/grounding.ts`
- Enhance `resolveSemanticTarget` to accept active accessibility tree snapshots and resolve element bounding boxes alongside OCR word boxes.

#### `test/desktop-accessibility-unified.test.ts`
- Unit and integration tests verifying schema validation, ref routing, tree snapshots, and mixed batch execution.

---

## Tasks

- [ ] **Task 1: Create `accessibility-bridge.ts` and unit tests**
  - Write test `test/desktop-accessibility-bridge.test.ts` checking binary resolution and envelope parsing.
  - Implement `src/desktop/accessibility-bridge.ts`.
  - Verify with `bun test test/desktop-accessibility-bridge.test.ts`.

- [ ] **Task 2: Extend `desktopControlSchema` and wire into `DesktopControlTool`**
  - Add accessibility action enums and parameters to `desktopControlSchema`.
  - Update `execute()` in `DesktopControlTool` to route `snapshot`, `set_value`, `toggle`, `select`, `find` and any action with `params.ref`.
  - Write test `test/desktop-accessibility-unified.test.ts` asserting schema parsing and action routing.
  - Verify with `bun test test/desktop-accessibility-unified.test.ts`.

- [ ] **Task 3: Integrate ref actions into `action: "batch"`**
  - Update batch runner and `DesktopControlTool` to execute ref-targeted steps sequentially in mixed batches.
  - Test batch containing visual coordinate click + accessibility ref click in one turn.
  - Verify with `bun test test/desktop-control-redesign.test.ts`.

- [ ] **Task 4: Full verification, benchmarks & binary compilation**
  - Run all 11 desktop test suites.
  - Run TypeScript typecheck (`bun run check:types`).
  - Run full binary build (`bun run build`).
