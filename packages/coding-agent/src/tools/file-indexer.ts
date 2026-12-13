/**
 * file-indexer.ts - Bit-Parallel Fast File Indexer for Aery (Worker-Offloaded).
 *
 * Uses typed arrays (Int32Array, Uint16Array), O(1) bitwise character mask pruning,
 * and bounded top-K fuzzy ranking inside an off-thread Bun Worker so large repo scans
 * never stall the main agent event loop.
 */

import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@aryee337/aery-core";
import * as z from "zod/v4";
import { FileIndex, type FileIndexResult, scanDirectoryFiles } from "./file-indexer-core";
import type { FileIndexerWorkerRequest, FileIndexerWorkerResponse } from "./file-indexer-worker";

export { FileIndex, type FileIndexResult, scanDirectoryFiles };

export const fastFileSearchSchema = z.object({
	action: z.enum(["search", "index_directory", "status"]).describe("File search action to perform."),
	query: z.string().optional().describe("Fuzzy search needle to find matching files."),
	directory: z.string().optional().describe("Directory path to scan and index."),
	limit: z.number().int().optional().describe("Maximum number of results to return (default: 20)."),
});

export type FastFileSearchParams = z.infer<typeof fastFileSearchSchema>;

interface PendingWorkerRequest {
	resolve: (value: unknown) => void;
	reject: (reason?: unknown) => void;
}

export class FastFileSearchTool implements AgentTool<typeof fastFileSearchSchema> {
	readonly name = "fast_file_search";
	readonly approval = "read" as const;
	readonly label = "Fast File Search";
	readonly summary = "Instant sub-millisecond bit-parallel fuzzy file search across entire codebases";
	readonly description =
		"Bit-parallel fast file indexer and fuzzy search tool. Employs precomputed character bitmasks off-thread in a Worker to search 100k+ file repositories in under 1ms with boundary-aware ranking.";
	readonly parameters = fastFileSearchSchema;
	readonly strict = true;
	readonly loadMode = "discoverable" as const;

	private index = new FileIndex();
	private worker: Worker | null = null;
	private workerFailed = false;
	private workerSeq = 0;
	private pending = new Map<number, PendingWorkerRequest>();
	private hasSyncedWorkerPaths = false;
	private usedWorkerFlag = false;

	get usedWorker(): boolean {
		return this.usedWorkerFlag;
	}

	setPathsForTesting(paths: string[]): void {
		this.index.loadFromFileList(paths);
		this.hasSyncedWorkerPaths = false;
	}

	private getOrSpawnWorker(): Worker | null {
		if (this.workerFailed || typeof Worker === "undefined") return null;
		if (this.worker) return this.worker;
		try {
			const w = new Worker(new URL("./file-indexer-worker.ts", import.meta.url).href);
			w.onmessage = (event: MessageEvent<FileIndexerWorkerResponse>) => {
				const msg = event.data;
				const handler = this.pending.get(msg.id);
				if (!handler) return;
				this.pending.delete(msg.id);
				if (msg.ok) handler.resolve(msg.result);
				else handler.reject(new Error(msg.error));
			};
			w.onerror = err => {
				this.workerFailed = true;
				for (const [, p] of this.pending) {
					p.reject(err instanceof Error ? err : new Error("File indexer worker failed"));
				}
				this.pending.clear();
				try {
					w.terminate();
				} catch {}
				this.worker = null;
			};
			(w as unknown as { unref?: () => void }).unref?.();
			this.worker = w;
			return w;
		} catch {
			this.workerFailed = true;
			return null;
		}
	}

