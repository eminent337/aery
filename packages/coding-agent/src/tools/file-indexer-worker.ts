import { FileIndex, type FileIndexResult, scanDirectoryFiles } from "./file-indexer-core";

export type FileIndexerWorkerRequest =
	| { id: number; action: "scan_and_index"; directory: string; maxFiles?: number }
	| { id: number; action: "load_paths"; paths: string[] }
	| { id: number; action: "search"; query: string; limit?: number; autoScanDir?: string }
	| { id: number; action: "status" };

export type FileIndexerWorkerResponse =
	| { id: number; ok: true; result: unknown }
	| { id: number; ok: false; error: string };

const index = new FileIndex();

declare const self: Worker;

self.onmessage = async (event: MessageEvent<FileIndexerWorkerRequest>) => {
	const msg = event.data;
	try {
		switch (msg.action) {
			case "scan_and_index": {
				const files = await scanDirectoryFiles(msg.directory, msg.maxFiles ?? 100000);
				index.loadFromFileList(files);
				self.postMessage({
					id: msg.id,
					ok: true,
					result: { count: index.readyCount, isFullyBuilt: index.isFullyBuilt },
				} satisfies FileIndexerWorkerResponse);
				return;
			}
			case "load_paths": {
				index.loadFromFileList(msg.paths);
				self.postMessage({
					id: msg.id,
					ok: true,
					result: { count: index.readyCount, isFullyBuilt: index.isFullyBuilt },
				} satisfies FileIndexerWorkerResponse);
				return;
			}
			case "search": {
				if (index.readyCount === 0 && msg.autoScanDir) {
					const files = await scanDirectoryFiles(msg.autoScanDir, 50000);
					index.loadFromFileList(files);
				}
				const results: FileIndexResult[] = index.search(msg.query, msg.limit ?? 20);
				self.postMessage({
					id: msg.id,
					ok: true,
					result: { results, readyCount: index.readyCount, isFullyBuilt: index.isFullyBuilt },
				} satisfies FileIndexerWorkerResponse);
				return;
			}
			case "status": {
				self.postMessage({
					id: msg.id,
					ok: true,
					result: { readyCount: index.readyCount, isFullyBuilt: index.isFullyBuilt },
				} satisfies FileIndexerWorkerResponse);
				return;
			}
		}
	} catch (err) {
		self.postMessage({
			id: msg.id,
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		} satisfies FileIndexerWorkerResponse);
	}
};
