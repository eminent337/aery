# Browsercast Projector (`/browsercast`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `/browsercast`, a non-intrusive, read-only-by-default web projector on `WebHubServer` (`/projector` + `/ws`) showing Aery's headless browser pages via lazy CDP screencast, live agent activity timeline, and workspace git diffs.

**Architecture:** A standalone `ProjectorBridge` singleton (`src/hub/projector-bridge.ts`) manages a page registry (hooked into `tab-supervisor.ts` and `gmail-browser.ts`), lazy CDP `Page.startScreencast` streaming only while viewers are connected, `AgentSession` activity ring buffering with Vault redaction, and `git status`/`git diff` snapshots. `WebHubServer` (`src/hub/web-hub-server.ts`) serves the self-contained UI (`src/hub/projector-ui.ts`) at `GET /projector`, handles `/ws` projector subscriptions and optional Take Control input forwarding, and `/browsercast` (`src/slash-commands/handlers/browsercast.ts`) starts/opens/stops it on demand.

**Tech Stack:** TypeScript, Bun (`Bun.serve`, `bun:test`), Puppeteer CDP (`page.createCDPSession()`, `Page.startScreencast`, `Page.screencastFrameAck`), WebSockets.

---

### Task 1: `ProjectorBridge` Core Service (`src/hub/projector-bridge.ts`)

**Files:**
- Create: `packages/coding-agent/src/hub/projector-bridge.ts`
- Test: `packages/coding-agent/src/hub/__tests__/projector-bridge.test.ts`

- [ ] **Step 1: Write failing unit tests for `ProjectorBridge`**
  Test:
  1. Registering/unregistering pages updates `listPages()`.
  2. Lazy CDP screencast: `addViewer()` attaches CDP and calls `Page.startScreencast` only when `viewerCount` transitions `0 -> 1`, calls `Page.screencastFrameAck` on frames, and calls `Page.stopScreencast` + `detach()` when `removeViewer()` brings `viewerCount` back to `0`.
  3. Read-only default: `dispatchInput()` is a no-op while `controlEnabled === false`, and forwards `mouse`/`keyboard` events when `setControlMode(true)` is active.
  4. Activity ring buffer caps at 200 items and redacts `vault` sensitive arguments.
- [ ] **Step 2: Run test to verify it fails**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/hub/__tests__/projector-bridge.test.ts`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `ProjectorBridge`**
  Implement `ProjectorBridge` with `getInstance()`, `registerPage()`, `unregisterPage()`, `listPages()`, `addViewer()`, `removeViewer()`, `selectPage()`, `setControlMode()`, `dispatchInput()`, `bindSession()`, `refreshChanges()`, and `resetForTest()`.
- [ ] **Step 4: Run test to verify it passes**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/hub/__tests__/projector-bridge.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 2: Projector Web UI & `WebHubServer` Integration

**Files:**
- Create: `packages/coding-agent/src/hub/projector-ui.ts`
- Modify: `packages/coding-agent/src/hub/types.ts`
- Modify: `packages/coding-agent/src/hub/web-hub-server.ts`
- Test: `packages/coding-agent/src/hub/__tests__/web-hub.test.ts`

- [ ] **Step 1: Write failing integration tests in `web-hub.test.ts`**
  Test:
  1. `GET /projector` returns HTTP 200 HTML containing the projector canvas/viewer and Activity + Changes tabs.
  2. WebSocket `/ws` accepts `subscribe_projector`, `set_control_mode`, and `refresh_diff` messages and emits `projector_pages`, `projector_activity`, and `projector_changes`.
  3. `WebHubServer.start()` falls back to an available ephemeral port if its configured port is already bound.
- [ ] **Step 2: Run test to verify it fails**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/hub/__tests__/web-hub.test.ts`
  Expected: FAIL (`GET /projector` returns 404).
- [ ] **Step 3: Implement `projector-ui.ts` and update `types.ts` + `web-hub-server.ts`**
  - Add projector event types to `HubEventMessage["type"]` in `types.ts`.
  - Add `renderProjectorHtml()` in `projector-ui.ts` with:
    - Live browser viewport (`<img>` updated from `projector_frame`), page selector dropdown, read-only URL bar, `Read-Only` / `Take Control` toggle pill.
    - Right sidebar with **Activity** timeline and **Changes** file list + unified diff viewer.
    - Input listeners on the viewport that only send `input_event` when `Take Control` is enabled.
  - Wire `/projector` route, `/ws` projector message handlers, viewer tracking (`addViewer`/`removeViewer`), and port-in-use fallback in `web-hub-server.ts`.
- [ ] **Step 4: Run test to verify it passes**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/hub/__tests__/web-hub.test.ts`
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 3: Hook `BrowserTool`, `GmailBrowserClient`, and `AgentSession` + `/browsercast` Slash Command

**Files:**
- Modify: `packages/coding-agent/src/tools/browser/tab-supervisor.ts`
- Modify: `packages/coding-agent/src/connectors/gmail-browser.ts`
- Create: `packages/coding-agent/src/slash-commands/handlers/browsercast.ts`
- Modify: `packages/coding-agent/src/slash-commands/builtin-registry.ts`
- Test: `packages/coding-agent/src/slash-commands/__tests__/browsercast-command.test.ts`

- [ ] **Step 1: Write failing tests for `/browsercast` command**
  Test:
  1. `BUILTIN_SLASH_COMMAND_DEFS` registers `browsercast` (and `/live` remains untouched).
  2. `handleBrowsercastCommand` handles `start`, `status`, and `stop` cleanly, returning the `http://127.0.0.1:<port>/projector` URL.
- [ ] **Step 2: Run test to verify it fails**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/slash-commands/__tests__/browsercast-command.test.ts`
  Expected: FAIL (module not found).
- [ ] **Step 3: Implement `/browsercast` handler, register in `builtin-registry.ts`, and hook `tab-supervisor.ts` + `gmail-browser.ts`**
  - Hook `ProjectorBridge.getInstance().registerPage(...)` / `unregisterPage(...)` in `tab-supervisor.ts` and `gmail-browser.ts` (`#withGmailPage`).
  - Bind `runtime.ctx.session` to `ProjectorBridge.getInstance().bindSession(...)` when `/browsercast` starts.
  - Implement `/browsercast` (`start` / default, `status`, `stop`) in `slash-commands/handlers/browsercast.ts` and register in `builtin-registry.ts`.
- [ ] **Step 4: Run all tests to verify**
  Run: `HOME=/tmp/aery-test-home bun test packages/coding-agent/src/hub/__tests__/projector-bridge.test.ts packages/coding-agent/src/hub/__tests__/web-hub.test.ts packages/coding-agent/src/slash-commands/__tests__/browsercast-command.test.ts`
  Expected: PASS (0 failures).
- [ ] **Step 5: Commit & update parent submodule**
