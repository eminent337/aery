import { acquireStableImageId } from "../kitty-graphics";
import {
	getImageDimensions,
	type ImageDimensions,
	imageFallback,
	renderImage,
	TERMINAL,
} from "../terminal-capabilities";
import type { Component } from "../tui";

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/**
	 * Stable identity for this image (e.g. `toolCallId:index`). Guarantees the
	 * same graphics id across component re-creations, so a transcript rebuild
	 * after a resize rebinds the already-transmitted payload instead of
	 * stacking a fresh copy in kitty's graphics store.
	 */
	imageKey?: string;
	/** Replace previous Kitty placement in-place without emitting `a=d,d=I` first. */
	replaceInPlace?: boolean;
	/** Center the graphic horizontally within the rendered `width`. */
	centerHorizontally?: boolean;
}

export class Image implements Component {
	#base64Data: string;
	#mimeType: string;
	#dimensions: ImageDimensions;
	#theme: ImageTheme;
	#options: ImageOptions;

	#imageId?: number;

	#cachedLines?: string[];
	#cachedWidth?: number;

	constructor(
		base64Data: string,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.#base64Data = base64Data;
		this.#mimeType = mimeType;
		this.#theme = theme;
		this.#options = options;
		this.#dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		// A stable key keeps the graphics id — and therefore the terminal-side
		// image — alive across component re-creations (resize rebuilds, clear +
		// replay). Without a key each re-creation would get a fresh id and stack
		// a new image in the terminal's graphics store: the duplication bug.
		this.#imageId = options.imageKey ? acquireStableImageId(options.imageKey) : undefined;
	}

	invalidate(): void {
		this.#cachedLines = undefined;
		this.#cachedWidth = undefined;
	}

	render(width: number): string[] {
		if (this.#cachedLines && this.#cachedWidth === width) {
			return this.#cachedLines;
		}

		const cap = this.#options.maxWidthCells;
		const maxWidth = cap != null && cap > 0 ? Math.min(width - 2, cap) : width - 2;
		// Cap default image height to ~55% of viewport rows (6..20 cells) so tall
		// screenshots never overflow the terminal and clamp \x1b[NA at row 1.
		const defaultMaxHeight = Math.max(6, Math.min(20, Math.floor((process.stdout.rows || 30) * 0.55)));
		const effectiveMaxHeight =
			this.#options.maxHeightCells != null && this.#options.maxHeightCells > 0
				? this.#options.maxHeightCells
				: defaultMaxHeight;

		let lines: string[];

		// Kitty's f=100 protocol strictly expects PNG bytes; sending raw JPEG/WebP/GIF
		// produces corrupt/blank renders and desyncs cursor placement.
		const kittyFormatUnsupported = TERMINAL.imageProtocol === "\x1b_G" && this.#mimeType !== "image/png";

		if (TERMINAL.imageProtocol && !kittyFormatUnsupported) {
			const result = renderImage(this.#base64Data, this.#dimensions, {
				maxWidthCells: maxWidth,
				maxHeightCells: effectiveMaxHeight,
				imageId: this.#imageId,
				includeTransmit: this.#imageId != null,
				replaceInPlace: this.#options.replaceInPlace,
			});

			if (result) {
				if (result.lines) {
					// Kitty placeholder path: real text-cell lines. Line 0 carries the
					// one-time-idempotent transmit (`a=t` with the stable id — re-sending
					// the same id REPLACES the stored image, never stacks) plus the
					// virtual-placement APC. Caching a frame that is later coalesced away
					// is harmless: the next emitted frame re-carries the same bytes.
					lines = result.lines;
				} else {
					// Legacy anonymous transmit-display path (non-placeholder terminals).
					// Return `rows` lines so TUI accounts for image height. First
					// (rows-1) lines are empty (TUI clears them). Last line: save cursor
					// (\x1b7), move up to top of image, optionally move right to center,
					// emit sequence, and restore cursor (\x1b8) so hardware cursor NEVER drifts.
					lines = [];
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
					const moveUp = result.rows > 1 ? `\x1b[${result.rows - 1}A` : "";
					const padCols =
						this.#options.centerHorizontally && result.columns > 0
							? Math.max(0, Math.floor((width - result.columns) / 2))
							: 0;
					const moveRight = padCols > 0 ? `\x1b[${padCols}C` : "";
					lines.push(`\x1b7${moveUp}${moveRight}${result.sequence}\x1b8`);
				}
			} else {
				const fallback = imageFallback(this.#mimeType, this.#dimensions, this.#options.filename);
				lines = [this.#theme.fallbackColor(fallback)];
			}
		} else {
			const fallback = imageFallback(this.#mimeType, this.#dimensions, this.#options.filename);
			lines = [this.#theme.fallbackColor(fallback)];
		}

		this.#cachedLines = lines;
		this.#cachedWidth = width;

		return lines;
	}
}
