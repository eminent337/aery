# Browsercast Projector Design (`/browsercast`)

**Date:** 2026-12-04
**Status:** Approved

## Goal
Provide a non-intrusive, read-only-by-default live browser projector for Aery (`/browsercast`) so users can watch Aery's headless browser pages, agent activity timeline, and workspace file changes/diffs in real time from their own browser without stealing focus, interrupting automation, or affecting existing Aery tools (`/live`, `/hub`, Gmail, WhatsApp, Vault).

## Non-Goals
- Replacing `/live` (Gemini Live voice/screen session).
- Streaming when no viewer is connected.
- Exposing Vault plaintext secrets in activity logs or WebSocket payloads.

## Architecture

### 1. `ProjectorBridge` (`packages/coding-agent/src/hub/projector-bridge.ts`)
A standalone singleton/service with three focused responsibilities:
1. **Browser Page Registry**
   - `registerPage(id: string, label: string, page: Page): void`
   - `unregisterPage(id: string): void`
   - Called from `BrowserTool` (`tabs` open/close) and `GmailBrowserClient` (`#withGmailPage`).
2. **Lazy CDP Screencast Streaming**
   - Tracks connected projector WebSocket clients (`viewerCount`).
   - Only creates a CDP session (`page.createCDPSession()`) and calls `Page.startScreencast` (`format: "jpeg"`, `quality: 65`, `maxWidth: 1280`, `everyNthFrame: 1`) when `viewerCount > 0` for the currently selected `pageId`.
   - Responds to every `Page.screencastFrame` with `Page.screencastFrameAck({ sessionId })` and broadcasts `{ type: "projector_frame", pageId, url, title, data, timestamp }` to subscribed viewers.
   - Immediately calls `Page.stopScreencast` + `cdp.detach()` when `viewerCount` drops to `0`, the user switches pages, or the page closes.
   - All CDP operations are wrapped in `try/catch` so a viewer error never interrupts `BrowserTool` or `GmailBrowserClient`.
3. **Activity & Workspace Changes Feed**
   - `bindSession(session)` subscribes to `AgentSession` events (`agent_start`, `agent_end`, `message_update`, `tool_execution_start`, `tool_execution_end`) and appends entries to a bounded ring buffer (max 200 items).
   - Tool arguments for `vault` (`request_login`, `request_secret`, `run_with_secrets`) are redacted before buffering/broadcasting.
   - After file-mutating tools (`edit`, `write`, `bash`), runs `git status --short` and per-file `git diff` (capped at 64 KB per file) and broadcasts `{ type: "projector_changes", files }` to connected viewers.
4. **Read-Only Default + Optional Take Control**
   - `controlEnabled` defaults to `false` (read-only).
   - Viewer `input_event` messages are ignored unless `controlEnabled === true`. When enabled, mouse (`click`, `move`, `wheel`) and keyboard (`down`, `up`, `char`) events dispatch to the active Puppeteer `Page`.

### 2. `WebHubServer` & Projector UI (`packages/coding-agent/src/hub/web-hub-server.ts`, `packages/coding-agent/src/hub/projector-ui.ts`)
- Bind `127.0.0.1:8765` with automatic ephemeral port fallback (`port: 0`) if `8765` is already in use by another Aery instance.
- Add `GET /projector` serving self-contained HTML/CSS/JS from `projector-ui.ts` (and add a navigation link from the existing `/` Hub page).
- Handle `/ws` client messages:
  - `subscribe_projector`: sends initial `projector_pages`, `projector_activity`, `projector_changes`, and starts CDP screencast if a page is active.
  - `select_page`: switches the active screencast target.
  - `set_control_mode`: toggles `Read-Only` vs `Take Control`.
  - `input_event`: forwards input only when `controlEnabled === true`.
  - `refresh_diff`: triggers an immediate `git status` + `git diff` refresh.
- UI layout:
  - **Left/Center**: Live JPEG browser viewport, page selector dropdown, read-only URL bar, and `Read-Only` / `Take Control` toggle pill.
  - **Right**: Tabbed panel with **Activity** (live tool execution & agent status timeline) and **Changes** (added/modified/deleted files + unified diff viewer).

### 3. `/browsercast` Slash Command (`packages/coding-agent/src/slash-commands/handlers/browsercast.ts`)
- `/browsercast` or `/browsercast start`: Starts `WebHubServer` if not running, prints `http://127.0.0.1:<port>/projector`, and opens it in the user's desktop browser.
- `/browsercast status`: Shows server URL, connected viewer count, and registered browser pages.
- `/browsercast stop`: Stops the projector screencast and shuts down `WebHubServer` if started for browsercast.

## Testing Strategy
- Unit tests for `ProjectorBridge`:
  - Lazy CDP attach/start when viewer count transitions `0 -> 1`, and stop/detach on `1 -> 0` or page close.
  - `Page.screencastFrameAck` invocation on frames.
  - `input_event` ignored in read-only mode and forwarded when `Take Control` is enabled.
  - Activity ring buffer cap (200) and Vault argument redaction.
- Integration tests for `WebHubServer`:
  - `GET /projector` returns HTTP 200 HTML.
  - `/ws` `subscribe_projector` receives `projector_pages`, `projector_activity`, and `projector_changes`.
  - Port fallback succeeds when `8765` is already bound.
