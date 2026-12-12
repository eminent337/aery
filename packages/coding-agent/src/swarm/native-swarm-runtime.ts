/**
 * Live Multi-Provider Native Swarm Runtime.
 *
 * Connects `@aryee337/aery-swarm` (blackboard `board.jsonl`, `members.json`,
 * `WakeEngine`, `WorktreeManager`, `StallMonitor`, `QuotaHandler`) to live
 * isolated `AgentSession` workers across Aery's 40+ model providers.
 */

import * as path from "node:path";
import { getAgentDir } from "@aryee337/aery-utils";
import {
	type BoardMessage,
	SwarmSupervisor,
	type SwarmMember,
	type SwarmSnapshot,
	type WorkspaceMode,
} from "@aryee337/aery-swarm";
import { AgentRegistry } from "../registry/agent-registry";
import type { ToolSession } from "../tools/index";

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

/** Focused toolset for swarm workers so each turn saves ~15k tokens vs all 70+ tools. */
export const DEFAULT_SWARM_WORKER_TOOLS: readonly string[] = [
	"read",
	"edit",
	"write",
	"bash",
	"find",
	"search",
	"ast_grep",
	"ast_edit",
	"lsp",
	"browser",
	"swarm",
	"post_message",
	"read_board",
	"swarm_wait",
];

export interface SwarmWorkerMessageLike {
	role?: string;
	stopReason?: string;
	errorMessage?: string;
}

export interface SwarmWorkerSessionLike {
	model?: unknown;
	messages?: SwarmWorkerMessageLike[];
	prompt(text: string): Promise<void>;
	waitForIdle?(): Promise<void>;
	abort?(): Promise<void>;
	dispose?(): Promise<void>;
	setModel?(model: unknown): Promise<void>;
	getLastAssistantText?(): string | undefined;
}

export interface SwarmWorkerSessionCreateInput {
	workerName: string;
	conversationId: string;
	brief: string;
	model?: string;
	cwd: string;
	systemPrompt: string;
	session?: ToolSession;
}

export type SwarmWorkerSessionCreator = (
	input: SwarmWorkerSessionCreateInput,
) => Promise<SwarmWorkerSessionLike>;

export interface NativeSwarmRuntimeOptions {
	swarmId?: string;
	storageDir?: string;
	rootRepoDir?: string;
	title?: string;
	coordinatorModel?: string;
	session?: ToolSession;
	sessionCreator?: SwarmWorkerSessionCreator;
	disableAutoWatchdog?: boolean;
	stallCheckIntervalMs?: number;
}

export interface AddWorkersParams {
	name: string;
	brief: string;
	model?: string;
	workspace?: WorkspaceMode;
	fork?: string;
	n?: number;
	tasks?: string[];
}

export interface SwarmModelEntry {
	id: string;
	provider: string;
	name: string;
	available: boolean;
}

interface LiveWorkerHandle {
	name: string;
	conversationId: string;
	session: SwarmWorkerSessionLike;
	abortController: AbortController;
	history: Array<{ role: "user" | "assistant"; text: string }>;
	loopPromise?: Promise<void>;
}

const FALLBACK_SWARM_MODELS: SwarmModelEntry[] = [
	{ id: "anthropic/claude-3-7-sonnet", provider: "anthropic", name: "Claude 3.7 Sonnet", available: true },
	{ id: "anthropic/claude-3-5-haiku", provider: "anthropic", name: "Claude 3.5 Haiku", available: true },
	{ id: "google/gemini-2.5-pro", provider: "google", name: "Gemini 2.5 Pro", available: true },
	{ id: "google/gemini-2.5-flash", provider: "google", name: "Gemini 2.5 Flash", available: true },
	{ id: "openai/gpt-4o", provider: "openai", name: "GPT-4o", available: true },
	{ id: "openai/gpt-4o-mini", provider: "openai", name: "GPT-4o mini", available: true },
	{ id: "deepseek/deepseek-reasoner", provider: "deepseek", name: "DeepSeek Reasoner", available: true },
	{ id: "ollama/qwen2.5-coder", provider: "ollama", name: "Qwen 2.5 Coder (Local)", available: true },
];

