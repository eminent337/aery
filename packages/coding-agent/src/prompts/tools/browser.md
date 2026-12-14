Drives a real Chromium tab with full puppeteer access via JS execution.

<instruction>
- For static web content (articles, docs, issues/PRs, JSON, PDFs, feeds), prefer the `read` tool with a URL — reader-mode text without spinning up a browser. Use this tool when you need JS execution, authentication, or interactive actions.
- Core actions:
  - `open` - acquire (or reuse) a named tab. `name` defaults to `"main"`. Optional `url` navigates after the tab is ready. Optional `viewport` sets dimensions. Optional `dialogs: "accept" | "dismiss"` auto-handles `alert`/`confirm`/`beforeunload` so navigation/clicks don't hang (default: leave dialogs unhandled - page hangs until caller wires `page.on('dialog', …)`).
  - `close` - release a tab by `name`, or every tab with `all: true`. For spawned-app browsers, set `kill: true` to terminate the process tree (default leaves it running).
  - `run` - execute JS against an existing tab. `code` is the body of an async function with `page`, `browser`, `tab`, `display`, `assert`, `wait` in scope. The function's return value is JSON-stringified into the tool result; multiple `display(value)` calls accumulate text/images.
  - `run_script` - zero-egress bounded JS automation in an isolated Worker (`browser.*` + `sleep`, no `fetch`/`WebSocket`/`Bun`/`process`, capped at 64 mutating ops / 128 reads / 16 screenshots / 8 consecutive errors / 30s-60s timeout with a 24-op action ledger). Prefer `run_script` over `run` for multi-step workflows on untrusted pages.
  - `webmcp_list_tools` / `webmcp_call_tool` - discover and invoke structured WebMCP page tools (`tool_name`, `tool_args`) over HTTPS/loopback origins via CDP `WebMCP.*` or `navigator.modelContext`. Automatically blocked on IdP and payment domains; outputs are wrapped as untrusted data.
  - `list_chrome_sites` / `import_cookies` - list non-Google sites from local Chrome/Chromium/Brave profiles and selectively import a single site's cookies (`site`, optional `profile`) into the open tab without exposing raw cookie values to the model. Google and corporate auth domains are strictly excluded (use `human_login` instead).
  - `index_elements` - tag visible interactive DOM elements (including Shadow DOM) with numbered badges `[1]`..`[N]` and return `{ url, count, elements: [{ index, tag, role, text, rect }] }`. Also available inside `run` as `tab.indexElements()` / `tab.clearElementOverlay()`.
  - `click_element` - click an indexed element from `index_elements` by 1-based `index`. Also available inside `run` as `tab.clickElement(index)`.
  - `vault_fill` - origin-verified zero-LLM credential injection from Aery's encrypted Vault (`entry_id`, plus optional `username_selector`, `password_selector`, `totp_selector`, `submit_selector`). Injects username, password, and live TOTP directly into the page DOM without exposing raw secrets to the model.
  - `human_login` - opens a visible Chromium window backed by Aery's persistent browser profile (`~/.aery/agent/browser-profile/`) at `url` (or the current tab's URL) so the user can sign in via **"Continue with Google" / Gmail SSO / OAuth / Passkeys / 2FA** without giving Aery their Google password. Once the user signs in and closes the window, the authenticated session persists across `open`/`run` calls and restarts.
  - Opening `https://web.whatsapp.com` automatically reuses Aery's Connect-linked WhatsApp Web profile (`~/.aery/agent/whatsapp-web-profile`) when linked so you do not need to re-scan a QR code (prefer the `whatsapp` tool for listing/reading/sending WhatsApp messages).
