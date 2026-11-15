# Unified Desktop Accessibility & Dual-Engine Control Design Specification

- **Date**: 2026-11-15
- **Author**: Antigravity Assistant & Lead Architect
- **Status**: Approved (Proceeding with Recommended Unified Architecture)
- **Target Subsystem**: `packages/coding-agent` in `aery`

---

## 1. Executive Summary & Objective

Aery currently has two separate desktop automation tools:
1. `desktop_control`: Handles visual perception (`live_eye`, `screenshot`), pointer movements, keystroke injection, and headless virtual displays (`xvfb_*`).
2. `desktop_accessibility`: Interfaces with the native operating system accessibility tree (`agent-desktop` via AT-SPI on Linux, AX on macOS, UI Automation on Windows) using qualified element reference IDs (`@<snapshot_id>:e<N>`).

This design unifies both into a single **Dual-Engine Desktop Controller**. By integrating accessibility tree inspection, element reference targeting, and semantic actions directly into `DesktopControlTool`:
- Models can inspect the UI tree (`snapshot`), click element refs (`ref: "@s1:e5"`), or set input values semantically without switching tools.
- Multi-action batches (`action: "batch"`) can interleave visual coordinate steps and deterministic accessibility ref steps in a single sub-second turn.
- The hybrid semantic grounding engine (`grounding.ts`) automatically bridges accessibility tree bounding boxes and OCR bounding boxes for natural target resolution (`target: "Submit"`).

---

## 2. System Architecture & Execution Routing

```
                           +--------------------------------------+
                           |        DesktopControlTool            |
                           |       (Single Turn Entry)            |
                           +------------------+-------------------+
                                              |
                     +------------------------+------------------------+
                     |                                                 |
         [Visual / Coordinate Path]                         [Accessibility Ref Path]
                     |                                                 |
                     v                                                 v
         +-----------------------+                         +-----------------------+
         |   live_eye / coords   |                         |  snapshot / ref: @eN  |
         | (wtype / hyprctl / x) |                         |    (agent-desktop)    |
         +-----------+-----------+                         +-----------+-----------+
                     |                                                 |
                     +------------------------+------------------------+
                                              |
                                              v
                              +-------------------------------+
                              |    Hybrid Grounding Engine    |
                              |   (AT-SPI Tree -> OCR Fallback)|
                              +-------------------------------+
```

### 2.1 Action Routing Logic
Inside `DesktopControlTool.execute`:
1. If `params.action === "snapshot"` or `"accessibility_snapshot"`:
   - Queries `agent-desktop snapshot` with `--compact` and `--interactive-only`.
   - Returns the structured accessibility tree tagged with qualified `@<snapshot_id>:e<N>` refs.
2. If `params.ref` is provided (e.g. `action: "click"`, `ref: "@s8f3k2p9:e12"`):
   - Bypasses pointer simulation and invokes `agent-desktop` directly.
   - Activates the widget semantically in sub-15ms with zero cursor movement.
3. If `params.target` is provided without `ref` or coordinates:
   - Queries `resolveSemanticTarget` in `grounding.ts`.
   - Resolves the exact widget bounding box from active accessibility nodes, falling back to visual OCR boxes if unindexed.
4. If `params.action === "batch"`:
   - The batch runner executes each step in order, seamlessly executing either ref-based steps or coordinate-based steps.

---

## 3. Schema & Parameter Extensions

### 3.1 Extended Actions in `desktopControlSchema`:
- `"snapshot"` / `"accessibility_snapshot"`: Capture window accessibility tree.
- `"set_value"`: Directly set text or numeric value of a widget.
- `"toggle"`: Toggle checkbox, radio, or switch state.
- `"select"`: Select item from combo box, dropdown, or list view.
- `"find"` / `"find_element"`: Find elements by role or label substring.

### 3.2 Extended Parameters:
- `ref`: Qualified element reference ID (e.g., `"@s8f3k2p9:e12"`).
- `root_ref`: Scoped subtree root ref for dense UIs.
- `role`: Role filter string (e.g., `"button"`, `"textfield"`, `"checkbox"`).
- `interactive_only`: Omit static text/decorative elements (default: `true`).
- `compact`: Prune intermediate anonymous container wrappers (default: `true`).
- `skeleton`: Produce a shallow structural skeleton map for massive forms.

---

## 4. Error Handling & Fail-Closed Guards

1. **Stale References (`STALE_REF`)**:
   - When an application re-renders its DOM or widget tree, old ref IDs are invalidated.
   - If `agent-desktop` returns `STALE_REF`, `desktop_control` reports a diagnostic advising a fresh `snapshot` and does not guess coordinates blindly.
2. **D-Bus Isolation Fallback**:
   - In environments where the D-Bus session bus is unavailable (e.g. isolated test sandboxes or headless daemons), accessibility snapshots report the permission state and gracefully guide the agent to visual fallback (`live_eye` / coordinate actions).
3. **Guardrail Protection**:
   - Restricted app protections (never typing secrets into terminal shells) apply to accessibility typing as well as live injection.

---

## 5. Verification & Testing Strategy

1. **Unit Tests**:
   - Validate `desktopControlSchema` parsing with `ref`, `root_ref`, `role`, and new action enums.
   - Verify `compactAccessibilityTree` and `normalizeRole` helpers.
2. **Batch Integration Tests**:
   - Verify `action: "batch"` executing mixed sequences: ref click -> coordinate click -> ref type.
3. **Grounding Integration Tests**:
   - Verify `resolveSemanticTarget` picking up accessibility tree bounding boxes when available.
4. **Binary Compilation & Typecheck**:
   - Guarantee 0 TypeScript diagnostics (`tsgo -p tsconfig.json --noEmit`).
   - Clean binary compile (`bun run build`).
