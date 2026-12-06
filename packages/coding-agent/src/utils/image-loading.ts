import * as fs from "node:fs/promises";
import type { ImageContent } from "@aryee337/aery-ai";
import { formatBytes, readImageMetadata, SUPPORTED_IMAGE_MIME_TYPES } from "@aryee337/aery-utils";
import { resolveReadPath } from "../tools/path-utils";
import { formatDimensionNote, resizeImage } from "./image-resize";

export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const SUPPORTED_INPUT_IMAGE_MIME_TYPES = SUPPORTED_IMAGE_MIME_TYPES;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/**
 * Validate that base64-encoded image bytes have valid format magic headers and
 * structural end markers so truncated/corrupted images cannot poison a session.
 */
export function isValidImageData(base64: string, mimeType: string): boolean {
	if (!base64 || typeof base64 !== "string") return false;
	const trimmed = base64.trim();
	if (trimmed.length < 16) return false;
	let buf: Buffer;
	try {
		buf = Buffer.from(trimmed, "base64");
	} catch {
		return false;
	}
	if (buf.length < 12) return false;

	const mime = (mimeType || "").toLowerCase();
	if (mime === "image/png" || buf.subarray(0, 8).equals(PNG_MAGIC)) {
		if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return false;
		// Valid PNG must contain an IEND chunk with its CRC trailer.
		return buf.lastIndexOf(PNG_IEND) >= 8;
	}
	if (mime === "image/jpeg" || mime === "image/jpg" || (buf[0] === 0xff && buf[1] === 0xd8)) {
		if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
		// Trim trailing null padding and check for JPEG EOI marker (FF D9).
		let end = buf.length;
		while (end > 2 && buf[end - 1] === 0x00) end--;
		return end >= 4 && buf[end - 2] === 0xff && buf[end - 1] === 0xd9;
	}
	if (mime === "image/gif" || buf.subarray(0, 4).toString("ascii") === "GIF8") {
		if (buf.length < 14) return false;
		const hdr = buf.subarray(0, 6).toString("ascii");
		if (hdr !== "GIF87a" && hdr !== "GIF89a") return false;
		let end = buf.length;
		while (end > 6 && buf[end - 1] === 0x00) end--;
		return buf[end - 1] === 0x3b;
	}
	if (mime === "image/webp" || buf.subarray(0, 4).toString("ascii") === "RIFF") {
		if (buf.length < 16) return false;
		if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
			return false;
		}
		const riffSize = buf.readUInt32LE(4);
		return buf.length >= 8 + riffSize;
	}
	return true;
}

export interface LoadImageInputOptions {
	path: string;
	cwd: string;
	autoResize: boolean;
	maxBytes?: number;
	resolvedPath?: string;
	detectedMimeType?: string;
}

export interface LoadedImageInput {
	resolvedPath: string;
	mimeType: string;
	data: string;
	textNote: string;
	dimensionNote?: string;
	bytes: number;
}

export class ImageInputTooLargeError extends Error {
	readonly bytes: number;
	readonly maxBytes: number;

	constructor(bytes: number, maxBytes: number) {
		super(`Image file too large: ${formatBytes(bytes)} exceeds ${formatBytes(maxBytes)} limit.`);
		this.name = "ImageInputTooLargeError";
		this.bytes = bytes;
		this.maxBytes = maxBytes;
	}
}

export async function ensureSupportedImageInput(image: ImageContent): Promise<ImageContent | null> {
	if (SUPPORTED_INPUT_IMAGE_MIME_TYPES.has(image.mimeType)) {
		return image;
	}
	try {
		const bytes = Buffer.from(image.data, "base64");
		const data = await new Bun.Image(bytes).png().toBase64();
		return { type: "image", data, mimeType: "image/png" };
	} catch {
		return null;
	}
}

export async function loadImageInput(options: LoadImageInputOptions): Promise<LoadedImageInput | null> {
	const maxBytes = options.maxBytes ?? MAX_IMAGE_INPUT_BYTES;
	const resolvedPath = options.resolvedPath ?? resolveReadPath(options.path, options.cwd);
	const metadata = options.detectedMimeType
		? { mimeType: options.detectedMimeType }
		: await readImageMetadata(resolvedPath);
	const mimeType = metadata?.mimeType;
	if (!mimeType) return null;

	const stat = await Bun.file(resolvedPath).stat();
	if (stat.size > maxBytes) {
		throw new ImageInputTooLargeError(stat.size, maxBytes);
	}

	const inputBuffer = await fs.readFile(resolvedPath);
	if (inputBuffer.byteLength > maxBytes) {
		throw new ImageInputTooLargeError(inputBuffer.byteLength, maxBytes);
	}

	let outputData = Buffer.from(inputBuffer).toBase64();
	let outputMimeType = mimeType;
	let outputBytes = inputBuffer.byteLength;
	let dimensionNote: string | undefined;

	if (options.autoResize) {
		try {
			const resized = await resizeImage({ type: "image", data: outputData, mimeType });
			outputData = resized.data;
			outputMimeType = resized.mimeType;
			outputBytes = resized.buffer.byteLength;
			dimensionNote = formatDimensionNote(resized);
		} catch {
			// keep original image when resize fails
		}
	}

	if (!isValidImageData(outputData, outputMimeType)) {
		throw new Error(
			`Image file "${options.path}" appears corrupted or truncated (incomplete ${outputMimeType} data). Wait for the file to finish writing or regenerate it before reading.`,
		);
	}

	let textNote = `Read image file [${outputMimeType}]`;
	if (dimensionNote) {
		textNote += `\n${dimensionNote}`;
	}

	return {
		resolvedPath,
		mimeType: outputMimeType,
		data: outputData,
		textNote,
		dimensionNote,
		bytes: outputBytes,
	};
}
