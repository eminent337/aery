import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearColabAuth, clearStaleColabLock, getColabAuthStatus } from "@aryee337/aery/connectors/colab-browser";
import { ColabTool } from "@aryee337/aery/tools/colab";

describe("ColabTool & connector", () => {
	let tmpDir: string;
	let profileDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aery-colab-test-"));
		profileDir = path.join(tmpDir, "colab-browser-profile");
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("reports status, clears stale SingletonLock, and disconnects cleanly", async () => {
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir);
		const s1 = await tool.execute("c1", { action: "status" });
		expect((s1.details as { linked: boolean }).linked).toBe(false);

		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(
			path.join(profileDir, ".linked.json"),
			JSON.stringify({ linked: true, email: "geoai@example.com", linkedAt: new Date().toISOString() }),
		);

		const st = getColabAuthStatus(profileDir);
		expect(st.linked).toBe(true);
		expect(st.email).toBe("geoai@example.com");

		const lockPath = path.join(profileDir, "SingletonLock");
		fs.symlinkSync("localhost-99999999", lockPath);
		expect(clearStaleColabLock(profileDir)).toBeNull();
		expect(fs.existsSync(lockPath)).toBe(false);

		const d1 = await tool.execute("c2", { action: "disconnect" });
		expect((d1.details as { removed: boolean }).removed).toBe(true);
		expect(clearColabAuth(profileDir)).toBe(false);
	});

	it("authors valid Colab-ready local .ipynb notebooks with GPU metadata", async () => {
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir);
		const res = await tool.execute("c3", {
			action: "create_local_notebook",
			file_path: "sar_train.ipynb",
			accelerator: "t4",
			cells: [
				{ type: "markdown", source: "# SAR GeoAI Training" },
				{ type: "code", source: "import torch\nprint(torch.cuda.is_available())" },
			],
		});
		const details = res.details as { filePath: string; cellCount: number };
		expect(details.cellCount).toBe(2);
		const nb = JSON.parse(fs.readFileSync(details.filePath, "utf8"));
		expect(nb.nbformat).toBe(4);
		expect(nb.metadata.accelerator).toBe("GPU");
		expect(nb.metadata.colab.gpuType).toBe("T4");
		expect(nb.cells).toHaveLength(2);
		expect(nb.cells[0].cell_type).toBe("markdown");
		expect(nb.cells[1].cell_type).toBe("code");
	});

	it("validates required params on set_runtime, run_cell, power-pack actions, and keep_alive", async () => {
		fs.mkdirSync(profileDir, { recursive: true });
		fs.writeFileSync(path.join(profileDir, ".linked.json"), JSON.stringify({ linked: true }));
		const tool = new ColabTool({ cwd: tmpDir } as any, profileDir);

		await expect(tool.execute("v1", { action: "set_runtime" })).rejects.toThrow(/requires 'accelerator'/);
		await expect(tool.execute("v2", { action: "run_cell" })).rejects.toThrow(/requires 'code'/);
		await expect(tool.execute("v3", { action: "create_local_notebook" })).rejects.toThrow(/requires 'file_path'/);
		await expect(tool.execute("v4", { action: "run_shell" })).rejects.toThrow(/requires 'command'/);
		await expect(tool.execute("v5", { action: "edit_cell", code: "x = 1" })).rejects.toThrow(/requires 'cell_index'/);
		await expect(tool.execute("v6", { action: "delete_cell" })).rejects.toThrow(/requires 'cell_index'/);
		await expect(tool.execute("v7", { action: "upload_file" })).rejects.toThrow(/requires 'local_path'/);
		await expect(tool.execute("v8", { action: "download_file", remote_path: "/content/a.txt" })).rejects.toThrow(
			/requires both 'remote_path' and 'local_path'/,
		);
		await expect(tool.execute("v9", { action: "upload_notebook" })).rejects.toThrow(/requires 'local_path'/);
		await expect(tool.execute("v10", { action: "download_notebook" })).rejects.toThrow(/requires 'local_path'/);

		const ka = await tool.execute("v11", { action: "keep_alive", enabled: true });
		expect((ka.details as { keepAlive: boolean; activeSession: boolean }).keepAlive).toBe(true);
		expect((ka.details as { keepAlive: boolean; activeSession: boolean }).activeSession).toBe(false);

		clearColabAuth(profileDir);
		const unlinkedTool = new ColabTool({ cwd: tmpDir } as any, profileDir);
		await expect(unlinkedTool.execute("v12", { action: "command_palette", query: "Show terminal" })).rejects.toThrow(
			/not connected/,
		);
		await expect(unlinkedTool.execute("v13", { action: "terminal", command: "echo hi" })).rejects.toThrow(
			/not connected/,
		);
	});
});
