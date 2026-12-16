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
  .session-tab-close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 17px;
    height: 17px;
    padding: 0;
    margin-left: 0.15rem;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    font-size: 0.88rem;
    line-height: 1;
    cursor: pointer;
    flex-shrink: 0;
  }
  .session-tab-close:hover {
    background: rgba(248, 113, 113, 0.22);
    color: var(--err);
  }
  .session-restore-btn {
    margin-left: auto;
    padding: 0.2rem 0.55rem;
    font-size: 0.72rem;
    color: var(--accent);
    border-color: rgba(56, 189, 248, 0.4);
    background: rgba(56, 189, 248, 0.08);
    white-space: nowrap;
  }
  .session-restore-btn:hover { background: rgba(56, 189, 248, 0.18); }
  .win-controls {
    position: absolute;
    top: 8px;
    right: 10px;
    z-index: 25;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.2rem;
    border-radius: 7px;
    background: rgba(15, 23, 42, 0.82);
    border: 1px solid var(--border);
    backdrop-filter: blur(6px);
  }
  .win-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--muted);
    font-size: 0.85rem;
    line-height: 1;
    cursor: pointer;
  }
  .win-btn:hover { background: var(--panel-alt); color: var(--text); }
  .win-btn.win-close:hover { background: rgba(248, 113, 113, 0.22); color: var(--err); }
  body.maximized-viewport #session-bar,
  body.maximized-viewport header,
  body.maximized-viewport aside { display: none !important; }
  body.maximized-viewport main { grid-template-columns: 1fr !important; grid-template-rows: 1fr !important; }
  #split-grid {
    display: none;
    width: 100%;
    height: 100%;
    gap: 4px;
    padding: 4px;
    background: #020617;
  }
  #stage.split-active #split-grid { display: grid; }
  #stage.split-active #screen,
  #stage.split-active #empty-screen,
  #stage.split-active #agent-status-pill,
  #stage.split-active #agent-cursor,
  #stage.split-active #inspect-box,
  #stage.split-active #stage-win-controls { display: none !important; }
  #split-grid.cols-2 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr; }
  #split-grid.cols-4 { grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; }
  .split-pane {
    position: relative;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
    background: #020617;
  }
  .split-pane.focused { border-color: var(--accent); }
  .split-pane.pane-maximized {
    position: fixed;
    inset: 0;
    z-index: 60;
    border-radius: 0;
    border-color: var(--accent);
  }
  .pane-bar {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.28rem 0.45rem;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
    font-size: 0.75rem;
  }
  .pane-bar select {
    padding: 0.16rem 0.35rem;
    font-size: 0.74rem;
    max-width: 165px;
  }
  .pane-url {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--muted);
    font-family: ui-monospace, monospace;
    font-size: 0.7rem;
  }
  .pane-win-controls {
    display: inline-flex;
    align-items: center;
    gap: 0.15rem;
    margin-left: auto;
    flex-shrink: 0;
  }
  .pane-body {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    background: #020617;
  }
  .pane-screen {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: none;
  }
  .pane-empty {
    color: var(--muted);
    font-size: 0.8rem;
    text-align: center;
    padding: 0.75rem;
  }
  .pill.split-on { border-color: var(--accent); color: var(--accent); background: rgba(56, 189, 248, 0.12); }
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
<header>
  <span class="brand">Aery Browsercast Projector</span>
  <select id="page-select"><option value="">No active browser pages</option></select>
  <div id="url-bar" class="url-bar">about:blank</div>
  <button id="split-btn" class="pill" title="Split BrowserCast into multiple live windows (1 / 2 / 2x2)">Split: 1</button>
  <button id="inspect-btn" class="pill" title="Click elements on the projected page to inspect selector, styles, and context">Inspect Element</button>
  <button id="control-btn" class="pill readonly" title="Read-only by default so scrolling never affects the agent">Read-Only</button>
  <span id="conn-badge" style="font-size:0.75rem;color:var(--muted);">Connecting...</span>
  <a href="/" style="color: var(--muted); font-size: 0.8rem; text-decoration: none;">Hub</a>
