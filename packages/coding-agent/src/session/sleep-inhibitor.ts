/**
 * Per-task Linux sleep inhibitor (`systemd-inhibit --what=sleep --mode=block`).
 *
 * Keeps the laptop awake while Aery is actively executing a turn so long-running
 * tasks (builds, Colab GPU runs, research, /goal) never pause mid-way when the
 * idle suspend timeout fires. Because only `sleep` (not `idle`) is inhibited,
 * the screen still dims, locks, and powers off normally.
 *
 * When Aery finishes while the screen is locked/unattended, it releases the
 * inhibitor and schedules a 5-minute grace timer: if the user hasn't unlocked
 * the screen or started a new task after 5 minutes, it suspends the laptop cleanly.
 */

export interface SleepInhibitorDeps {
	platform?: NodeJS.Platform;
	spawnInhibitor?: (why: string) => { kill: () => void };
	isScreenLocked?: () => Promise<boolean>;
	triggerSuspend?: () => Promise<void>;
	postTaskSuspendDelayMs?: number;
}

const DEFAULT_POST_TASK_SUSPEND_DELAY_MS = 5 * 60 * 1000; // 5 minutes

async function defaultIsScreenLocked(): Promise<boolean> {
	// 1. Fast check for Wayland/Hyprland hyprlock process
	try {
		const proc = Bun.spawn(["pidof", "hyprlock"], { stdout: "ignore", stderr: "ignore" });
		if ((await proc.exited) === 0) return true;
	} catch {
		// pidof or hyprlock not available; fall through to loginctl
	}

	// 2. Portable systemd-logind LockedHint check
	try {
		const sessionId = process.env.XDG_SESSION_ID?.trim() || "auto";
		const proc = Bun.spawn(["loginctl", "show-session", sessionId, "-p", "LockedHint"], {
			stdout: "pipe",
			stderr: "ignore",
		});
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		if (code === 0 && /LockedHint=yes/i.test(out)) return true;
	} catch {
		// loginctl unavailable
	}

	return false;
}

function defaultSpawnInhibitor(why: string): { kill: () => void } {
	const proc = Bun.spawn(
		[
			"systemd-inhibit",
			"--what=sleep",
			"--mode=block",
			"--who=Aery",
			`--why=${why}`,
			"sleep",
			"infinity",
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	proc.unref?.();
	return {
		kill: () => {
			try {
				proc.kill();
			} catch {
				// Ignore already-exited inhibitor
			}
		},
	};
}

async function defaultTriggerSuspend(): Promise<void> {
	try {
		const proc = Bun.spawn(["systemctl", "suspend"], { stdout: "ignore", stderr: "ignore" });
		await proc.exited;
	} catch {
		// Ignore if systemctl unavailable or blocked by another inhibitor
	}
}

export class SleepInhibitor {
	readonly #platform: NodeJS.Platform;
	readonly #spawnInhibitor: (why: string) => { kill: () => void };
	readonly #isScreenLocked: () => Promise<boolean>;
	readonly #triggerSuspend: () => Promise<void>;
	readonly #postTaskSuspendDelayMs: number;

	#activeCount = 0;
	#inhibitorHandle: { kill: () => void } | null = null;
	#postTaskSuspendTimer: ReturnType<typeof setTimeout> | null = null;
	#exitHookRegistered = false;
	#disposed = false;

	constructor(deps: SleepInhibitorDeps = {}) {
		this.#platform = deps.platform ?? process.platform;
		this.#spawnInhibitor = deps.spawnInhibitor ?? defaultSpawnInhibitor;
		this.#isScreenLocked = deps.isScreenLocked ?? defaultIsScreenLocked;
		this.#triggerSuspend = deps.triggerSuspend ?? defaultTriggerSuspend;
		this.#postTaskSuspendDelayMs = deps.postTaskSuspendDelayMs ?? DEFAULT_POST_TASK_SUSPEND_DELAY_MS;
	}

	get isActive(): boolean {
		return this.#activeCount > 0;
	}

	get hasPendingSuspend(): boolean {
		return this.#postTaskSuspendTimer !== null;
	}

	#isEnabled(): boolean {
		if (this.#disposed) return false;
		if (this.#platform !== "linux") return false;
		if (process.env.AERY_DISABLE_SLEEP_INHIBIT === "1") return false;
		return true;
	}

	#ensureExitCleanup(): void {
		if (this.#exitHookRegistered) return;
		this.#exitHookRegistered = true;
		process.once("exit", () => {
			this.#releaseHandleOnly();
		});
	}

	#cancelPendingSuspend(): void {
		if (this.#postTaskSuspendTimer) {
			clearTimeout(this.#postTaskSuspendTimer);
			this.#postTaskSuspendTimer = null;
		}
	}

	#releaseHandleOnly(): void {
		if (this.#inhibitorHandle) {
			try {
				this.#inhibitorHandle.kill();
			} catch {
				// Ignore
			}
			this.#inhibitorHandle = null;
		}
	}

	/**
	 * Acquire the sleep inhibitor for an active agent turn/task.
	 * Safe to call multiple times (reference-counted).
	 */
	acquire(why = "Aery is executing an active task"): void {
		if (!this.#isEnabled()) return;
		this.#cancelPendingSuspend();
		this.#activeCount += 1;
		if (this.#activeCount === 1 && !this.#inhibitorHandle) {
			this.#ensureExitCleanup();
			try {
				this.#inhibitorHandle = this.#spawnInhibitor(why);
			} catch {
				// Ignore if systemd-inhibit is unavailable on this Linux distro
				this.#inhibitorHandle = null;
			}
		}
	}

	/**
	 * Release one active reference. When the last active task finishes, releases the
	 * sleep inhibitor and, if the screen is currently locked/unattended, schedules
	 * system suspend after 5 minutes (cancelled automatically if the user unlocks
	 * or starts another task).
	 */
	release(): void {
		if (this.#activeCount <= 0) return;
		this.#activeCount -= 1;
		if (this.#activeCount > 0) return;

		this.#releaseHandleOnly();
		if (!this.#isEnabled()) return;

		void this.#scheduleSuspendIfLocked();
	}

	async #scheduleSuspendIfLocked(): Promise<void> {
		if (this.#disposed || this.#activeCount > 0) return;
		const locked = await this.#isScreenLocked().catch(() => false);
		if (!locked || this.#disposed || this.#activeCount > 0) return;

		this.#cancelPendingSuspend();
		const timer = setTimeout(() => {
			this.#postTaskSuspendTimer = null;
			if (this.#disposed || this.#activeCount > 0) return;
			void this.#isScreenLocked()
				.then(stillLocked => {
					if (stillLocked && !this.#disposed && this.#activeCount === 0) {
						return this.#triggerSuspend();
					}
				})
				.catch(() => {});
		}, this.#postTaskSuspendDelayMs);
		timer.unref?.();
		this.#postTaskSuspendTimer = timer;
	}

	dispose(): void {
		this.#disposed = true;
		this.#activeCount = 0;
		this.#cancelPendingSuspend();
		this.#releaseHandleOnly();
	}
}