/** Validate AGY-style worker roster name. */
export function validateWorkerName(rawName: string): { ok: true; name: string } | { ok: false; error: string } {
	const name = rawName.trim();
	if (!name) {
		return { ok: false, error: "Worker name must not be empty." };
	}
	if (!WORKER_NAME_RE.test(name)) {
		return {
			ok: false,
			error:
				`Invalid worker name ${JSON.stringify(name)}. Must be lowercase [a-z0-9_-], start with a-z/0-9, max 24 chars.`,
		};
	}
	if (name === "all" || name === "coordinator" || name.startsWith("coordinator-") || name === "swarm") {
		return {
			ok: false,
			error: `Reserved worker name ${JSON.stringify(name)} cannot be used.`,
		};
	}
	return { ok: true, name };
}

function buildWorkerSystemPrompt(input: {
	workerName: string;
	brief: string;
	workspace: WorkspaceMode;
	cwd: string;
	addedBy: string;
	forkedContext?: string;
}): string {
	return [
		`You are native swarm worker "${input.workerName}" (added by @${input.addedBy}).`,
		`Assigned workspace (${input.workspace}): ${input.cwd}`,
		`Public brief: ${input.brief}`,
		...(input.forkedContext ? ["", "Forked prior context:", input.forkedContext] : []),
		"",
		"Coordination protocol:",
		"- Your chat history starts fresh with only your brief and optional forked context.",
		"- Use `post_message` with @name (e.g. @coordinator or @verifier) or @#channel so teammates wake up cleanly; never expect silent posts without mentions to wake anyone.",
		"- Cite previous board outputs by sequence number (#seq) instead of pasting long logs.",
		"- Call `read_board` to catch up on missed messages and `swarm_wait` only when you are blocked waiting for another member.",
		"- When your slice is complete, summarize files changed and checks run cleanly in a message mentioning the verifier or @coordinator.",
	].join("\n");
}

async function defaultWorkerSessionCreator(
	input: SwarmWorkerSessionCreateInput,
): Promise<SwarmWorkerSessionLike> {
	const { createAgentSession } = await import("../sdk");
	const { session } = await createAgentSession({
		cwd: input.cwd,
		agentDir: getAgentDir(),
		agentId: input.conversationId,
		agentDisplayName: `swarm:${input.workerName}`,
		agentRegistry: input.session?.agentRegistry ?? AgentRegistry.global(),
		modelPattern: input.model,
		modelRegistry: input.session?.modelRegistry,
		authStorage: input.session?.authStorage,
		settings: input.session?.settings,
		mcpManager: input.session?.mcpManager,
		enableMCP: Boolean(input.session?.mcpManager),
		enableLsp: false,
		skipPythonPreflight: true,
		toolNames: [...DEFAULT_SWARM_WORKER_TOOLS],
		taskDepth: (input.session?.taskDepth ?? 0) + 1,
		parentTaskPrefix: input.workerName,
		systemPrompt: [input.systemPrompt],
		hasUI: false,
	});
	return session as unknown as SwarmWorkerSessionLike;
}

/**
 * Coordinates live reactive swarm workers on top of `@aryee337/aery-swarm`.
 */
export class NativeSwarmRuntime {
	static #active: NativeSwarmRuntime | undefined;
	static #bySessionId = new Map<string, NativeSwarmRuntime>();
	static #byWorkerAgentId = new Map<string, NativeSwarmRuntime>();

	static getActive(): NativeSwarmRuntime | undefined {
		return NativeSwarmRuntime.#active;
	}

