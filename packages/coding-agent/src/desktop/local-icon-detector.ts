/**
 * Zero-dependency Local CPU UI-Region / Icon Detector.
 *
 * Augments Tesseract OCR & AT-SPI2 for unlabeled icon toolbars and custom
 * canvas buttons without requiring an external OmniParser GPU server:
 *  - Decodes raw PNG scanlines using `node:zlib` (`inflateSync`)
 *  - Downsamples to a fast gradient/contrast grid (4x4 cell blocks)
 *  - Runs 4-connected component clustering to extract compact button/icon
 *    bounding boxes (`16..160` px wide, `14..90` px tall)
 *  - Returns boxes in `OcrWordBox` shape so Set-of-Mark `[1]..[N]` badges
 *    and `click_mark` can target unlabeled icons offline on CPU.
 */

import * as zlib from "node:zlib";
import type { OcrWordBox } from "../tools/screen-ocr";

interface DecodedRgba {
	width: number;
	height: number;
	rgba: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

/** Decode an 8-bit RGB/RGBA/Grayscale PNG buffer into RGBA pixels. */
export function decodePngRgba(png: Buffer): DecodedRgba | null {
	if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47) return null;
	let offset = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let palette: Buffer | null = null;
	const idatChunks: Buffer[] = [];

	while (offset + 8 <= png.length) {
		const len = png.readUInt32BE(offset);
		const type = png.toString("ascii", offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + len;
		if (dataEnd + 4 > png.length) break;

		if (type === "IHDR" && len >= 13) {
			width = png.readUInt32BE(dataStart);
			height = png.readUInt32BE(dataStart + 4);
			bitDepth = png[dataStart + 8];
			colorType = png[dataStart + 9];
		} else if (type === "PLTE") {
			palette = png.subarray(dataStart, dataEnd);
		} else if (type === "IDAT") {
			idatChunks.push(png.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}

	if (width <= 0 || height <= 0 || bitDepth !== 8 || idatChunks.length === 0) return null;
	const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 || colorType === 3 ? 1 : colorType === 4 ? 2 : 0;
	if (bpp === 0 || (colorType === 3 && !palette)) return null;

	let raw: Buffer;
	try {
		raw = zlib.inflateSync(Buffer.concat(idatChunks));
	} catch {
		return null;
	}

	const stride = width * bpp;
	if (raw.length < (stride + 1) * height) return null;

	const recon = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const rowIn = y * (stride + 1);
		const filter = raw[rowIn];
		const rowOut = y * stride;
		for (let x = 0; x < stride; x++) {
			const val = raw[rowIn + 1 + x];
			const left = x >= bpp ? recon[rowOut + x - bpp] : 0;
			const up = y > 0 ? recon[(y - 1) * stride + x] : 0;
			const upLeft = y > 0 && x >= bpp ? recon[(y - 1) * stride + x - bpp] : 0;
			let out = val;
			if (filter === 1) out = (val + left) & 0xff;
			else if (filter === 2) out = (val + up) & 0xff;
			else if (filter === 3) out = (val + ((left + up) >> 1)) & 0xff;
			else if (filter === 4) out = (val + paethPredictor(left, up, upLeft)) & 0xff;
			recon[rowOut + x] = out;
		}
	}

	const rgba = new Uint8Array(width * height * 4);
	for (let i = 0, p = 0; i < width * height; i++, p += bpp) {
		const o = i * 4;
		if (bpp === 4) {
			rgba[o] = recon[p];
			rgba[o + 1] = recon[p + 1];
			rgba[o + 2] = recon[p + 2];
			rgba[o + 3] = recon[p + 3];
		} else if (bpp === 3) {
			rgba[o] = recon[p];
			rgba[o + 1] = recon[p + 1];
			rgba[o + 2] = recon[p + 2];
			rgba[o + 3] = 255;
		} else if (bpp === 2) {
			rgba[o] = recon[p];
			rgba[o + 1] = recon[p];
			rgba[o + 2] = recon[p];
			rgba[o + 3] = recon[p + 1];
		} else if (colorType === 3 && palette) {
			const idx = recon[p] * 3;
			rgba[o] = palette[idx] ?? 0;
			rgba[o + 1] = palette[idx + 1] ?? 0;
			rgba[o + 2] = palette[idx + 2] ?? 0;
			rgba[o + 3] = 255;
		} else {
			rgba[o] = recon[p];
			rgba[o + 1] = recon[p];
			rgba[o + 2] = recon[p];
			rgba[o + 3] = 255;
		}
	}

	return { width, height, rgba };
}

/**
 * Detect compact UI icon/widget bounding boxes directly from a PNG screenshot.
 */
export function detectUiRegionsFromPng(
	png: Buffer,
	options?: { maxBoxes?: number; contrastThreshold?: number },
): OcrWordBox[] {
	const decoded = decodePngRgba(png);
	if (!decoded) return [];

	const { width, height, rgba } = decoded;
	const cell = 4;
	const gw = Math.floor(width / cell);
	const gh = Math.floor(height / cell);
	if (gw < 4 || gh < 4) return [];

	const threshold = options?.contrastThreshold ?? 18;
	const active = new Uint8Array(gw * gh);

	// Mark 4x4 cells that have high internal luminance contrast (edges/icons/buttons)
	for (let gy = 0; gy < gh; gy++) {
		for (let gx = 0; gx < gw; gx++) {
			let minLum = 255;
			let maxLum = 0;
			for (let dy = 0; dy < cell; dy++) {
				const rowBase = ((gy * cell + dy) * width + gx * cell) * 4;
				for (let dx = 0; dx < cell; dx++) {
					const idx = rowBase + dx * 4;
					const lum = (rgba[idx] * 3 + rgba[idx + 1] * 6 + rgba[idx + 2]) / 10;
					if (lum < minLum) minLum = lum;
					if (lum > maxLum) maxLum = lum;
				}
			}
			if (maxLum - minLum >= threshold) {
				active[gy * gw + gx] = 1;
			}
		}
	}

	// Connected-component clustering over active cells
	const visited = new Uint8Array(gw * gh);
	const boxes: OcrWordBox[] = [];
	const queue = new Int32Array(gw * gh);

	for (let y = 0; y < gh; y++) {
		for (let x = 0; x < gw; x++) {
			const start = y * gw + x;
			if (!active[start] || visited[start]) continue;

			let head = 0;
			let tail = 0;
			queue[tail++] = start;
			visited[start] = 1;
			let minX = x;
			let maxX = x;
			let minY = y;
			let maxY = y;
			let cellCount = 0;

			while (head < tail) {
				const cur = queue[head++];
				const cx = cur % gw;
				const cy = (cur - cx) / gw;
				cellCount++;
				if (cx < minX) minX = cx;
				if (cx > maxX) maxX = cx;
				if (cy < minY) minY = cy;
				if (cy > maxY) maxY = cy;

				const neighbors = [
					cx > 0 ? cur - 1 : -1,
					cx + 1 < gw ? cur + 1 : -1,
					cy > 0 ? cur - gw : -1,
					cy + 1 < gh ? cur + gw : -1,
				];
				for (const nb of neighbors) {
					if (nb >= 0 && active[nb] && !visited[nb]) {
						visited[nb] = 1;
						queue[tail++] = nb;
					}
				}
			}

			const pxX = minX * cell;
			const pxY = minY * cell;
			const pxW = (maxX - minX + 1) * cell;
			const pxH = (maxY - minY + 1) * cell;

			// Keep icon/button-sized widgets; skip 1-cell noise and giant full-panel boxes
			if (pxW >= 16 && pxW <= 220 && pxH >= 14 && pxH <= 96 && cellCount >= 4) {
				const cx = Math.round(pxX + pxW / 2);
				const cy = Math.round(pxY + pxH / 2);
				boxes.push({
					text: `[icon@${cx},${cy}]`,
					x: pxX,
					y: pxY,
					w: pxW,
					h: pxH,
					confidence: 0.75,
				});
			}
		}
	}

	return boxes.slice(0, options?.maxBoxes ?? 40);
}
