/**
 * Native MCPB / DXT Desktop Extension Installer (`mcpb-installer.ts`).
 *
 * Ports Claude Desktop 19.9903.1's `.mcpb` / `.dxt` extension bundle support:
 * - Validates zip member paths cleanly against zip-slip traversal or symlink escapes
 * - Reads Anthropic MCPB/DXT manifest.json (manifest_version / dxt_version)
 * - Resolves `${__dirname}` and `${user_config.<key>}` placeholders across command/args/env
 * - Installs unpacked bundles under `<agentDir>/mcpb-extensions/<slug>` (or `AERY_MCPB_DIR`)
 * - Tracks sensitive user_config keys without persisting secrets in metadata JSON
 * - Registers and unregisters stdio MCP server definitions via config-writer
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { getAgentDir, getMCPConfigPath } from "@aryee337/aery-utils";
import { removeMCPServer, updateMCPServer } from "./config-writer";
import type { MCPStdioServerConfig } from "./types";

const execFileAsync = promisify(execFile);

export interface McpbUserConfigField {
	type: "string" | "number" | "boolean" | "directory" | "file";
	title?: string;
	description?: string;
	required?: boolean;
	sensitive?: boolean;
	default?: string | number | boolean;
}

export interface McpbManifest {
	manifest_version?: string;
	dxt_version?: string;
	name: string;
	display_name?: string;
	version: string;
	description?: string;
	author?: { name?: string; email?: string; url?: string } | string;
	server: {
		type: "node" | "python" | "binary";
		entry_point: string;
		mcp_config: {
			command: string;
			args?: string[];
			env?: Record<string, string>;
		};
	};
	user_config?: Record<string, McpbUserConfigField>;
	tools?: Array<{ name: string; description?: string }>;
	prompts?: Array<{ name: string; description?: string }>;
}

export interface InstalledMcpbRecord {
	id: string;
	serverName: string;
	name: string;
	displayName: string;
	version: string;
	description: string;
	installDir: string;
	sourcePath: string;
	installedAt: string;
	sensitiveKeys: string[];
	manifest: McpbManifest;
}

export interface PreviewMcpbResult {
	manifest: McpbManifest;
	requiredConfig: string[];
	sensitiveConfig: string[];
}

export interface InstallMcpbOptions {
	bundlePath: string;
	agentDir?: string;
	mcpConfigPath?: string;
	serverName?: string;
	userConfig?: Record<string, string | number | boolean>;
}

export interface InstallMcpbResult {
	record: InstalledMcpbRecord;
	serverConfig: MCPStdioServerConfig;
	mcpConfigPath: string;
}

export interface UninstallMcpbOptions {
	idOrServerName: string;
	agentDir?: string;
	mcpConfigPath?: string;
}

export interface UninstallMcpbResult {
	removed: boolean;
	serverName?: string;
	installDir?: string;
}

const META_FILENAME = "aery-mcpb-meta.json";

export function resolveMcpbExtensionsRoot(agentDir?: string): string {
	if (!agentDir && process.env.AERY_MCPB_DIR?.trim()) {
		return path.resolve(process.env.AERY_MCPB_DIR.trim());
	}
	return path.join(agentDir ?? getAgentDir(), "mcpb-extensions");
}

export function resolveDefaultMcpConfigPath(): string {
	if (process.env.AERY_MCP_CONFIG_PATH?.trim()) {
		return path.resolve(process.env.AERY_MCP_CONFIG_PATH.trim());
	}
	return getMCPConfigPath("user");
}

function sanitizeSlug(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "") || "mcpb-extension";
}

function validateManifest(raw: unknown): McpbManifest {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("Invalid MCPB/DXT manifest.json: expected JSON object.");
	}
	const m = raw as Partial<McpbManifest>;
	if (!m.name || typeof m.name !== "string" || !m.name.trim()) {
		throw new Error("Invalid MCPB/DXT manifest.json: missing string 'name'.");
	}
	if (!m.version || typeof m.version !== "string") {
		throw new Error("Invalid MCPB/DXT manifest.json: missing string 'version'.");
	}
	if (!m.server || typeof m.server !== "object" || !m.server.mcp_config?.command) {
		throw new Error("Invalid MCPB/DXT manifest.json: missing server.mcp_config.command.");
	}
	return m as McpbManifest;
}

async function readManifestFromZip(zipPath: string): Promise<McpbManifest> {
	const pyScript = [
		"import sys, zipfile",
		"zp = sys.argv[1]",
		"with zipfile.ZipFile(zp, 'r') as z:",
		"  names = z.namelist()",
		"  target = 'manifest.json' if 'manifest.json' in names else next((n for n in names if n.endswith('/manifest.json') and n.count('/') == 1), None)",
		"  if not target: sys.exit(2)",
		"  sys.stdout.buffer.write(z.read(target))",
	].join("\n");

	try {
		const { stdout } = await execFileAsync("python3", ["-c", pyScript, zipPath], {
			maxBuffer: 2 * 1024 * 1024,
			timeout: 15_000,
		});
		return validateManifest(JSON.parse(stdout));
	} catch (err) {
		throw new Error(`Failed to read manifest.json from MCPB archive "${zipPath}": ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function extractMcpbZipSafe(zipPath: string, destDir: string): Promise<void> {
	// Validates every entry against path traversal, absolute paths, and symlink escapes BEFORE extracting
	const pyScript = [
		"import os, stat, sys, zipfile",
		"zp, dest = os.path.abspath(sys.argv[1]), os.path.abspath(sys.argv[2])",
		"os.makedirs(dest, exist_ok=True)",
		"with zipfile.ZipFile(zp, 'r') as z:",
		"  for info in z.infolist():",
		"    name = info.filename.replace('\\\\', '/')",
		"    if name.startswith('/') or name.startswith('\\\\') or (len(name) >= 2 and name[1] == ':'):",
		"      raise ValueError(f'Unsafe absolute path in archive: {info.filename}')",
		"    parts = [p for p in name.split('/') if p not in ('', '.')]",
		"    if '..' in parts:",
		"      raise ValueError(f'Zip-slip path traversal detected in archive: {info.filename}')",
		"    mode = (info.external_attr >> 16) & 0o170000",
		"    if mode == stat.S_IFLNK:",
		"      link_target = z.read(info).decode('utf-8', 'replace').strip()",
		"      resolved_parent = os.path.abspath(os.path.join(dest, os.path.dirname(name)))",
		"      resolved_target = os.path.abspath(os.path.join(resolved_parent, link_target))",
		"      if os.path.isabs(link_target) or os.path.commonpath([dest, resolved_target]) != dest:",
		"        raise ValueError(f'Unsafe symlink escape in archive: {info.filename} -> {link_target}')",
		"    out_path = os.path.abspath(os.path.join(dest, *parts))",
		"    if out_path != dest and os.path.commonpath([dest, out_path]) != dest:",
		"      raise ValueError(f'Unsafe archive member target: {info.filename}')",
		"  z.extractall(dest)",
	].join("\n");

	await execFileAsync("python3", ["-c", pyScript, zipPath, destDir], {
		maxBuffer: 2 * 1024 * 1024,
		timeout: 30_000,
	});
}

async function resolvePackageRoot(extractedDir: string): Promise<string> {
	const direct = path.join(extractedDir, "manifest.json");
	if (fs.existsSync(direct)) return extractedDir;
	const entries = await fsp.readdir(extractedDir, { withFileTypes: true });
	const subdirs = entries.filter(e => e.isDirectory());
	if (subdirs.length === 1) {
		const nested = path.join(extractedDir, subdirs[0].name);
		if (fs.existsSync(path.join(nested, "manifest.json"))) {
			return nested;
		}
	}
	throw new Error(`manifest.json not found in extracted MCPB directory "${extractedDir}".`);
}

function substitutePlaceholders(
	raw: string,
	installDir: string,
	resolvedConfig: Record<string, string>,
): string {
	let out = raw.replaceAll("${__dirname}", installDir);
	out = out.replace(/\$\{user_config\.([a-zA-Z0-9_.-]+)\}/g, (_match, key: string) => {
		return resolvedConfig[key] ?? "";
	});
	return out;
}

export function resolveMcpbServerConfig(
	manifest: McpbManifest,
	installDir: string,
	userConfig: Record<string, string | number | boolean> = {},
): { serverConfig: MCPStdioServerConfig; sensitiveKeys: string[] } {
	const schema = manifest.user_config ?? {};
	const resolvedValues: Record<string, string> = {};
	const missingRequired: string[] = [];
	const missingSensitive: string[] = [];
	const sensitiveKeys: string[] = [];

	for (const [key, field] of Object.entries(schema)) {
		if (field.sensitive) sensitiveKeys.push(key);
		const supplied = userConfig[key];
		const rawVal = supplied !== undefined && supplied !== null && String(supplied) !== "" ? supplied : field.default;
		if (rawVal === undefined || rawVal === null || String(rawVal) === "") {
			if (field.required) {
				missingRequired.push(key);
				if (field.sensitive) missingSensitive.push(key);
			}
			continue;
		}
		resolvedValues[key] = String(rawVal);
	}

	// Also allow passing keys directly even if omitted from schema.user_config
	for (const [key, value] of Object.entries(userConfig)) {
		if (!(key in resolvedValues) && value !== undefined && value !== null) {
			resolvedValues[key] = String(value);
		}
	}

	if (missingRequired.length > 0) {
		const vaultHint =
			missingSensitive.length > 0
				? ` Sensitive keys (${missingSensitive.join(", ")}) should be collected via Aery's Zero-LLM vault(action="request_secret") when interactive.`
				: "";
		throw new Error(
			`Missing required user_config fields for "${manifest.name}": ${missingRequired.join(", ")}.${vaultHint}`,
		);
	}

	const mcpCfg = manifest.server.mcp_config;
	let command = substitutePlaceholders(mcpCfg.command, installDir, resolvedValues);
	if (command === "node" && typeof process.versions?.bun === "string") {
		// Keep 'node' if available in PATH, or fall back to Bun executable cleanly when running under Bun
		const hasNode = Boolean(Bun.which("node"));
		if (!hasNode) command = process.execPath;
	}

	const args = (mcpCfg.args ?? []).map(a => substitutePlaceholders(a, installDir, resolvedValues));
	const envEntries: Array<[string, string]> = [];
	if (mcpCfg.env) {
		for (const [envKey, envVal] of Object.entries(mcpCfg.env)) {
			envEntries.push([envKey, substitutePlaceholders(envVal, installDir, resolvedValues)]);
		}
	}

	const serverConfig: MCPStdioServerConfig = {
		type: "stdio",
		command,
		...(args.length > 0 ? { args } : {}),
		...(envEntries.length > 0 ? { env: Object.fromEntries(envEntries) } : {}),
		cwd: installDir,
	};

	return { serverConfig, sensitiveKeys };
}

export async function previewMcpbBundle(bundlePath: string): Promise<PreviewMcpbResult> {
	const resolved = path.resolve(bundlePath);
	if (!fs.existsSync(resolved)) {
		throw new Error(`MCPB bundle path not found: ${resolved}`);
	}
	const stat = await fsp.stat(resolved);
	let manifest: McpbManifest;
	if (stat.isDirectory()) {
		const mfPath = path.join(resolved, "manifest.json");
		if (!fs.existsSync(mfPath)) {
			throw new Error(`manifest.json not found in directory: ${resolved}`);
		}
		manifest = validateManifest(JSON.parse(await fsp.readFile(mfPath, "utf8")));
	} else {
		manifest = await readManifestFromZip(resolved);
	}

	const userCfg = manifest.user_config ?? {};
	const requiredConfig = Object.entries(userCfg)
		.filter(([, f]) => Boolean(f.required))
		.map(([k]) => k);
	const sensitiveConfig = Object.entries(userCfg)
		.filter(([, f]) => Boolean(f.sensitive))
		.map(([k]) => k);

	return { manifest, requiredConfig, sensitiveConfig };
}

export async function installMcpbBundle(options: InstallMcpbOptions): Promise<InstallMcpbResult> {
	const resolvedSource = path.resolve(options.bundlePath);
	if (!fs.existsSync(resolvedSource)) {
		throw new Error(`MCPB bundle path not found: ${resolvedSource}`);
	}

	const extensionsRoot = resolveMcpbExtensionsRoot(options.agentDir);
	await fsp.mkdir(extensionsRoot, { recursive: true, mode: 0o700 });

	const stagingDir = path.join(extensionsRoot, `.staging-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
	await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });

	let packageRoot: string;
	try {
		const stat = await fsp.stat(resolvedSource);
		if (stat.isDirectory()) {
			await fsp.cp(resolvedSource, stagingDir, { recursive: true });
			packageRoot = await resolvePackageRoot(stagingDir);
		} else {
			await extractMcpbZipSafe(resolvedSource, stagingDir);
			packageRoot = await resolvePackageRoot(stagingDir);
		}

		const manifest = validateManifest(JSON.parse(await fsp.readFile(path.join(packageRoot, "manifest.json"), "utf8")));
		const slug = sanitizeSlug(options.serverName || manifest.name);
		const installDir = path.join(extensionsRoot, slug);
		const serverName = sanitizeSlug(options.serverName || manifest.name);

		const { serverConfig, sensitiveKeys } = resolveMcpbServerConfig(
			manifest,
			installDir,
			options.userConfig ?? {},
		);

		await fsp.rm(installDir, { recursive: true, force: true });
		await fsp.mkdir(installDir, { recursive: true, mode: 0o700 });
		await fsp.cp(packageRoot, installDir, { recursive: true });

		const record: InstalledMcpbRecord = {
			id: slug,
			serverName,
			name: manifest.name,
			displayName: manifest.display_name || manifest.name,
			version: manifest.version,
			description: manifest.description || "",
			installDir,
			sourcePath: resolvedSource,
			installedAt: new Date().toISOString(),
			sensitiveKeys,
			manifest,
		};

		// Never store sensitive user_config plaintext values inside metadata
		await fsp.writeFile(path.join(installDir, META_FILENAME), JSON.stringify(record, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});

		const mcpConfigPath = options.mcpConfigPath ? path.resolve(options.mcpConfigPath) : resolveDefaultMcpConfigPath();
		await updateMCPServer(mcpConfigPath, serverName, serverConfig);

		return { record, serverConfig, mcpConfigPath };
	} finally {
		await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export async function listInstalledMcpbBundles(agentDir?: string): Promise<InstalledMcpbRecord[]> {
	const extensionsRoot = resolveMcpbExtensionsRoot(agentDir);
	let entries: fs.Dirent[];
	try {
		entries = await fsp.readdir(extensionsRoot, { withFileTypes: true });
	} catch {
		return [];
	}

	const records: InstalledMcpbRecord[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".staging-")) continue;
		const metaPath = path.join(extensionsRoot, entry.name, META_FILENAME);
		try {
			const raw = await fsp.readFile(metaPath, "utf8");
			records.push(JSON.parse(raw) as InstalledMcpbRecord);
		} catch {
			// Skip incomplete extension folders without metadata
		}
	}
	return records.sort((a, b) => a.id.localeCompare(b.id));
}

export async function uninstallMcpbBundle(options: UninstallMcpbOptions): Promise<UninstallMcpbResult> {
	const target = sanitizeSlug(options.idOrServerName);
	const extensionsRoot = resolveMcpbExtensionsRoot(options.agentDir);
	const installed = await listInstalledMcpbBundles(options.agentDir);
	const matched = installed.find(
		r => r.id === target || r.serverName === target || sanitizeSlug(r.name) === target,
	);

	const installDir = matched?.installDir ?? path.join(extensionsRoot, target);
	const serverName = matched?.serverName ?? target;
	let removed = false;

	if (fs.existsSync(installDir)) {
		await fsp.rm(installDir, { recursive: true, force: true });
		removed = true;
	}

	const mcpConfigPath = options.mcpConfigPath ? path.resolve(options.mcpConfigPath) : resolveDefaultMcpConfigPath();
	try {
		await removeMCPServer(mcpConfigPath, serverName);
		removed = true;
	} catch {
		// Ignore if already absent from mcp.json
	}

	return {
		removed,
		serverName,
		...(fs.existsSync(installDir) ? {} : { installDir }),
	};
}