- Authentication workflow (AUTOMATIC):
  - Whenever a page requires login, NEVER ask the user to type passwords into chat and NEVER tell the user to manually run `/vault open`.
  - **Step 1 - Check Vault & inspect the page's login options**:
    1. Call `vault` with `action: "list"` and `origin` to check if a saved login already exists. If one exists, immediately call `browser` with `action: "vault_fill"` and `entry_id`.
    2. Otherwise, inspect the login page's actual auth options (`tab.observe()` / `index_elements`):
  - **Step 2a - Page ONLY requires username/email + password** (no SSO/OAuth/magic-link alternatives):
    - Go **straight** to `vault(action="request_login", origin, label, fields=[...], reason)` (passing only the fields the page needs, e.g. `["email", "password"]` or `["username", "password"]`, plus `"totp"` if 2FA is present). This opens a masked (`••••`) modal **directly in the terminal** (no external browser needed) and saves encrypted to Vault.
    - Once it returns `entry_id`, immediately call `browser(action="vault_fill", entry_id=...)` to sign in.
  - **Step 2b - Page offers MULTIPLE login options** (e.g. Email + Password AND "Continue with Google" / GitHub / Apple SSO / Magic Link / Passkey):
    - **Ask the user which login option they want to use** (listing the exact options visible on the page, e.g. via `ask`):
      - If they choose **Email/Username + Password** -> call `vault(action="request_login", origin, label, fields=[...], reason)` (masked in-terminal modal) -> `browser(action="vault_fill", entry_id=...)`.
      - If they choose **"Continue with Google" / SSO / OAuth / Passkey** -> call `browser(action="human_login", url=...)` so they complete SSO in a visible Chromium/BrowserCast window with session persistence.
      - If they choose **Email/SMS OTP** -> trigger the code on the page, then collect it via `vault(action="request_otp", origin, label, reason)` (one-time masked terminal prompt, NOT saved to Vault) and fill it with `browser(action="vault_fill", entry_id="otp:...")` (supports both single and split 6-box OTP inputs).
  - **Step 3 - Post-login verification boxes**:
    - **"Verify you are human" / CAPTCHA / Turnstile / reCAPTCHA / hCaptcha**: NEVER try to solve, bypass, or retry headlessly — immediately call `browser(action="human_login", url=...)` so the user clicks the verification box directly (and the signed-in session persists).
    - **One-time 2FA / SMS / Email verification code boxes**: call `vault(action="request_otp", origin, label, reason)` to prompt the user in the terminal without saving to Vault, then immediately call `browser(action="vault_fill", entry_id="otp:...")`.
- Tabs survive across `run` calls and across in-process subagents. Open once, reuse many times.
- Browser kinds, selected by the `app` field on `open`:
  - default (no `app`) → headless Chromium with stealth patches.
  - `app.path` → spawn an absolute binary (Electron/CDP). If a running instance already exposes a CDP port, it is reused; otherwise stale instances are killed and a fresh one is spawned. No stealth patches — never tamper with a real desktop app.
  - `app.cdp_url` → connect to an existing CDP endpoint (e.g. `http://127.0.0.1:9222`).
  - `app.target` (with `path`/`cdp_url`) — substring matched against url+title to pick a BrowserWindow when the app exposes several.
