/**
 * Zero-Egress Bounded Script Mode (modeled after Antigravity v2.40.0 scriptJail + scriptMediator).
 *
 * Executes LLM-supplied multi-step browser automation scripts inside an isolated
 * Bun Worker whose network/filesystem/runtime globals are stripped and shadowed.
 * All browser operations cross an allowlisted postMessage RPC mediator that
 * enforces operation budgets, min input pacing, consecutive-error limits,
 * hard wall-clock termination, and a bounded 24-entry action ledger.
 */

export const SCRIPT_LIMITS = {
	maxSourceBytes: 64 * 1024,
	maxMutatingOps: 64,
	maxReadOps: 128,
	maxScreenshots: 16,
	maxConsecutiveErrors: 8,
	ledgerSize: 24,
	maxSleepMs: 10_000,
	minInputGapMs: 30,
	defaultTimeoutMs: 30_000,
	maxTimeoutMs: 60_000,
} as const;

export type ScriptLimits = {
	maxSourceBytes: number;
	maxMutatingOps: number;
	maxReadOps: number;
	maxScreenshots: number;
	maxConsecutiveErrors: number;
	ledgerSize: number;
	maxSleepMs: number;
	minInputGapMs: number;
	defaultTimeoutMs: number;
	maxTimeoutMs: number;
};

export const CATCHABLE_SCRIPT_ERROR_CODES = new Set([
	"ELEMENT_NOT_FOUND",
	"STALE_REF",
	"TIMEOUT",
	"INVALID_ARGUMENT",
	"NO_MATCH",
] as const);

export type CatchableScriptErrorCode =
	| "ELEMENT_NOT_FOUND"
	| "STALE_REF"
	| "TIMEOUT"
	| "INVALID_ARGUMENT"
	| "NO_MATCH";

export type ScriptOperationKind = "read" | "mutate" | "screenshot" | "sleep";

export const SCRIPT_METHOD_KINDS: Record<string, ScriptOperationKind> = {
	url: "read",
	title: "read",
	observe: "read",
	text: "read",
	exists: "read",
	attribute: "read",
	waitFor: "read",
	extract: "read",
	webmcpListTools: "read",
	goto: "mutate",
	click: "mutate",
	clickElement: "mutate",
	fill: "mutate",
	type: "mutate",
	press: "mutate",
	select: "mutate",
	scroll: "mutate",
	webmcpCallTool: "mutate",
	screenshot: "screenshot",
	sleep: "sleep",
};

export interface ScriptLedgerEntry {
	seq: number;
	method: string;
	kind: ScriptOperationKind;
	ok: boolean;
	durationMs: number;
	errorCode?: string;
	summary?: string;
}

export interface ScriptExecutionStats {
	mutatingOps: number;
	readOps: number;
	screenshots: number;
	consecutiveErrors: number;
	totalOps: number;
	durationMs: number;
}

export class ScriptError extends Error {
	readonly code: string;
	readonly catchable: boolean;
	ledger?: ScriptLedgerEntry[];
	stats?: ScriptExecutionStats;

	constructor(code: string, message: string, catchable = false) {
		super(message);
		this.name = "ScriptError";
		this.code = code;
		this.catchable = catchable;
	}
}

export type RpcDispatchResult =
	| { ok: true; value: unknown }
	| { ok: false; catchable: boolean; fatal: boolean; code: string; message: string };

export interface ScriptRpcMediatorOptions {
	limits?: Partial<ScriptLimits>;
	executor: (method: string, args: unknown[]) => Promise<unknown>;
	now?: () => number;
	sleepFn?: (ms: number) => Promise<void>;
}

const DEFAULT_SLEEP = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function summarizeArgs(method: string, args: unknown[]): string | undefined {
	if (!args.length) return undefined;
	try {
		const first = typeof args[0] === "string" ? args[0] : JSON.stringify(args[0]);
		const compact = String(first).replace(/\s+/g, " ").trim().slice(0, 64);
		return compact ? `${method}(${compact})` : undefined;
	} catch {
		return undefined;
	}
}

