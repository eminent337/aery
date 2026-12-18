/**
 * State + sequential job queue for the AERY Studio "generate" tab.
 *
 * Jobs call the REAL generate_image / generate_video tool execute() with a
 * fabricated CustomToolContext (same shape the test suites use), so provider
 * logic, retries and rate-limit handling stay in exactly one place. The chat
 * tools are untouched — the studio is purely additive.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { CustomToolContext } from "../../../extensibility/custom-tools/types";
import { type ImageGenParams, imageGenTool } from "../../../tools/image-gen";
import { type VideoGenParams, videoGenTool } from "../../../tools/video-gen";
import type { MediaGalleryItem, MediaJob, MediaJobStatus, MediaKind } from "./media-types";

/** Supported gallery file extensions and minimum size (skip corrupt 1-byte stubs). */
const STUDIO_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const STUDIO_VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv"]);
const MIN_GALLERY_FILE_BYTES = 1024;
/** Static status → short label (fixed string keys → Record). */
const STATUS_LABEL: Record<MediaJobStatus, string> = {
	queued: "queued",
	running: "rendering…",
	completed: "done",
	failed: "failed",
	cancelled: "cancelled",
};

export interface MediaStateSnapshot {
	jobs: MediaJob[];
	gallery: MediaGalleryItem[];
	/** Index into gallery of the selected item (-1 = none). */
	selectedIndex: number;
	statusMessage?: string;
}

export interface MediaContextSpec {
	/** Model registry from the live session (ctx.modelRegistry). */
	modelRegistry: CustomToolContext["modelRegistry"];
	sessionId: string;
	/** Working directory used to resolve input images (imageGenTool needs it). */
	cwd: string;
}

export class MediaStateManager {
	static readonly MAX_GALLERY_ITEMS = 200;
	static #instance?: MediaStateManager;

	static instance(): MediaStateManager {
		if (!MediaStateManager.#instance) {
			MediaStateManager.#instance = new MediaStateManager();
		}
		return MediaStateManager.#instance;
	}

	#jobs: MediaJob[] = [];
	#gallery: MediaGalleryItem[] = [];
	#selectedIndex = -1;
	#listeners = new Set<() => void>();
	#contextSpec?: MediaContextSpec;
	#running = false;
	#nextJobId = 1;
	#statusMessage?: string;
	#lastExportDir?: string;

	subscribe(fn: () => void): () => void {
		this.#listeners.add(fn);
		return () => {
			this.#listeners.delete(fn);
		};
	}