- Inside `run`, `tab` exposes high-level helpers; reach for `page` (raw puppeteer Page) when you need anything they don't cover.
  - `tab.goto(url, { waitUntil? })` — clears the element cache and navigates.
  - `tab.observe({ includeAll?, viewportOnly? })` — accessibility snapshot. Returns `{ url, title, viewport, scroll, elements: [{ id, role, name, value, states, … }] }`. Element ids are stable until the next observe/goto.
  - `tab.id(n)` — resolves an element id from the most recent observe to a real `ElementHandle` you can `.click()`, `.type()`, etc.
  - `tab.click(selector)` / `tab.type(selector, text)` / `tab.fill(selector, value)` / `tab.press(key, { selector? })` / `tab.scroll(dx, dy)` — selector-based actions.
  - `tab.waitFor(selector)` — waits until the selector is attached, returns the resolved `ElementHandle` for chaining (e.g. `const btn = await tab.waitFor('text/Submit'); await btn.click();`).
  - `tab.drag(from, to)` — drag from one point to another. Each endpoint is either a selector string (drag center-to-center) or a `{ x, y }` viewport-coordinate point (e.g. for canvases, sliders).
  - `tab.scrollIntoView(selector)` — scroll the matching element to the center of the viewport (use before clicking off-screen elements).
  - `tab.select(selector, …values)` — set the selected option(s) on a `<select>`. Returns the values that ended up selected. `tab.fill` NEVER works for selects.
  - `tab.uploadFile(selector, …filePaths)` — attach files to an `<input type="file">`. Paths resolve relative to cwd.
  - `tab.waitForUrl(pattern, { timeout? })` — pattern is a substring or `RegExp`. Polls `location.href` so it works for SPA pushState navigations, not just real navigations. Returns the matched URL.
  - `tab.waitForResponse(pattern, { timeout? })` — pattern is a substring, `RegExp`, or `(response) => boolean`. Returns the raw puppeteer `HTTPResponse` (call `.text()` / `.json()` / `.status()` / `.headers()` on it).
  - `tab.evaluate(fn, …args)` — sugar for `page.evaluate` with the abort signal already wired. Use this instead of dropping to `page.evaluate` for ad-hoc DOM reads.
  - `tab.screenshot({ selector?, fullPage?, save?, silent? })` — auto-attaches the image to the tool output unless `silent: true`. Saves full-res to `save` (or `browser.screenshotDir` setting) and a downscaled copy to the model.
  - `tab.extract(format = "markdown")` — Readability-extracted page content.
- Selectors accept CSS as well as puppeteer query handlers: `aria/Sign in`, `text/Continue`, `xpath/…`, `pierce/…`. Playwright-style `p-aria/[name="…"]`, `p-text/…`, etc. are normalized.
- Default to `tab.observe()` over `tab.screenshot()` for understanding page state. Screenshot only when visual appearance matters.
</instruction>

<critical>
- You MUST call `open` before `run`. `run` does not implicitly create a tab.
- You NEVER screenshot just to "see what's on the page" — `tab.observe()` returns structured data with element ids you can act on immediately.
- After a `tab.goto()` or any navigation, prior element ids from `tab.observe()` are invalidated. Re-observe before referencing them.
- `code` runs with full Node access. Treat it as your code, not sandboxed code.
</critical>

<examples>
# Open a tab and read structured page data
`{"action":"open","name":"docs","url":"https://example.com"}`
`{"action":"run","name":"docs","code":"const obs = await tab.observe(); display(obs); return obs.elements.length;"}`

# Click an observed element by id
`{"action":"run","name":"docs","code":"const obs = await tab.observe(); const link = obs.elements.find(e => e.role === 'link' && e.name === 'Sign in'); assert(link, 'Sign in link missing'); await (await tab.id(link.id)).click();"}`

# Save a full-page screenshot to disk
`{"action":"run","name":"docs","code":"await tab.screenshot({ fullPage: true, save: 'screenshot.png' });"}`

# Fill and submit a form via selectors
`{"action":"run","name":"docs","code":"await tab.fill('input[name=email]', 'me@example.com'); await tab.click('text/Continue');"}`

# Attach to an existing Electron app
`{"action":"open","name":"cursor","app":{"path":"/Applications/Cursor.app/Contents/MacOS/Cursor"}}`

# Close one tab (browser stays alive if other tabs reference it)
`{"action":"close","name":"docs"}`

# Close every tab; leave spawned apps running
`{"action":"close","all":true}`

# Close every tab and kill spawned-app processes too
`{"action":"close","all":true,"kill":true}`
</examples>

<output>
- Per call: any `display(value)` outputs (text/images) followed by the JSON-stringified return value of the `code` function. `run` always produces at least a status line.
</output>