function classifyExecutionError(error: unknown): { code: string; catchable: boolean; message: string } {
	if (error instanceof ScriptError) {
		return {
			code: error.code,
			catchable: error.catchable && CATCHABLE_SCRIPT_ERROR_CODES.has(error.code as CatchableScriptErrorCode),
			message: error.message,
		};
	}
	const errObj = error as { code?: unknown; name?: unknown; message?: unknown } | undefined;
	const message = error instanceof Error ? error.message : String(error);
	const rawCode = typeof errObj?.code === "string" ? errObj.code.toUpperCase() : "";

	if (rawCode && CATCHABLE_SCRIPT_ERROR_CODES.has(rawCode as CatchableScriptErrorCode)) {
		return { code: rawCode, catchable: true, message };
	}

	// Policy, URL guard, abort, or WebMCP block errors are always fatal
	if (
		errObj?.name === "ToolAbortError" ||
		/ssrf|blocked|protected (idp|payment)|unsafe url|protocol|policy|aborted/i.test(message)
	) {
		return { code: rawCode || "POLICY_DENIED", catchable: false, message };
	}

	if (/not found|no element|no node|element index \[\d+\] not found/i.test(message)) {
		return { code: "ELEMENT_NOT_FOUND", catchable: true, message };
	}
	if (/stale|detached/i.test(message)) {
		return { code: "STALE_REF", catchable: true, message };
	}
	if (/timed out|timeout|waiting for selector|waiting failed/i.test(message)) {
		return { code: "TIMEOUT", catchable: true, message };
	}
	if (/invalid argument|invalid selector|no match/i.test(message)) {
		return { code: "INVALID_ARGUMENT", catchable: true, message };
	}

	return { code: rawCode || "EXECUTION_ERROR", catchable: false, message };
}

/**
 * Mediates every RPC call coming from the bounded script worker, enforcing
 * allowlisted methods, op budgets, input cadence, consecutive-error limits,
 * and a fixed-size action ledger.
 */
export class ScriptRpcMediator {
	readonly limits: ScriptLimits;
	readonly #executor: (method: string, args: unknown[]) => Promise<unknown>;
	readonly #now: () => number;
	readonly #sleepFn: (ms: number) => Promise<void>;
	readonly #ledger: ScriptLedgerEntry[] = [];

	#seq = 0;
	#mutatingOps = 0;
	#readOps = 0;
	#screenshots = 0;
	#consecutiveErrors = 0;
	#totalOps = 0;
	#lastMutatingAt = 0;
	#abortedReason: { code: string; message: string } | null = null;

	constructor(options: ScriptRpcMediatorOptions) {
		this.limits = { ...SCRIPT_LIMITS, ...(options.limits ?? {}) };
		this.#executor = options.executor;
		this.#now = options.now ?? (() => Date.now());
		this.#sleepFn = options.sleepFn ?? DEFAULT_SLEEP;
	}

