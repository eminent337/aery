/**
 * AERY Media Studio — standalone full-screen image & video generation studio.
 *
 * Opened via `/studio` or `F2`. Uses fixed-geometry layout (zero shifting/floating),
 * Yazi-style async viewport-scaled image/poster previews with LRU caching, and
 * timg/mpv-style flicker-free async `VideoPlayer` streaming.
 */

import { type ChildProcessByStdio, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable } from "node:stream";
import {
	Container,
	encodeKittyDeleteImage,
	getCellDimensions,
	Image,
	ImageProtocol,
	Input,
	type KeyId,
	matchesKey,
	parseKey,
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
	#videoPlayerPath?: string;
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
	/** Studio workspace view: Create canvas vs organized History browser. */
	#viewMode: "create" | "history" = "create";
	#historyFilter: "all" | "image" | "video" = "all";
	#historySort: "newest" | "oldest" | "size" = "newest";
	#historyCursor = 0;
	#historyScrollOffset = 0;
	/** Modal bottom dock for Save-to-Dir or Delete confirmation (same 2-row height as Prompt). */
	#activeDock: "none" | "save" | "confirm-delete" = "none";
	#dockTarget?: MediaGalleryItem;
	#saveDirInput = new Input();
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
			const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
			if (!this.#videoPlayer && this.#viewMode === "create") {
				this.#loadPreview(selected);
			}
			this.onRequestRender?.();
		});

		const initialSnap = mediaManager.getSnapshot();
		this.#loadPreview(initialSnap.selectedIndex >= 0 ? initialSnap.gallery[initialSnap.selectedIndex] : undefined);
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
		this.#videoPlayerPath = videoPath;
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
		this.#videoPlayerPath = undefined;
		this.#playerKeyListener = undefined;
	}

	#getFilteredHistory(gallery: MediaGalleryItem[]): MediaGalleryItem[] {
		const filtered =
			this.#historyFilter === "all" ? [...gallery] : gallery.filter(item => item.kind === this.#historyFilter);
		if (this.#historySort === "oldest") {
			filtered.sort((a, b) => a.timestamp - b.timestamp);
		} else if (this.#historySort === "size") {
			filtered.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
		} else {
			filtered.sort((a, b) => b.timestamp - a.timestamp);
		}
		return filtered;
	}

	#formatBytes(bytes?: number): string {
		if (bytes === undefined || !Number.isFinite(bytes)) return "—";
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	#formatTimestamp(ts: number): string {
		if (!Number.isFinite(ts)) return "—";
		const d = new Date(ts);
		const pad = (n: number) => String(n).padStart(2, "0");
		return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
	}

	#invalidatePreviewCacheFor(filePath: string): void {
		const prefix = `${filePath}@`;
		for (const key of this.#previewCache.keys()) {
			if (key.startsWith(prefix)) {
				this.#previewCache.delete(key);
			}
		}
		if (this.#previewPath === filePath) {
			this.#cancelPreviewProcess();
			this.#previewImage = undefined;
			this.#previewPath = undefined;
			this.#previewTargetKey = undefined;
			this.#deleteHeroKittyPlacement();
		}
	}

	#openHistoryView(): void {
		this.#closeVideoPlayer();
		this.#cancelPreviewProcess();
		this.#deleteHeroKittyPlacement();
		this.#viewMode = "history";
		this.#activeDock = "none";
		this.#dockTarget = undefined;

		const snap = MediaStateManager.instance().getSnapshot();
		const filtered = this.#getFilteredHistory(snap.gallery);
		const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
		const idx = selected ? filtered.findIndex(item => item.path === selected.path) : -1;
		this.#historyCursor = idx >= 0 ? idx : 0;
		this.#historyScrollOffset = 0;
	}

	#closeHistoryView(): void {
		this.#viewMode = "create";
		this.#activeDock = "none";
		this.#dockTarget = undefined;
		const snap = MediaStateManager.instance().getSnapshot();
		const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
		this.#loadPreview(selected);
	}

	#startNewCreation(): void {
		this.#closeVideoPlayer();
		this.#cancelPreviewProcess();
		this.#previewImage = undefined;
		this.#previewPath = undefined;
		this.#previewTargetKey = undefined;
		this.#deleteHeroKittyPlacement();
		this.#viewMode = "create";
		this.#activeDock = "none";
		this.#dockTarget = undefined;
		this.#mediaPanel.setPrompt("");
		MediaStateManager.instance().startNew();
	}

	#openSaveDock(item: MediaGalleryItem | undefined): void {
		const mgr = MediaStateManager.instance();
		if (!item) {
			mgr.setStatusMessage("No file selected to save");
			return;
		}
		this.#dockTarget = item;
		this.#activeDock = "save";
		const defaultDir = mgr.lastExportDir ?? mgr.getContextSpec()?.cwd ?? os.homedir();
		this.#saveDirInput.setValue(defaultDir);
		this.#saveDirInput.handleInput("\x05");
	}

	#openDeleteDock(item: MediaGalleryItem | undefined): void {
		if (!item) {
			MediaStateManager.instance().setStatusMessage("No file selected to delete");
			return;
		}
		this.#dockTarget = item;
		this.#activeDock = "confirm-delete";
	}

	#resolveActionTarget(): MediaGalleryItem | undefined {
		const snap = MediaStateManager.instance().getSnapshot();
		if (this.#viewMode === "history") {
			const filtered = this.#getFilteredHistory(snap.gallery);
			if (filtered.length === 0) return undefined;
			const cursor = Math.max(0, Math.min(this.#historyCursor, filtered.length - 1));
			return filtered[cursor];
		}
		return snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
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

	#matchesAlt(data: string, letter: string): boolean {
		const lower = letter.toLowerCase();
		const upper = letter.toUpperCase();
		if (data === `\x1b${lower}` || data === `\x1b${upper}`) {
			return true;
		}
		if (matchesKey(data, `alt+${lower}` as KeyId) || matchesKey(data, `alt+shift+${lower}` as KeyId)) {
			return true;
		}
		const parsed = parseKey(data)?.toLowerCase();
		return parsed === `alt+${lower}` || parsed === `alt+shift+${lower}`;
	}

	/** alt+m / F3: enumerate live candidates and open the in-panel model picker. */
	async #openModelPicker(): Promise<void> {
		if (this.#enumerating) return;
		if (this.#mediaPanel.isPickerOpen) {
			this.#mediaPanel.closePicker();
			const snap = MediaStateManager.instance().getSnapshot();
			const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
			if (this.#viewMode === "create" && !this.#videoPlayer) {
				this.#loadPreview(selected);
			}
			this.onRequestRender?.();
			return;
		}
		this.#deleteHeroKittyPlacement();
		const kind = this.#mediaPanel.getMode();
		const mgr = MediaStateManager.instance();
		const spec = mgr.getContextSpec();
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
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			mgr.setStatusMessage(`Model list failed: ${msg}`);
			this.#mediaPanel.openPicker(["auto (best free)"]);
			this.onRequestRender?.();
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
			return `ratio ${ratio} · model: ${model}`;
		}
		const s = mgr.videoSettings;
		const model = s.model ?? "auto (best free)";
		const ratio = s.ratio ?? "default";
		const len = s.duration === undefined ? "—" : `${s.duration}s`;
		const res = s.resolution ?? "—";
		return `ratio ${ratio} · len ${len} · res ${res} · model: ${model}`;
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
		const selected = snap.selectedIndex >= 0 ? gallery[snap.selectedIndex] : undefined;
		const filteredHistory = this.#viewMode === "history" ? this.#getFilteredHistory(gallery) : [];
		if (filteredHistory.length === 0) {
			this.#historyCursor = 0;
			this.#historyScrollOffset = 0;
		} else if (this.#historyCursor >= filteredHistory.length) {
			this.#historyCursor = filteredHistory.length - 1;
		}
		const historyTarget = this.#viewMode === "history" ? filteredHistory[this.#historyCursor] : undefined;

		// Re-ensure preview matches current viewport dimensions when idle in Create view.
		if (!this.#videoPlayer && this.#viewMode === "create" && selected) {
			this.#loadPreview(selected);
		}

		const boxRow = (content: string) => {
			const fitted = truncateToWidth(content, w - 2);
			return theme.fg("border", "│") + fitted + " ".repeat(Math.max(0, w - 2 - visibleWidth(fitted))) + theme.fg("border", "│");
		};
		const emptyBoxRow = () => theme.fg("border", `│${" ".repeat(w - 2)}│`);
		const dividerRow = () => theme.fg("border", `├${"─".repeat(w - 2)}┤`);

		// 1. Build fixed Top Header (exact 3 rows)
		const imageTab = this.#viewMode === "create" && mode === "image" ? "[● Image]" : "(  Image )";
		const videoTab = this.#viewMode === "create" && mode === "video" ? "[● Video]" : "(  Video )";
		const historyTab =
			this.#viewMode === "history" ? `[● History · ${gallery.length}]` : `(History · ${gallery.length})`;
		const settingsText =
			this.#viewMode === "history"
				? `filter: ${this.#historyFilter} · sort: ${this.#historySort}`
				: this.#headerSettingsSummary(mode);
		const titleStr = `╭─ ${theme.bold(theme.fg("accent", "✦ Aery Media Studio"))} `;
		const rightTag = ` ${historyTab} ─╮`;
		const dashCount = w - visibleWidth(titleStr) - visibleWidth(rightTag);
		const topBorder =
			dashCount >= 1
				? theme.fg("border", `${titleStr}${"─".repeat(dashCount)}${rightTag}`)
				: theme.fg(
						"border",
						`${titleStr}${"─".repeat(Math.max(1, w - visibleWidth(titleStr) - 1))}╮`,
					);
		const headerRows = [
			topBorder,
			boxRow(`  ${imageTab}  ${videoTab}   ${settingsText}`),
			dividerRow(),
		];

		// 2. Build fixed Bottom Chrome BEFORE Hero so Hero height fills the exact remainder.
		const bottomRows: string[] = [];

		// Selected Media Metadata / Filmstrip Pill (exact 2 rows)
		bottomRows.push(dividerRow());
		if (this.#viewMode === "history") {
			if (historyTarget) {
				const icon = historyTarget.kind === "image" ? "🖼" : "🎬";
				const metaStr = ` ${icon} ${path.basename(historyTarget.path)} · ${this.#formatBytes(historyTarget.sizeBytes)} · ${historyTarget.provider}/${historyTarget.model} · [s] save · [d] delete · [enter] preview`;
				bottomRows.push(boxRow(theme.fg("accent", metaStr)));
			} else {
				const emptyMeta =
					gallery.length > 0
						? ` History: 0 matches for filter "${this.#historyFilter}" · press [f] to change filter`
						: " History: empty — generated images and videos appear here";
				bottomRows.push(boxRow(theme.fg("muted", emptyMeta)));
			}
		} else if (selected) {
			const icon = selected.kind === "image" ? "🖼" : "🎬";
			const hint =
				selected.kind === "video"
					? this.#videoPlayer
						? "alt+x stop · alt+s save · alt+o mpv"
						: "Enter play · alt+s save · alt+o mpv"
					: "alt+s save · alt+o open · alt+g remix";
			const metaStr = ` ${icon} "${selected.prompt.slice(0, 32)}" · ${selected.provider}/${selected.model} [${snap.selectedIndex + 1}/${gallery.length}] · ${hint}`;
			bottomRows.push(boxRow(theme.fg("accent", metaStr)));
		} else {
			const blankMeta =
				gallery.length > 0
					? ` New Canvas · ${gallery.length} saved in gallery ([alt+h] browse history)`
					: " Gallery: empty — generated images and videos appear here";
			bottomRows.push(boxRow(theme.fg("muted", blankMeta)));
		}

		// Fixed 1-row Activity / Status / Error Ticker (never shifts Hero height)
		const activeJob = snap.jobs.find(j => j.status === "running" || j.status === "queued");
		const latestFailed = [...snap.jobs].reverse().find(j => j.status === "failed");
		const latestDone = [...snap.jobs].reverse().find(j => j.status === "completed");
		if (activeJob) {
			const qIcon = activeJob.status === "running" ? theme.fg("warning", "⚡") : theme.fg("muted", "⏳");
			const note = activeJob.note ?? activeJob.status;
			bottomRows.push(boxRow(` ${qIcon} ${activeJob.kind}: "${activeJob.subject.slice(0, 32)}" — ${note}`));
		} else if (snap.statusMessage) {
			bottomRows.push(boxRow(theme.fg("warning", ` ● ${snap.statusMessage}`)));
		} else if (latestFailed && (!latestDone || (latestFailed.finishedAt ?? 0) >= (latestDone.finishedAt ?? 0))) {
			bottomRows.push(
				boxRow(theme.fg("error", ` ✗ ${latestFailed.kind} failed: ${latestFailed.error ?? "unknown error"}`)),
			);
		} else {
			const emptyHint =
				gallery.length > 0
					? ` ● Ready · ${gallery.length} saved · [alt+h] history · [alt+n] new`
					: " ● Ready · type a prompt below and press [Enter] to render";
			bottomRows.push(boxRow(theme.fg("dim", emptyHint)));
		}

		// Model Picker OR fixed 2-row Prompt / Save / Confirm-Delete Dock
		if (this.#mediaPanel.isPickerOpen) {
			bottomRows.push(theme.fg("border", `├─ ${theme.bold("Pick Model")} ${"─".repeat(Math.max(0, w - 16))}┤`));
			for (const pl of this.#mediaPanel.renderPickerLines()) {
				const fitted = truncateToWidth(pl, innerW);
				const cleanLen = visibleWidth(fitted);
				bottomRows.push(
					theme.fg("border", "│ ") + fitted + " ".repeat(Math.max(0, innerW - cleanLen)) + theme.fg("border", " │"),
				);
			}
		} else if (this.#activeDock === "save") {
			bottomRows.push(
				theme.fg("border", `├─ ${theme.bold("Save Copy to Directory")} ${"─".repeat(Math.max(0, w - 28))}┤`),
			);
			const dirVal = this.#saveDirInput.getValue();
			const targetName = path.basename(this.#dockTarget?.path ?? "");
			bottomRows.push(boxRow(theme.bold(`  save (${targetName}) -> dir > ${dirVal}▊`)));
		} else if (this.#activeDock === "confirm-delete") {
			bottomRows.push(theme.fg("border", `├─ ${theme.bold("Confirm Delete")} ${"─".repeat(Math.max(0, w - 20))}┤`));
			const targetName = path.basename(this.#dockTarget?.path ?? "");
			bottomRows.push(
				boxRow(theme.fg("error", `  Delete "${targetName}" permanently from disk?  [y] Delete   [n/esc] Cancel`)),
			);
		} else {
			bottomRows.push(theme.fg("border", `├─ ${theme.bold("Prompt")} ${"─".repeat(Math.max(0, w - 12))}┤`));
			const promptText = this.#mediaPanel.getPrompt();
			const promptVal = promptText.length > 0 ? `  prompt > ${promptText}▊` : "  prompt > ▊";
			bottomRows.push(boxRow(theme.bold(promptVal)));
		}

		// Footer Help Bar (exact 3 rows)
		bottomRows.push(dividerRow());
		const helpBar =
			this.#activeDock === "save"
				? "  [enter] save copy to directory · [esc] cancel · supports ~/ and relative paths"
				: this.#activeDock === "confirm-delete"
					? "  [y / enter] permanently delete file from disk · [n / esc] cancel"
					: this.#viewMode === "history"
						? "  [↑/↓] move · [enter] preview · [f] filter · [t] sort · [s] save dir · [d] delete · [n] new · [esc] back"
						: this.#videoPlayer
							? "  [space/alt+p] play/pause · [[/]] seek · [alt+s] save · [alt+o] mpv · [alt+x] stop · [esc] close"
							: mode === "video"
								? "  [tab] mode · [alt+a] ratio · [alt+d] len · [alt+r] res · [alt+m] model · [enter] render · [esc] close"
								: "  [tab] mode · [alt+a] aspect · [alt+m] model · [alt+h] history · [alt+n] new · [enter] render · [esc] close";
		bottomRows.push(boxRow(theme.fg("muted", helpBar)));
		bottomRows.push(theme.fg("border", `╰${"─".repeat(w - 2)}╯`));

		// 3. Build fixed-height Hero Viewport (`heroRows = termHeight - 3 - bottomRows.length`)
		const heroRows = Math.max(0, termHeight - headerRows.length - bottomRows.length);
		const heroLines: string[] = [];

		if (heroRows > 0) {
			const contentLines: string[] = [];
			let heroLabel = boxRow(` ${theme.bold(theme.fg("muted", "✦ Studio Canvas"))}`);
			const remainingHeroSlots = Math.max(0, heroRows - 1);

			if (this.#viewMode === "history") {
				const allPill = this.#historyFilter === "all" ? "[All]" : "(All)";
				const imgPill = this.#historyFilter === "image" ? "[Images]" : "(Images)";
				const vidPill = this.#historyFilter === "video" ? "[Videos]" : "(Videos)";
				heroLabel = boxRow(
					` ${theme.bold(theme.fg("accent", `📂 History  ${allPill} ${imgPill} ${vidPill}`))} · sort: ${this.#historySort} · ~/.aery/studio`,
				);

				if (filteredHistory.length === 0) {
					contentLines.push(
						boxRow(
							theme.fg(
								"muted",
								gallery.length === 0
									? "  No creations saved yet — press [n] to create your first image or video."
									: `  No ${this.#historyFilter} files in history — press [f] to switch filter or [n] for new.`,
							),
						),
					);
				} else {
					const listSlots = Math.max(1, remainingHeroSlots - 1);
					if (this.#historyCursor < this.#historyScrollOffset) {
						this.#historyScrollOffset = this.#historyCursor;
					} else if (this.#historyCursor >= this.#historyScrollOffset + listSlots) {
						this.#historyScrollOffset = this.#historyCursor - listSlots + 1;
					}
					const maxOffset = Math.max(0, filteredHistory.length - listSlots);
					if (this.#historyScrollOffset > maxOffset) {
						this.#historyScrollOffset = maxOffset;
					}

					const visibleEnd = Math.min(filteredHistory.length, this.#historyScrollOffset + listSlots);
					const showDate = w >= 72;
					const showModel = w >= 88;
					const reservedCols = 14 + (showDate ? 18 : 0) + (showModel ? 24 : 0);
					const promptCols = Math.max(12, Math.min(48, w - 4 - reservedCols));

					for (let i = this.#historyScrollOffset; i < visibleEnd; i++) {
						const item = filteredHistory[i];
						const isCur = i === this.#historyCursor;
						const marker = isCur ? theme.fg("accent", "▶") : " ";
						const icon = item.kind === "image" ? "🖼" : "🎬";
						const promptClean = item.prompt.replace(/\s+/g, " ").trim();
						const promptCol =
							promptClean.length > promptCols
								? `${promptClean.slice(0, Math.max(1, promptCols - 1))}…`
								: promptClean.padEnd(promptCols, " ");
						const datePart = showDate ? ` ${this.#formatTimestamp(item.timestamp)}` : "";
						const modelRaw = `${item.provider}/${item.model}`.slice(0, 22).padEnd(22, " ");
						const modelPart = showModel ? `  ${modelRaw}` : "";
						const sizePart = `  ${this.#formatBytes(item.sizeBytes).padStart(7, " ")}`;
						const rowText = ` ${marker} ${icon}${datePart}  ${promptCol}${modelPart}${sizePart}`;
						contentLines.push(boxRow(isCur ? theme.bold(rowText) : rowText));
					}

					contentLines.push(
						boxRow(
							theme.fg(
								"dim",
								`  Showing ${this.#historyScrollOffset + 1}-${visibleEnd} of ${filteredHistory.length} · ${path.join(os.homedir(), ".aery", "studio")}`,
							),
						),
					);
				}
			} else if (this.#videoPlayer) {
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
			} else if (activeJob) {
				contentLines.push(
					boxRow(
						theme.bold(
							theme.fg(
								"warning",
								`        ⚡ Generating ${activeJob.kind}: "${activeJob.subject.slice(0, 48)}"`,
							),
						),
					),
				);
				contentLines.push(boxRow(theme.fg("muted", `        Status: ${activeJob.note ?? activeJob.status}`)));
			} else if (
				latestFailed &&
				(!latestDone || (latestFailed.finishedAt ?? 0) >= (latestDone.finishedAt ?? 0)) &&
				!snap.statusMessage
			) {
				contentLines.push(
					boxRow(theme.bold(theme.fg("error", `        ✗ ${latestFailed.kind} generation failed`))),
				);
				contentLines.push(boxRow(theme.fg("error", `        ${latestFailed.error ?? "unknown error"}`)));
				contentLines.push(
					boxRow(
						theme.fg("muted", "        Press [alt+m] to pick another model, or type a new prompt below"),
					),
				);
			} else {
				contentLines.push(boxRow(theme.bold(theme.fg("accent", "                 ✦ AERY TERMINAL MEDIA STUDIO ✦"))));
				contentLines.push(boxRow(theme.fg("muted", "      Next-generation AI image & video generation in your terminal")));
				contentLines.push(
					boxRow(
						theme.fg(
							"dim",
							gallery.length > 0
								? `        Type a prompt to create new media, or press [alt+h] to browse ${gallery.length} saved`
								: "        Type a prompt below and press [Enter] to generate media",
						),
					),
				);
			}

			heroLines.push(heroLabel);
			if (remainingHeroSlots > 0) {
				const clipped =
					contentLines.length > remainingHeroSlots ? contentLines.slice(0, remainingHeroSlots) : contentLines;
				const topPad =
					this.#viewMode === "create" || (this.#viewMode === "history" && filteredHistory.length === 0)
						? Math.max(0, Math.floor((remainingHeroSlots - clipped.length) / 2))
						: 0;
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
		const mediaManager = MediaStateManager.instance();

		// 1. Save-to-Directory dock has highest priority.
		if (this.#activeDock === "save") {
			if (matchesKey(data, "escape") || data === "\x1b" || data === "\x1b\x1b") {
				this.#activeDock = "none";
				this.#dockTarget = undefined;
				this.onRequestRender?.();
				return;
			}
			if (data === "\r" || data === "\n" || matchesKey(data, "enter")) {
				const target = this.#dockTarget;
				const dir = this.#saveDirInput.getValue();
				this.#activeDock = "none";
				this.#dockTarget = undefined;
				if (target) {
					void mediaManager.saveGalleryItemToDir(target.id, dir);
				}
				this.onRequestRender?.();
				return;
			}
			this.#saveDirInput.handleInput(data);
			this.onRequestRender?.();
			return;
		}

		// 2. Delete confirmation dock requires explicit confirmation.
		if (this.#activeDock === "confirm-delete") {
			if (
				matchesKey(data, "escape") ||
				data === "\x1b" ||
				data === "\x1b\x1b" ||
				data === "n" ||
				data === "N"
			) {
				this.#activeDock = "none";
				this.#dockTarget = undefined;
				this.onRequestRender?.();
				return;
			}
			if (data === "y" || data === "Y" || data === "\r" || data === "\n" || matchesKey(data, "enter")) {
				const target = this.#dockTarget;
				this.#activeDock = "none";
				this.#dockTarget = undefined;
				if (target) {
					if (this.#videoPlayer && this.#videoPlayerPath === target.path) {
						this.#closeVideoPlayer();
					}
					this.#invalidatePreviewCacheFor(target.path);
					void mediaManager.deleteGalleryItem(target.id);
				}
				this.onRequestRender?.();
				return;
			}
			return;
		}

		// 3. Model picker modal cancels on Escape without closing studio.
		if (this.#mediaPanel.isPickerOpen) {
			if (matchesKey(data, "escape") || data === "\x1b" || data === "\x1b\x1b") {
				this.#mediaPanel.closePicker();
				const snap = mediaManager.getSnapshot();
				const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
				if (this.#viewMode === "create" && !this.#videoPlayer) {
					this.#loadPreview(selected);
				}
				this.onRequestRender?.();
				return;
			}
			this.#mediaPanel.handleMediaKey(data);
			if (!this.#mediaPanel.isPickerOpen && this.#viewMode === "create" && !this.#videoPlayer) {
				const snap = mediaManager.getSnapshot();
				this.#loadPreview(snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined);
			}
			this.onRequestRender?.();
			return;
		}

		// 4. History browser mode.
		if (this.#viewMode === "history") {
			if (matchesKey(data, "f2") || matchesKey(data, "ctrl+c") || data === "\x03") {
				this.onClose?.();
				return;
			}
			if (
				matchesKey(data, "escape") ||
				data === "\x1b" ||
				data === "\x1b\x1b" ||
				this.#matchesAlt(data, "h") ||
				matchesKey(data, "f7") ||
				data === "h"
			) {
				this.#closeHistoryView();
				this.onRequestRender?.();
				return;
			}

			const snap = mediaManager.getSnapshot();
			const filtered = this.#getFilteredHistory(snap.gallery);
			if (filtered.length > 0 && this.#historyCursor >= filtered.length) {
				this.#historyCursor = filtered.length - 1;
			}
			const target = filtered[this.#historyCursor];

			if (matchesKey(data, "up") || data === "k") {
				if (filtered.length > 0) {
					this.#historyCursor = Math.max(0, this.#historyCursor - 1);
					this.onRequestRender?.();
				}
				return;
			}
			if (matchesKey(data, "down") || data === "j") {
				if (filtered.length > 0) {
					this.#historyCursor = Math.min(filtered.length - 1, this.#historyCursor + 1);
					this.onRequestRender?.();
				}
				return;
			}
			if (matchesKey(data, "pageUp")) {
				if (filtered.length > 0) {
					this.#historyCursor = Math.max(0, this.#historyCursor - 8);
					this.onRequestRender?.();
				}
				return;
			}
			if (matchesKey(data, "pageDown")) {
				if (filtered.length > 0) {
					this.#historyCursor = Math.min(filtered.length - 1, this.#historyCursor + 8);
					this.onRequestRender?.();
				}
				return;
			}
			if (data === "f" || matchesKey(data, "tab")) {
				const filters = ["all", "image", "video"] as const;
				this.#historyFilter = filters[(filters.indexOf(this.#historyFilter) + 1) % filters.length];
				this.#historyCursor = 0;
				this.#historyScrollOffset = 0;
				this.onRequestRender?.();
				return;
			}
			if (data === "t") {
				const sorts = ["newest", "oldest", "size"] as const;
				this.#historySort = sorts[(sorts.indexOf(this.#historySort) + 1) % sorts.length];
				this.#historyCursor = 0;
				this.#historyScrollOffset = 0;
				this.onRequestRender?.();
				return;
			}
			if (data === "\r" || data === "\n" || matchesKey(data, "enter")) {
				if (target) {
					const idx = snap.gallery.findIndex(item => item.id === target.id || item.path === target.path);
					if (idx >= 0) {
						mediaManager.selectIndex(idx);
					}
					this.#closeHistoryView();
					this.onRequestRender?.();
				}
				return;
			}
			if (data === "s" || this.#matchesAlt(data, "s")) {
				this.#openSaveDock(target);
				this.onRequestRender?.();
				return;
			}
			if (data === "d" || matchesKey(data, "delete") || matchesKey(data, "backspace")) {
				this.#openDeleteDock(target);
				this.onRequestRender?.();
				return;
			}
			if (data === "o" || this.#matchesAlt(data, "o")) {
				this.#openExternal(target);
				return;
			}
			if (data === "g" || this.#matchesAlt(data, "g")) {
				if (target) {
					this.#mediaPanel.setMode(target.kind);
					this.#mediaPanel.setPrompt(target.prompt);
					this.#closeHistoryView();
					this.onRequestRender?.();
				}
				return;
			}
			if (data === "n" || this.#matchesAlt(data, "n")) {
				this.#startNewCreation();
				this.onRequestRender?.();
				return;
			}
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
			if (this.#matchesAlt(data, "x")) {
				this.#closeVideoPlayer();
				const snap = mediaManager.getSnapshot();
				this.#loadPreview(snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined);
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

		// Workspace actions (History, New, Save, Delete).
		if (this.#matchesAlt(data, "h") || matchesKey(data, "f7")) {
			this.#openHistoryView();
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "n") || matchesKey(data, "f9")) {
			this.#startNewCreation();
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "s") || matchesKey(data, "f8")) {
			this.#openSaveDock(this.#resolveActionTarget());
			this.onRequestRender?.();
			return;
		}
		if (matchesKey(data, "alt+delete") || (this.#mediaPanel.getPrompt().length === 0 && matchesKey(data, "delete"))) {
			this.#openDeleteDock(this.#resolveActionTarget());
			this.onRequestRender?.();
			return;
		}

		// Studio settings alt-chords + function key aliases (mutates MediaStateManager directly).
		if (this.#matchesAlt(data, "a") || matchesKey(data, "f4")) {
			if (this.#mediaPanel.getMode() === "image") {
				this.#mediaPanel.cycleImageRatio();
				mediaManager.cycleImageRatio();
				mediaManager.setStatusMessage(`Aspect ratio: ${mediaManager.imageSettings.aspectRatio ?? "default"}`);
			} else {
				this.#mediaPanel.cycleVideoRatio();
				mediaManager.cycleVideoRatio();
				mediaManager.setStatusMessage(`Aspect ratio: ${mediaManager.videoSettings.ratio ?? "default"}`);
			}
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "d") || matchesKey(data, "f5")) {
			this.#mediaPanel.cycleVideoDuration();
			mediaManager.cycleVideoDuration();
			const dur = mediaManager.videoSettings.duration;
			const lenText = dur === undefined ? "default" : `${dur}s`;
			mediaManager.setStatusMessage(
				this.#mediaPanel.getMode() === "image"
					? `Video length: ${lenText} (press [Tab] for Video)`
					: `Video length: ${lenText}`,
			);
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "r") || matchesKey(data, "f6")) {
			this.#mediaPanel.cycleVideoResolution();
			mediaManager.cycleVideoResolution();
			const res = mediaManager.videoSettings.resolution ?? "default";
			mediaManager.setStatusMessage(
				this.#mediaPanel.getMode() === "image"
					? `Video resolution: ${res} (press [Tab] for Video)`
					: `Video resolution: ${res}`,
			);
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "m") || matchesKey(data, "f3")) {
			void this.#openModelPicker();
			this.onRequestRender?.();
			return;
		}
		if (this.#matchesAlt(data, "g")) {
			const snap = mediaManager.getSnapshot();
			const selected = snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined;
			if (selected) {
				this.#mediaPanel.setMode(selected.kind);
				this.#mediaPanel.setPrompt(selected.prompt);
				this.onRequestRender?.();
			}
			return;
		}
		if (this.#matchesAlt(data, "o")) {
			const snap = mediaManager.getSnapshot();
			this.#openExternal(snap.selectedIndex >= 0 ? snap.gallery[snap.selectedIndex] : undefined);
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
