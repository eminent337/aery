/**
 * Self-contained HTML/CSS/JS UI for the Aery Browsercast Projector (/projector).
 */
export function renderProjectorHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Aery Browsercast Projector</title>
<style>
  :root {
    --bg: #0f172a;
    --panel: #1e293b;
    --panel-alt: #162033;
    --border: #334155;
    --text: #f8fafc;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #f87171;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
    height: 100vh;
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.7rem 1rem;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .brand { font-weight: 700; font-size: 0.95rem; white-space: nowrap; }
  select, button {
    background: var(--panel-alt);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.35rem 0.6rem;
    font-size: 0.85rem;
    cursor: pointer;
  }
  .url-bar {
    flex: 1;
    min-width: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.35rem 0.65rem;
    color: var(--muted);
    font-family: ui-monospace, monospace;
    font-size: 0.8rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pill { font-weight: 600; }
  .pill.readonly { border-color: var(--ok); color: var(--ok); }
  .pill.control { border-color: var(--warn); color: var(--warn); background: rgba(251, 191, 36, 0.12); }
  main {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1fr 420px;
  }
  main.sidebar-collapsed {
    grid-template-columns: 1fr 34px;
  }
  .stage {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #020617;
    overflow: hidden;
    padding: 0;
  }
  .stage:fullscreen {
    width: 100vw;
    height: 100vh;
    background: #020617;
  }
  #screen {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: none;
    outline: none;
  }
  #screen.interactive { cursor: pointer; border-color: var(--warn); }
  #empty-screen {
    color: var(--muted);
    text-align: center;
    max-width: 420px;
    line-height: 1.5;
    font-size: 0.9rem;
  }
  aside {
    display: flex;
    flex-direction: column;
    min-height: 0;
    border-left: 1px solid var(--border);
    background: var(--panel);
  }
  aside.collapsed .tab,
  aside.collapsed .panel {
    display: none !important;
  }
  aside.collapsed .tabs {
    justify-content: center;
  }
  aside.collapsed .collapse-btn {
    border-left: none;
    width: 100%;
    padding: 0.65rem 0;
  }
  .collapse-strip {
    display: none;
    flex: 1;
    align-items: center;
    justify-content: center;
    writing-mode: vertical-rl;
    text-orientation: mixed;
    color: var(--muted);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
    user-select: none;
  }
  .collapse-strip:hover {
    color: var(--accent);
    background: var(--panel-alt);
  }
  aside.collapsed .collapse-strip {
    display: flex;
  }
  .tabs {
    display: flex;
    border-bottom: 1px solid var(--border);
  }
  .collapse-btn {
    border: none;
    border-left: 1px solid var(--border);
    border-radius: 0;
    padding: 0 0.7rem;
    background: transparent;
    color: var(--muted);
    font-weight: 700;
  }
  .collapse-btn:hover { color: var(--accent); background: var(--panel-alt); }
  .tab {
    flex: 1;
    border: none;
    border-radius: 0;
    padding: 0.65rem;
    background: transparent;
    color: var(--muted);
    font-weight: 600;
  }
  .tab.active {
    color: var(--accent);
    border-bottom: 2px solid var(--accent);
    background: var(--panel-alt);
  }
  .panel {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 0.75rem;
    display: none;
  }
  .panel.active { display: block; }
  .activity-item {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.5rem 0.65rem;
    margin-bottom: 0.5rem;
    background: var(--panel-alt);
    font-size: 0.82rem;
  }
  .activity-head { display: flex; justify-content: space-between; gap: 0.5rem; font-weight: 600; }
  .status-running { color: var(--accent); }
  .status-done { color: var(--ok); }
  .status-error { color: var(--err); }
  .activity-detail {
    margin-top: 0.3rem;
    color: var(--muted);
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    word-break: break-word;
  }
  .change-card {
    border: 1px solid var(--border);
    border-radius: 6px;
    margin-bottom: 0.65rem;
    overflow: hidden;
    background: var(--panel-alt);
  }
  .change-head {
    display: flex;
    justify-content: space-between;
    padding: 0.45rem 0.65rem;
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
    background: rgba(15, 23, 42, 0.55);
    border-bottom: 1px solid var(--border);
  }
  pre.diff {
    margin: 0;
    padding: 0.5rem 0.65rem;
    font-size: 0.74rem;
    overflow-x: auto;
    line-height: 1.4;
    white-space: pre;
  }
  .diff-add { color: #4ade80; }
  .diff-del { color: #f87171; }
  .diff-hunk { color: #38bdf8; }
  @media (max-width: 960px) {
    main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
    aside { border-left: none; border-top: 1px solid var(--border); }
  }
</style>
</head>
<body>
<header>
  <span class="brand">Aery Browsercast Projector</span>
  <select id="page-select"><option value="">No active browser pages</option></select>
  <div id="url-bar" class="url-bar">about:blank</div>
  <button id="control-btn" class="pill readonly" title="Read-only by default so scrolling never affects the agent">Read-Only</button>
  <button id="fullscreen-btn" title="Toggle fullscreen browser viewport">Fullscreen</button>
  <span id="conn-badge" style="font-size:0.75rem;color:var(--muted);">Connecting...</span>
  <a href="/" style="color: var(--muted); font-size: 0.8rem; text-decoration: none;">Hub</a>
</header>
<main id="layout">
  <section id="stage" class="stage">
    <img id="screen" tabindex="0" draggable="false" alt="Agent Browser Viewport" />
    <div id="empty-screen">Waiting for Aery to open a browser page (Gmail or Browser tool).<br />Activity and workspace file changes still update live on the right.</div>
  </section>
  <aside id="sidebar">
    <div class="tabs">
      <button class="tab active" data-tab="activity">Activity</button>
      <button class="tab" data-tab="changes">Changes</button>
      <button id="collapse-btn" class="collapse-btn" title="Collapse or expand Activity & Changes">&raquo;</button>
    </div>
    <div id="collapse-strip" class="collapse-strip" title="Click to expand Activity & Changes">Activity &amp; Changes</div>
    <div id="panel-activity" class="panel active"></div>
    <div id="panel-changes" class="panel">
      <div style="margin-bottom: 0.5rem; display: flex; justify-content: flex-end;">
        <button id="refresh-diff-btn">Refresh Diffs</button>
      </div>
      <div id="changes-list"></div>
    </div>
  </aside>
</main>
<script>
(() => {
  let ws = null;
  const screen = document.getElementById('screen');
  const emptyScreen = document.getElementById('empty-screen');
  const pageSelect = document.getElementById('page-select');
  const urlBar = document.getElementById('url-bar');
  const controlBtn = document.getElementById('control-btn');
  const connBadge = document.getElementById('conn-badge');
  const activityEl = document.getElementById('panel-activity');
  const changesEl = document.getElementById('changes-list');
  const layoutEl = document.getElementById('layout');
  const stageEl = document.getElementById('stage');
  const sidebarEl = document.getElementById('sidebar');
  const fullscreenBtn = document.getElementById('fullscreen-btn');
  const collapseBtn = document.getElementById('collapse-btn');
  const collapseStrip = document.getElementById('collapse-strip');
  let controlEnabled = false;
  let sidebarCollapsed = false;

  fullscreenBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stageEl.requestFullscreen();
    } catch {}
  });
  document.addEventListener('fullscreenchange', () => {
    fullscreenBtn.textContent = document.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
  });

  function toggleSidebar() {
    sidebarCollapsed = !sidebarCollapsed;
    layoutEl.classList.toggle('sidebar-collapsed', sidebarCollapsed);
    sidebarEl.classList.toggle('collapsed', sidebarCollapsed);
    collapseBtn.innerHTML = sidebarCollapsed ? '&laquo;' : '&raquo;';
  }
  collapseBtn.addEventListener('click', toggleSidebar);
  collapseStrip.addEventListener('click', toggleSidebar);

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  function applyControlUi(enabled) {
    controlEnabled = Boolean(enabled);
    controlBtn.textContent = controlEnabled ? 'Take Control: ON' : 'Read-Only';
    controlBtn.className = 'pill ' + (controlEnabled ? 'control' : 'readonly');
    screen.className = controlEnabled ? 'interactive' : '';
    if (controlEnabled) {
      controlBtn.blur();
      screen.focus();
    }
  }

  function esc(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderPages(state) {
    const pages = state.pages || [];
    applyControlUi(state.controlEnabled);
    if (!pages.length) {
      pageSelect.innerHTML = '<option value="">No active browser pages</option>';
      screen.style.display = 'none';
      emptyScreen.style.display = 'block';
      urlBar.textContent = 'about:blank';
      return;
    }
    pageSelect.innerHTML = pages.map(p =>
      '<option value="' + esc(p.id) + '"' + (p.id === state.selectedPageId ? ' selected' : '') + '>' + esc(p.label || p.id) + '</option>'
    ).join('');
    const active = pages.find(p => p.id === state.selectedPageId) || pages[0];
    if (active && active.url) urlBar.textContent = active.url;
    if (screen.style.display === 'none') {
      emptyScreen.textContent = 'Connected to ' + (active ? (active.label || active.id) : 'page') + ' - waiting for frame...';
    }
  }

  function renderActivity(items) {
    if (!items || !items.length) {
      activityEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">No agent activity yet.</div>';
      return;
    }
    activityEl.innerHTML = items.slice().reverse().map(item =>
      '<div class="activity-item">' +
        '<div class="activity-head"><span>' + esc(item.title) + '</span><span class="status-' + esc(item.status) + '">' + esc(item.status) + '</span></div>' +
        (item.detail ? '<div class="activity-detail">' + esc(item.detail) + '</div>' : '') +
      '</div>'
    ).join('');
  }

  function renderDiffHtml(diff) {
    return esc(diff).split('\\n').map(line => {
      if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="diff-add">' + line + '</span>';
      if (line.startsWith('-') && !line.startsWith('---')) return '<span class="diff-del">' + line + '</span>';
      if (line.startsWith('@@')) return '<span class="diff-hunk">' + line + '</span>';
      return line;
    }).join('\\n');
  }

  function renderChanges(payload) {
    const files = (payload && payload.files) || [];
    if (!files.length) {
      changesEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">Working tree clean.</div>';
      return;
    }
    changesEl.innerHTML = files.map(f =>
      '<div class="change-card">' +
        '<div class="change-head"><span>' + esc(f.path) + '</span><span>' + esc(f.status) + '</span></div>' +
        (f.diff ? '<pre class="diff">' + renderDiffHtml(f.diff) + '</pre>' : '') +
      '</div>'
    ).join('');
  }

  function connectWs() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.addEventListener('open', () => {
      connBadge.textContent = 'Live';
      connBadge.style.color = 'var(--ok)';
      send({ type: 'subscribe_projector' });
    });
    ws.addEventListener('close', () => {
      connBadge.textContent = 'Reconnecting...';
      connBadge.style.color = 'var(--warn)';
      setTimeout(connectWs, 1500);
    });
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'projector_pages') renderPages(msg.payload || {});
      else if (msg.type === 'projector_frame' && msg.payload && msg.payload.data) {
        screen.src = 'data:image/jpeg;base64,' + msg.payload.data;
        screen.style.display = 'block';
        emptyScreen.style.display = 'none';
        if (msg.payload.url) urlBar.textContent = msg.payload.url;
      } else if (msg.type === 'projector_activity') renderActivity((msg.payload && msg.payload.items) || []);
      else if (msg.type === 'projector_changes') renderChanges(msg.payload || {});
    });
  }
  connectWs();

  pageSelect.addEventListener('change', () => {
    if (pageSelect.value) send({ type: 'select_page', pageId: pageSelect.value });
  });
  controlBtn.addEventListener('click', () => {
    const next = !controlEnabled;
    if (send({ type: 'set_control_mode', enabled: next })) {
      applyControlUi(next);
    }
  });
  document.getElementById('refresh-diff-btn').addEventListener('click', () => send({ type: 'refresh_diff' }));

  document.querySelectorAll('.tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('panel-' + btn.dataset.tab).classList.add('active');
    });
  });

  function mapCoords(e) {
    const r = screen.getBoundingClientRect();
    const nw = screen.naturalWidth || r.width;
    const nh = screen.naturalHeight || r.height;
    const scale = Math.min(r.width / nw, r.height / nh);
    const drawW = nw * scale;
    const drawH = nh * scale;
    const offX = (r.width - drawW) / 2;
    const offY = (r.height - drawH) / 2;
    const relX = e.clientX - r.left - offX;
    const relY = e.clientY - r.top - offY;
    if (relX < 0 || relY < 0 || relX > drawW || relY > drawH) return null;
    return {
      x: Math.round((relX / drawW) * nw),
      y: Math.round((relY / drawH) * nh),
    };
  }

  let lastMoveAt = 0;
  let lastWheelAt = 0;
  screen.addEventListener('mousedown', e => {
    if (!controlEnabled) return;
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mousedown', x: pt.x, y: pt.y } });
    screen.focus();
  });
  screen.addEventListener('mouseup', e => {
    if (!controlEnabled) return;
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mouseup', x: pt.x, y: pt.y } });
  });
  screen.addEventListener('mousemove', e => {
    if (!controlEnabled) return;
    const now = Date.now();
    if (now - lastMoveAt < 50) return;
    lastMoveAt = now;
    const pt = mapCoords(e);
    if (pt) send({ type: 'input_event', event: { kind: 'move', x: pt.x, y: pt.y } });
  });
  screen.addEventListener('wheel', e => {
    if (!controlEnabled) return;
    e.preventDefault();
    const now = Date.now();
    if (now - lastWheelAt < 40) return;
    lastWheelAt = now;
    send({ type: 'input_event', event: { kind: 'wheel', deltaX: e.deltaX, deltaY: e.deltaY } });
  }, { passive: false });
  const MODIFIER_KEYS = ['Control', 'Alt', 'Meta', 'Shift', 'CapsLock', 'AltGraph'];
  function isLocalField(el) {
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');
  }
  // Keyboard goes to the agent browser whenever Take Control is ON (no need to keep the image focused).
  document.addEventListener('keydown', e => {
    if (!controlEnabled || isLocalField(document.activeElement)) return;
    if (MODIFIER_KEYS.includes(e.key)) return;
    const mods = [];
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.metaKey) mods.push('Meta');
    // Let Ctrl/Cmd+V fall through so the paste event below can forward clipboard text.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    e.preventDefault();
    if (e.key.length === 1 && mods.length === 0) {
      send({ type: 'input_event', event: { kind: 'key', text: e.key } });
    } else {
      if (e.shiftKey && e.key.length !== 1) mods.push('Shift');
      send({ type: 'input_event', event: { kind: 'key', key: e.key, modifiers: mods } });
    }
  });
  document.addEventListener('paste', e => {
    if (!controlEnabled || isLocalField(document.activeElement)) return;
    const text = e.clipboardData ? e.clipboardData.getData('text') : '';
    if (!text) return;
    e.preventDefault();
    send({ type: 'input_event', event: { kind: 'key', text } });
  });
})();
</script>
</body>
</html>`;
}
