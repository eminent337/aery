Execute a command in the workspace (builds, tests, lints, package managers, git operations, daemons, background tasks).

<instruction>
- Prefer `run_command` as the default tool for standard non-interactive workspace commands.
- `CommandLine`: exact shell command string to execute.
- `toolSummary`: brief 2-5 word noun phrase describing the task (e.g. "Run test suite", "Build workspace package").
- `WaitMsBeforeAsync`: millisecond threshold before long-running commands automatically transition to managed background tasks (500–10000ms; default 10000).
- `IsDaemon`: set to `true` for standing background services, dev servers, or watchers.
- When interactive terminal input (passwords, sudo, prompts) is needed, use `bash` with `pty: true` instead.
</instruction>

<critical>
- NEVER use Linux coreutils (`cat`, `head`, `tail`, `less`, `more`, `ls`, `grep`, `rg`, `awk`, `sed`, `find`, `fd`, etc.) when a dedicated tool suffices — ALWAYS prefer `read`, `search`, `find`, `edit`, `write`.
- NEVER pipe through `| head -n N` or `| tail -n N` — output is already truncated with the full result available via `artifact://<id>`.
- NEVER redirect with `2>&1` or `2>/dev/null` — stdout and stderr are already merged.
</critical>
