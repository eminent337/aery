/**
 * Lightweight static manifest of built-in tools and BM25 discovery metadata.
 *
 * Intentionally free of runtime tool imports so CLI startup (--help, arg parsing,
 * completions) and discovery indexing pay zero module-load cost for lazy tools.
 */

export interface DiscoverableBuiltinSpec {
	name: string;
	label: string;
	summary: string;
	schemaKeys?: string[];
}

/** Lean core essential built-in tools loaded and active at session startup. */
export const DEFAULT_ESSENTIAL_TOOL_NAMES: readonly string[] = [
	"read",
	"edit",
	"write",
	"search",
	"find",
	"bash",
	"ast_grep",
	"ast_edit",
	"todo_write",
	"ask_question",
	"enter_plan_mode",
	"exit_plan_mode",
	"task",
	"invoke_subagent",
	"search_web",
	"browser",
	"desktop_control",
	"search_tool_bm25",
	"call_mcp_tool",
	"bot"
] as const;

/** All built-in tool names matching BUILTIN_TOOLS keys in registry.ts. */
export const BUILTIN_TOOL_NAMES: readonly string[] = [
	"read",
	"read_file",
	"bash",
	"run_command",
	"edit",
	"edit_file",
	"ast_grep",
	"ast_edit",
	"render_mermaid",
	"ask",
	"debug",
	"eval",
	"github",
	"find",
	"search",
	"lsp",
	"graph",
	"inspect_image",
	"read_doc",
	"browser",
	"vault",
	"owner_memory",
	"proactivity_watch",
	"procedure_skills",
	"personal_apps",
	"gmail",
	"bot",
	"linkedin",
	"run_workflow",
	"whatsapp",
	"checkpoint",
	"rewind",
	"grind",
	"task",
	"job",
	"todo_write",
	"context",
	"conversation_search",
	"web_search",
	"search_web",
	"write",
	"write_file",
	"memory_edit",
	"retain",
	"recall",
	"reflect",
	"memory_link",
	"memory_related",
	"memory_recall",
	"memory_search",
	"schedule",
	"send_input",
	"terminal_pane",
	"desktop_control",
	"computer_use_teach",
	"quick_launcher",
	"fast_file_search",
	"microvm_sandbox",
	"desktop_emergency_stop",
	"scheduled_task_watcher",
	"app_bridge",
	"take_screenshot",
	"click_at",
	"move_cursor",
	"type_text",
	"press_key",
	"drag_and_drop_at",
	"scroll_at",
	"clipboard_get",
	"clipboard_set",
	"display_info",
	"list_apps",
	"close_app",
	"gemini_computer_use",
	"computer_use",
	"desktop_accessibility",
	"agent_desktop",
	"desktop_tree",
	"voice_control",
	"camera_control",
	"search_context",
	"shadow_watch",
	"task_create",
	"task_update",
	"task_stop",
	"bash_output",
	"task_get",
	"task_list",
	"enter_plan_mode",
	"exit_plan_mode",
	"enter_worktree",
	"exit_worktree",
	"pr_review",
	"set_model",
	"set_fast",
	"advisor",
	"battle_solve",
	"manage_task",
	"ask_question",
	"manage_subagents",
	"define_subagent",
	"invoke_subagent",
	"send_message",
	"call_external_agent",
	"external_apps",
	"best_of_n",
	"multi_prompt_review",
	"explore",
	"daemon",
	"daemon_control",
	"handoff",
	"exa_search",
	"exa_researcher_start",
	"exa_researcher_poll",
	"webset_create",
	"webset_list",
	"webset_get",
	"webset_update",
	"webset_delete",
	"webset_items_list",
	"webset_item_get",
	"webset_search_create",
	"webset_search_get",
	"webset_search_cancel",
	"webset_enrichment_create",
	"webset_enrichment_get",
	"webset_enrichment_update",
	"webset_enrichment_delete",
	"webset_enrichment_cancel",
	"webset_monitor_create",
	"ai_show_model",
	"ai_show_usage",
	"ai_show_tools",
	"ai_show_session",
	"ai_list_artifacts",
	"ai_switch_model",
	"ai_toggle_fast",
	"ai_toggle_plan",
	"ai_toggle_advisor",
	"ai_retry_turn",
	"ai_shake_context",
	"ai_fork_session",
	"ai_rename_session",
	"ai_toggle_vim",
	"ai_marketplace",
	"ai_btw",
	"ai_auto_research",
	"ai_show_goal",
	"ai_list_cron",
	"ai_list_mcp",
	"ai_list_plugins",
	"ai_list_schedule",
	"ai_goal",
	"ai_autonomous",
	"ai_loop",
	"ai_cron_manage",
	"ai_mcp_manage",
	"ai_plugin_manage",
	"ai_refine",
	"ai_force_tool",
	"ai_review",
	"ai_green",
	"ai_commit",
	"ai_commit_push_pr",
	"ai_diff",
	"ai_autoresearch_cmd",
	"ai_thinking_steps",
	"ai_eval_stats",
	"ai_execute_slash",
	"ai_tan",
	"ai_omfg",
	"ai_ferment",
	"ai_export_dump",
	"ai_copy",
	"ai_schedule_manage",
	"ai_swarm_watch",
	"render_widget",
	"colab",
	"call_mcp_tool",
	"list_resources",
	"read_resource",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
	"ai_browser",
	"ai_ssh",
	"ai_connect",
	"ai_changelog",
	"ssh",
	"irc",
	"search_tool_bm25"
] as const;