	static getOrCreateForSession(
		session?: ToolSession,
		opts?: NativeSwarmRuntimeOptions,
	): NativeSwarmRuntime {
		const agentId = session?.getAgentId?.() ?? undefined;
		if (agentId && NativeSwarmRuntime.#byWorkerAgentId.has(agentId)) {
			return NativeSwarmRuntime.#byWorkerAgentId.get(agentId)!;
		}
		const sessionKey = session?.getSessionId?.() ?? undefined;
		if (sessionKey && NativeSwarmRuntime.#bySessionId.has(sessionKey)) {
			const existing = NativeSwarmRuntime.#bySessionId.get(sessionKey)!;
			NativeSwarmRuntime.#active = existing;
			return existing;
		}
		if (NativeSwarmRuntime.#active && !opts?.swarmId) {
			if (sessionKey) {
				NativeSwarmRuntime.#bySessionId.set(sessionKey, NativeSwarmRuntime.#active);
			}
			return NativeSwarmRuntime.#active;
		}
		const swarmId =
			opts?.swarmId ??
			(sessionKey ? `swarm-${sessionKey.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24)}` : `swarm-${Date.now().toString(36)}`);
		const runtime = new NativeSwarmRuntime({
			swarmId,
			rootRepoDir: session?.cwd ?? process.cwd(),
			coordinatorModel: session?.getActiveModelString?.() ?? session?.getModelString?.(),
			session,
			...opts,
		});
		if (sessionKey) {
			NativeSwarmRuntime.#bySessionId.set(sessionKey, runtime);
		}
		NativeSwarmRuntime.#active = runtime;
		return runtime;
	}