	getLedger(): ScriptLedgerEntry[] {
		return [...this.#ledger];
	}

	getStats(startedAt = 0): ScriptExecutionStats {
		const durationMs = startedAt > 0 ? Math.max(0, this.#now() - startedAt) : 0;
		return {
			mutatingOps: this.#mutatingOps,
			readOps: this.#readOps,
			screenshots: this.#screenshots,
			consecutiveErrors: this.#consecutiveErrors,
			totalOps: this.#totalOps,
			durationMs,
		};
	}

	#recordLedger(entry: Omit<ScriptLedgerEntry, "seq">): void {
		this.#seq += 1;
		this.#ledger.push({ seq: this.#seq, ...entry });
		while (this.#ledger.length > this.limits.ledgerSize) {
			this.#ledger.shift();
		}
	}

	async dispatch(method: string, args: unknown[] = []): Promise<RpcDispatchResult> {
		if (this.#abortedReason) {
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: this.#abortedReason.code,
				message: this.#abortedReason.message,
			};
		}

		const kind = SCRIPT_METHOD_KINDS[method];
		if (!kind) {
			this.#abortedReason = {
				code: "POLICY_DENIED",
				message: `Disallowed browser script method: ${method}`,
			};
			this.#recordLedger({
				method,
				kind: "read",
				ok: false,
				durationMs: 0,
				errorCode: "POLICY_DENIED",
			});
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: "POLICY_DENIED",
				message: this.#abortedReason.message,
			};
		}

		const startedAt = this.#now();

		if (kind === "sleep") {
			const rawMs = args[0];
			if (typeof rawMs !== "number" || !Number.isFinite(rawMs) || rawMs < 0 || rawMs > this.limits.maxSleepMs) {
				this.#totalOps += 1;
				this.#consecutiveErrors += 1;
				const msg = `sleep(ms) must be between 0 and ${this.limits.maxSleepMs}ms (got ${String(rawMs)}).`;
				this.#recordLedger({
					method,
					kind,
					ok: false,
					durationMs: 0,
					errorCode: "INVALID_ARGUMENT",
					summary: msg,
				});
				if (this.#consecutiveErrors >= this.limits.maxConsecutiveErrors) {
					this.#abortedReason = {
						code: "BUDGET_EXCEEDED",
						message: `Exceeded maximum consecutive errors (${this.limits.maxConsecutiveErrors}).`,
					};
					return {
						ok: false,
						catchable: false,
						fatal: true,
						code: "BUDGET_EXCEEDED",
						message: this.#abortedReason.message,
					};
				}
				return {
					ok: false,
					catchable: true,
					fatal: false,
					code: "INVALID_ARGUMENT",
					message: msg,
				};
			}
			await this.#sleepFn(rawMs);
			this.#totalOps += 1;
			this.#consecutiveErrors = 0;
			this.#recordLedger({
				method,
				kind,
				ok: true,
				durationMs: Math.max(0, this.#now() - startedAt),
				summary: `sleep(${rawMs}ms)`,
			});
			return { ok: true, value: undefined };
		}

		// Budget enforcement BEFORE running executor
		if (kind === "read" && this.#readOps >= this.limits.maxReadOps) {
			this.#abortedReason = {
				code: "BUDGET_EXCEEDED",
				message: `Read operation budget exceeded (${this.limits.maxReadOps}).`,
			};
			this.#recordLedger({ method, kind, ok: false, durationMs: 0, errorCode: "BUDGET_EXCEEDED" });
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: "BUDGET_EXCEEDED",
				message: this.#abortedReason.message,
			};
		}
		if (kind === "mutate" && this.#mutatingOps >= this.limits.maxMutatingOps) {
			this.#abortedReason = {
				code: "BUDGET_EXCEEDED",
				message: `Mutating operation budget exceeded (${this.limits.maxMutatingOps}).`,
			};
			this.#recordLedger({ method, kind, ok: false, durationMs: 0, errorCode: "BUDGET_EXCEEDED" });
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: "BUDGET_EXCEEDED",
				message: this.#abortedReason.message,
			};
		}
		if (kind === "screenshot" && this.#screenshots >= this.limits.maxScreenshots) {
			this.#abortedReason = {
				code: "BUDGET_EXCEEDED",
				message: `Screenshot budget exceeded (${this.limits.maxScreenshots}).`,
			};
			this.#recordLedger({ method, kind, ok: false, durationMs: 0, errorCode: "BUDGET_EXCEEDED" });
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: "BUDGET_EXCEEDED",
				message: this.#abortedReason.message,
			};
		}

		if (kind === "mutate" && this.limits.minInputGapMs > 0 && this.#lastMutatingAt > 0) {
			const elapsed = this.#now() - this.#lastMutatingAt;
			if (elapsed < this.limits.minInputGapMs) {
				await this.#sleepFn(this.limits.minInputGapMs - elapsed);
			}
		}

		this.#totalOps += 1;
		if (kind === "read") this.#readOps += 1;
		else if (kind === "mutate") this.#mutatingOps += 1;
		else if (kind === "screenshot") this.#screenshots += 1;

		try {
			const value = await this.#executor(method, args);
			if (kind === "mutate") {
				this.#lastMutatingAt = this.#now();
			}
			this.#consecutiveErrors = 0;
			this.#recordLedger({
				method,
				kind,
				ok: true,
				durationMs: Math.max(0, this.#now() - startedAt),
				summary: summarizeArgs(method, args),
			});
			return { ok: true, value };
		} catch (err) {
			const classified = classifyExecutionError(err);
			if (kind === "mutate") {
				this.#lastMutatingAt = this.#now();
			}
			if (classified.catchable) {
				this.#consecutiveErrors += 1;
				this.#recordLedger({
					method,
					kind,
					ok: false,
					durationMs: Math.max(0, this.#now() - startedAt),
					errorCode: classified.code,
					summary: summarizeArgs(method, args),
				});
				if (this.#consecutiveErrors >= this.limits.maxConsecutiveErrors) {
					this.#abortedReason = {
						code: "BUDGET_EXCEEDED",
						message: `Exceeded maximum consecutive errors (${this.limits.maxConsecutiveErrors}). Last error: ${classified.message}`,
					};
					return {
						ok: false,
						catchable: false,
						fatal: true,
						code: "BUDGET_EXCEEDED",
						message: this.#abortedReason.message,
					};
				}
				return {
					ok: false,
					catchable: true,
					fatal: false,
					code: classified.code,
					message: classified.message,
				};
			}

			this.#abortedReason = { code: classified.code, message: classified.message };
			this.#recordLedger({
				method,
				kind,
				ok: false,
				durationMs: Math.max(0, this.#now() - startedAt),
				errorCode: classified.code,
				summary: summarizeArgs(method, args),
			});
			return {
				ok: false,
				catchable: false,
				fatal: true,
				code: classified.code,
				message: classified.message,
			};
		}
	}
}