export const BUILTIN_TOOL_NAME_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);

/** Precomputed BM25 metadata for discoverable built-in tools before lazy instantiation. */
export const DISCOVERABLE_BUILTIN_SPECS: Record<string, DiscoverableBuiltinSpec> = {
	"read_file": {
		"name": "read_file",
		"label": "Read File",
		"summary": "File reading tool matching agy read_file schema",
		"schemaKeys": []
	},
	"run_command": {
		"name": "run_command",
		"label": "Run Command",
		"summary": "Command execution tool matching agy run_command schema",
		"schemaKeys": []
	},
	"edit_file": {
		"name": "edit_file",
		"label": "Edit File",
		"summary": "Fast exact-match string replacement tool ported from agy (sub-millisecond execution)",
		"schemaKeys": []
	},
	"render_mermaid": {
		"name": "render_mermaid",
		"label": "RenderMermaid",
		"summary": "Render a Mermaid diagram to an image",
		"schemaKeys": []
	},
	"ask": {
		"name": "ask",
		"label": "Ask",
		"summary": "Ask the user a clarifying question",
		"schemaKeys": []
	},
	"debug": {
		"name": "debug",
		"label": "Debug",
		"summary": "Debug a running process with DAP (debugger adapter protocol)",
		"schemaKeys": []
	},
	"eval": {
		"name": "eval",
		"label": "Eval",
		"summary": "Execute Python or JavaScript code in an in-process eval backend",
		"schemaKeys": []
	},
	"github": {
		"name": "github",
		"label": "GitHub",
		"summary": "Interact with GitHub issues, pull requests, and repositories",
		"schemaKeys": []
	},
	"lsp": {
		"name": "lsp",
		"label": "LSP",
		"summary": "Query LSP (language server) for diagnostics, hover info, and references",
		"schemaKeys": []
	},
	"graph": {
		"name": "graph",
		"label": "Graph Tool",
		"summary": "Builds a dependency graph by recursively parsing imports from an entry file.",
		"schemaKeys": []
	},
	"inspect_image": {
		"name": "inspect_image",
		"label": "InspectImage",
		"summary": "Describe or analyze an image file",
		"schemaKeys": []
	},
	"read_doc": {
		"name": "read_doc",
		"label": "ReadDoc",
		"summary": "Read any file type as text (images/scans via OCR, PDFs, office docs)",
		"schemaKeys": []
	},
	"browser": {
		"name": "browser",
		"label": "Browser",
		"summary": "Control a headless browser to navigate and interact with web pages",
		"schemaKeys": []
	},
	"vault": {
		"name": "vault",
		"label": "Zero-LLM Vault",
		"summary": "Store, retrieve, and manage encrypted user vault secrets and credentials",
		"schemaKeys": []
	},
	"owner_memory": {
		"name": "owner_memory",
		"label": "Owner Memory",
		"summary": "Read, search, or archive verified owner-curated memory notes (about, preferences, people, routines, lessons). External tool output can never write to owner memory.",
		"schemaKeys": []
	},
	"proactivity_watch": {
		"name": "proactivity_watch",
		"label": "Proactivity Watch",
		"summary": "Register and check change-only watched sources. Suppresses noisy alerts when content is unchanged and reports only real changes.",
		"schemaKeys": []
	},
	"procedure_skills": {
		"name": "procedure_skills",
		"label": "Procedure Skills",
		"summary": "Save, search, and auto-repair reusable multi-step web/app workflows (automatically stripped of personal data).",
		"schemaKeys": []
	},
	"personal_apps": {
		"name": "personal_apps",
		"label": "Personal Apps",
		"summary": "Deterministic personal assistant utilities: exact calendar availability/buffer math (calendar_gaps) and structured morning call briefs (call_brief).",
		"schemaKeys": []
	},
	"gmail": {
		"name": "gmail",
		"label": "Gmail",
		"summary": "Full Gmail control: search, read, draft, list/edit/delete drafts, send, schedule_send, list/edit/cancel scheduled, reply, forward, attachments, archive, star, trash, and multi-account switching",
		"schemaKeys": []
	},
	"linkedin": {
		"name": "linkedin",
		"label": "LinkedIn",
		"summary": "Connect LinkedIn, read feed/profile/messages, search jobs, and post/comment/react/connect/edit with approval",
		"schemaKeys": []
	},
	"run_workflow": {
		"name": "run_workflow",
		"label": "Run Workflow",
		"summary": "Execute a Python workflow script with parallel(), pipeline(), phase(), shell(), and agent()",
		"schemaKeys": []
	},
	"whatsapp": {
		"name": "whatsapp",
		"label": "WhatsApp",
		"summary": "Full WhatsApp tool: list/unread chats, filtered read_messages (date/sender/query/media_only), native in-chat search_messages, send text/files/polls/reactions by contact, group, unsaved phone, or @username",
		"schemaKeys": ["action", "chat", "date", "sender", "query", "media_only", "to", "text", "file_path", "limit"]
	},
	"checkpoint": {
		"name": "checkpoint",
		"label": "Checkpoint",
		"summary": "Create a git-based checkpoint to save and restore session state",
		"schemaKeys": []
	},
	"rewind": {
		"name": "rewind",
		"label": "Rewind",
		"summary": "Rewind to a previously created checkpoint",
		"schemaKeys": []
	},
	"grind": {
		"name": "grind",
		"label": "Grind",
		"summary": "Autonomous verification loop tool to run tests and extract structured failures",
		"schemaKeys": []
	},
	"job": {
		"name": "job",
		"label": "Job",
		"summary": "Manage long-running background jobs (async bash/python)",
		"schemaKeys": []
	},
	"context": {
		"name": "context",
		"label": "Context",
		"summary": "Report current context usage (tokens / window)",
		"schemaKeys": []
	},
	"conversation_search": {
		"name": "conversation_search",
		"label": "ConvSearch",
		"summary": "BM25 search over the active session's conversation transcript",
		"schemaKeys": []
	},
	"web_search": {
		"name": "web_search",
		"label": "Web Search",
		"summary": "Search the web for up-to-date information (search_web is canonical essential tool)",
		"schemaKeys": []
	},
	"write_file": {
		"name": "write_file",
		"label": "Write File",
		"summary": "File writing and artifact tool matching agy write_file schema",
		"schemaKeys": []
	},
	"memory_edit": {
		"name": "memory_edit",
		"label": "Memory Edit",
		"summary": "Update, forget, or invalidate Mnemopi memories",
		"schemaKeys": []
	},
	"retain": {
		"name": "retain",
		"label": "Retain",
		"summary": "Store important facts in long-term memory",
		"schemaKeys": []
	},
	"recall": {
		"name": "recall",
		"label": "Recall",
		"summary": "Search memory for relevant prior context",
		"schemaKeys": []
	},
	"reflect": {
		"name": "reflect",
		"label": "Reflect",
		"summary": "Synthesize an answer from long-term memory",
		"schemaKeys": []
	},
	"memory_link": {
		"name": "memory_link",
		"label": "Memory Link",
		"summary": "Link two memories with a weighted edge",
		"schemaKeys": []
	},
	"memory_related": {
		"name": "memory_related",
		"label": "Memory Related",
		"summary": "Find related memories via graph BFS",
		"schemaKeys": []
	},
	"memory_recall": {
		"name": "memory_recall",
		"label": "Memory Recall",
		"summary": "Recall full observation details by ID from project memory",
		"schemaKeys": []
	},
	"memory_search": {
		"name": "memory_search",
		"label": "Memory Search",
		"summary": "Search project memory for relevant historical observations",
		"schemaKeys": []
	},
	"schedule": {
		"name": "schedule",
		"label": "Schedule",
		"summary": "Queue a future ambient task with priority",
		"schemaKeys": []
	},
	"send_input": {
		"name": "send_input",
		"label": "Send Input",
		"summary": "Send stdin to a background PTY command",
		"schemaKeys": []
	},
	"terminal_pane": {
		"name": "terminal_pane",
		"label": "Terminal Pane",
		"summary": "Manage visible terminal panes (split, run, read, close, list)",
		"schemaKeys": []
	},
	"desktop_control": {
		"name": "desktop_control",
		"label": "Desktop Control",
		"summary": "Desktop vision + live app-control (screenshots, window mgmt, and live_* click/type/key/drag/scroll on the focused window via ydotool/wtype/xdotool; opt-in app-control mode)",
		"schemaKeys": []
	},
	"computer_use_teach": {
		"name": "computer_use_teach",
		"label": "Computer Use Teach Mode",
		"summary": "Record and replay demonstrated GUI workflows as reusable recipes",
		"schemaKeys": []
	},
	"quick_launcher": {
		"name": "quick_launcher",
		"label": "Quick Launcher HUD",
		"summary": "Global floating HUD for instant prompt dispatching without window switching",
		"schemaKeys": []
	},
	"fast_file_search": {
		"name": "fast_file_search",
		"label": "Fast File Search",
		"summary": "Instant sub-millisecond bit-parallel fuzzy file search across entire codebases",
		"schemaKeys": []
	},
	"microvm_sandbox": {
		"name": "microvm_sandbox",
		"label": "MicroVM Sandbox",
		"summary": "Cowork MicroVM sandbox for secure isolated execution and directory mounting",
		"schemaKeys": []
	},
	"desktop_emergency_stop": {
		"name": "desktop_emergency_stop",
		"label": "Desktop Emergency Stop",
		"summary": "Emergency stop controller and frame streaming port for desktop computer use",
		"schemaKeys": []
	},
	"scheduled_task_watcher": {
		"name": "scheduled_task_watcher",
		"label": "Scheduled Task Watcher",
		"summary": "Persistent scheduled task watcher and history audit log",
		"schemaKeys": []
	},
	"app_bridge": {
		"name": "app_bridge",
		"label": "App Bridge",
		"summary": "Universal App Bridge tool for controlling applications like Outlook, Google Drive, Office documents, and Chrome browser",
		"schemaKeys": []
	},
	"take_screenshot": {
		"name": "take_screenshot",
		"label": "Take Screenshot",
		"summary": "Capture desktop or window screenshot (AGY wrapper for desktop_control action 'take_screenshot')",
		"schemaKeys": []
	},
	"click_at": {
		"name": "click_at",
		"label": "Click At",
		"summary": "Click at specific coordinates (AGY wrapper for desktop_control action 'click_at')",
		"schemaKeys": []
	},
	"move_cursor": {
		"name": "move_cursor",
		"label": "Move Cursor",
		"summary": "Move mouse cursor to coordinates (AGY wrapper for desktop_control action 'move_cursor')",
		"schemaKeys": []
	},
	"type_text": {
		"name": "type_text",
		"label": "Type Text",
		"summary": "Type text into focused window (AGY wrapper for desktop_control action 'type_text')",
		"schemaKeys": []
	},
	"press_key": {
		"name": "press_key",
		"label": "Press Key",
		"summary": "Press a special key or shortcut combination (AGY wrapper for desktop_control action 'press_key')",
		"schemaKeys": []
	},
	"drag_and_drop_at": {
		"name": "drag_and_drop_at",
		"label": "Drag and Drop",
		"summary": "Click and drag coordinates (AGY wrapper for desktop_control action 'drag_and_drop_at')",
		"schemaKeys": []
	},
	"scroll_at": {
		"name": "scroll_at",
		"label": "Scroll At",
		"summary": "Scroll viewport at coordinates (AGY wrapper for desktop_control action 'scroll_at')",
		"schemaKeys": []
	},
	"clipboard_get": {
		"name": "clipboard_get",
		"label": "Get Clipboard",
		"summary": "Read text from system clipboard (AGY wrapper for desktop_control action 'clipboard_get')",
		"schemaKeys": []
	},
	"clipboard_set": {
		"name": "clipboard_set",
		"label": "Set Clipboard",
		"summary": "Write text to system clipboard (AGY wrapper for desktop_control action 'clipboard_set')",
		"schemaKeys": []
	},
	"display_info": {
		"name": "display_info",
		"label": "Display Info",
		"summary": "Inspect monitors, resolutions, and display scaling (AGY wrapper for desktop_control action 'display_info')",
		"schemaKeys": []
	},
	"list_apps": {
		"name": "list_apps",
		"label": "List Applications",
		"summary": "List running GUI applications and open windows (AGY wrapper for desktop_control action 'list_apps')",
		"schemaKeys": []
	},
	"close_app": {
		"name": "close_app",
		"label": "Close Application",
		"summary": "Gracefully close an application (AGY wrapper for desktop_control action 'close_app')",
		"schemaKeys": []
	},
	"gemini_computer_use": {
		"name": "gemini_computer_use",
		"label": "Gemini Computer Use",
		"summary": "Execute native Google Gemini Computer Use actions with 0..1000 normalized coordinates",
		"schemaKeys": []
	},
	"computer_use": {
		"name": "computer_use",
		"label": "Gemini Computer Use",
		"summary": "Execute native Google Gemini Computer Use actions with 0..1000 normalized coordinates",
		"schemaKeys": []
	},
	"desktop_accessibility": {
		"name": "desktop_accessibility",
		"label": "Desktop Accessibility",
		"summary": "Inspect OS accessibility tree and perform headless, deterministic clicks, typing, and checks by ref ID",
		"schemaKeys": []
	},
	"agent_desktop": {
		"name": "agent_desktop",
		"label": "Desktop Accessibility",
		"summary": "Inspect OS accessibility tree and perform headless, deterministic clicks, typing, and checks by ref ID",
		"schemaKeys": []
	},
	"desktop_tree": {
		"name": "desktop_tree",
		"label": "Desktop Accessibility",
		"summary": "Inspect OS accessibility tree and perform headless, deterministic clicks, typing, and checks by ref ID",
		"schemaKeys": []
	},
	"voice_control": {
		"name": "voice_control",
		"label": "Voice Control",
		"summary": "Voice speech synthesis and microphone transcription (speak, listen, stop)",
		"schemaKeys": []
	},
	"camera_control": {
		"name": "camera_control",
		"label": "Camera Control",
		"summary": "Camera: webcam capture, face recognition (who), record webcam/screen video, live-watch mode",
		"schemaKeys": []
	},
	"search_context": {
		"name": "search_context",
		"label": "Search Context",
		"summary": "Read/write search context with confidence scores",
		"schemaKeys": []
	},
	"shadow_watch": {
		"name": "shadow_watch",
		"label": "Shadow Watch",
		"summary": "Proactive background file watching",
		"schemaKeys": []
	},
	"task_create": {
		"name": "task_create",
		"label": "Create Task",
		"summary": "Create a new task in the task tracker.",
		"schemaKeys": []
	},
	"task_update": {
		"name": "task_update",
		"label": "Update Task",
		"summary": "Update an existing task in the task tracker.",
		"schemaKeys": []
	},
	"task_stop": {
		"name": "task_stop",
		"label": "Stop Task",
		"summary": "Stop/Cancel an existing task.",
		"schemaKeys": []
	},
	"bash_output": {
		"name": "bash_output",
		"label": "Bash Output",
		"summary": "Read streaming background job output",
		"schemaKeys": []
	},
	"task_get": {
		"name": "task_get",
		"label": "Get Task",
		"summary": "Get details of a specific task.",
		"schemaKeys": []
	},
	"task_list": {
		"name": "task_list",
		"label": "List Tasks",
		"summary": "List all tasks in the task tracker.",
		"schemaKeys": []
	},
	"enter_worktree": {
		"name": "enter_worktree",
		"label": "Enter Worktree",
		"summary": "Create and switch into an isolated git worktree",
		"schemaKeys": []
	},
	"exit_worktree": {
		"name": "exit_worktree",
		"label": "Exit Worktree",
		"summary": "Exit isolated git worktree",
		"schemaKeys": []
	},
	"pr_review": {
		"name": "pr_review",
		"label": "PR Review & Safe Diff",
		"summary": "Secret-redacted git diff overview, GitHub PR summary/checks/comments, and CI auto-fix plan",
		"schemaKeys": []
	},
	"set_model": {
		"name": "set_model",
		"label": "Set Model",
		"summary": "Switch the active model (by id, provider/id, or role), optionally persisting the assignment",
		"schemaKeys": []
	},
	"set_fast": {
		"name": "set_fast",
		"label": "Set Fast Mode",
		"summary": "Enable or disable fast mode (priority service tier), or report fast-mode state",
		"schemaKeys": []
	},
	"advisor": {
		"name": "advisor",
		"label": "Advisor",
		"summary": "Enable, disable, or inspect the background advisor (status / transcript dump)",
		"schemaKeys": []
	},
	"battle_solve": {
		"name": "battle_solve",
		"label": "Battle Solve",
		"summary": "Speculative multi-candidate worktree competition with automated test verification",
		"schemaKeys": []
	},
	"manage_task": {
		"name": "manage_task",
		"label": "Manage Task",
		"summary": "Background task supervisor ported from agy (list, status, kill, send_input)",
		"schemaKeys": []
	},
	"manage_subagents": {
		"name": "manage_subagents",
		"label": "Manage Subagents",
		"summary": "Subagent supervisor tool ported from agy (list, kill, kill_all)",
		"schemaKeys": []
	},
	"define_subagent": {
		"name": "define_subagent",
		"label": "Define Subagent",
		"summary": "Define a reusable custom subagent type matching agy schema",
		"schemaKeys": []
	},
	"send_message": {
		"name": "send_message",
		"label": "Send Message",
		"summary": "Inter-agent message routing matching agy send_message schema",
		"schemaKeys": []
	},
	"call_external_agent": {
		"name": "call_external_agent",
		"label": "External Agent",
		"summary": "Call an external AI coding agent installed on this machine",
		"schemaKeys": []
	},
	"external_apps": {
		"name": "external_apps",
		"label": "External Apps & MCPB Extensions",
		"summary": "Connect 20+ external SaaS/local apps (Notion, Figma, Linear, Office365, etc.) or install .mcpb/.dxt bundles",
		"schemaKeys": []
	},
	"best_of_n": {
		"name": "best_of_n",
		"label": "Best-of-N Generator",
		"summary": "Generates N parallel candidate solutions and selects the best one.",
		"schemaKeys": []
	},
	"multi_prompt_review": {
		"name": "multi_prompt_review",
		"label": "Multi-Prompt Code Reviewer",
		"summary": "Runs multiple parallel review passes focused on different concerns and combines them.",
		"schemaKeys": []
	},
	"explore": {
		"name": "explore",
		"label": "Code Explorer",
		"summary": "Finds and ranks the most relevant files for a query using ripgrep term search.",
		"schemaKeys": []
	},
	"daemon": {
		"name": "daemon",
		"label": "Daemon",
		"summary": "start a detached service that must outlive this session (manage via daemon_control)",
		"schemaKeys": []
	},
	"daemon_control": {
		"name": "daemon_control",
		"label": "Daemon Control",
		"summary": "check or stop detached daemons",
		"schemaKeys": []
	},
	"handoff": {
		"name": "handoff",
		"label": "Handoff",
		"summary": "Generate a handoff document and start a fresh session with it (destructive)",
		"schemaKeys": []
	},
	"exa_search": {
		"name": "exa_search",
		"label": "Exa Search",
		"summary": "Exa Search",
		"schemaKeys": []
	},
	"exa_researcher_start": {
		"name": "exa_researcher_start",
		"label": "Start Deep Research",
		"summary": "Start Deep Research",
		"schemaKeys": []
	},
	"exa_researcher_poll": {
		"name": "exa_researcher_poll",
		"label": "Poll Research Status",
		"summary": "Poll Research Status",
		"schemaKeys": []
	},
	"webset_create": {
		"name": "webset_create",
		"label": "Create Webset",
		"summary": "Create Webset",
		"schemaKeys": []
	},
	"webset_list": {
		"name": "webset_list",
		"label": "List Websets",
		"summary": "List Websets",
		"schemaKeys": []
	},
	"webset_get": {
		"name": "webset_get",
		"label": "Get Webset",
		"summary": "Get Webset",
		"schemaKeys": []
	},
	"webset_update": {
		"name": "webset_update",
		"label": "Update Webset",
		"summary": "Update Webset",
		"schemaKeys": []
	},
	"webset_delete": {
		"name": "webset_delete",
		"label": "Delete Webset",
		"summary": "Delete Webset",
		"schemaKeys": []
	},
	"webset_items_list": {
		"name": "webset_items_list",
		"label": "List Webset Items",
		"summary": "List Webset Items",
		"schemaKeys": []
	},
	"webset_item_get": {
		"name": "webset_item_get",
		"label": "Get Webset Item",
		"summary": "Get Webset Item",
		"schemaKeys": []
	},
	"webset_search_create": {
		"name": "webset_search_create",
		"label": "Create Webset Search",
		"summary": "Create Webset Search",
		"schemaKeys": []
	},
	"webset_search_get": {
		"name": "webset_search_get",
		"label": "Get Webset Search",
		"summary": "Get Webset Search",
		"schemaKeys": []
	},
	"webset_search_cancel": {
		"name": "webset_search_cancel",
		"label": "Cancel Webset Search",
		"summary": "Cancel Webset Search",
		"schemaKeys": []
	},
	"webset_enrichment_create": {
		"name": "webset_enrichment_create",
		"label": "Create Enrichment",
		"summary": "Create Enrichment",
		"schemaKeys": []
	},
	"webset_enrichment_get": {
		"name": "webset_enrichment_get",
		"label": "Get Enrichment",
		"summary": "Get Enrichment",
		"schemaKeys": []
	},
	"webset_enrichment_update": {
		"name": "webset_enrichment_update",
		"label": "Update Enrichment",
		"summary": "Update Enrichment",
		"schemaKeys": []
	},
	"webset_enrichment_delete": {
		"name": "webset_enrichment_delete",
		"label": "Delete Enrichment",
		"summary": "Delete Enrichment",
		"schemaKeys": []
	},
	"webset_enrichment_cancel": {
		"name": "webset_enrichment_cancel",
		"label": "Cancel Enrichment",
		"summary": "Cancel Enrichment",
		"schemaKeys": []
	},
	"webset_monitor_create": {
		"name": "webset_monitor_create",
		"label": "Create Monitor",
		"summary": "Create Monitor",
		"schemaKeys": []
	},
	"ai_show_model": {
		"name": "ai_show_model",
		"label": "Show Model",
		"summary": "Show current model selection (autonomous)",
		"schemaKeys": []
	},
	"ai_show_usage": {
		"name": "ai_show_usage",
		"label": "Show Usage",
		"summary": "Show token usage and limits",
		"schemaKeys": []
	},
	"ai_show_tools": {
		"name": "ai_show_tools",
		"label": "Show Tools",
		"summary": "Show available tools",
		"schemaKeys": []
	},
	"ai_show_session": {
		"name": "ai_show_session",
		"label": "Show Session",
		"summary": "Show session info",
		"schemaKeys": []
	},
	"ai_list_artifacts": {
		"name": "ai_list_artifacts",
		"label": "List Artifacts",
		"summary": "List session artifacts",
		"schemaKeys": []
	},
	"ai_switch_model": {
		"name": "ai_switch_model",
		"label": "Switch Model",
		"summary": "Switch session model (requires confirmation)",
		"schemaKeys": []
	},
	"ai_toggle_fast": {
		"name": "ai_toggle_fast",
		"label": "Toggle Fast Mode",
		"summary": "Toggle fast mode (autonomous)",
		"schemaKeys": []
	},
	"ai_toggle_plan": {
		"name": "ai_toggle_plan",
		"label": "Toggle Plan Mode",
		"summary": "Toggle plan mode (autonomous)",
		"schemaKeys": []
	},
	"ai_toggle_advisor": {
		"name": "ai_toggle_advisor",
		"label": "Toggle Advisor",
		"summary": "Toggle advisor (autonomous)",
		"schemaKeys": []
	},
	"ai_retry_turn": {
		"name": "ai_retry_turn",
		"label": "Retry Turn",
		"summary": "Retry last failed turn (requires confirmation)",
		"schemaKeys": []
	},
	"ai_shake_context": {
		"name": "ai_shake_context",
		"label": "Shake Context",
		"summary": "Shake heavy content (autonomous)",
		"schemaKeys": []
	},
	"ai_fork_session": {
		"name": "ai_fork_session",
		"label": "Fork Session",
		"summary": "Fork session (requires confirmation)",
		"schemaKeys": []
	},
	"ai_rename_session": {
		"name": "ai_rename_session",
		"label": "Rename Session",
		"summary": "Rename session (autonomous)",
		"schemaKeys": []
	},
	"ai_toggle_vim": {
		"name": "ai_toggle_vim",
		"label": "Toggle Vim",
		"summary": "Toggle vim mode (autonomous)",
		"schemaKeys": []
	},
	"ai_marketplace": {
		"name": "ai_marketplace",
		"label": "Marketplace",
		"summary": "Browse marketplace (requires confirmation)",
		"schemaKeys": []
	},
	"ai_btw": {
		"name": "ai_btw",
		"label": "BTW",
		"summary": "Ask side question (autonomous)",
		"schemaKeys": []
	},
	"ai_auto_research": {
		"name": "ai_auto_research",
		"label": "Auto Research",
		"summary": "Autonomous multi-step research (search → read → compile)",
		"schemaKeys": []
	},
	"ai_show_goal": {
		"name": "ai_show_goal",
		"label": "Show Goal",
		"summary": "Show current goal",
		"schemaKeys": []
	},
	"ai_list_cron": {
		"name": "ai_list_cron",
		"label": "List Cron",
		"summary": "List cron jobs",
		"schemaKeys": []
	},
	"ai_list_mcp": {
		"name": "ai_list_mcp",
		"label": "List MCP",
		"summary": "List MCP servers",
		"schemaKeys": []
	},
	"ai_list_plugins": {
		"name": "ai_list_plugins",
		"label": "List Plugins",
		"summary": "List plugins",
		"schemaKeys": []
	},
	"ai_list_schedule": {
		"name": "ai_list_schedule",
		"label": "List Schedule",
		"summary": "List schedules",
		"schemaKeys": []
	},
	"ai_goal": {
		"name": "ai_goal",
		"label": "Goal Mode",
		"summary": "Set/pause/resume/drop goal (autonomous)",
		"schemaKeys": []
	},
	"ai_autonomous": {
		"name": "ai_autonomous",
		"label": "Autonomous Mode",
		"summary": "Manage autonomous mode (requires confirmation)",
		"schemaKeys": []
	},
	"ai_loop": {
		"name": "ai_loop",
		"label": "Loop Mode",
		"summary": "Toggle loop mode (autonomous)",
		"schemaKeys": []
	},
	"ai_cron_manage": {
		"name": "ai_cron_manage",
		"label": "Manage Cron",
		"summary": "Manage recurring cron automations (requires confirmation on writes)",
		"schemaKeys": []
	},
	"ai_mcp_manage": {
		"name": "ai_mcp_manage",
		"label": "Manage MCP",
		"summary": "Manage MCP servers (requires confirmation)",
		"schemaKeys": []
	},
	"ai_plugin_manage": {
		"name": "ai_plugin_manage",
		"label": "Manage Plugins",
		"summary": "Manage plugins (requires confirmation)",
		"schemaKeys": []
	},
	"ai_refine": {
		"name": "ai_refine",
		"label": "Refine",
		"summary": "Refine prompts/memories (requires confirmation)",
		"schemaKeys": []
	},
	"ai_force_tool": {
		"name": "ai_force_tool",
		"label": "Force Tool",
		"summary": "Force tool for next turn (requires confirmation)",
		"schemaKeys": []
	},
	"ai_review": {
		"name": "ai_review",
		"label": "Code Review",
		"summary": "Interactive code review launcher (autonomous)",
		"schemaKeys": []
	},
	"ai_green": {
		"name": "ai_green",
		"label": "CI Green",
		"summary": "Iterate on CI failures until green",
		"schemaKeys": []
	},
	"ai_commit": {
		"name": "ai_commit",
		"label": "Commit Changes",
		"summary": "Stage and commit changes (autonomous)",
		"schemaKeys": []
	},
	"ai_commit_push_pr": {
		"name": "ai_commit_push_pr",
		"label": "Commit Push PR",
		"summary": "Commit, push, and create PR (autonomous)",
		"schemaKeys": []
	},
	"ai_diff": {
		"name": "ai_diff",
		"label": "Show Diff",
		"summary": "Show uncommitted diff",
		"schemaKeys": []
	},
	"ai_autoresearch_cmd": {
		"name": "ai_autoresearch_cmd",
		"label": "Autoresearch Command",
		"summary": "Run autoresearch command (autonomous)",
		"schemaKeys": []
	},
	"ai_thinking_steps": {
		"name": "ai_thinking_steps",
		"label": "Thinking Steps",
		"summary": "Toggle thinking steps display",
		"schemaKeys": []
	},
	"ai_eval_stats": {
		"name": "ai_eval_stats",
		"label": "Eval Stats",
		"summary": "Show eval benchmark stats",
		"schemaKeys": []
	},
	"ai_execute_slash": {
		"name": "ai_execute_slash",
		"label": "Execute Custom Slash Command",
		"summary": "Execute custom/extension slash command (requires confirmation)",
		"schemaKeys": []
	},
	"ai_tan": {
		"name": "ai_tan",
		"label": "TAN",
		"summary": "Run tangential work (requires confirmation)",
		"schemaKeys": []
	},
	"ai_omfg": {
		"name": "ai_omfg",
		"label": "OMFG",
		"summary": "Create rule from complaint (autonomous)",
		"schemaKeys": []
	},
	"ai_ferment": {
		"name": "ai_ferment",
		"label": "Ferment",
		"summary": "Start ferment workflow (requires confirmation)",
		"schemaKeys": []
	},
	"ai_export_dump": {
		"name": "ai_export_dump",
		"label": "Export/Dump/Share",
		"summary": "Export/dump/share session (requires confirmation)",
		"schemaKeys": []
	},
	"ai_copy": {
		"name": "ai_copy",
		"label": "Copy",
		"summary": "Copy to clipboard (autonomous)",
		"schemaKeys": []
	},
	"ai_schedule_manage": {
		"name": "ai_schedule_manage",
		"label": "Manage Schedules",
		"summary": "Manage schedules (requires confirmation)",
		"schemaKeys": []
	},
	"ai_swarm_watch": {
		"name": "ai_swarm_watch",
		"label": "Swarm Narrator & Monitor",
		"summary": "Monitor swarm/subagent progress and detect stalled workers",
		"schemaKeys": []
	},
	"render_widget": {
		"name": "render_widget",
		"label": "Render Interactive Widget",
		"summary": "Generate and serve an interactive HTML/JS/CSS widget or sandboxed MCP App view",
		"schemaKeys": []
	},
	"colab": {
		"name": "colab",
		"label": "Google Colab",
		"summary": "Cloud GPU/TPU workstation & 5TB Google Drive workspace on Colab (cells, shell, sync, background jobs, Browsercast)",
		"schemaKeys": []
	},
	"list_resources": {
		"name": "list_resources",
		"label": "List MCP Resources",
		"summary": "List available MCP server resources and URI templates",
		"schemaKeys": []
	},
	"read_resource": {
		"name": "read_resource",
		"label": "Read MCP Resource",
		"summary": "Read a specific resource from a connected MCP server",
		"schemaKeys": []
	},
	"swarm": {
		"name": "swarm",
		"label": "Native Swarm",
		"summary": "Spawn, monitor, hot-swap models on, and coordinate a Native Swarm team",
		"schemaKeys": []
	},
	"post_message": {
		"name": "post_message",
		"label": "Post Swarm Message",
		"summary": "Post a message with @mentions or @#channel tags to the shared swarm board",
		"schemaKeys": []
	},
	"read_board": {
		"name": "read_board",
		"label": "Read Swarm Board",
		"summary": "Read messages and roster status from the shared swarm blackboard",
		"schemaKeys": []
	},
	"swarm_wait": {
		"name": "swarm_wait",
		"label": "Wait for Swarm Wakeup",
		"summary": "Sleep at zero token cost until a swarm @mention or broadcast wakes you",
		"schemaKeys": []
	},
	"ai_browser": {
		"name": "ai_browser",
		"label": "Browser Mode",
		"summary": "Toggle browser mode (requires confirmation)",
		"schemaKeys": []
	},
	"ai_ssh": {
		"name": "ai_ssh",
		"label": "Manage SSH",
		"summary": "Manage SSH hosts (requires confirmation)",
		"schemaKeys": []
	},
	"ai_connect": {
		"name": "ai_connect",
		"label": "Connect",
		"summary": "Connect to platform (requires confirmation)",
		"schemaKeys": []
	},
	"ai_changelog": {
		"name": "ai_changelog",
		"label": "Changelog",
		"summary": "Show changelog (autonomous)",
		"schemaKeys": []
	},
	"ssh": {
		"name": "ssh",
		"label": "SSH",
		"summary": "Execute a command on a remote host over SSH",
		"schemaKeys": [
			"command",
			"host"
		]
	},
	"irc": {
		"name": "irc",
		"label": "IRC",
		"summary": "Send and receive messages between agents",
		"schemaKeys": [
			"await",
			"body",
			"op",
			"replyTo",
			"timeoutMs",
			"to"
		]
	},
	"bot": {
		"name": "bot",
		"label": "Bot",
		"summary": "Coordinate persistent Aery bots (@mailbot, @geobot, @jobbot, @socialbot, custom): delegate scoped bot turns, dashboard, create/pause/resume, memory, approvals, and bot-to-bot handoffs",
		"schemaKeys": [
			"action",
			"handle",
			"from_handle",
			"task",
			"wait",
			"model",
			"key",
			"value",
			"action_type",
			"summary",
			"payload",
			"artifacts",
			"approval_id",
			"handoff_id",
			"content",
			"channel"
		]
	}
};
