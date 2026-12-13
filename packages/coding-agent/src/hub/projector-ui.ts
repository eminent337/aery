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
<link rel="icon" href="data:," />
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
  .session-bar {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.35rem 0.75rem 0 0.75rem;
    background: #0b1120;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    min-height: 36px;
  }
  .session-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.35rem 0.75rem;
    border: 1px solid var(--border);
    border-bottom: none;
    border-radius: 6px 6px 0 0;
    background: var(--panel-alt);
    color: var(--muted);
    font-size: 0.8rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .session-tab:hover { color: var(--text); }
  .session-tab.active {
    background: var(--panel);
    color: var(--text);
    border-color: var(--accent);
  }
  .session-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--muted);
  }
  .session-tab.active .session-dot { background: var(--ok); }
  .session-cwd {
    font-family: ui-monospace, monospace;
    font-size: 0.7rem;
    color: var(--muted);
    font-weight: 400;
  }
  .page-tab-bar {
    display: flex;
    align-items: flex-end;
    gap: 0.25rem;
    padding: 0.35rem 0.75rem 0 0.75rem;
    background: #0f172a;
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
    min-height: 36px;
  }
  .page-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    max-width: 240px;
    padding: 0.32rem 0.45rem 0.32rem 0.7rem;
    border: 1px solid var(--border);
    border-bottom: none;
    border-radius: 7px 7px 0 0;
    background: var(--panel-alt);
    color: var(--muted);
    font-size: 0.8rem;
    font-weight: 500;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
  }
  .page-tab:hover { color: var(--text); background: #1a2740; }
  .page-tab.active {
    background: var(--panel);
    color: var(--text);
    border-color: var(--accent);
    font-weight: 600;
  }
  .page-tab-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .page-tab-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    padding: 0;
    margin-left: 0.1rem;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 0.9rem;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
  }
  .page-tab-close:hover {
    background: rgba(248, 113, 113, 0.2);
    color: var(--err);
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
  #screen {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: none;
    outline: none;
  }
  #screen.interactive { cursor: pointer; border-color: var(--warn); }
  .agent-pill {
    position: absolute;
    top: 10px;
    left: 10px;
    z-index: 20;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.3rem 0.65rem;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.85);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 0.76rem;
    font-weight: 600;
    backdrop-filter: blur(6px);
    pointer-events: none;
  }
  .agent-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--muted);
  }
  .agent-pill.state-idle .agent-dot { background: var(--muted); }
  .agent-pill.state-done .agent-dot { background: var(--ok); }
  .agent-pill.state-thinking .agent-dot { background: #a78bfa; }
  .agent-pill.state-browsing .agent-dot,
  .agent-pill.state-loading .agent-dot { background: var(--accent); }
  .agent-pill.state-clicking .agent-dot,
  .agent-pill.state-typing .agent-dot,
  .agent-pill.state-scrolling .agent-dot { background: var(--warn); }
  .agent-cursor {
    position: absolute;
    top: 0;
    left: 0;
    z-index: 21;
    pointer-events: none;
    display: none;
    transition: transform 0.14s ease-out;
  }
  .agent-cursor-ring {
    position: absolute;
    top: -10px;
    left: -10px;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    border: 2px solid var(--warn);
    opacity: 0;
    pointer-events: none;
  }
  .agent-cursor.clicking .agent-cursor-ring {
    animation: agent-click-pulse 0.55s ease-out;
  }
  @keyframes agent-click-pulse {
    0% { transform: scale(0.4); opacity: 0.95; }
    100% { transform: scale(1.7); opacity: 0; }
  }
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
  .pill.inspect { background: #1e293b; color: #38bdf8; border-color: #38bdf8; }
  .inspect-box {
    position: absolute;
    z-index: 20;
    pointer-events: none;
    border: 2px solid #38bdf8;
    background: rgba(56, 189, 248, 0.15);
    display: none;
  }
  .inspect-card {
    margin: 0.5rem 0;
    border: 1px solid #38bdf8;
    border-radius: 6px;
    background: var(--panel-alt);
    padding: 0.55rem 0.65rem;
    font-size: 0.78rem;
  }
  .inspect-card pre {
    margin: 0.35rem 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 0.72rem;
    color: var(--text);
  }
  @media (max-width: 960px) {
    main { grid-template-columns: 1fr; grid-template-rows: 1fr 1fr; }
    aside { border-left: none; border-top: 1px solid var(--border); }
  }
</style>
</head>
<body>
<nav id="session-bar" class="session-bar" aria-label="Aery Sessions">
  <span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">Connecting sessions...</span>
</nav>
<div id="page-tab-bar" class="page-tab-bar" role="tablist" aria-label="Open Browser Tabs">
  <span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">No active browser tabs</span>
</div>
<header>
  <span class="brand">Aery Browsercast Projector</span>
  <div id="url-bar" class="url-bar">about:blank</div>
  <button id="inspect-btn" class="pill" title="Click elements on the projected page to inspect selector, styles, and context">Inspect Element</button>
  <button id="control-btn" class="pill readonly" title="Read-only by default so scrolling never affects the agent">Read-Only</button>
  <span id="conn-badge" style="font-size:0.75rem;color:var(--muted);">Connecting...</span>
  <a href="/" style="color: var(--muted); font-size: 0.8rem; text-decoration: none;">Hub</a>
</header>
<main id="layout">
  <section id="stage" class="stage">
    <div id="agent-status-pill" class="agent-pill state-idle"><span class="agent-dot"></span><span id="agent-status-text">Idle</span></div>
    <div id="inspect-box" class="inspect-box" aria-hidden="true"></div>
    <div id="agent-cursor" class="agent-cursor" aria-hidden="true">
      <div class="agent-cursor-ring"></div>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="#38bdf8" stroke="#0f172a" stroke-width="1.8">
        <path d="M4 3l15 9-6.5 1.8L10 20.5z" />
      </svg>
    </div>
    <img id="screen" tabindex="0" draggable="false" alt="Agent Viewport" />
    <div id="empty-screen">Waiting for Aery to open a browser page or headless desktop app (Browser, Gmail, LinkedIn, WhatsApp, or Xvfb Desktop).<br />Activity and workspace file changes still update live on the right.</div>
  </section>
  <aside id="sidebar">
    <div class="tabs">
      <button class="tab active" data-tab="activity">Activity</button>
      <button class="tab" data-tab="changes">Changes</button>
      <button id="collapse-btn" class="collapse-btn" title="Collapse or expand Activity & Changes">&raquo;</button>
    </div>
    <div id="collapse-strip" class="collapse-strip" title="Click to expand Activity & Changes">Activity &amp; Changes</div>
    <div id="panel-activity" class="panel active">
      <div id="inspect-card-slot"></div>
      <div id="activity-list"></div>
    </div>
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
  let hubWs = null;
  let sessionWs = null;
  let sessionConnGen = 0;
  let sessions = [];
  let activeSessionId = new URLSearchParams(location.search).get('session') || '';
  const sessionBar = document.getElementById('session-bar');
  const pageTabBar = document.getElementById('page-tab-bar');
  const screen = document.getElementById('screen');
  const emptyScreen = document.getElementById('empty-screen');
  const urlBar = document.getElementById('url-bar');
  const controlBtn = document.getElementById('control-btn');
  const inspectBtn = document.getElementById('inspect-btn');
  const inspectBoxEl = document.getElementById('inspect-box');
  const inspectCardSlot = document.getElementById('inspect-card-slot');
  const connBadge = document.getElementById('conn-badge');
  const activityEl = document.getElementById('activity-list');
  const changesEl = document.getElementById('changes-list');
  const layoutEl = document.getElementById('layout');
  const stageEl = document.getElementById('stage');
  const agentStatusPill = document.getElementById('agent-status-pill');
  const agentStatusText = document.getElementById('agent-status-text');
  const agentCursorEl = document.getElementById('agent-cursor');
  const sidebarEl = document.getElementById('sidebar');
  const collapseBtn = document.getElementById('collapse-btn');
  const collapseStrip = document.getElementById('collapse-strip');
  let controlEnabled = false;
  let inspectMode = false;
  let lastAnnotation = '';
  let sidebarCollapsed = false;

  function toggleSidebar() {
    sidebarCollapsed = !sidebarCollapsed;
    layoutEl.classList.toggle('sidebar-collapsed', sidebarCollapsed);
    sidebarEl.classList.toggle('collapsed', sidebarCollapsed);
    collapseBtn.innerHTML = sidebarCollapsed ? '&laquo;' : '&raquo;';
  }
  collapseBtn.addEventListener('click', toggleSidebar);
  collapseStrip.addEventListener('click', toggleSidebar);

  function send(msg) {
    if (sessionWs && sessionWs.readyState === WebSocket.OPEN) {
      sessionWs.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  function renderSessionTabs() {
    if (!sessions.length) {
      sessionBar.innerHTML = '<span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">Waiting for Aery sessions...</span>';
      return;
    }
    sessionBar.innerHTML = sessions.map(s => {
      const isActive = s.id === activeSessionId;
      return '<button class="session-tab' + (isActive ? ' active' : '') + '" data-session-id="' + esc(s.id) + '" title="' + esc(s.cwd || s.label) + ' (PID ' + esc(s.pid) + ')">' +
        '<span class="session-dot"></span>' +
        '<span>' + esc(s.label || s.id) + '</span>' +
        '<span class="session-cwd">(' + esc(s.isPrimary ? 'primary' : ('#' + (s.pid || ''))) + ')</span>' +
      '</button>';
    }).join('');
    sessionBar.querySelectorAll('.session-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        const sid = btn.getAttribute('data-session-id');
        const target = sessions.find(s => s.id === sid);
        if (target && target.id !== activeSessionId) {
          selectSession(target);
        }
      });
    });
  }

  function handleSessionsPayload(payload) {
    const incoming = (payload && payload.sessions) || [];
    sessions = incoming;
    if (!sessions.length) {
      renderSessionTabs();
      return;
    }
    const existing = sessions.find(s => s.id === activeSessionId);
    const chosen = existing || sessions[0];
    const needsConnect = !sessionWs || !existing;
    activeSessionId = chosen.id;
    renderSessionTabs();
    if (needsConnect) {
      selectSession(chosen);
    }
  }

  function selectSession(session) {
    activeSessionId = session.id;
    renderSessionTabs();
    document.title = 'Aery Browsercast - ' + (session.label || session.id);
    try {
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.set('session', session.id);
      history.replaceState(null, '', nextUrl.toString());
    } catch {}

    sessionConnGen += 1;
    const myGen = sessionConnGen;
    if (sessionWs) {
      try { sessionWs.close(); } catch {}
      sessionWs = null;
    }
    applyControlUi(false);
    screen.style.display = 'none';
    screen.removeAttribute('src');
    emptyScreen.style.display = 'block';
    emptyScreen.textContent = 'Connecting to session ' + (session.label || session.id) + '...';
    pageTabBar.innerHTML = '<span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">Connecting...</span>';
    urlBar.textContent = 'about:blank';
    activityEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">Loading session activity...</div>';
    changesEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">Loading workspace diffs...</div>';

    const targetWsUrl = session.wsUrl || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    connectSessionWs(targetWsUrl, myGen);
  }

  function connectSessionWs(wsUrl, gen) {
    if (gen !== sessionConnGen) return;
    connBadge.textContent = 'Connecting...';
    connBadge.style.color = 'var(--warn)';
    const sock = new WebSocket(wsUrl);
    sessionWs = sock;
    sock.addEventListener('open', () => {
      if (gen !== sessionConnGen) { try { sock.close(); } catch {} return; }
      connBadge.textContent = 'Live';
      connBadge.style.color = 'var(--ok)';
      send({ type: 'subscribe_projector' });
    });
    sock.addEventListener('close', () => {
      if (gen !== sessionConnGen) return;
      connBadge.textContent = 'Reconnecting...';
      connBadge.style.color = 'var(--warn)';
      setTimeout(() => connectSessionWs(wsUrl, gen), 1500);
    });
    sock.addEventListener('message', ev => {
      if (gen !== sessionConnGen) return;
      const msg = JSON.parse(ev.data);
      if (msg.type === 'projector_pages') renderPages(msg.payload || {});
      else if (msg.type === 'projector_frame' && msg.payload && msg.payload.data) {
        screen.src = 'data:image/jpeg;base64,' + msg.payload.data;
        screen.style.display = 'block';
        emptyScreen.style.display = 'none';
        if (msg.payload.url) urlBar.textContent = msg.payload.url;
      } else if (msg.type === 'projector_activity') renderActivity((msg.payload && msg.payload.items) || []);
      else if (msg.type === 'projector_changes') renderChanges(msg.payload || {});
      else if (msg.type === 'projector_cursor') renderAgentCursor(msg.payload || {});
      else if (msg.type === 'projector_element_selected') renderInspectedElement(msg.payload || {});
    });
  }

  function renderInspectedElement(payload) {
    const el = payload && payload.element;
    const annotation = (payload && payload.annotation) || '';
    lastAnnotation = annotation;
    if (el && el.rect && inspectBoxEl && screen.naturalWidth > 0) {
      const stageRect = stageEl.getBoundingClientRect();
      const imgRect = screen.getBoundingClientRect();
      const sx = imgRect.width / (screen.naturalWidth || imgRect.width);
      const sy = imgRect.height / (screen.naturalHeight || imgRect.height);
      inspectBoxEl.style.left = Math.round((imgRect.left - stageRect.left) + el.rect.x * sx) + 'px';
      inspectBoxEl.style.top = Math.round((imgRect.top - stageRect.top) + el.rect.y * sy) + 'px';
      inspectBoxEl.style.width = Math.max(4, Math.round(el.rect.width * sx)) + 'px';
      inspectBoxEl.style.height = Math.max(4, Math.round(el.rect.height * sy)) + 'px';
      inspectBoxEl.style.display = 'block';
    }
    if (inspectCardSlot && annotation) {
      inspectCardSlot.innerHTML =
        '<div class="inspect-card">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;">' +
            '<strong>Selected DOM Element</strong>' +
            '<button id="copy-annotation-btn" class="pill">Copy Context</button>' +
          '</div>' +
          '<pre>' + esc(annotation) + '</pre>' +
        '</div>';
      const copyBtn = document.getElementById('copy-annotation-btn');
      if (copyBtn) {
        copyBtn.addEventListener('click', () => {
          try { navigator.clipboard.writeText(lastAnnotation); copyBtn.textContent = 'Copied!'; } catch {}
        });
      }
    }
  }

  function renderAgentCursor(cursor) {
    if (!agentStatusPill || !agentStatusText || !agentCursorEl) return;
    const state = String((cursor && cursor.state) || 'idle');
    const prettyState = state.charAt(0).toUpperCase() + state.slice(1);
    const label = cursor && cursor.label ? String(cursor.label) : '';
    agentStatusPill.className = 'agent-pill state-' + state;
    agentStatusText.textContent = label && label.toLowerCase() !== state ? (prettyState + ' - ' + label) : prettyState;

    const hasCoords = cursor && typeof cursor.x === 'number' && typeof cursor.y === 'number' && isFinite(cursor.x) && isFinite(cursor.y);
    if (!hasCoords || state === 'idle' || state === 'done') {
      agentCursorEl.style.display = 'none';
      agentCursorEl.classList.remove('clicking');
      return;
    }

    const refEl = (screen && screen.style.display !== 'none' && screen.clientWidth > 0) ? screen : stageEl;
    const stageRect = stageEl.getBoundingClientRect();
    const refRect = refEl.getBoundingClientRect();
    const normX = (cursor.x >= 0 && cursor.x <= 1) ? cursor.x : (cursor.x / (cursor.viewportWidth || refRect.width || 1280));
    const normY = (cursor.y >= 0 && cursor.y <= 1) ? cursor.y : (cursor.y / (cursor.viewportHeight || refRect.height || 720));
    const px = Math.max(0, Math.min(stageRect.width - 12, (refRect.left - stageRect.left) + normX * refRect.width));
    const py = Math.max(0, Math.min(stageRect.height - 12, (refRect.top - stageRect.top) + normY * refRect.height));

    agentCursorEl.style.display = 'block';
    agentCursorEl.style.transform = 'translate(' + Math.round(px) + 'px, ' + Math.round(py) + 'px)';
    agentCursorEl.classList.remove('clicking');
    if (state === 'clicking') {
      void agentCursorEl.offsetWidth;
      agentCursorEl.classList.add('clicking');
    }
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
      pageTabBar.innerHTML = '<span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">No active browser tabs</span>';
      screen.style.display = 'none';
      emptyScreen.style.display = 'block';
      emptyScreen.innerHTML = 'Waiting for Aery to open a browser page or headless desktop app (Browser, Gmail, LinkedIn, WhatsApp, or Xvfb Desktop).<br />Activity and workspace file changes still update live on the right.';
      urlBar.textContent = 'about:blank';
      return;
    }
    pageTabBar.innerHTML = pages.map(p => {
      const isActive = p.id === state.selectedPageId;
      const tabLabel = p.title && p.title !== p.label ? (p.label + ' - ' + p.title) : (p.label || p.id);
      const tooltip = p.url ? (tabLabel + ' (' + p.url + ')') : tabLabel;
      return '<div class="page-tab' + (isActive ? ' active' : '') + '" role="tab" aria-selected="' + (isActive ? 'true' : 'false') + '" data-page-id="' + esc(p.id) + '" title="' + esc(tooltip) + '">' +
        '<span class="page-tab-title">' + esc(tabLabel) + '</span>' +
        '<button type="button" class="page-tab-close" data-close-page-id="' + esc(p.id) + '" aria-label="Close tab ' + esc(p.label || p.id) + '" title="Close tab">&times;</button>' +
      '</div>';
    }).join('');
    pageTabBar.querySelectorAll('.page-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        const pid = tab.getAttribute('data-page-id');
        if (pid && pid !== state.selectedPageId) {
          send({ type: 'select_page', pageId: pid });
        }
      });
      tab.addEventListener('auxclick', e => {
        if (e.button === 1) {
          e.preventDefault();
          const pid = tab.getAttribute('data-page-id');
          if (pid) send({ type: 'close_page', pageId: pid });
        }
      });
    });
    pageTabBar.querySelectorAll('.page-tab-close').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const pid = btn.getAttribute('data-close-page-id');
        if (pid) send({ type: 'close_page', pageId: pid });
      });
    });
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

  function connectHubWs() {
    hubWs = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    hubWs.addEventListener('open', () => {
      if (hubWs && hubWs.readyState === WebSocket.OPEN) {
        hubWs.send(JSON.stringify({ type: 'subscribe_projector_hub' }));
      }
    });
    hubWs.addEventListener('close', () => {
      setTimeout(connectHubWs, 1500);
    });
    hubWs.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'projector_sessions') {
        handleSessionsPayload(msg.payload || {});
      }
    });
  }
  connectHubWs();

  controlBtn.addEventListener('click', () => {
    const next = !controlEnabled;
    if (send({ type: 'set_control_mode', enabled: next })) {
      applyControlUi(next);
    }
  });
  inspectBtn.addEventListener('click', () => {
    inspectMode = !inspectMode;
    inspectBtn.className = 'pill' + (inspectMode ? ' inspect' : '');
    inspectBtn.textContent = inspectMode ? 'Inspect: ON' : 'Inspect Element';
    if (!inspectMode && inspectBoxEl) inspectBoxEl.style.display = 'none';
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
  function mouseButtonOf(e) {
    return e.button === 2 ? 3 : e.button === 1 ? 2 : 1;
  }
  screen.addEventListener('contextmenu', e => {
    if (controlEnabled) e.preventDefault();
  });
  screen.addEventListener('mousedown', e => {
    if (inspectMode) {
      const pt = mapCoords(e);
      if (pt) {
        send({ type: 'inspect_element', x: pt.x, y: pt.y });
      }
      return;
    }
    if (!controlEnabled) return;
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mousedown', x: pt.x, y: pt.y, button: mouseButtonOf(e) } });
    screen.focus();
  });
  screen.addEventListener('mouseup', e => {
    if (inspectMode || !controlEnabled) return;
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mouseup', x: pt.x, y: pt.y, button: mouseButtonOf(e) } });
  });
  screen.addEventListener('mousemove', e => {
    if (!controlEnabled) return;
    const now = Date.now();
    if (now - lastMoveAt < 16) return;
    lastMoveAt = now;
    const pt = mapCoords(e);
    if (pt) send({ type: 'input_event', event: { kind: 'move', x: pt.x, y: pt.y } });
  });
  screen.addEventListener('wheel', e => {
    if (!controlEnabled) return;
    e.preventDefault();
    const now = Date.now();
    if (now - lastWheelAt < 20) return;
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
