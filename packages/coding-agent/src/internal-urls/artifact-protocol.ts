/**
 * Protocol handler for artifact:// URLs.
 *
 * Resolves artifact IDs against the artifacts directories of every active
 * session. Unlike agent://, artifacts are raw text with no JSON extraction.
 *
 * URL form:
 * - artifact://<id> - Full artifact content
 *
 * Pagination is handled by the read tool via offset/limit parameters.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@aryee337/aery-utils";
import { artifactsDirsFromRegistry } from "./registry-helpers";
import type { InternalResource, InternalUrl, ProtocolHandler, UrlCompletion } from "./types";

export class ArtifactProtocolHandler implements ProtocolHandler {
	readonly scheme = "artifact";
	readonly immutable = true;

	async resolve(url: InternalUrl): Promise<InternalResource> {
		const rawId = url.rawHost || url.hostname;
		if (!rawId) {
			throw new Error("artifact:// URL requires an ID: artifact://0");
		}

		// Strip optional surrounding angle brackets or quotes
		const id = decodeURIComponent(rawId)
			.replace(/^[<"']+|[>"']+$/g, "")
			.trim();
		if (!id) {
			throw new Error("artifact:// URL requires an ID: artifact://0");
		}

		// Security: prevent directory traversal
		if (id.includes("..") || id.includes("/") || id.includes("\\")) {
			throw new Error(`Invalid artifact ID: ${id}`);
		}

		const dirs = artifactsDirsFromRegistry();

		if (dirs.length === 0) {
			throw new Error("No session - artifacts unavailable");
		}

		let foundPath: string | undefined;
		let anyDirExists = false;
		const availableIds = new Set<string>();

		for (const dir of dirs) {
			let files: string[];
			try {
				files = await fs.readdir(dir);
				anyDirExists = true;
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			const lowerId = id.toLowerCase();
			const match = files.find(f => {
				if (f === id) return true;
				if (f.startsWith(`${id}.`)) return true;
				if (f.startsWith(`${id}-`)) return true;
				if (f.replace(/\.(log|md|txt|json)$/, "") === id) return true;
				const lowerF = f.toLowerCase();
				return (
					lowerF === lowerId ||
					lowerF.startsWith(`${lowerId}.`) ||
					lowerF.replace(/\.(log|md|txt|json)$/, "") === lowerId
				);
			});
			if (match) {
				foundPath = path.join(dir, match);
				break;
			}
			for (const f of files) {
				const m = f.match(/^(\d+)\./);
				if (m) {
					availableIds.add(m[1]);
				} else {
					availableIds.add(f.replace(/\.(log|md|txt|json)$/, ""));
				}
			}
		}

		if (!anyDirExists) {
			throw new Error("No artifacts directory found");
		}

		if (!foundPath) {
			const sorted = [...availableIds].sort((a, b) => {
				const numA = Number(a);
				const numB = Number(b);
				if (!Number.isNaN(numA) && !Number.isNaN(numB)) return numA - numB;
				return a.localeCompare(b);
			});
			const availableStr = sorted.length > 0 ? sorted.join(", ") : "none";
			throw new Error(`Artifact ${id} not found. Available: ${availableStr}`);
		}

		const content = await Bun.file(foundPath).text();
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			sourcePath: foundPath,
		};
	}

	async complete(): Promise<UrlCompletion[]> {
		const ids = new Set<string>();
		for (const dir of artifactsDirsFromRegistry()) {
			let files: string[];
			try {
				files = await fs.readdir(dir);
			} catch (err) {
				if (isEnoent(err)) continue;
				throw err;
			}
			for (const f of files) {
				const m = f.match(/^(\d+)\./);
				if (m) {
					ids.add(m[1]!);
				} else {
					ids.add(f.replace(/\.(log|md|txt|json)$/, ""));
				}
			}
		}
		return [...ids]
			.sort((a, b) => {
				const numA = Number(a);
				const numB = Number(b);
				if (!Number.isNaN(numA) && !Number.isNaN(numB)) return numA - numB;
				return a.localeCompare(b);
			})
			.map(value => ({ value }));
	}
}
