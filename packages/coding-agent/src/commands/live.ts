/**
 * Start a Gemini Multimodal Live Screen Sharing & Voice session (`aery live`).
 *
 * Uses LiveSessionController for:
 * - Always-listening hands-free PipeWire voice (16kHz mic -> 24kHz speaker + instant barge-in).
 * - True JPEG in-memory screen/window/camera sharing.
 * - Full DesktopControlTool PC control (windows, workspaces, apps, clicks, typing, accessibility).
 * - Interactive hotkeys: [m] mute, [s] cycle screen source, [q] quit.
 * - Systemd user daemon management: --install-service, --start-service, --stop-service, --service-status, --uninstall-service.
 * - Global signals for hotkey control in background mode: SIGUSR1 toggles mute, SIGUSR2 cycles screen source.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_GEMINI_LIVE_MODEL } from "@aryee337/aery-ai";
import { getAgentDbPath } from "@aryee337/aery-utils/dirs";
import { Command, Flags } from "@aryee337/aery-utils/cli";
import chalk from "chalk";
import { AuthStorage } from "../session/auth-storage";
import { LiveSessionController, type LiveTranscriptEvent } from "../voice/live-session";
import type { LiveScreenSource } from "../voice/screen-feeder";

const VALID_SOURCES = new Set<LiveScreenSource>(["full", "window", "camera", "off"]);
const SYSTEMD_SERVICE_NAME = "aery-live.service";

export function getAeryLiveServicePath(): string {
	return path.join(os.homedir(), ".config", "systemd", "user", SYSTEMD_SERVICE_NAME);
}

export function buildAeryLiveServiceUnit(options: {
	execPath?: string;
	source?: LiveScreenSource;
	fps?: number;
	voice?: string;
	enableTools?: boolean;
} = {}): string {
	const execPath = options.execPath || path.join(os.homedir(), ".npm-global", "bin", "aery");
	const source = options.source ?? "full";
	const fps = options.fps ?? 1.0;
	const voice = options.voice ?? "Aoede";
	const toolsFlag = options.enableTools === false ? " --no-tools" : "";
	const execLine = `${execPath} live --source ${source} --fps ${fps} --voice ${voice}${toolsFlag}`;
	const userPath = process.env.PATH || "/usr/local/bin:/usr/bin:/bin";

	return [
		"[Unit]",
		"Description=Aery Gemini Multimodal Live Background Assistant (Voice + Screen + PC Control)",
		"After=graphical-session.target pipewire.service pipewire-pulse.service",
		"Wants=graphical-session.target",
		"",
		"[Service]",
		"Type=simple",
		`ExecStart=${execLine}`,
		"Restart=on-failure",
		"RestartSec=3",
		`Environment=PATH=${userPath}`,
		"PassEnvironment=DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS HYPRLAND_INSTANCE_SIGNATURE SWAYSOCK GEMINI_API_KEY GOOGLE_API_KEY",
		"NoNewPrivileges=true",
		"MemoryMax=768M",
		"",
		"[Install]",
		"WantedBy=graphical-session.target",
		"",
	].join("\n");
}

function runSystemctlUser(args: string[]): { ok: boolean; output: string } {
	const res = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
	return {
		ok: res.status === 0,
		output: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim(),
	};
}

export default class LiveCommand extends Command {
	static description = "Start a real-time Gemini Multimodal Live screen sharing, voice, and PC control session";

	static flags = {
		model: Flags.string({
			char: "m",
			description: "Gemini Live model to use",
			default: DEFAULT_GEMINI_LIVE_MODEL,
		}),
		fps: Flags.string({
			description: "Screen sharing frame rate (FPS: 0.2 to 5.0)",
			default: "1.0",
		}),
		voice: Flags.string({
			description: "Voice preset (Puck, Charon, Kore, Fenrir, Aoede, Leda, Orpheus, Zephyr)",
			default: "Aoede",
		}),
		source: Flags.string({
			description: "Visual source: full, window, camera, or off",
			default: "full",
		}),
		"no-screen": Flags.boolean({
			description: "Disable continuous screen streaming (alias for --source=off)",
			default: false,
		}),
		"no-tools": Flags.boolean({
			description: "Disable desktop_control tool execution during live session",
			default: false,
		}),
		"install-service": Flags.boolean({
			description: "Install systemd --user background service (~/.config/systemd/user/aery-live.service)",
			default: false,
		}),
		"start-service": Flags.boolean({
			description: "Start the background aery-live.service daemon",
			default: false,
		}),
		"stop-service": Flags.boolean({
			description: "Stop the background aery-live.service daemon",
			default: false,
		}),
		"service-status": Flags.boolean({
			description: "Show status of the background aery-live.service daemon",
			default: false,
		}),
		"uninstall-service": Flags.boolean({
			description: "Stop, disable, and remove the background aery-live.service daemon",
			default: false,
		}),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(LiveCommand);

		const requestedSource = flags["no-screen"] ? "off" : (flags.source as LiveScreenSource);
		const source: LiveScreenSource = VALID_SOURCES.has(requestedSource) ? requestedSource : "full";
		const fps = Number(flags.fps) || 1.0;

		if (flags["install-service"]) {
			const servicePath = getAeryLiveServicePath();
			fs.mkdirSync(path.dirname(servicePath), { recursive: true });
			fs.writeFileSync(
				servicePath,
				buildAeryLiveServiceUnit({ source, fps, voice: flags.voice, enableTools: !flags["no-tools"] }),
				"utf8",
			);
			const reload = runSystemctlUser(["daemon-reload"]);
			console.log(chalk.green(`Installed ${servicePath}`));
			if (!reload.ok) {
				console.log(chalk.yellow(`systemctl --user daemon-reload: ${reload.output}`));
			}
			console.log(chalk.dim("Start anytime:   aery live --start-service  (or systemctl --user start aery-live)"));
			console.log(chalk.dim("Stop anytime:    aery live --stop-service   (or systemctl --user stop aery-live)"));
			console.log(chalk.dim("Toggle mute:     pkill -USR1 -f 'aery live'"));
			console.log(chalk.dim("Switch screen:   pkill -USR2 -f 'aery live'"));
			return;
		}

		if (flags["start-service"]) {
			const res = runSystemctlUser(["start", SYSTEMD_SERVICE_NAME]);
			console.log(res.ok ? chalk.green("Started aery-live.service in background.") : chalk.red(res.output));
			return;
		}

		if (flags["stop-service"]) {
			const res = runSystemctlUser(["stop", SYSTEMD_SERVICE_NAME]);
			console.log(res.ok ? chalk.yellow("Stopped aery-live.service.") : chalk.red(res.output));
			return;
		}

		if (flags["service-status"]) {
			const res = runSystemctlUser(["status", "--no-pager", SYSTEMD_SERVICE_NAME]);
			console.log(res.output || (res.ok ? "active" : "inactive"));
			return;
		}

		if (flags["uninstall-service"]) {
			runSystemctlUser(["stop", SYSTEMD_SERVICE_NAME]);
			runSystemctlUser(["disable", SYSTEMD_SERVICE_NAME]);
			const servicePath = getAeryLiveServicePath();
			if (fs.existsSync(servicePath)) fs.unlinkSync(servicePath);
			runSystemctlUser(["daemon-reload"]);
			console.log(chalk.yellow(`Removed ${servicePath}`));
			return;
		}

		const authStorage = await AuthStorage.create(getAgentDbPath());
		await authStorage.reload();
		const session = new LiveSessionController({
			authStorage,
			model: flags.model,
			voice: flags.voice,
			fps,
			source,
			enableTools: !flags["no-tools"],
		});

		console.log(chalk.cyan.bold("Initializing Aery Gemini Live Session..."));
		console.log(
			chalk.dim(
				`Model: ${flags.model} | Voice: ${flags.voice} | Source: ${source} (${fps} FPS) | Tools: ${!flags["no-tools"]}`,
			),
		);

		session.on("ready", () => {
			console.log(chalk.green.bold(`Live session active (${session.activeBackend})! Speak naturally - interrupt anytime.`));
			console.log(chalk.dim("Controls: [m] Mute/Unmute mic | [s] Switch screen (full/window/camera/off) | [q] Quit\n"));
		});

		session.on("transcript", (ev: LiveTranscriptEvent) => {
			if (ev.role === "user") {
				console.log(chalk.cyan(`You: ${ev.text}`));
			} else {
				process.stdout.write(chalk.white(ev.text));
			}
		});

		session.on("turnComplete", () => {
			process.stdout.write("\n");
		});

		session.on("interrupted", () => {
			console.log(chalk.dim("\n[Interrupted]"));
		});

		session.on("toolStart", (info: { name: string; args: Record<string, unknown> }) => {
			console.log(chalk.magenta(`\n[Tool] ${info.name}(${JSON.stringify(info.args)})`));
		});

		session.on("warning", (err: Error) => {
			console.error(chalk.yellow(`[Live warning] ${err.message || String(err)}`));
		});

		session.on("error", (err: Error) => {
			console.error(chalk.red(`[Live error] ${err.message || String(err)}`));
		});

		const cleanupStdin = () => {
			if (process.stdin.isTTY) {
				try {
					process.stdin.setRawMode(false);
					process.stdin.pause();
				} catch {}
			}
		};

		const shutdown = () => {
			cleanupStdin();
			console.log(chalk.dim("\nDisconnecting Gemini Live session..."));
			session.stop();
			process.exit(0);
		};

		session.on("close", (event: { code?: number; reason?: string }) => {
			cleanupStdin();
			console.log(chalk.yellow(`\nGemini Live disconnected (${event?.code ?? 1000}: ${event?.reason || "closed"})`));
			process.exit(0);
		});

		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
		process.on("SIGUSR1", () => {
			const muted = session.toggleMute();
			console.log(chalk.yellow(`\n[SIGUSR1: Mic ${muted ? "MUTED" : "LIVE"}]`));
		});
		process.on("SIGUSR2", () => {
			const next = session.cycleScreenSource();
			console.log(chalk.cyan(`\n[SIGUSR2: Visual source -> ${next}]`));
		});

		if (process.stdin.isTTY) {
			process.stdin.setRawMode(true);
			process.stdin.resume();
			process.stdin.setEncoding("utf8");
			process.stdin.on("data", (key: string) => {
				if (key === "\u0003" || key.toLowerCase() === "q") {
					shutdown();
				} else if (key.toLowerCase() === "m") {
					const muted = session.toggleMute();
					console.log(chalk.yellow(`\n[Mic ${muted ? "MUTED" : "LIVE"}]`));
				} else if (key.toLowerCase() === "s") {
					const next = session.cycleScreenSource();
					console.log(chalk.cyan(`\n[Visual source: ${next}]`));
				}
			});
		}

		try {
			await session.start();
		} catch (err: unknown) {
			cleanupStdin();
			console.error(chalk.red(`Failed to start Gemini Live: ${err instanceof Error ? err.message : String(err)}`));
			process.exit(1);
		}

		await new Promise(() => {});
	}
}