export interface RunBoundedScriptOptions {
	code: string;
	timeoutMs?: number;
	limits?: Partial<ScriptLimits>;
	signal?: AbortSignal;
	executor: (method: string, args: unknown[]) => Promise<unknown>;
}

export interface RunBoundedScriptResult {
	result: unknown;
	logs: string[];
	ledger: ScriptLedgerEntry[];
	stats: ScriptExecutionStats;
}

type WorkerOutMsg =
	| { type: "rpc"; id: number; method: string; args: unknown[] }
	| { type: "done"; value: unknown; logs: string[] }
	| { type: "error"; code: string; message: string; logs: string[] };

/**
 * Run a bounded zero-egress script inside an isolated Bun Worker communicating
 * with the host exclusively through `ScriptRpcMediator`.
 */
export async function runBoundedBrowserScript(
	options: RunBoundedScriptOptions,
): Promise<RunBoundedScriptResult> {
	const limits = { ...SCRIPT_LIMITS, ...(options.limits ?? {}) };
	const codeBytes = Buffer.byteLength(options.code, "utf8");
	if (codeBytes > limits.maxSourceBytes) {
		throw new ScriptError(
			"POLICY_DENIED",
			`Script size (${codeBytes} bytes) exceeds maximum (${limits.maxSourceBytes} bytes).`,
			false,
		);
	}
	if (/\bimport\s*\(/.test(options.code)) {
		throw new ScriptError(
			"POLICY_DENIED",
			"Dynamic import() is forbidden in bounded script mode.",
			false,
		);
	}
	if (options.signal?.aborted) {
		throw new ScriptError("ABORTED", "Bounded script execution aborted before start.", false);
	}

	const timeoutMs = Math.min(
		Math.max(options.timeoutMs ?? limits.defaultTimeoutMs, 500),
		limits.maxTimeoutMs,
	);
	const startedAt = Date.now();
	const mediator = new ScriptRpcMediator({ limits, executor: options.executor });

	const workerUrl = new URL("./script-jail-worker.ts", import.meta.url).href;
	const worker = new Worker(workerUrl);

	return await new Promise<RunBoundedScriptResult>((resolve, reject) => {
		let settled = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

		const cleanup = () => {
			if (timeoutTimer) {
				clearTimeout(timeoutTimer);
				timeoutTimer = undefined;
			}
			options.signal?.removeEventListener("abort", onAbort);
			try {
				worker.terminate();
			} catch {
				// Ignore worker termination errors
			}
		};

		const failFatal = (code: string, message: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			const err = new ScriptError(code, message, false);
			err.ledger = mediator.getLedger();
			err.stats = mediator.getStats(startedAt);
			reject(err);
		};

		const onAbort = () => failFatal("ABORTED", "Bounded script execution aborted.");
		options.signal?.addEventListener("abort", onAbort, { once: true });

		timeoutTimer = setTimeout(() => {
			failFatal("TIMEOUT", `Bounded script timed out after ${timeoutMs}ms.`);
		}, timeoutMs);

		worker.onmessage = async (event: MessageEvent<WorkerOutMsg>) => {
			if (settled) return;
			const msg = event.data;
			if (!msg || typeof msg !== "object") return;

			if (msg.type === "done") {
				settled = true;
				cleanup();
				resolve({
					result: msg.value,
					logs: Array.isArray(msg.logs) ? msg.logs : [],
					ledger: mediator.getLedger(),
					stats: mediator.getStats(startedAt),
				});
				return;
			}

			if (msg.type === "error") {
				failFatal(msg.code || "SCRIPT_ERROR", msg.message || "Script execution failed");
				return;
			}

			if (msg.type === "rpc") {
				const outcome = await mediator.dispatch(msg.method, Array.isArray(msg.args) ? msg.args : []);
				if (settled) return;
				if (!outcome.ok && outcome.fatal) {
					failFatal(outcome.code, outcome.message);
					return;
				}
				try {
					worker.postMessage({ type: "rpc_reply", id: msg.id, ...outcome });
				} catch (postErr) {
					failFatal(
						"IPC_ERROR",
						postErr instanceof Error ? postErr.message : String(postErr),
					);
				}
			}
		};

		worker.onerror = (errEvent: ErrorEvent) => {
			failFatal("WORKER_ERROR", errEvent.message || "Bounded script worker crashed.");
		};

		worker.postMessage({ type: "exec", code: options.code });
	});
}
