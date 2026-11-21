/**
 * Start a Gemini Multimodal Live Screen Sharing & Voice session (`aery live`).
 *
 * Uses LiveSessionController for:
 * - Always-listening hands-free PipeWire voice (16kHz mic -> 24kHz speaker + instant barge-in).
 * - True JPEG in-memory screen/window/camera sharing.
 * - Real-time desktop_control tool execution.
 * - Interactive hotkeys: [m] mute, [s] cycle screen source, [q] quit.
 */
import { DEFAULT_GEMINI_LIVE_MODEL } from "@aryee337/aery-ai";
import { Command, Flags } from "@aryee337/aery-utils/cli";
import chalk from "chalk";
import { AuthStorage } from "../session/auth-storage";
import { LiveSessionController, type LiveTranscriptEvent } from "../voice/live-session";
import type { LiveScreenSource } from "../voice/screen-feeder";

const VALID_SOURCES = new Set<LiveScreenSource>(["full", "window", "camera", "off"]);

export default class LiveCommand extends Command {
	static description = "Start a real-time Gemini Multimodal Live screen sharing and voice session";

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
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(LiveCommand);

		const requestedSource = flags["no-screen"] ? "off" : (flags.source as LiveScreenSource);
		const source: LiveScreenSource = VALID_SOURCES.has(requestedSource) ? requestedSource : "full";
		const fps = Number(flags.fps) || 1.0;

		const authStorage = await AuthStorage.create();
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
			console.log(chalk.green.bold("Live session active! Speak naturally - interrupt anytime."));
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
