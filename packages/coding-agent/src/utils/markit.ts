import * as path from "node:path";
import { ToolAbortError } from "../tools/tool-errors";

export interface MarkitConversionResult {
	content: string;
	ok: boolean;
	error?: string;
}

const DEFAULT_MARKIT_TIMEOUT_MS = 12_000;
const PDFTOTEXT_TIMEOUT_MS = 5_000;

function getMarkitTimeoutMs(): number {
	const raw = Number(process.env.AERY_MARKIT_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MARKIT_TIMEOUT_MS;
}

function normalizeExtension(extension: string): string {
	const trimmed = extension.trim().toLowerCase();
	if (!trimmed) return ".bin";
	return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

function normalizeError(error: unknown): string {
	if (error instanceof Error && error.message.trim().length > 0) {
		return error.message.trim();
	}
	return "Conversion failed";
}

function finalizeConversion(markdown?: string): MarkitConversionResult {
	if (typeof markdown === "string" && markdown.trim().length > 0) {
		return { content: markdown, ok: true };
	}
	return { content: "", ok: false, error: "Conversion produced no output" };
}

/**
 * Run a markit-ai conversion inside an isolated subprocess so heavy or
 * malformed documents (especially scanned/corrupt PDFs) never block Aery's
 * main TUI event loop and can be aborted/timed out cleanly.
 */
async function runMarkitSubprocess(
	mode: "file" | "buffer",
	arg: string,
	stdinBytes?: Uint8Array,
	signal?: AbortSignal,
): Promise<{ ok: true; markdown: string } | { ok: false; timedOut: boolean; error: string }> {
	if (signal?.aborted) {
		throw new ToolAbortError();
	}

	const workerScript =
		mode === "file"
			? `
import { Markit } from "markit-ai";
const filePath = process.argv[1];
const res = await new Markit().convertFile(filePath);
process.stdout.write(JSON.stringify({ markdown: res?.markdown ?? "" }));
`
			: `
import { Markit } from "markit-ai";
const ext = process.argv[1];
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const buf = Buffer.concat(chunks);
const res = await new Markit().convert(buf, { extension: ext, filename: "input" + ext });
process.stdout.write(JSON.stringify({ markdown: res?.markdown ?? "" }));
`;

	const proc = Bun.spawn([process.execPath, "-e", workerScript, arg], {
		stdin: stdinBytes ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});

	if (stdinBytes && proc.stdin) {
		try {
			proc.stdin.write(stdinBytes);
			proc.stdin.end();
		} catch {
			// Process may exit early
		}
	}

	let timedOut = false;
	let aborted = false;
	const timeoutMs = getMarkitTimeoutMs();

	const onAbort = () => {
		aborted = true;
		try {
			proc.kill("SIGKILL");
		} catch {
			// ignore
		}
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGKILL");
		} catch {
			// ignore
		}
	}, timeoutMs);

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (aborted) {
			throw new ToolAbortError();
		}
		if (timedOut) {
			return {
				ok: false,
				timedOut: true,
				error: `Document conversion timed out after ${Math.round(timeoutMs / 1000)}s`,
			};
		}
		if (exitCode !== 0) {
			return {
				ok: false,
				timedOut: false,
				error: stderr.trim() || `Conversion subprocess exited with code ${exitCode}`,
			};
		}
		const parsed = JSON.parse(stdout) as { markdown?: string };
		return { ok: true, markdown: parsed.markdown ?? "" };
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		if (aborted) throw new ToolAbortError();
		return { ok: false, timedOut, error: normalizeError(error) };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

async function runPdftotextFallback(filePath: string, signal?: AbortSignal): Promise<string | null> {
	if (signal?.aborted) throw new ToolAbortError();
	let proc: ReturnType<typeof Bun.spawn> | undefined;
	try {
		proc = Bun.spawn(["pdftotext", filePath, "-"], {
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch {
		return null;
	}

	let aborted = false;
	const onAbort = () => {
		aborted = true;
		try {
			proc?.kill("SIGKILL");
		} catch {
			// ignore
		}
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	const timer = setTimeout(() => {
		try {
			proc?.kill("SIGKILL");
		} catch {
			// ignore
		}
	}, PDFTOTEXT_TIMEOUT_MS);

	try {
		const [stdout, exitCode] = await Promise.all([
			new Response(typeof proc.stdout === "number" ? null : proc.stdout).text(),
			proc.exited,
		]);
		if (aborted) throw new ToolAbortError();
		if (exitCode !== 0) return null;
		const trimmed = stdout.replace(/\f/g, "").trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		return null;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

export async function convertFileWithMarkit(filePath: string, signal?: AbortSignal): Promise<MarkitConversionResult> {
	const ext = path.extname(filePath).toLowerCase();
	const res = await runMarkitSubprocess("file", filePath, undefined, signal);
	if (res.ok) {
		const finalized = finalizeConversion(res.markdown);
		if (finalized.ok) return finalized;
	}

	if (ext === ".pdf") {
		const fallbackText = await runPdftotextFallback(filePath, signal);
		if (fallbackText) {
			return { content: fallbackText, ok: true };
		}
		if (!res.ok && res.timedOut) {
			return {
				content: "",
				ok: false,
				error:
					"PDF conversion timed out and pdftotext found no extractable text (likely a scanned/image-only PDF; render pages with pdftoppm and use inspect_image to read it)",
			};
		}
		return {
			content: "",
			ok: false,
			error:
				"PDF contains no extractable text (likely a scanned/image-only PDF; render pages with pdftoppm and use inspect_image to read it)",
		};
	}

	return res.ok ? finalizeConversion(res.markdown) : { content: "", ok: false, error: res.error };
}

export async function convertBufferWithMarkit(
	buffer: Uint8Array,
	extension: string,
	signal?: AbortSignal,
): Promise<MarkitConversionResult> {
	const normalizedExtension = normalizeExtension(extension);
	const res = await runMarkitSubprocess("buffer", normalizedExtension, buffer, signal);
	return res.ok ? finalizeConversion(res.markdown) : { content: "", ok: false, error: res.error };
}