</header>
<main id="layout">
  <section id="stage" class="stage">
    <div id="agent-status-pill" class="agent-pill state-idle"><span class="agent-dot"></span><span id="agent-status-text">Idle</span></div>
    <div id="stage-win-controls" class="win-controls">
      <button id="stage-max-btn" type="button" class="win-btn" title="Maximize viewport to fill BrowserCast window">&#9633;</button>
      <button id="stage-close-btn" type="button" class="win-btn win-close" title="Close active browser page">&times;</button>
    </div>
    <div id="inspect-box" class="inspect-box" aria-hidden="true"></div>
    <div id="agent-cursor" class="agent-cursor" aria-hidden="true">
      <div class="agent-cursor-ring"></div>
      <svg width="20" height="20" viewBox="0 0 24 24" fill="#38bdf8" stroke="#0f172a" stroke-width="1.8">
        <path d="M4 3l15 9-6.5 1.8L10 20.5z" />
      </svg>
    </div>
    <img id="screen" tabindex="0" draggable="false" alt="Agent Viewport" />
    <div id="empty-screen">Waiting for Aery to open a browser page or headless desktop app (Browser, Gmail, LinkedIn, WhatsApp, or Xvfb Desktop).<br />Activity and workspace file changes still update live on the right.</div>
    <div id="split-grid" aria-label="Split View Windows"></div>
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
  let dismissedSessionIds = new Set();
  let activeSessionId = new URLSearchParams(location.search).get('session') || '';
  let activePageId = '';
  let viewportMaximized = false;
  let splitCount = 1;
  let splitPanes = [];
  let focusedPaneId = '';
  const sessionBar = document.getElementById('session-bar');
  const pageSelect = document.getElementById('page-select');
  const splitBtn = document.getElementById('split-btn');
  const splitGridEl = document.getElementById('split-grid');
  const stageMaxBtn = document.getElementById('stage-max-btn');
  const stageCloseBtn = document.getElementById('stage-close-btn');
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

  function visibleSessions() {
    return sessions.filter(s => !dismissedSessionIds.has(s.id));
  }

  function dismissSession(sid) {
    dismissedSessionIds.add(sid);
    const vis = visibleSessions();
    if (activeSessionId === sid) {
      if (vis.length > 0) {
        selectSession(vis[0]);
      } else {
        activeSessionId = '';
        if (sessionWs) { try { sessionWs.close(); } catch {} sessionWs = null; }
        screen.style.display = 'none';
        emptyScreen.style.display = 'block';
        emptyScreen.innerHTML = 'All session tabs are closed in BrowserCast. Click <strong>Restore</strong> above to bring them back.';
        pageSelect.innerHTML = '<option value="">No active session</option>';
        urlBar.textContent = 'about:blank';
        renderSessionTabs();
      }
    } else {
      renderSessionTabs();
    }
    syncSplitSessionSelects();
  }

  function restoreDismissedSessions() {
    dismissedSessionIds.clear();
    const vis = visibleSessions();
    renderSessionTabs();
    if (!activeSessionId && vis.length > 0) {
      selectSession(vis[0]);
    }
    syncSplitSessionSelects();
  }

  function renderSessionTabs() {
    const vis = visibleSessions();
    const hiddenCount = sessions.length - vis.length;
    if (!sessions.length) {
      sessionBar.innerHTML = '<span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">Waiting for Aery sessions...</span>';
      return;
    }
    const tabsHtml = vis.map(s => {
      const isActive = s.id === activeSessionId;
      return '<div class="session-tab' + (isActive ? ' active' : '') + '" role="tab" aria-selected="' + (isActive ? 'true' : 'false') + '" data-session-id="' + esc(s.id) + '" title="' + esc(s.cwd || s.label) + ' (PID ' + esc(s.pid) + ')">' +
        '<span class="session-dot"></span>' +
        '<span>' + esc(s.label || s.id) + '</span>' +
        '<span class="session-cwd">(' + esc(s.isPrimary ? 'primary' : ('#' + (s.pid || ''))) + ')</span>' +
        '<button type="button" class="session-tab-close" data-close-session-id="' + esc(s.id) + '" aria-label="Close session tab ' + esc(s.label || s.id) + '" title="Close session tab">&times;</button>' +
      '</div>';
    }).join('');
    const restoreHtml = hiddenCount > 0
      ? '<button type="button" id="restore-sessions-btn" class="session-restore-btn" title="Restore dismissed session tabs">+ Restore (' + hiddenCount + ')</button>'
      : '';
    sessionBar.innerHTML = (tabsHtml || '<span style="color:var(--muted);font-size:0.78rem;padding:0.25rem 0;">No open session tabs</span>') + restoreHtml;
    sessionBar.querySelectorAll('.session-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        const sid = tab.getAttribute('data-session-id');
        const target = vis.find(s => s.id === sid);
        if (target && target.id !== activeSessionId) {
          selectSession(target);
        }
      });
      tab.addEventListener('auxclick', e => {
        if (e.button === 1) {
          e.preventDefault();
          const sid = tab.getAttribute('data-session-id');
          if (sid) dismissSession(sid);
        }
      });
    });
    sessionBar.querySelectorAll('.session-tab-close').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const sid = btn.getAttribute('data-close-session-id');
        if (sid) dismissSession(sid);
      });
    });
    const restoreBtn = document.getElementById('restore-sessions-btn');
    if (restoreBtn) restoreBtn.addEventListener('click', restoreDismissedSessions);
  }

  function handleSessionsPayload(payload) {
    const incoming = (payload && payload.sessions) || [];
    sessions = incoming;
    // Prune dismissed IDs that are no longer live
    const liveIds = new Set(sessions.map(s => s.id));
    for (const id of Array.from(dismissedSessionIds)) {
      if (!liveIds.has(id)) dismissedSessionIds.delete(id);
    }
    const vis = visibleSessions();
    if (!vis.length) {
      renderSessionTabs();
      syncSplitSessionSelects();
      return;
    }
    const existing = vis.find(s => s.id === activeSessionId);
    const chosen = existing || vis[0];
    const needsConnect = !sessionWs || !existing;
    activeSessionId = chosen.id;
    renderSessionTabs();
    syncSplitSessionSelects();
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
    pageSelect.innerHTML = '<option value="">Connecting...</option>';
    activePageId = '';
    urlBar.textContent = 'about:blank';
    activityEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">Loading session activity...</div>';
    changesEl.innerHTML = '<div style="color:var(--muted);font-size:0.85rem;">Loading workspace diffs...</div>';

    const targetWsUrl = session.wsUrl || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    connectSessionWs(targetWsUrl, myGen);
  }

  let lastViewportW = 0;
  let lastViewportH = 0;
  let sessionReconnectCount = 0;
  let sessionConnectTimer = null;
  const MAX_RECONNECT_ATTEMPTS = 5;

  function connectSessionWs(wsUrl, gen) {
    if (gen !== sessionConnGen) return;
    if (sessionConnectTimer) { clearTimeout(sessionConnectTimer); sessionConnectTimer = null; }
    connBadge.textContent = sessionReconnectCount > 0
      ? ('Reconnecting (' + sessionReconnectCount + '/' + MAX_RECONNECT_ATTEMPTS + ')...')
      : 'Connecting...';
    connBadge.style.color = 'var(--warn)';
    let sock;
    try {
      sock = new WebSocket(wsUrl);
    } catch {
      scheduleSessionRetry(wsUrl, gen);
      return;
    }
    sessionWs = sock;
    let settled = false;
    // Abort hung CONNECTING sockets after 5s instead of stalling on "Connecting..." for 60s
    sessionConnectTimer = setTimeout(() => {
      if (gen !== sessionConnGen || settled) return;
      if (sock.readyState === WebSocket.CONNECTING) {
        try { sock.close(); } catch {}
      }
    }, 5000);

    sock.addEventListener('open', () => {
      settled = true;
      if (sessionConnectTimer) { clearTimeout(sessionConnectTimer); sessionConnectTimer = null; }
      if (gen !== sessionConnGen) { try { sock.close(); } catch {} return; }
      sessionReconnectCount = 0;
      connBadge.textContent = 'Live';
      connBadge.style.color = 'var(--ok)';
      send({ type: 'subscribe_projector' });
    });
    sock.addEventListener('close', () => {
      settled = true;
      if (sessionConnectTimer) { clearTimeout(sessionConnectTimer); sessionConnectTimer = null; }
      if (gen !== sessionConnGen) return;
      scheduleSessionRetry(wsUrl, gen);
    });
    sock.addEventListener('message', ev => {
      if (gen !== sessionConnGen) return;
      const msg = JSON.parse(ev.data);
      if (msg.type === 'projector_pages') renderPages(msg.payload || {});
      else if (msg.type === 'projector_frame' && msg.payload && msg.payload.data) {
        if (msg.payload.viewportWidth) lastViewportW = msg.payload.viewportWidth;
        if (msg.payload.viewportHeight) lastViewportH = msg.payload.viewportHeight;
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

  function scheduleSessionRetry(wsUrl, gen) {
    if (gen !== sessionConnGen) return;
    sessionReconnectCount += 1;
    if (sessionReconnectCount > MAX_RECONNECT_ATTEMPTS) {
      connBadge.textContent = 'Session ended';
      connBadge.style.color = 'var(--err)';
      emptyScreen.style.display = 'block';
      emptyScreen.innerHTML =
        '<div style="max-width:420px;line-height:1.5;">' +
          '<div style="font-weight:600;color:var(--fg);margin-bottom:6px;">Aery session disconnected</div>' +
          '<div style="margin-bottom:10px;">This BrowserCast port is no longer active. Run <code>/browsercast</code> in Aery to open a new viewer, or retry below.</div>' +
          '<button id="retry-conn-btn" class="pill">Retry Connection</button>' +
        '</div>';
      const retryBtn = document.getElementById('retry-conn-btn');
      if (retryBtn) {
        retryBtn.addEventListener('click', () => {
          sessionReconnectCount = 0;
          connectSessionWs(wsUrl, gen);
        });
      }
      return;
    }
    connBadge.textContent = 'Reconnecting (' + sessionReconnectCount + '/' + MAX_RECONNECT_ATTEMPTS + ')...';
    connBadge.style.color = 'var(--warn)';
    const delay = Math.min(4000, 1200 * sessionReconnectCount);
    setTimeout(() => connectSessionWs(wsUrl, gen), delay);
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
      activePageId = '';
      pageSelect.innerHTML = '<option value="">No active browser pages</option>';
      screen.style.display = 'none';
      emptyScreen.style.display = 'block';
      emptyScreen.innerHTML = 'Waiting for Aery to open a browser page or headless desktop app (Browser, Gmail, LinkedIn, WhatsApp, or Xvfb Desktop).<br />Activity and workspace file changes still update live on the right.';
      urlBar.textContent = 'about:blank';
      return;
    }
    pageSelect.innerHTML = pages.map(p =>
      '<option value="' + esc(p.id) + '"' + (p.id === state.selectedPageId ? ' selected' : '') + '>' + esc(p.label || p.id) + '</option>'
    ).join('');
    const active = pages.find(p => p.id === state.selectedPageId) || pages[0];
    activePageId = active ? active.id : '';
    if (active && active.url) urlBar.textContent = active.url;
    if (screen.style.display === 'none') {
      emptyScreen.textContent = 'Connected to ' + (active ? (active.label || active.id) : 'page') + ' - waiting for frame...';
    }
  }

  function setViewportMaximized(next) {
    viewportMaximized = Boolean(next);
    document.body.classList.toggle('maximized-viewport', viewportMaximized);
    if (stageMaxBtn) {
      stageMaxBtn.innerHTML = viewportMaximized ? '&#10064;' : '&#9633;';
      stageMaxBtn.title = viewportMaximized ? 'Restore BrowserCast layout' : 'Maximize viewport to fill BrowserCast window';
    }
  }

  if (stageMaxBtn) {
    stageMaxBtn.addEventListener('click', () => setViewportMaximized(!viewportMaximized));
  }
  if (stageCloseBtn) {
    stageCloseBtn.addEventListener('click', () => {
      if (activePageId) {
        send({ type: 'close_page', pageId: activePageId });
      }
    });
  }

  // --- Multi-Window Split View ---
  function destroySplitPanes() {
    for (const p of splitPanes) {
      p.closed = true;
      if (p.ws) { try { p.ws.close(); } catch {} p.ws = null; }
    }
    splitPanes = [];
    splitGridEl.innerHTML = '';
    stageEl.classList.remove('split-active');
    splitGridEl.classList.remove('cols-2', 'cols-4');
  }

  function updateSplitButton() {
    if (!splitBtn) return;
    splitBtn.textContent = splitCount === 1 ? 'Split: 1' : (splitCount === 2 ? 'Split: 2' : 'Split: 2x2');
    splitBtn.className = 'pill' + (splitCount > 1 ? ' split-on' : '');
  }

  function syncSplitSessionSelects() {
    if (splitCount <= 1) return;
    const vis = visibleSessions();
    const pool = vis.length ? vis : sessions;
    for (const pane of splitPanes) {
      if (!pane.sessionSel) continue;
      pane.sessionSel.innerHTML = pool.map(s =>
        '<option value="' + esc(s.id) + '"' + (s.id === pane.sessionId ? ' selected' : '') + '>' + esc(s.label || s.id) + '</option>'
      ).join('');
    }
  }

  function connectPaneWs(pane, session) {
    pane.connGen += 1;
    const gen = pane.connGen;
    if (pane.ws) { try { pane.ws.close(); } catch {} pane.ws = null; }
    pane.sessionId = session ? session.id : '';
    pane.img.style.display = 'none';
    pane.empty.style.display = 'block';
    pane.empty.textContent = session ? ('Connecting to ' + (session.label || session.id) + '...') : 'No session selected';
    if (!session) return;
    const wsUrl = session.wsUrl || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    const sock = new WebSocket(wsUrl);
    pane.ws = sock;
    sock.addEventListener('open', () => {
      if (pane.closed || gen !== pane.connGen) { try { sock.close(); } catch {} return; }
      sock.send(JSON.stringify({ type: 'subscribe_projector' }));
    });
    sock.addEventListener('close', () => {
      if (pane.closed || gen !== pane.connGen) return;
      setTimeout(() => { if (!pane.closed && gen === pane.connGen) connectPaneWs(pane, session); }, 1800);
    });
    sock.addEventListener('message', ev => {
      if (pane.closed || gen !== pane.connGen) return;
      const msg = JSON.parse(ev.data);
      if (msg.type === 'projector_pages') {
        const st = msg.payload || {};
        const pages = st.pages || [];
        pane.pageSel.innerHTML = pages.length
          ? pages.map(pg => '<option value="' + esc(pg.id) + '"' + (pg.id === st.selectedPageId ? ' selected' : '') + '>' + esc(pg.label || pg.id) + '</option>').join('')
          : '<option value="">No pages</option>';
        const act = pages.find(pg => pg.id === st.selectedPageId) || pages[0];
        pane.pageId = act ? act.id : '';
        pane.urlEl.textContent = (act && act.url) ? act.url : 'about:blank';
        if (!pages.length) {
          pane.img.style.display = 'none';
          pane.empty.style.display = 'block';
          pane.empty.textContent = 'Waiting for browser page in ' + (session.label || session.id) + '...';
        }
      } else if (msg.type === 'projector_frame' && msg.payload && msg.payload.data) {
        pane.img.src = 'data:image/jpeg;base64,' + msg.payload.data;
        pane.img.style.display = 'block';
        pane.empty.style.display = 'none';
        if (msg.payload.url) pane.urlEl.textContent = msg.payload.url;
      }
    });
  }

  function setSplitMode(nextCount) {
    destroySplitPanes();
    splitCount = nextCount;
    updateSplitButton();
    if (splitCount <= 1) return;

    const vis = visibleSessions();
    const pool = vis.length ? vis : sessions;
    stageEl.classList.add('split-active');
    splitGridEl.classList.add(splitCount === 2 ? 'cols-2' : 'cols-4');

    for (let i = 0; i < splitCount; i++) {
      const assigned = pool[i % Math.max(1, pool.length)] || null;
      const paneId = 'pane-' + i + '-' + Date.now();
      const el = document.createElement('div');
      el.className = 'split-pane' + (i === 0 ? ' focused' : '');
      el.innerHTML =
        '<div class="pane-bar">' +
          '<select class="pane-session-select" title="Select Aery session"></select>' +
          '<select class="pane-page-select" title="Select browser page"><option value="">No pages</option></select>' +
          '<span class="pane-url">about:blank</span>' +
          '<div class="pane-win-controls">' +
            '<button type="button" class="win-btn pane-max-btn" title="Maximize pane to fill BrowserCast window">&#9633;</button>' +
            '<button type="button" class="win-btn win-close pane-close-btn" title="Close split pane">&times;</button>' +
          '</div>' +
        '</div>' +
        '<div class="pane-body">' +
          '<img class="pane-screen" draggable="false" alt="Split Viewport" />' +
          '<div class="pane-empty">Connecting...</div>' +
        '</div>';
      splitGridEl.appendChild(el);
      const pane = {
        id: paneId,
        el,
        sessionSel: el.querySelector('.pane-session-select'),
        pageSel: el.querySelector('.pane-page-select'),
        urlEl: el.querySelector('.pane-url'),
        maxBtn: el.querySelector('.pane-max-btn'),
        closeBtn: el.querySelector('.pane-close-btn'),
        img: el.querySelector('.pane-screen'),
        empty: el.querySelector('.pane-empty'),
        sessionId: assigned ? assigned.id : '',
        pageId: '',
        ws: null,
        connGen: 0,
        maximized: false,
        closed: false,
      };
      splitPanes.push(pane);

      el.addEventListener('mousedown', () => {
        focusedPaneId = pane.id;
        for (const other of splitPanes) other.el.classList.toggle('focused', other.id === pane.id);
        const s = sessions.find(x => x.id === pane.sessionId);
        if (s && s.id !== activeSessionId) selectSession(s);
      });
      pane.sessionSel.addEventListener('change', () => {
        const s = sessions.find(x => x.id === pane.sessionSel.value);
        if (s) connectPaneWs(pane, s);
      });
      pane.pageSel.addEventListener('change', () => {
        if (pane.ws && pane.ws.readyState === WebSocket.OPEN && pane.pageSel.value) {
          pane.ws.send(JSON.stringify({ type: 'select_page', pageId: pane.pageSel.value }));
        }
      });
      pane.maxBtn.addEventListener('click', e => {
        e.stopPropagation();
        pane.maximized = !pane.maximized;
        pane.el.classList.toggle('pane-maximized', pane.maximized);
        pane.maxBtn.innerHTML = pane.maximized ? '&#10064;' : '&#9633;';
        pane.maxBtn.title = pane.maximized ? 'Restore split view' : 'Maximize pane to fill BrowserCast window';
      });
      pane.closeBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (splitPanes.length <= 2) {
          const remaining = splitPanes.find(other => other.id !== pane.id);
          const remSession = remaining ? sessions.find(x => x.id === remaining.sessionId) : null;
          setSplitMode(1);
          if (remSession && remSession.id !== activeSessionId) selectSession(remSession);
        } else {
          pane.closed = true;
          if (pane.ws) { try { pane.ws.close(); } catch {} }
          pane.el.remove();
          splitPanes = splitPanes.filter(other => other.id !== pane.id);
        }
      });
    }
    syncSplitSessionSelects();
    for (const pane of splitPanes) {
      const s = sessions.find(x => x.id === pane.sessionId) || pool[0] || null;
      connectPaneWs(pane, s);
    }
  }

  if (splitBtn) {
    splitBtn.addEventListener('click', () => {
      const next = splitCount === 1 ? 2 : (splitCount === 2 ? 4 : 1);
      setSplitMode(next);
    });
  }

  pageSelect.addEventListener('change', () => {
    if (pageSelect.value) send({ type: 'select_page', pageId: pageSelect.value });
  });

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
    const targetW = lastViewportW || nw;
    const targetH = lastViewportH || nh;
    return {
      x: Math.round((relX / drawW) * targetW),
      y: Math.round((relY / drawH) * targetH),
    };
  }

  let lastMoveAt = 0;
  let lastWheelAt = 0;
  screen.draggable = false;
  function mouseButtonOf(e) {
    return e.button === 2 ? 3 : e.button === 1 ? 2 : 1;
  }
  screen.addEventListener('dragstart', e => e.preventDefault());
  screen.addEventListener('contextmenu', e => {
    if (controlEnabled) e.preventDefault();
  });
  screen.addEventListener('mousedown', e => {
    if (inspectMode) {
      e.preventDefault();
      const pt = mapCoords(e);
      if (pt) {
        send({ type: 'inspect_element', x: pt.x, y: pt.y });
      }
      return;
    }
    if (!controlEnabled) return;
    e.preventDefault();
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mousedown', x: pt.x, y: pt.y, button: mouseButtonOf(e) } });
    screen.focus();
  });
  screen.addEventListener('mouseup', e => {
    if (inspectMode || !controlEnabled) return;
    e.preventDefault();
    const pt = mapCoords(e);
    if (!pt) return;
    send({ type: 'input_event', event: { kind: 'mouseup', x: pt.x, y: pt.y, button: mouseButtonOf(e) } });
  });
  screen.addEventListener('mousemove', e => {
    if (!controlEnabled) return;
    const now = Date.now();
    if (now - lastMoveAt < 60) return;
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
    if (e.key === 'Escape' && !controlEnabled) {
      if (viewportMaximized) { setViewportMaximized(false); return; }
      const maxPane = splitPanes.find(p => p.maximized);
      if (maxPane) {
        maxPane.maximized = false;
        maxPane.el.classList.remove('pane-maximized');
        maxPane.maxBtn.innerHTML = '&#9633;';
        return;
      }
    }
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