	static async resetForTest(): Promise<void> {
		const seen = new Set<NativeSwarmRuntime>();
		if (NativeSwarmRuntime.#active) seen.add(NativeSwarmRuntime.#active);
		for (const rt of NativeSwarmRuntime.#bySessionId.values()) seen.add(rt);
		for (const rt of NativeSwarmRuntime.#byWorkerAgentId.values()) seen.add(rt);
		NativeSwarmRuntime.#active = undefined;
		NativeSwarmRuntime.#bySessionId.clear();
		NativeSwarmRuntime.#byWorkerAgentId.clear();
		for (const rt of seen) {
			await rt.dispose();
		}
	}

	readonly supervisor: SwarmSupervisor;
	readonly #session?: ToolSession;
	readonly #sessionCreator: SwarmWorkerSessionCreator;
	readonly #workers = new Map<string, LiveWorkerHandle>();
	readonly #agentRegistry: AgentRegistry;
	#disposed = false;

	constructor(options: NativeSwarmRuntimeOptions = {}) {
		const swarmId = options.swarmId ?? `swarm-${Date.now().toString(36)}`;
		const storageDir = options.storageDir ?? path.join(getAgentDir(), "swarms", swarmId);
		const rootRepoDir = options.rootRepoDir ?? options.session?.cwd ?? process.cwd();
		this.#session = options.session;
		this.#sessionCreator = options.sessionCreator ?? defaultWorkerSessionCreator;
		this.#agentRegistry = options.session?.agentRegistry ?? AgentRegistry.global();

		this.supervisor = new SwarmSupervisor({
			swarmId,
			storageDir,
			rootRepoDir,
			title: options.title,
			coordinatorModel: options.coordinatorModel,
			stallCheckIntervalMs: options.stallCheckIntervalMs,
			disableAutoWatchdog: options.disableAutoWatchdog,
		});
	}

	/** Resolve the swarm roster identity for the current tool caller (`coordinator` or `<workerName>`). */
	resolveCallerName(session?: ToolSession): string {
		const agentId = session?.getAgentId?.();
		if (!agentId || agentId === "Main" || agentId === "main") {
			return "coordinator";
		}
		for (const member of this.supervisor.getMembers()) {
			if (member.name === agentId || member.conversationId === agentId) {
				return member.name;
			}
		}
		if (this.supervisor.registry.getMember(agentId)) {
			return agentId;
		}
		return "coordinator";
	}

	/** Spawn one or many reactive swarm workers (`n` copies or `tasks` sharding). */
	async addWorkers(
		params: AddWorkersParams,
		callerName = "coordinator",
	): Promise<{ created: SwarmMember[]; errors: string[] }> {
		if (this.#disposed) {
			throw new Error("Swarm runtime has been disposed.");
		}
		const baseCheck = validateWorkerName(params.name);
		if (!baseCheck.ok) {
			throw new Error(baseCheck.error);
		}
		const baseName = baseCheck.name;
		const brief = params.brief?.trim();
		if (!brief) {
			throw new Error("Parameter 'brief' is required for swarm action 'add'.");
		}

		const tasks = Array.isArray(params.tasks) && params.tasks.length > 0 ? params.tasks : undefined;
		const count = tasks ? tasks.length : Math.max(1, Math.trunc(params.n ?? 1));
		const sharded = Boolean(tasks) || count > 1;

		const specs: Array<{ workerName: string; brief: string }> = [];
		for (let i = 0; i < count; i++) {
			const workerName = sharded ? `${baseName}-${i + 1}` : baseName;
			const check = validateWorkerName(workerName);
			if (!check.ok) {
				throw new Error(check.error);
			}
			const existing = this.supervisor.registry.getMember(workerName);
			if (existing && existing.state !== "killed") {
				throw new Error(`Worker "${workerName}" already exists in swarm roster (state: ${existing.state}).`);
			}
			const taskSlice = tasks?.[i]?.trim();
			const workerBrief = taskSlice ? `${brief}\n\nAssigned target slice (${i + 1}/${count}): ${taskSlice}` : brief;
			specs.push({ workerName, brief: workerBrief });
		}

		const forkedContext = params.fork ? this.#captureForkContext(params.fork.trim()) : undefined;
		const workspace: WorkspaceMode = params.workspace ?? "inherit";
		const resolvedModel = params.model?.trim() || this.#session?.getActiveModelString?.() || undefined;
		const created: SwarmMember[] = [];
		const errors: string[] = [];

		for (const spec of specs) {
			const wt = this.supervisor.worktreeManager.createWorktree(spec.workerName, workspace);
			const conversationId = `swarm-${this.supervisor.swarmId}-${spec.workerName}`;
			const member: SwarmMember = {
				name: spec.workerName,
				brief: spec.brief,
				...(resolvedModel ? { model: resolvedModel } : {}),
				state: "working",
				workspace,
				workspacePath: wt.workspacePath,
				...(wt.branchName ? { branchName: wt.branchName } : {}),
				channels: ["main"],
				...(params.fork ? { forkedFrom: params.fork.trim() } : {}),
				addedBy: callerName,
				conversationId,
				lastSeqRead: this.supervisor.boardStore.getLatestSeq(),
				createdAt: new Date().toISOString(),
			};
			this.supervisor.registry.addMember(member);

			const briefMsg = this.supervisor.postAndNotify({
				from: callerName,
				channel: "main",
				content: `@${spec.workerName} [brief] ${spec.brief}`,
				mentions: [spec.workerName],
			});
			// Mark brief seq as initial read cursor so first turn executes brief once without duplicate wake
			this.supervisor.registry.updateMember(spec.workerName, { lastSeqRead: briefMsg.seq });

			const systemPrompt = buildWorkerSystemPrompt({
				workerName: spec.workerName,
				brief: spec.brief,
				workspace,
				cwd: wt.workspacePath,
				addedBy: callerName,
				forkedContext,
			});

			try {
				NativeSwarmRuntime.#byWorkerAgentId.set(conversationId, this);
				NativeSwarmRuntime.#byWorkerAgentId.set(spec.workerName, this);
				const workerSession = await this.#sessionCreator({
					workerName: spec.workerName,
					conversationId,
					brief: spec.brief,
					model: resolvedModel,
					cwd: wt.workspacePath,
					systemPrompt,
					session: this.#session,
				});

				const abortController = new AbortController();
				const handle: LiveWorkerHandle = {
					name: spec.workerName,
					conversationId,
					session: workerSession,
					abortController,
					history: [],
				};
				this.#workers.set(spec.workerName, handle);

				this.#agentRegistry.register({
					id: conversationId,
					displayName: `swarm:${spec.workerName}`,
					kind: "sub",
					parentId: callerName === "coordinator" ? "Main" : callerName,
					session: workerSession as any,
					sessionFile: null,
					status: "running",
				});
				this.#agentRegistry.setProgress(conversationId, { lastIntent: spec.brief.slice(0, 120) });

				const initialPrompt = [
					`Brief (#${briefMsg.seq} from @${callerName}):`,
					spec.brief,
					...(forkedContext ? ["", "Forked context:", forkedContext] : []),
				].join("\n");

				handle.loopPromise = this.#runWorkerLoop(handle, initialPrompt);
				created.push(this.supervisor.registry.getMember(spec.workerName)!);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				errors.push(`${spec.workerName}: ${msg}`);
				this.supervisor.registry.updateMember(spec.workerName, { state: "stopped", lastError: msg });
			}
		}