	private callWorker<T>(
		payload:
			| { action: "scan_and_index"; directory: string; maxFiles?: number }
			| { action: "load_paths"; paths: string[] }
			| { action: "search"; query: string; limit?: number; autoScanDir?: string }
			| { action: "status" },
		signal?: AbortSignal,
	): Promise<T> {
		const w = this.getOrSpawnWorker();
		if (!w) {
			return Promise.reject(new Error("Worker unavailable"));
		}
		if (signal?.aborted) {
			return Promise.reject(new Error("Aborted"));
		}
		const id = ++this.workerSeq;
		const req = { id, ...payload } as FileIndexerWorkerRequest;
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				this.pending.delete(id);
				reject(new Error("Aborted"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.pending.set(id, {
				resolve: value => {
					signal?.removeEventListener("abort", onAbort);
					this.usedWorkerFlag = true;
					resolve(value as T);
				},
				reject: err => {
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				},
			});
			w.postMessage(req);
		});
	}

	dispose(): void {
		for (const [, p] of this.pending) {
			p.reject(new Error("Disposed"));
		}
		this.pending.clear();
		if (this.worker) {
			try {
				this.worker.terminate();
			} catch {}
			this.worker = null;
		}
	}

	async execute(
		_toolCallId: string,
		params: FastFileSearchParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback,
		_context?: AgentToolContext,
	): Promise<AgentToolResult> {
		switch (params.action) {
			case "status": {
				let readyCount = this.index.readyCount;
				let isFullyBuilt = this.index.isFullyBuilt;
				if (this.worker && !this.workerFailed) {
					try {
						const res = await this.callWorker<{ readyCount: number; isFullyBuilt: boolean }>(
							{ action: "status" },
							signal,
						);
						readyCount = Math.max(readyCount, res.readyCount);
						isFullyBuilt = isFullyBuilt || res.isFullyBuilt;
					} catch {
						// Fallback to local state
					}
				}
				return {
					content: [
						{
							type: "text",
							text: `Fast File Indexer Status:\n• indexed_paths: ${readyCount}\n• is_fully_built: ${isFullyBuilt}`,
						},
					],
				};
			}

			case "index_directory": {
				const targetDir = params.directory || process.cwd();
				let count: number;
				try {
					const res = await this.callWorker<{ count: number; isFullyBuilt: boolean }>(
						{ action: "scan_and_index", directory: targetDir },
						signal,
					);
					count = res.count;
					this.index.readyCount = count;
					this.hasSyncedWorkerPaths = true;
				} catch {
					const files = await scanDirectoryFiles(targetDir);
					this.index.loadFromFileList(files);
					count = files.length;
				}

				return {
					content: [
						{
							type: "text",
							text: `Indexed ${count} files from ${targetDir} in memory with bitwise acceleration.`,
						},
					],
				};
			}

			case "search": {
				if (!params.query) {
					return {
						isError: true,
						content: [{ type: "text", text: "query is required for search action." }],
					};
				}

				const limit = params.limit || 20;
				let results: FileIndexResult[];
				try {
					if (this.index.paths.length > 0 && !this.hasSyncedWorkerPaths) {
						await this.callWorker({ action: "load_paths", paths: this.index.paths }, signal);
						this.hasSyncedWorkerPaths = true;
					}
					const res = await this.callWorker<{
						results: FileIndexResult[];
						readyCount: number;
						isFullyBuilt: boolean;
					}>(
						{
							action: "search",
							query: params.query,
							limit,
							autoScanDir: this.index.readyCount === 0 ? process.cwd() : undefined,
						},
						signal,
					);
					results = res.results;
					if (res.readyCount > 0) this.index.readyCount = res.readyCount;
				} catch {
					if (this.index.readyCount === 0) {
						const files = await scanDirectoryFiles(process.cwd(), 50000);
						this.index.loadFromFileList(files);
					}
					results = this.index.search(params.query, limit);
				}

				return {
					content: [
						{
							type: "text",
							text:
								results.length > 0
									? `Found ${results.length} match${results.length === 1 ? "" : "es"} for "${params.query}":\n${results.map(r => `• ${r.path} (score: ${r.score})`).join("\n")}`
									: `No files matched query "${params.query}".`,
						},
					],
				};
			}

			default:
				return {
					isError: true,
					content: [{ type: "text", text: `Unknown action: ${(params as any).action}` }],
				};
		}
	}
}
