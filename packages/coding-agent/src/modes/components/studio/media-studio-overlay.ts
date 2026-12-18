/**
 * AERY Media Studio — standalone full-screen image & video generation studio.
 *
 * Opened via `/studio` or `F2`. Uses fixed-geometry layout (zero shifting/floating),
 * Yazi-style async viewport-scaled image/poster previews with LRU caching, and
 * timg/mpv-style flicker-free async `VideoPlayer` streaming.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Readable } from "node:stream";
import {
	Container,
	encodeKittyDeleteImage,
	getCellDimensions,
	Image,
	ImageProtocol,
	matchesKey,
	TERMINAL,
	truncateToWidth,
	visibleWidth,
} from "@aryee337/aery-tui";
import { acquireStableImageId } from "@aryee337/aery-tui/kitty-graphics";
import { enumerateImageCandidates } from "../../../tools/image-gen";
import { enumerateVideoCandidates } from "../../../tools/video-gen";
import { theme } from "../../theme/theme.js";
import { VideoPlayer, type VideoPlayerTheme } from "../video-player.js";
import { MediaStateManager } from "./media-state.js";
import type { MediaGalleryItem } from "./media-types.js";
import { StudioMediaPanel } from "./studio-media-panel.js";

/** Mime type from file extension (Record per house rules). */
const EXT_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
};

const MAX_PREVIEW_CACHE_ENTRIES = 32;
const SMALL_PNG_FASTPATH_BYTES = 64 * 1024;

interface CachedPreviewEntry {
	b64: string;
	widthPx?: number;
	heightPx?: number;
}

export class AeryMediaStudioOverlay extends Container {
	#mediaPanel: StudioMediaPanel;
	#mediaUnsubscribe?: () => void;
	#videoPlayer?: VideoPlayer;
	#playerKeyListener?: (data: string) => { consume?: boolean } | undefined;
	/** Cached preview Image for the currently selected gallery image or video poster. */
	#previewImage?: Image;
	#previewPath?: string;
	#previewTargetKey?: string;
	#previewSeq = 0;
	#previewLoading = false;
	#previewProc?: ChildProcessByStdio<null, Readable, Readable>;
	#previewCache = new Map<string, CachedPreviewEntry>();
	#hasHeroKittyPlaced = false;
	#lastRenderWidth = 100;
	/** Guard so alt+m doesn't stack overlapping enumerations. */
	#enumerating = false;
	onClose?: () => void;
	onRequestRender?: () => void;

	get isPickerOpen(): boolean {
		return this.#mediaPanel.isPickerOpen;
	}