	#notify(): void {
		for (const fn of this.#listeners) {
			try {
				fn();
			} catch {
				// Listener render errors must never break the queue.
			}
		}
	}

	/** Wire the live-session context once when the studio opens. */
	setContext(spec: MediaContextSpec | undefined): void {
		this.#contextSpec = spec;
		this.#statusMessage = spec ? undefined : "studio not attached to a session";
	}

	/** Live-session context spec (model registry etc.) for candidate enumeration. */
	getContextSpec(): MediaContextSpec | undefined {
		return this.#contextSpec;
	}

	/** Last directory used when exporting a gallery file via saveGalleryItemToDir. */
	get lastExportDir(): string | undefined {
		return this.#lastExportDir;
	}

	/** Set or clear the status banner message and notify listeners. */
	setStatusMessage(message: string | undefined): void {
		this.#statusMessage = message;
		this.#notify();
	}

	/** Static label for a job status (Record lookup, no dynamic Set needed). */
	statusLabel(status: MediaJobStatus): string {
		return STATUS_LABEL[status];
	}

	getSnapshot(): MediaStateSnapshot {
		return {
			jobs: [...this.#jobs],
			gallery: [...this.#gallery],
			selectedIndex: this.#selectedIndex,
			statusMessage: this.#statusMessage,
		};
	}

	// ---- Generation settings (fal-style: model + aspect + duration) ----

	/** Image aspect ratios supported by the common image providers. */
	static readonly IMAGE_RATIOS = ["1:1", "3:4", "4:3", "9:16", "16:9"] as const;
	/** Video aspect ratios supported by the video providers. */
	static readonly VIDEO_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
	/** Video length steps in seconds (Agnes accepts 4–12). */
	static readonly VIDEO_DURATIONS = [4, 5, 8, 10, 12] as const;
	/** Video resolution tiers. */
	static readonly VIDEO_RESOLUTIONS = ["480P", "768P", "1080P", "2K"] as const;

	#imageRatio?: string;
	#videoRatio?: string;
	#videoDuration?: number;
	#videoResolution?: string;
	#imageModel?: { provider: string; model: string };
	#videoModel?: { provider: string; model: string };

	/** Current image-mode settings. */
	get imageSettings(): { aspectRatio?: string; model?: string; provider?: string } {
		return {
			aspectRatio: this.#imageRatio,
			model: this.#imageModel?.model,
			provider: this.#imageModel?.provider,
		};
	}

	/** Current video-mode settings. */
	get videoSettings(): {
		ratio?: string;
		duration?: number;
		resolution?: string;
		model?: string;
		provider?: string;
	} {
		return {
			ratio: this.#videoRatio,
			duration: this.#videoDuration,
			resolution: this.#videoResolution,
			model: this.#videoModel?.model,
			provider: this.#videoModel?.provider,
		};
	}

	/** Cycle to the next image aspect ratio (wraps to undefined = provider default). */
	cycleImageRatio(): void {
		const opts = [...MediaStateManager.IMAGE_RATIOS, undefined];
		const idx = opts.indexOf(this.#imageRatio as (typeof opts)[number]);
		this.#imageRatio = opts[(idx + 1) % opts.length];
		this.#notify();
	}

	/** Cycle to the next video aspect ratio (wraps to undefined = provider default). */
	cycleVideoRatio(): void {
		const opts = [...MediaStateManager.VIDEO_RATIOS, undefined];
		const idx = opts.indexOf(this.#videoRatio as (typeof opts)[number]);
		this.#videoRatio = opts[(idx + 1) % opts.length];
		this.#notify();
	}

	/** Cycle video length: default → 4 → 5 → 8 → 10 → 12 → default. */
	cycleVideoDuration(): void {
		const opts: (number | undefined)[] = [...MediaStateManager.VIDEO_DURATIONS, undefined];
		const idx = opts.indexOf(this.#videoDuration);
		this.#videoDuration = opts[(idx + 1) % opts.length];
		this.#notify();
	}

	/** Cycle video resolution: default → 480P → 768P → 1080P → 2K → default. */
	cycleVideoResolution(): void {
		const opts: (string | undefined)[] = [...MediaStateManager.VIDEO_RESOLUTIONS, undefined];
		const idx = opts.indexOf(this.#videoResolution);
		this.#videoResolution = opts[(idx + 1) % opts.length];
		this.#notify();
	}

	/** Set the model for the current mode from a live candidate pick. */
	setModelPick(kind: MediaKind, pick: { provider: string; model: string } | undefined): void {
		if (kind === "image") {
			this.#imageModel = pick;
		} else {
			this.#videoModel = pick;
		}
		this.#notify();
	}

	/**
	 * Enqueue a generation job; the queue drains one job at a time. Settings
	 * (aspect ratio, duration, resolution, model) default to the studio's
	 * current picks and can be overridden per call (tests do this).
	 */
	enqueue(input: {
		kind: MediaKind;
		subject: string;
		action?: string;
		scene?: string;
		style?: string;
		provider?: string;
		model?: string;
		aspect_ratio?: string;
		duration?: number;
		resolution?: string;
		ratio?: string;
	}): void {
		const kind = input.kind;
		const withSettings: typeof input = {
			...input,
			aspect_ratio: input.aspect_ratio ?? (kind === "image" ? this.#imageRatio : undefined),
			ratio: input.ratio ?? (kind === "video" ? this.#videoRatio : undefined),
			duration: input.duration ?? (kind === "video" ? this.#videoDuration : undefined),
			resolution: input.resolution ?? (kind === "video" ? this.#videoResolution : undefined),
			model: input.model ?? (kind === "image" ? this.#imageModel?.model : this.#videoModel?.model),
			provider: input.provider ?? (kind === "image" ? this.#imageModel?.provider : this.#videoModel?.provider),
		};
		const job: MediaJob = {
			id: `media_${Date.now()}_${this.#nextJobId++}`,
			status: "queued",
			...withSettings,
		};
		this.#jobs.push(job);
		if (this.#jobs.length > 50) this.#jobs.shift();
		this.#statusMessage = undefined;
		this.#notify();
		this.#drain();
	}

	/** Cancel a queued (not yet running) job by id. */
	cancelQueued(id: string): void {
		const job = this.#jobs.find(j => j.id === id);
		if (job && job.status === "queued") {
			job.status = "cancelled";
			this.#notify();
		}
	}

	/** Jump directly to a gallery index (-1 clears selection back to blank canvas). */
	selectIndex(index: number): void {
		const next = index < 0 || this.#gallery.length === 0 ? -1 : Math.min(index, this.#gallery.length - 1);
		if (next !== this.#selectedIndex) {
			this.#selectedIndex = next;
			this.#notify();
		}
	}

	/** Reset preview selection to blank canvas for a fresh creation without discarding history. */
	startNew(): void {
		this.#selectedIndex = -1;
		this.#statusMessage = "Started new canvas";
		this.#notify();
	}

	/** Move the gallery selection by ±1 (arrow keys). */
	moveSelection(delta: number): void {
		if (this.#gallery.length === 0) return;
		if (this.#selectedIndex < 0) {
			this.#selectedIndex = delta >= 0 ? 0 : this.#gallery.length - 1;
			this.#notify();
			return;
		}
		const max = this.#gallery.length - 1;
		const next = Math.min(Math.max(this.#selectedIndex + delta, 0), max);
		if (next !== this.#selectedIndex) {
			this.#selectedIndex = next;
			this.#notify();
		}
	}

	/**
	 * Permanently delete a saved gallery file (and its .meta.json sidecar) from disk
	 * and remove it from the in-memory gallery.
	 */
	async deleteGalleryItem(idOrPath: string): Promise<{ deleted: boolean; path?: string; error?: string }> {
		const idx = this.#gallery.findIndex(item => item.id === idOrPath || item.path === idOrPath);
		if (idx < 0) {
			return { deleted: false, error: "Item not found" };
		}
		const item = this.#gallery[idx];
		try {
			await fs.unlink(item.path);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT") {
				const msg = error instanceof Error ? error.message : String(error);
				this.#statusMessage = `Delete failed: ${msg}`;
				this.#notify();
				return { deleted: false, error: msg };
			}
		}
		await fs.unlink(`${item.path}.meta.json`).catch(() => {});

		this.#gallery.splice(idx, 1);
		if (this.#gallery.length === 0) {
			this.#selectedIndex = -1;
		} else if (this.#selectedIndex >= this.#gallery.length) {
			this.#selectedIndex = this.#gallery.length - 1;
		} else if (idx < this.#selectedIndex) {
			this.#selectedIndex = Math.max(0, this.#selectedIndex - 1);
		}
		this.#statusMessage = `Deleted ${path.basename(item.path)}`;
		this.#notify();
		return { deleted: true, path: item.path };
	}

	/**
	 * Copy a gallery item into a user-specified directory with a clean prompt-slug
	 * filename (disambiguating collisions with -2, -3, ...).
	 */
	async saveGalleryItemToDir(idOrPath: string, targetDir: string): Promise<{ savedPath?: string; error?: string }> {
		const item = this.#gallery.find(entry => entry.id === idOrPath || entry.path === idOrPath);
		if (!item) {
			return { error: "Item not found" };
		}
		try {
			const raw = targetDir.trim();
			const baseCwd = this.#contextSpec?.cwd || process.cwd();
			const home = os.homedir();
			let expanded = raw;
			if (raw === "~") {
				expanded = home;
			} else if (raw.startsWith("~/") || raw.startsWith(`~${path.sep}`)) {
				expanded = path.join(home, raw.slice(2));
			}
			const resolvedDir = expanded.length === 0 ? baseCwd : path.resolve(baseCwd, expanded);
			await fs.mkdir(resolvedDir, { recursive: true });

			const ext = path.extname(item.path) || (item.kind === "image" ? ".png" : ".mp4");
			const slug = item.prompt
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 48);
			const baseName = slug || path.basename(item.path, ext) || "media";

			let destPath = path.join(resolvedDir, `${baseName}${ext}`);
			let suffix = 2;
			while (suffix <= 999) {
				try {
					await fs.access(destPath);
					destPath = path.join(resolvedDir, `${baseName}-${suffix}${ext}`);
					suffix++;
				} catch {
					break;
				}
			}
			if (suffix > 999) {
				destPath = path.join(resolvedDir, `${baseName}-${Date.now()}${ext}`);
			}

			await fs.copyFile(item.path, destPath);
			this.#lastExportDir = resolvedDir;
			this.#statusMessage = `Saved → ${destPath}`;
			this.#notify();
			return { savedPath: destPath };
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.#statusMessage = `Save failed: ${msg}`;
			this.#notify();
			return { error: msg };
		}
	}

	async #drain(): Promise<void> {
		if (this.#running) return;
		this.#running = true;
		try {
			for (;;) {
				const job = this.#jobs.find(j => j.status === "queued");
				if (!job) break;
				await this.#runJob(job);
			}
		} finally {
			this.#running = false;
		}
	}

	async #runJob(job: MediaJob): Promise<void> {
		job.status = "running";
		job.startedAt = Date.now();
		this.#statusMessage = undefined;
		this.#notify();

		const spec = this.#contextSpec;
		if (!spec) {
			job.status = "failed";
			job.error = "studio not attached to a session";
			job.finishedAt = Date.now();
			this.#notify();
			return;
		}

		const onUpdate: (update: { content: Array<{ type: string; text?: string }> }) => void = update => {
			const first = update.content[0];
			if (first?.type === "text" && typeof first.text === "string") {
				job.note = first.text;
				this.#notify();
			}
		};
		const ctx = {
			sessionManager: {
				getSessionId: () => spec.sessionId,
				getCwd: () => spec.cwd,
			},
			modelRegistry: spec.modelRegistry,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		} as unknown as CustomToolContext;

		try {
			let details: {
				provider?: string;
				model?: string;
				imagePaths?: string[];
				videoPaths?: string[];
				videoUrls?: string[];
			};

			if (job.kind === "image") {
				const params: ImageGenParams = {
					subject: job.subject,
				};
				if (job.action) params.action = job.action;
				if (job.scene) params.scene = job.scene;
				if (job.style) params.style = job.style;
				if (job.provider) params.provider = job.provider as ImageGenParams["provider"];
				if (job.model) params.model = job.model;
				if (job.aspect_ratio) {
					params.aspect_ratio = job.aspect_ratio as ImageGenParams["aspect_ratio"];
				}
				const result = await imageGenTool.execute(job.id, params, onUpdate, ctx, undefined);
				details = result.details as typeof details;
			} else {
				const params: VideoGenParams = {
					subject: job.subject,
				};
				if (job.action) params.action = job.action;
				if (job.scene) params.scene = job.scene;
				if (job.style) params.style = job.style;
				if (job.provider) params.provider = job.provider as VideoGenParams["provider"];
				if (job.model) params.model = job.model;
				if (job.duration !== undefined) params.duration = job.duration;
				if (job.resolution) params.resolution = job.resolution as VideoGenParams["resolution"];
				if (job.ratio) params.ratio = job.ratio as VideoGenParams["ratio"];
				const result = await videoGenTool.execute(job.id, params, onUpdate, ctx, undefined);
				details = result.details as typeof details;
			}

			job.provider = details.provider ?? job.provider;
			job.model = details.model ?? job.model;
			job.imagePaths = details.imagePaths;
			job.videoPaths = details.videoPaths;
			job.videoUrls = details.videoUrls;
			job.status = "completed";
			job.note = undefined;
			job.error = undefined;
			job.finishedAt = Date.now();
		} catch (error) {
			job.status = "failed";
			job.error = error instanceof Error ? error.message : String(error);
			job.finishedAt = Date.now();
		}

		this.#statusMessage = undefined;
		this.#notify();
		this.#archiveToGallery(job);
	}

	#archiveToGallery(job: MediaJob): void {
		void this.#archiveToGalleryAsync(job);
	}

	/**
	 * Scan ~/.aery/studio/{images,videos} for existing renders and merge them
	 * into the gallery (skips tiny/corrupt stub files < 1024 bytes).
	 */
	async loadGalleryFromDisk(studioDir?: string): Promise<number> {
		try {
			const storedSet = new Set(this.#gallery.map(item => item.path));
			const loaded: MediaGalleryItem[] = [];
			const rootDir = studioDir ?? path.join(os.homedir(), ".aery", "studio");
			const subdirs: Array<{ kind: MediaKind; dir: string; exts: Set<string> }> = [
				{ kind: "image", dir: path.join(rootDir, "images"), exts: STUDIO_IMAGE_EXTS },
				{ kind: "video", dir: path.join(rootDir, "videos"), exts: STUDIO_VIDEO_EXTS },
			];
			for (const { kind, dir, exts } of subdirs) {
				let entries: string[];
				try {
					entries = await fs.readdir(dir);
				} catch {
					continue;
				}
				for (const name of entries) {
					const ext = path.extname(name).toLowerCase();
					if (!exts.has(ext)) continue;
					const filePath = path.join(dir, name);
					if (storedSet.has(filePath)) continue;
					let stat: Awaited<ReturnType<typeof fs.stat>>;
					try {
						stat = await fs.stat(filePath);
					} catch {
						continue;
					}
					if (!stat.isFile() || stat.size < MIN_GALLERY_FILE_BYTES) continue;
					let prompt = path.basename(name, ext).replace(/[-_]+/g, " ").trim() || name;
					let provider = "disk";
					let model = kind === "image" ? "saved image" : "saved video";
					let timestamp = stat.mtimeMs;
					try {
						const rawMeta = await fs.readFile(`${filePath}.meta.json`, "utf8");
						const meta = JSON.parse(rawMeta) as {
							prompt?: string;
							provider?: string;
							model?: string;
							timestamp?: number;
						};
						if (typeof meta.prompt === "string" && meta.prompt.trim()) prompt = meta.prompt.trim();
						if (typeof meta.provider === "string" && meta.provider.trim()) provider = meta.provider.trim();
						if (typeof meta.model === "string" && meta.model.trim()) model = meta.model.trim();
						if (typeof meta.timestamp === "number" && Number.isFinite(meta.timestamp)) timestamp = meta.timestamp;
					} catch {
						// Missing/corrupt sidecar is fine; fall back to file metadata.
					}
					loaded.push({
						id: `disk:${filePath}`,
						kind,
						path: filePath,
						provider,
						model,
						prompt,
						timestamp,
						sizeBytes: stat.size,
					});
				}
			}
			if (loaded.length === 0) return 0;
			loaded.sort((a, b) => b.timestamp - a.timestamp);
			const wasEmpty = this.#gallery.length === 0;
			this.#gallery = [...this.#gallery, ...loaded]
				.sort((a, b) => b.timestamp - a.timestamp)
				.slice(0, MediaStateManager.MAX_GALLERY_ITEMS);
			if (wasEmpty || this.#selectedIndex < 0 || this.#selectedIndex >= this.#gallery.length) {
				this.#selectedIndex = 0;
			}
			this.#notify();
			return loaded.length;
		} catch {
			return 0;
		}
	}

	/**
	 * Copy completed renders into ~/.aery/studio/ (temp files do not survive
	 * reboots) and record gallery entries pointing at the persistent copies.
	 */
	async #archiveToGalleryAsync(job: MediaJob): Promise<void> {
		if (job.status !== "completed") return;
		const paths = job.kind === "image" ? (job.imagePaths ?? []) : (job.videoPaths ?? []);
		const dir = path.join(os.homedir(), ".aery", "studio", job.kind === "image" ? "images" : "videos");
		try {
			await fs.mkdir(dir, { recursive: true });
		} catch {
			// Persistence is best-effort; fall back to the temp path below.
		}

		for (const srcPath of paths) {
			let storedPath = srcPath;
			const ext = path.extname(srcPath) || (job.kind === "image" ? ".png" : ".mp4");
			const fileName = `${new Date(job.finishedAt ?? Date.now()).toISOString().replace(/[:.]/g, "-")}${ext}`;
			try {
				const destPath = path.join(dir, fileName);
				await fs.copyFile(srcPath, destPath);
				storedPath = destPath;
				await fs
					.writeFile(
						`${destPath}.meta.json`,
						JSON.stringify({
							prompt: job.subject,
							provider: job.provider ?? "auto",
							model: job.model ?? "auto",
							timestamp: job.finishedAt ?? Date.now(),
						}),
						"utf8",
					)
					.catch(() => {});
			} catch {
				// Keep the temp path if the copy fails.
			}

			let sizeBytes: number | undefined;
			try {
				sizeBytes = (await fs.stat(storedPath)).size;
			} catch {
				// Ignore stat error on fallback path.
			}

			this.#gallery.unshift({
				id: `${job.id}:${storedPath}`,
				kind: job.kind,
				path: storedPath,
				provider: job.provider ?? "auto",
				model: job.model ?? "auto",
				prompt: job.subject,
				timestamp: job.finishedAt ?? Date.now(),
				sizeBytes,
			});
		}
		if (this.#gallery.length > MediaStateManager.MAX_GALLERY_ITEMS) {
			this.#gallery.length = MediaStateManager.MAX_GALLERY_ITEMS;
		}
		this.#selectedIndex = 0;
		this.#notify();
	}
}