		return { created, errors };
	}

	#captureForkContext(sourceName: string): string | undefined {
		if (sourceName === "coordinator") {
			const compact = this.#session?.getCompactContext?.();
			if (compact && compact.trim()) {
				return compact.trim().slice(0, 4000);
			}
		}
		const target = this.#workers.get(sourceName);
		if (target && target.history.length > 0) {
			return target.history
				.slice(-8)
				.map(h => `[${h.role}]: ${h.text.slice(0, 600)}`)
				.join("\n\n");
		}
		const recent = this.supervisor.boardStore.readMessages({ limit: 12 });
		if (recent.length > 0) {
			return recent.map(m => `#${m.seq} [@${m.from} -> #${m.channel ?? "main"}]: ${m.content}`).join("\n");
		}
		return undefined;
	}

	async #runWorkerLoop(handle: LiveWorkerHandle, initialPrompt: string): Promise<void> {
		let pendingPrompt: string | null = initialPrompt;

		while (!handle.abortController.signal.aborted && !this.#disposed) {
			const member = this.supervisor.registry.getMember(handle.name);
			if (!member || member.state === "killed") break;

			if (member.state === "paused") {
				this.#agentRegistry.setStatus(handle.conversationId, "parked");
				await this.supervisor.wakeEngine.waitForWake(handle.name, 300_000);
				continue;
			}

			if (pendingPrompt !== null) {
				this.supervisor.registry.updateMember(handle.name, { state: "working", lastError: undefined });
				this.#agentRegistry.setStatus(handle.conversationId, "running");
				const lastSeqBeforeTurn = this.supervisor.boardStore.getLatestSeq();
				const prevMsgCount = Array.isArray(handle.session.messages) ? handle.session.messages.length : 0;
				try {
					handle.history.push({ role: "user", text: pendingPrompt });
					await handle.session.prompt(pendingPrompt);
					if (typeof handle.session.waitForIdle === "function") {
						await handle.session.waitForIdle();
					}
					if (Array.isArray(handle.session.messages) && handle.session.messages.length > prevMsgCount) {
						const newMsgs = handle.session.messages.slice(prevMsgCount);
						const lastAssistant = [...newMsgs].reverse().find(m => m?.role === "assistant");
						if (lastAssistant?.stopReason === "error") {
							throw new Error(lastAssistant.errorMessage || "Worker LLM turn returned stopReason=error");
						}
					}
					const assistantText = handle.session.getLastAssistantText?.() ?? "";
					if (assistantText) {
						handle.history.push({ role: "assistant", text: assistantText });
					}
					const postedThisTurn = this.supervisor.boardStore
						.readMessages({ sinceSeq: lastSeqBeforeTurn })
						.some(m => m.from === handle.name);
					if (!postedThisTurn && assistantText.trim()) {
						const recipient = member.addedBy || "coordinator";
						this.supervisor.postAndNotify({
							from: handle.name,
							channel: "main",
							content: `@${recipient} [report] ${assistantText.trim().slice(0, 1200)}`,
						});
					}
					pendingPrompt = null;
				} catch (err) {
					if (handle.abortController.signal.aborted || this.#disposed) break;
					const errMsg = err instanceof Error ? err.message : String(err);
					if (this.supervisor.quotaHandler.isQuotaError(err)) {
						this.supervisor.registry.updateMember(handle.name, {
							state: "paused",
							lastError: errMsg,
						});
						this.#agentRegistry.setStatus(handle.conversationId, "parked");
						const advisory = this.supervisor.quotaHandler.generateAdvisory(
							handle.name,
							String(handle.session.model ?? member.model ?? ""),
						);
						this.supervisor.postAndNotify({
							from: "monitor",
							channel: "alerts",
							content: advisory,
						});
						// Keep pendingPrompt so resume after hotSwapModel retries cleanly!
						await this.supervisor.wakeEngine.waitForWake(handle.name, 300_000);
						continue;
					}

					this.supervisor.registry.updateMember(handle.name, {
						state: "stopped",
						lastError: errMsg,
					});
					this.#agentRegistry.setStatus(handle.conversationId, "aborted");
					this.supervisor.postAndNotify({
						from: handle.name,
						channel: "alerts",
						content: `@coordinator Worker '${handle.name}' errored and stopped: ${errMsg}`,
					});
					break;
				}
			}

			// Check for any messages that arrived while we were busy before sleeping
			const latestMember = this.supervisor.registry.getMember(handle.name);
			if (!latestMember || latestMember.state === "killed") break;
			const unread = this.supervisor.boardStore
				.readMessages({
					sinceSeq: latestMember.lastSeqRead,
					mentionsOnlyFor: handle.name,
					subscribedChannels: latestMember.channels ?? ["main"],
				})
				.filter(m => m.from !== handle.name);

			if (unread.length > 0) {
				const maxSeq = unread[unread.length - 1].seq;
				this.supervisor.registry.updateMember(handle.name, { lastSeqRead: maxSeq });
				pendingPrompt = this.#formatWakeMessagesPrompt(unread);
				continue;
			}

			// Park at zero token cost until woken by @mention, @all, @#channel, or hotSwapModel
			this.supervisor.registry.updateMember(handle.name, { state: "waiting" });
			this.#agentRegistry.setStatus(handle.conversationId, "parked");
			const wokenMsgs = await this.supervisor.wakeEngine.waitForWake(handle.name, 300_000);
			if (handle.abortController.signal.aborted || this.#disposed) break;

			const afterWakeMember = this.supervisor.registry.getMember(handle.name);
			if (!afterWakeMember || afterWakeMember.state === "killed") break;
			if (afterWakeMember.state === "paused") continue;

			const delivered = this.supervisor.boardStore
				.readMessages({
					sinceSeq: afterWakeMember.lastSeqRead,
					mentionsOnlyFor: handle.name,
					subscribedChannels: afterWakeMember.channels ?? ["main"],
				})
				.filter(m => m.from !== handle.name);

			const effectiveMsgs = delivered.length > 0 ? delivered : wokenMsgs.filter(m => m.from !== handle.name);
			if (effectiveMsgs.length > 0) {
				const maxSeq = Math.max(...effectiveMsgs.map(m => m.seq), afterWakeMember.lastSeqRead);
				this.supervisor.registry.updateMember(handle.name, { lastSeqRead: maxSeq });
				pendingPrompt = this.#formatWakeMessagesPrompt(effectiveMsgs);
			}
		}
	}

	#formatWakeMessagesPrompt(messages: BoardMessage[]): string {
		const lines = messages.map(
			m => `- #${m.seq} [${m.from} -> #${m.channel ?? "main"}]: ${m.content}`,
		);
		return [
			"New swarm board message(s) addressed to you or your channel:",
			...lines,
			"",
			"Continue your work or reply via `post_message` mentioning the recipient (and #seq).",
		].join("\n");
	}

	/** List models across all Aery providers (or just authenticated/available ones by default). */
	listModels(all = false): SwarmModelEntry[] {
		const reg = this.#session?.modelRegistry;
		if (reg) {
			try {
				const available = reg.getAvailable?.() ?? [];
				const availIds = new Set(available.map((m: { id?: string; provider?: string }) => `${m.provider ?? ""}/${m.id ?? ""}`));
				const rawList = all ? (reg.getAll?.() ?? available) : available;
				if (Array.isArray(rawList) && rawList.length > 0) {
					return rawList.map((m: { id?: string; provider?: string; name?: string }) => {
						const provider = String(m.provider ?? "unknown");
						const id = String(m.id ?? "");
						const fullId = id.includes("/") ? id : `${provider}/${id}`;
						return {
							id: fullId,
							provider,
							name: String(m.name ?? id),
							available: availIds.has(`${provider}/${id}`) || availIds.has(fullId),
						};
					});
				}
			} catch {
				// Fall back to static/modelState list below
			}
		}
		const stateModels = this.#session?.getModelState?.()?.available;
		if (Array.isArray(stateModels) && stateModels.length > 0) {
			return stateModels.map(fullId => {
				const slash = fullId.indexOf("/");
				const provider = slash > 0 ? fullId.slice(0, slash) : "default";
				const name = slash > 0 ? fullId.slice(slash + 1) : fullId;
				return {
					id: fullId,
					provider,
					name,
					available: true,
				};
			});
		}
		return FALLBACK_SWARM_MODELS;
	}

	/** Hot-swap a worker's model non-destructively (preserving conversation history) and resume if paused. */
	async hotSwapModel(
		targetName: string,
		newModel: string,
		callerName = "coordinator",
		reason?: string,
	): Promise<{ member: SwarmMember; message: BoardMessage }> {
		const name = targetName.trim();
		const target = this.supervisor.registry.getMember(name);
		if (!target || target.state === "killed") {
			throw new Error(`Swarm member "${name}" does not exist or is killed.`);
		}
		if (
			callerName !== "coordinator" &&
			callerName !== name &&
			target.addedBy !== callerName
		) {
			throw new Error(
				`Permission denied: worker "${callerName}" can only switch its own model or helpers it spawned.`,
			);
		}

		const live = this.#workers.get(name);
		if (live) {
			const reg = this.#session?.modelRegistry;
			let resolvedModelObj: unknown = newModel;
			if (reg) {
				const allModels = reg.getAll?.() ?? [];
				const found = allModels.find((m: { id?: string; provider?: string; name?: string }) => {
					const full = `${m.provider ?? ""}/${m.id ?? ""}`;
					return full === newModel || m.id === newModel || m.name === newModel;
				});
				if (found) resolvedModelObj = found;
			}
			if (typeof live.session.setModel === "function") {
				await live.session.setModel(resolvedModelObj);
			} else {
				live.session.model = newModel;
			}
		}

		const updated = this.supervisor.registry.updateMember(name, {
			model: newModel,
			state: "waiting",
			lastError: undefined,
		})!;

		const note = `Switched @${name} to model "${newModel}"${reason ? ` (${reason})` : ""}. Resume unfinished work.`;
		const msg = this.supervisor.postAndNotify({
			from: callerName,
			channel: "main",
			content: note,
			mentions: [name],
		});
		// Also wake directly even if callerName === name
		this.supervisor.wakeEngine.wakeMember(name, [msg]);
		return { member: updated, message: msg };
	}

	/** Terminate a worker permanently and remove its isolated worktree. */
	async killWorker(targetName: string, callerName = "coordinator"): Promise<{ killed: boolean; member?: SwarmMember }> {
		const name = targetName.trim();
		if (name === "coordinator") {
			throw new Error("Cannot kill the swarm coordinator.");
		}
		const target = this.supervisor.registry.getMember(name);
		if (!target) {
			return { killed: false };
		}
		if (callerName !== "coordinator" && target.addedBy !== callerName) {
			throw new Error(`Permission denied: "${callerName}" can only kill workers it spawned.`);
		}

		const updated = this.supervisor.registry.updateMember(name, { state: "killed" });
		NativeSwarmRuntime.#byWorkerAgentId.delete(name);
		if (target.conversationId) {
			NativeSwarmRuntime.#byWorkerAgentId.delete(target.conversationId);
		}
		const live = this.#workers.get(name);
		if (live) {
			this.#workers.delete(name);
			live.abortController.abort();
			this.supervisor.wakeEngine.wakeMember(name, []);
			await live.session.abort?.().catch(() => undefined);
			await live.session.dispose?.().catch(() => undefined);
			this.#agentRegistry.unregister(live.conversationId);
		}
		this.supervisor.worktreeManager.removeWorktree(name);
		this.supervisor.postAndNotify({
			from: callerName,
			channel: "main",
			content: `Worker @${name} terminated and workspace cleaned up.`,
			mentions: [],
		});
		return { killed: true, member: updated };
	}

	postMessage(callerName: string, content: string, channel = "main"): BoardMessage {
		const trimmed = content.trim();
		if (!trimmed) {
			throw new Error("Message text must not be empty.");
		}
		return this.supervisor.postAndNotify({
			from: callerName,
			channel: channel.replace(/^#/, "").trim() || "main",
			content: trimmed,
		});
	}

	readBoard(
		callerName: string,
		opts?: { since?: number; channel?: string; mentionsOnly?: boolean; limit?: number },
	): { messages: BoardMessage[]; latestSeq: number } {
		const member = this.supervisor.registry.getMember(callerName);
		const messages = this.supervisor.boardStore.readMessages({
			sinceSeq: opts?.since,
			channel: opts?.channel ? opts.channel.replace(/^#/, "").trim() : undefined,
			mentionsOnlyFor: opts?.mentionsOnly ? callerName : undefined,
			subscribedChannels: member?.channels ?? ["main"],
			limit: opts?.limit,
		});
		if (messages.length > 0 && member) {
			const maxSeq = messages[messages.length - 1].seq;
			if (maxSeq > member.lastSeqRead) {
				this.supervisor.registry.updateMember(callerName, { lastSeqRead: maxSeq });
			}
		}
		return {
			messages,
			latestSeq: this.supervisor.boardStore.getLatestSeq(),
		};
	}

	async waitForBoard(
		callerName: string,
		opts?: { since?: number; mentionsOnly?: boolean; timeoutMs?: number },
	): Promise<{ woken: boolean; messages: BoardMessage[]; latestSeq: number }> {
		const member = this.supervisor.registry.getMember(callerName);
		const sinceSeq = opts?.since ?? member?.lastSeqRead ?? 0;
		const mentionsOnly = opts?.mentionsOnly !== false;
		const existing = this.supervisor.boardStore
			.readMessages({
				sinceSeq,
				mentionsOnlyFor: mentionsOnly ? callerName : undefined,
				subscribedChannels: member?.channels ?? ["main"],
			})
			.filter(m => m.from !== callerName);

		if (existing.length > 0) {
			const maxSeq = existing[existing.length - 1].seq;
			if (member && maxSeq > member.lastSeqRead) {
				this.supervisor.registry.updateMember(callerName, { lastSeqRead: maxSeq });
			}
			return {
				woken: true,
				messages: existing,
				latestSeq: this.supervisor.boardStore.getLatestSeq(),
			};
		}

		const timeoutMs = Math.min(Math.max(opts?.timeoutMs ?? 30_000, 50), 300_000);
		if (member && callerName !== "coordinator") {
			this.supervisor.registry.updateMember(callerName, { state: "waiting" });
		}
		const wokenMsgs = mentionsOnly
			? await this.supervisor.wakeEngine.waitForWake(callerName, timeoutMs)
			: await new Promise<BoardMessage[]>(resolve => {
					let done = false;
					let unsub: (() => void) | undefined;
					const timer = setTimeout(() => {
						if (done) return;
						done = true;
						unsub?.();
						resolve([]);
					}, timeoutMs);
					unsub = this.supervisor.wakeEngine.onMessage(msg => {
						if (done || msg.from === callerName) return;
						done = true;
						clearTimeout(timer);
						unsub?.();
						resolve([msg]);
					});
				});
		const after = this.supervisor.boardStore
			.readMessages({
				sinceSeq,
				mentionsOnlyFor: mentionsOnly ? callerName : undefined,
				subscribedChannels: member?.channels ?? ["main"],
			})
			.filter(m => m.from !== callerName);
		const resultMsgs = after.length > 0 ? after : wokenMsgs.filter(m => m.from !== callerName);
		if (resultMsgs.length > 0 && member) {
			const maxSeq = resultMsgs[resultMsgs.length - 1].seq;
			if (maxSeq > member.lastSeqRead) {
				this.supervisor.registry.updateMember(callerName, { lastSeqRead: maxSeq });
			}
		}
		return {
			woken: resultMsgs.length > 0,
			messages: resultMsgs,
			latestSeq: this.supervisor.boardStore.getLatestSeq(),
		};
	}

	getSnapshot(limit = 50): SwarmSnapshot {
		return this.supervisor.getSnapshot(limit);
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		for (const live of Array.from(this.#workers.values())) {
			NativeSwarmRuntime.#byWorkerAgentId.delete(live.name);
			NativeSwarmRuntime.#byWorkerAgentId.delete(live.conversationId);
			live.abortController.abort();
			this.supervisor.wakeEngine.wakeMember(live.name, []);
			await live.session.abort?.().catch(() => undefined);
			await live.session.dispose?.().catch(() => undefined);
			this.#agentRegistry.unregister(live.conversationId);
		}
		this.#workers.clear();
		this.supervisor.destroy();
	}
}