	constructor() {
		super();
		const mediaManager = MediaStateManager.instance();
		this.#mediaPanel = new StudioMediaPanel(mediaManager.getSnapshot(), {
			onGenerate: (kind, prompt) => {
				mediaManager.enqueue({ kind, subject: prompt });
			},
			onMoveSelection: delta => {
				if (this.#videoPlayer) {
					this.#closeVideoPlayer();
				}
				mediaManager.moveSelection(delta);
			},
			onOpenInPlayer: (videoPath: string) => {
				void this.#openInPlayer(videoPath);
			},
			onPickModel: label => {
				this.#applyModelPick(label);
			},
		});

		this.#mediaUnsubscribe = mediaManager.subscribe(() => {
			const snap = MediaStateManager.instance().getSnapshot();
			this.#mediaPanel.updateSnapshot(snap);
			const selected = snap.gallery[snap.selectedIndex];
			if (!this.#videoPlayer) {
				this.#loadPreview(selected);
			}
			this.onRequestRender?.();
		});

		this.#loadPreview(mediaManager.getSnapshot().gallery[mediaManager.getSnapshot().selectedIndex]);
	}

	dispose(): void {
		this.#mediaUnsubscribe?.();
		this.#mediaUnsubscribe = undefined;
		this.#cancelPreviewProcess();
		this.#closeVideoPlayer();
		this.#deleteHeroKittyPlacement();
		this.#previewCache.clear();
	}

	#cancelPreviewProcess(): void {
		if (this.#previewProc) {
			try {
				this.#previewProc.kill("SIGKILL");
			} catch {}
			this.#previewProc = undefined;
		}
		this.#previewLoading = false;
	}

	#deleteHeroKittyPlacement(): void {
		if (!this.#hasHeroKittyPlaced) return;
		this.#hasHeroKittyPlaced = false;
		if (TERMINAL.imageProtocol === ImageProtocol.Kitty && process.stdout.isTTY) {
			try {
				process.stdout.write(encodeKittyDeleteImage(acquireStableImageId("studio:hero-preview")));
			} catch {
				// Best-effort cleanup
			}
		}
	}

	#computeHeroBounds(width: number, termHeight: number): { heroRows: number; maxCols: number; maxImageRows: number } {
		const bottomCount = this.#mediaPanel.isPickerOpen
			? 2 + this.#mediaPanel.renderPickerLines().length + 3 + 3
			: 8; // meta(2) + status(1) + prompt(2) + footer(3)
		const heroRows = Math.max(4, termHeight - 3 - bottomCount);
		const innerW = Math.max(20, width - 4);
		const maxCols = Math.min(80, Math.max(16, innerW - 2));
		const maxImageRows = Math.max(4, heroRows - 2);
		return { heroRows, maxCols, maxImageRows };
	}

	/** Open a completed video in the inline flicker-free streaming player. */
	async #openInPlayer(videoPath: string): Promise<void> {
		this.#cancelPreviewProcess();
		this.#previewImage = undefined;
		this.#previewPath = undefined;
		this.#previewTargetKey = undefined;
		this.#deleteHeroKittyPlacement();
		this.#closeVideoPlayer();

		const termHeight = process.stdout.rows || 40;
		const { maxCols, heroRows } = this.#computeHeroBounds(this.#lastRenderWidth, termHeight);
		const playerTheme: VideoPlayerTheme = {
			fallbackColor: (s: string) => theme.fg("toolOutput", s),
			accentColor: (s: string) => theme.fg("accent", s),
			dimColor: (s: string) => theme.fg("toolOutput", s),
			successColor: (s: string) => theme.fg("success", s),
		};
		const player = new VideoPlayer(videoPath, playerTheme, {
			maxWidthCells: maxCols,
			maxHeightCells: Math.max(4, heroRows - 3),
			imageKey: `studio:vplayer:${videoPath}`,
			enableAltRRestart: false,
		});
		this.#videoPlayer = player;
		const setup = await player.start({
			addInputListener: listener => {
				this.#playerKeyListener = listener;
				return () => {
					if (this.#playerKeyListener === listener) this.#playerKeyListener = undefined;
				};
			},
			requestRender: () => this.onRequestRender?.(),
		});
		if (!setup.ready && this.#videoPlayer === player) {
			this.#closeVideoPlayer();
		}
		this.onRequestRender?.();
	}

	#closeVideoPlayer(): void {
		this.#videoPlayer?.close();
		this.#videoPlayer = undefined;
		this.#playerKeyListener = undefined;
	}

	/** Open selected media externally (`mpv` for video with full audio, `xdg-open` for image). */
	#openExternal(item: MediaGalleryItem | undefined): void {
		if (!item) return;
		try {
			const cmd = item.kind === "video" ? "mpv" : process.platform === "darwin" ? "open" : "xdg-open";
			const args = item.kind === "video" ? ["--force-window=yes", item.path] : [item.path];
			const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
			child.unref();
		} catch {
			// Ignore launcher unavailability in headless environments.
		}
	}

	/** alt+m: enumerate live candidates and open the in-panel model picker. */
	async #openModelPicker(): Promise<void> {
		if (this.#enumerating) return;
		if (this.#mediaPanel.isPickerOpen) {
			this.#mediaPanel.closePicker();
			this.onRequestRender?.();
			return;
		}
		const kind = this.#mediaPanel.getMode();
		const spec = MediaStateManager.instance().getContextSpec();
		if (!spec) {
			this.#mediaPanel.openPicker(["auto (best free)"]);
			this.onRequestRender?.();
			return;
		}
		this.#enumerating = true;
		try {
			const candidates =
				kind === "image"
					? await enumerateImageCandidates(spec.modelRegistry, undefined, spec.sessionId)
					: await enumerateVideoCandidates(spec.modelRegistry, spec.sessionId);
			const items = [
				"auto (best free)",
				...candidates.map(c =>
					kind === "image" ? `${c.provider}${c.modelId ? ` — ${c.modelId}` : ""}` : `${c.provider} — ${c.modelId}`,
				),
			];
			this.#mediaPanel.openPicker(items);
			this.onRequestRender?.();
		} catch {
			// Enumeration is best-effort; keep the studio usable without a picker.
		} finally {
			this.#enumerating = false;
		}
	}

	/** Resolve a picked label back to provider/model and store it in the manager. */
	#applyModelPick(label: string | undefined): void {
		const kind = this.#mediaPanel.getMode();
		const spec = MediaStateManager.instance().getContextSpec();
		if (!label || label === "auto (best free)") {
			MediaStateManager.instance().setModelPick(kind, undefined);
			this.#mediaPanel.setModel(undefined);
			this.onRequestRender?.();
			return;
		}
		if (spec?.modelRegistry) {
			try {
				void Promise.resolve().then(async () => {
					const candidates =
						kind === "image"
							? await enumerateImageCandidates(spec.modelRegistry, undefined, spec.sessionId)
							: await enumerateVideoCandidates(spec.modelRegistry, spec.sessionId);
					const match = candidates.find(c => c.provider + (c.modelId ? ` — ${c.modelId}` : "") === label);
					if (match) {
						const picked = {
							provider: match.provider,
							model: match.modelId ?? match.provider,
						};
						MediaStateManager.instance().setModelPick(kind, picked);
						this.#mediaPanel.setModel(picked.model);
					} else {
						MediaStateManager.instance().setModelPick(kind, undefined);
						this.#mediaPanel.setModel(undefined);
					}
					this.onRequestRender?.();
				});
			} catch {
				// Keep last pick on failure.
			}
		}
	}

	#setCachedPreview(key: string, entry: CachedPreviewEntry): void {
		if (this.#previewCache.has(key)) {
			this.#previewCache.delete(key);
		}
		this.#previewCache.set(key, entry);
		if (this.#previewCache.size > MAX_PREVIEW_CACHE_ENTRIES) {
			const oldest = this.#previewCache.keys().next().value;
			if (oldest !== undefined) this.#previewCache.delete(oldest);
		}
	}

	#buildHeroImage(entry: CachedPreviewEntry, maxCols: number, maxRows: number): Image {
		const dims =
			entry.widthPx && entry.heightPx ? { widthPx: entry.widthPx, heightPx: entry.heightPx } : undefined;
		return new Image(
			entry.b64,
			"image/png",
			{
				fallbackColor: (s: string) => theme.fg("toolOutput", s),
			},
			{
				maxWidthCells: maxCols,
				maxHeightCells: maxRows,
				// Single stable id for the studio hero preview slot: switching
				// gallery items replaces in-place instead of stacking ghost copies.
				imageKey: "studio:hero-preview",
				centerHorizontally: true,
			},
			dims,
		);
	}

	/**
	 * Load a viewport-scaled PNG preview for the selected image OR video poster.
	 * Uses a synchronous fast-path for tiny PNGs (<64KB) and async `ffmpeg` scaling
	 * with LRU caching for real multi-MB images and videos.
	 */
	#loadPreview(item: MediaGalleryItem | undefined): void {
		const termHeight = process.stdout.rows || 40;
		const { maxCols, maxImageRows } = this.#computeHeroBounds(this.#lastRenderWidth, termHeight);
		const cellDims = getCellDimensions();
		const targetPxW = Math.max(64, Math.min(960, Math.floor((maxCols * cellDims.widthPx) / 2) * 2));
		const targetPxH = Math.max(48, Math.min(540, Math.floor((maxImageRows * cellDims.heightPx) / 2) * 2));
		const targetKey = item ? `${item.path}@${targetPxW}x${targetPxH}` : "";

		if (!item) {
			this.#previewSeq++;
			this.#cancelPreviewProcess();
			this.#previewImage = undefined;
			this.#previewPath = undefined;
			this.#previewTargetKey = undefined;
			this.#deleteHeroKittyPlacement();
			return;
		}
		if (targetKey === this.#previewTargetKey && (this.#previewImage || this.#previewLoading)) {
			return;
		}

		this.#previewPath = item.path;
		this.#previewTargetKey = targetKey;
		const seq = ++this.#previewSeq;
		this.#cancelPreviewProcess();

		const cached = this.#previewCache.get(targetKey);
		if (cached) {
			this.#previewImage = this.#buildHeroImage(cached, maxCols, maxImageRows);
			return;
		}

		this.#previewImage = undefined;
		const ext = path.extname(item.path).toLowerCase();
		const mime = EXT_MIME[ext] ?? "image/png";

		// Fast-path for tiny PNGs (and unit test 1px fixtures) so first render is synchronous.
		if (item.kind === "image" && mime === "image/png") {
			try {
				const stat = fs.statSync(item.path);
				if (stat.isFile() && stat.size > 0 && stat.size <= SMALL_PNG_FASTPATH_BYTES) {
					const b64 = fs.readFileSync(item.path).toString("base64");
					const entry: CachedPreviewEntry = { b64 };
					this.#setCachedPreview(targetKey, entry);
					this.#previewImage = this.#buildHeroImage(entry, maxCols, maxImageRows);
					return;
				}
			} catch {
				// Fall through cleanly if missing.
			}
		}

		// Async ffmpeg pipeline: downscales multi-MB images or extracts frame #0 of videos
		// into a crisp PNG sized exactly to the preview box (zero UI freeze).
		this.#previewLoading = true;
		let child: ChildProcessByStdio<null, Readable, Readable>;
		try {
			child = spawn(
				"ffmpeg",
				[
					"-v",
					"error",
					"-i",
					item.path,
					"-frames:v",
					"1",
					"-vf",
					`scale=${targetPxW}:${targetPxH}:force_original_aspect_ratio=decrease`,
					"-f",
					"image2pipe",
					"-vcodec",
					"png",
					"-",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			this.#previewProc = child;
		} catch {
			this.#previewLoading = false;
			return;
		}

		const chunks: Buffer[] = [];
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
		}, 8_000);

		child.stdout.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		child.on("error", () => {
			clearTimeout(timer);
			if (seq === this.#previewSeq) {
				this.#previewLoading = false;
				this.#previewProc = undefined;
				this.onRequestRender?.();
			}
		});
		child.on("close", code => {
			clearTimeout(timer);
			if (seq !== this.#previewSeq) return;
			this.#previewLoading = false;
			if (this.#previewProc === child) this.#previewProc = undefined;
			if (code === 0 && chunks.length > 0) {
				const buf = Buffer.concat(chunks);
				if (buf.length > 0) {
					const entry: CachedPreviewEntry = { b64: buf.toString("base64") };
					this.#setCachedPreview(targetKey, entry);
					if (!this.#videoPlayer) {
						this.#previewImage = this.#buildHeroImage(entry, maxCols, maxImageRows);
						this.onRequestRender?.();
					}
					return;
				}
			}
			// Fallback for PNG images if ffmpeg is absent in constrained test envs.
			if (item.kind === "image" && mime === "image/png") {
				try {
					const buf = fs.readFileSync(item.path);
					if (buf.length > 0) {
						const entry: CachedPreviewEntry = { b64: buf.toString("base64") };
						this.#setCachedPreview(targetKey, entry);
						if (!this.#videoPlayer) {
							this.#previewImage = this.#buildHeroImage(entry, maxCols, maxImageRows);
						}
					}
				} catch {
					// Ignore deleted file.
				}
			}
			this.onRequestRender?.();
		});
	}

	#headerSettingsSummary(mode: "image" | "video"): string {
		const mgr = MediaStateManager.instance();
		if (mode === "image") {
			const s = mgr.imageSettings;
			const model = s.model ?? "auto (best free)";
			const ratio = s.aspectRatio ?? "default";
			return `model: ${model} · ratio ${ratio}`;
		}
		const s = mgr.videoSettings;
		const model = s.model ?? "auto (best free)";
		const ratio = s.ratio ?? "default";
		const len = s.duration === undefined ? "—" : `${s.duration}s`;
		const res = s.resolution ?? "—";
		return `model: ${model} · ratio ${ratio} · len ${len} · res ${res}`;
	}

	/**
	 * Render fixed-geometry fullscreen frame matching `process.stdout.rows` with
	 * zero row shifting between idle / running / failed / preview states.
	 */
	override render(width: number): string[] {
		const termHeight = process.stdout.rows || 40;
		const w = Math.max(40, width);
		this.#lastRenderWidth = w;
		const innerW = Math.max(20, w - 4);
		const snap = MediaStateManager.instance().getSnapshot();
		const mode = this.#mediaPanel.getMode();
		const gallery = snap.gallery;
		const selected = gallery[snap.selectedIndex];

		// Re-ensure preview matches current viewport dimensions when idle.
		if (!this.#videoPlayer && selected) {
			this.#loadPreview(selected);
		}

		const boxRow = (content: string) => {
			const fitted = truncateToWidth(content, w - 2);
			return theme.fg("border", "│") + fitted + " ".repeat(Math.max(0, w - 2 - visibleWidth(fitted))) + theme.fg("border", "│");
		};
		const emptyBoxRow = () => theme.fg("border", `│${" ".repeat(w - 2)}│`);
		const dividerRow = () => theme.fg("border", `├${"─".repeat(w - 2)}┤`);

		// 1. Build fixed Top Header (exact 3 rows)
		const imageTab = mode === "image" ? "[● Image]" : "(  Image )";
		const videoTab = mode === "video" ? "[● Video]" : "(  Video )";
		const settingsText = this.#headerSettingsSummary(mode);
		const titleStr = `╭─ ${theme.bold(theme.fg("accent", "✦ Aery Media Studio"))} `;
		const titleFill = Math.max(0, w - visibleWidth(titleStr) - 1);
		const headerRows = [
			theme.fg("border", `${titleStr}${theme.fg("border", "─".repeat(titleFill))}╮`),
			boxRow(`  ${theme.bold(theme.fg("accent", "✦ Generate"))}   ${imageTab}  ${videoTab}   ${settingsText}`),
			dividerRow(),
		];

		// 2. Build fixed Bottom Chrome BEFORE Hero so Hero height fills the exact remainder.
		const bottomRows: string[] = [];

		// Selected Media Metadata / Filmstrip Pill (exact 2 rows)
		bottomRows.push(dividerRow());
		if (selected) {
			const icon = selected.kind === "image" ? "🖼" : "🎬";
			const hint =
				selected.kind === "video"
					? this.#videoPlayer
						? "alt+x stop · alt+o mpv"
						: "Enter play · alt+o mpv"
					: "alt+o open · alt+g remix";
			const metaStr = ` ${icon} "${selected.prompt.slice(0, 36)}" · ${selected.provider}/${selected.model} [${snap.selectedIndex + 1}/${gallery.length}] · ${hint}`;
			bottomRows.push(boxRow(theme.fg("accent", metaStr)));
		} else {
			bottomRows.push(boxRow(theme.fg("muted", " Gallery: empty — generated images and videos appear here")));
		}

		// Fixed 1-row Activity / Status / Error Ticker (never shifts Hero height)
		const activeJob = snap.jobs.find(j => j.status === "running" || j.status === "queued");
		const latestFailed = [...snap.jobs].reverse().find(j => j.status === "failed");
		const latestDone = [...snap.jobs].reverse().find(j => j.status === "completed");
		if (activeJob) {
			const qIcon = activeJob.status === "running" ? theme.fg("warning", "⚡") : theme.fg("muted", "⏳");
			const note = activeJob.note ?? activeJob.status;
			bottomRows.push(boxRow(` ${qIcon} ${activeJob.kind}: "${activeJob.subject.slice(0, 32)}" — ${note}`));
		} else if (latestFailed && (!latestDone || (latestFailed.finishedAt ?? 0) >= (latestDone.finishedAt ?? 0))) {
			bottomRows.push(
				boxRow(theme.fg("error", ` ✗ ${latestFailed.kind} failed: ${latestFailed.error ?? "unknown error"}`)),
			);
		} else if (snap.statusMessage) {
			bottomRows.push(boxRow(theme.fg("warning", ` ● ${snap.statusMessage}`)));
		} else {
			const emptyHint =
				gallery.length > 0
					? ` ● Ready · ${gallery.length} saved in gallery · ←/→ browse`
					: " ● Ready · type a prompt below and press [Enter] to render";
			bottomRows.push(boxRow(theme.fg("dim", emptyHint)));
		}

		// Model Picker OR fixed 2-row Prompt Dock
		if (this.#mediaPanel.isPickerOpen) {
			bottomRows.push(theme.fg("border", `├─ ${theme.bold("Pick Model")} ${"─".repeat(Math.max(0, w - 16))}┤`));
			for (const pl of this.#mediaPanel.renderPickerLines()) {
				const fitted = truncateToWidth(pl, innerW);
				const cleanLen = visibleWidth(fitted);
				bottomRows.push(
					theme.fg("border", "│ ") + fitted + " ".repeat(Math.max(0, innerW - cleanLen)) + theme.fg("border", " │"),
				);
			}
		} else {
			bottomRows.push(theme.fg("border", `├─ ${theme.bold("Prompt")} ${"─".repeat(Math.max(0, w - 12))}┤`));
			const promptText = this.#mediaPanel.getPrompt();
			const promptVal = promptText.length > 0 ? `  prompt > ${promptText}▊` : "  prompt > ▊";
			bottomRows.push(boxRow(theme.bold(promptVal)));
		}

		// Footer Help Bar (exact 3 rows)
		bottomRows.push(dividerRow());
		const helpBar = this.#videoPlayer
			? "  [space/alt+p] play/pause · [ [/] /alt+←/→ ] seek · [alt+o] mpv · [alt+x] stop · [esc] close"
			: "  [tab] mode · [alt+a] aspect · [alt+d] len · [alt+r] res · [alt+m] model · [enter] render · [esc] close";
		bottomRows.push(boxRow(theme.fg("muted", helpBar)));
		bottomRows.push(theme.fg("border", `╰${"─".repeat(w - 2)}╯`));

		// 3. Build fixed-height Hero Viewport (`heroRows = termHeight - 3 - bottomRows.length`)
		const heroRows = Math.max(0, termHeight - headerRows.length - bottomRows.length);
		const heroLines: string[] = [];

		if (heroRows > 0) {
			const contentLines: string[] = [];
			let heroLabel = boxRow(` ${theme.bold(theme.fg("muted", "✦ Studio Canvas"))}`);

			if (this.#videoPlayer) {
				heroLabel = boxRow(` ${theme.bold(theme.fg("accent", `🎬 Playing: ${path.basename(selected?.path ?? "")}`))}`);
				const playerLines = this.#videoPlayer.render(innerW);
				for (const l of playerLines) {
					if (TERMINAL.isImageLine(l)) {
						contentLines.push(l);
					} else {
						const fitted = truncateToWidth(l, innerW);
						const cleanLen = visibleWidth(fitted);
						contentLines.push(
							theme.fg("border", "│ ") + fitted + " ".repeat(Math.max(0, innerW - cleanLen)) + theme.fg("border", " │"),
						);
					}
				}
			} else if (this.#previewImage && selected) {
				const badge = selected.kind === "video" ? "🎬 Video Preview (press [Enter] to play)" : "🖼 Hero Preview";
				heroLabel = boxRow(` ${theme.bold(theme.fg("accent", badge))}`);
				const imgLines = this.#previewImage.render(innerW);
				for (const l of imgLines) {
					if (TERMINAL.isImageLine(l)) {
						this.#hasHeroKittyPlaced = true;
						contentLines.push(l);
					} else {
						const fitted = truncateToWidth(l, innerW);
						const cleanLen = visibleWidth(fitted);
						contentLines.push(
							theme.fg("border", "│ ") + fitted + " ".repeat(Math.max(0, innerW - cleanLen)) + theme.fg("border", " │"),
						);
					}
				}
			} else if (selected && selected.kind === "video") {
				heroLabel = boxRow(` ${theme.bold(theme.fg("accent", "🎬 Video Ready"))}`);
				contentLines.push(
					boxRow(
						theme.bold(
							theme.fg(
								"success",
								this.#previewLoading
									? "       ⏳ Generating video poster preview…"
									: "       ▶ Press [Enter] to play video inline · [alt+o] open in mpv",
							),
						),
					),
				);
			} else if (selected && this.#previewLoading) {
				heroLabel = boxRow(` ${theme.bold(theme.fg("accent", "🖼 Loading Preview…"))}`);
				contentLines.push(boxRow(theme.fg("muted", `       ⏳ Scaling ${path.basename(selected.path)}…`)));
			} else {
				contentLines.push(boxRow(theme.bold(theme.fg("accent", "                 ✦ AERY TERMINAL MEDIA STUDIO ✦"))));
				contentLines.push(boxRow(theme.fg("muted", "      Next-generation AI image & video generation in your terminal")));
				contentLines.push(boxRow(theme.fg("dim", "        Type a prompt below and press [Enter] to generate media")));
			}

			heroLines.push(heroLabel);
			const remainingHeroSlots = Math.max(0, heroRows - 1);
			if (remainingHeroSlots > 0) {
				const clipped =
					contentLines.length > remainingHeroSlots ? contentLines.slice(0, remainingHeroSlots) : contentLines;
				const topPad = Math.max(0, Math.floor((remainingHeroSlots - clipped.length) / 2));
				const bottomPad = Math.max(0, remainingHeroSlots - clipped.length - topPad);
				for (let i = 0; i < topPad; i++) heroLines.push(emptyBoxRow());
				heroLines.push(...clipped);
				for (let i = 0; i < bottomPad; i++) heroLines.push(emptyBoxRow());
			}
		}

		const viewport = [...headerRows, ...heroLines, ...bottomRows];
		if (viewport.length > termHeight) {
			viewport.length = termHeight;
		}
		return viewport;
	}

	handleInput(data: string): void {
		// When the model picker is open, Escape cancels the picker without closing studio.
		if (this.#mediaPanel.isPickerOpen) {
			if (matchesKey(data, "escape") || data === "\x1b" || data === "\x1b\x1b") {
				this.#mediaPanel.closePicker();
				this.onRequestRender?.();
				return;
			}
			this.#mediaPanel.handleMediaKey(data);
			this.onRequestRender?.();
			return;
		}

		// Close ONLY on Escape, F2, or Ctrl+C — never on printable keys like 'q'.
		if (
			matchesKey(data, "escape") ||
			data === "\x1b" ||
			data === "\x1b\x1b" ||
			matchesKey(data, "f2") ||
			matchesKey(data, "ctrl+c") ||
			data === "\x03"
		) {
			this.onClose?.();
			return;
		}

		// Inline video player shortcuts when mounted.
		const player = this.#videoPlayer;
		if (player) {
			if (matchesKey(data, "alt+x")) {
				this.#closeVideoPlayer();
				const snap = MediaStateManager.instance().getSnapshot();
				this.#loadPreview(snap.gallery[snap.selectedIndex]);
				this.onRequestRender?.();
				return;
			}
			const listener = this.#playerKeyListener;
			if (listener) {
				const handled = listener(data);
				if (handled?.consume) {
					this.onRequestRender?.();
					return;
				}
			}
			if (this.#mediaPanel.getPrompt().length === 0) {
				if (data === " ") {
					player.togglePlay();
					this.onRequestRender?.();
					return;
				}
				if (data === "[") {
					player.seek(-2);
					this.onRequestRender?.();
					return;
				}
				if (data === "]") {
					player.seek(2);
					this.onRequestRender?.();
					return;
				}
			}
		}

		const mediaManager = MediaStateManager.instance();

		// Studio settings alt-chords (mutates MediaStateManager directly).
		if (matchesKey(data, "alt+a")) {
			if (this.#mediaPanel.getMode() === "image") {
				this.#mediaPanel.cycleImageRatio();
				mediaManager.cycleImageRatio();
			} else {
				this.#mediaPanel.cycleVideoRatio();
				mediaManager.cycleVideoRatio();
			}
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "alt+d")) {
			this.#mediaPanel.cycleVideoDuration();
			mediaManager.cycleVideoDuration();
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "alt+r")) {
			this.#mediaPanel.cycleVideoResolution();
			mediaManager.cycleVideoResolution();
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "alt+m")) {
			void this.#openModelPicker();
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "alt+g")) {
			const snap = mediaManager.getSnapshot();
			const selected = snap.gallery[snap.selectedIndex];
			if (selected) {
				this.#mediaPanel.setMode(selected.kind);
				this.#mediaPanel.setPrompt(selected.prompt);
				this.onRequestRender?.();
			}
			return;
		}
		if (matchesKey(data, "alt+o")) {
			const snap = mediaManager.getSnapshot();
			this.#openExternal(snap.gallery[snap.selectedIndex]);
			return;
		}

		// Explicit gallery navigation anytime (even while prompt has text).
		if (matchesKey(data, "pageUp") || (!player && matchesKey(data, "alt+left"))) {
			if (player) this.#closeVideoPlayer();
			mediaManager.moveSelection(-1);
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "pageDown") || (!player && matchesKey(data, "alt+right"))) {
			if (player) this.#closeVideoPlayer();
			mediaManager.moveSelection(1);
			this.onRequestRender?.();
			return;
		}

		// Tab toggles Image/Video mode.
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			this.#mediaPanel.setMode(this.#mediaPanel.getMode() === "image" ? "video" : "image");
			this.onRequestRender?.();
			return;
		}

		if (this.#mediaPanel.handleMediaKey(data)) {
			this.onRequestRender?.();
			return;
		}
		this.#mediaPanel.handleTextInput(data);
		this.onRequestRender?.();
	}
}
